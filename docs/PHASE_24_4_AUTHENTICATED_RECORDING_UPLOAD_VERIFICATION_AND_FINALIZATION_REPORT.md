# ZDEXCLOUD — PHASE 24.4 ENGINEERING REPORT
## AUTHENTICATED RECORDING UPLOAD, OBJECT VERIFICATION & FINALIZATION

**Batch:** Phase 24.4 — Authenticated Presigned Upload, Finalization & Orphan Reconciliation  
**Execution Mode:** Focused Backend + Android Integration — Write-Only Testing  
**Test Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28`

---

## 1. Repository & Contract Audit Summary

Prior to modifying code, audited the Phase 24.1 ADR, Phase 24.2 Backend schema/quota/storage-config foundation, Phase 24.3 Android encrypted local spool, and existing Backend/Android security contracts:

- **Backend Dependencies & Transport (`main website/Backend/package.json`):** Verified zero `@aws-sdk/*` packages are installed and outbound HTTP relies on native Node 20 APIs + SSRF-safe socket pinning (`src/utils/ssrf_guard.ts`: `validateExternalUrl`, `createSsrfSafeLookup`, `safeExternalFetch`).
- **Prisma Recording Schema (`main website/Backend/prisma/schema.prisma`):** Verified composite tenant foreign keys (`@@unique([id, userId])`), enums (`RecordingSessionStatus`, `RecordingSegmentStatus`, `RecordingStorageProvider`, `RecordingEncryptionMode`, `RecordingStorageObjectStatus`, `RecordingUploadProtocol`, `RecordingUploadAttemptStatus`, `CameraAuditEventType`), and optimistic locking `version` field on `CameraRecordingSession`. Verified `CameraInstance` does not carry `deletedAt` and uses `UserStatus.ACTIVE` for active account eligibility.
- **Quota & Storage Configuration (`main website/Backend/src/services/recording_quota_service.ts`, `src/config/recording_storage_config.ts`):** Reused `RecordingQuotaService` row-locked operations (`resolveAuthoritativeQuotaContext`, `reserveQuotaBytes`, `commitVerifiedSegmentBytes`, `releaseQuotaBytes`) and `validateRecordingStorageSettings` / `isStrictRecordingStorageTlsEnv`. Preserved `pipelineImplemented: false` in `getNonSecretRecordingStorageDescriptor` so existing Phase 24.2 unit tests remain unaffected.
- **Device & Customer Authentication (`main website/Backend/src/services/camera_lifecycle_service.ts`, `src/middleware/csrf.ts`, `src/middleware/rate_limit_presets.ts`):** Reused `CameraLifecycleService.authenticateDeviceRequest()` for Bearer / `X-Device-Credential` verification (`DEVICE_CREDENTIAL` and `DEVICE_RUNTIME_SESSION`) alongside existing CSRF exemptions for non-cookie device callers and automatic blocking of browser-only cookie calls.
- **Android Spool & Supervisor (`Android app/.../EncryptedSpoolStore.kt`, `SpoolKeyManager.kt`, `PlatformSupervisorService.kt`):** Verified `build.gradle.kts` (`minSdk = maxOf(flutter.minSdkVersion, 21)`, `okhttp:4.12.0`, no `WorkManager`, no standalone `org.json` test dependency guarantee), `ZRX1` per-chunk AES-256-GCM framing, `RemoteNodeServerService.getPersistedTunnelConfig(context)` config keys, and existing supervisor lifecycle hooks.

---

## 2. End-to-End Upload State Machine

1. **Session Creation / Resumption (`POST /api/v1/cameras/:cameraId/recording-sessions`):**
   - Verifies `RECORDING_STORAGE_ENABLED=true`, device authentication (`authenticateDeviceRequest`), `User.status === ACTIVE`, `CameraInstance` ownership + `deviceId` binding, `CAMERA_RECORDING` entitlement (`recordingEnabled === true`), and `maxRecordingCameras` limit.
   - Idempotently creates or resumes `CameraRecordingSession` (`INITIALIZING -> RECORDING`) with renewed `leaseExpiresAt` and entitlement-derived `retentionExpiresAt`.
   - Enforces `audioIncluded === false`.

2. **Reservation & Presigned PUT (`POST /api/v1/cameras/:cameraId/recording-sessions/:sessionId/segments/presign`):**
   - Locks `UserRecordingQuotaState` inside a single DB transaction (`RecordingQuotaService.reserveQuotaBytes`) BEFORE inserting `CameraRecordingSegment` (`RESERVED -> UPLOADING`) and `RecordingStorageObject` (`PENDING_PUT`).
   - Derives a canonical, tenant-scoped opaque object key (`tenants/<sha256_16>/cameras/<cameraId>/sessions/<sessionId>/segments/seg_<seq6>_<rand16>.mp4`) strictly server-side.
   - Creates `RecordingUploadAttempt` (`ISSUED`, bounded expiry `60..900s`) and returns signed PUT grant (`uploadUrl`, `method: 'PUT'`, `requiredHeaders`, `expiresAt`).
   - Retries for the same unfinalized `(recordingSessionId, sequenceNumber)` with unchanged `sha256Hex` and `expectedBytes` cancel superseded attempts and issue a new attempt number without double-reserving quota.

3. **Two-Pass Direct TLS Upload (Android -> Private Object Storage):**
   - Android Pass 2 streams AEAD-authenticated plaintext chunks (`<= 256 KiB`) directly into `OkHttp` `RequestBody.writeTo(sink)` toward the presigned PUT URL (zero local plaintext temp files, zero full-segment heap allocation).

4. **Independent Server Verification & Finalize (`POST /api/v1/cameras/:cameraId/recording-sessions/:sessionId/segments/:sequenceNumber/finalize`):**
   - Strictly ignores any client size or ETag assertions (Zod `.strict()` rejects unknown fields).
   - Executes server-side SSRF-pinned `HEAD Object` against cloud storage.
   - On cryptographic & byte-size pass: transactionally runs `RecordingQuotaService.commitVerifiedSegmentBytes(..., verificationSource: 'OBJECT_STORE_HEAD')`, transitions `RecordingStorageObject -> STORED`, `CameraRecordingSegment -> READY`, `RecordingUploadAttempt -> SUCCEEDED`, increments session counters (`segmentCount`, `totalCommittedBytes`, `totalDurationMs`), and writes `RECORDING_SEGMENT_FINALIZED`.
   - On `200 FINALIZED` acknowledgment: Android removes the local `.seg.enc` file and manifest entry.

5. **Session Completion (`POST /api/v1/cameras/:cameraId/recording-sessions/:sessionId/complete`):**
   - Transitions active sessions to `COMPLETED` only if zero non-`READY` segments remain, or `PARTIAL`/`FAILED` otherwise.

---

## 3. Provider Adapter and SDK Design

**File:** [recording_object_storage_adapter.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/src/services/recording_object_storage_adapter.ts)

- **SDK Selection:** Inspected `package.json` and dependency conventions; selected a zero-dependency Node 20 `node:crypto` + `safeExternalFetch` S3 Signature Version 4 (`AWS4-HMAC-SHA256`) adapter (`S3CompatibleObjectStorageAdapter`) implementing `RecordingObjectStorageAdapter` (`generatePresignedPut`, `headObject`, `deleteObject`, `listObjectsByPrefix`) rather than pulling unverified third-party AWS SDK trees during write-only implementation.
- **Provider Neutrality (`AWS_S3`, `CLOUDFLARE_R2`, `S3_COMPATIBLE`):**
  - `AWS_S3`: defaults to virtual-hosted-style unless `RECORDING_STORAGE_FORCE_PATH_STYLE=true`, sets `x-amz-server-side-encryption: AES256`, and sends `x-amz-checksum-mode: ENABLED` on `HEAD Object`.
  - `CLOUDFLARE_R2`: automatically enforces path-style addressing for `*.r2.cloudflarestorage.com` hosts so two-level `<bucket>.<account>.r2.cloudflarestorage.com` does not mismatch Cloudflare's single-label wildcard TLS SAN.
  - `S3_COMPATIBLE`: uses path-style addressing with full SSRF validation.
- **SSRF & Secret Protection:** Validates endpoints via `validateExternalUrl` (`ssrf_guard.ts`), enforcing HTTPS port `443` and blocking RFC1918, loopback, CGNAT, link-local, metadata (`169.254.169.254`, `metadata.google.internal`), and embedded credentials in production/staging, plus `maxRedirects: 0` on all server-side storage HTTP requests.

---

## 4. Two-Pass Streaming Decryption & Upload Flow (Android)

**Files:**
- [EncryptedSpoolStore.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/EncryptedSpoolStore.kt)
- [RecordingUploadCoordinator.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/RecordingUploadCoordinator.kt)
- [PlatformSupervisorService.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/PlatformSupervisorService.kt)

- **Shared Chunk Verifier (`streamVerifiedPlaintextChunks`):** Extracts unified `ZRX1` streaming chunk authentication requiring magic header check, DEK unwrap bound to `(userIdHash, cameraId, recordingSessionId, segmentSequence)`, deterministic `fileSalt + chunkSeq` nonce matching, per-chunk `Cipher.doFinal()` AES-GCM tag verification before emitting plaintext, `FINAL_EOS` presence, and zero trailing unauthenticated bytes after `FINAL_EOS`. DEKs and chunk buffers are zeroized in `finally` blocks.
- **Pass 1 (`computeAuthenticatedPass1Digest`):** Feeds verified `<= 256 KiB` chunks incrementally into `SHA-256` and `MD5` digests and byte counter without holding the full segment in RAM or touching disk, using pure-Kotlin RFC 4648 Base64 encoding (`encodeRfc4648Base64`) compatible down to API 21 and plain JVM tests.
- **Pass 2 (`streamAuthenticatedPass2Plaintext` + `OkHttpRecordingUploadTransport`):** Uses a one-shot OkHttp `RequestBody` (`isOneShot() == true`, `contentLength == plaintextBytes`) writing verified chunks directly over TLS (redirects disabled). Computes Pass-2 SHA-256 & byte length inline; any mismatch or AEAD tamper between Pass 1 and Pass 2 throws `SpoolTamperOrCorruptionException`, aborting the HTTP PUT stream before completion.
- **Single-Worker Lifecycle Ownership:** Coordinator runs under `PlatformSupervisorService` (reusing the existing ForegroundService, zero second service), serializes work via a single background executor + `trackedKeys` deduplication, enforces HTTPS, and cancels immediately on sign-out, account change, camera unlink, or device unlink.

---

## 5. Server-Side Object Verification (`HEAD Object`) & Checksum Semantics

**Function:** `verifyHeadObjectIntegrity` in [recording_object_storage_adapter.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/src/services/recording_object_storage_adapter.ts)

1. Rejects non-200 / missing objects (`OBJECT_NOT_FOUND`), public ACL response headers (`OBJECT_ACL_VIOLATION`), empty or mismatched `Content-Length` (`OBJECT_SIZE_MISMATCH`), mismatched `Content-Type`, and mismatched SSE headers (`OBJECT_ENCRYPTION_MISMATCH`).
2. **Checksum Policy (No Blind ETag Trust):**
   - Verifies exact equality when `x-amz-checksum-sha256` is returned (`SHA256_HEADER`), which covers AWS S3, Cloudflare R2, and SHA-256-enabled S3 endpoints.
   - Fails closed (`OBJECT_INTEGRITY_UNVERIFIABLE`) on `AWS_S3`, any `aws:kms` SSE header, or multipart ETags (`...-N`) whenever `x-amz-checksum-sha256` is absent.
   - For non-KMS single-part R2/`S3_COMPATIBLE` responses lacking `x-amz-checksum-sha256`, only accepts a 32-hex ETag when verified against a server-known `expectedMd5Hex`; finalize routes do not accept client MD5 overrides, meaning `finalize` fails closed unless `x-amz-checksum-sha256` is verified.
3. On verification failure for a present object in storage, Backend issues best-effort `deleteObject`, keeps quarantine `DELETE_PENDING` if cloud deletion fails, and releases `reservedBytes` only once deletion is confirmed.

---

## 6. Transactional Quota Reservation & Commitment Proof

**Integration:** [recording_upload_service.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/src/services/recording_upload_service.ts), [recording_quota_service.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/src/services/recording_quota_service.ts)

- Exported `createPrismaQuotaTxAdapter` so segment reservation, finalize commit, and orphan release execute inside the SAME database transaction and MySQL `FOR UPDATE` quota row lock as segment/object state updates.
- Presign reserves `expectedBytes` via `RecordingQuotaService.reserveQuotaBytes` using ledger idempotency key `res_<segmentIdempotencyKey>`. When `RecordingQuotaExceededError` aborts the transaction, `RECORDING_QUOTA_EXCEEDED` is audited outside the rolled-back transaction.
- Finalize converts reserved bytes to committed bytes ONLY via `RecordingQuotaService.commitVerifiedSegmentBytes` with `verificationSource: 'OBJECT_STORE_HEAD'` and ledger key `commit_<segmentIdempotencyKey>`.
- Concurrent presign retries reuse the existing reservation without double-reserving; duplicate finalizes short-circuit before hitting S3 or mutating quota.

---

## 7. Presigned URL & Storage Secret Protection

- Credentials (`RECORDING_STORAGE_ACCESS_KEY_ID`, `RECORDING_STORAGE_SECRET_ACCESS_KEY`) remain strictly server-side in `config` and `S3CompatibleObjectStorageAdapter`.
- `RecordingUploadService` audit metadata records `segmentId`, `sequenceNumber`, `attemptNumber`, `expectedBytes`/`verifiedBytes`, and `expiresAt`, NEVER `uploadUrl`, `X-Amz-Signature`, `bucketName`, or internal `objectKey`.
- Verified Phase 24.2 `sanitizeLogString`, `sanitizeLogMetadata`, and `ErrorSanitizer` continue scrubbing `X-Amz-*` query signatures, `uploadUrl`, `presignedUrl`, `objectKey`, `accessKeyId`, and `secretAccessKey`.
- Upload routes set `Cache-Control: no-store` on all responses containing upload authorizations or session states.

---

## 8. Cross-Tenant, Device-Binding & Route Authorization Matrix

| Operation | Auth Requirement | Ownership & State Checks | Explicitly Blocked Inputs |
|---|---|---|---|
| `POST /api/v1/cameras/:cameraId/recording-sessions` | `authenticateDeviceRequest` (Device Bearer / Runtime Token) | Active user (`ACTIVE`), camera owns user & bound `deviceId`, `recordingEnabled`, `< maxRecordingCameras` | Cookie browser sessions, `audioIncluded: true`, unknown Zod `.strict()` fields |
| `POST .../segments/presign` | `authenticateDeviceRequest` | Bound camera & device + matching `session` ownership + open session status + quota available | Client `objectKey`, `bucketName`, `storageProvider`, `uploadUrl`, `verifiedBytes` |
| `POST .../segments/:sequenceNumber/finalize` | `authenticateDeviceRequest` | Bound camera, device, session, segment, storageObject + `HEAD Object` match | Client `sizeBytes`, `etag`, `sha256Hex`, `verified` |
| `POST .../complete` | `authenticateDeviceRequest` | Bound camera, device, session ownership + non-READY segment check before `COMPLETED` | Cross-account or mismatching device requests |

---

## 9. Failure, Crash, Disconnect & Duplicate Retry Recovery

- **Pre-PUT Presign / Network Failure:** Quota reservation exists cleanly in `RESERVED`/`UPLOADING`; Android retains `.seg.enc` and retries presign (`attemptNumber` increments without double-reserving quota).
- **Cloud PUT `403` Presign Expiry:** Android re-requests presign once (`attemptNumber` increments) using valid existing quota reservation and streams Pass 2 again.
- **Crash After Valid Cloud PUT, Before `/finalize` ACK:**
  - If Android restarts within session lease and calls `presign` / `finalize`, Backend returns `alreadyFinalized: true` (or orphan worker already committed `READY`), allowing Android to safely clean up local `.seg.enc` without re-uploading.
- **Finalize / Network Failure After Cloud PUT:** Local `.seg.enc` is **NOT deleted** on Android until Backend explicitly returns `200 FINALIZED`.
- **Pass-2 Spool Tamper / Key Revocation:** Android detects AEAD/digest divergence during Pass 2, aborts PUT stream immediately before completion, marks local segment `FAILED` or `KEY_UNAVAILABLE`, and never invokes finalize.

---

## 10. Orphan Upload Recovery & Reconciliation Behavior

**File:** [recording_orphan_recovery_service.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/src/services/recording_orphan_recovery_service.ts)

- **Scope Boundary:** Reconciles **only** incomplete upload attempts, crashed open leases, `DELETE_PENDING` corrupt upload artifacts, and optional unreferenced aged `tenants/` bucket orphans (`>= 1h` old). Phase 24.6 retention purging of `READY` recordings is **not** implemented here.
- **Reconciliation Outcomes:**
  1. Expired attempt where `HEAD Object` returns `404`: marks attempt `EXPIRED`, `RecordingStorageObject -> DELETED`, `CameraRecordingSegment -> ORPHANED`, and releases `reservedBytes` (`RESERVATION_RELEASE`).
  2. Expired attempt where `HEAD Object` passes full `verifyHeadObjectIntegrity`: atomically recovers & commits `READY` + `STORED` + `commitVerifiedSegmentBytes` so valid uploaded footage is preserved and accounted for cleanly.
  3. Expired attempt with corrupt cloud object OR `DELETE_PENDING` object: deletes cloud object (`storageDeleteConfirmed: true`) before calling `RecordingQuotaService.releaseQuotaBytes(..., entryType: 'ORPHAN_RECLAIM')`.
  4. Expired lease active sessions: transitions to `PARTIAL` (`segmentCount > 0`) or `FAILED` (`0` segments) so `maxRecordingCameras` cannot remain leaked.
- **Lifecycle Wiring:** `defaultRecordingUploadReconciliationWorker` is started in `server.ts` only when `RECORDING_STORAGE_ENABLED=true` and awaited cleanly during graceful shutdown.

---

## 11. Camera Live-View, Multi-Camera, Storage & Billing Isolation Verification

- **Live-View WebRTC Isolation:** Zero modifications to WebRTC SDP/ICE/TURN signaling paths, `CameraMediaSessionCoordinator`, or `CameraStreamSession` DB tables.
- **Storage & Billing Isolation:** Zero changes to ZdexCloud Storage (`ServerInstance`, `FileManager`, `DeviceConnection`, `MAX_SERVERS`, or tunnel routing), Stripe/Razorpay checkout, or plan catalog quota calculations. Android `onAccountSessionCleared` / `onCameraUnlinkedOrDeleted` stops/purges only Camera recording spool under `noBackupFilesDir`, leaving ZdexCloud Storage untouched.

---

## 12. Complete Inventory of Files Created & Modified

### Created
1. `main website/Backend/src/services/recording_object_storage_adapter.ts`
2. `main website/Backend/src/services/recording_upload_service.ts`
3. `main website/Backend/src/services/recording_orphan_recovery_service.ts`
4. `main website/Backend/src/routes/recording_uploads.ts`
5. `main website/Backend/tests/camera_recording_upload_and_verification.test.ts`
6. `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/RecordingUploadCoordinator.kt`
7. `Android app/Android app code/android/app/src/test/kotlin/net/remotenode/fileserver/camera/RecordingUploadCoordinatorTest.kt`
8. `docs/PHASE_24_4_AUTHENTICATED_RECORDING_UPLOAD_VERIFICATION_AND_FINALIZATION_REPORT.md`

### Modified
1. `main website/Backend/src/services/recording_quota_service.ts` (exported `createPrismaQuotaTxAdapter`)
2. `main website/Backend/src/middleware/rate_limit_presets.ts` (added `cameraRecordingUploadRateLimitConfig`)
3. `main website/Backend/src/routes/index.ts` (registered `recordingUploadRoutes` under `/api/v1`)
4. `main website/Backend/src/server.ts` (started and gracefully stopped `defaultRecordingUploadReconciliationWorker`)
5. `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/EncryptedSpoolStore.kt` (added `VerifiedSegmentPass1Digest`, refactored `streamVerifiedPlaintextChunks`, added `resolveSegmentFile`, `computeAuthenticatedPass1Digest`, `streamAuthenticatedPass2Plaintext`, `markSegmentUploadedAndDeleteLocal`, `markSegmentTerminalStatus`, `encodeRfc4648Base64`)
6. `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/PlatformSupervisorService.kt` (lifecycle ownership & cancellation wiring for `activeRecordingUploadCoordinator`)

---

## 13. Complete Test Suites Created (Write-Only)

- **Backend Suite (`main website/Backend/tests/camera_recording_upload_and_verification.test.ts`):**
  10 comprehensive test groups covering fail-closed disabled storage, SSRF endpoint blocking, entitlement/suspension/cross-account/device-mismatch enforcement, Fastify `.strict()` schema rejection of client `objectKey`/`bucketName`/`sizeBytes`/`etag` and cookie-only callers, full SigV4 presign + quota reservation + retry without double-reservation + `HEAD Object` verification + quota commit + idempotent finalize + session completion, quota exhaustion rollback & audit, missing/corrupt/opaque-ETag/public-ACL fail-closed behavior with quarantine deletion, Cloudflare R2 path-style signing, SigV4 log/error secret redaction, and orphan upload reconciliation (absent, valid crash recovery, aged unreferenced sweep, and expired leases).
- **Android Suite (`Android app/.../RecordingUploadCoordinatorTest.kt`):**
  9 comprehensive JUnit tests covering bounded-memory chunked Two-Pass AEAD verification without plaintext temp files, happy-path post-`200 FINALIZED` local spool deletion, Pass-2 tamper detection between presign and upload aborting prior to finalize, preservation of local encrypted spool across PUT IO errors and finalize 5xx failures, `403` expired-presign retry + `alreadyFinalized` crash recovery, deduplicated queue + mid-stream sign-out cancellation, cleartext/userinfo URL rejection, real loopback `ServerSocket` + `OkHttpRecordingUploadTransport` streaming verification, and policy pause upon quota exhaustion without deleting local encrypted footage.

---

## 14. Explicit Deferred Verification Statement

Per Phase 24.4 Write-Only execution policy, zero tests, builds, Prisma client generations, migrations, Gradle tasks, Flutter builds, linters, compilers, or static analyzers were executed:

- **Test Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28`

---

## 15. Phase 24.5 Handoff Readiness Notes

- Uploaded segments enter terminal `READY` state alongside verified `RecordingStorageObject` (`STORED`, `sizeBytes`, `verifiedChecksumSha256Base64`, `contentType: 'video/mp4'`, `encryptionMode`, private `objectKey`) and session aggregates (`totalDurationMs`, `totalCommittedBytes`, `segmentCount`, `retentionExpiresAt`).
- Phase 24.5 (Customer Recording Library & Authenticated Playback GET Presigning) can immediately query `READY` segments filtered by `userId` and issue short-lived `RECORDING_PRESIGN_GET_TTL_SEC` signed GET authorizations via `RecordingObjectStorageAdapter` while continuing to withhold raw `objectKey`, `bucketName`, and storage credentials from customer DTOs.
