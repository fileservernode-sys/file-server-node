# ZDEXCLOUD — PHASE 24.3 ENGINEERING REPORT
## Android Media Fan-Out, Segment Muxing & Encrypted Local Spool

**Project:** ZdexCloud  
**Parent Phase:** Phase 24 — Camera Recording and Advanced Features  
**Batch:** 24.3 — Android Multi-Sink Media Fan-Out and Local Encrypted Spool  
**Prerequisites:** Phase 24.1 ADR & Phase 24.2 Recording Infrastructure, Schema & Quota Foundation  
**Execution Mode:** Focused Android Implementation — Write-Only Testing  
**Test Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28`

> **Scope & Truthfulness Declaration:** Phase 24.3 implements **strictly** the Android-side multi-consumer media fan-out (`CompositeEncodedVideoSink`), API 21+ video-only fragmented MP4 streaming muxer (`FragmentedMp4Muxer`), bounded `LocalRecordingPipeline`, chunked AES-256-GCM encrypted local spool (`EncryptedSpoolStore`), account-scoped `AndroidKeyStore` key management (`SpoolKeyManager`), and `PlatformSupervisorService` lifecycle integration. **No cloud uploads, presigned URLs, backend recording endpoints, playback UI, schedules, notifications, or billing activations were added or modified.**

---

## 1. Repository Audit & Existing Ownership Boundaries

Inspecting the Android codebase prior to implementation confirmed the following authoritative constraints:

1. **Camera2 & MediaCodec Ownership:**
   - [CameraCaptureEngine.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraCaptureEngine.kt) drives Camera2 on `ZdexCameraBackground` using [CaptureGenerationCoordinator.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CaptureGenerationCoordinator.kt).
   - [MediaCodecEncoder.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/MediaCodecEncoder.kt) encodes surface input once (`video/avc`, `DEFAULT_I_FRAME_INTERVAL_SEC = 2`, bitrates `500 kbps`–`4.0 Mbps`) and allocates fresh `ByteArray` slices per output frame (`L322`). However, `onOutputFormatChanged` (`L365–378`) invokes `onCodecConfig` separately for `csd-0` (SPS) and `csd-1` (PPS), and previously `CameraCaptureEngine` held only one `@Volatile encodedVideoSink: EncodedVideoSink?` reference bound to WebRTC.
2. **Gradle SDK Target & Native Muxer Limitation:**
   - [build.gradle.kts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/build.gradle.kts) declares `minSdk = maxOf(flutter.minSdkVersion, 21)`.
   - Platform `android.media.MediaMuxer(String, int)` writes directly to unencrypted filesystem paths; `MediaMuxer(FileDescriptor, int)` requires API 26+ and seekable storage, preventing direct streaming into an encrypted AES-GCM chunked sink without temporary plaintext disk files.
3. **Foreground Supervisor & Security Context:**
   - [PlatformSupervisorService.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/PlatformSupervisorService.kt) owns active Camera lifecycle, `CameraMediaSessionCoordinator`, [ResourceProtectionMonitor.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/ResourceProtectionMonitor.kt), and Storage (`LocalServerEngine` / `RemoteNodeTunnelManager`).
   - [BootReceiver.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/BootReceiver.kt) strictly prohibits auto-starting Camera on boot.
   - [AndroidSecureStorage.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/security/AndroidSecureStorage.kt) uses `AndroidKeyStore` (`KeyGenParameterSpec`) AES-256-GCM.

---

## 2. Files Created and Modified

### Created Android Source & Test Files
1. [CompositeEncodedVideoSink.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CompositeEncodedVideoSink.kt) — Thread-safe multi-consumer `EncodedVideoSink` dispatcher with defensive byte-array cloning and per-sink fault isolation.
2. [FragmentedMp4Muxer.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/FragmentedMp4Muxer.kt) — Pure-Kotlin API 21+ video-only ISO BMFF fragmented MP4 (`ftyp` + `moov` + `moof` + `mdat`) streaming muxer targeting an abstract chunked sink.
3. [SpoolKeyManager.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/SpoolKeyManager.kt) — `AndroidKeyStore` (`zdex_rec_spool_<userIdHash>`) envelope key wrapper/unwrapper generating fresh per-segment 256-bit DEKs without recreating deleted/invalidated aliases.
4. [EncryptedSpoolStore.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/EncryptedSpoolStore.kt) — `ZRX1` chunked AES-256-GCM spool engine under `noBackupFilesDir/camera_rec_spool/<userIdHash>/<cameraId>/`, atomic encrypted manifests, `StatFs` capacity monitoring, and crash/account recovery.
5. [LocalRecordingPipeline.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/LocalRecordingPipeline.kt) — Bounded asynchronous recording queue & worker thread enforcing IDR boundary alignment, SPS/PPS merging, timestamp/keyframe checks, discontinuity statusing, and resource teardown.
6. [CameraRecordingSpoolAndFanOutTest.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/test/kotlin/net/remotenode/fileserver/camera/CameraRecordingSpoolAndFanOutTest.kt) — Write-only unit test suite covering all fan-out, muxer, AEAD crypto, isolation, and failure requirements.
7. [PHASE_24_3_ANDROID_MEDIA_FANOUT_SEGMENT_MUXING_AND_ENCRYPTED_LOCAL_SPOOL_REPORT.md](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/docs/PHASE_24_3_ANDROID_MEDIA_FANOUT_SEGMENT_MUXING_AND_ENCRYPTED_LOCAL_SPOOL_REPORT.md) — This report.

### Modified Android Files
1. [CameraCaptureEngine.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraCaptureEngine.kt) — Replaced single `@Volatile encodedVideoSink` with `CompositeEncodedVideoSink` while keeping `attachEncodedVideoSink` / `detachEncodedVideoSink` backward-compatible for `CameraMediaSessionCoordinator`.
2. [PlatformSupervisorService.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/PlatformSupervisorService.kt) — Wired service-owned recording teardown and isolation hooks (`MEMORY_PRESSURE`, `THERMAL_CRITICAL`, `CAMERA_STOPPED`, `DATA_SYNC_TIMEOUT`, `SUPERVISOR_DESTROYED`, `onAuthenticatedAccountChanged`, `onAccountSessionCleared`, `onCameraUnlinkedOrDeleted`, `onDeviceUnlinkedOrReEnrolled`).
3. [MainActivity.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/MainActivity.kt) — Triggered `PlatformSupervisorService.onAccountSessionCleared` on `"clearSession"`.

---

## 3. Fan-Out Architecture & Queue/Backpressure Behavior

- **Single Camera2 + MediaCodec Instance Preserved:** [CameraCaptureEngine.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraCaptureEngine.kt) routes all encoded `H.264` frames through [CompositeEncodedVideoSink.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CompositeEncodedVideoSink.kt).
- **Consumer Isolation:** Each attached `EncodedVideoSink` (`CameraMediaSessionCoordinator` for live WebRTC and `LocalRecordingPipeline` for recording) receives freshly copied byte arrays (`spsPpsConfig?.copyOf()`, `payload.copyOf()`) wrapped in isolated `try/catch` blocks. Slow disk encryption or recording failure cannot block `MediaCodecEncoder` buffer release or live WebRTC delivery.
- **Bounded Queue & Explicit Discontinuity Reporting:** [LocalRecordingPipeline.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/LocalRecordingPipeline.kt) enforces `maxQueueFrames = 60` and `maxQueueBytes = 4 MiB`. Overflow packets are dropped rather than blocking callers, incrementing `droppedFrameCount`, skipping trailing delta frames until the next IDR resync (`awaitingKeyframeResync`), emitting `onSegmentDiscontinuity`, and locking the affected segment's terminal status to `PARTIAL_DISCONTINUITY` (never `COMPLETE_ENCRYPTED`).

---

## 4. Muxer Choice, Supported API Range & Segment Format

- **Muxer Selected (`FragmentedMp4Muxer`):** Pure-Kotlin ISO BMFF fragmented MP4 (`ftyp` `iso5` + `moov` `mvhd`/`trak`/`mdia`/`avcC`/`mvex` + sequential `moof`/`mdat` GOP fragments).
- **Why Not Android `MediaMuxer`:** `MediaMuxer` either writes plaintext files directly (`API 21+`) or requires a seekable `FileDescriptor` (`API 26+`), which cannot stream directly through chunk-level authenticated AES-256-GCM encryption on this project's `minSdk = 21` target without plaintext disk staging.
- **API Range & Hardware/Codec Caveats:** Pure-Kotlin ISO BMFF serialization has zero API-level barriers (`API 21+` & JVM testable). *Note on KeyStore:* [SpoolKeyManager.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/SpoolKeyManager.kt) uses `KeyGenParameterSpec` (Android `API 23+`, identical to existing [AndroidSecureStorage.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/security/AndroidSecureStorage.kt)), which requires API 23+ devices in runtime deployment.
- **Keyframe, SPS/PPS & Audio Guarantees:** Every segment embeds self-contained `ftyp + moov/avcC`, waits for an IDR keyframe before opening a segment, cuts strictly before the next IDR once `targetSegmentDurationMs` (`10_000 ms` provisional configurable default) is reached or `SPS/PPS` changes (`mergeSpsPpsAnnexB` merges split `csd-0`/`csd-1`), guards timestamps (`<= lastMuxedPtsUs` or `> 10s` jump), fails closed on `maxMissingKeyframeToleranceMs` (`12_000 ms`), and omits audio tracks entirely (`audioEnabled = true` throws `UnsupportedOperationException`).

---

## 5. Encrypted Spool Format, Nonce Strategy & Authentication Boundaries

### Binary Format (`ZRX1`)
Files reside strictly under `noBackupFilesDir/camera_rec_spool/<userIdHash>/<cameraId>/`:
- `.part.enc`: Open segment file under active write.
- `.seg.enc`: Atomic `fd.sync()`-flushed & renamed completed segment (`COMPLETE_ENCRYPTED` or `PARTIAL_DISCONTINUITY`).
- `spool_manifest.enc`: Encrypted, AAD-bound atomic JSON manifest (`MANIFEST_FILE_NAME.tmp` -> `fd.sync()` -> `renameTo`).

Each `.part.enc`/`.seg.enc` file contains:
1. Header: `magic = "ZRX1"` (4B) | `version = 1` (2B) | `flags` (2B) | `fileSalt` (4B random) | `wrappedDekLen` (4B) | `wrappedDekBlob` (`WrappedKeyEnvelope`: `alias` + 12B Keystore IV + Keystore AES-GCM ciphertext+tag with AAD `ZRX1_DEK|<userIdHash>|<cameraId>|<sessionId>|<segmentSeq>`).
2. `0..N` Independently Authenticated Chunks (`<= 256 KiB` plaintext each):  
   `chunkSeq` (8B monotonic) | `chunkFlags` (1B: `0x00 DATA`, `0x01 FINAL_END_OF_SEGMENT`) | `nonce` (`fileSalt[4B] || bigEndian64(chunkSeq)`) | `plaintextLen` (4B) | `cipherLen` (4B) | `cipher.doFinal(...)` ciphertext+128-bit GCM tag.  
   **Per-Chunk AAD:** `"ZRX1|<userIdHash>|<cameraId>|<recordingSessionId>|<segmentSeq>|<chunkSeq>|<flags>"`.

### Nonce Uniqueness & Authentication Corrections
- **Zero Nonce Reuse Across Restarts/Crashes:** Every segment generates a brand-new 256-bit ephemeral `SecureRandom` DEK and 32-bit random `fileSalt`. Crashed `.part.enc` files are **never reopened for append**; recovery marks them `INTERRUPTED`, and subsequent segments generate fresh random 256-bit DEKs, mathematically preventing `(key, nonce)` reuse.
- **No Unauthenticated Plaintext Streaming:** [EncryptedSpoolStore.verifyAndDecryptSegment](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/EncryptedSpoolStore.kt) verifies `chunkSeq`, `nonce`, full 128-bit GCM authentication tags via `Cipher.doFinal()` per chunk, and `CHUNK_FLAG_FINAL_EOS` (with zero trailing bytes) before releasing plaintext bytes.
- **Strict Non-Recreation on Missing Keys:** `SpoolMasterKeyProvider.unwrapWithExistingAlias` strictly checks key presence and throws `UnrecoverableSpoolKeyException` when absent or invalidated; missing keys are never silently recreated.

---

## 6. Account, Device & Camera Isolation and Key Lifecycle

- **Process Restart / Reboot (Same Bound Account):** `BootReceiver` never restarts Camera or recording automatically. Upon explicit user reopen, `EncryptedSpoolStore.recoverOnStartup(activeUserId, boundCameraIds)` recovers only `activeUserId`'s bound camera directories and transitions dangling `.part.enc` entries to `INTERRUPTED` (never `COMPLETE_ENCRYPTED`).
- **Account Switch / Sign-Out:** `MainActivity` `"clearSession"` calls `PlatformSupervisorService.onAccountSessionCleared`, and `onAuthenticatedAccountChanged` stops active recording immediately (`ACCOUNT_CHANGED` / `ACCOUNT_SESSION_CLEARED`), detaches the sink, preserves the prior account's encrypted spool only within its `<previousUserHash>` directory, and rejects cross-account decryption via hash path + AAD + alias checks.
- **Camera Delete / Unlink vs. Device Re-Enrollment:**  
  - `PlatformSupervisorService.onCameraUnlinkedOrDeleted` stops ONLY matching `(userId, cameraId)` recording, purges `<userIdHash>/<cameraId>/`, leaves sibling cameras' spools intact, and deletes `zdex_rec_spool_<userIdHash>` **only when zero camera directories remain**.
  - `PlatformSupervisorService.onDeviceUnlinkedOrReEnrolled` stops active recording, deletes all spool directories for `previousUserId`, and deletes `zdex_rec_spool_<previousUserHash>`. ZdexCloud Storage folders, `LocalServerEngine`, and credentials remain completely untouched.

---

## 7. Resource Limits & Failure Handling

- **Memory Bounds:** Bounded `LocalRecordingPipeline` queue (`60` frames / `4 MiB` max); bounded `FragmentedMp4Muxer` GOP buffer (`60` frames / `1.5 MiB` max); `256 KiB` AES-GCM sub-chunk size.
- **Disk & Spool Bounds:** `RecordingSpoolPolicy` defaults (`maxSpoolBytes = 512 MiB`, `minFreeDiskFloorBytes = 1.0 GiB`) enforced via `StatFs.availableBytes` before segment creation and chunk writes. Exhaustion fails recording closed (`FAILED`), releases native buffers/DEKs/FDs cleanly, and leaves WebRTC sibling delivery alive.
- **Pressure Handling:** `PlatformSupervisorService` stops ONLY local recording on `MemoryPressureLevel.WARNING` (`MEMORY_PRESSURE`), stops recording cleanly prior to Camera2 teardown on `THERMAL_CRITICAL`, `DATA_SYNC_TIMEOUT`, `CAMERA_STOPPED`, and `SUPERVISOR_DESTROYED`.

---

## 8. Tests Authored & Exact Test Execution Status

- **Test Suite:** [CameraRecordingSpoolAndFanOutTest.kt](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/test/kotlin/net/remotenode/fileserver/camera/CameraRecordingSpoolAndFanOutTest.kt) (pure JVM unit harness using AES-256-GCM software `InMemorySpoolMasterKeyProvider`, testing fan-out isolation, queue backpressure/discontinuity, fMP4 ISO BMFF video-only boxes, AEAD tamper/AAD/truncation rejection, missing-key non-recreation & `.part.enc` recovery, multi-camera unlink vs sibling preservation, disk floor failure without WebRTC termination, zero plaintext disk artifacts, stale generation rejection, and audio rejection).
- **Test Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28`

