/**
 * ZDEXCLOUD — RECORDING UPLOAD ORPHAN RECOVERY & RECONCILIATION (Phase 24.4)
 *
 * Scoped strictly to incomplete upload artifacts, crashed sessions, and unfinalized objects:
 * 1. Expired upload attempts (`ISSUED` / `IN_PROGRESS` past `presignedExpiresAt + uploadGraceMs`):
 *    - Checks object store via independent `HEAD Object`.
 *    - If valid uploaded object exists: recovers & finalizes atomically (`READY` + `STORED` + quota commit).
 *    - If absent: marks attempt `EXPIRED`, marks segment `ORPHANED`, releases `reservedBytes` (`RESERVATION_RELEASE`).
 *    - If corrupt/mismatched: deletes cloud object first (`storageDeleteConfirmed: true`), then releases quota (`ORPHAN_RECLAIM`).
 * 2. `DELETE_PENDING` incomplete upload cleanup retries before releasing quota.
 * 3. Lease-expired recording sessions (`PARTIAL` / `FAILED`) to avoid wedging `maxRecordingCameras`.
 * 4. Optional bounded bucket sweep for stale `tenants/` objects without any DB `RecordingStorageObject` row.
 *
 * Explicitly OUT of scope (deferred to Phase 24.6): retention-period deletion of `READY` recordings.
 */

import {
  CameraAuditEventType,
  RecordingSegmentStatus,
  RecordingSessionStatus,
  RecordingStorageObjectStatus,
  RecordingUploadAttemptStatus
} from '@prisma/client';
import { prisma } from '../config/database.js';
import { config } from '../config/env.js';
import { AppError } from '../errors/app-error.js';
import { appLogger, sanitizeLogString } from '../observability/logger.js';
import { scrubSensitiveEmbeddedStrings } from '../observability/redaction_patterns.js';
import { CameraService } from './camera_service.js';
import {
  createRecordingObjectStorageAdapterFromConfig,
  verifyHeadObjectIntegrity,
  type RecordingObjectStorageAdapter
} from './recording_object_storage_adapter.js';
import {
  RecordingQuotaService,
  createPrismaQuotaTxAdapter,
  type AuthoritativeRecordingQuotaContext,
  type RecordingQuotaTxAdapter
} from './recording_quota_service.js';
import {
  type RecordingSegmentRecord,
  type RecordingSessionRecord,
  type RecordingStorageObjectRecord,
  type RecordingUploadAttemptRecord
} from './recording_upload_service.js';

export const DEFAULT_ORPHAN_UPLOAD_GRACE_MS = 120_000; // 2 minutes past presign expiry
export const DEFAULT_UNREFERENCED_OBJECT_MIN_AGE_MS = 3_600_000; // 1 hour safety window
export const DEFAULT_ORPHAN_BATCH_SIZE = 50;

export interface ExpiredAttemptCandidate {
  attempt: RecordingUploadAttemptRecord;
  segment: RecordingSegmentRecord;
  storageObject: RecordingStorageObjectRecord | null;
  session: RecordingSessionRecord;
}

export interface DeletePendingCandidate {
  storageObject: RecordingStorageObjectRecord;
  segment: RecordingSegmentRecord;
}

export interface RecordingOrphanRecoveryDb {
  findExpiredUploadAttempts(cutoff: Date, limit: number): Promise<ExpiredAttemptCandidate[]>;
  hasNewerOpenAttempt(segmentId: string, minAttemptNumber: number, now: Date): Promise<boolean>;
  findDeletePendingIncompleteObjects(limit: number): Promise<DeletePendingCandidate[]>;
  findExpiredLeaseSessions(now: Date, limit: number): Promise<RecordingSessionRecord[]>;
  findExistingStorageObjectKeys(objectKeys: string[]): Promise<Set<string>>;
  runInTransaction<T>(fn: (tx: RecordingOrphanRecoveryTx) => Promise<T>): Promise<T>;
}

export interface RecordingOrphanRecoveryTx {
  readonly quotaAdapter: RecordingQuotaTxAdapter;

