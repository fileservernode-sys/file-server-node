# ZDEXCLOUD — PHASE 24.2 ENGINEERING REPORT
## Recording Infrastructure, Schema & Quota Foundation

**Project:** ZdexCloud  
**Parent Phase:** Phase 24 — Camera Recording and Advanced Features  
**Batch:** 24.2 — Recording Infrastructure, Schema & Quota Foundation  
**Prerequisite:** Phase 24.1 Architecture Decision Record Accepted  
**Execution Mode:** Focused Backend/Database Foundation Implementation — Write-Only Testing  
**Test Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28`

> **Truthfulness & Scope Boundary:** Phase 24.2 establishes **only** the Backend database schema, Prisma migration artifact, disabled-by-default provider-neutral object-storage configuration, log/error secret redaction, recording entitlement & quota accounting foundations, and architectural clarifications for Phases 24.3–24.4. **No recording start/stop endpoints, uploads, playback, schedules, retention workers, Android spool writers, or billing plans are implemented or operational yet.**

---

## 1. Pre-Implementation Repository Audit

Inspecting the actual repository prior to modifying code revealed five concrete constraints and existing gaps that shaped Phase 24.2:

1. **Entitlement Enum vs. TypeScript Discrepancy:**  
   `EntitlementService` ([entitlement_service.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/src/services/billing/entitlement_service.ts)) already resolved `MAX_CAMERAS`, `CAMERA_STREAMING`, and `CAMERA_RECORDING` on Camera subscriptions, whereas [schema.prisma](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/prisma/schema.prisma) previously defined only `MAX_SERVERS` and `PRIORITY_RELAY` in `enum EntitlementCode`.
2. **32-Bit Integer Overflow Risk in `PlanEntitlement`:**  
   `PlanEntitlement.intValue` is MySQL signed `INT` (max `2,147,483,647` ≈ `2.14 GB`). Multi-gigabyte recording storage quotas (`CAMERA_RECORDING_STORAGE_BYTES`) would overflow 32-bit `INT` unless backed by an optional `BIGINT` column (`PlanEntitlement.bigIntValue BigInt?`) while converting safely into JS numbers up to `Number.MAX_SAFE_INTEGER` for API responses and `BigInt` for MySQL quota checks.
3. **Storage Seeding Test Constraint (`entitlement.test.ts`):**  
   [entitlement.test.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/tests/entitlement.test.ts) asserts `prisma.entitlementDefinition.count() === 2` immediately after `EntitlementService.seedInitialEntitlements()`. Therefore, Camera/Recording definitions were separated into `EntitlementService.seedCameraEntitlementDefinitions()`, keeping `seedInitialEntitlements()` and Storage plan catalogs untouched.
4. **MySQL Composite Unique Index Key-Length & Nullable Unique Semantics:**  
   MySQL InnoDB `utf8mb4` composite indexes cap at `3072 bytes`, and `UNIQUE(userId, cameraInstanceId)` allows duplicate `(userId, NULL)` rows because `NULL != NULL` in SQL. `RecordingStorageObject` sizes `bucketName` (`VarChar(128)`) + `objectKey` (`VarChar(320)`) safely under `3072` bytes, and `RecordingRetentionPolicy` introduces `policyScopeKey` (`"ACCOUNT_DEFAULT"` vs camera-scoped key) under `@@unique([userId, policyScopeKey])`.
5. **Signed URL Redaction Gap:**  
   [redaction_patterns.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/src/observability/redaction_patterns.ts) redacted `signature`/`token` query parameters generically, but lacked AWS S3/R2 SigV4 parameters (`X-Amz-Signature`, `X-Amz-Credential`, `X-Amz-Security-Token`, `X-Amz-SignedHeaders`, `AWSAccessKeyId`), `AWS4-HMAC-SHA256` headers, SSE-C customer key headers, and key names (`presignedUrl`, `downloadUrl`, `uploadUrl`, `playbackUrl`, `objectKey`, `dekEnvelopeCiphertext`, `accessKeyId`, `secretAccessKey`).

---

## 2. Files Created and Modified

### Created Artifacts (Implemented Source Code & SQL Foundation)
1. [20261203220000_add_camera_recording_schema_and_quota_foundation/migration.sql](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/prisma/migrations/20261203220000_add_camera_recording_schema_and_quota_foundation/migration.sql) — Additive non-destructive MySQL DDL migration (not applied to any database).
2. [recording_storage_config.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/src/config/recording_storage_config.ts) — Provider-neutral object-storage Zod schema fields, strict validation rules when enabled, and non-secret operational descriptor (`pipelineImplemented: false`).
3. [recording_quota_service.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/src/services/recording_quota_service.ts) — Transactional quota locking/accounting service (`reserveQuotaBytes`, `commitVerifiedSegmentBytes`, `releaseQuotaBytes`), Storage-isolated entitlement resolution (`resolveAuthoritativeQuotaContext`), and customer-safe DTO projectors (`projectRecordingSessionForCustomer`, `projectRecordingSegmentForCustomer`).
4. [camera_recording_foundation.test.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/tests/camera_recording_foundation.test.ts) — Write-only test suite covering schema, migration, entitlements, quota locking, concurrency, DTO security, storage config validation, and log redaction.
5. [PHASE_24_2_RECORDING_INFRASTRUCTURE_SCHEMA_AND_QUOTA_FOUNDATION_REPORT.md](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/docs/PHASE_24_2_RECORDING_INFRASTRUCTURE_SCHEMA_AND_QUOTA_FOUNDATION_REPORT.md) — This report.

### Modified Files (Implemented Source Code)
1. [schema.prisma](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/prisma/schema.prisma) — Extended enums (`EntitlementCode`, `EntitlementValueType`, `CameraAuditEventType`, `CameraUsageCategory`), added `PlanEntitlement.bigIntValue`, and added the 7 recording models + recording enums + reverse relations.
2. [env.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/src/config/env.ts) — Integrated `recordingStorageEnvFields` and `validateRecordingStorageSettings` into `envSchema` + `superRefine`.
3. [.env.example](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/.env.example) & [.env.render.example](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/.env.render.example) — Added disabled defaults (`RECORDING_STORAGE_ENABLED=false`, `RECORDING_STORAGE_PROVIDER=UNCONFIGURED`, empty credentials).
4. [entitlement_service.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/src/services/billing/entitlement_service.ts) — Added `recordingStorageBytes`, `recordingRetentionDays`, `maxRecordingCameras` (all defaulting fail-closed to `0`) and `seedCameraEntitlementDefinitions`.
5. [app-error.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/src/errors/app-error.ts) — Added `RecordingEntitlementError` (`403 RECORDING_NOT_ENTITLED`) and `RecordingQuotaExceededError` (`403 RECORDING_QUOTA_EXCEEDED`).
6. [redaction_patterns.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/src/observability/redaction_patterns.ts) & [camera_reconciliation_worker.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/src/services/camera_reconciliation_worker.ts) — Expanded secret & presigned URL redaction across logger, error sanitizer, and worker error scrubbing.
7. [multi_product_entitlement_engine.test.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/tests/multi_product_entitlement_engine.test.ts) — Added `bigIntValue: null` to the two literal `PlanEntitlement` mock fixtures to preserve structural Prisma type compatibility.

---

## 3. Prisma Model and Migration Summary

Migration `20261203220000_add_camera_recording_schema_and_quota_foundation` adds 7 normalized tables and non-destructively extends 4 existing enums (appending new values only at enum tails for MySQL safety):

| Model | Purpose | Key Counters & Lifecycle States |
|---|---|---|
| `CameraRecordingSession` | Independent recording session record (no link to `CameraStreamSession`) | `status` (`INITIALIZING`, `RECORDING`, `STOPPING`, `FINALIZING`, `COMPLETED`, `PARTIAL`, `FAILED`, `DELETING`, `DELETED`), `totalDurationMs BigInt`, `totalCommittedBytes BigInt`, `segmentCount`, `lastSequenceNumber`, `leaseExpiresAt`, `retentionExpiresAt`, `version` |
| `CameraRecordingSegment` | Fixed-window keyframe-aligned media chunk metadata | `sequenceNumber`, `status` (`RESERVED`, `UPLOADING`, `UPLOADED_UNVERIFIED`, `READY`, `FAILED`, `ORPHANED`, `DELETING`, `DELETED`), `startPtsUs BigInt?`, `endPtsUs BigInt?`, `expectedMaxBytes BigInt`, `verifiedBytes BigInt?`, `sha256Hex` |
| `RecordingStorageObject` | Private object-storage location & crypto metadata (stripped from customer DTOs) | `storageProvider`, `region`, `bucketName`, `objectKey`, `etag`, `verifiedChecksumSha256Base64`, `sizeBytes BigInt`, `encryptionMode`, `kmsKeyId`, `status` (`PENDING_PUT`, `STORED`, `DELETE_PENDING`, `DELETED`, `DELETE_FAILED`), `deleteRetryCount` |
| `RecordingUploadAttempt` | Audited retry & presigned upload attempt record | `attemptNumber`, `uploadProtocol` (`PRESIGNED_SINGLE_PUT`, `PRESIGNED_MULTIPART`), `presignedExpiresAt`, `status`, `reportedBytes BigInt?`, `failureCode` |
| `RecordingRetentionPolicy` | Plan-bounded retention & quota-full behavior settings | `policyScopeKey`, `entitledMaxRetentionDays`, `configuredRetentionDays`, `quotaFullBehavior` (`STOP_RECORDING`, `FIFO_OVERWRITE`), `legalHold` |
| `UserRecordingQuotaState` | Account-level MySQL `FOR UPDATE` row-lock target | `userId @unique`, `committedBytes BigInt`, `reservedBytes BigInt`, `lastReconciledAt`, `version` |
| `RecordingUsageLedger` | Immutable idempotent quota accounting ledger | `entryType` (`RESERVE`, `COMMIT_ADJUST`, `RESERVATION_RELEASE`, `USER_DELETE_RELEASE`, `RETENTION_PURGE_RELEASE`, `ORPHAN_RECLAIM`, `RECONCILIATION_ADJUST`), `deltaCommittedBytes`, `deltaReservedBytes`, `committedBalanceAfter`, `reservedBalanceAfter`, `verificationSource` |

**Non-playable safety (`projectRecordingSessionForCustomer` / `projectRecordingSegmentForCustomer`):** Incomplete (`INITIALIZING`, `RECORDING`, `STOPPING`, `FINALIZING`), failed/orphaned (`FAILED`, `ORPHANED`), unverified (`RESERVED`, `UPLOADING`, `UPLOADED_UNVERIFIED`), and deleting/deleted records strictly emit `isPlayable: false`.

---

## 4. Relation, Index, Uniqueness, and Deletion-Policy Decisions

- **Historical Tenant Ownership Across Unlinks (`onDelete: SetNull` + `Restrict`):**  
  `CameraRecordingSession` binds `userId` with `onDelete: Restrict` and links `cameraInstanceId` and `deviceId` as nullable foreign keys with `onDelete: SetNull` (plus non-secret `cameraNameSnapshot` / `installationIdSnapshot`). Unlinking a phone or removing a camera sets the link null without deleting recordings, cloud object references, or ledger history. `onDelete: Restrict` prevents SQL user cascades from stranding unbilled cloud objects before retention cleanup runs.
- **Elimination of Redundant Foreign Keys via Composite Keys:**  
  `CameraRecordingSegment` omits redundant `cameraInstanceId` and `deviceId` FKs altogether (derived exclusively from `CameraRecordingSession`). To enable fast tenant-scoped queries without permitting tenant drift, `CameraRecordingSession` declares `@@unique([id, userId])` and `CameraRecordingSegment` declares `@@unique([id, userId])`; child tables (`CameraRecordingSegment`, `RecordingStorageObject`, `RecordingUploadAttempt`) reference composite FKs `(recordingSessionId, userId)` / `(segmentId, userId)` with `onDelete: Restrict`, so MySQL itself rejects any cross-tenant child insertion.
- **Uniqueness Guarantees:**
  - `(recordingSessionId, sequenceNumber)` unique index prevents duplicate segment sequences.
  - `idempotencyKey` unique indexes on `CameraRecordingSession`, `CameraRecordingSegment`, and `RecordingUsageLedger` prevent duplicate retries.
  - `(segmentId, attemptNumber)` unique index tracks sequential upload attempts cleanly.
  - `(storageProvider, bucketName, objectKey)` unique index (`<= 1796 bytes`, well under MySQL `utf8mb4` `3072`-byte limit) guarantees one metadata owner per physical object.
  - `(userId, policyScopeKey)` unique index prevents duplicate `NULL`-camera default retention rows in MySQL.
- **Targeted Indexes:** Cover tenant timeline queries (`[userId, status, startedAt]`), camera history (`[cameraInstanceId, startedAt]`), lease/orphan sweeping (`[status, leaseExpiresAt]`, `[status, presignedExpiresAt]`), retention cleanup (`[retentionExpiresAt, status]`), and delete retries (`[status, deleteRetryCount]`).

---

## 5. Entitlement and Usage-Category Changes

- **Schema Alignments:** Resolved the prior mismatch by adding `MAX_CAMERAS`, `CAMERA_STREAMING`, `CAMERA_RECORDING`, `CAMERA_RECORDING_STORAGE_BYTES`, `CAMERA_RECORDING_RETENTION_DAYS`, and `CAMERA_MAX_RECORDING_CAMERAS` to `EntitlementCode`; adding `BIGINT` to `EntitlementValueType`; adding `PlanEntitlement.bigIntValue BigInt?`; extending `CameraUsageCategory` with `RECORDING_STORAGE_BYTES`, `RECORDING_UPLOAD_BYTES`, `RECORDING_PLAYBACK_BYTES`, and `RECORDING_MINUTES`; and extending `CameraAuditEventType` with 11 recording lifecycle/audit events.
- **Fail-Closed Resolution (`entitlement_service.ts`):**
  - `DEFAULT_FREE_CAMERA_ENTITLEMENTS` and `buildFreeMultiProductEntitlements` strictly set `recordingEnabled: false`, `recordingStorageBytes: 0`, `recordingRetentionDays: 0`, `maxRecordingCameras: 0`.
  - If `CAMERA_RECORDING` evaluates `false` on any candidate plan, resolved `recordingStorageBytes`, `recordingRetentionDays`, and `maxRecordingCameras` fail closed to `0`.
  - **No Unapproved Commercial Data Seeded:** Existing Storage plans (`FREE`, `PRO_MONTHLY`, `PRO_YEARLY`) and `EntitlementService.seedInitialEntitlements()` were left untouched. No invented paid Camera pricing, capacities, or retention durations were created. Storefront pricing catalogs remain disabled for Camera recording until commercial terms are approved.

---

## 6. Quota Accounting Implementation and Invariants

[recording_quota_service.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/src/services/recording_quota_service.ts) implements pure transactional accounting primitives (no HTTP endpoints exposed):

1. **Gap-Lock-Safe Row Locking:** Acquires a transactional lock on `UserRecordingQuotaState` via `INSERT IGNORE` initialization followed by `SELECT ... WHERE userId = ? FOR UPDATE`, serializing concurrent multi-camera updates per account without InnoDB gap-lock deadlocks.
2. **Reserve (`reserveQuotaBytes`):** Enforces `recordingEnabled === true` and `entitledQuotaBytes > 0n` (isolated from Storage `MAX_SERVERS`), verifies idempotency inside the lock, checks `committedBytes + reservedBytes + bytesToReserve <= entitledQuotaBytes`, rejects over-quota (`403 RECORDING_QUOTA_EXCEEDED`), increments `reservedBytes`, and appends an immutable `RESERVE` ledger record.
3. **Verify & Commit (`commitVerifiedSegmentBytes`):** Rejects any call whose `verificationSource !== 'OBJECT_STORE_HEAD'` (`UNVERIFIED_OBJECT_SIZE_REJECTED`), preventing client-reported byte counts from polluting quota totals. Atomically subtracts reservation, adds verified cloud object size, and prevents reserved underflow.
4. **Release (`releaseQuotaBytes`):** Rejects committed byte releases unless `storageDeleteConfirmed === true` (`STORAGE_DELETE_UNCONFIRMED`), prevents negative `committedBytes` / `reservedBytes` (`QUOTA_UNDERFLOW_PREVENTED`), and records `RESERVATION_RELEASE`, `USER_DELETE_RELEASE`, `RETENTION_PURGE_RELEASE`, or `ORPHAN_RECLAIM`.
5. **Cross-Tenant & Duplicate Protection:** Replaying an `idempotencyKey` returns `{ applied: false, idempotentReplay: true }` without changing balances; replaying another tenant's `idempotencyKey` or wrong `entryType` throws `ConflictError`.

---

## 7. Object-Storage Configuration Behavior and Disabled Defaults

Configured in [recording_storage_config.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/src/config/recording_storage_config.ts) and [env.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/src/config/env.ts):

- **Disabled Default:** `RECORDING_STORAGE_ENABLED=false` and `RECORDING_STORAGE_PROVIDER=UNCONFIGURED` in code, [.env.example](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/.env.example), and [.env.render.example](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/.env.render.example).
- **Vendor Neutrality & Open Choice:** Supports `AWS_S3`, `CLOUDFLARE_R2`, or `S3_COMPATIBLE` without selecting a vendor prematurely, installing an AWS/S3 SDK, creating cloud buckets, or inventing credentials.
- **Fail-Closed Enabled Validation:** When `RECORDING_STORAGE_ENABLED=true`, validates non-`UNCONFIGURED` provider, DNS-compliant bucket name, non-empty region, URL validity (HTTPS enforced in `production`/`staging`, embedded credentials rejected) for R2/custom endpoints, usable non-placeholder credentials, and bounded presign TTLs (`PUT` `60–900s` default `300s`, `GET` `30–600s` default `120s`).
- **Non-Secret Descriptor:** `getNonSecretRecordingStorageDescriptor` exposes operational flags only (`pipelineImplemented: false`, `credentialsConfigured: boolean`) and omits keys/secrets.

---

## 8. Explicit Resolution of the Encryption / Playback Contradiction (Phase 24.3/24.4 Constraint)

Phase 24.1 simultaneously proposed AES-GCM-encrypted local `.seg.enc` files, direct `.seg.enc` upload, provider-side SSE in cloud storage, and ordinary HTML5 `<video>` playback—which are incompatible if ciphertext is uploaded as `.seg.enc` without browser decryption.

**Approved V1 Resolution (Mandatory Constraint for Phases 24.3–24.5):**
1. **Local Spool at Rest:** Android keeps pending temporary spool segments encrypted at rest using per-account `AndroidKeyStore`-protected AES-256-GCM inside app-private `noBackupFilesDir`.
2. **Bounded Streaming Decryption During Upload:** During Phase 24.4 upload execution, Android streams encrypted spool chunks through an **in-memory bounded cipher pipe** (fixed buffer e.g. `64–256 KB`), verifying AEAD authentication tags while hashing plaintext MP4 bytes incrementally (`SHA-256`).
3. **Never Write Plaintext Media to Shared/Temp Storage:** Decrypted MP4 plaintext bytes **MUST NEVER** be written to `cacheDir`, shared external storage, `MediaStore`, or an unencrypted staging file on Android.
4. **TLS-Only Transit & Provider SSE Cloud At Rest:** Plaintext `video/mp4` segment bytes stream strictly inside the authenticated TLS 1.3 HTTPS `PUT` request to the private cloud object store, which encrypts objects at rest using **provider-side SSE-S3 / SSE-KMS**.
5. **Credential-Free Browser Playback:** Authorized browsers stream standard `video/mp4` ranges over TLS 1.3 via short-lived (`<= 120s`) presigned `GET` URLs without ever receiving DEKs or object-storage credentials. *(Zero-knowledge user-key E2EE remains deferred as `OPEN DECISION` `OD-5`.)*

---

## 9. Checksum and Object-Integrity Strategy (Phase 24.3/24.4 Constraint)

S3-compatible `ETag` values are **not** universal SHA-256 hashes (single-part non-KMS S3 uses MD5 ETags; KMS-encrypted single PUTs vary by provider; multipart ETags take `<md5>-<parts>` format).

**Approved Integrity Verification Strategy:**
1. **Primary Verification:** While streaming decrypted MP4 plaintext during upload, Android computes `sha256` (Base64 + hex) and sets `x-amz-checksum-sha256` on the signed `PUT` (which S3/R2 validates inline at ingest and rejects corrupted transit bytes). At `finalize`, Backend issues an independent **`HEAD Object`** check comparing `ChecksumSHA256` + `ContentLength` against DB expectations before invoking `RecordingQuotaService.commitVerifiedSegmentBytes({ verificationSource: 'OBJECT_STORE_HEAD', ... })`.
2. **Provider Fallback Strategy:** If an S3-compatible provider/mode omits `ChecksumSHA256` in `HEAD Object`, Backend MUST verify: (a) exact `HEAD ContentLength > 0` within segment bounds, (b) `ETag` normalized match against single-part MD5 (`Content-MD5` header enforced during presign where supported), and/or verified `x-amz-checksum-sha256` signed header agreement recorded at presign + multipart part checksums.
3. **Zero Client Trust:** Android JSON payload `byteSize` is never treated as authoritative; only verified `HEAD Object` length enters `committedBytes` and marks `RecordingStorageObject.status = STORED` and `CameraRecordingSegment.status = READY` idempotently.

---

## 10. Account Switching & Pending-Spool Key-Lifecycle Requirements (Phase 24.3/24.4 Constraint)

Destroying Android DEKs unconditionally on logout while simultaneously promising upload recovery of pending segments is mutually contradictory. Therefore Phases 24.3–24.4 must enforce **account-scoped key and spool isolation**:

1. **Per-User Scoped Spool Directory & Key Alias:** Every pending local segment lives under `noBackupFilesDir/camera_rec_spool/<userIdHash>/<cameraId>/` encrypted under a tenant-scoped key alias (`zdex_rec_spool_<userIdHash>`) derived/wrapped inside `AndroidKeyStore`.
2. **Process Restart / Phone Reboot (Same Account & Active Device Binding):** Neither the `noBackupFilesDir` spool nor the `AndroidKeyStore` key is deleted; upload workers resume pending uploads strictly for the matching bound `(userId, deviceId, cameraId)` tuple.
3. **Account Switch / Sign-Out Without Account Deletion:** Active capture stops immediately. `userA`'s pending spool key and encrypted directory remain locked behind `userA`'s `userIdHash` scope. While `userB` is signed in, **the upload coordinator MUST strictly forbid uploading or reading `userA`'s spool**. Unuploaded segments age out via bounded local TTL (`e.g., 24h`) or upload only if `userA` re-authenticates on the still-bound device before TTL expiry.
4. **Device Unlinking / Re-Enrollment to New Account / Explicit Camera Delete:** Immediately stops recording, unlinks all local `.part`/`.seg.enc` spool files belonging to the unlinked camera/previous account, and deletes/rotates the previous `AndroidKeyStore` spool key alias so pending unuploaded local media becomes cryptographically unrecoverable.

---

## 11. Security and Tenant-Isolation Review

- **Credential & Signed URL Log Redaction:** Verified in [redaction_patterns.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/src/observability/redaction_patterns.ts), [logger.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/src/observability/logger.ts), [error_sanitizer.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/src/utils/error_sanitizer.ts), and [camera_reconciliation_worker.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/src/services/camera_reconciliation_worker.ts): SigV4 query secrets (`X-Amz-Signature`, `X-Amz-Credential`, `X-Amz-Security-Token`, `X-Amz-SignedHeaders`, `AWSAccessKeyId`), `AWS4-HMAC-SHA256` auth headers, `x-amz-server-side-encryption-customer-key`, and object/credential metadata keys (`presignedUrl`, `downloadUrl`, `uploadUrl`, `playbackUrl`, `objectKey`, `dekEnvelopeCiphertext`, `accessKeyId`, `secretAccessKey`) scrub cleanly while preserving safe identifiers (`userId`, `cameraId`, `deviceId`).
- **DTO Secret Stripping:** Customer DTO helpers omit `bucketName`, `objectKey`, `storageProvider`, `region`, `etag`, `objectVersionId`, `kmsKeyId`, and `dekEnvelopeCiphertext`.
- **Composite FK Tenant Boundary:** MySQL foreign keys ensure child segments, storage objects, and upload attempts cannot reference a `userId` different from their parent `CameraRecordingSession`.

---

## 12. Storage and Camera Regression Protections

- **ZdexCloud Storage Untouched:** `LocalServerEngine`, `/tunnel`, [gateway_service.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/src/gateway/gateway_service.ts), `ServerInstance`, `StorageEntitlements` (`MAX_SERVERS`, `PRIORITY_RELAY`), and Storage billing plans (`FREE`, `PRO_MONTHLY`, `PRO_YEARLY`) were not modified and grant **0 recording bytes**.
- **Camera Live-View & Routes Untouched:** [camera.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/src/routes/camera.ts), [camera_signaling_service.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/src/services/camera_signaling_service.ts), WebRTC TURN credentials, and Camera2/MediaCodec Android code remain completely untouched. `CameraRecordingSession` has zero foreign keys into `CameraStreamSession`.

---

## 13. Tests Authored and Exact Test Execution Status

- **Authored Test File:** [camera_recording_foundation.test.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/tests/camera_recording_foundation.test.ts) (plus Prisma `PlanEntitlement` mock alignment in [multi_product_entitlement_engine.test.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/tests/multi_product_entitlement_engine.test.ts)).
- **Coverage Categories:** Schema & migration structure (`7` models, FKs, composite tenant keys, unique constraints, StreamSession isolation); recording entitlement defaults & Storage isolation; customer DTO projection & unplayable safety; transactional quota reserve / verified `OBJECT_STORE_HEAD` commit / cloud-first delete release / underflow prevention / idempotency & cross-user rejection; concurrent multi-camera quota lock serialization; object-storage disabled-by-default & invalid-enabled validation; SigV4 presigned URL & DEK log/error redaction; and non-exposure of recording routes.
- **Test Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28`

