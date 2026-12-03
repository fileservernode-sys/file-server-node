import crypto from 'node:crypto';
import { prisma } from '../config/database.js';
import {
  RecordingSessionStatus,
  RecordingSegmentStatus,
  RecordingStorageObjectStatus,
  RecordingUsageLedgerEntryType
} from '@prisma/client';
import {
  EntitlementService,
  type MultiProductResolvedEntitlements
} from './billing/entitlement_service.js';
import {
  ConflictError,
  NotFoundError,
  RecordingEntitlementError,
  RecordingQuotaExceededError,
  ValidationError
} from '../errors/app-error.js';

/**
 * ZDEXCLOUD RECORDING QUOTA & METADATA FOUNDATION SERVICE (Phase 24.2)
 *
 * Architectural Boundaries:
 * - Provides concurrency-safe account quota state locking, idempotent ledger accounting,
 *   authoritative entitlement resolution (isolated from Storage MAX_SERVERS quotas),
 *   and secret-free customer DTO projection helpers.
 * - Rejects unverified client-supplied sizes when committing durable cloud storage;
 *   only verified object-storage metadata (`OBJECT_STORE_HEAD`) or confirmed deletions
 *   (`OBJECT_STORE_DELETE`) may mutate committed storage balances.
 * - Exposes NO HTTP routes, presigned upload/playback execution, or background workers
 *   in Phase 24.2 (reserved for Phase 24.4+).
 */

export const TERMINAL_PLAYABLE_SESSION_STATUSES = new Set<string>([
  RecordingSessionStatus.COMPLETED,
  RecordingSessionStatus.PARTIAL
]);

export const PLAYABLE_SEGMENT_STATUS = RecordingSegmentStatus.READY;
export const PLAYABLE_STORAGE_OBJECT_STATUS = RecordingStorageObjectStatus.STORED;

export type SegmentVerificationSource = 'OBJECT_STORE_HEAD';

export interface QuotaStateRecord {
  id: string;
  userId: string;
  committedBytes: bigint;
  reservedBytes: bigint;
  lastReconciledAt: Date | null;
  version: number;
}

export interface QuotaLedgerRecord {
  id: string;
  userId: string;
  recordingSessionId: string | null;
  segmentId: string | null;
  entryType: RecordingUsageLedgerEntryType;
  deltaCommittedBytes: bigint;
  deltaReservedBytes: bigint;
  committedBalanceAfter: bigint;
  reservedBalanceAfter: bigint;
  idempotencyKey: string;
  verificationSource: string | null;
  reason: string;
  createdAt: Date;
}

export interface RecordingQuotaTxAdapter {
  ensureAndLockQuotaState(userId: string): Promise<QuotaStateRecord>;
  updateQuotaState(params: {
    userId: string;
    committedBytes: bigint;
    reservedBytes: bigint;
    nextVersion: number;
    lastReconciledAt?: Date | null;
  }): Promise<QuotaStateRecord>;
  findLedgerByIdempotencyKey(idempotencyKey: string): Promise<QuotaLedgerRecord | null>;
  createLedgerEntry(data: {
    userId: string;
    recordingSessionId?: string | null;
    segmentId?: string | null;
    entryType: RecordingUsageLedgerEntryType;
    deltaCommittedBytes: bigint;
    deltaReservedBytes: bigint;
    committedBalanceAfter: bigint;
    reservedBalanceAfter: bigint;
    idempotencyKey: string;
    verificationSource?: string | null;
    reason: string;
  }): Promise<QuotaLedgerRecord>;
}

export type RecordingQuotaTxRunner = <T>(
  fn: (adapter: RecordingQuotaTxAdapter) => Promise<T>
) => Promise<T>;

export interface RecordingQuotaMutationResult {
  applied: boolean;
  idempotentReplay: boolean;
  state: QuotaStateRecord;
  ledgerEntry: QuotaLedgerRecord;
}

export interface AuthoritativeRecordingQuotaContext {
  userId: string;
  recordingEnabled: boolean;
  entitledQuotaBytes: bigint;
  entitledRetentionDays: number;
  maxRecordingCameras: number;
  planCode: string;
  entitlementSource: string;
}