  reloadAttempt(attemptId: string): Promise<RecordingUploadAttemptRecord | null>;
  reloadSegment(segmentId: string): Promise<RecordingSegmentRecord | null>;
  reloadStorageObject(storageObjectId: string): Promise<RecordingStorageObjectRecord | null>;
  reloadSession(sessionId: string): Promise<RecordingSessionRecord | null>;

  updateAttempt(attemptId: string, patch: Partial<RecordingUploadAttemptRecord>): Promise<void>;
  updateSegment(segmentId: string, patch: Partial<RecordingSegmentRecord>): Promise<void>;
  updateStorageObject(storageObjectId: string, patch: Partial<RecordingStorageObjectRecord>): Promise<void>;
  updateSessionStatusIfVersionMatches(
    sessionId: string,
    expectedVersion: number,
    patch: Partial<RecordingSessionRecord>
  ): Promise<boolean>;
  incrementSessionCommittedSegment(params: {
    sessionId: string;
    expectedVersion: number;
    verifiedBytes: bigint;
    durationMs: number;
    sequenceNumber: number;
    now: Date;
  }): Promise<boolean>;

  recordAuditEvent(params: {
    cameraInstanceId?: string | null;
    userId?: string | null;
    actorType?: string;
    eventType: CameraAuditEventType;
    action: string;
    result?: string;
    metadata?: Record<string, any>;
  }): Promise<void>;
}

export interface OrphanReconciliationSummary {
  recoveredFinalizedSegments: number;
  orphanedMissingUploads: number;
  deletedCorruptUploads: number;
  deletePendingCleaned: number;
  expiredAttemptsClosed: number;
  expiredSessionsClosed: number;
  unreferencedObjectsDeleted: number;
  quotaReservedBytesReleased: string;
  errors: string[];
}

export interface RecordingOrphanRecoveryDeps {
  db?: RecordingOrphanRecoveryDb;
  getStorageAdapter?: () => RecordingObjectStorageAdapter;
  resolveQuotaContext?: (userId: string) => Promise<AuthoritativeRecordingQuotaContext>;
  now?: () => Date;
}

