/**
 * ZDEXCLOUD — AUTHENTICATED RECORDING UPLOAD & FINALIZATION SERVICE (Phase 24.4)
 *
 * Orchestrates:
 * - Recording session creation & resumption (`createOrResumeRecordingSession`)
 * - Quota-checked segment reservation & single-use presigned PUT issuance (`reserveAndPresignSegmentUpload`)
 * - Independent `HEAD Object` verification & atomic transactional finalization (`finalizeSegmentUpload`)
 * - Bounded session completion (`completeRecordingSession`)
 *
 * Security Invariants:
 * 1. Device + Camera + Account ownership enforced via `AuthenticatedDeviceContext` (`authenticateDeviceRequest`).
 * 2. Active `CAMERA_RECORDING` entitlement and storage enablement enforced fail-closed.
 * 3. Server-generated opaque tenant-scoped object keys; zero client bucket/key/URL control.
 * 4. Client size/ETag claims on finalize are strictly ignored; `OBJECT_STORE_HEAD` verification
 *    from cloud storage is mandatory before `RecordingQuotaService.commitVerifiedSegmentBytes`.
 * 5. Sensitive presigned URLs, keys, and credentials never appear in audit metadata or error payloads.
 */

import crypto from 'node:crypto';
import {
  CameraAuditEventType,
  CameraInstance,
  CameraStatus,
  RecordingEncryptionMode,
  RecordingSegmentStatus,
  RecordingSessionStatus,
  RecordingStorageObjectStatus,
  RecordingStorageProvider,
  RecordingTriggerSource,
  RecordingUploadAttemptStatus,
  RecordingUploadProtocol,
  UserStatus
} from '@prisma/client';
import { prisma } from '../config/database.js';
import { config } from '../config/env.js';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  RecordingEntitlementError,
  RecordingQuotaExceededError,
  ValidationError
} from '../errors/app-error.js';
import { CameraService } from './camera_service.js';
import { type AuthenticatedDeviceContext } from './camera_lifecycle_service.js';
import {
  MAX_RECORDING_SEGMENT_BYTES,
  buildTenantRecordingObjectKey,
  createRecordingObjectStorageAdapterFromConfig,
  verifyHeadObjectIntegrity,
  type RecordingObjectStorageAdapter
} from './recording_object_storage_adapter.js';
import {
  RecordingQuotaService,
  createPrismaQuotaTxAdapter,
  projectRecordingSegmentForCustomer,
  projectRecordingSessionForCustomer,
  type AuthoritativeRecordingQuotaContext,
  type RecordingQuotaTxAdapter
} from './recording_quota_service.js';

export const DEFAULT_SESSION_LEASE_SEC = 600;
export const MAX_SESSION_LEASE_SEC = 1800;
export const MAX_SEGMENT_DURATION_MS = 120_000;
export const MAX_UPLOAD_ATTEMPTS_PER_SEGMENT = 8;

const ACTIVE_RECORDING_SESSION_STATUSES: RecordingSessionStatus[] = [
  RecordingSessionStatus.INITIALIZING,
  RecordingSessionStatus.RECORDING,
  RecordingSessionStatus.STOPPING,
  RecordingSessionStatus.FINALIZING
];

const TERMINAL_SEGMENT_STATUSES: RecordingSegmentStatus[] = [
  RecordingSegmentStatus.FAILED,
  RecordingSegmentStatus.ORPHANED,
  RecordingSegmentStatus.DELETING,
  RecordingSegmentStatus.DELETED
];

export interface RecordingSessionRecord {
  id: string;
  userId: string;
  cameraInstanceId: string | null;
  deviceId: string | null;
  installationIdSnapshot: string | null;
  cameraNameSnapshot: string | null;
  captureGeneration: number | null;
  triggerSource: RecordingTriggerSource;
  status: RecordingSessionStatus;
  resolutionSnapshot: string | null;
  fpsSnapshot: number | null;
  codecSnapshot: string;
  audioIncluded: boolean;
  startedAt: Date;
  endedAt: Date | null;
  lastSegmentAt: Date | null;
  totalDurationMs: bigint;
  totalCommittedBytes: bigint;
  segmentCount: number;
  lastSequenceNumber: number;
  maxDurationSeconds: number;
  retentionExpiresAt: Date | null;
  idempotencyKey: string;
  leaseExpiresAt: Date | null;
  deletedAt: Date | null;
  version: number;
}

export interface RecordingSegmentRecord {
  id: string;
  recordingSessionId: string;
  userId: string;
  sequenceNumber: number;
  status: RecordingSegmentStatus;
  startedAt: Date;
  endedAt: Date | null;
  durationMs: number;
  startPtsUs: bigint | null;
  endPtsUs: bigint | null;
  keyframeCount: number;
  codecProfileLevel: string | null;
  containerFormat: string;
  expectedMaxBytes: bigint;
  verifiedBytes: bigint | null;
  sha256Hex: string | null;
  idempotencyKey: string;
  deletedAt: Date | null;
}

export interface RecordingStorageObjectRecord {
  id: string;
  segmentId: string;
  userId: string;
  storageProvider: RecordingStorageProvider;
  region: string;
  bucketName: string;
  objectKey: string;
  objectVersionId: string | null;
  etag: string | null;
  verifiedChecksumSha256Base64: string | null;
  contentType: string;
  sizeBytes: bigint;
  encryptionMode: RecordingEncryptionMode;
  kmsKeyId: string | null;
  keyVersion: number;
  status: RecordingStorageObjectStatus;
  deleteRetryCount: number;
  lastDeleteError: string | null;
  deletedAt: Date | null;
}

export interface RecordingUploadAttemptRecord {
  id: string;
  segmentId: string;
  userId: string;
  deviceId: string | null;
  attemptNumber: number;
  uploadProtocol: RecordingUploadProtocol;
  presignedIssuedAt: Date;
  presignedExpiresAt: Date;
  status: RecordingUploadAttemptStatus;
  reportedBytes: bigint | null;
  failureCode: string | null;
  completedAt: Date | null;
}

export interface RecordingUploadTx {
  readonly quotaAdapter: RecordingQuotaTxAdapter;

  findUserStatusById(userId: string): Promise<{ id: string; status: UserStatus } | null>;
  findCameraById(cameraId: string): Promise<CameraInstance | null>;

  findSessionById(sessionId: string): Promise<RecordingSessionRecord | null>;
  findSessionByIdempotencyKey(idempotencyKey: string): Promise<RecordingSessionRecord | null>;
  countOtherActiveRecordingCameras(userId: string, excludeCameraId: string): Promise<number>;
  createSession(data: Omit<RecordingSessionRecord, 'id' | 'endedAt' | 'lastSegmentAt' | 'totalDurationMs' | 'totalCommittedBytes' | 'segmentCount' | 'lastSequenceNumber' | 'deletedAt' | 'version'> & { id?: string }): Promise<RecordingSessionRecord>;
  updateSession(sessionId: string, expectedVersion: number, patch: Partial<RecordingSessionRecord>): Promise<RecordingSessionRecord>;

  findSegmentBySessionAndSeq(sessionId: string, sequenceNumber: number): Promise<RecordingSegmentRecord | null>;
  findSegmentByIdempotencyKey(idempotencyKey: string): Promise<RecordingSegmentRecord | null>;
  countNonReadySegmentsInSession(sessionId: string): Promise<number>;
  createSegment(data: Omit<RecordingSegmentRecord, 'id' | 'verifiedBytes' | 'deletedAt'> & { id: string }): Promise<RecordingSegmentRecord>;
  updateSegment(segmentId: string, patch: Partial<RecordingSegmentRecord>): Promise<RecordingSegmentRecord>;

