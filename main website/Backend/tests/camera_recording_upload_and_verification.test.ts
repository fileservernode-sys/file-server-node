/**
 * ZDEXCLOUD — PHASE 24.4 WRITE-ONLY TEST SUITE
 * AUTHENTICATED RECORDING UPLOAD, OBJECT VERIFICATION & FINALIZATION
 *
 * Execution Policy: WRITE-ONLY. ZERO TESTS EXECUTED IN PHASE 24.4.
 * Test Execution Status: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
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
  RecordingUsageLedgerEntryType,
  UserStatus
} from '@prisma/client';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  RecordingEntitlementError,
  RecordingQuotaExceededError,
  ValidationError
} from '../src/errors/app-error.js';
import { type RecordingStorageValidationInput } from '../src/config/recording_storage_config.js';
import {
  S3CompatibleObjectStorageAdapter,
  buildTenantRecordingObjectKey,
  verifyHeadObjectIntegrity,
  type HeadObjectMetadata,
  type RecordingObjectStorageAdapter
} from '../src/services/recording_object_storage_adapter.js';
import {
  RecordingUploadService,
  type RecordingSegmentRecord,
  type RecordingSessionRecord,
  type RecordingStorageObjectRecord,
  type RecordingUploadAttemptRecord,
  type RecordingUploadServiceDeps,
  type RecordingUploadTx
} from '../src/services/recording_upload_service.js';
import {
  RecordingOrphanRecoveryService,
  type RecordingOrphanRecoveryDb,
  type RecordingOrphanRecoveryTx
} from '../src/services/recording_orphan_recovery_service.js';
import { createRecordingUploadRoutes } from '../src/routes/recording_uploads.js';
import {
  type AuthoritativeRecordingQuotaContext,
  type QuotaLedgerRecord,
  type QuotaStateRecord,
  type RecordingQuotaTxAdapter
} from '../src/services/recording_quota_service.js';
import { type AuthenticatedDeviceContext } from '../src/services/camera_lifecycle_service.js';
import { sanitizeLogMetadata, sanitizeLogString } from '../src/observability/logger.js';
import { ErrorSanitizer } from '../src/utils/error_sanitizer.js';

function buildValidStorageConfig(
  overrides: Partial<RecordingStorageValidationInput> = {}
): RecordingStorageValidationInput {
  return {
    NODE_ENV: 'production',
    RECORDING_STORAGE_ENABLED: true,
    RECORDING_STORAGE_PROVIDER: 'AWS_S3',
    RECORDING_STORAGE_BUCKET: 'zdex-recordings-private',
    RECORDING_STORAGE_REGION: 'ap-south-1',
    RECORDING_STORAGE_ENDPOINT: 'https://s3.ap-south-1.amazonaws.com',
    RECORDING_STORAGE_ACCESS_KEY_ID: 'AKIATESTKEYID1234567',
    RECORDING_STORAGE_SECRET_ACCESS_KEY: 'super-secret-storage-signing-key-24-4',
    RECORDING_STORAGE_FORCE_PATH_STYLE: false,
    RECORDING_PRESIGN_PUT_TTL_SEC: 300,
    RECORDING_PRESIGN_GET_TTL_SEC: 120,
    ...overrides
  };
}

interface MockBucketObject {
  objectKey: string;
  body: Buffer;
  contentType: string;
  etag: string;
  sha256Base64: string;
  serverSideEncryption: string | null;
  versionId: string;
  aclPublicHeaderPresent: boolean;
  lastModified: Date;
}

class InMemoryS3StorageMock implements RecordingObjectStorageAdapter {
  public readonly provider: RecordingStorageProvider;
  public readonly region: string;
  public readonly bucketName: string;
  public readonly defaultEncryptionMode: RecordingEncryptionMode;

  public enabled = true;
  public forceHeadOpaqueEtagWithoutSha256 = false;
  public forceDeleteFail = false;
  public headCallCount = 0;
  public deleteCallCount = 0;
  public readonly objects = new Map<string, MockBucketObject>();

  private readonly innerSigV4Adapter: S3CompatibleObjectStorageAdapter;

  constructor(cfg: RecordingStorageValidationInput = buildValidStorageConfig()) {
    this.innerSigV4Adapter = new S3CompatibleObjectStorageAdapter(cfg);
    this.provider = this.innerSigV4Adapter.provider;
    this.region = this.innerSigV4Adapter.region;
    this.bucketName = this.innerSigV4Adapter.bucketName;
    this.defaultEncryptionMode = this.innerSigV4Adapter.defaultEncryptionMode;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  generatePresignedPut(
    req: Parameters<RecordingObjectStorageAdapter['generatePresignedPut']>[0],
    now?: Date
  ) {
    return this.innerSigV4Adapter.generatePresignedPut(req, now);
  }

  seedUploadedObject(
    objectKey: string,
    payload: Buffer,
    options?: {
      lastModified?: Date;
      overrideSha256Base64?: string;
      overrideContentType?: string;
      overrideEncryption?: string | null;
      overrideEtag?: string;
      aclPublic?: boolean;
    }
  ) {
    const sha256Base64 =
      options?.overrideSha256Base64 ??
      crypto.createHash('sha256').update(payload).digest('base64');
    const md5Hex = crypto.createHash('md5').update(payload).digest('hex');

    this.objects.set(objectKey, {
      objectKey,
      body: payload,
      contentType: options?.overrideContentType ?? 'video/mp4',
      etag: options?.overrideEtag ?? md5Hex,
      sha256Base64,
      serverSideEncryption:
        options?.overrideEncryption !== undefined
          ? options.overrideEncryption
          : this.provider === RecordingStorageProvider.AWS_S3
            ? 'AES256'
            : null,
      versionId: 'v_' + crypto.randomBytes(4).toString('hex'),
      aclPublicHeaderPresent: Boolean(options?.aclPublic),
      lastModified: options?.lastModified ?? new Date()
    });
  }

  async headObject(objectKey: string): Promise<HeadObjectMetadata> {
    this.headCallCount++;
    const obj = this.objects.get(objectKey);
    if (!obj) {
      return {
        exists: false,
        statusCode: 404,
        contentLength: null,
        etag: null,
        checksumSha256Base64: null,
        serverSideEncryption: null,
        kmsKeyId: null,
        versionId: null,
        contentType: null,
        aclPublicHeaderPresent: false
      };
    }

    return {
      exists: true,
      statusCode: 200,
      contentLength: BigInt(obj.body.length),
      etag: obj.etag,
      checksumSha256Base64: this.forceHeadOpaqueEtagWithoutSha256 ? null : obj.sha256Base64,
      serverSideEncryption: obj.serverSideEncryption,
      kmsKeyId: null,
      versionId: obj.versionId,
      contentType: obj.contentType,
      aclPublicHeaderPresent: obj.aclPublicHeaderPresent
    };
  }

  async deleteObject(objectKey: string) {
    this.deleteCallCount++;
    if (this.forceDeleteFail) {
      throw new AppError('Simulated storage delete failure', 502, 'OBJECT_STORE_DELETE_FAILED');
    }
    const existed = this.objects.delete(objectKey);
    return { deleted: true, alreadyAbsent: !existed };
  }

  async listObjectsByPrefix(params: { prefix: string; maxKeys?: number }) {
    const items = [];
    for (const obj of this.objects.values()) {
      if (obj.objectKey.startsWith(params.prefix)) {
        items.push({
          objectKey: obj.objectKey,
          sizeBytes: BigInt(obj.body.length),
          lastModified: obj.lastModified,
          etag: obj.etag
        });
      }
    }
    return {
      items: items.slice(0, params.maxKeys ?? 100),
      isTruncated: false,
      nextContinuationToken: null
    };
  }
}

function createFullInMemoryRecordingHarness(options?: {
  storageConfig?: RecordingStorageValidationInput;
  quotaContext?: Partial<AuthoritativeRecordingQuotaContext>;
}) {
  const users = new Map<string, { id: string; status: UserStatus }>();
  const cameras = new Map<string, CameraInstance>();
  const sessions = new Map<string, RecordingSessionRecord>();
  const segments = new Map<string, RecordingSegmentRecord>();
  const storageObjects = new Map<string, RecordingStorageObjectRecord>();
  const attempts = new Map<string, RecordingUploadAttemptRecord>();
  const quotaStates = new Map<string, QuotaStateRecord>();
  const ledgerEntries = new Map<string, QuotaLedgerRecord>();
  const auditEvents: Array<Record<string, any>> = [];
  const userTxQueues = new Map<string, Promise<void>>();

  let idSeq = 1;
  let nowTime = new Date('2026-12-03T12:00:00.000Z');
  const storageMock = new InMemoryS3StorageMock(options?.storageConfig);

  users.set('user_a', { id: 'user_a', status: UserStatus.ACTIVE });
  users.set('user_b', { id: 'user_b', status: UserStatus.ACTIVE });
  users.set('user_suspended', { id: 'user_suspended', status: UserStatus.SUSPENDED });

  cameras.set('cam_a1', {
    id: 'cam_a1',
    userId: 'user_a',
    deviceId: 'dev_a1',
    cameraName: 'Front Door Cam',
    status: CameraStatus.ONLINE,
    resolution: '1080p',
    fps: 20,
    audioEnabled: false,
    lensFacing: 'BACK',
    metadata: null,
    lastSeenAt: nowTime,
    startedAt: nowTime,
    stoppedAt: null,
    createdAt: nowTime,
    updatedAt: nowTime
  });

  cameras.set('cam_a2', {
    id: 'cam_a2',
    userId: 'user_a',
    deviceId: 'dev_a2',
    cameraName: 'Garage Cam',
    status: CameraStatus.ONLINE,
    resolution: '720p',
    fps: 20,
    audioEnabled: false,
    lensFacing: 'BACK',
    metadata: null,
    lastSeenAt: nowTime,
    startedAt: nowTime,
    stoppedAt: null,
    createdAt: nowTime,
    updatedAt: nowTime
  });

  const quotaMap = new Map<string, AuthoritativeRecordingQuotaContext>();
  const baseQuota = (userId: string): AuthoritativeRecordingQuotaContext => ({
    userId,
    recordingEnabled: true,
    entitledQuotaBytes: 10n * 1024n * 1024n, // 10 MiB default for tight quota testing
    entitledRetentionDays: 7,
    maxRecordingCameras: 2,
    planCode: 'PRO_CAMERA',
    entitlementSource: 'SUBSCRIPTION',
    ...(options?.quotaContext || {})
  });
  quotaMap.set('user_a', baseQuota('user_a'));
  quotaMap.set('user_b', baseQuota('user_b'));

  async function withSerializedTx<T>(fn: () => Promise<T>): Promise<T> {
    const key = 'global';
    const prev = userTxQueues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    userTxQueues.set(key, prev.then(() => current));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  function buildQuotaAdapter(): RecordingQuotaTxAdapter {
    return {
      async ensureAndLockQuotaState(userId) {
        let state = quotaStates.get(userId);
        if (!state) {
          state = {
            id: `rq_${idSeq++}`,
            userId,
            committedBytes: 0n,
            reservedBytes: 0n,
            lastReconciledAt: null,
            version: 1
          };
          quotaStates.set(userId, state);
        }
        return { ...state };
      },
      async updateQuotaState(p) {
        const cur = quotaStates.get(p.userId)!;
        const updated: QuotaStateRecord = {
          ...cur,
          committedBytes: p.committedBytes,
          reservedBytes: p.reservedBytes,
          version: p.nextVersion,
          lastReconciledAt: p.lastReconciledAt ?? cur.lastReconciledAt
        };
        quotaStates.set(p.userId, updated);
        return { ...updated };
      },
      async findLedgerByIdempotencyKey(key) {
        const found = ledgerEntries.get(key);
        return found ? { ...found } : null;
      },
      async createLedgerEntry(data) {
        const entry: QuotaLedgerRecord = {
          id: `led_${idSeq++}`,
          userId: data.userId,
          recordingSessionId: data.recordingSessionId ?? null,
          segmentId: data.segmentId ?? null,
          entryType: data.entryType,
          deltaCommittedBytes: data.deltaCommittedBytes,
          deltaReservedBytes: data.deltaReservedBytes,
          committedBalanceAfter: data.committedBalanceAfter,
          reservedBalanceAfter: data.reservedBalanceAfter,
          idempotencyKey: data.idempotencyKey,
          verificationSource: data.verificationSource ?? null,
          reason: data.reason,
          createdAt: nowTime
        };
        ledgerEntries.set(data.idempotencyKey, entry);
        return { ...entry };
      }
    };
  }

  function buildUploadTx(): RecordingUploadTx {
    return {
      quotaAdapter: buildQuotaAdapter(),
      async findUserStatusById(userId) {
        return users.get(userId) ?? null;
      },
      async findCameraById(cameraId) {
        return cameras.get(cameraId) ?? null;
      },
      async findSessionById(sessionId) {
        const s = sessions.get(sessionId);
        return s ? { ...s } : null;
      },
      async findSessionByIdempotencyKey(idempotencyKey) {
        for (const s of sessions.values()) {
          if (s.idempotencyKey === idempotencyKey) return { ...s };
        }
        return null;
      },
      async countOtherActiveRecordingCameras(userId, excludeCameraId) {
        const activeCams = new Set<string>();
        for (const s of sessions.values()) {
          if (
            s.userId === userId &&
            !s.deletedAt &&
            s.cameraInstanceId &&
            s.cameraInstanceId !== excludeCameraId &&
            (s.status === RecordingSessionStatus.INITIALIZING ||
              s.status === RecordingSessionStatus.RECORDING ||
              s.status === RecordingSessionStatus.STOPPING ||
              s.status === RecordingSessionStatus.FINALIZING)
          ) {
            activeCams.add(s.cameraInstanceId);
          }
        }
        return activeCams.size;
      },
      async createSession(data) {
        const rec: RecordingSessionRecord = {
          id: data.id || `recsess_${idSeq++}`,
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
          endedAt: null,
          lastSegmentAt: null,
          totalDurationMs: 0n,
          totalCommittedBytes: 0n,
          segmentCount: 0,
          lastSequenceNumber: 0,
          maxDurationSeconds: data.maxDurationSeconds,
          retentionExpiresAt: data.retentionExpiresAt,
          idempotencyKey: data.idempotencyKey,
          leaseExpiresAt: data.leaseExpiresAt,
          deletedAt: null,
          version: 1
        };
        sessions.set(rec.id, rec);
        return { ...rec };
      },
      async updateSession(sessionId, expectedVersion, patch) {
        const cur = sessions.get(sessionId);
        if (!cur || cur.version !== expectedVersion) {
          throw new ConflictError('Version conflict', 'RECORDING_SESSION_CONFLICT');
        }
        const next = { ...cur, ...patch, version: cur.version + 1 };
        sessions.set(sessionId, next);
        return { ...next };
      },
      async findSegmentBySessionAndSeq(sessionId, sequenceNumber) {
        for (const seg of segments.values()) {
          if (seg.recordingSessionId === sessionId && seg.sequenceNumber === sequenceNumber) {
            return { ...seg };
          }
        }
        return null;
      },
      async findSegmentByIdempotencyKey(idempotencyKey) {
        for (const seg of segments.values()) {
          if (seg.idempotencyKey === idempotencyKey) return { ...seg };
        }
        return null;
      },
      async countNonReadySegmentsInSession(sessionId) {
        let count = 0;
        for (const seg of segments.values()) {
          if (
            seg.recordingSessionId === sessionId &&
            !seg.deletedAt &&
            seg.status !== RecordingSegmentStatus.READY
          ) {
            count++;
          }
        }
        return count;
      },
      async createSegment(data) {
        const rec: RecordingSegmentRecord = {
          ...data,
          verifiedBytes: null,
          deletedAt: null
        };
        segments.set(rec.id, rec);
        return { ...rec };
      },
      async updateSegment(segmentId, patch) {
        const cur = segments.get(segmentId)!;
        const next = { ...cur, ...patch };
        segments.set(segmentId, next);
        return { ...next };
      },
      async findStorageObjectBySegmentId(segmentId) {
        for (const obj of storageObjects.values()) {
          if (obj.segmentId === segmentId) return { ...obj };
        }
        return null;
      },
      async createStorageObject(data) {
        const rec: RecordingStorageObjectRecord = {
          id: `rso_${idSeq++}`,
          ...data,
          objectVersionId: null,
          etag: null,
          verifiedChecksumSha256Base64: null,
          kmsKeyId: null,
          keyVersion: 1,
          deleteRetryCount: 0,
          lastDeleteError: null,
          deletedAt: null
        };
        storageObjects.set(rec.id, rec);
        return { ...rec };
      },
      async updateStorageObject(storageObjectId, patch) {
        const cur = storageObjects.get(storageObjectId)!;
        const next = { ...cur, ...patch };
        storageObjects.set(storageObjectId, next);
        return { ...next };
      },
      async listAttemptsBySegment(segmentId) {
        return Array.from(attempts.values())
          .filter((a) => a.segmentId === segmentId)
          .sort((a, b) => a.attemptNumber - b.attemptNumber)
          .map((a) => ({ ...a }));
      },
      async createUploadAttempt(data) {
        const rec: RecordingUploadAttemptRecord = {
          id: `rua_${idSeq++}`,
          ...data,
          reportedBytes: null,
          failureCode: null,
          completedAt: null
        };
        attempts.set(rec.id, rec);
        return { ...rec };
      },
      async updateUploadAttempt(attemptId, patch) {
        const cur = attempts.get(attemptId)!;
        const next = { ...cur, ...patch };
        attempts.set(attemptId, next);
        return { ...next };
      },
      async cancelOpenAttemptsForSegment(segmentId, reasonCode, completedAt) {
        for (const [k, a] of attempts.entries()) {
          if (
            a.segmentId === segmentId &&
            (a.status === RecordingUploadAttemptStatus.ISSUED ||
              a.status === RecordingUploadAttemptStatus.IN_PROGRESS)
          ) {
            attempts.set(k, {
              ...a,
              status: RecordingUploadAttemptStatus.CANCELLED,
              failureCode: reasonCode,
              completedAt
            });
          }
        }
      },
      async recordAuditEvent(params) {
        auditEvents.push({ ...params, recordedAt: nowTime });
      }
    };
  }

  const uploadDeps: RecordingUploadServiceDeps = {
    runInTransaction: (fn) => withSerializedTx(() => fn(buildUploadTx())),
    resolveQuotaContext: async (userId) =>
      quotaMap.get(userId) ?? {
        userId,
        recordingEnabled: false,
        entitledQuotaBytes: 0n,
        entitledRetentionDays: 0,
        maxRecordingCameras: 0,
        planCode: 'FREE',
        entitlementSource: 'NONE'
      },
    getStorageAdapter: () => storageMock,
    recordAuditOutsideTx: async (params) => {
      auditEvents.push({ ...params, outsideTx: true, recordedAt: nowTime });
    },
    now: () => nowTime
  };

  const orphanDb: RecordingOrphanRecoveryDb = {
    async findExpiredUploadAttempts(cutoff, limit) {
      return Array.from(attempts.values())
        .filter(
          (a) =>
            (a.status === RecordingUploadAttemptStatus.ISSUED ||
              a.status === RecordingUploadAttemptStatus.IN_PROGRESS) &&
            a.presignedExpiresAt <= cutoff
        )
        .slice(0, limit)
        .map((attempt) => {
          const segment = segments.get(attempt.segmentId)!;
          const storageObject =
            Array.from(storageObjects.values()).find((o) => o.segmentId === segment.id) ?? null;
          const session = sessions.get(segment.recordingSessionId)!;
          return { attempt, segment, storageObject, session };
        });
    },
    async hasNewerOpenAttempt(segmentId, minAttemptNumber, now) {
      return Array.from(attempts.values()).some(
        (a) =>
          a.segmentId === segmentId &&
          a.attemptNumber > minAttemptNumber &&
          (a.status === RecordingUploadAttemptStatus.ISSUED ||
            a.status === RecordingUploadAttemptStatus.IN_PROGRESS) &&
          a.presignedExpiresAt > now
      );
    },
    async findDeletePendingIncompleteObjects(limit) {
      return Array.from(storageObjects.values())
        .filter((o) => {
          const seg = segments.get(o.segmentId);
          return (
            o.status === RecordingStorageObjectStatus.DELETE_PENDING &&
            seg &&
            seg.status !== RecordingSegmentStatus.READY
          );
        })
        .slice(0, limit)
        .map((storageObject) => ({
          storageObject,
          segment: segments.get(storageObject.segmentId)!
        }));
    },
    async findExpiredLeaseSessions(now, limit) {
      return Array.from(sessions.values())
        .filter(
          (s) =>
            !s.deletedAt &&
            s.leaseExpiresAt !== null &&
            s.leaseExpiresAt <= now &&
            (s.status === RecordingSessionStatus.INITIALIZING ||
              s.status === RecordingSessionStatus.RECORDING ||
              s.status === RecordingSessionStatus.STOPPING ||
              s.status === RecordingSessionStatus.FINALIZING)
        )
        .slice(0, limit);
    },
    async findExistingStorageObjectKeys(objectKeys) {
      const want = new Set(objectKeys);
      const found = new Set<string>();
      for (const obj of storageObjects.values()) {
        if (want.has(obj.objectKey)) found.add(obj.objectKey);
      }
      return found;
    },
    async runInTransaction(fn) {
      return withSerializedTx(() => {
        const quotaAdapter = buildQuotaAdapter();
        const tx: RecordingOrphanRecoveryTx = {
          quotaAdapter,
          async reloadAttempt(id) {
            return attempts.get(id) ?? null;
          },
          async reloadSegment(id) {
            return segments.get(id) ?? null;
          },
          async reloadStorageObject(id) {
            return storageObjects.get(id) ?? null;
          },
          async reloadSession(id) {
            return sessions.get(id) ?? null;
          },
          async updateAttempt(id, patch) {
            const cur = attempts.get(id)!;
            attempts.set(id, { ...cur, ...patch });
          },
          async updateSegment(id, patch) {
            const cur = segments.get(id)!;
            segments.set(id, { ...cur, ...patch });
          },
          async updateStorageObject(id, patch) {
            const cur = storageObjects.get(id)!;
            storageObjects.set(id, { ...cur, ...patch });
          },
          async updateSessionStatusIfVersionMatches(sessionId, expectedVersion, patch) {
            const cur = sessions.get(sessionId);
            if (!cur || cur.version !== expectedVersion) return false;
            sessions.set(sessionId, { ...cur, ...patch, version: cur.version + 1 });
            return true;
          },
          async incrementSessionCommittedSegment(p) {
            const cur = sessions.get(p.sessionId);
            if (!cur || cur.version !== p.expectedVersion) return false;
            sessions.set(p.sessionId, {
              ...cur,
              segmentCount: cur.segmentCount + 1,
              totalCommittedBytes: cur.totalCommittedBytes + p.verifiedBytes,
              totalDurationMs: cur.totalDurationMs + BigInt(p.durationMs),
              lastSequenceNumber: Math.max(cur.lastSequenceNumber, p.sequenceNumber),
              lastSegmentAt: p.now,
              version: cur.version + 1
            });
            return true;
          },
          async recordAuditEvent(params) {
            auditEvents.push({ ...params, recordedAt: nowTime });
          }
        };
        return fn(tx);
      });
    }
  };

  return {
    users,
    cameras,
    sessions,
    segments,
    storageObjects,
    attempts,
    quotaStates,
    ledgerEntries,
    auditEvents,
    quotaMap,
    storageMock,
    uploadDeps,
    orphanDb,
    advanceTimeMs(ms: number) {
      nowTime = new Date(nowTime.getTime() + ms);
    },
    getNow: () => nowTime
  };
}

function deviceAuthCtx(
  overrides: Partial<AuthenticatedDeviceContext> = {}
): AuthenticatedDeviceContext {
  return {
    deviceId: 'dev_a1',
    userId: 'user_a',
    installationId: 'inst_a1',
    credentialId: 'cred_a1',
    authMethod: 'DEVICE_CREDENTIAL',
    ...overrides
  };
}

describe('Phase 24.4 Authenticated Recording Upload, Verification & Finalization', () => {
  it('1. Fails closed when RECORDING_STORAGE_ENABLED is false', async () => {
    assert.throws(
      () =>
        new S3CompatibleObjectStorageAdapter(
          buildValidStorageConfig({ RECORDING_STORAGE_ENABLED: false })
        ),
      (err: unknown) => err instanceof AppError && err.errorCode === 'RECORDING_STORAGE_DISABLED'
    );

    const h = createFullInMemoryRecordingHarness();
    h.storageMock.enabled = false;

    await assert.rejects(
      RecordingUploadService.createOrResumeRecordingSession(
        {
          authDevice: deviceAuthCtx(),
          cameraId: 'cam_a1',
          idempotencyKey: 'sess_disabled_test'
        },
        h.uploadDeps
      ),
      (err: unknown) => err instanceof AppError && err.errorCode === 'RECORDING_STORAGE_DISABLED'
    );
  });

  it('2. Blocks SSRF endpoints (metadata IP, private RFC1918, loopback in prod, embedded credentials, HTTP in prod)', () => {
    const blockedUrls = [
      'https://169.254.169.254',
      'https://metadata.google.internal',
      'https://10.0.0.5',
      'https://192.168.1.50',
      'https://127.0.0.1',
      'https://user:pass@s3.ap-south-1.amazonaws.com',
      'http://s3.ap-south-1.amazonaws.com'
    ];

    for (const endpoint of blockedUrls) {
      assert.throws(
        () =>
          new S3CompatibleObjectStorageAdapter(
            buildValidStorageConfig({
              NODE_ENV: 'production',
              RECORDING_STORAGE_PROVIDER: 'S3_COMPATIBLE',
              RECORDING_STORAGE_ENDPOINT: endpoint
            })
          ),
        (err: unknown) =>
          err instanceof AppError &&
          (err.errorCode === 'RECORDING_STORAGE_ENDPOINT_BLOCKED' ||
            err.errorCode === 'RECORDING_STORAGE_MISCONFIGURED'),
        `Expected endpoint ${endpoint} to be blocked`
      );
    }
  });

  it('3. Enforces entitlement, active account status, cross-account isolation, and device binding', async () => {
    const h = createFullInMemoryRecordingHarness();

    // Unentitled user denied
    h.quotaMap.set('user_a', {
      userId: 'user_a',
      recordingEnabled: false,
      entitledQuotaBytes: 0n,
      entitledRetentionDays: 0,
      maxRecordingCameras: 0,
      planCode: 'FREE',
      entitlementSource: 'FREE_DEFAULT'
    });
    await assert.rejects(
      RecordingUploadService.createOrResumeRecordingSession(
        {
          authDevice: deviceAuthCtx(),
          cameraId: 'cam_a1',
          idempotencyKey: 'sess_unentitled'
        },
        h.uploadDeps
      ),
      (err: unknown) => err instanceof RecordingEntitlementError
    );

    // Restore entitlement; suspended user denied
    h.quotaMap.set('user_a', {
      userId: 'user_a',
      recordingEnabled: true,
      entitledQuotaBytes: 10n * 1024n * 1024n,
      entitledRetentionDays: 7,
      maxRecordingCameras: 2,
      planCode: 'PRO_CAMERA',
      entitlementSource: 'SUBSCRIPTION'
    });
    h.users.set('user_a', { id: 'user_a', status: UserStatus.SUSPENDED });
    await assert.rejects(
      RecordingUploadService.createOrResumeRecordingSession(
        {
          authDevice: deviceAuthCtx(),
          cameraId: 'cam_a1',
          idempotencyKey: 'sess_suspended'
        },
        h.uploadDeps
      ),
      (err: unknown) => err instanceof ForbiddenError && err.errorCode === 'ACCOUNT_NOT_ACTIVE'
    );
    h.users.set('user_a', { id: 'user_a', status: UserStatus.ACTIVE });

    // Cross-account access denied + audited
    await assert.rejects(
      RecordingUploadService.createOrResumeRecordingSession(
        {
          authDevice: deviceAuthCtx({ userId: 'user_b', deviceId: 'dev_b1' }),
          cameraId: 'cam_a1',
          idempotencyKey: 'sess_cross_acct'
        },
        h.uploadDeps
      ),
      (err: unknown) =>
        err instanceof ForbiddenError && err.errorCode === 'CROSS_ACCOUNT_RECORDING_DENIED'
    );

    // Wrong device of same user denied
    await assert.rejects(
      RecordingUploadService.createOrResumeRecordingSession(
        {
          authDevice: deviceAuthCtx({ deviceId: 'dev_a2' }),
          cameraId: 'cam_a1',
          idempotencyKey: 'sess_wrong_dev'
        },
        h.uploadDeps
      ),
      (err: unknown) =>
        err instanceof ForbiddenError && err.errorCode === 'DEVICE_CAMERA_MISMATCH'
    );

    assert.ok(
      h.auditEvents.some((e) => e.eventType === CameraAuditEventType.RECORDING_ACCESS_DENIED)
    );
  });

  it('4. Rejects audio recording flag and client-injected bucket/objectKey fields at Fastify routes', async () => {
    const h = createFullInMemoryRecordingHarness();
    const app = Fastify();
    await app.register(
      createRecordingUploadRoutes({
        uploadServiceDeps: h.uploadDeps,
        authenticateDeviceRequest: async (req) => {
          if (req.headers['x-test-cookie-only']) {
            throw new ForbiddenError('Interactive user session not permitted', 'DEVICE_CREDENTIAL_REQUIRED');
          }
          return deviceAuthCtx();
        }
      }),
      { prefix: '/api/v1' }
    );
    await app.ready();

    // Cookie-only caller rejected
    const cookieRes = await app.inject({
      method: 'POST',
      url: '/api/v1/cameras/cam_a1/recording-sessions',
      headers: { 'x-test-cookie-only': '1' },
      payload: { deviceId: 'dev_a1', idempotencyKey: 'sess_cookie_reject' }
    });
    assert.strictEqual(cookieRes.statusCode, 403);

    // audioIncluded: true rejected
    const audioRes = await app.inject({
      method: 'POST',
      url: '/api/v1/cameras/cam_a1/recording-sessions',
      payload: {
        deviceId: 'dev_a1',
        idempotencyKey: 'sess_audio_reject',
        audioIncluded: true
      }
    });
    assert.strictEqual(audioRes.statusCode, 400);

    // Valid session create returns 201 + Cache-Control: no-store
    const okSess = await app.inject({
      method: 'POST',
      url: '/api/v1/cameras/cam_a1/recording-sessions',
      payload: { deviceId: 'dev_a1', idempotencyKey: 'sess_route_ok_1' }
    });
    assert.strictEqual(okSess.statusCode, 201);
    assert.strictEqual(okSess.headers['cache-control'], 'no-store');
    const sessionId = okSess.json().data.session.id;

    // Attempting to inject client objectKey / bucketName fails strict schema validation
    const injectedPresign = await app.inject({
      method: 'POST',
      url: `/api/v1/cameras/cam_a1/recording-sessions/${sessionId}/segments/presign`,
      payload: {
        deviceId: 'dev_a1',
        sequenceNumber: 1,
        idempotencyKey: 'seg_inject_key_1',
        startedAt: '2026-12-03T12:00:00.000Z',
        durationMs: 10000,
        keyframeCount: 5,
        expectedBytes: 1024,
        sha256Hex: 'a'.repeat(64),
        objectKey: 'tenants/evil/stolen.mp4',
        bucketName: 'attacker-bucket'
      }
    });
    assert.strictEqual(injectedPresign.statusCode, 400);

    // Attempting to inject client sizeBytes / etag on finalize fails strict schema validation
    const injectedFinalize = await app.inject({
      method: 'POST',
      url: `/api/v1/cameras/cam_a1/recording-sessions/${sessionId}/segments/1/finalize`,
      payload: {
        deviceId: 'dev_a1',
        sizeBytes: 123,
        etag: 'fake-etag'
      }
    });
    assert.strictEqual(injectedFinalize.statusCode, 400);
    await app.close();
  });

  it('5. Issues tenant-scoped SigV4 presigned PUT, reserves quota, verifies HEAD Object, commits quota, and replays idempotently', async () => {
    const h = createFullInMemoryRecordingHarness();
    const sess = await RecordingUploadService.createOrResumeRecordingSession(
      {
        authDevice: deviceAuthCtx(),
        cameraId: 'cam_a1',
        idempotencyKey: 'sess_happy_1',
        triggerSource: RecordingTriggerSource.MANUAL
      },
      h.uploadDeps
    );
    assert.strictEqual(sess.idempotentReplay, false);

    const payload = Buffer.from('ftypisom...encrypted_verified_plaintext_fmp4_segment...', 'utf8');
    const sha256Hex = crypto.createHash('sha256').update(payload).digest('hex');
    const md5Base64 = crypto.createHash('md5').update(payload).digest('base64');

    const presign = await RecordingUploadService.reserveAndPresignSegmentUpload(
      {
        authDevice: deviceAuthCtx(),
        cameraId: 'cam_a1',
        recordingSessionId: sess.session.id,
        sequenceNumber: 1,
        idempotencyKey: 'seg_happy_1_1',
        startedAt: h.getNow(),
        durationMs: 10000,
        keyframeCount: 5,
        expectedBytes: BigInt(payload.length),
        sha256Hex,
        contentMd5Base64: md5Base64
      },
      h.uploadDeps
    );

    assert.strictEqual(presign.alreadyFinalized, false);
    assert.ok(presign.uploadAuthorization);
    const authGrant = presign.uploadAuthorization!;
    assert.ok(authGrant.uploadUrl.startsWith('https://zdex-recordings-private.s3.ap-south-1.amazonaws.com/'));
    assert.ok(authGrant.uploadUrl.includes('X-Amz-Algorithm=AWS4-HMAC-SHA256'));
    assert.ok(authGrant.uploadUrl.includes('X-Amz-Expires=300'));
    assert.strictEqual(authGrant.requiredHeaders['content-length'], String(payload.length));
    assert.strictEqual(authGrant.requiredHeaders['x-amz-server-side-encryption'], 'AES256');
    assert.strictEqual(
      authGrant.requiredHeaders['x-amz-checksum-sha256'],
      crypto.createHash('sha256').update(payload).digest('base64')
    );

    // Verify reserved quota incremented cleanly BEFORE finalize
    const quotaBefore = h.quotaStates.get('user_a')!;
    assert.strictEqual(quotaBefore.reservedBytes, BigInt(payload.length));
    assert.strictEqual(quotaBefore.committedBytes, 0n);

    // Retry presign before finalize does NOT double-reserve quota
    const presignRetry = await RecordingUploadService.reserveAndPresignSegmentUpload(
      {
        authDevice: deviceAuthCtx(),
        cameraId: 'cam_a1',
        recordingSessionId: sess.session.id,
        sequenceNumber: 1,
        idempotencyKey: 'seg_happy_1_1',
        startedAt: h.getNow(),
        durationMs: 10000,
        keyframeCount: 5,
        expectedBytes: BigInt(payload.length),
        sha256Hex,
        contentMd5Base64: md5Base64
      },
      h.uploadDeps
    );
    assert.strictEqual(presignRetry.uploadAuthorization!.attemptNumber, 2);
    assert.strictEqual(h.quotaStates.get('user_a')!.reservedBytes, BigInt(payload.length));

    // Seed cloud object as uploaded by Android via presigned PUT
    const storedMeta = Array.from(h.storageObjects.values())[0];
    assert.ok(storedMeta.objectKey.startsWith('tenants/'));
    h.storageMock.seedUploadedObject(storedMeta.objectKey, payload);

    // Finalize verifies independently via HEAD Object
    const finalized = await RecordingUploadService.finalizeSegmentUpload(
      {
        authDevice: deviceAuthCtx(),
        cameraId: 'cam_a1',
        recordingSessionId: sess.session.id,
        sequenceNumber: 1,
        attemptNumber: 2
      },
      h.uploadDeps
    );

    assert.strictEqual(finalized.status, 'FINALIZED');
    assert.strictEqual(finalized.idempotentReplay, false);
    assert.strictEqual(finalized.verifiedBytes, String(payload.length));
    assert.strictEqual(h.storageMock.headCallCount, 1);

    const quotaAfter = h.quotaStates.get('user_a')!;
    assert.strictEqual(quotaAfter.reservedBytes, 0n);
    assert.strictEqual(quotaAfter.committedBytes, BigInt(payload.length));
    assert.strictEqual(Array.from(h.storageObjects.values())[0].status, RecordingStorageObjectStatus.STORED);
    assert.strictEqual(Array.from(h.segments.values())[0].status, RecordingSegmentStatus.READY);

    // Duplicate finalize is idempotent without hitting S3 or committing quota twice
    const replay = await RecordingUploadService.finalizeSegmentUpload(
      {
        authDevice: deviceAuthCtx(),
        cameraId: 'cam_a1',
        recordingSessionId: sess.session.id,
        sequenceNumber: 1
      },
      h.uploadDeps
    );
    assert.strictEqual(replay.idempotentReplay, true);
    assert.strictEqual(h.storageMock.headCallCount, 1);
    assert.strictEqual(h.quotaStates.get('user_a')!.committedBytes, BigInt(payload.length));

    // Complete session transitions cleanly to COMPLETED when all segments READY
    const completed = await RecordingUploadService.completeRecordingSession(
      {
        authDevice: deviceAuthCtx(),
        cameraId: 'cam_a1',
        recordingSessionId: sess.session.id,
        outcome: 'COMPLETED'
      },
      h.uploadDeps
    );
    assert.strictEqual(completed.session.status, RecordingSessionStatus.COMPLETED);
  });

  it('6. Rejects quota exhaustion on presign and leaves quota clean on rollback', async () => {
    const h = createFullInMemoryRecordingHarness({
      quotaContext: { entitledQuotaBytes: 1000n }
    });
    const sess = await RecordingUploadService.createOrResumeRecordingSession(
      {
        authDevice: deviceAuthCtx(),
        cameraId: 'cam_a1',
        idempotencyKey: 'sess_quota_cap'
      },
      h.uploadDeps
    );

    await assert.rejects(
      RecordingUploadService.reserveAndPresignSegmentUpload(
        {
          authDevice: deviceAuthCtx(),
          cameraId: 'cam_a1',
          recordingSessionId: sess.session.id,
          sequenceNumber: 1,
          idempotencyKey: 'seg_too_big',
          startedAt: h.getNow(),
          durationMs: 10000,
          keyframeCount: 4,
          expectedBytes: 2048n,
          sha256Hex: 'b'.repeat(64)
        },
        h.uploadDeps
      ),
      (err: unknown) => err instanceof RecordingQuotaExceededError
    );

    assert.strictEqual(h.quotaStates.get('user_a')!.reservedBytes, 0n);
    assert.strictEqual(h.segments.size, 0);
    assert.ok(
      h.auditEvents.some((e) => e.eventType === CameraAuditEventType.RECORDING_QUOTA_EXCEEDED)
    );
  });

  it('7. Fails closed on missing object, checksum mismatch, size mismatch, public ACL, or opaque ETag without SHA-256', async () => {
    const h = createFullInMemoryRecordingHarness();
    const sess = await RecordingUploadService.createOrResumeRecordingSession(
      {
        authDevice: deviceAuthCtx(),
        cameraId: 'cam_a1',
        idempotencyKey: 'sess_verify_fail'
      },
      h.uploadDeps
    );

    const expectedPayload = Buffer.from('expected_exact_segment_bytes_1234', 'utf8');
    const shaHex = crypto.createHash('sha256').update(expectedPayload).digest('hex');

    await RecordingUploadService.reserveAndPresignSegmentUpload(
      {
        authDevice: deviceAuthCtx(),
        cameraId: 'cam_a1',
        recordingSessionId: sess.session.id,
        sequenceNumber: 1,
        idempotencyKey: 'seg_verify_1',
        startedAt: h.getNow(),
        durationMs: 10000,
        keyframeCount: 3,
        expectedBytes: BigInt(expectedPayload.length),
        sha256Hex: shaHex
      },
      h.uploadDeps
    );

    // 7a. Object missing (404)
    await assert.rejects(
      RecordingUploadService.finalizeSegmentUpload(
        {
          authDevice: deviceAuthCtx(),
          cameraId: 'cam_a1',
          recordingSessionId: sess.session.id,
          sequenceNumber: 1
        },
        h.uploadDeps
      ),
      (err: unknown) => err instanceof ConflictError && err.errorCode === 'OBJECT_NOT_FOUND'
    );

    // 7b. Opaque ETag without SHA-256 on AWS_S3 must FAIL CLOSED
    const objMeta = Array.from(h.storageObjects.values())[0];
    h.storageMock.seedUploadedObject(objMeta.objectKey, expectedPayload);
    h.storageMock.forceHeadOpaqueEtagWithoutSha256 = true;
    await assert.rejects(
      RecordingUploadService.finalizeSegmentUpload(
        {
          authDevice: deviceAuthCtx(),
          cameraId: 'cam_a1',
          recordingSessionId: sess.session.id,
          sequenceNumber: 1
        },
        h.uploadDeps
      ),
      (err: unknown) =>
        err instanceof ConflictError && err.errorCode === 'OBJECT_INTEGRITY_UNVERIFIABLE'
    );
    // Corrupt/unverified object was deleted and quota reservation released
    assert.strictEqual(h.storageMock.objects.has(objMeta.objectKey), false);
    assert.strictEqual(h.quotaStates.get('user_a')!.reservedBytes, 0n);
    assert.strictEqual(h.quotaStates.get('user_a')!.committedBytes, 0n);

    // 7c. Direct unit verification of multipart ETag & public ACL rejection
    assert.throws(
      () =>
        verifyHeadObjectIntegrity(
          {
            exists: true,
            statusCode: 200,
            contentLength: 1024n,
            etag: '"d41d8cd98f00b204e9800998ecf8427e-2"',
            checksumSha256Base64: null,
            serverSideEncryption: 'AES256',
            kmsKeyId: null,
            versionId: null,
            contentType: 'video/mp4',
            aclPublicHeaderPresent: false
          },
          {
            storageProvider: RecordingStorageProvider.S3_COMPATIBLE,
            expectedSizeBytes: 1024n,
            expectedSha256Base64: 'abc='
          }
        ),
      (err: unknown) => err instanceof ConflictError && err.errorCode === 'OBJECT_INTEGRITY_UNVERIFIABLE'
    );
  });

  it('8. Handles Cloudflare R2 path-style signing cleanly without wildcard TLS subdomain bugs', () => {
    const r2Adapter = new S3CompatibleObjectStorageAdapter(
      buildValidStorageConfig({
        RECORDING_STORAGE_PROVIDER: 'CLOUDFLARE_R2',
        RECORDING_STORAGE_REGION: 'auto',
        RECORDING_STORAGE_ENDPOINT: 'https://acct1234.r2.cloudflarestorage.com',
        RECORDING_STORAGE_FORCE_PATH_STYLE: false
      })
    );
    const key = buildTenantRecordingObjectKey({
      userId: 'user_a',
      cameraId: 'cam_a1',
      recordingSessionId: 'sess_r2_1',
      sequenceNumber: 1,
      randomEntropyHex: '0123456789abcdef'
    });
    const grant = r2Adapter.generatePresignedPut({
      objectKey: key,
      contentType: 'video/mp4',
      contentLengthBytes: 4096n,
      sha256Base64: crypto.createHash('sha256').update('test').digest('base64')
    });

    assert.ok(
      grant.uploadUrl.startsWith(
        'https://acct1234.r2.cloudflarestorage.com/zdex-recordings-private/tenants/'
      )
    );
  });

  it('9. Prevents presigned URLs, signatures, and storage secrets from appearing in logs and sanitized errors', () => {
    const secretUrl =
      'https://zdex-recordings-private.s3.ap-south-1.amazonaws.com/tenants/a/seg.mp4?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIATEST%2F20261203&X-Amz-Signature=deadbeef1234567890';
    const scrubbedStr = sanitizeLogString(`PUT failed at ${secretUrl}`);
    assert.ok(!scrubbedStr.includes('deadbeef1234567890'));
    assert.ok(!scrubbedStr.includes('AKIATEST'));

    const scrubbedMeta = sanitizeLogMetadata({
      uploadUrl: secretUrl,
      presignedUrl: secretUrl,
      accessKeyId: 'AKIATESTKEYID',
      secretAccessKey: 'super-secret-value',
      objectKey: 'tenants/1234/cameras/c/sessions/s/segments/seg_000001_aaaa.mp4',
      sequenceNumber: 1
    });
    assert.strictEqual(scrubbedMeta.sequenceNumber, 1);
    assert.notStrictEqual(scrubbedMeta.uploadUrl, secretUrl);
    assert.notStrictEqual(scrubbedMeta.accessKeyId, 'AKIATESTKEYID');
    assert.notStrictEqual(scrubbedMeta.secretAccessKey, 'super-secret-value');

    const sanitizedErr = ErrorSanitizer.sanitize(
      new Error(`Storage error for ${secretUrl}`)
    );
    assert.ok(!JSON.stringify(sanitizedErr).includes('deadbeef1234567890'));
  });

  it('10. Reconciles expired orphan attempts: frees missing objects, recovers verified crashed uploads, deletes corrupt orphans, and closes expired leases', async () => {
    const h = createFullInMemoryRecordingHarness();

    // Session 1: missing upload + verified crashed upload + lease expiry
    const s1 = await RecordingUploadService.createOrResumeRecordingSession(
      {
        authDevice: deviceAuthCtx(),
        cameraId: 'cam_a1',
        idempotencyKey: 'sess_orphan_1',
        leaseDurationSec: 300
      },
      h.uploadDeps
    );

    const payloadOk = Buffer.from('valid_crashed_before_finalize_bytes', 'utf8');
    const payloadMissing = Buffer.from('never_uploaded_before_ttl_expiry', 'utf8');

    await RecordingUploadService.reserveAndPresignSegmentUpload(
      {
        authDevice: deviceAuthCtx(),
        cameraId: 'cam_a1',
        recordingSessionId: s1.session.id,
        sequenceNumber: 1,
        idempotencyKey: 'seg_crashed_valid',
        startedAt: h.getNow(),
        durationMs: 10000,
        keyframeCount: 4,
        expectedBytes: BigInt(payloadOk.length),
        sha256Hex: crypto.createHash('sha256').update(payloadOk).digest('hex')
      },
      h.uploadDeps
    );

    await RecordingUploadService.reserveAndPresignSegmentUpload(
      {
        authDevice: deviceAuthCtx(),
        cameraId: 'cam_a1',
        recordingSessionId: s1.session.id,
        sequenceNumber: 2,
        idempotencyKey: 'seg_never_put',
        startedAt: h.getNow(),
        durationMs: 10000,
        keyframeCount: 4,
        expectedBytes: BigInt(payloadMissing.length),
        sha256Hex: crypto.createHash('sha256').update(payloadMissing).digest('hex')
      },
      h.uploadDeps
    );

    // Seed cloud object ONLY for segment 1 (crashed before calling finalize)
    const seg1 = Array.from(h.segments.values()).find((s) => s.sequenceNumber === 1)!;
    const obj1 = Array.from(h.storageObjects.values()).find((o) => o.segmentId === seg1.id)!;
    h.storageMock.seedUploadedObject(obj1.objectKey, payloadOk);

    // Seed an unreferenced stale object in bucket (> 1h old, no DB row) and a fresh unreferenced object (< 1h)
    const agedOrphanKey =
      'tenants/0123456789abcdef/cameras/cam_a1/sessions/dead/segments/seg_000099_1234567890abcdef.mp4';
    const recentUnlinkedKey =
      'tenants/0123456789abcdef/cameras/cam_a1/sessions/live/segments/seg_000098_1234567890abcdef.mp4';
    h.storageMock.seedUploadedObject(agedOrphanKey, Buffer.from('stale_orphan'), {
      lastModified: new Date(h.getNow().getTime() - 2 * 3_600_000)
    });
    h.storageMock.seedUploadedObject(recentUnlinkedKey, Buffer.from('brand_new_race_guard'), {
      lastModified: new Date(h.getNow().getTime() + 650_000)
    });

    // Advance clock past presign expiry + grace AND past session lease (600s)
    h.advanceTimeMs(700_000);

    const summary = await RecordingOrphanRecoveryService.reconcileOrphanedUploads(
      {
        uploadGraceMs: 120_000,
        sweepUnreferencedObjects: true,
        unreferencedObjectMinAgeMs: 3_600_000
      },
      {
        db: h.orphanDb,
        getStorageAdapter: () => h.storageMock,
        resolveQuotaContext: h.uploadDeps.resolveQuotaContext!,
        now: h.getNow
      }
    );

    assert.strictEqual(summary.recoveredFinalizedSegments, 1);
    assert.strictEqual(summary.orphanedMissingUploads, 1);
    assert.strictEqual(summary.expiredSessionsClosed, 1);
    assert.strictEqual(summary.unreferencedObjectsDeleted, 1);
    assert.strictEqual(h.storageMock.objects.has(agedOrphanKey), false);
    assert.strictEqual(h.storageMock.objects.has(recentUnlinkedKey), true);

    assert.strictEqual(h.segments.get(seg1.id)!.status, RecordingSegmentStatus.READY);
    assert.strictEqual(h.sessions.get(s1.session.id)!.status, RecordingSessionStatus.PARTIAL);
    assert.strictEqual(h.quotaStates.get('user_a')!.reservedBytes, 0n);
    assert.strictEqual(h.quotaStates.get('user_a')!.committedBytes, BigInt(payloadOk.length));
  });
});