function createPrismaOrphanRecoveryDb(): RecordingOrphanRecoveryDb {
  return {
    async findExpiredUploadAttempts(cutoff, limit) {
      const rows = await prisma.recordingUploadAttempt.findMany({
        where: {
          status: { in: [RecordingUploadAttemptStatus.ISSUED, RecordingUploadAttemptStatus.IN_PROGRESS] },
          presignedExpiresAt: { lte: cutoff }
        },
        orderBy: { presignedExpiresAt: 'asc' },
        take: limit,
        include: {
          segment: {
            include: {
              storageObject: true,
              recordingSession: true
            }
          }
        }
      });

      return rows.map((row: any) => ({
        attempt: row,
        segment: row.segment,
        storageObject: row.segment?.storageObject || null,
        session: row.segment?.recordingSession
      }));
    },

    async hasNewerOpenAttempt(segmentId, minAttemptNumber, now) {
      const count = await prisma.recordingUploadAttempt.count({
        where: {
          segmentId,
          attemptNumber: { gt: minAttemptNumber },
          status: { in: [RecordingUploadAttemptStatus.ISSUED, RecordingUploadAttemptStatus.IN_PROGRESS] },
          presignedExpiresAt: { gt: now }
        }
      });
      return count > 0;
    },

    async findDeletePendingIncompleteObjects(limit) {
      const rows = await prisma.recordingStorageObject.findMany({
        where: {
          status: RecordingStorageObjectStatus.DELETE_PENDING,
          segment: {
            status: { not: RecordingSegmentStatus.READY }
          }
        },
        take: limit,
        include: { segment: true }
      });

      return rows.map((row: any) => ({
        storageObject: row,
        segment: row.segment
      }));
    },

    async findExpiredLeaseSessions(now, limit) {
      return prisma.cameraRecordingSession.findMany({
        where: {
          deletedAt: null,
          status: {
            in: [
              RecordingSessionStatus.INITIALIZING,
              RecordingSessionStatus.RECORDING,
              RecordingSessionStatus.STOPPING,
              RecordingSessionStatus.FINALIZING
            ]
          },
          leaseExpiresAt: { lte: now }
        },
        orderBy: { leaseExpiresAt: 'asc' },
        take: limit
      });
    },

    async findExistingStorageObjectKeys(objectKeys) {
      if (objectKeys.length === 0) return new Set();
      const rows = await prisma.recordingStorageObject.findMany({
        where: { objectKey: { in: objectKeys } },
        select: { objectKey: true }
      });
      return new Set(rows.map((r: any) => r.objectKey));
    },

    async runInTransaction(fn) {
      return prisma.$transaction(
        async (tx: any) => {
          const quotaAdapter = createPrismaQuotaTxAdapter(tx);
          const wrapper: RecordingOrphanRecoveryTx = {
            quotaAdapter,

            async reloadAttempt(attemptId) {
              return tx.recordingUploadAttempt.findUnique({ where: { id: attemptId } });
            },
            async reloadSegment(segmentId) {
              return tx.cameraRecordingSegment.findUnique({ where: { id: segmentId } });
            },
            async reloadStorageObject(storageObjectId) {
              return tx.recordingStorageObject.findUnique({ where: { id: storageObjectId } });
            },
            async reloadSession(sessionId) {
              return tx.cameraRecordingSession.findUnique({ where: { id: sessionId } });
            },
            async updateAttempt(attemptId, patch) {
              await tx.recordingUploadAttempt.update({
                where: { id: attemptId },
                data: {
                  ...(patch.status !== undefined ? { status: patch.status } : {}),
                  ...(patch.reportedBytes !== undefined ? { reportedBytes: patch.reportedBytes } : {}),
                  ...(patch.failureCode !== undefined ? { failureCode: patch.failureCode } : {}),
                  ...(patch.completedAt !== undefined ? { completedAt: patch.completedAt } : {})
                }
              });
            },
            async updateSegment(segmentId, patch) {
              await tx.cameraRecordingSegment.update({
                where: { id: segmentId },
                data: {
                  ...(patch.status !== undefined ? { status: patch.status } : {}),
                  ...(patch.verifiedBytes !== undefined ? { verifiedBytes: patch.verifiedBytes } : {}),
                  ...(patch.endedAt !== undefined ? { endedAt: patch.endedAt } : {})
                }
              });
            },
            async updateStorageObject(storageObjectId, patch) {
              await tx.recordingStorageObject.update({
                where: { id: storageObjectId },
                data: {
                  ...(patch.status !== undefined ? { status: patch.status } : {}),
                  ...(patch.sizeBytes !== undefined ? { sizeBytes: patch.sizeBytes } : {}),
                  ...(patch.etag !== undefined ? { etag: patch.etag } : {}),
                  ...(patch.objectVersionId !== undefined ? { objectVersionId: patch.objectVersionId } : {}),
                  ...(patch.verifiedChecksumSha256Base64 !== undefined
                    ? { verifiedChecksumSha256Base64: patch.verifiedChecksumSha256Base64 }
                    : {}),
                  ...(patch.encryptionMode !== undefined ? { encryptionMode: patch.encryptionMode } : {}),
                  ...(patch.deletedAt !== undefined ? { deletedAt: patch.deletedAt } : {}),
                  ...(patch.deleteRetryCount !== undefined ? { deleteRetryCount: patch.deleteRetryCount } : {}),
                  ...(patch.lastDeleteError !== undefined ? { lastDeleteError: patch.lastDeleteError } : {})
                }
              });
            },
            async updateSessionStatusIfVersionMatches(sessionId, expectedVersion, patch) {
              const res = await tx.cameraRecordingSession.updateMany({
                where: { id: sessionId, version: expectedVersion },
                data: {
                  ...(patch.status !== undefined ? { status: patch.status } : {}),
                  ...(patch.endedAt !== undefined ? { endedAt: patch.endedAt } : {}),
                  version: { increment: 1 }
                }
              });
              return Boolean(res && res.count > 0);
            },
            async incrementSessionCommittedSegment(params) {
              const res = await tx.cameraRecordingSession.updateMany({
                where: { id: params.sessionId, version: params.expectedVersion },
                data: {
                  segmentCount: { increment: 1 },
                  totalCommittedBytes: { increment: params.verifiedBytes },
                  totalDurationMs: { increment: BigInt(params.durationMs) },
                  lastSegmentAt: params.now,
                  version: { increment: 1 }
                }
              });
              return Boolean(res && res.count > 0);
            },
            async recordAuditEvent(params) {
              await CameraService.recordAuditEventWithTx(tx, params);
            }
          };

          return fn(wrapper);
        },
        { maxWait: 10000, timeout: 20000 }
      );
    }
  };
}