  findStorageObjectBySegmentId(segmentId: string): Promise<RecordingStorageObjectRecord | null>;
  createStorageObject(data: Omit<RecordingStorageObjectRecord, 'id' | 'objectVersionId' | 'etag' | 'verifiedChecksumSha256Base64' | 'kmsKeyId' | 'keyVersion' | 'deleteRetryCount' | 'lastDeleteError' | 'deletedAt'>): Promise<RecordingStorageObjectRecord>;
  updateStorageObject(storageObjectId: string, patch: Partial<RecordingStorageObjectRecord>): Promise<RecordingStorageObjectRecord>;

  listAttemptsBySegment(segmentId: string): Promise<RecordingUploadAttemptRecord[]>;
  createUploadAttempt(data: Omit<RecordingUploadAttemptRecord, 'id' | 'reportedBytes' | 'failureCode' | 'completedAt'>): Promise<RecordingUploadAttemptRecord>;
  updateUploadAttempt(attemptId: string, patch: Partial<RecordingUploadAttemptRecord>): Promise<RecordingUploadAttemptRecord>;
  cancelOpenAttemptsForSegment(segmentId: string, reasonCode: string, completedAt: Date): Promise<void>;

  recordAuditEvent(params: {
    cameraInstanceId?: string | null;
    userId?: string | null;
    actorType?: string;
    eventType: CameraAuditEventType;
    action: string;
    result?: string;
    ipAddress?: string | null;
    userAgent?: string | null;
    metadata?: Record<string, any>;
  }): Promise<void>;
}

export type RecordingUploadTxRunner = <T>(
  fn: (tx: RecordingUploadTx) => Promise<T>
) => Promise<T>;

export interface RecordingUploadServiceDeps {
  runInTransaction?: RecordingUploadTxRunner;
  resolveQuotaContext?: (userId: string) => Promise<AuthoritativeRecordingQuotaContext>;
  getStorageAdapter?: () => RecordingObjectStorageAdapter;
  recordAuditOutsideTx?: typeof CameraService.recordAuditEvent;
  now?: () => Date;
}

function createPrismaRecordingUploadTx(tx: any): RecordingUploadTx {
  const quotaAdapter = createPrismaQuotaTxAdapter(tx);
  return {
    quotaAdapter,

    async findUserStatusById(userId) {
      return tx.user.findUnique({
        where: { id: userId },
        select: { id: true, status: true }
      });
    },

    async findCameraById(cameraId) {
      return tx.cameraInstance.findUnique({
        where: { id: cameraId }
      });
    },

    async findSessionById(sessionId) {
      return tx.cameraRecordingSession.findUnique({
        where: { id: sessionId }
      });
    },

    async findSessionByIdempotencyKey(idempotencyKey) {
      return tx.cameraRecordingSession.findUnique({
        where: { idempotencyKey }
      });
    },

    async countOtherActiveRecordingCameras(userId, excludeCameraId) {
      const grouped = await tx.cameraRecordingSession.groupBy({
        by: ['cameraInstanceId'],
        where: {
          userId,
          deletedAt: null,
          status: { in: ACTIVE_RECORDING_SESSION_STATUSES },
          cameraInstanceId: { not: excludeCameraId }
        }
      });
      return grouped.length;
    },

    async createSession(data) {
      return tx.cameraRecordingSession.create({
        data: {
          ...(data.id ? { id: data.id } : {}),
          userId: data.userId,
          cameraInstanceId: data.cameraInstanceId,
          deviceId: data.deviceId,
          installationIdSnapshot: data.installationIdSnapshot,
          cameraNameSnapshot: data.cameraNameSnapshot,
          captureGeneration: data.captureGeneration,
          triggerSource: data.triggerSource,
          status: data.status,
          resolutionSnapshot: data.resolutionSnapshot,
          fpsSnapshot: data.fpsSnapshot,
          codecSnapshot: data.codecSnapshot,
          audioIncluded: false,
          startedAt: data.startedAt,
          maxDurationSeconds: data.maxDurationSeconds,
          retentionExpiresAt: data.retentionExpiresAt,
          idempotencyKey: data.idempotencyKey,
          leaseExpiresAt: data.leaseExpiresAt
        }
      });
    },

    async updateSession(sessionId, expectedVersion, patch) {
      const res = await tx.cameraRecordingSession.updateMany({
        where: { id: sessionId, version: expectedVersion },
        data: {
          ...(patch.status !== undefined ? { status: patch.status } : {}),
          ...(patch.endedAt !== undefined ? { endedAt: patch.endedAt } : {}),
          ...(patch.lastSegmentAt !== undefined ? { lastSegmentAt: patch.lastSegmentAt } : {}),
          ...(patch.totalDurationMs !== undefined ? { totalDurationMs: patch.totalDurationMs } : {}),
          ...(patch.totalCommittedBytes !== undefined ? { totalCommittedBytes: patch.totalCommittedBytes } : {}),
          ...(patch.segmentCount !== undefined ? { segmentCount: patch.segmentCount } : {}),
          ...(patch.lastSequenceNumber !== undefined ? { lastSequenceNumber: patch.lastSequenceNumber } : {}),
          ...(patch.leaseExpiresAt !== undefined ? { leaseExpiresAt: patch.leaseExpiresAt } : {}),
          version: { increment: 1 }
        }
      });
      if (!res || res.count === 0) {
        throw new ConflictError(
          'Concurrent recording session update detected.',
          'RECORDING_SESSION_CONFLICT'
        );
      }
      const updated = await tx.cameraRecordingSession.findUnique({ where: { id: sessionId } });
      if (!updated) {
        throw new NotFoundError('Recording session disappeared during update.');
      }
      return updated;
    },

    async findSegmentBySessionAndSeq(sessionId, sequenceNumber) {
      return tx.cameraRecordingSegment.findUnique({
        where: {
          recordingSessionId_sequenceNumber: {
            recordingSessionId: sessionId,
            sequenceNumber
          }
        }
      });
    },

    async findSegmentByIdempotencyKey(idempotencyKey) {
      return tx.cameraRecordingSegment.findUnique({
        where: { idempotencyKey }
      });
    },

    async countNonReadySegmentsInSession(sessionId) {
      return tx.cameraRecordingSegment.count({
        where: {
          recordingSessionId: sessionId,
          deletedAt: null,
          status: { not: RecordingSegmentStatus.READY }
        }
      });
    },

    async createSegment(data) {
      return tx.cameraRecordingSegment.create({
        data: {
          id: data.id,
          recordingSessionId: data.recordingSessionId,
          userId: data.userId,
          sequenceNumber: data.sequenceNumber,
          status: data.status,
          startedAt: data.startedAt,
          endedAt: data.endedAt,
          durationMs: data.durationMs,
          startPtsUs: data.startPtsUs,
          endPtsUs: data.endPtsUs,
          keyframeCount: data.keyframeCount,
          codecProfileLevel: data.codecProfileLevel,
          containerFormat: data.containerFormat,
          expectedMaxBytes: data.expectedMaxBytes,
          sha256Hex: data.sha256Hex,
          idempotencyKey: data.idempotencyKey
        }
      });
    },

    async updateSegment(segmentId, patch) {
      return tx.cameraRecordingSegment.update({
        where: { id: segmentId },
        data: {
          ...(patch.status !== undefined ? { status: patch.status } : {}),
          ...(patch.endedAt !== undefined ? { endedAt: patch.endedAt } : {}),
          ...(patch.verifiedBytes !== undefined ? { verifiedBytes: patch.verifiedBytes } : {}),
          ...(patch.deletedAt !== undefined ? { deletedAt: patch.deletedAt } : {})
        }
      });
    },

    async findStorageObjectBySegmentId(segmentId) {
      return tx.recordingStorageObject.findUnique({
        where: { segmentId }
      });
    },

    async createStorageObject(data) {
      return tx.recordingStorageObject.create({
        data: {
          segmentId: data.segmentId,
          userId: data.userId,
          storageProvider: data.storageProvider,
          region: data.region,
          bucketName: data.bucketName,
          objectKey: data.objectKey,
          contentType: data.contentType,
          sizeBytes: data.sizeBytes,
          encryptionMode: data.encryptionMode,
          status: data.status
        }
      });
    },

    async updateStorageObject(storageObjectId, patch) {
      return tx.recordingStorageObject.update({
        where: { id: storageObjectId },
        data: {
          ...(patch.etag !== undefined ? { etag: patch.etag } : {}),
          ...(patch.objectVersionId !== undefined ? { objectVersionId: patch.objectVersionId } : {}),
          ...(patch.verifiedChecksumSha256Base64 !== undefined
            ? { verifiedChecksumSha256Base64: patch.verifiedChecksumSha256Base64 }
            : {}),
          ...(patch.sizeBytes !== undefined ? { sizeBytes: patch.sizeBytes } : {}),
          ...(patch.encryptionMode !== undefined ? { encryptionMode: patch.encryptionMode } : {}),
          ...(patch.status !== undefined ? { status: patch.status } : {}),
          ...(patch.deletedAt !== undefined ? { deletedAt: patch.deletedAt } : {}),
          ...(patch.lastDeleteError !== undefined ? { lastDeleteError: patch.lastDeleteError } : {})
        }
      });
    },

    async listAttemptsBySegment(segmentId) {
      return tx.recordingUploadAttempt.findMany({
        where: { segmentId },
        orderBy: { attemptNumber: 'asc' }
      });
    },

    async createUploadAttempt(data) {
      return tx.recordingUploadAttempt.create({
        data: {
          segmentId: data.segmentId,
          userId: data.userId,
          deviceId: data.deviceId,
          attemptNumber: data.attemptNumber,
          uploadProtocol: data.uploadProtocol,
          presignedIssuedAt: data.presignedIssuedAt,
          presignedExpiresAt: data.presignedExpiresAt,
          status: data.status
        }
      });
    },

    async updateUploadAttempt(attemptId, patch) {
      return tx.recordingUploadAttempt.update({
        where: { id: attemptId },
        data: {
          ...(patch.status !== undefined ? { status: patch.status } : {}),
          ...(patch.reportedBytes !== undefined ? { reportedBytes: patch.reportedBytes } : {}),
          ...(patch.failureCode !== undefined ? { failureCode: patch.failureCode } : {}),
          ...(patch.completedAt !== undefined ? { completedAt: patch.completedAt } : {})
        }
      });
    },

    async cancelOpenAttemptsForSegment(segmentId, reasonCode, completedAt) {
      await tx.recordingUploadAttempt.updateMany({
        where: {
          segmentId,
          status: { in: [RecordingUploadAttemptStatus.ISSUED, RecordingUploadAttemptStatus.IN_PROGRESS] }
        },
        data: {
          status: RecordingUploadAttemptStatus.CANCELLED,
          failureCode: reasonCode,
          completedAt
        }
      });
    },

    async recordAuditEvent(params) {
      await CameraService.recordAuditEventWithTx(tx, params);
    }
  };
}

