/**
 * ZDEXCLOUD — PHASE 24.2 WRITE-ONLY TEST SUITE
 * RECORDING INFRASTRUCTURE, SCHEMA & QUOTA FOUNDATION
 *
 * Execution Policy: WRITE-ONLY. ZERO TESTS EXECUTED IN PHASE 24.2.
 * Test Execution Status: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
 *
 * Covers:
 * 1. Prisma schema and migration expectations (7 recording entities, FK deletion rules,
 *    composite tenant integrity, unique sequence/idempotency keys, stream session isolation).
 * 2. Recording entitlement defaults, Storage isolation, and fail-closed resolution.
 * 3. Customer DTO ownership/privacy projection and non-playable status safety.
 * 4. Quota reservation, verified commit, delete/retention release, and underflow prevention.
 * 5. Duplicate ledger idempotency and cross-user conflict rejection.
 * 6. Concurrent multi-camera quota mutations via transactional lock serialization.
 * 7. Provider-neutral object-storage config validation and disabled-by-default invariants.
 * 8. Secret, credential, DEK, and SigV4 presigned-URL log/error redaction.
 * 9. Regression boundaries for existing Camera live-view and Storage catalog plans.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { BillingInterval, BillingStatus, CurrencyCode, ProductType } from '@prisma/client';
import {
  RECORDING_STORAGE_PROVIDERS,
  getNonSecretRecordingStorageDescriptor,
  recordingStorageEnvFields,
  validateRecordingStorageSettings,
  type RecordingStorageValidationInput
} from '../src/config/recording_storage_config.js';
import {
  CAMERA_RECORDING_ENTITLEMENT_DEFINITIONS,
  DEFAULT_FREE_CAMERA_ENTITLEMENTS,
  DEFAULT_FREE_STORAGE_ENTITLEMENTS,
  EntitlementService,
  buildFreeMultiProductEntitlements
} from '../src/services/billing/entitlement_service.js';
import { AccountProductSubscriptionService } from '../src/services/billing/account_product_subscription_service.js';
import { APPROVED_INITIAL_CATALOG } from '../src/services/billing/plan_service.js';
import {
  RecordingQuotaService,
  projectRecordingSegmentForCustomer,
  projectRecordingSessionForCustomer,
  type QuotaLedgerRecord,
  type QuotaStateRecord,
  type RecordingQuotaTxAdapter,
  type RecordingQuotaTxRunner
} from '../src/services/recording_quota_service.js';
import {
  ConflictError,
  RecordingEntitlementError,
  RecordingQuotaExceededError,
  ValidationError
} from '../src/errors/app-error.js';
import { sanitizeLogMetadata, sanitizeLogString } from '../src/observability/logger.js';
import { ErrorSanitizer } from '../src/utils/error_sanitizer.js';
import { sanitizeWorkerErrorMessage } from '../src/services/camera_reconciliation_worker.js';

function buildBaseStorageConfig(
  overrides: Partial<RecordingStorageValidationInput> = {}
): RecordingStorageValidationInput {
  return {
    NODE_ENV: 'production',
    RECORDING_STORAGE_ENABLED: false,
    RECORDING_STORAGE_PROVIDER: 'UNCONFIGURED',
    RECORDING_STORAGE_BUCKET: '',
    RECORDING_STORAGE_REGION: '',
    RECORDING_STORAGE_ENDPOINT: '',
    RECORDING_STORAGE_ACCESS_KEY_ID: '',
    RECORDING_STORAGE_SECRET_ACCESS_KEY: '',
    RECORDING_STORAGE_FORCE_PATH_STYLE: false,
    RECORDING_PRESIGN_PUT_TTL_SEC: 300,
    RECORDING_PRESIGN_GET_TTL_SEC: 120,
    ...overrides
  };
}

/**
 * In-memory concurrency-safe mock quota store simulating MySQL `FOR UPDATE` row locking
 * across overlapping asynchronous camera operations.
 */