export class RecordingOrphanRecoveryService {
  public static async reconcileOrphanedUploads(
    options?: {
      batchSize?: number;
      uploadGraceMs?: number;
      sweepUnreferencedObjects?: boolean;
      unreferencedObjectMinAgeMs?: number;
    },
    deps?: RecordingOrphanRecoveryDeps
  ): Promise<OrphanReconciliationSummary> {
    const nowFn = deps?.now ?? (() => new Date());
    const now = nowFn();
    const batchSize = Math.min(200, Math.max(1, options?.batchSize ?? DEFAULT_ORPHAN_BATCH_SIZE));
    const uploadGraceMs = Math.max(0, options?.uploadGraceMs ?? DEFAULT_ORPHAN_UPLOAD_GRACE_MS);
    const cutoff = new Date(now.getTime() - uploadGraceMs);

    const db = deps?.db ?? createPrismaOrphanRecoveryDb();
    const resolveQuotaContext =
      deps?.resolveQuotaContext ??
      ((userId: string) => RecordingQuotaService.resolveAuthoritativeQuotaContext(userId));

    const summary: OrphanReconciliationSummary = {
      recoveredFinalizedSegments: 0,
      orphanedMissingUploads: 0,
      deletedCorruptUploads: 0,
      deletePendingCleaned: 0,
      expiredAttemptsClosed: 0,
      expiredSessionsClosed: 0,
      unreferencedObjectsDeleted: 0,
      quotaReservedBytesReleased: '0',
      errors: []
    };

    let storageAdapter: RecordingObjectStorageAdapter | null = null;
    try {
      const candidateAdapter = deps?.getStorageAdapter
        ? deps.getStorageAdapter()
        : createRecordingObjectStorageAdapterFromConfig(config);
      if (candidateAdapter.isEnabled()) {
        storageAdapter = candidateAdapter;
      }
    } catch (err) {
      const msg = scrubSensitiveEmbeddedStrings(
        err instanceof Error ? err.message : 'Storage adapter unavailable'
      );
      if (err instanceof AppError && err.errorCode === 'RECORDING_STORAGE_DISABLED') {
        // Storage disabled: still expire stale sessions safely without hitting object storage
        summary.expiredSessionsClosed += await this.reconcileExpiredLeaseSessions(db, now, batchSize, summary.errors);
        return summary;
      }
      summary.errors.push(sanitizeLogString(msg, 240));
      return summary;
    }

    let releasedBytesAccum = 0n;

    // 1. Reconcile expired upload attempts & unfinalized uploads
    const candidates = await db.findExpiredUploadAttempts(cutoff, batchSize);
    for (const candidate of candidates) {
      try {
        const { attempt, segment, storageObject, session } = candidate;

        if (segment.status === RecordingSegmentStatus.READY) {
          await db.runInTransaction(async (tx) => {
            const freshAttempt = await tx.reloadAttempt(attempt.id);
            if (
              freshAttempt &&
              (freshAttempt.status === RecordingUploadAttemptStatus.ISSUED ||
                freshAttempt.status === RecordingUploadAttemptStatus.IN_PROGRESS)
            ) {
              await tx.updateAttempt(attempt.id, {
                status: RecordingUploadAttemptStatus.CANCELLED,
                failureCode: 'SUPERSEDED_BY_READY_SEGMENT',
                completedAt: now
              });
              summary.expiredAttemptsClosed++;
            }
          });
          continue;
        }

        const hasNewer = await db.hasNewerOpenAttempt(segment.id, attempt.attemptNumber, now);
        if (hasNewer) {
          await db.runInTransaction(async (tx) => {
            await tx.updateAttempt(attempt.id, {
              status: RecordingUploadAttemptStatus.EXPIRED,
              failureCode: 'ATTEMPT_EXPIRED_NEWER_EXISTS',
              completedAt: now
            });
            summary.expiredAttemptsClosed++;
          });
          continue;
        }

        if (!storageAdapter || !storageObject) {
          await db.runInTransaction(async (tx) => {
            await tx.updateAttempt(attempt.id, {
              status: RecordingUploadAttemptStatus.EXPIRED,
              failureCode: 'MISSING_STORAGE_OBJECT_MAPPING',
              completedAt: now
            });
            summary.expiredAttemptsClosed++;
          });
          continue;
        }

        // Check actual cloud object state outside DB transaction
        const head = await storageAdapter.headObject(storageObject.objectKey, now);

        if (!head.exists) {
          // Upload never landed before expiry -> mark ORPHANED & release reserved quota cleanly
          await db.runInTransaction(async (tx) => {
            const freshSegment = await tx.reloadSegment(segment.id);
            if (
              !freshSegment ||
              freshSegment.status === RecordingSegmentStatus.READY ||
              freshSegment.status === RecordingSegmentStatus.ORPHANED ||
              freshSegment.status === RecordingSegmentStatus.DELETED
            ) {
              return;
            }

            await tx.updateAttempt(attempt.id, {
              status: RecordingUploadAttemptStatus.EXPIRED,
              failureCode: 'OBJECT_NOT_UPLOADED_BEFORE_EXPIRY',
              completedAt: now
            });
            await tx.updateStorageObject(storageObject.id, {
              status: RecordingStorageObjectStatus.DELETED,
              deletedAt: now,
              lastDeleteError: 'ORPHAN_EXPIRY_ABSENT_IN_STORAGE'
            });
            await tx.updateSegment(freshSegment.id, {
              status: RecordingSegmentStatus.ORPHANED
            });

            if (freshSegment.expectedMaxBytes > 0n) {
              const rel = await RecordingQuotaService.releaseQuotaBytes(
                {
                  userId: freshSegment.userId,
                  entryType: 'RESERVATION_RELEASE',
                  releaseReservedBytes: freshSegment.expectedMaxBytes,
                  storageDeleteConfirmed: true,
                  idempotencyKey: `orphan_rel_${freshSegment.id}`,
                  recordingSessionId: freshSegment.recordingSessionId,
                  segmentId: freshSegment.id,
                  reason: 'expired_upload_object_absent'
                },
                { runInTransaction: async (fn) => fn(tx.quotaAdapter) }
              );
              if (rel.applied) {
                releasedBytesAccum += freshSegment.expectedMaxBytes;
              }
            }

            summary.orphanedMissingUploads++;
            summary.expiredAttemptsClosed++;
          });
          continue;
        }

        // Object exists in cloud storage -> verify cryptographic SHA-256 & exact byte length
        let verificationPassed = false;
        let verifiedHead: ReturnType<typeof verifyHeadObjectIntegrity> | null = null;
        try {
          if (segment.sha256Hex && /^[a-f0-9]{64}$/i.test(segment.sha256Hex)) {
            const sha256Base64 = Buffer.from(segment.sha256Hex, 'hex').toString('base64');
            verifiedHead = verifyHeadObjectIntegrity(head, {
              storageProvider: storageObject.storageProvider,
              expectedSizeBytes: segment.expectedMaxBytes,
              expectedSha256Base64: sha256Base64,
              expectedEncryptionMode: storageObject.encryptionMode
            });
            verificationPassed = true;
          }
        } catch {
          verificationPassed = false;
        }

        if (verificationPassed && verifiedHead) {
          const quotaContext = await resolveQuotaContext(segment.userId);
          await db.runInTransaction(async (tx) => {
            const freshSegment = await tx.reloadSegment(segment.id);
            const freshSession = await tx.reloadSession(session.id);
            if (
              !freshSegment ||
              !freshSession ||
              freshSegment.status === RecordingSegmentStatus.READY
            ) {
              return;
            }

            await RecordingQuotaService.commitVerifiedSegmentBytes(
              {
                userId: freshSegment.userId,
                reservedBytesToRelease: freshSegment.expectedMaxBytes,
                verifiedObjectBytes: verifiedHead!.verifiedBytes,
                verificationSource: 'OBJECT_STORE_HEAD',
                idempotencyKey: `commit_${freshSegment.idempotencyKey}`,
                recordingSessionId: freshSegment.recordingSessionId,
                segmentId: freshSegment.id,
                maxAllowedQuotaBytes: quotaContext.entitledQuotaBytes,
                reason: 'orphan_recovery_verified_finalize'
              },
              { runInTransaction: async (fn) => fn(tx.quotaAdapter) }
            );

            await tx.updateStorageObject(storageObject.id, {
              status: RecordingStorageObjectStatus.STORED,
              sizeBytes: verifiedHead!.verifiedBytes,
              etag: verifiedHead!.normalizedEtag,
              objectVersionId: head.versionId,
              verifiedChecksumSha256Base64: verifiedHead!.verifiedChecksumSha256Base64,
              encryptionMode: verifiedHead!.encryptionMode
            });
            await tx.updateSegment(freshSegment.id, {
              status: RecordingSegmentStatus.READY,
              verifiedBytes: verifiedHead!.verifiedBytes,
              endedAt: freshSegment.endedAt ?? now
            });
            await tx.updateAttempt(attempt.id, {
              status: RecordingUploadAttemptStatus.SUCCEEDED,
              reportedBytes: verifiedHead!.verifiedBytes,
              completedAt: now
            });
            await tx.incrementSessionCommittedSegment({
              sessionId: freshSession.id,
              expectedVersion: freshSession.version,
              verifiedBytes: verifiedHead!.verifiedBytes,
              durationMs: freshSegment.durationMs,
              sequenceNumber: freshSegment.sequenceNumber,
              now
            });
            await tx.recordAuditEvent({
              cameraInstanceId: freshSession.cameraInstanceId,
              userId: freshSegment.userId,
              actorType: 'SYSTEM',
              eventType: CameraAuditEventType.RECORDING_SEGMENT_FINALIZED,
              action: 'ORPHAN_RECOVERY_SEGMENT_FINALIZED',
              result: 'SUCCESS',
              metadata: {
                recordingSessionId: freshSession.id,
                segmentId: freshSegment.id,
                sequenceNumber: freshSegment.sequenceNumber,
                verifiedBytes: verifiedHead!.verifiedBytes.toString()
              }
            });

            summary.recoveredFinalizedSegments++;
          });
        } else {
          // Corrupt/unverified cloud object -> delete in cloud store first before releasing quota
          let deleted = false;
          try {
            const delRes = await storageAdapter.deleteObject(storageObject.objectKey, now);
            deleted = delRes.deleted;
          } catch {
            deleted = false;
          }

          await db.runInTransaction(async (tx) => {
            const freshSegment = await tx.reloadSegment(segment.id);
            if (!freshSegment || freshSegment.status === RecordingSegmentStatus.READY) {
              return;
            }

            await tx.updateAttempt(attempt.id, {
              status: RecordingUploadAttemptStatus.FAILED,
              failureCode: 'ORPHAN_OBJECT_VERIFICATION_FAILED',
              completedAt: now
            });
            await tx.updateSegment(freshSegment.id, {
              status: RecordingSegmentStatus.ORPHANED
            });

            if (deleted) {
              await tx.updateStorageObject(storageObject.id, {
                status: RecordingStorageObjectStatus.DELETED,
                deletedAt: now,
                lastDeleteError: 'ORPHAN_CORRUPT_OBJECT_DELETED'
              });

              const rel = await RecordingQuotaService.releaseQuotaBytes(
                {
                  userId: freshSegment.userId,
                  entryType: 'ORPHAN_RECLAIM',
                  releaseReservedBytes: freshSegment.expectedMaxBytes,
                  storageDeleteConfirmed: true,
                  idempotencyKey: `orphan_reclaim_${freshSegment.id}`,
                  recordingSessionId: freshSegment.recordingSessionId,
                  segmentId: freshSegment.id,
                  reason: 'orphan_corrupt_object_deleted'
                },
                { runInTransaction: async (fn) => fn(tx.quotaAdapter) }
              );
              if (rel.applied) {
                releasedBytesAccum += freshSegment.expectedMaxBytes;
              }
              summary.deletedCorruptUploads++;
            } else {
              await tx.updateStorageObject(storageObject.id, {
                status: RecordingStorageObjectStatus.DELETE_PENDING,
                deleteRetryCount: storageObject.deleteRetryCount + 1,
                lastDeleteError: 'ORPHAN_CORRUPT_DELETE_RETRY_PENDING'
              });
            }
          });
        }
      } catch (err) {
        const msg = scrubSensitiveEmbeddedStrings(
          err instanceof Error ? err.message : 'Unknown error recovering expired attempt'
        );
        summary.errors.push(sanitizeLogString(msg, 240));
      }
    }

    // 2. Retry DELETE_PENDING incomplete upload objects before releasing quota
    if (storageAdapter) {
      const pendingDeletes = await db.findDeletePendingIncompleteObjects(batchSize);
      for (const item of pendingDeletes) {
        try {
          const delRes = await storageAdapter.deleteObject(item.storageObject.objectKey, now);
          if (!delRes.deleted) continue;

          await db.runInTransaction(async (tx) => {
            const freshObj = await tx.reloadStorageObject(item.storageObject.id);
            const freshSegment = await tx.reloadSegment(item.segment.id);
            if (!freshObj || !freshSegment || freshSegment.status === RecordingSegmentStatus.READY) {
              return;
            }

            await tx.updateStorageObject(freshObj.id, {
              status: RecordingStorageObjectStatus.DELETED,
              deletedAt: now
            });
            await tx.updateSegment(freshSegment.id, {
              status: RecordingSegmentStatus.ORPHANED
            });

            if (freshSegment.expectedMaxBytes > 0n) {
              const rel = await RecordingQuotaService.releaseQuotaBytes(
                {
                  userId: freshSegment.userId,
                  entryType: 'ORPHAN_RECLAIM',
                  releaseReservedBytes: freshSegment.expectedMaxBytes,
                  storageDeleteConfirmed: true,
                  idempotencyKey: `orphan_pending_rel_${freshSegment.id}`,
                  recordingSessionId: freshSegment.recordingSessionId,
                  segmentId: freshSegment.id,
                  reason: 'delete_pending_incomplete_object_confirmed'
                },
                { runInTransaction: async (fn) => fn(tx.quotaAdapter) }
              );
              if (rel.applied) {
                releasedBytesAccum += freshSegment.expectedMaxBytes;
              }
            }
            summary.deletePendingCleaned++;
          });
        } catch (err) {
          const msg = scrubSensitiveEmbeddedStrings(
            err instanceof Error ? err.message : 'Failed DELETE_PENDING retry'
          );
          summary.errors.push(sanitizeLogString(msg, 240));
        }
      }
    }

    // 3. Close lease-expired open recording sessions so maxRecordingCameras is not wedged
    summary.expiredSessionsClosed += await this.reconcileExpiredLeaseSessions(
      db,
      now,
      batchSize,
      summary.errors
    );

    // 4. Optional bounded sweep of completely unreferenced bucket objects older than minAge
    if (storageAdapter && options?.sweepUnreferencedObjects) {
      const minAgeMs = Math.max(
        60_000,
        options.unreferencedObjectMinAgeMs ?? DEFAULT_UNREFERENCED_OBJECT_MIN_AGE_MS
      );
      try {
        const listed = await storageAdapter.listObjectsByPrefix({
          prefix: 'tenants/',
          maxKeys: batchSize,
          now
        });

        const oldCandidates = listed.items.filter(
          (obj) => now.getTime() - obj.lastModified.getTime() >= minAgeMs
        );
        if (oldCandidates.length > 0) {
          const knownKeys = await db.findExistingStorageObjectKeys(
            oldCandidates.map((o) => o.objectKey)
          );
          for (const orphanObj of oldCandidates) {
            if (knownKeys.has(orphanObj.objectKey)) continue;
            try {
              const del = await storageAdapter.deleteObject(orphanObj.objectKey, now);
              if (del.deleted && !del.alreadyAbsent) {
                summary.unreferencedObjectsDeleted++;
              }
            } catch (err) {
              const msg = scrubSensitiveEmbeddedStrings(
                err instanceof Error ? err.message : 'Failed deleting unreferenced object'
              );
              summary.errors.push(sanitizeLogString(msg, 240));
            }
          }
        }
      } catch (err) {
        const msg = scrubSensitiveEmbeddedStrings(
          err instanceof Error ? err.message : 'Prefix sweep failed'
        );
        summary.errors.push(sanitizeLogString(msg, 240));
      }
    }

    summary.quotaReservedBytesReleased = releasedBytesAccum.toString();
    return summary;
  }