const defaultRunInTx: RecordingUploadTxRunner = async (fn) => {
  return prisma.$transaction(
    async (tx: any) => fn(createPrismaRecordingUploadTx(tx)),
    { maxWait: 10000, timeout: 20000 }
  );
};

async function assertAuthorizedRecordingDeviceAndUser(
  tx: RecordingUploadTx,
  authDevice: AuthenticatedDeviceContext,
  cameraId: string,
  context?: { ipAddress?: string | null; userAgent?: string | null }
): Promise<CameraInstance> {
  const user = await tx.findUserStatusById(authDevice.userId);
  if (!user || user.status !== UserStatus.ACTIVE) {
    await tx.recordAuditEvent({
      cameraInstanceId: cameraId,
      userId: authDevice.userId,
      actorType: 'DEVICE',
      eventType: CameraAuditEventType.RECORDING_ACCESS_DENIED,
      action: 'RECORDING_REJECTED_ACCOUNT_NOT_ACTIVE',
      result: 'DENIED',
      ipAddress: context?.ipAddress,
      userAgent: context?.userAgent,
      metadata: { deviceId: authDevice.deviceId, userStatus: user?.status || 'MISSING' }
    });
    throw new ForbiddenError('Account is not active for cloud recording.', 'ACCOUNT_NOT_ACTIVE');
  }

  const camera = await tx.findCameraById(cameraId);
  if (!camera) {
    throw new NotFoundError('Camera instance not found.', 'CAMERA_NOT_FOUND');
  }

  if (camera.userId !== authDevice.userId) {
    await tx.recordAuditEvent({
      cameraInstanceId: cameraId,
      userId: authDevice.userId,
      actorType: 'DEVICE',
      eventType: CameraAuditEventType.RECORDING_ACCESS_DENIED,
      action: 'CROSS_ACCOUNT_RECORDING_DENIED',
      result: 'DENIED',
      ipAddress: context?.ipAddress,
      userAgent: context?.userAgent,
      metadata: {
        authenticatedDeviceId: authDevice.deviceId,
        reason: 'cross_account_camera_mismatch'
      }
    });
    throw new ForbiddenError(
      'Authenticated device does not belong to the owner of this camera.',
      'CROSS_ACCOUNT_RECORDING_DENIED'
    );
  }

  if (!camera.deviceId || camera.deviceId !== authDevice.deviceId) {
    await tx.recordAuditEvent({
      cameraInstanceId: cameraId,
      userId: authDevice.userId,
      actorType: 'DEVICE',
      eventType: CameraAuditEventType.RECORDING_ACCESS_DENIED,
      action: 'UNBOUND_DEVICE_RECORDING_DENIED',
      result: 'DENIED',
      ipAddress: context?.ipAddress,
      userAgent: context?.userAgent,
      metadata: {
        authenticatedDeviceId: authDevice.deviceId,
        boundDeviceId: camera.deviceId || null,
        reason: 'device_not_linked_to_camera'
      }
    });
    throw new ForbiddenError(
      'Authenticated device is not bound to this camera instance.',
      'DEVICE_CAMERA_MISMATCH'
    );
  }

  if (camera.status === CameraStatus.ERROR) {
    throw new ConflictError(
      'Camera instance is in ERROR state and cannot accept recording uploads.',
      'CAMERA_IN_ERROR_STATE'
    );
  }

  return camera;
}

function assertAuthorizedSessionOwnership(
  session: RecordingSessionRecord | null,
  authDevice: AuthenticatedDeviceContext,
  cameraId: string
): RecordingSessionRecord {
  if (!session || session.deletedAt) {
    throw new NotFoundError('Recording session not found.', 'RECORDING_SESSION_NOT_FOUND');
  }

  if (session.userId !== authDevice.userId) {
    throw new ForbiddenError(
      'Recording session belongs to another user.',
      'CROSS_ACCOUNT_RECORDING_DENIED'
    );
  }

  if (session.cameraInstanceId !== cameraId || session.deviceId !== authDevice.deviceId) {
    throw new ForbiddenError(
      'Recording session is bound to a different camera or device.',
      'RECORDING_SESSION_DEVICE_MISMATCH'
    );
  }

  return session;
}