---

## 14. Remaining Open Decisions and Implementation Dependencies

- **Externally Provisioned Infrastructure (Not Yet Created):** Private Cloudflare R2 or AWS S3 bucket, IAM credentials, bucket CORS policy, and `AbortIncompleteMultipartUpload` lifecycle rule.
- **Open Product/Vendor Decisions Remaining from Phase 24.1:**
  1. Cloud object-storage vendor selection (`CLOUDFLARE_R2` vs `AWS_S3`, `OD-1`).
  2. Approved commercial Camera recording plan tiers, storage byte quotas, and retention days for `PlanService` / Razorpay integration (`OD-4` quota-full `STOP_RECORDING` vs opt-in FIFO overwrite, `OD-7` trash recovery window).
  3. Android segment duration (`6s` vs `10s`, `OD-3`), container muxer compatibility across target Android APIs (`OD-2`), cellular upload toggle default (`OD-6`), and optional post-V1 user-held E2EE (`OD-5`).
- **Deferred Package/Runtime Steps:** `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` installation (deferred to Phase 24.4 presign implementation) and `prisma generate` + migration deployment (deferred to Phase 24.4/28 verification).

---

## 15. Phase 24.3 Prerequisites

Before Phase 24.3 Android implementation begins:
1. Run `prisma generate` & apply migration `20261203220000_add_camera_recording_schema_and_quota_foundation` in staging/Phase 28 test harness when permitted by testing policy.
2. Confirm segment duration (`6s` vs `10s`, `OD-3`) and metered cellular default policy (`OD-6`).
3. Adhere strictly to §§ 8–10 above: app-private `noBackupFilesDir` AES-GCM spool (`zdex_rec_spool_<userIdHash>`), bounded in-memory streaming decrypt-to-TLS PUT pipe (never writing plaintext temp files), `x-amz-checksum-sha256` digest computation, and immediate zeroization upon camera unlink or cross-account re-enrollment.