  private static async reconcileExpiredLeaseSessions(
    db: RecordingOrphanRecoveryDb,
    now: Date,
    batchSize: number,
    errors: string[]
  ): Promise<number> {
    let closedCount = 0;
    const expiredSessions = await db.findExpiredLeaseSessions(now, batchSize);
    for (const session of expiredSessions) {
      try {
        const nextStatus =
          session.segmentCount > 0
            ? RecordingSessionStatus.PARTIAL
            : RecordingSessionStatus.FAILED;

        const closed = await db.runInTransaction(async (tx) => {
          const ok = await tx.updateSessionStatusIfVersionMatches(session.id, session.version, {
            status: nextStatus,
            endedAt: session.endedAt ?? now
          });
          if (!ok) return false;

          await tx.recordAuditEvent({
            cameraInstanceId: session.cameraInstanceId,
            userId: session.userId,
            actorType: 'SYSTEM',
            eventType:
              nextStatus === RecordingSessionStatus.FAILED
                ? CameraAuditEventType.RECORDING_SESSION_FAILED
                : CameraAuditEventType.RECORDING_SESSION_COMPLETED,
            action: 'RECORDING_SESSION_LEASE_EXPIRED',
            result: nextStatus === RecordingSessionStatus.FAILED ? 'FAILED' : 'SUCCESS',
            metadata: {
              recordingSessionId: session.id,
              closedStatus: nextStatus,
              segmentCount: session.segmentCount
            }
          });
          return true;
        });

        if (closed) {
          closedCount++;
        }
      } catch (err) {
        const msg = scrubSensitiveEmbeddedStrings(
          err instanceof Error ? err.message : 'Failed closing expired session lease'
        );
        errors.push(sanitizeLogString(msg, 240));
      }
    }
    return closedCount;
  }
}