export interface CustomerRecordingSessionDTO {
  id: string;
  cameraInstanceId: string | null;
  cameraName: string | null;
  triggerSource: string;
  status: string;
  isPlayable: boolean;
  resolution: string | null;
  fps: number | null;
  codec: string;
  audioIncluded: boolean;
  startedAt: Date;
  endedAt: Date | null;
  lastSegmentAt: Date | null;
  totalDurationMs: string;
  totalCommittedBytes: string;
  segmentCount: number;
  retentionExpiresAt: Date | null;
}

export interface CustomerRecordingSegmentDTO {
  id: string;
  recordingSessionId: string;
  sequenceNumber: number;
  status: string;
  isPlayable: boolean;
  startedAt: Date;
  endedAt: Date | null;
  durationMs: number;
  containerFormat: string;
  verifiedBytes: string | null;
}

export function createPrismaQuotaTxAdapter(tx: any): RecordingQuotaTxAdapter {
  return {
    async ensureAndLockQuotaState(userId: string): Promise<QuotaStateRecord> {
      const seedId = `rq_${crypto.randomBytes(12).toString('hex')}`;
      await tx.$executeRawUnsafe(
        'INSERT IGNORE INTO `UserRecordingQuotaState` (`id`, `userId`, `committedBytes`, `reservedBytes`, `version`, `createdAt`, `updatedAt`) VALUES (?, ?, 0, 0, 1, CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3))',
        seedId,
        userId
      );

      const rows = (await tx.$queryRawUnsafe(
        'SELECT `id`, `userId`, `committedBytes`, `reservedBytes`, `lastReconciledAt`, `version` FROM `UserRecordingQuotaState` WHERE `userId` = ? FOR UPDATE',
        userId
      )) as Array<Record<string, any>>;

      const row = rows?.[0];
      if (!row) {
        throw new NotFoundError(`Unable to acquire recording quota lock for user '${userId}'.`);
      }

      return {
        id: String(row.id),
        userId: String(row.userId),
        committedBytes: BigInt(row.committedBytes ?? 0),
        reservedBytes: BigInt(row.reservedBytes ?? 0),
        lastReconciledAt: row.lastReconciledAt ? new Date(row.lastReconciledAt) : null,
        version: Number(row.version ?? 1)
      };
    },

    async updateQuotaState(params): Promise<QuotaStateRecord> {
      const updated = await tx.userRecordingQuotaState.update({
        where: { userId: params.userId },
        data: {
          committedBytes: params.committedBytes,
          reservedBytes: params.reservedBytes,
          version: params.nextVersion,
          ...(params.lastReconciledAt !== undefined
            ? { lastReconciledAt: params.lastReconciledAt }
            : {})
        }
      });

      return {
        id: updated.id,
        userId: updated.userId,
        committedBytes: BigInt(updated.committedBytes ?? 0),
        reservedBytes: BigInt(updated.reservedBytes ?? 0),
        lastReconciledAt: updated.lastReconciledAt ?? null,
        version: updated.version
      };
    },

    async findLedgerByIdempotencyKey(idempotencyKey: string): Promise<QuotaLedgerRecord | null> {
      const existing = await tx.recordingUsageLedger.findUnique({
        where: { idempotencyKey }
      });
      if (!existing) return null;
      return {
        id: existing.id,
        userId: existing.userId,
        recordingSessionId: existing.recordingSessionId ?? null,
        segmentId: existing.segmentId ?? null,
        entryType: existing.entryType,
        deltaCommittedBytes: BigInt(existing.deltaCommittedBytes ?? 0),
        deltaReservedBytes: BigInt(existing.deltaReservedBytes ?? 0),
        committedBalanceAfter: BigInt(existing.committedBalanceAfter ?? 0),
        reservedBalanceAfter: BigInt(existing.reservedBalanceAfter ?? 0),
        idempotencyKey: existing.idempotencyKey,
        verificationSource: existing.verificationSource ?? null,
        reason: existing.reason,
        createdAt: existing.createdAt
      };
    },

    async createLedgerEntry(data): Promise<QuotaLedgerRecord> {
      const created = await tx.recordingUsageLedger.create({
        data: {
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
          reason: data.reason
        }
      });

      return {
        id: created.id,
        userId: created.userId,
        recordingSessionId: created.recordingSessionId ?? null,
        segmentId: created.segmentId ?? null,
        entryType: created.entryType,
        deltaCommittedBytes: BigInt(created.deltaCommittedBytes ?? 0),
        deltaReservedBytes: BigInt(created.deltaReservedBytes ?? 0),
        committedBalanceAfter: BigInt(created.committedBalanceAfter ?? 0),
        reservedBalanceAfter: BigInt(created.reservedBalanceAfter ?? 0),
        idempotencyKey: created.idempotencyKey,
        verificationSource: created.verificationSource ?? null,
        reason: created.reason,
        createdAt: created.createdAt
      };
    }
  };
}