function normalizeSha256HexOrThrow(raw: string): { sha256Hex: string; sha256Base64: string } {
  const cleaned = String(raw || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(cleaned)) {
    throw new ValidationError('sha256Hex must be a valid 64-character hex SHA-256 digest.', 'INVALID_SEGMENT_DIGEST');
  }
  return {
    sha256Hex: cleaned,
    sha256Base64: Buffer.from(cleaned, 'hex').toString('base64')
  };
}

function normalizeOptionalMd5Base64OrThrow(raw?: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const trimmed = raw.trim();
  const decoded = Buffer.from(trimmed, 'base64');
  if (decoded.length !== 16 || decoded.toString('base64') !== trimmed) {
    throw new ValidationError('contentMd5Base64 must be a valid 16-byte Base64 MD5 digest.', 'INVALID_SEGMENT_MD5');
  }
  return trimmed;
}

export class RecordingUploadService {
  private static resolveDeps(deps?: RecordingUploadServiceDeps) {
    return {
      runInTransaction: deps?.runInTransaction ?? defaultRunInTx,
      resolveQuotaContext:
        deps?.resolveQuotaContext ??
        ((userId: string) => RecordingQuotaService.resolveAuthoritativeQuotaContext(userId)),
      getStorageAdapter:
        deps?.getStorageAdapter ??
        (() => createRecordingObjectStorageAdapterFromConfig(config)),
      recordAuditOutsideTx:
        deps?.recordAuditOutsideTx ??
        ((params: Parameters<typeof CameraService.recordAuditEvent>[0]) =>
          CameraService.recordAuditEvent(params)),
      now: deps?.now ?? (() => new Date())
    };
  }

  /**
   * Registers or idempotently resumes a device-authenticated recording session.
   */
  public static async createOrResumeRecordingSession(
    params: {
      authDevice: AuthenticatedDeviceContext;
      cameraId: string;
      idempotencyKey: string;
      triggerSource?: RecordingTriggerSource;
      captureGeneration?: number | null;
      resolutionSnapshot?: string | null;
      fpsSnapshot?: number | null;
      codecSnapshot?: string;
      audioIncluded?: boolean;
      leaseDurationSec?: number;
      ipAddress?: string | null;
      userAgent?: string | null;
    },
    deps?: RecordingUploadServiceDeps
  ) {
    if (params.audioIncluded === true) {
      throw new ValidationError(
        'Audio recording is disabled in the current platform release.',
        'AUDIO_RECORDING_DISABLED'
      );
    }

    const resolvedDeps = this.resolveDeps(deps);
    const storageAdapter = resolvedDeps.getStorageAdapter();
    if (!storageAdapter.isEnabled()) {
      throw new AppError(
        'Recording cloud object storage is disabled.',
        503,
        'RECORDING_STORAGE_DISABLED'
      );
    }

    const quotaContext = await resolvedDeps.resolveQuotaContext(params.authDevice.userId);
    if (!quotaContext.recordingEnabled || quotaContext.entitledQuotaBytes <= 0n) {
      await resolvedDeps.recordAuditOutsideTx({
        cameraInstanceId: params.cameraId,
        userId: params.authDevice.userId,
        actorType: 'DEVICE',
        eventType: CameraAuditEventType.RECORDING_ACCESS_DENIED,
        action: 'RECORDING_SESSION_DENIED_NOT_ENTITLED',
        result: 'DENIED',
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
        metadata: { planCode: quotaContext.planCode }
      });
      throw new RecordingEntitlementError(
        'Active cloud recording subscription is required.',
        'RECORDING_NOT_ENTITLED'
      );
    }

    const now = resolvedDeps.now();
    const leaseSec = Math.min(
      MAX_SESSION_LEASE_SEC,
      Math.max(60, params.leaseDurationSec ?? DEFAULT_SESSION_LEASE_SEC)
    );
    const leaseExpiresAt = new Date(now.getTime() + leaseSec * 1000);
    const retentionExpiresAt = new Date(
      now.getTime() + Math.max(1, quotaContext.entitledRetentionDays) * 86400 * 1000
    );

    return resolvedDeps.runInTransaction(async (tx) => {
      const camera = await assertAuthorizedRecordingDeviceAndUser(
        tx,
        params.authDevice,
        params.cameraId,
        { ipAddress: params.ipAddress, userAgent: params.userAgent }
      );

      const quotaState = await tx.quotaAdapter.ensureAndLockQuotaState(params.authDevice.userId);

      const existing = await tx.findSessionByIdempotencyKey(params.idempotencyKey);
      if (existing) {
        if (
          existing.userId !== params.authDevice.userId ||
          existing.cameraInstanceId !== params.cameraId ||
          existing.deviceId !== params.authDevice.deviceId
        ) {
          await tx.recordAuditEvent({
            cameraInstanceId: params.cameraId,
            userId: params.authDevice.userId,
            actorType: 'DEVICE',
            eventType: CameraAuditEventType.RECORDING_ACCESS_DENIED,
            action: 'RECORDING_SESSION_IDEMPOTENCY_CONFLICT',
            result: 'DENIED',
            ipAddress: params.ipAddress,
            userAgent: params.userAgent
          });
          throw new ConflictError(
            'Recording session idempotency key belongs to another scope.',
            'SESSION_IDEMPOTENCY_CONFLICT'
          );
        }

        let currentSession = existing;
        if (
          ACTIVE_RECORDING_SESSION_STATUSES.includes(existing.status) &&
          (!existing.leaseExpiresAt || existing.leaseExpiresAt < leaseExpiresAt)
        ) {
          currentSession = await tx.updateSession(existing.id, existing.version, {
            leaseExpiresAt
          });
        }

        const totalUsed = quotaState.committedBytes + quotaState.reservedBytes;
        const availableBytes =
          quotaContext.entitledQuotaBytes > totalUsed
            ? quotaContext.entitledQuotaBytes - totalUsed
            : 0n;

        return {
          idempotentReplay: true,
          session: projectRecordingSessionForCustomer(currentSession),
          leaseExpiresAt: currentSession.leaseExpiresAt?.toISOString() ?? null,
          quota: {
            entitledBytes: quotaContext.entitledQuotaBytes.toString(),
            committedBytes: quotaState.committedBytes.toString(),
            reservedBytes: quotaState.reservedBytes.toString(),
            availableBytes: availableBytes.toString()
          }
        };
      }

      const otherActiveCameras = await tx.countOtherActiveRecordingCameras(
        params.authDevice.userId,
        params.cameraId
      );
      if (otherActiveCameras >= quotaContext.maxRecordingCameras) {
        await tx.recordAuditEvent({
          cameraInstanceId: params.cameraId,
          userId: params.authDevice.userId,
          actorType: 'DEVICE',
          eventType: CameraAuditEventType.RECORDING_ACCESS_DENIED,
          action: 'RECORDING_CAMERA_LIMIT_REACHED',
          result: 'DENIED',
          ipAddress: params.ipAddress,
          userAgent: params.userAgent,
          metadata: {
            activeOtherCameras: otherActiveCameras,
            maxRecordingCameras: quotaContext.maxRecordingCameras
          }
        });
        throw new RecordingEntitlementError(
          `Maximum concurrent recording cameras (${quotaContext.maxRecordingCameras}) reached for current plan.`,
          'MAX_RECORDING_CAMERAS_REACHED'
        );
      }

      const created = await tx.createSession({
        userId: params.authDevice.userId,
        cameraInstanceId: params.cameraId,
        deviceId: params.authDevice.deviceId,
        installationIdSnapshot: params.authDevice.installationId || null,
        cameraNameSnapshot: camera.cameraName || null,
        captureGeneration: params.captureGeneration ?? null,
        triggerSource: params.triggerSource ?? RecordingTriggerSource.MANUAL,
        status: RecordingSessionStatus.RECORDING,
        resolutionSnapshot: params.resolutionSnapshot ?? camera.resolution ?? null,
        fpsSnapshot: params.fpsSnapshot ?? camera.fps ?? null,
        codecSnapshot: params.codecSnapshot || 'H264',
        audioIncluded: false,
        startedAt: now,
        maxDurationSeconds: 3600,
        retentionExpiresAt,
        idempotencyKey: params.idempotencyKey,
        leaseExpiresAt
      });

      await tx.recordAuditEvent({
        cameraInstanceId: params.cameraId,
        userId: params.authDevice.userId,
        actorType: 'DEVICE',
        eventType: CameraAuditEventType.RECORDING_SESSION_CREATED,
        action: 'RECORDING_SESSION_CREATED',
        result: 'SUCCESS',
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
        metadata: {
          recordingSessionId: created.id,
          deviceId: params.authDevice.deviceId,
          triggerSource: created.triggerSource
        }
      });

      const totalUsed = quotaState.committedBytes + quotaState.reservedBytes;
      const availableBytes =
        quotaContext.entitledQuotaBytes > totalUsed
          ? quotaContext.entitledQuotaBytes - totalUsed
          : 0n;

      return {
        idempotentReplay: false,
        session: projectRecordingSessionForCustomer(created),
        leaseExpiresAt: created.leaseExpiresAt?.toISOString() ?? null,
        quota: {
          entitledBytes: quotaContext.entitledQuotaBytes.toString(),
          committedBytes: quotaState.committedBytes.toString(),
          reservedBytes: quotaState.reservedBytes.toString(),
          availableBytes: availableBytes.toString()
        }
      };
    });
  }