export class RecordingUploadReconciliationWorker {
  private timer: NodeJS.Timeout | null = null;
  private isStarted = false;
  private isRunning = false;
  private activePromise: Promise<void> | null = null;
  private readonly intervalMs: number;
  private readonly initialDelayMs: number;
  private readonly enabled: boolean;

  constructor(options?: { enabled?: boolean; intervalMs?: number; initialDelayMs?: number }) {
    this.enabled = options?.enabled ?? Boolean(config.RECORDING_STORAGE_ENABLED);
    this.intervalMs = Math.max(30_000, options?.intervalMs ?? 120_000);
    this.initialDelayMs = Math.max(5_000, options?.initialDelayMs ?? 15_000);
  }

  public start(): void {
    if (!this.enabled || this.isStarted) {
      return;
    }
    this.isStarted = true;
    this.scheduleNext(this.initialDelayMs);
  }

  private scheduleNext(delayMs: number): void {
    if (!this.isStarted) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.executeCycle();
    }, delayMs);
    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  private async executeCycle(): Promise<void> {
    if (!this.isStarted || this.isRunning) return;
    this.isRunning = true;
    const cyclePromise = (async () => {
      try {
        await RecordingOrphanRecoveryService.reconcileOrphanedUploads({
          sweepUnreferencedObjects: false
        });
      } catch (err) {
        const safeMsg = sanitizeLogString(
          scrubSensitiveEmbeddedStrings(
            err instanceof Error ? err.message : 'Recording orphan reconciliation error'
          ),
          240
        );
        appLogger.warn('Recording orphan upload reconciliation cycle failed', {
          event: 'RECORDING_ORPHAN_RECONCILE_CYCLE_FAILED',
          error: safeMsg
        });
      } finally {
        this.isRunning = false;
        this.activePromise = null;
        if (this.isStarted) {
          this.scheduleNext(this.intervalMs);
        }
      }
    })();

    this.activePromise = cyclePromise;
    await cyclePromise;
  }

  public async stop(timeoutMs = 5000): Promise<void> {
    this.isStarted = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.activePromise) {
      await Promise.race([
        this.activePromise,
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))
      ]);
    }
  }
}

export const defaultRecordingUploadReconciliationWorker =
  new RecordingUploadReconciliationWorker();
