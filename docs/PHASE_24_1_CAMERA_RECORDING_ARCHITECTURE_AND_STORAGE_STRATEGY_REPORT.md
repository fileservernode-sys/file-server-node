# ZDEXCLOUD — PHASE 24.1 ARCHITECTURE DECISION RECORD
## Camera Recording Architecture and Storage Strategy

**Project:** ZdexCloud  
**Parent Phase:** Phase 24 — Camera Recording and Advanced Features  
**Batch:** 24.1 — Recording Architecture and Storage Strategy  
**Prerequisites:** Phase 23.11 Accepted  
**Execution Mode:** Architecture Audit, Design, and Decision — Write-Only Testing  
**Document Type:** Authoritative Architecture Decision Record (ADR)  
**Test Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28`

---

## Classification Legend

Every architectural choice in this document is explicitly tagged with one of the following statuses:

- **`APPROVED DESIGN`** — Verified against repository constraints and selected as the authoritative design target for subsequent Phase 24 implementation batches.
- **`ALTERNATIVE REJECTED`** — Evaluated and formally rejected with technical, security, reliability, or isolation rationale.
- **`OPEN DECISION`** — Requires explicit product, vendor, or capacity input before Phase 24 implementation begins.
- **`DEFERRED IMPLEMENTATION`** — Approved in architecture, intentionally NOT implemented in Phase 24.1, and scheduled for Phase 24.2+ implementation.
- **`RUNTIME VERIFICATION REQUIRED`** — Must be empirically measured on physical Android hardware, staging object storage, and MySQL/Backend infrastructure during runtime verification / Phase 28.

---

## 1. Executive Summary

ZdexCloud Camera currently provides device registration, remote Start/Stop lifecycle orchestration, camera configuration sync, connection availability monitoring, multi-camera management, viewer session governance, and live browser WebRTC H.264 video streaming. As verified by repository audit, **no camera recording capture writer, local media container muxer, cloud object-storage integration, recording upload pipeline, playback service, retention worker, or cloud recording quota tracking exists in Android, Backend, Frontend, or Infrastructure today**.

After auditing the Android Camera2/`MediaCodec` H.264 pipeline, Backend services, Render/MySQL deployment assumptions, Coturn deployment, and the existing phone-hosted ZdexCloud Storage (`LocalServerEngine` + `/tunnel` port `4001`) product, this ADR establishes the following foundational decisions:

1. **Selected Storage Strategy — Option D (Hybrid Bounded Local Encrypted Spool + Cloud Object Storage):** **`APPROVED DESIGN`**  
   Recordings will be written first as short, keyframe-aligned (`6s–10s`), AES-256-GCM-encrypted temporary segments inside a strict capacity-bounded app-private spool on the Android camera device, uploaded asynchronously directly from Android to a **private, tenant-isolated Cloud Object Storage bucket** (via short-lived Backend-issued presigned upload URLs), verified via checksum/size and recorded in MySQL metadata, and **immediately deleted locally once durably acknowledged by the Backend**. Cloud Object Storage is the sole authoritative long-term home; Android local storage is strictly a transient resilience buffer.
2. **Rejection of Pure Device-Local (Option A), Unbuffered Cloud Streaming (Pure Option B), and Phone-Hosted ZdexCloud Storage Integration (Option C):** **`ALTERNATIVE REJECTED`**  
   Pure device-local storage fails when phones are offline, damaged, or wiped; unbuffered direct streaming drops footage across mobile Wi-Fi/cellular handoffs; reusing phone-hosted ZdexCloud Storage (`LocalServerEngine` / port `4001` gateway) conflates Camera and Storage lifecycles, exposes media directories through interactive file-manager plumbing, and remains unreachable whenever the camera phone goes offline.
3. **Single-Encoder H.264 Reuse via Non-Blocking Multi-Sink Fan-Out (`CompositeEncodedVideoSink`):** **`APPROVED DESIGN`**  
   Rather than opening a second Camera2 stream or running a duplicate `MediaCodec` encoder, the future recording pipeline will tap the existing H.264 Annex-B `EncodedVideoFramePacket` + SPS/PPS stream (`MediaCodecEncoder` with 2-second I-frame interval) through a non-blocking multi-sink dispatcher paired with a bounded frame queue and dedicated disk muxer thread, keeping live WebRTC (`CameraMediaSessionCoordinator`, max 5 viewers) and recording strictly isolated under backpressure. WebRTC DTLS-SRTP media packets will **never** be reused or tapped as a recording archive.
4. **Control Plane vs. Data Plane Separation:** **`APPROVED DESIGN`**  
   Bulk video segment bytes will transfer directly from Android to Cloud Object Storage over TLS 1.3 using short-lived Backend-authorized presigned URLs (never routed through `gateway_service.ts`, `/ws/camera-signaling`, or Render Node.js API memory). Permanent bucket credentials will **never** exist in Android builds or browsers.
5. **Strict Quota, Entitlement, and Product Isolation:** **`APPROVED DESIGN`**  
   Recording storage must use dedicated Camera recording entitlements (`CAMERA_RECORDING`, future storage byte quota, and retention policy) decoupled from ZdexCloud Storage (`MAX_SERVERS`, `PRIORITY_RELAY`, `ServerInstance`). Existing Storage Pro plans and `FREE` camera defaults (`recordingEnabled: false`) do not grant recording capacity.
6. **Zero Unimplemented Functionality Claimed or Shipped:** **`APPROVED DESIGN`**  
   No schema migrations, endpoints, upload workers, segmenters, or UI placeholders were added in Phase 24.1.

---

## 2. Existing Architecture Audit (Repository-Verified Evidence)

All findings below are derived from direct inspection of repository files prior to design selection.

### 2.1 Android Camera & Media Pipeline Audit

| Component | File(s) Audited | Current State & Architectural Constraints |
|---|---|---|
| **Camera2 Capture & Session Continuity** | `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraCaptureEngine.kt`<br>`CaptureGenerationCoordinator.kt` | Uses Android Camera2 on dedicated thread `ZdexCameraBackground`. Tracks monotonic capture generations across `IDLE`, `OPENING`, `CONFIGURING`, `CAPTURING`, `STOPPING`, `ERROR`. Supports headless `detachPreview()` continuity using `TEMPLATE_RECORD` so H.264 encoding survives UI exit. Exposes a **single** `@Volatile private var encodedVideoSink: EncodedVideoSink? = null` slot. Zero disk muxer or recording writer exists. |
| **Hardware/Software H.264 Encoder** | `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/MediaCodecEncoder.kt` | Encodes surface input to `video/avc` (`COLOR_FormatSurface`) in VBR mode (`BASELINE` profile preference) with `DEFAULT_I_FRAME_INTERVAL_SEC = 2` (keyframe every 2 seconds). Preset target bitrates: **1080p = `4.0 Mbps`**, **720p = `2.0 Mbps`**, **480p = `1.0 Mbps`**, **360p = `500 kbps`**. Emits `onSpsPpsConfig` separately from coded access units and releases output buffers in `finally`. Audio encoding is disabled (`audioEnabled = false` in V1). |
| **H.264 Frame Bridging & Bounding** | `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/H264FrameBridge.kt` | Provides `H264NalUtils` (AVCC-to-Annex-B normalization, SPS profile-level parser `42e0`/`4200`, `composeAccessUnitWithSpsPps`), `BufferedH264AccessUnit`, and `BoundedH264FrameQueue(DEFAULT_CAPACITY = 30)`. Proves bounded-queue backpressure design already exists for live WebRTC. |
| **WebRTC Media Transport** | `WebRtcMediaTransportFoundation.kt`<br>`WebRtcNativePeerEngine.kt` | `CameraMediaSessionCoordinator` (`maxActiveSessions = 5`) registers as the sole `EncodedVideoSink`. Each viewer peer engine runs on a single-threaded `peerExecutor` fed by per-session `BoundedH264FrameQueue`. Media is encrypted end-to-end with DTLS-SRTP between Android and browser peers. |
| **Thermal & Memory Protection** | `ResourceProtectionMonitor.kt` | Event-driven `PowerManager` thermal listener (`API 29+`) plus heap/system memory checks (`PROCESS_HEAP_WARNING_RATIO = 0.85`, `SYSTEM_LOW_AVAIL_RATIO_FALLBACK = 0.12`). Triggers deterministic camera/session shedding (`THERMAL_CRITICAL`). |
| **Network Handoff & Lifecycle** | `CameraNetworkHandoffMonitor.kt`<br>`PlatformSupervisorService.kt`<br>`CameraEngineHandler.kt` | `ConnectivityManager.NetworkCallback` debounced at `DEFAULT_DEBOUNCE_MS = 250L`, isolated from Storage (`LocalServerEngine` / `RemoteNodeTunnelManager`). `PlatformSupervisorService` enforces `TeardownSnapshot` and strict generation-scoped Camera vs. Storage lifecycle isolation within the unified foreground service. |
| **Local Security & Account Scoping** | `AndroidSecureStorage.kt`<br>`secure_storage_service.dart`<br>`camera_state.dart` | `AndroidSecureStorage` encrypts session/KV files (`rn_session.enc`, `rn_kv_*.enc`) under `context.filesDir` using AES-256-GCM with keys stored in `AndroidKeyStore` (`MASTER_KEY_ALIAS = zdexcloud_keystore_master_key`). Dart `CameraStateNotifier` scopes local settings keys by `userId` (`zdex_camera_settings_$userId`) under a mutual-exclusion `CameraStorageLock`. Zero `MediaMuxer`, `StatFs`, or recording directory setup exists in Android Kotlin/Dart. |

### 2.2 Backend Control Plane, Signaling, Workers & Schema Audit

| Component | File(s) Audited | Current State & Architectural Constraints |
|---|---|---|
| **Dependencies & Media Tooling** | `main website/Backend/package.json` | Installed packages: `@fastify/cookie`, `@fastify/cors`, `@fastify/helmet`, `@fastify/rate-limit`, `@prisma/client`, `fastify`, `ws`, `zod`, `pino`, `nodemailer`, `pdfkit`. **Zero** S3/R2 SDKs (`@aws-sdk/client-s3`), multipart upload parsers (`busboy`/`multer`), or server-side FFmpeg/transcoding packages are installed. |
| **Environment & Deployment** | `main website/Backend/.env.render.example`<br>`main website/Backend/src/config/env.ts`<br>`infra/coturn/` | Targets stateless Render Node.js hosting (`api.zdexcloud.com` port `4000`, `gateway.zdexcloud.com` port `4001`) backed by external StackCP MySQL (`DATABASE_URL`) and Coturn relay containers (`infra/coturn/docker-compose.yml`). Zero persistent attached disk or object-storage bucket env vars exist. |
| **Camera API & Lifecycle** | `main website/Backend/src/routes/camera.ts`<br>`camera_service.ts`<br>`camera_lifecycle_service.ts`<br>`camera_device_identity_service.ts` | Authenticated routes govern registration, multi-camera ownership (`CameraInstance.userId`), device binding (`Device`, `DeviceCredential`, runtime tokens), start/stop commands (`START`/`STOP` confirmed by heartbeat), config sync, viewer sessions (`CameraStreamSession`), and metering (`CameraUsageRecord`). No recording routes or models exist. `CameraInstance` enforces `audioEnabled = false` in V1. |
| **WebRTC Signaling Boundary** | `main website/Backend/src/services/camera_signaling_service.ts`<br>`camera_webrtc_architecture.ts` | Signaling WebSocket explicitly blocks media/chunk keys via `FORBIDDEN_MEDIA_PAYLOAD_KEYS` (`dataBase64`, `binaryPayload`, `chunk`, `chunkIndex`, `fileData`, `mediaFrame`, etc.). `camera_webrtc_architecture.ts` explicitly states *"Audio and cloud/local recording remain disabled in V1 video-only foundation."* |
| **Subscription & Entitlements** | `main website/Backend/prisma/schema.prisma`<br>`main website/Backend/src/services/billing/entitlement_service.ts`<br>`plan_service.ts` | `ProductType` separates `STORAGE`, `CAMERA`, `UNIFIED_PRO`. `DEFAULT_FREE_CAMERA_ENTITLEMENTS` sets `maxCameras: 0`, `liveStreamingEnabled: false`, `recordingEnabled: false`. `EntitlementService` checks `CAMERA_RECORDING` in TS logic, **but `schema.prisma` `enum EntitlementCode` currently defines only `MAX_SERVERS` and `PRIORITY_RELAY`**, and `PlanService` (`APPROVED_INITIAL_CATALOG`) currently seeds only Storage plans (`FREE`, `PRO_MONTHLY`, `PRO_YEARLY`). `CameraUsageCategory` defines `STREAMING_SECONDS`, `TURN_RELAY_BYTES`, `STREAM_SESSION_COUNT`, `ACTIVE_CAMERA_HOURS` (zero recording byte/duration categories exist). |
| **Background Workers** | `main website/Backend/src/server.ts`<br>`camera_reconciliation_worker.ts`<br>`email_retention_worker.ts` | Workers run in-process with non-overlapping `setTimeout` scheduling, MySQL row locking (`FOR UPDATE`), bounded batch processing (default batch `100`), sanitized error logging, and 15-second graceful shutdown integration. |

### 2.3 Existing ZdexCloud Storage Product & Frontend Audit

| Component | File(s) Audited | Current State & Architectural Constraints |
|---|---|---|
| **Phone-Hosted Storage Engine** | `Android app/.../LocalServerEngine.kt`<br>`RemoteNodeServerService.kt` | Personal file server turns the customer's Android phone into a live HTTP file server serving files directly from the user's chosen on-device storage folder only while the app/service and WebSocket tunnel remain active. |
| **Storage Relay Gateway** | `main website/Backend/src/gateway/gateway_config.ts`<br>`gateway_service.ts` | Separate WS gateway (`GATEWAY_PORT = 4001`, max connections `1000`, `.env.render.example` message cap `10MB` / `1MB` chunk limit, request timeout `60s`, transfer timeout `120s`) relays live browser file-manager operations *down* to online Android hosts. The cloud gateway **does not store customer files persistently**. |
| **Storage Quota Model** | `entitlement_service.ts` | Storage entitlements meter **server instance count** (`MAX_SERVERS`: 1 Free / 5 Pro) and `PRIORITY_RELAY` — **not** cloud gigabyte/terabyte byte storage quotas. |
| **Frontend Camera UI Truth** | `main website/Frontend/js/camera-dashboard.js` (`L1954`)<br>`camera-details.js` (`L493`) | Defaults `recordingEnabled: false` and displays `{ label: 'Cloud / Local Recording', value: ent && ent.recordingEnabled === true ? 'Enabled' : 'Disabled in V1' }`. Matches Phase 24.1 truthful non-advertising requirements. |

---

## 3. Recording Storage Alternatives and Comparison

### 3.1 Candidate Models Evaluated

#### Option A — Android Device-Local Recording Only (`ALTERNATIVE REJECTED`)
Stores finalized `.mp4`/`.ts` recordings permanently on the Android device's app-private or shared storage without cloud upload.
- **Strengths:** Zero cloud object storage cost (`$0/GB`), zero upload egress bandwidth from the phone, continues recording when offline.
- **Fatal Deficiencies:** Complete recording loss if the phone is stolen, broken, battery-drained, uninstalled, or factory-reset (which defeats a core security-camera use case); **all historical footage is inaccessible whenever the camera phone is offline, dozed, or unlinked**; rapid internal flash exhaustion triggers ring-buffer overwrite of crucial evidence; shared-storage exposure increases forensic leak risk if outside `AndroidKeyStore`-encrypted private space; device-side storage limits cannot align reliably with centralized cloud subscription upgrades or cross-device retention guarantees.

#### Option B — Direct Backend / Object-Storage Streaming Without Local Spool (`ALTERNATIVE REJECTED`)
Streams captured frames/segments directly over HTTPS/WebSocket to the Backend or Object Storage in real time with no durable local temporary segment queue.
- **Strengths:** Minimal Android flash wear; immediate cloud availability while connected.
- **Fatal Deficiencies:** Mobile Android cameras operate over Wi-Fi and LTE/5G (`CameraNetworkHandoffMonitor` actively handles interface switches). Even a 3–15 second network blip, DNS hitch, NAT rebind, or Render/network brownout **permanently loses video segments** unless buffered to bounded non-volatile storage, or spikes JVM heap memory (`ResourceProtectionMonitor` kills camera sessions above `0.85` heap ratio). Furthermore, proxying raw video streams through the Render Node.js Backend (`Option B1: Backend-proxied media`) exhausts stateless server memory, event-loop throughput, and Render bandwidth; direct-to-object-storage without local disk buffering still drops frames during disconnects.

#### Option C — Existing ZdexCloud Storage Integration (`ALTERNATIVE REJECTED`)
Attempts to store Camera recordings in the user's phone-hosted ZdexCloud Storage directory or route them through `/tunnel` (`gateway_service.ts` port `4001`, `ServerInstance`).
- **Structural Contradictions Verified by Codebase Audit:**
  1. **No Cloud Disk Exists in ZdexCloud Storage:** ZdexCloud Storage (`LocalServerEngine` + `/tunnel`) does **not** hold files in cloud object storage; the customer's Android phone *is* the storage server. Saving Camera recordings into the phone's Storage folder leaves footage offline whenever the camera phone sleeps, loses battery, or disconnects—providing no durability improvement over Option A.
  2. **Camera Producer = Storage Host Conflict:** The user can browse, rename, move, or delete arbitrary files via File Manager (`gateway_service.ts`), corrupting segment sequences, violating immutable audit expectations, and breaching tenant/app-private security boundaries.
  3. **Entitlement & Isolation Violation:** ZdexCloud Storage is metered strictly on `MAX_SERVERS` (1 or 5) and `PRIORITY_RELAY`, whereas Camera operates under `ProductType.CAMERA` (`maxCameras`, `CAMERA_RECORDING`). Routing Camera video over port `4001` (`GATEWAY_MAX_MESSAGE_SIZE_BYTES = 10MB` in production `.env.render.example`) couples Storage File Manager outage/rate-limiting (`600 RPM`) directly to Camera recording, breaching Phase 20–23 architectural separation and `PlatformSupervisorService` teardown guarantees.

#### Option D — Hybrid Bounded Local Encrypted Temp Spool + Tenant-Isolated Cloud Object Storage (`APPROVED DESIGN`)
Records fixed-duration, keyframe-aligned fMP4 segments into a **strictly capacity-bounded, AES-256-GCM-encrypted app-private temporary spool** on Android (`context.noBackupFilesDir/camera_rec_spool`), asynchronously uploads sealed segments **directly to private Cloud Object Storage** using short-lived Backend-signed upload authorization, verifies durability (`ETag`/SHA-256/`HEAD Object` + MySQL transaction), and **immediately deletes the verified local temporary segment**.

### 3.2 Comparative Evaluation Matrix

| Criterion | Option A: Device-Local | Option B: Direct Cloud (No Local Spool) | Option C: Existing Storage (`/tunnel`) | Option D: Hybrid Spool + Object Storage (**Selected**) |
|---|---|---|---|---|
| **Reliability** | Poor — single device failure destroys archive | Poor over mobile networks — drops on handoffs | Poor — dual dependency on online host & tunnel | **High** — survives network handoffs & transient outages; durable cloud copy |
| **Security & Privacy** | Medium (if Keystore-encrypted); lost on device wipe/theft | High with TLS + short-lived signed URLs + SSE | Poor — exposes media in user-editable file manager path | **High** — AndroidKeyStore AES-GCM local spool + TLS 1.3 + private S3/R2 SSE + presigned URLs |
| **Device Resource Consumption** | High long-term flash & maintenance pressure | High RAM if buffering in heap; low disk | High — duplicates HTTP server + WS tunnel overhead | **Bounded & Controlled** — fixed spool cap (e.g., max 512 MB), zero duplicate encode |
| **Network Bandwidth** | None (until remote download) | Continuous upload sensitivity; burst drops | High WS base64/chunk framing overhead (`gateway_service.ts`) | **Efficient** — binary fMP4 over HTTPS PUT; backoff retries on transient drops |
| **Storage Cost** | Zero cloud cost | Cloud storage + API PUT/GET + egress cost | Zero cloud cost, zero cloud durability | Predictable cloud byte quota; **zero-egress R2 preferred** |
| **Offline Behavior** | Records offline; **unreadable** when camera offline | **Drops all footage** while offline | Records locally; **unreadable** when camera offline | **Spools offline within hard disk cap**; cloud clips stay readable offline from camera |
| **Recording Continuity** | Continuous until flash fills | Breaks on transient LTE/Wi-Fi handoff | Breaks on tunnel saturation/UI file server stop | **High** — bridged across 1–15+ min connectivity gaps (up to spool cap) |
| **Recovery & Retention** | Manual or fragile on-device purge | Centralized cloud lifecycle & retention | Impossible if phone offline during expiry | **Centralized & Deterministic** — Backend retention worker purges cloud & reconciles |
| **Implementation Complexity** | Low | Medium (streaming ingest complexity) | High hackiness — violates gateway boundaries | **Moderate-High, Cleanly Phased** — standard fMP4 + presigned PUT + reconciliation |
| **Customer Experience** | Missing history when phone off | Missing seconds during network switches | Confusing mixing of personal files and surveillance clips | **SaaS-Grade** — instant timeline, offline camera playback, clean UI |
| **Subscription & Quota Enforcement** | Weak — server cannot inspect/prune offline device | Strong centralized byte quota | Violates `MAX_SERVERS` Storage model | **Strong** — server reservation + verified object byte accounting |

---

## 4. Selected Storage Architecture and Justification

### 4.1 Decision: Option D (`APPROVED DESIGN`) + Provider Posture (`OPEN DECISION`)

- **Selected Pattern:** **Hybrid Bounded Local Temp Spool -> Direct-to-Object-Storage Upload -> Backend-Authoritative Finalize** (`APPROVED DESIGN`).
- **Cloud Object Storage Target:** S3-compatible private object storage with zero public access (`Block Public Access = ON`), bucket versioning/lifecycle policies, and SSE at rest (`APPROVED DESIGN`).
- **Vendor Selection (`Cloudflare R2` vs `AWS S3` vs S3-Compatible):** **`OPEN DECISION`**.  
  *Architectural Recommendation:* Prefer **Cloudflare R2** (S3-compatible API, no per-GB viewer egress fees for frequent video playback, compatible with AWS SDK v4 presigning) over AWS S3 (`$0.09/GB` egress adds punitive variable margin cost on video dashboards), unless enterprise compliance mandates AWS KMS regions.

### 4.2 Authoritative Location & State Ownership Matrix (`APPROVED DESIGN`)

| Lifecycle Stage | Where Segment Bytes Exist | Authoritative Record Owner | Conditions for Local Segment Deletion |
|---|---|---|---|
| **1. ActiveMuxing** | Android `noBackupFilesDir/camera_rec_spool/<session>/seg_N.part.enc` | Android `RecordingSpoolManager` (uncommitted) | Never deleted mid-write unless `THERMAL_CRITICAL` emergency abort or corrupt/zero-byte crash cleanup on recovery |
| **2. SealedLocalPending** | Android `.seg.enc` sealed + `manifest.json` metadata entry | Android Spool (`RESERVED` or not yet uploaded to Backend) | Deleted ONLY if (a) **Backend confirms durable finalize**, OR (b) **strict local spool FIFO cap / free-space floor is breached** after warning/eviction telemetry, OR (c) account logout / unlinking invalidates tenant keys |
| **3. Uploading / UploadedUnverified** | Both Android `.seg.enc` AND Object Storage staging key (`PENDING_PUT`/`UPLOADED_UNVERIFIED`) | **Transitioning** — Object exists, not yet committed in MySQL | **NEVER delete locally on HTTP PUT 200 alone**; wait for Backend `/finalize` HTTP `200 FINALIZED` confirmation |
| **4. DurableCommitted (`READY`)** | **Cloud Object Storage ONLY** | **Backend MySQL (`CameraRecordingSegment` + `RecordingStorageObject`)** | **Immediate mandatory unlink** of local `.seg.enc` + manifest entry upon Backend `FINALIZED` ACK |
| **5. Expired / Deleted** | Deletion queue (`DELETE_PENDING` -> purged from Object Storage -> metadata marked `DELETED` / quota freed) | Backend Retention Worker & MySQL | Local copies already deleted at Stage 4 (if offline camera still holds unuploaded segments from a deleted camera/account, next startup/sync discards them immediately) |

---

## 5. Recording Media Pipeline and Component Responsibilities

### 5.1 End-to-End 13-Step Pipeline Flow (`APPROVED DESIGN`)

1. **Customer Recording Authorization (`Backend API`):**  
   Customer initiates recording (or arms recording mode) via authenticated HTTPS route (`main website/Backend`). Backend verifies session user, checks `EntitlementService.resolveUserEntitlements(userId)` for `CAMERA_RECORDING === true`, checks available `RECORDING_STORAGE_BYTES` quota headroom (`> 0` + headroom >= initial reservation), and confirms no account suspension.
2. **Camera & Device Ownership Validation (`Backend Camera Service`):**  
   Backend validates `CameraInstance.userId === userId`, `CameraInstance.deviceId !== null`, `Device.status !== SUSPENDED`, and confirms the bound hardware device is not unlinked or mid-deletion.
3. **Recording-Session Creation (`Backend Control Plane`):**  
   Backend creates `CameraRecordingSession` (`status = INITIALIZING` / `RECORDING`), binds `cameraGeneration` / `idempotencyKey`, reserves initial quota bytes atomically (`SELECT ... FOR UPDATE`), and either dispatches a control command (`START_RECORDING` alongside or independent of camera standby) or authorizes a device-initiated session creation call. Recording sessions have **independent database identity** from `CameraStreamSession` (WebRTC live view).
4. **Media Capture Source (`Android CameraCaptureEngine`):**  
   Camera2 executes on `ZdexCameraBackground` using `TEMPLATE_RECORD` surface routing (`detachPreview()` already allows headless background recording without Flutter UI texture active). `MediaCodecEncoder` produces Annex-B H.264 video access units with `2s` IDR keyframes (`audioEnabled = false` in V1; AAC pipeline deferred).
5. **Encoded Media Access & Multi-Sink Isolation (`Android CompositeEncodedVideoSink`):**  
   *Audit Gap Identified:* `CameraCaptureEngine` currently holds a single `@Volatile var encodedVideoSink: EncodedVideoSink?`, consumed solely by `CameraMediaSessionCoordinator` (WebRTC).  
   *Design Solution:* Introduce `CompositeEncodedVideoSink` (`APPROVED DESIGN`, `DEFERRED IMPLEMENTATION`) implementing `EncodedVideoSink`:
   - Zero-blocking callback dispatch from `MediaCodec` output thread: drops frame packets into **independent sink channels**.
   - **Consumer 1 — Live WebRTC (`CameraMediaSessionCoordinator`):** Existing `BoundedH264FrameQueue(30)` -> `WebRtcNativePeerEngine` (`peerExecutor`). **Zero dependency on recording.**
   - **Consumer 2 — Recording Muxer (`RecordingMediaSink`):** Dedicated `BoundedH264FrameQueue(60)` (capacity 60 frames ≈ 2–4 seconds burst, hard memory cap `<= 4 MB`, drop-until-next-IDR overflow rule if saturated) -> dedicated background thread `ZdexRecordingMuxer`.  
   - WebRTC start, stop, ICE restart, network stall, or 5-viewer limit **never** pauses recording, and slow disk writes **never** stall `MediaCodec` output buffer release or WebRTC frame cadence.
6. **Segment Creation & Keyframe Boundaries (`Android ZdexRecordingMuxer`):**  
   - **Container:** Fragmented MP4 (`fMP4` — ISO BMFF) or self-contained MP4 chunks via `MediaMuxer` / deterministic MP4 box writer (`APPROVED DESIGN`, exact `MediaMuxer` vs custom fMP4 writer selection tracked in §14).
   - **Boundary Rule:** Target segment duration **6 seconds or 10 seconds** (integer multiple of `DEFAULT_I_FRAME_INTERVAL_SEC = 2`). Segment cut happens **strictly immediately prior to an IDR keyframe + inline SPS/PPS**, guaranteeing zero decode corruption and independent seekability/playback per segment.
   - **Timestamps:** Monotonic presentation timestamps (`presentationTimeUs`) captured cleanly; each segment records exact `startPtsUs`, `endPtsUs`, `wallClockStartAt`, `durationMs`, and monotonic `sequenceNumber` (`1, 2, 3...`).
   - **Encrypted Atomic Spool Write:** Segments stream into `seg_<seq>.part.enc` using `AES-256-GCM` streaming/chunked AEAD keyed by `AndroidKeyStore`-wrapped Data Encryption Key (DEK), compute plaintext/ciphertext SHA-256 incrementally, `fsync()`, and atomically rename to `seg_<seq>.seg.enc` + persistent encrypted spool journal update.
7. **Secure Media Transfer (`Android RecordingUploadCoordinator`):**  
   - Runs off capture threads via dedicated bounded upload executor / `WorkManager` constraints.
   - Never connects through `/ws/camera-signaling` (strictly forbidden by `FORBIDDEN_MEDIA_PAYLOAD_KEYS`) and never connects through `/tunnel` (`gateway_service.ts` port `4001`).
   - Requests single-use presigned `PUT` URL (or multipart part URLs for rare >`5 MB` segments) from Backend (`POST /api/v1/device/cameras/:cameraId/recordings/:sessionId/segments/presign`) authenticated via `DeviceCredential` (`CameraDeviceIdentityService`).
   - Uploads raw encrypted/TLS binary payload **directly from Android to Object Storage over TLS 1.3** with `Content-Length`, `Content-Type: video/mp4`, and SHA-256 digest header.
8. **Upload Acknowledgement (`Object Storage -> Android -> Backend`):**  
   Object Storage returns `200 OK` + `ETag` + verified digest. Android does **NOT** delete the local `.seg.enc` copy yet. Android calls Backend `POST /api/v1/device/cameras/:cameraId/recordings/:sessionId/segments/:seq/finalize` with `idempotencyKey`, `etag`, `byteSize`, `sha256Hex`, `durationMs`, `startPtsUs`, `endPtsUs`.
9. **Recording Metadata Persistence (`Backend MySQL`):**  
   Backend validates device identity + session ownership + active reservation, executes an out-of-band **`HEAD Object` check against Object Storage** (verifying actual stored object size and ETag/checksum rather than trusting Android JSON claims), and runs an ACID Prisma transaction creating/updating `CameraRecordingSegment -> READY` and `RecordingStorageObject -> STORED`.
10. **Finalization & Integrity Verification (`Backend + Android`):**  
    - Per-segment HTTP `200 FINALIZED` authorizes Android to unlink `seg_<seq>.seg.enc` and mark the local spool entry reclaimed.
    - When recording stops (`STOP_CAMERA`, stop recording command, battery/thermal cut, or max session rollover `60 min`), Android drains the muxer queue up to the last complete frame (or flushes final partial GOP >= `1s`), uploads final segment, and calls `POST .../recordings/:sessionId/complete`. Backend transitions session to `COMPLETED` (all sequential segments present) or `PARTIAL` (detected sequence gap / interrupted end).
11. **Storage Quota Accounting (`Backend Quota Ledger`):**  
    At presign time, Backend reserves `expectedBytes` (with bounded max segment cap) in `RecordingUsageLedger`. At `finalize`, Backend reconciles the reservation delta against Object Storage `HEAD Object` actual `sizeBytes` atomically under a per-user MySQL row lock (`FOR UPDATE`), ensuring zero accounting drift even under concurrent multi-camera uploads.
12. **Playback Authorization (`Customer Browser -> Backend -> Object Storage`):**  
    Browser requests clip list (`GET /api/v1/cameras/:cameraId/recordings`) -> Backend validates customer session + camera ownership -> user plays a recording -> Backend issues short-lived (`60s–180s`), read-only, `GET` presigned URLs (or short-lived segment manifest URLs referencing Object Storage directly) and logs `CameraAuditEventType` playback access. Zero permanent keys reach browser JS.
13. **Retention & Deletion (`Backend Retention Worker`):**  
    Dedicated non-overlapping worker (`RecordingRetentionWorker`, modeled on `EmailRetentionWorker` / `CameraReconciliationWorker`) identifies expired or user-deleted segments/sessions in bounded batches (`100`), issues **Object Storage `DeleteObjects` FIRST**, verifies deletion confirmation, updates DB status to `DELETED`, and writes negative `RecordingUsageLedger` entries to release customer quota.

### 5.2 Multi-Sink Isolation Diagram

```text
Camera2 Surface (TEMPLATE_RECORD)
       │
       ▼