---

## 9. Confirmation of No Plaintext Media Staging

Confirmed by implementation inspection: zero temp `.mp4`, `.h264`, or plaintext cache files are created anywhere in `CompositeEncodedVideoSink`, `FragmentedMp4Muxer`, `EncryptedSpoolStore`, or `LocalRecordingPipeline`. `FragmentedMp4Muxer` writes bytes in-memory to `EncryptedSegmentWriter`, which encrypts chunks directly into `ZRX1` ciphertext inside `noBackupFilesDir`.

---

## 10. Confirmation of Backend, Billing, Playback & Storage Non-Modification

Confirmed by repository inspection: zero changes were made to Backend routes, Prisma schemas/migrations, cloud object-storage uploads, playback endpoints, Camera subscription plans, ZdexCloud Storage (`LocalServerEngine`, `RemoteNodeTunnelManager`, `/tunnel`), WebRTC codecs/signaling, or Audio capture.

---

## 11. Remaining Technical Risks & Phase 24.4 Integration Requirements

1. **Physical Device Hardware Verification Required (`Phase 28`):** ISO BMFF `FragmentedMp4Muxer` playback interoperability (Chrome MSE / ExoPlayer / Safari `<video>`), real Camera2 -> `MediaCodecEncoder` throughput across Qualcomm/MediaTek HALs, thermal sustained profiling, and `StatFs` edge behavior require physical Android hardware runs in Phase 28.
2. **Android API 21–22 Keystore Limit:** `KeyGenParameterSpec` (also used in `AndroidSecureStorage.kt`) requires API 23+; verify whether Flutter project `flutter.minSdkVersion` should be explicitly raised to `23` before release builds.
3. **Phase 24.4 Handoff Contract:** Phase 24.4 upload workers must consume `LocalSpoolSegmentRecord` entries ONLY for `activeAuthenticatedUser` + `COMPLETE_ENCRYPTED`/`PARTIAL_DISCONTINUITY` status, verify every `ZRX1` chunk GCM tag in bounded streaming buffers via `SpoolKeyManager.unwrapExistingSegmentDek`, compute plaintext `SHA-256` during streaming TLS PUT, and call `EncryptedSpoolStore` deletion **only after Backend HTTP `200 FINALIZED` confirmation**.