const defaultPrismaTxRunner: RecordingQuotaTxRunner = async <T>(
  fn: (adapter: RecordingQuotaTxAdapter) => Promise<T>
): Promise<T> => {
  return prisma.$transaction(
    async (tx: any) => fn(createPrismaQuotaTxAdapter(tx)),
    { maxWait: 10000, timeout: 20000 }
  );
};

export function normalizePositiveBigInt(value: bigint | number, fieldName: string): bigint {
  let asBigInt: bigint;
  try {
    asBigInt = typeof value === 'bigint' ? value : BigInt(Math.trunc(value));
  } catch {
    throw new ValidationError(`${fieldName} must be a valid integer byte count.`);
  }
  if (typeof value === 'number' && (!Number.isFinite(value) || !Number.isInteger(value))) {
    throw new ValidationError(`${fieldName} must be a finite integer byte count.`);
  }
  if (asBigInt <= 0n) {
    throw new ValidationError(`${fieldName} must be strictly greater than zero.`);
  }
  return asBigInt;
}

export function normalizeNonNegativeBigInt(value: bigint | number, fieldName: string): bigint {
  let asBigInt: bigint;
  try {
    asBigInt = typeof value === 'bigint' ? value : BigInt(Math.trunc(value));
  } catch {
    throw new ValidationError(`${fieldName} must be a valid non-negative integer.`);
  }
  if (typeof value === 'number' && (!Number.isFinite(value) || !Number.isInteger(value))) {
    throw new ValidationError(`${fieldName} must be a finite integer.`);
  }
  if (asBigInt < 0n) {
    throw new ValidationError(`${fieldName} cannot be negative.`);
  }
  return asBigInt;
}

/**
 * Projects a recording session strictly for customer consumption.
 * Strips internal object storage coordinates and marks unfinished/deleting/deleted sessions unplayable.
 */
export function projectRecordingSessionForCustomer(session: {
  id: string;
  cameraInstanceId: string | null;
  cameraNameSnapshot?: string | null;
  triggerSource: string;
  status: string;
  resolutionSnapshot?: string | null;
  fpsSnapshot?: number | null;
  codecSnapshot?: string;
  audioIncluded?: boolean;
  startedAt: Date;
  endedAt?: Date | null;
  lastSegmentAt?: Date | null;
  totalDurationMs?: bigint | number;
  totalCommittedBytes?: bigint | number;
  segmentCount?: number;
  retentionExpiresAt?: Date | null;
  deletedAt?: Date | null;
  playableSegmentCount?: number;
}): CustomerRecordingSessionDTO {
  const playableSegments =
    typeof session.playableSegmentCount === 'number'
      ? session.playableSegmentCount
      : Number(session.segmentCount ?? 0);

  const isPlayable =
    session.deletedAt == null &&
    TERMINAL_PLAYABLE_SESSION_STATUSES.has(session.status) &&
    playableSegments > 0;

  return {
    id: session.id,
    cameraInstanceId: session.cameraInstanceId ?? null,
    cameraName: session.cameraNameSnapshot ?? null,
    triggerSource: session.triggerSource,
    status: session.status,
    isPlayable,
    resolution: session.resolutionSnapshot ?? null,
    fps: session.fpsSnapshot ?? null,
    codec: session.codecSnapshot ?? 'H264',
    audioIncluded: Boolean(session.audioIncluded),
    startedAt: session.startedAt,
    endedAt: session.endedAt ?? null,
    lastSegmentAt: session.lastSegmentAt ?? null,
    totalDurationMs: BigInt(session.totalDurationMs ?? 0).toString(),
    totalCommittedBytes: BigInt(session.totalCommittedBytes ?? 0).toString(),
    segmentCount: Number(session.segmentCount ?? 0),
    retentionExpiresAt: session.retentionExpiresAt ?? null
  };
}