  /**
   * Reserves segment metadata & quota atomically and returns a short-lived presigned PUT URL.
   * Reuses existing reservation without double-charging quota if retrying an unfinalized segment.
   */
  public static async reserveAndPresignSegmentUpload(
    params: {
      authDevice: AuthenticatedDeviceContext;
      cameraId: string;
      recordingSessionId: string;
      sequenceNumber: number;
      idempotencyKey: string;
      startedAt: Date;
      endedAt?: Date | null;
      durationMs: number;
      startPtsUs?: bigint | null;
      endPtsUs?: bigint | null;
      keyframeCount: number;
      codecProfileLevel?: string | null;
      expectedBytes: bigint;
      sha256Hex: string;
      contentMd5Base64?: string;
      ipAddress?: string | null;
      userAgent?: string | null;
    },
    deps?: RecordingUploadServiceDeps
  ) {
    if (!Number.isInteger(params.sequenceNumber) || params.sequenceNumber < 1) {
      throw new ValidationError('sequenceNumber must be >= 1.', 'INVALID_SEQUENCE_NUMBER');
    }
    if (params.expectedBytes <= 0n || params.expectedBytes > BigInt(MAX_RECORDING_SEGMENT_BYTES)) {
      throw new ValidationError(
        `expectedBytes must be between 1 and ${MAX_RECORDING_SEGMENT_BYTES}.`,
        'INVALID_SEGMENT_SIZE'
      );
    }
    if (!Number.isInteger(params.durationMs) || params.durationMs <= 0 || params.durationMs > MAX_SEGMENT_DURATION_MS) {
      throw new ValidationError('durationMs is outside allowed segment bounds.', 'INVALID_SEGMENT_DURATION');
    }
    if (!Number.isInteger(params.keyframeCount) || params.keyframeCount < 1) {
      throw new ValidationError('keyframeCount must be >= 1 for playable fMP4 segment.', 'INVALID_KEYFRAME_COUNT');
    }

    const { sha256Hex, sha256Base64 } = normalizeSha256HexOrThrow(params.sha256Hex);
    const contentMd5Base64 = normalizeOptionalMd5Base64OrThrow(params.contentMd5Base64);

    const resolvedDeps = this.resolveDeps(deps);
    const storageAdapter = resolvedDeps.getStorageAdapter();
    if (!storageAdapter.isEnabled()) {
      throw new AppError(
        'Recording cloud object storage is disabled.',
        503,
        'RECORDING_STORAGE_DISABLED'
      );
    }

    const quotaContext = await resolvedDeps.resolveQuotaContext(params.authDevice.userId);
    if (!quotaContext.recordingEnabled || quotaContext.entitledQuotaBytes <= 0n) {
      throw new RecordingEntitlementError(
        'Active cloud recording subscription is required.',
        'RECORDING_NOT_ENTITLED'
      );
    }

    const now = resolvedDeps.now();
    const renewedLease = new Date(now.getTime() + DEFAULT_SESSION_LEASE_SEC * 1000);

    try {
      return await resolvedDeps.runInTransaction(async (tx) => {
        await assertAuthorizedRecordingDeviceAndUser(tx, params.authDevice, params.cameraId, {
          ipAddress: params.ipAddress,
          userAgent: params.userAgent
        });

        const existingSession = await tx.findSessionById(params.recordingSessionId);
        const session = assertAuthorizedSessionOwnership(
          existingSession,
          params.authDevice,
          params.cameraId
        );

        if (!ACTIVE_RECORDING_SESSION_STATUSES.includes(session.status)) {
          throw new ConflictError(
            `Recording session is closed (${session.status}) and cannot accept segments.`,
            'RECORDING_SESSION_CLOSED'
          );
        }

        // Reject idempotency key collision across different sequence or session
        const existingByKey = await tx.findSegmentByIdempotencyKey(params.idempotencyKey);
        if (
          existingByKey &&
          (existingByKey.recordingSessionId !== params.recordingSessionId ||
            existingByKey.sequenceNumber !== params.sequenceNumber ||
            existingByKey.userId !== params.authDevice.userId)
        ) {
          throw new ConflictError(
            'Segment idempotency key belongs to another recording segment.',
            'SEGMENT_IDEMPOTENCY_CONFLICT'
          );
        }

        let segment = await tx.findSegmentBySessionAndSeq(
          params.recordingSessionId,
          params.sequenceNumber
        );
        let storageObj = segment ? await tx.findStorageObjectBySegmentId(segment.id) : null;

        if (segment) {
          if (segment.userId !== params.authDevice.userId) {
            throw new ForbiddenError('Cross-account segment access denied.', 'CROSS_ACCOUNT_RECORDING_DENIED');
          }

          if (segment.status === RecordingSegmentStatus.READY) {
            return {
              alreadyFinalized: true,
              recordingSessionId: session.id,
              segment: projectRecordingSegmentForCustomer(segment),
              uploadAuthorization: null
            };
          }

          if (TERMINAL_SEGMENT_STATUSES.includes(segment.status)) {
            throw new ConflictError(
              `Recording segment is in terminal status (${segment.status}).`,
              'SEGMENT_TERMINAL_CONFLICT'
            );
          }

          if (
            segment.sha256Hex !== sha256Hex ||
            segment.expectedMaxBytes !== params.expectedBytes
          ) {
            throw new ConflictError(
              'Segment retry payload digest or size does not match reserved segment.',
              'SEGMENT_IMMUTABLE_CONFLICT'
            );
          }

          if (!storageObj) {
            throw new ConflictError(
              'Reserved segment is missing storage object mapping.',
              'STORAGE_OBJECT_MISSING'
            );
          }
        } else {
          const newSegmentId = `recseg_${crypto.randomBytes(12).toString('hex')}`;
          const objectKey = buildTenantRecordingObjectKey({
            userId: params.authDevice.userId,
            cameraId: params.cameraId,
            recordingSessionId: params.recordingSessionId,
            sequenceNumber: params.sequenceNumber
          });

          // Lock & reserve quota FIRST inside transaction before inserting segment metadata
          await RecordingQuotaService.reserveQuotaBytes(
            {
              userId: params.authDevice.userId,
              bytesToReserve: params.expectedBytes,
              idempotencyKey: `res_${params.idempotencyKey}`,
              recordingSessionId: params.recordingSessionId,
              segmentId: newSegmentId,
              reason: 'recording_segment_presign_reservation',
              entitledQuotaBytesOverride: quotaContext.entitledQuotaBytes,
              recordingEnabledOverride: quotaContext.recordingEnabled
            },
            {
              runInTransaction: async (qFn) => qFn(tx.quotaAdapter)
            }
          );

          segment = await tx.createSegment({
            id: newSegmentId,
            recordingSessionId: params.recordingSessionId,
            userId: params.authDevice.userId,
            sequenceNumber: params.sequenceNumber,
            status: RecordingSegmentStatus.RESERVED,
            startedAt: params.startedAt,
            endedAt: params.endedAt ?? null,
            durationMs: params.durationMs,
            startPtsUs: params.startPtsUs ?? null,
            endPtsUs: params.endPtsUs ?? null,
            keyframeCount: params.keyframeCount,
            codecProfileLevel: params.codecProfileLevel ?? null,
            containerFormat: 'FMP4_H264',
            expectedMaxBytes: params.expectedBytes,
            sha256Hex,
            idempotencyKey: params.idempotencyKey
          });

          storageObj = await tx.createStorageObject({
            segmentId: segment.id,
            userId: params.authDevice.userId,
            storageProvider: storageAdapter.provider,
            region: storageAdapter.region,
            bucketName: storageAdapter.bucketName,
            objectKey,
            contentType: 'video/mp4',
            sizeBytes: 0n,
            encryptionMode: storageAdapter.defaultEncryptionMode,
            status: RecordingStorageObjectStatus.PENDING_PUT
          });
        }

        const attempts = await tx.listAttemptsBySegment(segment.id);
        if (attempts.length >= MAX_UPLOAD_ATTEMPTS_PER_SEGMENT) {
          throw new ConflictError(
            'Maximum presigned upload retry attempts reached for this segment.',
            'MAX_UPLOAD_ATTEMPTS_EXCEEDED'
          );
        }

        await tx.cancelOpenAttemptsForSegment(segment.id, 'SUPERSEDED_BY_RETRY', now);

        const presigned = storageAdapter.generatePresignedPut(
          {
            objectKey: storageObj.objectKey,
            contentType: 'video/mp4',
            contentLengthBytes: params.expectedBytes,
            sha256Base64,
            contentMd5Base64
          },
          now
        );

        const nextAttemptNumber =
          attempts.reduce((max, item) => Math.max(max, item.attemptNumber), 0) + 1;

        await tx.createUploadAttempt({
          segmentId: segment.id,
          userId: params.authDevice.userId,
          deviceId: params.authDevice.deviceId,
          attemptNumber: nextAttemptNumber,
          uploadProtocol: RecordingUploadProtocol.PRESIGNED_SINGLE_PUT,
          presignedIssuedAt: now,
          presignedExpiresAt: presigned.expiresAt,
          status: RecordingUploadAttemptStatus.ISSUED
        });

        await tx.updateSegment(segment.id, {
          status: RecordingSegmentStatus.UPLOADING
        });

        await tx.updateSession(session.id, session.version, {
          status:
            session.status === RecordingSessionStatus.INITIALIZING
              ? RecordingSessionStatus.RECORDING
              : session.status,
          leaseExpiresAt:
            !session.leaseExpiresAt || session.leaseExpiresAt < renewedLease
              ? renewedLease
              : session.leaseExpiresAt
        });

        await tx.recordAuditEvent({
          cameraInstanceId: params.cameraId,
          userId: params.authDevice.userId,
          actorType: 'DEVICE',
          eventType: CameraAuditEventType.RECORDING_UPLOAD_PRESIGNED,
          action: 'RECORDING_SEGMENT_UPLOAD_PRESIGNED',
          result: 'SUCCESS',
          ipAddress: params.ipAddress,
          userAgent: params.userAgent,
          metadata: {
            recordingSessionId: session.id,
            segmentId: segment.id,
            sequenceNumber: segment.sequenceNumber,
            attemptNumber: nextAttemptNumber,
            expectedBytes: params.expectedBytes.toString(),
            expiresAt: presigned.expiresAt.toISOString()
          }
        });

        return {
          alreadyFinalized: false,
          recordingSessionId: session.id,
          segment: projectRecordingSegmentForCustomer({
            ...segment,
            status: RecordingSegmentStatus.UPLOADING
          }),
          uploadAuthorization: {
            attemptNumber: nextAttemptNumber,
            method: presigned.method,
            uploadUrl: presigned.uploadUrl,
            requiredHeaders: presigned.requiredHeaders,
            expiresAt: presigned.expiresAt.toISOString(),
            expiresInSeconds: presigned.expiresInSeconds,
            maxAllowedBytes: params.expectedBytes.toString()
          }
        };
      });
    } catch (err) {
      if (err instanceof RecordingQuotaExceededError) {
        await resolvedDeps.recordAuditOutsideTx({
          cameraInstanceId: params.cameraId,
          userId: params.authDevice.userId,
          actorType: 'DEVICE',
          eventType: CameraAuditEventType.RECORDING_QUOTA_EXCEEDED,
          action: 'RECORDING_QUOTA_EXCEEDED_ON_PRESIGN',
          result: 'DENIED',
          ipAddress: params.ipAddress,
          userAgent: params.userAgent,
          metadata: {
            recordingSessionId: params.recordingSessionId,
            sequenceNumber: params.sequenceNumber,
            requestedBytes: params.expectedBytes.toString(),
            entitledQuotaBytes: quotaContext.entitledQuotaBytes.toString()
          }
        });
      }
      throw err;
    }
  }

