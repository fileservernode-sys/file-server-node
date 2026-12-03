import {
  CameraAuditEventType,
  CameraStatus,
  CameraStreamSessionStatus
} from '@prisma/client';
import { prisma } from '../config/database.js';
import { config } from '../config/env.js';
import {
  TurnConfigValidationResult,
  validateTurnConfiguration,
  computeCoturnHmacSha1Credential
} from '../config/turn_config.js';
import { AppError, ForbiddenError, NotFoundError } from '../errors/app-error.js';
import { appLogger } from '../observability/logger.js';
import { CameraService } from './camera_service.js';
import { EntitlementService } from './billing/entitlement_service.js';
import { defaultCameraSignalingService } from './camera_signaling_service.js';

export { validateTurnConfiguration, computeCoturnHmacSha1Credential };
export type { TurnConfigValidationResult };

export interface IceServerResponseEntry {
  urls: string[];
  username?: string;
  credential?: string;
  credentialType?: 'password';
  hasEphemeralCredentials?: boolean;
  expiresAtEpochSec?: number;
}

export interface EphemeralTurnCredentialsResult {
  cameraId: string;
  sessionId: string;
  realm: string;
  ttlSeconds: number;
  expiresAt: string;
  expiresAtEpochSec: number;
  iceServers: IceServerResponseEntry[];
}

export type TurnCallerActor =
  | { actorType: 'USER'; userId: string }
  | { actorType: 'DEVICE'; userId: string; deviceId: string };

const CONNECTABLE_CAMERA_STATUSES = new Set<CameraStatus>([
  CameraStatus.CONNECTING,
  CameraStatus.ONLINE,
  CameraStatus.STREAMING,
  CameraStatus.RECONNECTING
]);

const TERMINAL_SESSION_STATUSES = new Set<CameraStreamSessionStatus>([
  CameraStreamSessionStatus.ENDED,
  CameraStreamSessionStatus.REVOKED,
  CameraStreamSessionStatus.FAILED,
  CameraStreamSessionStatus.TIMED_OUT
]);