MediaCodecEncoder (video/avc, 2s IDR, 500kbps–4.0Mbps)
       │
       ▼
CompositeEncodedVideoSink (Non-blocking fan-out)
  ├──► Consumer A: CameraMediaSessionCoordinator (WebRTC Live View)
  │       └── BoundedH264FrameQueue(30) ─► peerExecutor ─► DTLS-SRTP (<= 5 viewers)
  │       (Viewer join/leave/network drop NEVER affects Consumer B)
  │
  └──► Consumer B: RecordingMediaSink (Future Phase 24.2+)
          └── BoundedH264FrameQueue(60, max 4MB RAM) ─► ZdexRecordingMuxer thread
                 │ (cuts strictly on 2s-aligned IDR boundary every 6–10s)
                 ▼
          Encrypted App-Private Temp Spool (noBackupFilesDir, max 512MB, AES-GCM)
                 │ (persistent journal survives process restart; dropped/paused before 1GB disk floor)
                 ▼
          RecordingUploadCoordinator ─(1) Presign API─► Backend Control Plane (MySQL quota reserve)
                 │                                              │
                 └─(2) Direct TLS 1.3 PUT (Presigned URL) ─► Cloud Object Storage (Private Bucket)
                 │                                              │
                 └─(3) Finalize API ──────────────────────► Backend verifies HEAD Object + updates DB
                 │                                              │
                 ◄─(4) 200 FINALIZED ACK ───────────────────────┘
                 ▼
          Immediate Local Temp Segment Unlink