/**
 * Projects a recording segment strictly for customer consumption.
 * Object keys, bucket names, regions, ETags, and DEKs are never emitted.
 */
export function projectRecordingSegmentForCustomer(segment: {
  id: string;
  recordingSessionId: string;
  sequenceNumber: number;
  status: string;
  startedAt: Date;
  endedAt?: Date | null;
  durationMs: number;
  containerFormat?: string;
  verifiedBytes?: bigint | number | null;
  deletedAt?: Date | null;
  storageObject?: { status: string } | null;
}): CustomerRecordingSegmentDTO {
  const isPlayable =
    segment.deletedAt == null &&
    segment.status === PLAYABLE_SEGMENT_STATUS &&
    segment.storageObject?.status === PLAYABLE_STORAGE_OBJECT_STATUS;

  return {
    id: segment.id,
    recordingSessionId: segment.recordingSessionId,
    sequenceNumber: segment.sequenceNumber,
    status: segment.status,
    isPlayable,
    startedAt: segment.startedAt,
    endedAt: segment.endedAt ?? null,
    durationMs: segment.durationMs,
    containerFormat: segment.containerFormat ?? 'FMP4_H264',
    verifiedBytes:
      segment.verifiedBytes !== null && segment.verifiedBytes !== undefined
        ? BigInt(segment.verifiedBytes).toString()
        : null
  };
}

export class RecordingQuotaService {
  /**
   * Resolves the account's authoritative Camera recording entitlement context.
   * Storage plan limits (`MAX_SERVERS`, `PRIORITY_RELAY`) never grant recording bytes.
   */
  static async resolveAuthoritativeQuotaContext(
    userId: string,
    resolver: (uid: string) => Promise<MultiProductResolvedEntitlements> =
      EntitlementService.resolveUserEntitlements.bind(EntitlementService)
  ): Promise<AuthoritativeRecordingQuotaContext> {
    if (!userId || !userId.trim()) {
      throw new ValidationError('Valid userId is required for recording quota evaluation.');
    }

    const entitlements = await resolver(userId);
    const cam = entitlements.camera;
    const recordingEnabled = Boolean(cam?.recordingEnabled);
    const entitledQuotaBytes = recordingEnabled
      ? BigInt(Math.max(0, Math.trunc(Number(cam?.recordingStorageBytes ?? 0))))
      : 0n;

    return {
      userId,
      recordingEnabled,
      entitledQuotaBytes,
      entitledRetentionDays: recordingEnabled
        ? Math.max(0, Math.trunc(Number(cam?.recordingRetentionDays ?? 0)))
        : 0,
      maxRecordingCameras: recordingEnabled
        ? Math.max(0, Math.trunc(Number(cam?.maxRecordingCameras ?? 0)))
        : 0,
      planCode: cam?.planCode || 'NONE',
      entitlementSource: cam?.source || 'NONE'
    };
  }