export class TurnCredentialService {
  /**
   * Issues short-lived, session-bound Coturn REST credentials exclusively for an authenticated,
   * authorized Camera viewing session belonging to the target Camera.
   */
  public static async issueCredentialsForAuthorizedSession(input: {
    cameraId: string;
    sessionId: string;
    actor: TurnCallerActor;
    context?: {
      ip?: string;
      userAgent?: string;
      now?: Date;
      configOverride?: Record<string, any>;
    };
  }): Promise<EphemeralTurnCredentialsResult> {
    const now = input.context?.now ?? new Date();
    const { cameraId, sessionId, actor } = input;

    // 1. Validate Camera existence & caller ownership
    const camera = await prisma.cameraInstance.findUnique({
      where: { id: cameraId }
    });

    if (!camera || camera.userId !== actor.userId) {
      await CameraService.recordAuditEvent({
        cameraInstanceId: camera?.id ?? null,
        userId: actor.userId,
        actorType: actor.actorType,
        eventType: CameraAuditEventType.VIEWING_ACCESS_DENIED,
        action: 'REQUEST_TURN_CREDENTIALS',
        result: 'DENIED',
        ipAddress: input.context?.ip,
        userAgent: input.context?.userAgent,
        metadata: { reason: 'camera_not_found_or_unowned', claimedCameraId: cameraId }
      });
      if (actor.actorType === 'USER') {
        throw new NotFoundError('Camera instance not found');
      }
      throw new ForbiddenError('Authenticated device is not authorized for this camera.', 'CAMERA_OWNERSHIP_DENIED');
    }

    if (actor.actorType === 'DEVICE' && (!camera.deviceId || camera.deviceId !== actor.deviceId)) {
      await CameraService.recordAuditEvent({
        cameraInstanceId: camera.id,
        userId: actor.userId,
        actorType: 'DEVICE',
        eventType: CameraAuditEventType.VIEWING_ACCESS_DENIED,
        action: 'REQUEST_TURN_CREDENTIALS',
        result: 'DENIED',
        ipAddress: input.context?.ip,
        userAgent: input.context?.userAgent,
        metadata: { reason: 'device_camera_mismatch', deviceId: actor.deviceId }
      });
      throw new ForbiddenError('Device is not linked to this camera.', 'DEVICE_CAMERA_MISMATCH');
    }

    if (!CONNECTABLE_CAMERA_STATUSES.has(camera.status)) {
      await CameraService.recordAuditEvent({
        cameraInstanceId: camera.id,
        userId: actor.userId,
        actorType: actor.actorType,
        eventType: CameraAuditEventType.VIEWING_ACCESS_DENIED,
        action: 'REQUEST_TURN_CREDENTIALS',
        result: 'DENIED',
        ipAddress: input.context?.ip,
        userAgent: input.context?.userAgent,
        metadata: { reason: 'camera_unavailable', cameraStatus: camera.status }
      });
      throw new ForbiddenError(
        `Camera is in ${camera.status} state and cannot issue TURN relay credentials.`,
        'CAMERA_NOT_AVAILABLE'
      );
    }

    // 2. Validate viewing session binding to cameraId and owner/viewer
    const session = await prisma.cameraStreamSession.findUnique({
      where: { id: sessionId }
    });

    if (!session) {
      await CameraService.recordAuditEvent({
        cameraInstanceId: camera.id,
        userId: actor.userId,
        actorType: actor.actorType,
        eventType: CameraAuditEventType.VIEWING_ACCESS_DENIED,
        action: 'REQUEST_TURN_CREDENTIALS',
        result: 'DENIED',
        ipAddress: input.context?.ip,
        userAgent: input.context?.userAgent,
        metadata: { reason: 'session_not_found' }
      });
      throw new ForbiddenError('Authorized camera viewing session is required.', 'VIEWING_SESSION_REQUIRED');
    }

    if (session.cameraInstanceId !== camera.id || session.viewerUserId !== actor.userId) {
      await CameraService.recordAuditEvent({
        cameraInstanceId: camera.id,
        userId: actor.userId,
        actorType: actor.actorType,
        eventType: CameraAuditEventType.VIEWING_ACCESS_DENIED,
        action: 'REQUEST_TURN_CREDENTIALS',
        result: 'DENIED',
        ipAddress: input.context?.ip,
        userAgent: input.context?.userAgent,
        metadata: { reason: 'session_ownership_mismatch', sessionId: session.id }
      });
      throw new ForbiddenError('Viewing session does not belong to target camera or viewer.', 'SESSION_OWNERSHIP_MISMATCH');
    }

    if (TERMINAL_SESSION_STATUSES.has(session.status)) {
      const code = session.status === CameraStreamSessionStatus.REVOKED
        ? 'SESSION_REVOKED'
        : session.status === CameraStreamSessionStatus.TIMED_OUT
          ? 'SESSION_EXPIRED'
          : 'SESSION_ENDED';
      await CameraService.recordAuditEvent({
        cameraInstanceId: camera.id,
        userId: actor.userId,
        actorType: actor.actorType,
        eventType: CameraAuditEventType.VIEWING_ACCESS_DENIED,
        action: 'REQUEST_TURN_CREDENTIALS',
        result: 'DENIED',
        ipAddress: input.context?.ip,
        userAgent: input.context?.userAgent,
        metadata: { reason: code, sessionId: session.id }
      });
      throw new ForbiddenError(`Viewing session is no longer active (${session.status}).`, code);
    }

    if (!session.expiresAt || session.expiresAt <= now) {
      try {
        await prisma.cameraStreamSession.update({
          where: { id: session.id },
          data: {
            status: CameraStreamSessionStatus.TIMED_OUT,
            endedAt: now,
            terminationReason: 'TOKEN_EXPIRED'
          }
        });
      } catch {
        // Non-blocking status sync; issuance still fails closed
      }
      await CameraService.recordAuditEvent({
        cameraInstanceId: camera.id,
        userId: actor.userId,
        actorType: actor.actorType,
        eventType: CameraAuditEventType.VIEWING_ACCESS_DENIED,
        action: 'REQUEST_TURN_CREDENTIALS',
        result: 'DENIED',
        ipAddress: input.context?.ip,
        userAgent: input.context?.userAgent,
        metadata: { reason: 'SESSION_EXPIRED', sessionId: session.id }
      });
      throw new ForbiddenError('Viewing session has expired.', 'SESSION_EXPIRED');
    }

    // 3. Verify active Camera streaming entitlement
    const entitlements = await EntitlementService.resolveUserEntitlements(actor.userId);
    const hasStreaming = entitlements.camera?.liveStreamingEnabled ?? entitlements.cameraStreaming ?? false;
    if (!hasStreaming) {
      await CameraService.recordAuditEvent({
        cameraInstanceId: camera.id,
        userId: actor.userId,
        actorType: actor.actorType,
        eventType: CameraAuditEventType.VIEWING_ACCESS_DENIED,
        action: 'REQUEST_TURN_CREDENTIALS',
        result: 'DENIED',
        ipAddress: input.context?.ip,
        userAgent: input.context?.userAgent,
        metadata: { reason: 'streaming_not_entitled', sessionId: session.id }
      });
      throw new ForbiddenError(
        'Live camera streaming requires an active Camera or Unified Pro subscription.',
        'CAMERA_STREAMING_NOT_ENTITLED'
      );
    }

    // 4. Enforce viewer concurrency limit
    const maxViewers = config.CAMERA_SIGNALING_MAX_VIEWERS_PER_CAMERA;
    const activeDbSessions = await prisma.cameraStreamSession.count({
      where: {
        cameraInstanceId: camera.id,
        status: {
          in: [
            CameraStreamSessionStatus.INITIATED,
            CameraStreamSessionStatus.NEGOTIATING,
            CameraStreamSessionStatus.ACTIVE
          ]
        },
        expiresAt: { gt: now }
      }
    });
    const liveSignalingViewers = defaultCameraSignalingService.countLiveViewersForCamera(camera.id);
    if (activeDbSessions > maxViewers || liveSignalingViewers > maxViewers) {
      await CameraService.recordAuditEvent({
        cameraInstanceId: camera.id,
        userId: actor.userId,
        actorType: actor.actorType,
        eventType: CameraAuditEventType.VIEWING_ACCESS_DENIED,
        action: 'REQUEST_TURN_CREDENTIALS',
        result: 'DENIED',
        ipAddress: input.context?.ip,
        userAgent: input.context?.userAgent,
        metadata: {
          reason: 'viewer_capacity_exceeded',
          activeDbSessions,
          liveSignalingViewers,
          maxViewers
        }
      });
      throw new ForbiddenError('Maximum concurrent viewers reached for this camera.', 'VIEWER_CAPACITY_EXCEEDED');
    }

    // 5. Fail-closed TURN infrastructure validation (no public fallback, no dev fallback)
    const turnValidation = validateTurnConfiguration(input.context?.configOverride);
    const mergedCfg = { ...config, ...(input.context?.configOverride || {}) } as Record<string, any>;
    const sharedSecret = typeof mergedCfg.TURN_SHARED_SECRET === 'string' ? mergedCfg.TURN_SHARED_SECRET.trim() : '';

    if (!turnValidation.valid || !sharedSecret) {
      appLogger.warn('TURN credential request rejected because TURN infrastructure configuration is unavailable', {
        operation: 'TURN_CREDENTIAL_ISSUANCE',
        cameraId: camera.id,
        errorCode: 'TURN_UNAVAILABLE',
        metadata: { errorsCount: turnValidation.errors.length }
      });
      throw new AppError(
        'TURN relay infrastructure is not configured or unavailable.',
        503,
        'TURN_UNAVAILABLE'
      );
    }

    // 6. Generate ephemeral HMAC-SHA1 credential bounded strictly by session expiry & configured TTL
    const nowEpochSec = Math.floor(now.getTime() / 1000);
    const sessionExpiryEpochSec = Math.floor(session.expiresAt.getTime() / 1000);
    const remainingSessionSec = sessionExpiryEpochSec - nowEpochSec;
    if (remainingSessionSec <= 0) {
      throw new ForbiddenError('Viewing session has expired.', 'SESSION_EXPIRED');
    }

    const effectiveTtlSeconds = Math.min(turnValidation.ttlSeconds, remainingSessionSec);
    const expiresAtEpochSec = nowEpochSec + effectiveTtlSeconds;
    const expiresAtDate = new Date(expiresAtEpochSec * 1000);
    const roleTag = actor.actorType === 'DEVICE' ? 'CAMERA' : 'VIEWER';
    const username = `${expiresAtEpochSec}:${actor.userId}:${session.id}:${roleTag}`;
    const credential = computeCoturnHmacSha1Credential(sharedSecret, username);

    const stunUrls: string[] = [];
    const turnUrls: string[] = [];
    for (const host of turnValidation.publicHosts) {
      stunUrls.push(`stun:${host}:${turnValidation.udpPort}`);
      turnUrls.push(`turn:${host}:${turnValidation.udpPort}?transport=udp`);
      turnUrls.push(`turn:${host}:${turnValidation.tcpPort}?transport=tcp`);
      if (turnValidation.tlsEnabled) {
        const effectiveTlsHost = turnValidation.tlsHost || host;
        turnUrls.push(`turns:${effectiveTlsHost}:${turnValidation.tlsPort}?transport=tcp`);
      }
    }

    const iceServers: IceServerResponseEntry[] = [
      { urls: Array.from(new Set(stunUrls)) },
      {
        urls: Array.from(new Set(turnUrls)),
        username,
        credential,
        credentialType: 'password',
        hasEphemeralCredentials: true,
        expiresAtEpochSec
      }
    ];

    // 7. Record privacy-safe operational audit event (NEVER logs secret, username, credential, or URLs)
    await CameraService.recordAuditEvent({
      cameraInstanceId: camera.id,
      userId: actor.userId,
      actorType: actor.actorType,
      eventType: CameraAuditEventType.TURN_CREDENTIALS_ISSUED,
      action: 'ISSUE_TURN_CREDENTIALS',
      result: 'SUCCESS',
      ipAddress: input.context?.ip,
      userAgent: input.context?.userAgent,
      metadata: {
        sessionId: session.id,
        role: roleTag,
        ttlSeconds: effectiveTtlSeconds,
        expiresAtEpochSec,
        tlsEnabled: turnValidation.tlsEnabled
      }
    });

    return {
      cameraId: camera.id,
      sessionId: session.id,
      realm: turnValidation.realm,
      ttlSeconds: effectiveTtlSeconds,
      expiresAt: expiresAtDate.toISOString(),
      expiresAtEpochSec,
      iceServers
    };
  }
}