  /**
   * Independently verifies cloud object via `HEAD Object` and commits segment + quota atomically.
   * Ignores all client-supplied size/ETag claims. Idempotent once `READY`.
   */
  public static async finalizeSegmentUpload(
    params: {
      authDevice: AuthenticatedDeviceContext;
      cameraId: string;
      recordingSessionId: string;
      sequenceNumber: number;
      attemptNumber?: number;
      ipAddress?: string | null;
      userAgent?: string | null;
    },
    deps?: RecordingUploadServiceDeps
  ) {
    const resolvedDeps = this.resolveDeps(deps);
    const storageAdapter = resolvedDeps.getStorageAdapter();
    if (!storageAdapter.isEnabled()) {
      throw new AppError(
        'Recording cloud object storage is disabled.',
        503,
        'RECORDING_STORAGE_DISABLED'
      );
    }

    const quotaContext = await resolvedDeps.resolveQuotaContext(params.authDevice.userId);

    // Step 1: Load & verify ownership outside cloud network call
    const snapshot = await resolvedDeps.runInTransaction(async (tx) => {
      await assertAuthorizedRecordingDeviceAndUser(tx, params.authDevice, params.cameraId, {
        ipAddress: params.ipAddress,
        userAgent: params.userAgent
      });

      const session = assertAuthorizedSessionOwnership(
        await tx.findSessionById(params.recordingSessionId),
        params.authDevice,
        params.cameraId
      );

      const segment = await tx.findSegmentBySessionAndSeq(
        params.recordingSessionId,
        params.sequenceNumber
      );
      if (!segment || segment.deletedAt) {
        throw new NotFoundError('Recording segment not found.', 'RECORDING_SEGMENT_NOT_FOUND');
      }
      if (segment.userId !== params.authDevice.userId) {
        throw new ForbiddenError('Cross-account segment access denied.', 'CROSS_ACCOUNT_RECORDING_DENIED');
      }

      const storageObj = await tx.findStorageObjectBySegmentId(segment.id);
      if (!storageObj || storageObj.userId !== params.authDevice.userId) {
        throw new NotFoundError('Recording storage object metadata not found.', 'STORAGE_OBJECT_MISSING');
      }

      if (
        segment.status === RecordingSegmentStatus.READY &&
        storageObj.status === RecordingStorageObjectStatus.STORED
      ) {
        return { alreadyReady: true as const, session, segment, storageObj };
      }

      if (TERMINAL_SEGMENT_STATUSES.includes(segment.status)) {
        throw new ConflictError(
          `Recording segment cannot be finalized from status ${segment.status}.`,
          'SEGMENT_TERMINAL_CONFLICT'
        );
      }

      if (!segment.sha256Hex) {
        throw new ConflictError('Segment digest metadata missing.', 'SEGMENT_DIGEST_MISSING');
      }

      const attempts = await tx.listAttemptsBySegment(segment.id);
      return { alreadyReady: false as const, session, segment, storageObj, attempts };
    });

    if (snapshot.alreadyReady) {
      return {
        status: 'FINALIZED' as const,
        idempotentReplay: true,
        recordingSessionId: snapshot.session.id,
        segment: projectRecordingSegmentForCustomer(snapshot.segment),
        verifiedBytes: (snapshot.segment.verifiedBytes ?? 0n).toString(),
        totalCommittedBytes: snapshot.session.totalCommittedBytes.toString(),
        segmentCount: snapshot.session.segmentCount
      };
    }

    // Step 2: Independent HEAD Object verification against authoritative object store
    const now = resolvedDeps.now();
    const headResult = await storageAdapter.headObject(snapshot.storageObj.objectKey, now);
    const { sha256Base64 } = normalizeSha256HexOrThrow(snapshot.segment.sha256Hex!);

    let verifiedHead;
    try {
      verifiedHead = verifyHeadObjectIntegrity(headResult, {
        storageProvider: snapshot.storageObj.storageProvider,
        expectedSizeBytes: snapshot.segment.expectedMaxBytes,
        expectedSha256Base64: sha256Base64,
        expectedEncryptionMode: snapshot.storageObj.encryptionMode
      });
    } catch (verifyErr) {
      const failureCode =
        verifyErr instanceof AppError ? verifyErr.errorCode : 'OBJECT_VERIFICATION_FAILED';

      // If object exists in storage but fails verification, best-effort delete corrupt object first
      let deleteConfirmed = !headResult.exists;
      if (headResult.exists) {
        try {
          const del = await storageAdapter.deleteObject(snapshot.storageObj.objectKey, now);
          deleteConfirmed = del.deleted;
        } catch {
          deleteConfirmed = false;
        }
      }

      await resolvedDeps.runInTransaction(async (tx) => {
        const latestSegment = await tx.findSegmentBySessionAndSeq(
          params.recordingSessionId,
          params.sequenceNumber
        );
        if (!latestSegment || latestSegment.status === RecordingSegmentStatus.READY) {
          return;
        }

        const attempts = await tx.listAttemptsBySegment(latestSegment.id);
        const targetAttempt = params.attemptNumber
          ? attempts.find((a) => a.attemptNumber === params.attemptNumber)
          : attempts[attempts.length - 1];

        if (
          targetAttempt &&
          targetAttempt.status !== RecordingUploadAttemptStatus.SUCCEEDED
        ) {
          await tx.updateUploadAttempt(targetAttempt.id, {
            status: RecordingUploadAttemptStatus.FAILED,
            failureCode,
            completedAt: now
          });
        }

        // Only fail segment & release quota reservation immediately if an actual corrupt object failed verification.
        // If object was simply missing (404), keep segment retryable unless terminal attempts exceeded.
        if (headResult.exists) {
          await tx.updateSegment(latestSegment.id, {
            status: RecordingSegmentStatus.FAILED
          });
          if (deleteConfirmed) {
            await tx.updateStorageObject(snapshot.storageObj.id, {
              status: RecordingStorageObjectStatus.DELETED,
              deletedAt: now,
              lastDeleteError: failureCode
            });
            await RecordingQuotaService.releaseQuotaBytes(
              {
                userId: params.authDevice.userId,
                entryType: 'RESERVATION_RELEASE',
                releaseReservedBytes: latestSegment.expectedMaxBytes,
                storageDeleteConfirmed: true,
                idempotencyKey: `rel_fail_${latestSegment.id}`,
                recordingSessionId: snapshot.session.id,
                segmentId: latestSegment.id,
                reason: `finalize_verification_failed:${failureCode}`
              },
              {
                runInTransaction: async (qFn) => qFn(tx.quotaAdapter)
              }
            );
          } else {
            await tx.updateStorageObject(snapshot.storageObj.id, {
              status: RecordingStorageObjectStatus.DELETE_PENDING,
              lastDeleteError: failureCode
            });
          }
        }

        await tx.recordAuditEvent({
          cameraInstanceId: params.cameraId,
          userId: params.authDevice.userId,
          actorType: 'DEVICE',
          eventType: CameraAuditEventType.RECORDING_ACCESS_DENIED,
          action: 'RECORDING_SEGMENT_VERIFICATION_FAILED',
          result: 'FAILED',
          ipAddress: params.ipAddress,
          userAgent: params.userAgent,
          metadata: {
            recordingSessionId: snapshot.session.id,
            segmentId: latestSegment.id,
            sequenceNumber: latestSegment.sequenceNumber,
            failureCode
          }
        });
      });

      throw verifyErr;
    }

    // Step 3: Commit verified segment & quota atomically inside locked transaction
    return resolvedDeps.runInTransaction(async (tx) => {
      const session = assertAuthorizedSessionOwnership(
        await tx.findSessionById(params.recordingSessionId),
        params.authDevice,
        params.cameraId
      );
      const segment = await tx.findSegmentBySessionAndSeq(
        params.recordingSessionId,
        params.sequenceNumber
      );
      if (!segment || segment.deletedAt) {
        throw new NotFoundError('Recording segment not found during finalize commit.', 'RECORDING_SEGMENT_NOT_FOUND');
      }

      const storageObj = await tx.findStorageObjectBySegmentId(segment.id);
      if (!storageObj) {
        throw new NotFoundError('Storage object not found during finalize commit.', 'STORAGE_OBJECT_MISSING');
      }

      if (
        segment.status === RecordingSegmentStatus.READY &&
        storageObj.status === RecordingStorageObjectStatus.STORED
      ) {
        return {
          status: 'FINALIZED' as const,
          idempotentReplay: true,
          recordingSessionId: session.id,
          segment: projectRecordingSegmentForCustomer(segment),
          verifiedBytes: (segment.verifiedBytes ?? 0n).toString(),
          totalCommittedBytes: session.totalCommittedBytes.toString(),
          segmentCount: session.segmentCount
        };
      }

      if (TERMINAL_SEGMENT_STATUSES.includes(segment.status)) {
        throw new ConflictError(
          `Recording segment entered terminal status (${segment.status}) concurrently.`,
          'SEGMENT_TERMINAL_CONFLICT'
        );
      }

      await RecordingQuotaService.commitVerifiedSegmentBytes(
        {
          userId: params.authDevice.userId,
          reservedBytesToRelease: segment.expectedMaxBytes,
          verifiedObjectBytes: verifiedHead.verifiedBytes,
          verificationSource: 'OBJECT_STORE_HEAD',
          idempotencyKey: `commit_${segment.idempotencyKey}`,
          recordingSessionId: session.id,
          segmentId: segment.id,
          maxAllowedQuotaBytes: quotaContext.entitledQuotaBytes,
          reason: 'recording_segment_head_verified_finalize'
        },
        {
          runInTransaction: async (qFn) => qFn(tx.quotaAdapter)
        }
      );

      await tx.updateStorageObject(storageObj.id, {
        status: RecordingStorageObjectStatus.STORED,
        sizeBytes: verifiedHead.verifiedBytes,
        etag: verifiedHead.normalizedEtag,
        objectVersionId: headResult.versionId,
        verifiedChecksumSha256Base64: verifiedHead.verifiedChecksumSha256Base64,
        encryptionMode: verifiedHead.encryptionMode
      });

      const updatedSegment = await tx.updateSegment(segment.id, {
        status: RecordingSegmentStatus.READY,
        verifiedBytes: verifiedHead.verifiedBytes,
        endedAt: segment.endedAt ?? now
      });

      const attempts = await tx.listAttemptsBySegment(segment.id);
      const targetAttempt = params.attemptNumber
        ? attempts.find((a) => a.attemptNumber === params.attemptNumber)
        : attempts[attempts.length - 1];
      if (targetAttempt) {
        await tx.updateUploadAttempt(targetAttempt.id, {
          status: RecordingUploadAttemptStatus.SUCCEEDED,
          reportedBytes: verifiedHead.verifiedBytes,
          completedAt: now
        });
      }

      const renewedLease = new Date(now.getTime() + DEFAULT_SESSION_LEASE_SEC * 1000);
      const updatedSession = await tx.updateSession(session.id, session.version, {
        segmentCount: session.segmentCount + 1,
        totalCommittedBytes: session.totalCommittedBytes + verifiedHead.verifiedBytes,
        totalDurationMs: session.totalDurationMs + BigInt(segment.durationMs),
        lastSequenceNumber: Math.max(session.lastSequenceNumber, segment.sequenceNumber),
        lastSegmentAt: now,
        leaseExpiresAt:
          !session.leaseExpiresAt || session.leaseExpiresAt < renewedLease
            ? renewedLease
            : session.leaseExpiresAt
      });

      await tx.recordAuditEvent({
        cameraInstanceId: params.cameraId,
        userId: params.authDevice.userId,
        actorType: 'DEVICE',
        eventType: CameraAuditEventType.RECORDING_SEGMENT_FINALIZED,
        action: 'RECORDING_SEGMENT_FINALIZED',
        result: 'SUCCESS',
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
        metadata: {
          recordingSessionId: session.id,
          segmentId: segment.id,
          sequenceNumber: segment.sequenceNumber,
          verifiedBytes: verifiedHead.verifiedBytes.toString(),
          integrityMethod: verifiedHead.integrityMethod
        }
      });

      return {
        status: 'FINALIZED' as const,
        idempotentReplay: false,
        recordingSessionId: updatedSession.id,
        segment: projectRecordingSegmentForCustomer(updatedSegment),
        verifiedBytes: verifiedHead.verifiedBytes.toString(),
        totalCommittedBytes: updatedSession.totalCommittedBytes.toString(),
        segmentCount: updatedSession.segmentCount
      };
    });
  }