  /**
   * Atomically reserves recording bytes before issuing a presigned upload authorization.
   * Locks `UserRecordingQuotaState`, rejects unentitled or over-quota requests, and
   * enforces idempotency against duplicate retries.
   */
  static async reserveQuotaBytes(
    params: {
      userId: string;
      bytesToReserve: bigint | number;
      idempotencyKey: string;
      recordingSessionId?: string | null;
      segmentId?: string | null;
      reason?: string;
      entitledQuotaBytesOverride?: bigint | number;
      recordingEnabledOverride?: boolean;
    },
    deps?: {
      runInTransaction?: RecordingQuotaTxRunner;
      resolveEntitlements?: (uid: string) => Promise<MultiProductResolvedEntitlements>;
    }
  ): Promise<RecordingQuotaMutationResult> {
    const { userId, idempotencyKey } = params;
    if (!userId || !userId.trim()) {
      throw new ValidationError('userId is required to reserve recording quota.');
    }
    if (!idempotencyKey || !idempotencyKey.trim()) {
      throw new ValidationError('idempotencyKey is required for recording quota reservation.');
    }

    const bytesToReserve = normalizePositiveBigInt(params.bytesToReserve, 'bytesToReserve');

    let entitledQuotaBytes: bigint;
    let recordingEnabled: boolean;
    if (
      params.entitledQuotaBytesOverride !== undefined ||
      params.recordingEnabledOverride !== undefined
    ) {
      recordingEnabled = Boolean(params.recordingEnabledOverride);
      entitledQuotaBytes = recordingEnabled
        ? normalizeNonNegativeBigInt(
            params.entitledQuotaBytesOverride ?? 0n,
            'entitledQuotaBytesOverride'
          )
        : 0n;
    } else {
      const ctx = await this.resolveAuthoritativeQuotaContext(userId, deps?.resolveEntitlements);
      recordingEnabled = ctx.recordingEnabled;
      entitledQuotaBytes = ctx.entitledQuotaBytes;
    }

    if (!recordingEnabled || entitledQuotaBytes <= 0n) {
      throw new RecordingEntitlementError(
        'Camera cloud recording entitlement or storage quota is not active on this account.'
      );
    }

    const txRunner = deps?.runInTransaction ?? defaultPrismaTxRunner;
    return txRunner(async (adapter) => {
      const state = await adapter.ensureAndLockQuotaState(userId);

      const existing = await adapter.findLedgerByIdempotencyKey(idempotencyKey);
      if (existing) {
        if (
          existing.userId !== userId ||
          existing.entryType !== RecordingUsageLedgerEntryType.RESERVE
        ) {
          throw new ConflictError(
            'Idempotency key conflict on recording quota reservation.',
            'LEDGER_IDEMPOTENCY_CONFLICT'
          );
        }
        return {
          applied: false,
          idempotentReplay: true,
          state,
          ledgerEntry: existing
        };
      }

      const projectedTotal = state.committedBytes + state.reservedBytes + bytesToReserve;
      if (projectedTotal > entitledQuotaBytes) {
        throw new RecordingQuotaExceededError(
          `Recording quota exceeded: projected ${projectedTotal.toString()} bytes exceeds limit ${entitledQuotaBytes.toString()} bytes.`
        );
      }

      const nextReserved = state.reservedBytes + bytesToReserve;
      const updatedState = await adapter.updateQuotaState({
        userId,
        committedBytes: state.committedBytes,
        reservedBytes: nextReserved,
        nextVersion: state.version + 1
      });

      const ledgerEntry = await adapter.createLedgerEntry({
        userId,
        recordingSessionId: params.recordingSessionId ?? null,
        segmentId: params.segmentId ?? null,
        entryType: RecordingUsageLedgerEntryType.RESERVE,
        deltaCommittedBytes: 0n,
        deltaReservedBytes: bytesToReserve,
        committedBalanceAfter: updatedState.committedBytes,
        reservedBalanceAfter: updatedState.reservedBytes,
        idempotencyKey,
        verificationSource: 'QUOTA_RESERVATION',
        reason: (params.reason || 'Reserve quota for recording segment upload').slice(0, 255)
      });

      return {
        applied: true,
        idempotentReplay: false,
        state: updatedState,
        ledgerEntry
      };
    });
  }

