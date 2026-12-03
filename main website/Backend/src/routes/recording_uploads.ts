/**
 * ZDEXCLOUD — AUTHENTICATED CAMERA RECORDING UPLOAD ROUTES (Phase 24.4)
 *
 * Exposes device-authenticated endpoints for:
 * - POST /api/v1/cameras/:cameraId/recording-sessions
 * - POST /api/v1/cameras/:cameraId/recording-sessions/:sessionId/segments/presign
 * - POST /api/v1/cameras/:cameraId/recording-sessions/:sessionId/segments/:sequenceNumber/finalize
 * - POST /api/v1/cameras/:cameraId/recording-sessions/:sessionId/complete
 *
 * Strictly rejects interactive browser cookie sessions, client-supplied bucket/key
 * parameters, client-asserted finalize byte sizes/ETags, and unlinked/cross-tenant access.
 */

import { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { RecordingTriggerSource } from '@prisma/client';
import { z } from 'zod';
import { ValidationError } from '../errors/app-error.js';
import { cameraRecordingUploadRateLimitConfig } from '../middleware/rate_limit_presets.js';
import { createSuccessResponse } from '../schemas/response.js';
import {
  CameraLifecycleService,
  type AuthenticatedDeviceContext
} from '../services/camera_lifecycle_service.js';
import {
  RecordingUploadService,
  type RecordingUploadServiceDeps
} from '../services/recording_upload_service.js';
import { resolveClientIp } from '../utils/ip.js';

const cameraIdParamSchema = z.object({
  cameraId: z.string().trim().min(4).max(64)
});

const sessionParamSchema = z.object({
  cameraId: z.string().trim().min(4).max(64),
  sessionId: z.string().trim().min(4).max(64)
});

const segmentFinalizeParamSchema = z.object({
  cameraId: z.string().trim().min(4).max(64),
  sessionId: z.string().trim().min(4).max(64),
  sequenceNumber: z.coerce.number().int().min(1).max(999999)
});

const createRecordingSessionBodySchema = z
  .object({
    deviceId: z.string().trim().min(4).max(64),
    idempotencyKey: z.string().trim().min(8).max(128),
    triggerSource: z.nativeEnum(RecordingTriggerSource).optional(),
    captureGeneration: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
    resolutionSnapshot: z.string().trim().max(64).nullable().optional(),
    fpsSnapshot: z.number().int().min(1).max(120).nullable().optional(),
    codecSnapshot: z.string().trim().min(2).max(32).optional(),
    audioIncluded: z.boolean().optional(),
    leaseDurationSec: z.number().int().min(60).max(1800).optional()
  })
  .strict();

const presignSegmentBodySchema = z
  .object({
    deviceId: z.string().trim().min(4).max(64),
    sequenceNumber: z.number().int().min(1).max(999999),
    idempotencyKey: z.string().trim().min(8).max(128),
    startedAt: z.string().datetime(),
    endedAt: z.string().datetime().nullable().optional(),
    durationMs: z.number().int().min(1).max(120_000),
    startPtsUs: z.union([z.number().int().nonnegative(), z.string().regex(/^\d+$/)]).nullable().optional(),
    endPtsUs: z.union([z.number().int().nonnegative(), z.string().regex(/^\d+$/)]).nullable().optional(),
    keyframeCount: z.number().int().min(1).max(10000),
    codecProfileLevel: z.string().trim().max(64).nullable().optional(),
    expectedBytes: z.union([z.number().int().positive(), z.string().regex(/^\d+$/)]),
    sha256Hex: z.string().trim().regex(/^[a-fA-F0-9]{64}$/),
    contentMd5Base64: z.string().trim().min(20).max(32).optional()
  })
  .strict();

const finalizeSegmentBodySchema = z
  .object({
    deviceId: z.string().trim().min(4).max(64),
    attemptNumber: z.number().int().min(1).max(100).optional()
  })
  .strict();

const completeSessionBodySchema = z
  .object({
    deviceId: z.string().trim().min(4).max(64),
    outcome: z.enum(['COMPLETED', 'PARTIAL', 'FAILED']),
    reason: z.string().trim().max(256).optional()
  })
  .strict();

export interface RecordingUploadRouteOptions {
  uploadServiceDeps?: RecordingUploadServiceDeps;
  authenticateDeviceRequest?: (
    request: FastifyRequest,
    options?: { expectedDeviceId?: string }
  ) => Promise<AuthenticatedDeviceContext>;
}

export function createRecordingUploadRoutes(
  routeOptions?: RecordingUploadRouteOptions
): FastifyPluginAsync {
  const authDeviceFn =
    routeOptions?.authenticateDeviceRequest ??
    ((req: FastifyRequest, opts?: { expectedDeviceId?: string }) =>
      CameraLifecycleService.authenticateDeviceRequest(req, opts));
  const serviceDeps = routeOptions?.uploadServiceDeps;

  return async function recordingUploadPlugin(app: FastifyInstance): Promise<void> {
    /**
     * POST /api/v1/cameras/:cameraId/recording-sessions
     * Creates or idempotently resumes an authenticated camera recording session.
     */
    app.post(
      '/cameras/:cameraId/recording-sessions',
      {
        config: {
          rateLimit: cameraRecordingUploadRateLimitConfig
        }
      },
      async (request: FastifyRequest, reply: FastifyReply) => {
        reply.header('Cache-Control', 'no-store');
        const params = cameraIdParamSchema.safeParse(request.params);
        if (!params.success) {
          throw new ValidationError('Invalid cameraId parameter.', 'INVALID_CAMERA_ID');
        }

        const body = createRecordingSessionBodySchema.safeParse(request.body);
        if (!body.success) {
          throw new ValidationError(
            body.error.errors.map((e) => `${e.path.join('.') || 'body'}: ${e.message}`).join('; '),
            'INVALID_RECORDING_SESSION_REQUEST'
          );
        }

        const authDevice = await authDeviceFn(request, {
          expectedDeviceId: body.data.deviceId
        });

        const result = await RecordingUploadService.createOrResumeRecordingSession(
          {
            authDevice,
            cameraId: params.data.cameraId,
            idempotencyKey: body.data.idempotencyKey,
            triggerSource: body.data.triggerSource,
            captureGeneration: body.data.captureGeneration,
            resolutionSnapshot: body.data.resolutionSnapshot,
            fpsSnapshot: body.data.fpsSnapshot,
            codecSnapshot: body.data.codecSnapshot,
            audioIncluded: body.data.audioIncluded,
            leaseDurationSec: body.data.leaseDurationSec,
            ipAddress: resolveClientIp(request),
            userAgent: (request.headers['user-agent'] as string | undefined) || null
          },
          serviceDeps
        );

        return reply
          .status(result.idempotentReplay ? 200 : 201)
          .send(createSuccessResponse(result));
      }
    );

    /**
     * POST /api/v1/cameras/:cameraId/recording-sessions/:sessionId/segments/presign
     * Reserves recording quota and issues a short-lived presigned PUT URL for one keyframe-aligned segment.
     */
    app.post(
      '/cameras/:cameraId/recording-sessions/:sessionId/segments/presign',
      {
        config: {
          rateLimit: cameraRecordingUploadRateLimitConfig
        }
      },
      async (request: FastifyRequest, reply: FastifyReply) => {
        reply.header('Cache-Control', 'no-store');
        const params = sessionParamSchema.safeParse(request.params);
        if (!params.success) {
          throw new ValidationError('Invalid cameraId or sessionId parameter.', 'INVALID_PARAMS');
        }

        const body = presignSegmentBodySchema.safeParse(request.body);
        if (!body.success) {
          throw new ValidationError(
            body.error.errors.map((e) => `${e.path.join('.') || 'body'}: ${e.message}`).join('; '),
            'INVALID_SEGMENT_PRESIGN_REQUEST'
          );
        }

        const authDevice = await authDeviceFn(request, {
          expectedDeviceId: body.data.deviceId
        });

        const startedAt = new Date(body.data.startedAt);
        const endedAt = body.data.endedAt ? new Date(body.data.endedAt) : null;
        const startPtsUs =
          body.data.startPtsUs !== undefined && body.data.startPtsUs !== null
            ? BigInt(body.data.startPtsUs)
            : null;
        const endPtsUs =
          body.data.endPtsUs !== undefined && body.data.endPtsUs !== null
            ? BigInt(body.data.endPtsUs)
            : null;
        const expectedBytes = BigInt(body.data.expectedBytes);

        const result = await RecordingUploadService.reserveAndPresignSegmentUpload(
          {
            authDevice,
            cameraId: params.data.cameraId,
            recordingSessionId: params.data.sessionId,
            sequenceNumber: body.data.sequenceNumber,
            idempotencyKey: body.data.idempotencyKey,
            startedAt,
            endedAt,
            durationMs: body.data.durationMs,
            startPtsUs,
            endPtsUs,
            keyframeCount: body.data.keyframeCount,
            codecProfileLevel: body.data.codecProfileLevel,
            expectedBytes,
            sha256Hex: body.data.sha256Hex,
            contentMd5Base64: body.data.contentMd5Base64,
            ipAddress: resolveClientIp(request),
            userAgent: (request.headers['user-agent'] as string | undefined) || null
          },
          serviceDeps
        );

        return reply.status(200).send(createSuccessResponse(result));
      }
    );

    /**
     * POST /api/v1/cameras/:cameraId/recording-sessions/:sessionId/segments/:sequenceNumber/finalize
     * Independently verifies uploaded cloud object via HEAD Object and commits quota & READY state.
     */
    app.post(
      '/cameras/:cameraId/recording-sessions/:sessionId/segments/:sequenceNumber/finalize',
      {
        config: {
          rateLimit: cameraRecordingUploadRateLimitConfig
        }
      },
      async (request: FastifyRequest, reply: FastifyReply) => {
        reply.header('Cache-Control', 'no-store');
        const params = segmentFinalizeParamSchema.safeParse(request.params);
        if (!params.success) {
          throw new ValidationError('Invalid finalize route parameters.', 'INVALID_PARAMS');
        }

        const body = finalizeSegmentBodySchema.safeParse(request.body);
        if (!body.success) {
          throw new ValidationError(
            body.error.errors.map((e) => `${e.path.join('.') || 'body'}: ${e.message}`).join('; '),
            'INVALID_SEGMENT_FINALIZE_REQUEST'
          );
        }

        const authDevice = await authDeviceFn(request, {
          expectedDeviceId: body.data.deviceId
        });

        const result = await RecordingUploadService.finalizeSegmentUpload(
          {
            authDevice,
            cameraId: params.data.cameraId,
            recordingSessionId: params.data.sessionId,
            sequenceNumber: params.data.sequenceNumber,
            attemptNumber: body.data.attemptNumber,
            ipAddress: resolveClientIp(request),
            userAgent: (request.headers['user-agent'] as string | undefined) || null
          },
          serviceDeps
        );

        return reply.status(200).send(createSuccessResponse(result));
      }
    );

    /**
     * POST /api/v1/cameras/:cameraId/recording-sessions/:sessionId/complete
     * Transitions an active recording session to COMPLETED, PARTIAL, or FAILED.
     */
    app.post(
      '/cameras/:cameraId/recording-sessions/:sessionId/complete',
      {
        config: {
          rateLimit: cameraRecordingUploadRateLimitConfig
        }
      },
      async (request: FastifyRequest, reply: FastifyReply) => {
        reply.header('Cache-Control', 'no-store');
        const params = sessionParamSchema.safeParse(request.params);
        if (!params.success) {
          throw new ValidationError('Invalid cameraId or sessionId parameter.', 'INVALID_PARAMS');
        }

        const body = completeSessionBodySchema.safeParse(request.body);
        if (!body.success) {
          throw new ValidationError(
            body.error.errors.map((e) => `${e.path.join('.') || 'body'}: ${e.message}`).join('; '),
            'INVALID_SESSION_COMPLETE_REQUEST'
          );
        }

        const authDevice = await authDeviceFn(request, {
          expectedDeviceId: body.data.deviceId
        });

        const result = await RecordingUploadService.completeRecordingSession(
          {
            authDevice,
            cameraId: params.data.cameraId,
            recordingSessionId: params.data.sessionId,
            outcome: body.data.outcome,
            reason: body.data.reason,
            ipAddress: resolveClientIp(request),
            userAgent: (request.headers['user-agent'] as string | undefined) || null
          },
          serviceDeps
        );

        return reply.status(200).send(createSuccessResponse(result));
      }
    );
  };
}

export const recordingUploadRoutes = createRecordingUploadRoutes();