  /**
   * Transitions an active recording session cleanly to COMPLETED, PARTIAL, or FAILED.
   * Never marks COMPLETED if non-READY segments still exist in the session.
   */
  public static async completeRecordingSession(
    params: {
      authDevice: AuthenticatedDeviceContext;
      cameraId: string;
      recordingSessionId: string;
      outcome: 'COMPLETED' | 'PARTIAL' | 'FAILED';
      reason?: string;
      ipAddress?: string | null;
      userAgent?: string | null;
    },
    deps?: RecordingUploadServiceDeps
  ) {
    const resolvedDeps = this.resolveDeps(deps);
    const now = resolvedDeps.now();

    return resolvedDeps.runInTransaction(async (tx) => {
      await assertAuthorizedRecordingDeviceAndUser(tx, params.authDevice, params.cameraId, {
        ipAddress: params.ipAddress,
        userAgent: params.userAgent
      });

      const session = assertAuthorizedSessionOwnership(
        await tx.findSessionById(params.recordingSessionId),
        params.authDevice,
        params.cameraId
      );

      if (
        session.status === RecordingSessionStatus.COMPLETED ||
        session.status === RecordingSessionStatus.PARTIAL ||
        session.status === RecordingSessionStatus.FAILED
      ) {
        return {
          idempotentReplay: true,
          session: projectRecordingSessionForCustomer(session)
        };
      }

      if (!ACTIVE_RECORDING_SESSION_STATUSES.includes(session.status)) {
        throw new ConflictError(
          `Recording session cannot complete from status ${session.status}.`,
          'RECORDING_SESSION_INVALID_TRANSITION'
        );
      }

      const unfinalizedCount = await tx.countNonReadySegmentsInSession(session.id);

      let finalStatus: RecordingSessionStatus;
      if (params.outcome === 'FAILED') {
        finalStatus =
          session.segmentCount > 0
            ? RecordingSessionStatus.PARTIAL
            : RecordingSessionStatus.FAILED;
      } else if (params.outcome === 'PARTIAL' || unfinalizedCount > 0) {
        finalStatus = RecordingSessionStatus.PARTIAL;
      } else {
        finalStatus = RecordingSessionStatus.COMPLETED;
      }

      const updated = await tx.updateSession(session.id, session.version, {
        status: finalStatus,
        endedAt: session.endedAt ?? now
      });

      await tx.recordAuditEvent({
        cameraInstanceId: params.cameraId,
        userId: params.authDevice.userId,
        actorType: 'DEVICE',
        eventType:
          finalStatus === RecordingSessionStatus.FAILED
            ? CameraAuditEventType.RECORDING_SESSION_FAILED
            : CameraAuditEventType.RECORDING_SESSION_COMPLETED,
        action: `RECORDING_SESSION_${finalStatus}`,
        result: finalStatus === RecordingSessionStatus.FAILED ? 'FAILED' : 'SUCCESS',
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
        metadata: {
          recordingSessionId: updated.id,
          finalStatus,
          segmentCount: updated.segmentCount,
          unfinalizedCount,
          totalCommittedBytes: updated.totalCommittedBytes.toString(),
          reason: params.reason || null
        }
      });

      return {
        idempotentReplay: false,
        session: projectRecordingSessionForCustomer(updated)
      };
    });
  }
}

export { createPrismaRecordingUploadTx };