  /**
   * Atomically converts reserved quota into committed bytes using ONLY verified
   * object-storage metadata (`OBJECT_STORE_HEAD`). Client-reported sizes are rejected.
   */
  static async commitVerifiedSegmentBytes(
    params: {
      userId: string;
      reservedBytesToRelease: bigint | number;
      verifiedObjectBytes: bigint | number;
      verificationSource: SegmentVerificationSource;
      idempotencyKey: string;
      recordingSessionId?: string | null;
      segmentId?: string | null;
      maxAllowedQuotaBytes?: bigint | number;
      reason?: string;
    },
    deps?: {
      runInTransaction?: RecordingQuotaTxRunner;
    }
  ): Promise<RecordingQuotaMutationResult> {
    const { userId, idempotencyKey } = params;
    if (!userId || !userId.trim()) {
      throw new ValidationError('userId is required to commit recording quota.');
    }
    if (!idempotencyKey || !idempotencyKey.trim()) {
      throw new ValidationError('idempotencyKey is required for recording quota commit.');
    }
    if (params.verificationSource !== 'OBJECT_STORE_HEAD') {
      throw new ValidationError(
        'Recording quota commits require OBJECT_STORE_HEAD verification; client-supplied sizes are untrusted.',
        'UNVERIFIED_OBJECT_SIZE_REJECTED'
      );
    }

    const reservedRelease = normalizeNonNegativeBigInt(
      params.reservedBytesToRelease,
      'reservedBytesToRelease'
    );
    const verifiedBytes = normalizePositiveBigInt(
      params.verifiedObjectBytes,
      'verifiedObjectBytes'
    );
    const maxAllowedQuota =
      params.maxAllowedQuotaBytes !== undefined
        ? normalizeNonNegativeBigInt(params.maxAllowedQuotaBytes, 'maxAllowedQuotaBytes')
        : null;

    const txRunner = deps?.runInTransaction ?? defaultPrismaTxRunner;
    return txRunner(async (adapter) => {
      const state = await adapter.ensureAndLockQuotaState(userId);

      const existing = await adapter.findLedgerByIdempotencyKey(idempotencyKey);
      if (existing) {
        if (
          existing.userId !== userId ||
          existing.entryType !== RecordingUsageLedgerEntryType.COMMIT_ADJUST
        ) {
          throw new ConflictError(
            'Idempotency key conflict on recording quota commit.',
            'LEDGER_IDEMPOTENCY_CONFLICT'
          );
        }
        return {
          applied: false,
          idempotentReplay: true,
          state,
          ledgerEntry: existing
        };
      }

      if (state.reservedBytes < reservedRelease) {
        throw new ConflictError(
          'Reserved recording quota underflow prevented during commit.',
          'QUOTA_UNDERFLOW_PREVENTED'
        );
      }

      const nextReserved = state.reservedBytes - reservedRelease;
      const nextCommitted = state.committedBytes + verifiedBytes;

      if (maxAllowedQuota !== null && nextCommitted + nextReserved > maxAllowedQuota) {
        throw new RecordingQuotaExceededError(
          `Verified object size pushes usage (${(nextCommitted + nextReserved).toString()}) beyond quota (${maxAllowedQuota.toString()}).`
        );
      }

      const updatedState = await adapter.updateQuotaState({
        userId,
        committedBytes: nextCommitted,
        reservedBytes: nextReserved,
        nextVersion: state.version + 1
      });

      const ledgerEntry = await adapter.createLedgerEntry({
        userId,
        recordingSessionId: params.recordingSessionId ?? null,
        segmentId: params.segmentId ?? null,
        entryType: RecordingUsageLedgerEntryType.COMMIT_ADJUST,
        deltaCommittedBytes: verifiedBytes,
        deltaReservedBytes: -reservedRelease,
        committedBalanceAfter: updatedState.committedBytes,
        reservedBalanceAfter: updatedState.reservedBytes,
        idempotencyKey,
        verificationSource: 'OBJECT_STORE_HEAD',
        reason: (params.reason || 'Commit verified object bytes from HEAD check').slice(0, 255)
      });

      return {
        applied: true,
        idempotentReplay: false,
        state: updatedState,
        ledgerEntry
      };
    });
  }