```

---

## 6. Proposed Recording Metadata and Database Model (`DEFERRED IMPLEMENTATION`)

> **Phase 24.1 Constraint:** **Zero Prisma schema changes or migrations are applied in this batch.** The schema below is the approved conceptual blueprint for Phase 24.2 implementation.

### 6.1 Proposed Entities

1. **`CameraRecordingSession`** (Session-level aggregate)
   - **Keys & Relations:** `id` (`cuid()`), `userId` (FK -> `User`, indexed), `cameraInstanceId` (FK -> `CameraInstance`), `deviceId` (FK -> `Device`, nullable if unlinked later via `SetNull` while retaining historical ownership under `userId`), `installationIdSnapshot` (nullable string).
   - **Context & Capture Snapshot:** `captureGeneration` (`Int`), `triggerSource` (`MANUAL` | future `SCHEDULE` | `MOTION`), `status` (`INITIALIZING`, `RECORDING`, `STOPPING`, `FINALIZING`, `COMPLETED`, `PARTIAL`, `FAILED`, `DELETING`, `DELETED`), `resolutionSnapshot`, `fpsSnapshot`, `codecSnapshot` (`H264`), `audioIncluded` (`Boolean`, default `false`).
   - **Counters & Lifecycle:** `startedAt`, `endedAt`, `lastSegmentAt`, `totalDurationMs` (`BigInt`), `totalCommittedBytes` (`BigInt`), `segmentCount` (`Int`), `lastSequenceNumber` (`Int`), `maxDurationSeconds` (default `3600` rollover boundary), `retentionExpiresAt` (`DateTime?`), `idempotencyKey` (`String`, `@unique`), `leaseExpiresAt`, `deletedAt`, `version` (`Int` optimistic lock), `createdAt`, `updatedAt`.
   - **Indexes:** `@@index([userId, status, startedAt])`, `@@index([cameraInstanceId, startedAt])`, `@@index([status, leaseExpiresAt])`, `@@index([retentionExpiresAt, status])`.

2. **`CameraRecordingSegment`** (Playable fixed-window chunk)
   - **Keys & Relations:** `id` (`cuid()`), `recordingSessionId` (FK -> `CameraRecordingSession`), `userId` (denormalized FK -> `User` for strict tenant filter efficiency), `cameraInstanceId` (FK -> `CameraInstance`).
   - **Sequence & Media Timing:** `sequenceNumber` (`Int`), `status` (`RESERVED`, `UPLOADING`, `UPLOADED_UNVERIFIED`, `READY`, `FAILED`, `ORPHANED`, `DELETING`, `DELETED`), `startedAt`, `endedAt`, `durationMs` (`Int`), `startPtsUs` (`BigInt`), `endPtsUs` (`BigInt`), `keyframeCount` (`Int`), `codecProfileLevel` (`String`, e.g., `42e01e`), `containerFormat` (`FMP4_H264`).
   - **Size & Integrity:** `expectedMaxBytes` (`Int`), `verifiedBytes` (`BigInt?`), `sha256Hex` (`String(64)`), `idempotencyKey` (`String`, `@unique`), `deletedAt`, `createdAt`, `updatedAt`.
   - **Uniqueness & Indexes:** `@@unique([recordingSessionId, sequenceNumber])`, `@@index([userId, cameraInstanceId, startedAt])`, `@@index([status, updatedAt])`.

3. **`RecordingStorageObject`** (Physical cloud object pointer & crypto metadata)
   - **Keys & Relations:** `id` (`cuid()`), `segmentId` (`String @unique`, FK -> `CameraRecordingSegment`), `userId` (FK -> `User`).
   - **Storage Coordinates:** `storageProvider` (`CLOUDFLARE_R2`, `AWS_S3`, `S3_COMPATIBLE`), `region` (`String`), `bucketName` (`String`), `objectKey` (`String`), `objectVersionId` (`String?`), `etag` (`String?`), `contentType` (`String`, `video/mp4`), `sizeBytes` (`BigInt`).
   - **Encryption Metadata:** `encryptionMode` (`PROVIDER_SSE`, `PROVIDER_KMS`, `ENVELOPE_AES_GCM`), `kmsKeyId` (`String?`), `keyVersion` (`Int` default `1`), `dekEnvelopeCiphertext` (`Text?`, null in V1 baseline).
   - **Lifecycle:** `status` (`PENDING_PUT`, `STORED`, `DELETE_PENDING`, `DELETED`, `DELETE_FAILED`), `deleteRetryCount` (`Int` default `0`), `lastDeleteError` (`String?`), `deletedAt`, `createdAt`, `updatedAt`.
   - **Uniqueness & Indexes:** `@@unique([storageProvider, bucketName, objectKey])`, `@@index([status, deleteRetryCount])`, `@@index([userId, status])`.

4. **`RecordingUploadAttempt`** (Audited retry & presign trail)
   - **Keys & Relations:** `id`, `segmentId` (FK -> `CameraRecordingSegment`), `userId`, `deviceId`.
   - **Attempt State:** `attemptNumber` (`Int`), `uploadProtocol` (`PRESIGNED_SINGLE_PUT` | `PRESIGNED_MULTIPART`), `multipartUploadId` (`String?`), `presignedIssuedAt`, `presignedExpiresAt`, `status` (`ISSUED`, `IN_PROGRESS`, `SUCCEEDED`, `EXPIRED`, `FAILED`, `CANCELLED`), `clientIp` (`String?`), `reportedBytes` (`BigInt?`), `failureCode` (`String?`), `completedAt`.
   - **Uniqueness & Indexes:** `@@unique([segmentId, attemptNumber])`, `@@index([status, presignedExpiresAt])`.

5. **`RecordingRetentionPolicy`** (Plan-bounded customer retention configuration)
   - **Keys & Relations:** `id`, `userId` (FK -> `User`), `cameraInstanceId` (`String?`, null = user account default; `@@unique([userId, cameraInstanceId])`).
   - **Policy Controls:** `entitledMaxRetentionDays` (`Int`), `configuredRetentionDays` (`Int` — clamped `<= entitledMaxRetentionDays`), `quotaFullBehavior` (`STOP_RECORDING` vs future `FIFO_OVERWRITE` — see §14 `OPEN DECISION`), `legalHold` (`Boolean @default(false)` future guard), `updatedAt`.

6. **`RecordingUsageLedger`** (Immutable double-entry-style quota accounting + account lock target)
   - **Keys & Relations:** `id`, `userId` (FK -> `User`), `cameraInstanceId` (`String?`), `recordingSessionId` (`String?`), `segmentId` (`String?`).
   - **Accounting Fields:** `entryType` (`RESERVE`, `COMMIT_ADJUST`, `USER_DELETE_RELEASE`, `RETENTION_PURGE_RELEASE`, `ORPHAN_RECLAIM`, `ADMIN_RECONCILE`), `deltaBytes` (`BigInt`), `idempotencyKey` (`String @unique`), `reason` (`String`), `createdAt`.
   - Plus companion **`UserRecordingQuotaState`** (`userId @unique`, `committedBytes BigInt`, `reservedBytes BigInt`, `updatedAt`) locked via `SELECT ... FOR UPDATE` inside MySQL transactions to guarantee race-free enforcement across concurrent cameras.

### 6.2 Concurrency, Duplicate Retries & Interrupted Finalization Handling (`APPROVED DESIGN`)
- **Idempotent Segment Registration:** Android generates deterministic `idempotencyKey = "${sessionId}:${sequenceNumber}:${sha256Prefix}"`. Retrying `presign` or `finalize` after an HTTP timeout resolves to the existing `(recordingSessionId, sequenceNumber)` record without double-counting `segmentCount` or `totalBytes`.
- **Single-Winner Finalize Guard:** Transitioning `CameraRecordingSegment` to `READY` checks `WHERE id = ? AND status IN ('RESERVED','UPLOADING','UPLOADED_UNVERIFIED')` inside the same transaction as `UserRecordingQuotaState` adjustment; duplicate finalizes return `200 OK (idempotent_replay)` with zero double-debit.
- **Orphan & Multipart Sweep:** Timed-out `RESERVED`/`PENDING_PUT` rows past `presignedExpiresAt + grace` have their `reservedBytes` reclaimed after confirming via `HEAD Object` (if absent -> mark `FAILED`/reclaim reservation; if unexpectedly present in bucket -> finalize OR delete safely based on `sha256` completeness).

---

## 7. Upload, Segment, and Finalization Design

### 7.1 Container & Segment Specification (`APPROVED DESIGN`)
- **Codec:** H.264 Annex-B (`video/avc`, V1 video-only; audio disabled matching `CameraInstance.audioEnabled = false`).
- **Keyframe Alignment:** `MediaCodecEncoder` already configures `DEFAULT_I_FRAME_INTERVAL_SEC = 2`. Segment duration targets **`10 seconds`** (5 GOPs) or configurable **`6 seconds`** (3 GOPs — `OPEN DECISION` between 6s latency vs 10s lower API/PUT overhead). Every segment begins cleanly with SPS/PPS + IDR frame.
- **Container Format:** **Fragmented MP4 (`fMP4` / `.mp4`)** (`APPROVED DESIGN` over MPEG-TS for native HTML5 `<video>` / MediaSource Extensions compatibility, exact timescale seeking, lower overhead than `.ts`, and metadata box support). Whether generated via Android `MediaMuxer` (`MUXER_OUTPUT_MPEG_4` with `MP4` fragmentation or standalone fast-start MP4 per-segment files) is verified during Phase 24.2 Android implementation (`RUNTIME VERIFICATION REQUIRED` across target API 26–35 devices — note: per-segment standalone fast-start `.mp4` with `moov`-before-`mdat` or fragmented `fMP4` avoids muxer streaming bugs and works identically in `<video>` and MSE playlists).

### 7.2 Presigned Upload & Multipart Strategy (`APPROVED DESIGN`)
- Typical 10-second segment sizes (per `MediaCodecEncoder` bitrates): **360p = `~0.63 MB`**, **480p = `~1.25 MB`**, **720p = `~2.50 MB`**, **1080p = `~5.00 MB`** (burst cap `<= 12 MB`).
- **Single Presigned `PUT` (`< 8 MB` segments):** Standard path — 1 Backend presign API call -> 1 direct TLS `PUT` to Object Storage -> 1 Backend finalize API call. Low latency and minimal Class-A PUT cost.
- **Multipart Upload Fallback (`>= 8 MB` burst or high-bitrate future 4K/audio):** Only invoked if a segment exceeds single-PUT threshold, aborted via Object Storage lifecycle rule (`AbortIncompleteMultipartUpload` = `1 day`) if orphaned.
- **Bandwidth Throttling vs. WebRTC Priority:** When live viewers (`CameraMediaSessionCoordinator.activeSessionCount > 0`) share an uplink, upload concurrency caps at `1` connection with paced reads so WebRTC ICE/SRTP jitter does not degrade.

---

## 8. Security, Privacy, and Tenant Isolation

| Security Control | Architectural Specification | Classification |
|---|---|---|
| **Authentication & Ownership Binding** | Customer APIs require valid Backend user session (`userId === cameraInstance.userId`). Device upload APIs require valid `DeviceCredential` / runtime token (`authDevice.deviceId === cameraInstance.deviceId` AND `authDevice.userId === cameraInstance.userId`). Cross-tenant lookups return `403/404` identically. | **`APPROVED DESIGN`** |
| **Credential Isolation** | **Zero permanent Object Storage access keys, IAM secrets, or master KMS keys exist in Android APK/prefs or browser JS.** All bucket access runs via Backend-signed short-lived URLs (`PUT` TTL `<= 300s`, `GET` TTL `<= 180s`). | **`APPROVED DESIGN`** |
| **Tenant-Isolated Unguessable Object Keys** | `tenants/{opaqueAccountHash}/cameras/{cameraId}/sessions/{recordingSessionId}/segments/{seq6}_{uuidV4}.mp4`. Random `uuidV4` suffix prevents object enumeration even with sequential knowledge. Private bucket (`BlockPublicAcls`, `RestrictPublicBuckets`). | **`APPROVED DESIGN`** |
| **Presigned URL Constraining & Log Hygiene** | `PUT` URLs bind exact bucket, object key, `Content-Type: video/mp4`, `Content-Length`, and SHA-256 checksum header. Query signatures (`X-Amz-Signature`, etc.) are stripped/redacted from Backend logs (`appLogger`, `sanitizeWorkerErrorMessage`). | **`APPROVED DESIGN`** |
| **Encryption in Transit** | TLS 1.3 / strict cert validation (`badCertificateCallback` disabled in production) between Android -> Backend API, Android -> Object Storage, and Browser -> Backend/Object Storage. Strict `frame-ancestors` / CORS `GET`/`HEAD` allowlist on Object Storage CORS rules restricted to ZdexCloud dashboard origins. | **`APPROVED DESIGN`** |
| **Encryption at Rest (Cloud V1)** | Mandatory Cloud Object Storage SSE (`AES-256` SSE-S3 or SSE-KMS) managed by provider/IAM with key rotation policy. | **`APPROVED DESIGN`** |
| **Encryption at Rest (Android Local Spool)** | Temporary local segments written encrypted (`AES-256-GCM`) using per-account/per-spool DEKs wrapped by `AndroidKeyStore` (`MASTER_KEY_ALIAS`), isolated in app-private `noBackupFilesDir` (never `MediaStore`, Downloads, DCIM, or ZdexCloud Storage folder). Zeroized/unlinked on account logout, camera unlinking, or upload finalize ACK. | **`APPROVED DESIGN`** |
| **Application-Layer Zero-Knowledge E2EE Evaluation** | Optional client-held envelope encryption (where user passphrase/key wraps segment DEKs before PUT) prevents cloud operator media access, **but breaks standard `<video src>` presigned playback** (forcing JS WebCodecs/MSE decryption or ServiceWorker streams), breaks server-side thumbnail/clip-stitching, and causes **unrecoverable footage loss if user forgets/loses key**. Selected posture: **V1 uses Provider SSE-KMS + AndroidKeyStore Spool Encryption** (`APPROVED DESIGN`); optional user-managed E2EE is **`OPEN DECISION` / `DEFERRED IMPLEMENTATION`** for a future enterprise tier. | **`APPROVED DESIGN` / `OPEN DECISION`** |
| **Destructive & Access Audit Logging** | Expand `CameraAuditEventType` (Phase 24.2+) to record `RECORDING_STARTED`, `RECORDING_STOPPED`, `RECORDING_PLAYBACK_GRANTED`, `RECORDING_DOWNLOAD_GRANTED`, `RECORDING_DELETED`, `RECORDING_RETENTION_PURGED`, `RECORDING_ACCESS_DENIED`. Never store presigned URLs or raw DEKs in audit JSON. | **`APPROVED DESIGN`** |

---

## 9. Quota, Entitlement, and Cost Architecture

### 9.1 Isolation From Existing ZdexCloud Storage & Legacy Plans (`APPROVED DESIGN`)
- Recording capacity **NEVER** consumes or shares `StorageEntitlements` (`MAX_SERVERS`, `PRIORITY_RELAY`), `ServerInstance` slots, `PRO_MONTHLY`/`PRO_YEARLY` Storage subscriptions, or Free Storage tiers.
- Per `EntitlementService`, `FREE` / unassigned Camera accounts default to `recordingEnabled: false` (`DEFAULT_FREE_CAMERA_ENTITLEMENTS`). Existing `ProductType.CAMERA` / `UNIFIED_PRO` foundations require new explicit catalog plans and schema enum extensions before any customer receives recording access.

### 9.2 Proposed Entitlement & Usage Extensions (`DEFERRED IMPLEMENTATION`)
- **Future `EntitlementCode` Additions (Design Only):**
  - `CAMERA_RECORDING` (`BOOLEAN` — already referenced in `entitlement_service.ts`, needs formal Prisma enum addition).
  - `CAMERA_RECORDING_STORAGE_BYTES` (`INTEGER` or `BIGINT`/MB unit — e.g. 10 GB / 50 GB / 200 GB per tier).
  - `CAMERA_RECORDING_RETENTION_DAYS` (`INTEGER` — e.g. `7`, `30`, `90` days max retention window).
  - `CAMERA_MAX_RECORDING_CAMERAS` (`INTEGER` — independent or bounded by `MAX_CAMERAS`).
- **Future `CameraUsageCategory` Additions (Design Only):**
  - `RECORDING_STORAGE_BYTES` (active cloud footprint snapshot / peak), `RECORDING_UPLOAD_BYTES` (ingress volume), `RECORDING_PLAYBACK_BYTES` (egress volume), `RECORDING_MINUTES`.

### 9.3 Quota Enforcement Mechanics & Accounting Rules (`APPROVED DESIGN`)
- **Per-User Primary Pool + Optional Per-Camera Soft/Hard Cap:** Quota is enforced across the user's account (`committedBytes + reservedBytes <= entitledStorageBytes`) under `UserRecordingQuotaState` `FOR UPDATE` row lock, optionally sub-capped per camera by customer configuration so one busy hallway camera cannot starve three others.
- **Reservation Lifecycle:**
  1. Presign reserves `maxExpectedSegmentBytes` (default cap `12 MB`) -> fails closed with `402 / 403 QUOTA_EXCEEDED` if `committedBytes + reservedBytes + maxExpectedSegmentBytes > entitledStorageBytes`.
  2. Finalize converts `reservedBytes -= maxExpectedSegmentBytes` and `committedBytes += verifiedHeadObjectBytes` atomically in MySQL.
  3. Timeout/Abort releases `reservedBytes` only after verifying no object landed in Object Storage (`HEAD Object` -> 404 or `DeleteObject`).
  4. Customer deletion or Retention purge **deletes cloud object first**, then atomically decrements `committedBytes` (`max(0, committedBytes - deletedBytes)`).
- **Duration & Segment Caps (Cost Control):**
  - Max segment duration: **`10 seconds`**; hard max upload size per segment: **`12 MB`** (rejects malformed/corrupt oversized blobs before storage bloat).
  - Max continuous recording session length: **`60 minutes`** (automatic seamless session rollover preserves bounded DB segment counts `<= 360–600 segments/session` and simplifies timeline indexing/retention sweeps).
  - Retry Budget: Max `5` automatic upload retries with jittered exponential backoff; stops hammering Object Storage Class-A PUT operations during prolonged auth/quota errors (`401`/`403`/`402`).
- **What Happens at Quota Exhaustion (`OPEN DECISION`):**
  - **Default Recommended Behavior:** `STOP_RECORDING` (fail-closed, notify customer via `notification_worker`, allow continued live WebRTC viewing). Alternative FIFO circular cloud deletion (`oldest-session-first`) carries legal/evidence-loss risk if a high-motion event overwrites earlier footage without consent — keep opt-in policy choice as an explicit `OPEN DECISION` for Phase 24.2 product spec.

---

## 10. Retention and Deletion Strategy (`APPROVED DESIGN`)

- **Authoritative Rule:** Every recording session carries `retentionExpiresAt = startedAt + effectiveRetentionDays` (clamped `<= entitledMaxRetentionDays` at creation/downgrade evaluation).
- **Customer-Initiated Deletion:**
  1. Customer confirms delete on Web/Dashboard (`DELETE /api/v1/cameras/:cameraId/recordings/:recordingId`).
  2. Backend sets `CameraRecordingSession.status = DELETING` immediately (hides clip from UI queries, aborts any in-flight playback URL issuance cleanly).
  3. Synchronous bounded deletion (if small session `<= 50` segments) or async `RecordingRetentionWorker` batch deletes Object Storage keys (`DeleteObjects`), records verified deleted bytes in `RecordingUsageLedger`, marks DB rows `DELETED` + timestamp `deletedAt`, and emits `CameraAuditEventType` entry.
- **Automated Retention Purge (`RecordingRetentionWorker`):**
  - Non-overlapping interval worker (`15–30 min` cycle, modeled on `EmailRetentionWorker` + `CameraReconciliationWorker` with distributed MySQL lock + `dryRun` metric mode).
  - Queries terminal/non-active expired sessions (`retentionExpiresAt <= NOW()` AND `status IN ('COMPLETED','PARTIAL','FAILED','DELETING')`), **NEVER touches active `RECORDING` sessions until `endedAt` passes expiry** unless hard compliance cutoff applies.
  - **Cloud-First Ordering Invariant:** Object Storage deletion MUST succeed (`NoSuchKey` counts as clean idempotent delete) **before** marking `RecordingStorageObject.status = DELETED` and decrementing `committedBytes`, guaranteeing zero orphaned billed cloud bytes if a worker crashes mid-batch.
- **Grace Period / Trash Bin (`OPEN DECISION`):** Whether user-deleted recordings enter a 7-day soft-delete recoverable state (still counting toward quota unless hard-purged) vs immediate permanent purge requires explicit product decision before Phase 24.2.

---

## 11. Failure Recovery and Reconciliation Design

### 11.1 Failure Scenario Matrix (`APPROVED DESIGN`)

| # | Scenario | Owner | Authoritative State & System Behavior |
|---|---|---|---|
| 1 | **Camera disconnect during recording** | Android Spool + Backend Reconciliation | Capture stops or retries HAL; partial GOP `>= 1s` cleanly flushed & sealed as last `.seg.enc` locally; Backend transitions stale active `CameraRecordingSession` (`leaseExpiresAt` expired) to `PARTIAL` via worker (`CameraReconciliationWorker` pattern) while keeping local segments queued until reconnect. |
| 2 | **Android process termination (`SIGKILL`)** | Android Boot/Start Recovery | `.part.enc` incomplete segment truncated/validated up to last complete encrypted frame block or discarded safely; any already sealed `.seg.enc` segments in encrypted spool journal remain intact and upload automatically on next app/service start (assuming device identity still bound to same `userId`). **Note: Continuous recording stops upon OS termination — zero guarantee of uninterrupted background survival on OEM battery killers.** |
| 3 | **Phone restart** | Android Startup + `WorkManager` / Supervisor | On restart, Android inspects `noBackupFilesDir/camera_rec_spool`; orphaned unfinalized `.part.enc` cleaned; sealed `.seg.enc` segments bound to currently signed-in `userId` enqueue for resumed upload (`WorkManager` / upload coordinator). Camera capture itself resumes only per user action or future Phase 24 auto-arm setting. |
| 4 | **Storage exhaustion (Android Disk Floor OR Cloud Quota Full)** | Android `StatFs` Monitor / Backend Quota | **Android disk `< 1.0 GB` free OR spool > `512 MB`:** Stop accepting new recording mux writes immediately (emit low-storage warning), preserve live WebRTC viewing untouched, keep existing sealed spool prioritized for upload-and-delete until headroom clears (or evict oldest unuploaded temp segment only if configured policy permits). **Cloud quota full (`402/403 QUOTA_EXCEEDED`):** Stop new recording sessions immediately; prevent endless retry storms by pausing spool retries until quota increases/clips deleted (do NOT crash live camera view). |
| 5 | **Network loss** | Android `CameraNetworkHandoffMonitor` + Spool | Live muxing continues writing keyframe-aligned `.seg.enc` segments into encrypted app-private spool up to `512 MB` (`~17 min @ 1080p` / `~34 min @ 720p`); upload worker enters connectivity-aware backoff (`CONNECTED` network trigger). |
| 6 | **Upload timeout** | Android Upload Coordinator | Do NOT delete local `.seg.enc`. Re-attempt `finalize` FIRST if PUT may have finished, or re-request presign with **same `idempotencyKey`** (Backend reuses `CameraRecordingSegment` row cleanly). |
| 7 | **Partial upload** | Object Storage + Backend Sweep | Incomplete single `PUT` does not materialize in S3/R2; `HEAD Object` fails/mismatches SHA-256 -> finalize rejected -> Android retries PUT safely. Incomplete multipart parts > `24h` auto-aborted by Object Storage lifecycle rule + Backend `RESERVED` sweep releases `reservedBytes`. |
| 8 | **Duplicate upload / duplicate finalize** | Backend MySQL Transaction | Unique `(recordingSessionId, sequenceNumber)` + `idempotencyKey` returns idempotent `200 FINALIZED` pointing to canonical `RecordingStorageObject` without duplicating cloud bytes or quota debits. |
| 9 | **Backend unavailability (`5xx`/timeout)** | Android Spool + Upload Backoff | Sealed `.seg.enc` remains safely encrypted locally within `512 MB` spool cap; Android backs off upload retries (`10s -> 30s -> 60s -> 300s` capped); active camera capture stays alive locally until disk limit or user stop. |
| 10 | **Object-storage unavailability (`503`/timeout)** | Android + Backend Presign/Sweep | Upload fails without damaging local `.seg.enc`; Backend returns retryable error (`503`) or reclaims stale `PENDING_PUT` reservations after expiry. Circuit breaker alerts ops. |
| 11 | **Expired upload authorization (`403 RequestTimeTooSkewed / ExpiredToken`)** | Android Upload Coordinator | Android recognizes HTTP `403` from Object Storage PUT, refreshes presigned URL (`<= 300s` TTL) using valid `DeviceCredential` via Backend presign endpoint (capped attempts), and retries cleanly. |
| 12 | **Account suspension or subscription expiry** | Backend Auth/Billing + Grace Policy | Backend immediately rejects new recording sessions and upload presigns (`403 SUBSCRIPTION_INACTIVE` / `ACCOUNT_SUSPENDED`); in-flight recordings gracefully halt; existing cloud recordings freeze read-only during billing `GRACE_PERIOD` (`BillingStatus.GRACE_PERIOD`) before entering scheduled retention purge upon `EXPIRED`. |
| 13 | **Camera deletion or device unlinking** | Backend + Android Next Sync | Backend marks camera unlinked/deleted, revokes active device token (`DeviceCredential` invalidation), transitions active `CameraRecordingSession` to `STOPPING`/`PARTIAL`, deletes or retains recordings per user delete action, and returns `401/403 DEVICE_UNLINKED` on future device upload attempts. Android immediately stops capture and **zeroizes/unlinks all local temporary spool files belonging to that camera/account**. |
| 14 | **Retention cleanup failure** | Backend `RecordingRetentionWorker` | Segment/object stays marked `DELETE_FAILED` with incremented `deleteRetryCount`, never releases `committedBytes` early, never crashes worker batch (`try/catch` isolated per item like `EmailRetentionWorker`), alerts ops threshold if `deleteRetryCount >= 5`, retries on subsequent worker tick. |

### 11.2 Continuity Truthfulness Statement (`APPROVED DESIGN`)
ZdexCloud **does NOT claim guaranteed uninterrupted 24/7 recording**. Continuity cannot be guaranteed across OS background process termination (`SIGKILL` / Doze / OEM battery optimization), device power loss, Android Camera2 preemption by higher-priority phone/dialer apps, `THERMAL_CRITICAL` hardware throttling (`ResourceProtectionMonitor`), or sustained offline intervals exceeding the bounded local temporary spool capacity (`512 MB`). Recording design explicitly reflects best-effort fault tolerance bounded by mobile OS realities.

---

## 12. Performance and Resource Budget (`RUNTIME VERIFICATION REQUIRED` for Physical Benchmarks)

Baseline bitrate constants verified from `MediaCodecEncoder.kt`: `360p = 500 kbps` (`3.75 MB/min`), `480p = 1.0 Mbps` (`7.5 MB/min`), `720p = 2.0 Mbps` (`15.0 MB/min`), `1080p = 4.0 Mbps` (`30.0 MB/min`).

| Resource Dimension | Budget / Hard Cap | Engineering Rationale & Verification Requirement |
|---|---|---|
| **Max Local Temporary Recording Spool** | **`min(512 MB, 10% of available app storage)`**; hard disk **free-space floor `>= 1,024 MB` (`1.0 GB`)** checked via `StatFs` | Yields **~17 min** offline cushion at 1080p (`4 Mbps`), **~34 min** at 720p (`2 Mbps`), **~68 min** at 480p without threatening Android OS stability or Storage files. **`APPROVED DESIGN`** |
| **Max Pending Upload Bytes Queued** | **`<= 512 MB`** total across device spool; max **1–2 concurrent upload PUTs** | Strictly bounded by spool disk limit; prevents unbounded upload backlog and cellular modem overheating. **`APPROVED DESIGN`** |
| **Bounded In-Memory Frame Queue** | **`60` encoded access units max (`~2–4s` at `15–30 fps`), hard byte ceiling `<= 4 MB` JVM/native heap** | Prevents OOM and avoids crossing `ResourceProtectionMonitor.PROCESS_HEAP_WARNING_RATIO (0.85)`. Drops frames up to next IDR if disk stalls; **never** slows `MediaCodec` or WebRTC peers. **`APPROVED DESIGN`** |
| **Encoding CPU / Duplicate Encode Avoidance** | **Zero second `MediaCodec` instance.** Reuses existing H.264 stream (`MediaCodecEncoder` single encoder). Est. mux/AES-GCM/SHA-256 CPU overhead `< 5%` of 1 core. | Duplicate encoding would roughly double SoC encoder/GPU power and force early `THERMAL_CRITICAL` shutdown. Requires physical device profiling in Phase 28. **`APPROVED DESIGN` / `RUNTIME VERIFICATION REQUIRED`** |
| **Sequential Disk Write Throughput** | `0.06 MB/s` (360p) to `0.50 MB/s` (1080p) sustained; max **`<= 12 MB`** single segment write burst (`10s @ 1080p` VBR spike) | Well within eMMC/UFS sequential write speeds (`> 50 MB/s`); buffered 64 KB chunks limit syscall overhead. **`RUNTIME VERIFICATION REQUIRED`** |
| **Network Upload Bandwidth & Concurrency** | Sustained average matches stream bitrate (`0.5–4.0 Mbps`); catch-up pacing capped (`e.g. max 1.5x stream bitrate` or `<= 8 Mbps` burst, `1` active PUT while WebRTC viewer connected) | Preserves uplink headroom for WebRTC live viewing and avoids choking residential Wi-Fi uploads during catch-up after disconnect. **`APPROVED DESIGN`** |
| **Camera Frame-Rate Impact** | **`0 fps` impact target** on Camera2 preview/encoder loop (`ZdexCameraBackground`) | `CompositeEncodedVideoSink` enqueues shallow immutable packet reference on bounded non-blocking queue without touching `CameraCaptureSession` thread. **`RUNTIME VERIFICATION REQUIRED`** |
| **Thermal & Battery Behavior** | Integrated with `ResourceProtectionMonitor`: `THERMAL_MODERATE/SEVERE` throttles background catch-up uploads or caps resolution bitrate; `THERMAL_CRITICAL` seals active segment safely and stops capture gracefully before teardown. | Charging-state / metered-cellular upload policy (`Wi-Fi only` toggle vs `Wi-Fi + Cellular`) marked as `OPEN DECISION`. **`APPROVED DESIGN` / `OPEN DECISION`** |
| **Concurrent Live Viewers + Recording** | Supports **up to 5 concurrent WebRTC viewers** (`CameraMediaSessionCoordinator.maxActiveSessions = 5`) + **1 active recording pipeline** simultaneously from single Camera2/encoder pipeline. | Must be stress-tested concurrently for 30+ minutes on mid-tier Android hardware. **`RUNTIME VERIFICATION REQUIRED`** |
| **Network Recovery Catch-Up Time** | At `10 Mbps` Wi-Fi uplink draining full `512 MB` spool (`~4.1 Gbit`): `~7–10 minutes` paced drain while live segments continue uploading sequentially. | Paced scheduler prioritizes newest or oldest consistently (`FIFO chronological timeline continuity` recommended). **`RUNTIME VERIFICATION REQUIRED`** |

---

## 13. Deployment and Operational Dependencies

Implementing Phases 24.2+ requires provisioning infrastructure and runtime dependencies not currently present in the workspace:

1. **Cloud Object Storage Bucket Provisioning (`OPEN DECISION` / Ops Prerequisite):**  
   Provision private Cloudflare R2 (recommended for zero egress) or AWS S3 bucket with: Public Access Blocked, `AbortIncompleteMultipartUpload` lifecycle rule (`1 day`), CORS policy scoped strictly to configured ZdexCloud frontend dashboard origins for `GET`/`HEAD` video range playback, and scoped backend IAM credential (`s3:PutObject`, `s3:GetObject`, `s3:HeadObject`, `s3:DeleteObject`, `s3:AbortMultipartUpload`).
2. **Backend Dependencies (`DEFERRED IMPLEMENTATION`):**  
   Install S3-compatible client & presigner (`@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`) in `main website/Backend/package.json`; add validated recording object-storage env vars (`RECORDING_STORAGE_PROVIDER`, `RECORDING_STORAGE_BUCKET`, `RECORDING_STORAGE_REGION`, `RECORDING_STORAGE_ENDPOINT`, `RECORDING_PRESIGN_PUT_TTL_SEC`, `RECORDING_PRESIGN_GET_TTL_SEC`) in `main website/Backend/src/config/env.ts` & `.env.render.example`.
3. **Database Schema Migrations (`DEFERRED IMPLEMENTATION`):**  
   Add `EntitlementCode` (`CAMERA_RECORDING`, `CAMERA_RECORDING_STORAGE_BYTES`, `CAMERA_RECORDING_RETENTION_DAYS`, `CAMERA_MAX_RECORDING_CAMERAS`), `CameraUsageCategory` extensions, `CameraAuditEventType` additions, and the 6 recording entities in `main website/Backend/prisma/schema.prisma` with StackCP MySQL migration coordination.
4. **Separate Billing Plans (`DEFERRED IMPLEMENTATION`):**  
   Create formal `ProductType.CAMERA` / `ProductType.UNIFIED_PRO` plans in `PlanService` / Razorpay checkout so customers can opt into paid Camera + Recording tiers cleanly without altering Storage subscriptions.
5. **Android Kotlin & Flutter Updates (`DEFERRED IMPLEMENTATION`):**  
   Upgrade `CameraCaptureEngine.encodedVideoSink` to `CompositeEncodedVideoSink`, build `RecordingSpoolManager` (Android `noBackupFilesDir`, `StatFs`, `AndroidKeyStore`-wrapped AES-256-GCM spool), `ZdexRecordingMuxer`, and `RecordingUploadCoordinator` (`WorkManager`/OkHttp presigned PUT without leaking `OkHttp` query tokens in logs).
6. **Observability & Worker Registration (`DEFERRED IMPLEMENTATION`):**  
   Register `RecordingRetentionWorker` and stale `RESERVED` upload-reclaim sweep inside `main website/Backend/src/server.ts` graceful shutdown flow (respecting existing 15s shutdown cap) plus Prometheus/JSON health metrics matching `camera_reconciliation_worker.ts`.

---

## 14. Known Risks and Unresolved Decisions

| ID | Decision / Risk | Status | Trade-Off Summary & Action Needed Before Phase 24.2 |
|---|---|---|---|
| **OD-1** | Object Storage Vendor (`Cloudflare R2` vs `AWS S3` vs other S3-compatible) | **`OPEN DECISION`** | R2 eliminates viewer playback egress fees (`$0/GB` vs S3 `$0.09/GB`), strongly protecting subscription unit economics; requires ops/account selection and endpoint credentials. |
| **OD-2** | Segment Container Muxer Implementation (`MediaMuxer` per-segment MP4 vs pure-Kotlin fMP4 / `MediaMuxer` API quirks) | **`OPEN DECISION` / `RUNTIME VERIFICATION REQUIRED`** | Standalone 10s fast-start `.mp4` files play universally in HTML5 `<video>` + MSE; true fMP4 enables single-session HLS/DASH `EXT-X-MAP` seamless stitching. Test across Android API 26–35 devices in Phase 24.2 prototype. |
| **OD-3** | Segment Duration (`6s` vs `10s`, both aligned to `2s` IDR) | **`OPEN DECISION`** | `6s` reduces max uncommitted data loss on crash and playback start delay; `10s` cuts Backend presign/finalize API calls and S3 Class-A PUT costs by **40%**. Recommended default: **`10s`**. |
| **OD-4** | Behavior When Cloud Recording Quota Reaches 100% (`STOP_RECORDING` vs opt-in FIFO Cloud Auto-Overwrite) | **`OPEN DECISION`** | Stopping new recordings is predictable and audit-safe; FIFO auto-overwrite risk silently erasing user evidence unless explicitly opted in per camera. |
| **OD-5** | Optional Zero-Knowledge Client-Side E2EE Tier | **`OPEN DECISION` / `DEFERRED IMPLEMENTATION`** | Server SSE-KMS + local AndroidKeyStore encryption supports seamless browser playback and account recovery; true user-held keys require custom JS MSE/WebCodecs decryption and irreversible key-loss risk acceptance. |
| **OD-6** | Metered Cellular Upload Policy (`Wi-Fi Only` default vs `Cellular Allowed` toggle) | **`OPEN DECISION`** | Uploading 1080p (`~1.8 GB/hr`) over cellular silently depletes user mobile data plans; default policy + per-camera UI preference needed before upload coordinator launch. |
| **OD-7** | Soft-Delete Recovery Window (`0-day immediate purge` vs `7-day trash`) | **`OPEN DECISION`** | Trash window helps accidental deletion recovery but requires quota billing rules while items sit in soft-delete. |
| **RISK-1** | Continuous Background Kill by OEM Android Battery Optimizers | **Architectural Risk (`RUNTIME VERIFICATION REQUIRED`)** | Foreground service (`PlatformSupervisorService`) mitigates but OEMs (Xiaomi/Samsung/Vivo) still kill aggressive wake locks; UI/docs must communicate best-effort continuity honestly. |
| **RISK-2** | Audio Track (`AAC`) Synchronization Drift in Future Audio Expansion | **Deferred Risk (`DEFERRED IMPLEMENTATION`)** | V1 has `audioEnabled = false` everywhere (`CameraInstance`, `MediaCodecEncoder`, `camera_webrtc_architecture.ts`). When future audio ships, A/V PTS alignment in muxer requires explicit audio PTS master clock testing. |

---

## 15. Subsequent Phase 24 Batch Implementation Dependencies

Recommended dependency sequence built directly on this Phase 24.1 ADR:

- **Phase 24.2 — Recording Infrastructure, Schema & Quota Foundation:** Provision private S3/R2 bucket + env config (`env.ts`), finalize `OPEN DECISION`s `OD-1`..`OD-7`, migrate Prisma models (`CameraRecordingSession`, `CameraRecordingSegment`, `RecordingStorageObject`, `RecordingUploadAttempt`, `RecordingRetentionPolicy`, `RecordingUsageLedger`, `UserRecordingQuotaState`), expand `EntitlementCode`, `CameraUsageCategory`, `CameraAuditEventType`.
- **Phase 24.3 — Android Multi-Sink Media Fan-Out & Local Encrypted Spool/Muxer:** Implement `CompositeEncodedVideoSink` on `CameraCaptureEngine`, `BoundedH264FrameQueue(60)` recording sink, keyframe-aligned `fMP4`/MP4 muxer thread, `AndroidKeyStore`-encrypted `noBackupFilesDir` spool + `StatFs` cap (`512 MB` / `1.0 GB` floor). **Prerequisite:** Zero WebRTC/Camera2 regressions.
- **Phase 24.4 — Authenticated Presigned Upload, Finalization & Orphan Reconciliation:** Backend presign/finalize/complete device routes (`HEAD Object` validation, `FOR UPDATE` quota ledger), Android `RecordingUploadCoordinator` + local post-ACK purge, Backend stale reservation sweep.
- **Phase 24.5 — Recording Playback, History UI & Customer Management:** Authenticated clip timeline & presigned `GET`/MSE playback in ZdexCloud Camera Dashboard (replacing `Disabled in V1` only when backed by real DB/object state), delete & retention configuration UI, audit events.
- **Phase 24.6 — Retention Worker, Motion/Schedule Triggers & Quota Billing Integration:** `RecordingRetentionWorker`, scheduled/motion capture triggers (separate from WebRTC viewer pipeline), Camera recording subscription plan catalog in `PlanService`, and quota notifications.
- **Phase 28 — Consolidated Verification:** End-to-end runtime benchmarking across thermal/network-handoff/concurrent WebRTC + recording + Storage isolation suites.

---

## 16. Explicit Confirmation of Non-Implementation

In strict compliance with Phase 24.1 boundaries:

- **NO** recording start/stop APIs, recording schedules, media segmenters, cloud uploaders, playback endpoints, download endpoints, motion detectors, retention workers, billing checkouts, or Prisma database migrations were created or modified.
- **NO** existing WebRTC signaling/transport, Camera2 capture, `MediaCodecEncoder`, ZdexCloud Storage (`LocalServerEngine`, `/tunnel`, `gateway_service.ts`), or `PlatformSupervisorService` behavior was modified.
- **NO** placeholder recording lists, simulated recording telemetry, or UI claims implying recording availability were created (`main website/Frontend/js/camera-details.js:493` continues to accurately report `'Disabled in V1'` when `recordingEnabled` is `false`, and `DEFAULT_FREE_CAMERA_ENTITLEMENTS.recordingEnabled` remains `false`).

---

## 17. Test Execution Status

`NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28`