function createLockedInMemoryQuotaHarness() {
  const states = new Map<string, QuotaStateRecord>();
  const ledgerByKey = new Map<string, QuotaLedgerRecord>();
  const userLocks = new Map<string, Promise<void>>();
  let ledgerSeq = 0;

  async function withUserRowLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const previous = userLocks.get(userId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    userLocks.set(userId, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  const runInTransaction: RecordingQuotaTxRunner = async <T>(
    fn: (adapter: RecordingQuotaTxAdapter) => Promise<T>
  ): Promise<T> => {
    return withUserRowLock('__tx_serialize__', async () => {
      await Promise.resolve();
      const snapshotStates = new Map<string, QuotaStateRecord>();
      for (const [k, v] of states.entries()) {
        snapshotStates.set(k, { ...v });
      }
      const snapshotLedger = new Map<string, QuotaLedgerRecord>();
      for (const [k, v] of ledgerByKey.entries()) {
        snapshotLedger.set(k, { ...v });
      }

      const txAdapter: RecordingQuotaTxAdapter = {
        async ensureAndLockQuotaState(userId: string): Promise<QuotaStateRecord> {
          if (!states.has(userId)) {
            states.set(userId, {
              id: `rq_${userId}`,
              userId,
              committedBytes: 0n,
              reservedBytes: 0n,
              lastReconciledAt: null,
              version: 1
            });
          }
          return { ...states.get(userId)! };
        },
        async updateQuotaState(params): Promise<QuotaStateRecord> {
          const current = states.get(params.userId)!;
          const next: QuotaStateRecord = {
            ...current,
            committedBytes: params.committedBytes,
            reservedBytes: params.reservedBytes,
            version: params.nextVersion,
            lastReconciledAt:
              params.lastReconciledAt !== undefined
                ? params.lastReconciledAt
                : current.lastReconciledAt
          };
          states.set(params.userId, next);
          return { ...next };
        },
        async findLedgerByIdempotencyKey(idempotencyKey: string): Promise<QuotaLedgerRecord | null> {
          const hit = ledgerByKey.get(idempotencyKey);
          return hit ? { ...hit } : null;
        },
        async createLedgerEntry(data): Promise<QuotaLedgerRecord> {
          if (ledgerByKey.has(data.idempotencyKey)) {
            throw new Error(`Duplicate idempotencyKey: ${data.idempotencyKey}`);
          }
          ledgerSeq += 1;
          const rec: QuotaLedgerRecord = {
            id: `led_${ledgerSeq}`,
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
            createdAt: new Date()
          };
          ledgerByKey.set(data.idempotencyKey, rec);
          return { ...rec };
        }
      };

      try {
        return await fn(txAdapter);
      } catch (err) {
        states.clear();
        for (const [k, v] of snapshotStates.entries()) states.set(k, v);
        ledgerByKey.clear();
        for (const [k, v] of snapshotLedger.entries()) ledgerByKey.set(k, v);
        throw err;
      }
    });
  };

  return {
    runInTransaction,
    getState: (userId: string) => states.get(userId),
    getLedgerCount: () => ledgerByKey.size
  };
}

describe('Phase 24.2: Recording Infrastructure, Schema & Quota Foundation', () => {
  describe('1. Prisma Schema & Migration Structure Verification', () => {
    const schemaPath = path.resolve(process.cwd(), 'prisma/schema.prisma');
    const migrationPath = path.resolve(
      process.cwd(),
      'prisma/migrations/20261203220000_add_camera_recording_schema_and_quota_foundation/migration.sql'
    );

    it('declares all 7 required recording entities, enums, BigInt counters, and migration SQL', () => {
      const schemaText = fs.readFileSync(schemaPath, 'utf8');
      const migrationSql = fs.readFileSync(migrationPath, 'utf8');

      const requiredModels = [
        'model CameraRecordingSession',
        'model CameraRecordingSegment',
        'model RecordingStorageObject',
        'model RecordingUploadAttempt',
        'model RecordingRetentionPolicy',
        'model UserRecordingQuotaState',
        'model RecordingUsageLedger'
      ];
      for (const modelDecl of requiredModels) {
        assert.ok(schemaText.includes(modelDecl), `Missing ${modelDecl} in schema.prisma`);
        const tableName = modelDecl.replace('model ', '');
        assert.ok(
          migrationSql.includes(`CREATE TABLE \`${tableName}\``),
          `Missing CREATE TABLE for ${tableName} in migration.sql`
        );
      }

      const requiredEntitlements = [
        'CAMERA_RECORDING',
        'CAMERA_RECORDING_STORAGE_BYTES',
        'CAMERA_RECORDING_RETENTION_DAYS',
        'CAMERA_MAX_RECORDING_CAMERAS'
      ];
      for (const code of requiredEntitlements) {
        assert.ok(schemaText.includes(code), `Missing EntitlementCode ${code}`);
        assert.ok(migrationSql.includes(code), `Missing ${code} in migration ENUM`);
      }

      const requiredUsageCategories = [
        'RECORDING_STORAGE_BYTES',
        'RECORDING_UPLOAD_BYTES',
        'RECORDING_PLAYBACK_BYTES',
        'RECORDING_MINUTES'
      ];
      for (const cat of requiredUsageCategories) {
        assert.ok(schemaText.includes(cat), `Missing CameraUsageCategory ${cat}`);
        assert.ok(migrationSql.includes(cat), `Missing usage category ${cat} in migration`);
      }

      assert.match(schemaText, /bigIntValue\s+BigInt\?/);
      assert.ok(migrationSql.includes('ADD COLUMN `bigIntValue` BIGINT NULL'));
    });

    it('preserves userId ownership on device/camera unlink, forbids redundant child FKs, and isolates CameraStreamSession', () => {
      const schemaText = fs.readFileSync(schemaPath, 'utf8');
      const sessionMatch = schemaText.match(/model CameraRecordingSession \{[\s\S]*?\n\}/);
      const segmentMatch = schemaText.match(/model CameraRecordingSegment \{[\s\S]*?\n\}/);
      const storageMatch = schemaText.match(/model RecordingStorageObject \{[\s\S]*?\n\}/);

      assert.ok(sessionMatch && segmentMatch && storageMatch);

      // Camera & Device links use SetNull on unlink, User uses Restrict
      assert.ok(sessionMatch[0].includes('references: [id], onDelete: Restrict'));
      assert.ok(sessionMatch[0].includes('CameraInstance?'));
      assert.ok(sessionMatch[0].includes('references: [id], onDelete: SetNull'));
      assert.ok(!sessionMatch[0].includes('CameraStreamSession'));

      // Child segment enforces composite FK [recordingSessionId, userId] and omits redundant cameraInstanceId/deviceId FKs
      assert.ok(segmentMatch[0].includes('fields: [recordingSessionId, userId], references: [id, userId], onDelete: Restrict'));
      assert.ok(segmentMatch[0].includes('@@unique([recordingSessionId, sequenceNumber]'));
      assert.ok(!segmentMatch[0].includes('cameraInstanceId'));

      // Storage object enforces composite FK [segmentId, userId] and provider/bucket/key uniqueness
      assert.ok(storageMatch[0].includes('fields: [segmentId, userId], references: [id, userId], onDelete: Restrict'));
      assert.ok(storageMatch[0].includes('@@unique([storageProvider, bucketName, objectKey]'));
    });
  });

  describe('2. Recording Entitlement Defaults, Isolation & Fail-Closed Resolution', () => {
    it('defaults FREE accounts and buildFreeMultiProductEntitlements to recordingEnabled=false and 0 quotas', () => {
      assert.strictEqual(DEFAULT_FREE_CAMERA_ENTITLEMENTS.recordingEnabled, false);
      assert.strictEqual(DEFAULT_FREE_CAMERA_ENTITLEMENTS.recordingStorageBytes, 0);
      assert.strictEqual(DEFAULT_FREE_CAMERA_ENTITLEMENTS.recordingRetentionDays, 0);
      assert.strictEqual(DEFAULT_FREE_CAMERA_ENTITLEMENTS.maxRecordingCameras, 0);

      const free = buildFreeMultiProductEntitlements('usr_free');
      assert.strictEqual(free.camera.recordingEnabled, false);
      assert.strictEqual(free.camera.recordingStorageBytes, 0);
      assert.strictEqual(free.camera.recordingRetentionDays, 0);
      assert.strictEqual(free.camera.maxRecordingCameras, 0);
      assert.strictEqual(free.entitlements.CAMERA_RECORDING, false);
      assert.strictEqual(free.entitlements.CAMERA_RECORDING_STORAGE_BYTES, 0);
      assert.strictEqual(free.entitlements.CAMERA_RECORDING_RETENTION_DAYS, 0);
      assert.strictEqual(free.entitlements.CAMERA_MAX_RECORDING_CAMERAS, 0);
    });

    it('keeps Storage entitlements isolated and rejects Storage Pro plans from granting recording bytes', async () => {
      assert.strictEqual(DEFAULT_FREE_STORAGE_ENTITLEMENTS.maxServers, 1);
      assert.ok(APPROVED_INITIAL_CATALOG.every((p) => p.code === 'FREE' || p.code.startsWith('PRO_')));
      assert.ok(CAMERA_RECORDING_ENTITLEMENT_DEFINITIONS.some((d) => d.code === 'CAMERA_RECORDING_STORAGE_BYTES'));

      const originalGetProductSlots = AccountProductSubscriptionService.getProductSlots;
      AccountProductSubscriptionService.getProductSlots = async () => [
        {
          id: 'slot_storage_pro',
          userId: 'usr_storage_pro',
          productType: ProductType.STORAGE,
          subscriptionId: 'sub_st_1',
          status: BillingStatus.ACTIVE,
          createdAt: new Date(),
          updatedAt: new Date(),
          subscription: {
            id: 'sub_st_1',
            userId: 'usr_storage_pro',
            planId: 'plan_pro_m',
            planPriceId: 'price_pro_m',
            provider: 'RAZORPAY',
            providerEnvironment: 'TEST',
            providerSubscriptionId: null,
            providerPlanId: null,
            status: BillingStatus.ACTIVE,
            billingInterval: BillingInterval.MONTHLY,
            currency: CurrencyCode.INR,
            amountMinorUnits: 4900,
            priceVersion: 1,
            currentPeriodStart: new Date(),
            currentPeriodEnd: new Date(Date.now() + 86400000),
            cancelAtPeriodEnd: false,
            cancelledAt: null,
            gracePeriodStartedAt: null,
            gracePeriodEndsAt: null,
            dunningMilestones: null,
            dunningLastEvaluatedAt: null,
            expiredAt: null,
            refundedAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            planPrice: {} as any,
            plan: {
              id: 'plan_pro_m',
              code: 'PRO_MONTHLY',
              name: 'Pro Monthly',
              description: null,
              productType: ProductType.STORAGE,
              interval: BillingInterval.MONTHLY,
              intervalCount: 1,
              serverLimit: 5,
              priorityRelay: true,
              isActive: true,
              createdAt: new Date(),
              updatedAt: new Date(),
              entitlements: []
            }
          } as any
        }
      ];

      try {
        const ctx = await RecordingQuotaService.resolveAuthoritativeQuotaContext('usr_storage_pro');
        assert.strictEqual(ctx.recordingEnabled, false);
        assert.strictEqual(ctx.entitledQuotaBytes, 0n);
        assert.strictEqual(ctx.entitledRetentionDays, 0);
        assert.strictEqual(ctx.maxRecordingCameras, 0);
      } finally {
        AccountProductSubscriptionService.getProductSlots = originalGetProductSlots;
      }
    });

    it('resolves >2GB BigInt recording quota only when CAMERA_RECORDING=true and clamps to 0 when false', async () => {
      const fiftyGbBytes = 50n * 1024n * 1024n * 1024n; // Exceeds 32-bit INT limit (2.14GB)
      const originalGetProductSlots = AccountProductSubscriptionService.getProductSlots;

      AccountProductSubscriptionService.getProductSlots = async (uid: string) => [
        {
          id: `slot_${uid}`,
          userId: uid,
          productType: ProductType.CAMERA,
          subscriptionId: `sub_${uid}`,
          status: BillingStatus.ACTIVE,
          createdAt: new Date(),
          updatedAt: new Date(),
          subscription: {
            id: `sub_${uid}`,
            userId: uid,
            planId: 'plan_cam',
            planPriceId: 'price_cam',
            provider: 'RAZORPAY',
            providerEnvironment: 'TEST',
            providerSubscriptionId: null,
            providerPlanId: null,
            status: BillingStatus.ACTIVE,
            billingInterval: BillingInterval.MONTHLY,
            currency: CurrencyCode.INR,
            amountMinorUnits: 9900,
            priceVersion: 1,
            currentPeriodStart: new Date(),
            currentPeriodEnd: new Date(Date.now() + 86400000),
            cancelAtPeriodEnd: false,
            cancelledAt: null,
            gracePeriodStartedAt: null,
            gracePeriodEndsAt: null,
            dunningMilestones: null,
            dunningLastEvaluatedAt: null,
            expiredAt: null,
            refundedAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            planPrice: {} as any,
            plan: {
              id: 'plan_cam',
              code: 'TEST_ONLY_CAMERA_FIXTURE',
              name: 'Fixture',
              description: null,
              productType: ProductType.CAMERA,
              interval: BillingInterval.MONTHLY,
              intervalCount: 1,
              serverLimit: 1,
              priorityRelay: false,
              isActive: true,
              createdAt: new Date(),
              updatedAt: new Date(),
              entitlements: [
                { entitlementDefinition: { code: 'MAX_CAMERAS' }, intValue: 4 },
                { entitlementDefinition: { code: 'CAMERA_STREAMING' }, boolValue: true },
                {
                  entitlementDefinition: { code: 'CAMERA_RECORDING' },
                  boolValue: uid === 'usr_rec_enabled'
                },
                {
                  entitlementDefinition: { code: 'CAMERA_RECORDING_STORAGE_BYTES' },
                  intValue: null,
                  bigIntValue: fiftyGbBytes
                },
                { entitlementDefinition: { code: 'CAMERA_RECORDING_RETENTION_DAYS' }, intValue: 30 },
                { entitlementDefinition: { code: 'CAMERA_MAX_RECORDING_CAMERAS' }, intValue: 2 }
              ]
            }
          } as any
        }
      ];

      try {
        const disabledCtx = await RecordingQuotaService.resolveAuthoritativeQuotaContext('usr_rec_disabled');
        assert.strictEqual(disabledCtx.recordingEnabled, false);
        assert.strictEqual(disabledCtx.entitledQuotaBytes, 0n);
        assert.strictEqual(disabledCtx.entitledRetentionDays, 0);
        assert.strictEqual(disabledCtx.maxRecordingCameras, 0);

        const enabledCtx = await RecordingQuotaService.resolveAuthoritativeQuotaContext('usr_rec_enabled');
        assert.strictEqual(enabledCtx.recordingEnabled, true);
        assert.strictEqual(enabledCtx.entitledQuotaBytes, fiftyGbBytes);
        assert.strictEqual(enabledCtx.entitledRetentionDays, 30);
        assert.strictEqual(enabledCtx.maxRecordingCameras, 2);
      } finally {
        AccountProductSubscriptionService.getProductSlots = originalGetProductSlots;
      }
    });
  });

  describe('3. Customer DTO Privacy & Unplayable Recording Safeguards', () => {
    it('strips object keys and marks unfinished/deleting/deleted items isPlayable=false', () => {
      const incompleteSession = projectRecordingSessionForCustomer({
        id: 'recsess_1',
        cameraInstanceId: null,
        cameraNameSnapshot: 'Front Porch',
        triggerSource: 'MANUAL',
        status: 'RECORDING',
        startedAt: new Date(),
        segmentCount: 5,
        totalDurationMs: 50000n,
        totalCommittedBytes: 0n
      });
      assert.strictEqual(incompleteSession.isPlayable, false);
      assert.strictEqual(incompleteSession.cameraInstanceId, null);

      const deletedSession = projectRecordingSessionForCustomer({
        id: 'recsess_del',
        cameraInstanceId: 'cam_1',
        triggerSource: 'MANUAL',
        status: 'COMPLETED',
        startedAt: new Date(),
        segmentCount: 5,
        deletedAt: new Date()
      });
      assert.strictEqual(deletedSession.isPlayable, false);

      const readySegment = projectRecordingSegmentForCustomer({
        id: 'recseg_1',
        recordingSessionId: 'recsess_1',
        sequenceNumber: 1,
        status: 'READY',
        startedAt: new Date(),
        durationMs: 10000,
        verifiedBytes: 5242880n,
        storageObject: { status: 'STORED' },
        ...({ objectKey: 'tenants/secret/seg.mp4', bucketName: 'priv-bucket' } as any)
      });
      assert.strictEqual(readySegment.isPlayable, true);
      assert.strictEqual((readySegment as any).objectKey, undefined);
      assert.strictEqual((readySegment as any).bucketName, undefined);

      const unverifiedSegment = projectRecordingSegmentForCustomer({
        id: 'recseg_2',
        recordingSessionId: 'recsess_1',
        sequenceNumber: 2,
        status: 'UPLOADED_UNVERIFIED',
        startedAt: new Date(),
        durationMs: 10000,
        storageObject: { status: 'PENDING_PUT' }
      });
      assert.strictEqual(unverifiedSegment.isPlayable, false);
    });
  });

  describe('4. Quota Reservation, Verified Commit, Release & Idempotency Invariants', () => {
    it('reserves, commits ONLY OBJECT_STORE_HEAD bytes, prevents underflow, and handles idempotent retries', async () => {
      const harness = createLockedInMemoryQuotaHarness();
      const quotaLimit = 10_000_000n;

      // 1. Reserve 6MB
      const res1 = await RecordingQuotaService.reserveQuotaBytes(
        {
          userId: 'usr_q1',
          bytesToReserve: 6_000_000n,
          idempotencyKey: 'res_seg_1',
          recordingSessionId: 'sess_1',
          segmentId: 'seg_1',
          recordingEnabledOverride: true,
          entitledQuotaBytesOverride: quotaLimit
        },
        { runInTransaction: harness.runInTransaction }
      );
      assert.strictEqual(res1.applied, true);
      assert.strictEqual(res1.state.reservedBytes, 6_000_000n);
      assert.strictEqual(res1.state.committedBytes, 0n);

      // Duplicate reservation retry with same idempotencyKey is no-op replay
      const res1Replay = await RecordingQuotaService.reserveQuotaBytes(
        {
          userId: 'usr_q1',
          bytesToReserve: 6_000_000n,
          idempotencyKey: 'res_seg_1',
          recordingEnabledOverride: true,
          entitledQuotaBytesOverride: quotaLimit
        },
        { runInTransaction: harness.runInTransaction }
      );
      assert.strictEqual(res1Replay.idempotentReplay, true);
      assert.strictEqual(res1Replay.applied, false);
      assert.strictEqual(harness.getState('usr_q1')?.reservedBytes, 6_000_000n);

      // Cross-tenant idempotency reuse is rejected
      await assert.rejects(
        () =>
          RecordingQuotaService.reserveQuotaBytes(
            {
              userId: 'usr_attacker',
              bytesToReserve: 1000n,
              idempotencyKey: 'res_seg_1',
              recordingEnabledOverride: true,
              entitledQuotaBytesOverride: quotaLimit
            },
            { runInTransaction: harness.runInTransaction }
          ),
        ConflictError
      );

      // 2. Second reservation pushing past 10MB ceiling fails closed
      await assert.rejects(
        () =>
          RecordingQuotaService.reserveQuotaBytes(
            {
              userId: 'usr_q1',
              bytesToReserve: 4_500_000n,
              idempotencyKey: 'res_seg_2',
              recordingEnabledOverride: true,
              entitledQuotaBytesOverride: quotaLimit
            },
            { runInTransaction: harness.runInTransaction }
          ),
        RecordingQuotaExceededError
      );

      // 3. Reject client-reported commit sizes
      await assert.rejects(
        () =>
          RecordingQuotaService.commitVerifiedSegmentBytes(
            {
              userId: 'usr_q1',
              reservedBytesToRelease: 6_000_000n,
              verifiedObjectBytes: 4_200_000n,
              verificationSource: 'CLIENT_REPORTED' as any,
              idempotencyKey: 'commit_bad'
            },
            { runInTransaction: harness.runInTransaction }
          ),
        ValidationError
      );

      // 4. Commit verified OBJECT_STORE_HEAD bytes (actual 4.2MB < 6MB reserved)
      const commit1 = await RecordingQuotaService.commitVerifiedSegmentBytes(
        {
          userId: 'usr_q1',
          reservedBytesToRelease: 6_000_000n,
          verifiedObjectBytes: 4_200_000n,
          verificationSource: 'OBJECT_STORE_HEAD',
          idempotencyKey: 'commit_seg_1',
          recordingSessionId: 'sess_1',
          segmentId: 'seg_1'
        },
        { runInTransaction: harness.runInTransaction }
      );
      assert.strictEqual(commit1.state.committedBytes, 4_200_000n);
      assert.strictEqual(commit1.state.reservedBytes, 0n);

      // 5. Reject committed byte release if object storage deletion is unconfirmed
      await assert.rejects(
        () =>
          RecordingQuotaService.releaseQuotaBytes(
            {
              userId: 'usr_q1',
              entryType: 'USER_DELETE_RELEASE',
              releaseCommittedBytes: 4_200_000n,
              storageDeleteConfirmed: false,
              idempotencyKey: 'del_unconfirmed',
              reason: 'Unconfirmed delete test'
            },
            { runInTransaction: harness.runInTransaction }
          ),
        ValidationError
      );

      // 6. Confirm object deletion releases quota cleanly
      const rel1 = await RecordingQuotaService.releaseQuotaBytes(
        {
          userId: 'usr_q1',
          entryType: 'RETENTION_PURGE_RELEASE',
          releaseCommittedBytes: 4_200_000n,
          storageDeleteConfirmed: true,
          idempotencyKey: 'purge_seg_1',
          reason: 'Retention policy expired segment deleted'
        },
        { runInTransaction: harness.runInTransaction }
      );
      assert.strictEqual(rel1.state.committedBytes, 0n);

      // 7. Reject release exceeding balance (prevents negative totals)
      await assert.rejects(
        () =>
          RecordingQuotaService.releaseQuotaBytes(
            {
              userId: 'usr_q1',
              entryType: 'RETENTION_PURGE_RELEASE',
              releaseCommittedBytes: 1n,
              storageDeleteConfirmed: true,
              idempotencyKey: 'purge_underflow',
              reason: 'Underflow guard'
            },
            { runInTransaction: harness.runInTransaction }
          ),
        ConflictError
      );
    });

    it('rejects reservation on unentitled accounts cleanly (fail closed)', async () => {
      const harness = createLockedInMemoryQuotaHarness();
      await assert.rejects(
        () =>
          RecordingQuotaService.reserveQuotaBytes(
            {
              userId: 'usr_no_rec',
              bytesToReserve: 1024n,
              idempotencyKey: 'res_denied',
              recordingEnabledOverride: false,
              entitledQuotaBytesOverride: 0n
            },
            { runInTransaction: harness.runInTransaction }
          ),
        RecordingEntitlementError
      );
    });

    it('serializes concurrent multi-camera reservations so total never exceeds ceiling', async () => {
      const harness = createLockedInMemoryQuotaHarness();
      const quotaLimit = 10_000_000n;

      // Two cameras concurrently request 6MB each under the same 10MB account quota
      const results = await Promise.allSettled([
        RecordingQuotaService.reserveQuotaBytes(
          {
            userId: 'usr_multi_cam',
            bytesToReserve: 6_000_000n,
            idempotencyKey: 'camA_seg1',
            recordingSessionId: 'sess_camA',
            recordingEnabledOverride: true,
            entitledQuotaBytesOverride: quotaLimit
          },
          { runInTransaction: harness.runInTransaction }
        ),
        RecordingQuotaService.reserveQuotaBytes(
          {
            userId: 'usr_multi_cam',
            bytesToReserve: 6_000_000n,
            idempotencyKey: 'camB_seg1',
            recordingSessionId: 'sess_camB',
            recordingEnabledOverride: true,
            entitledQuotaBytesOverride: quotaLimit
          },
          { runInTransaction: harness.runInTransaction }
        )
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');

      assert.strictEqual(fulfilled.length, 1);
      assert.strictEqual(rejected.length, 1);
      assert.ok((rejected[0] as PromiseRejectedResult).reason instanceof RecordingQuotaExceededError);
      assert.strictEqual(harness.getState('usr_multi_cam')?.reservedBytes, 6_000_000n);
    });
  });

  describe('5. Object-Storage Config Validation & Secret Log Redaction', () => {
    it('defaults recording storage to disabled and remains provider-neutral', () => {
      const defaults = buildBaseStorageConfig();
      const parsedEnabled = recordingStorageEnvFields.RECORDING_STORAGE_ENABLED.parse(undefined);
      const parsedProvider = recordingStorageEnvFields.RECORDING_STORAGE_PROVIDER.parse(undefined);

      assert.strictEqual(parsedEnabled, false);
      assert.strictEqual(parsedProvider, 'UNCONFIGURED');
      assert.ok(RECORDING_STORAGE_PROVIDERS.includes('CLOUDFLARE_R2'));
      assert.ok(RECORDING_STORAGE_PROVIDERS.includes('AWS_S3'));
      assert.deepStrictEqual(validateRecordingStorageSettings(defaults), []);

      const desc = getNonSecretRecordingStorageDescriptor({
        ...defaults,
        RECORDING_STORAGE_ACCESS_KEY_ID: 'secret-key-id',
        RECORDING_STORAGE_SECRET_ACCESS_KEY: 'super-secret-value'
      });
      assert.strictEqual(desc.enabled, false);
      assert.strictEqual(desc.pipelineImplemented, false);
      assert.strictEqual((desc as any).accessKeyId, undefined);
      assert.strictEqual((desc as any).secretAccessKey, undefined);
    });

    it('rejects invalid enabled object-storage configurations (missing bucket/region/HTTPS/credentials)', () => {
      const issues = validateRecordingStorageSettings(
        buildBaseStorageConfig({
          NODE_ENV: 'production',
          RECORDING_STORAGE_ENABLED: true,
          RECORDING_STORAGE_PROVIDER: 'CLOUDFLARE_R2',
          RECORDING_STORAGE_BUCKET: 'INVALID_UPPERCASE_BUCKET',
          RECORDING_STORAGE_REGION: '',
          RECORDING_STORAGE_ENDPOINT: 'http://user:pass@r2.example.com',
          RECORDING_STORAGE_ACCESS_KEY_ID: 'REPLACE_WITH_KEY',
          RECORDING_STORAGE_SECRET_ACCESS_KEY: ''
        })
      );

      assert.ok(issues.length >= 5);
    });

    it('redacts S3/R2 SigV4 signed URL query parameters, headers, and DEK/storage keys from logs and errors', () => {
      const signedUrl =
        'https://bucket.r2.cloudflarestorage.com/tenants/t1/seg.mp4?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAEXAMPLE%2F20261203%2Fauto%2Fs3%2Faws4_request&X-Amz-Signature=deadbeef123456&X-Amz-Security-Token=stoken_xyz';

      const sanitizedStr = sanitizeLogString(
        `Upload PUT failed url=${signedUrl} Authorization: AWS4-HMAC-SHA256 Credential=AKIA/123, Signature=abc x-amz-server-side-encryption-customer-key: secretB64Key`
      );
      assert.ok(!sanitizedStr.includes('deadbeef123456'));
      assert.ok(!sanitizedStr.includes('stoken_xyz'));
      assert.ok(!sanitizedStr.includes('AKIAEXAMPLE'));
      assert.ok(!sanitizedStr.includes('secretB64Key'));

      const sanitizedMeta = sanitizeLogMetadata({
        userId: 'usr_safe_1',
        cameraId: 'cam_safe_1',
        presignedUrl: signedUrl,
        downloadUrl: signedUrl,
        accessKeyId: 'AKIAEXAMPLE',
        secretAccessKey: 'superSecretAccessKeyValue',
        dekEnvelopeCiphertext: 'ciphertext-secret-blob'
      });
      assert.strictEqual(sanitizedMeta.userId, 'usr_safe_1');
      assert.strictEqual(sanitizedMeta.cameraId, 'cam_safe_1');
      assert.strictEqual(sanitizedMeta.presignedUrl, '[REDACTED]');
      assert.strictEqual(sanitizedMeta.downloadUrl, '[REDACTED]');
      assert.strictEqual(sanitizedMeta.accessKeyId, '[REDACTED]');
      assert.strictEqual(sanitizedMeta.secretAccessKey, '[REDACTED]');
      assert.strictEqual(sanitizedMeta.dekEnvelopeCiphertext, '[REDACTED]');

      const errMsg = ErrorSanitizer.sanitizeMessage(`PUT ${signedUrl} timed out`);
      assert.ok(!errMsg.includes('deadbeef123456'));

      const workerErr = sanitizeWorkerErrorMessage(`Presign error URL=${signedUrl}`);
      assert.ok(!workerErr.includes('deadbeef123456'));
    });
  });

  describe('6. Regression Boundaries & Feature Non-Exposure', () => {
    it('exposes no recording upload, finalize, playback, or schedule endpoints in camera routes', () => {
      const routesText = fs.readFileSync(
        path.resolve(process.cwd(), 'src/routes/camera.ts'),
        'utf8'
      );
      assert.ok(!routesText.includes('/recordings/'));
      assert.ok(!routesText.includes('presign'));
    });
  });
});