  /**
   * Atomically releases reserved and/or committed quota bytes upon upload cancellation,
   * orphan reclamation, user-initiated deletion, or automated retention purge.
   */
  static async releaseQuotaBytes(
    params: {
      userId: string;
      entryType:
        | 'RESERVATION_RELEASE'
        | 'USER_DELETE_RELEASE'
        | 'RETENTION_PURGE_RELEASE'
        | 'ORPHAN_RECLAIM';
      releaseCommittedBytes?: bigint | number;
      releaseReservedBytes?: bigint | number;
      storageDeleteConfirmed: boolean;
      idempotencyKey: string;
      recordingSessionId?: string | null;
      segmentId?: string | null;
      reason: string;
    },
    deps?: {
      runInTransaction?: RecordingQuotaTxRunner;
    }
  ): Promise<RecordingQuotaMutationResult> {
    const { userId, idempotencyKey } = params;
    if (!userId || !userId.trim()) {
      throw new ValidationError('userId is required to release recording quota.');
    }
    if (!idempotencyKey || !idempotencyKey.trim()) {
      throw new ValidationError('idempotencyKey is required for recording quota release.');
    }

    const releaseCommitted = normalizeNonNegativeBigInt(
      params.releaseCommittedBytes ?? 0n,
      'releaseCommittedBytes'
    );
    const releaseReserved = normalizeNonNegativeBigInt(
      params.releaseReservedBytes ?? 0n,
      'releaseReservedBytes'
    );

    if (releaseCommitted === 0n && releaseReserved === 0n) {
      throw new ValidationError('At least one of releaseCommittedBytes or releaseReservedBytes must be > 0.');
    }

    if (releaseCommitted > 0n && !params.storageDeleteConfirmed) {
      throw new ValidationError(
        'Committed recording quota cannot be released before object storage deletion is confirmed.',
        'STORAGE_DELETE_UNCONFIRMED'
      );
    }

    const txRunner = deps?.runInTransaction ?? defaultPrismaTxRunner;
    return txRunner(async (adapter) => {
      const state = await adapter.ensureAndLockQuotaState(userId);

      const existing = await adapter.findLedgerByIdempotencyKey(idempotencyKey);
      if (existing) {
        if (existing.userId !== userId || existing.entryType !== params.entryType) {
          throw new ConflictError(
            'Idempotency key conflict on recording quota release.',
            'LEDGER_IDEMPOTENCY_CONFLICT'
          );
        }
        return {
          applied: false,
          idempotentReplay: true,
          state,
          ledgerEntry: existing
        };
      }

      if (state.committedBytes < releaseCommitted || state.reservedBytes < releaseReserved) {
        throw new ConflictError(
          'Negative recording quota state prevented during release.',
          'QUOTA_UNDERFLOW_PREVENTED'
        );
      }

      const nextCommitted = state.committedBytes - releaseCommitted;
      const nextReserved = state.reservedBytes - releaseReserved;

      const updatedState = await adapter.updateQuotaState({
        userId,
        committedBytes: nextCommitted,
        reservedBytes: nextReserved,
        nextVersion: state.version + 1,
        ...(releaseCommitted > 0n ? { lastReconciledAt: new Date() } : {})
      });

      const ledgerEntry = await adapter.createLedgerEntry({
        userId,
        recordingSessionId: params.recordingSessionId ?? null,
        segmentId: params.segmentId ?? null,
        entryType: params.entryType as RecordingUsageLedgerEntryType,
        deltaCommittedBytes: -releaseCommitted,
        deltaReservedBytes: -releaseReserved,
        committedBalanceAfter: updatedState.committedBytes,
        reservedBalanceAfter: updatedState.reservedBytes,
        idempotencyKey,
        verificationSource: params.storageDeleteConfirmed ? 'OBJECT_STORE_DELETE' : 'QUOTA_RECLAIM',
        reason: params.reason.slice(0, 255)
      });

      return {
        applied: true,
        idempotentReplay: false,
        state: updatedState,
        ledgerEntry
      };
    });
  }
}
