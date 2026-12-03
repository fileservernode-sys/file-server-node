# ZDEXCLOUD — PHASE 21.6.1 IMPLEMENTATION REPORT
## ANDROID CAMERA CONNECTION STATUS MODEL & RECONCILIATION FOUNDATION

**Parent Phase:** Phase 21 — Android Camera Server  
**Phase:** 21.6 — Camera Reconnection, Status & Settings  
**Batch:** 21.6.1  
**Execution Mode:** Focused Implementation  
**Testing Policy:** Write-Only Testing & Static Source Inspection  
**Test Execution Status:** **STRICTLY PROHIBITED — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28**

---

### 1. Exact Files Changed

#### New Domain Models & Services
1. `Android app/Android app code/lib/features/camera/domain/entities/camera_connection_status.dart`
   - Defines orthogonal, decoupled status enums: `LocalCaptureState`, `DeviceRegistrationState`, `SignalingConnectionState`, and `BackendCameraStatus`.
   - Defines immutable `CameraConnectionStatusModel` with strict separation of hardware capture, registration, signaling, and remote availability.
   - Enforces the Truthful Status Invariant: remote viewing is never reported as available solely because Camera2 local capture is running.

2. `Android app/Android app code/lib/features/camera/domain/services/camera_status_reconciliation_service.dart`
   - Defines `CameraReconciliationResult` and abstract `CameraStatusReconciliationService`.
   - Implements `HttpCameraStatusReconciliationService` targeting the authoritative backend route `GET /api/v1/cameras/:cameraId/status`.
   - Distinguishes network failures, 401/403 auth expirations, 404 missing instances, and 500 server errors.
   - Guarantees network failures never mutate local capture or fabricate `OFFLINE`/`STOPPED` states; sets `isStale = true`.
   - Provides `MockCameraStatusReconciliationService` for deterministic unit testing.

#### Modified Application & Presentation Components
3. `Android app/Android app code/lib/features/camera/application/camera_providers.dart`
   - Registered `cameraStatusReconciliationServiceProvider` providing `HttpCameraStatusReconciliationService`.

4. `Android app/Android app code/lib/features/camera/application/camera_state.dart`
   - Integrated `CameraConnectionStatusModel connectionStatus` into `CameraState` and `copyWith`.
   - Added convenience accessors: `isLocallyCapturing`, `isRemoteViewingAvailable`, `isStatusStale`, `lastReconciledAt`, and `compositeStatusLabel`.
   - Injected `CameraStatusReconciliationService` into `CameraStateNotifier` with monotonic `_reconciliationGeneration` tracking.
   - Implemented `reconcileStatus({required String sessionToken, String? forcedCameraId})` with stale response rejection, out-of-order response discard, and generation fencing.
   - Updated `initRegistrationState`, `clearCameraRegistration`, `registerCamera`, `startCapture`, `stopCapture`, and `syncCaptureState` to maintain decoupled status consistency.
   - Wired `cameraStateProvider` with reconciliation service injection and account-switch invalidation.

5. `Android app/Android app code/lib/features/camera/presentation/widgets/camera_status_badge.dart`
   - Upgraded `CameraStatusBadge` to accept `CameraConnectionStatusModel`.
   - Renders honest badges: `LOCAL PREVIEW ONLY`, `STATUS STALE`, `LIVE STREAMING`, `ONLINE (STANDBY)`, `OFFLINE`, `NOT CONFIGURED`, and `ERROR`.

6. `Android app/Android app code/lib/features/camera/presentation/camera_screen.dart`
   - Integrated `CameraStatusBadge(connectionStatus: camera.connectionStatus, status: camera.status)` in the header.
   - Added reactive status reconciliation trigger on authenticated resume / mount in `_checkPermissionsSafely()`.
   - Added visual Stale Warning Banner with retry trigger when network refresh fails.
   - Added separated "Camera2 Pipeline" and "Backend Status" cards with refresh indicators under "Camera Information".

#### New Write-Only Tests
7. `Android app/Android app code/test/unit/camera_status_reconciliation_test.dart`
   - Contains 11 comprehensive unit test scenarios verifying decoupling, generation safety, network error preservation, account switching, and storage isolation.
   - Explicitly marked: **NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28**.

---

### 2. Existing Status Architecture Discovered Before Implementation

An audit of the existing codebase prior to Phase 21.6.1 revealed:
1. **Camera State Conflation (`camera_state.dart`):**
   - The application previously tracked `CameraLifecycleStatus` (`notConfigured`, `offline`, `connecting`, `online`, `streaming`, `reconnecting`, `error`) and `CameraCaptureStatus` (`idle`, `opening`, `configuring`, `capturing`, `error`).
   - The boolean getter `isOnline` evaluated `status == CameraLifecycleStatus.online || status == CameraLifecycleStatus.streaming`.
   - `displayViewersCount` evaluated `!isStreaming ? 'Not Connected' : '$activeViewersCount Connected'`.
   - When Camera2 capture started locally, there was no separate representation to indicate that local preview was running while backend status was still `OFFLINE` or signaling was `DISCONNECTED`.
2. **Missing Authoritative Reconciliation:**
   - The application lacked an Android-side HTTP service to query `GET /api/v1/cameras/:cameraId/status`.
   - Status updates relied primarily on local state updates during registration, without reconciling server-persisted session counts, viewer counts, or heartbeat freshness.
3. **Signaling State Status:**
   - The signaling gateway `/ws/camera-signaling` was referenced as a placeholder (`/ws/camera-signaling (Phase 21.6)`), but no signaling connection model existed to distinguish WebSocket connection state from capture state.
4. **Decoupled Architecture Foundations from Phase 21.4/21.5:**
   - Phase 21.4 established local Camera2 capture via `PlatformCameraCaptureService`.
   - Phase 21.5.1 established service-owned capture in `PlatformSupervisorService` with independent Flutter texture detachment.
   - Storage service instances and credentials were completely isolated under `CameraStorageLock` and distinct SecureStorage keys (`_keyCameraDeviceId`, `_keyCameraInstanceId`, etc.).

---

### 3. Actual Backend Contracts Reused (With Source Locations)

No backend APIs, database schemas, or contracts were created or altered. All implementations reused authoritative existing backend routes:

1. **Camera Status Route (`main website/Backend/src/routes/camera.ts:548-580`):**
   - **Endpoint:** `GET /api/v1/cameras/:cameraId/status`
   - **Auth:** Bearer User `sessionToken` (`authorization: Bearer <token>`).
   - **Service Implementation:** `main website/Backend/src/services/camera_service.ts:474-515` (`CameraService.getCameraStatus`).
   - **Payload Returned:**
     ```json
     {
       "success": true,
       "data": {
         "cameraId": "string",
         "status": "OFFLINE" | "CONNECTING" | "ONLINE" | "STREAMING" | "RECONNECTING" | "ERROR",
         "lastSeenAt": "ISO-8601 string | null",
         "startedAt": "ISO-8601 string | null",
         "stoppedAt": "ISO-8601 string | null",
         "hasActiveSessions": true | false,
         "activeViewerCount": 0,
         "isHeartbeatStale": true | false,
         "heartbeatTimeoutMs": 30000,
         "pendingCommand": null | object,
         "lastCommandResolution": null | object,
         "updatedAt": "ISO-8601 string"
       }
     }
     ```
2. **Backend Status Enum (`main website/Backend/prisma/schema.prisma:145-152`):**
   - `enum CameraStatus`: `OFFLINE`, `CONNECTING`, `ONLINE`, `STREAMING`, `RECONNECTING`, `ERROR`.
   - `enum CameraEndpointStatus`: `INACTIVE`, `READY`, `CONNECTED`, `FAILED`, `REVOKED`.
3. **Camera Device Registration & Heartbeat Routes (Audited):**
   - `POST /api/v1/cameras/:cameraId/heartbeat` (`main website/Backend/src/routes/camera.ts:375-470`): device-credential background reporting.
   - `POST /api/v1/cameras` (`main website/Backend/src/routes/camera.ts:125-180`): camera registration.
   - WebSocket Signaling Gateway: `/ws/camera-signaling` (verified as the official route in backend architecture; kept in disconnected standby on Android until subsequent batches).

---

### 4. Status Model and State-Transition Descriptions

The new `CameraConnectionStatusModel` decomposes camera connection state into 4 orthogonal dimensions:

```
+-----------------------------------------------------------------------------------+
|                           CameraConnectionStatusModel                             |
+--------------------------+----------------------------+---------------------------+
| 1. Local Capture         | 2. Device Registration     | 3. Signaling Connection   |
|    - stopped             |    - unregistered          |    - disconnected         |
|    - starting            |    - registering           |    - connecting           |
|    - capturing           |    - registered            |    - authenticating       |
|    - degraded            |    - error                 |    - connected            |
|    - error               |                            |    - reconnecting         |
|                          |                            |    - error                |
+--------------------------+----------------------------+---------------------------+
| 4. Backend Camera Status:                                                         |
|    - unknown | offline | connecting | online | streaming | reconnecting |         |
|    - error | stale | notFound                                                     |
+-----------------------------------------------------------------------------------+
| Telemetry: activeViewerCount, activeSessionCount, lastReconciledAt, lastSeenAt    |
+-----------------------------------------------------------------------------------+
```

#### State Transition Rules:
1. **Initial Unconfigured State:**
   - `localCapture = stopped`, `registration = unregistered`, `signaling = disconnected`, `backendStatus = unknown`.
2. **Registration Success:**
   - `registration -> registered`, `backendStatus -> offline` (confirmed not configured for live streaming).
3. **Local Capture Start:**
   - User taps "Start Camera Preview".
   - `localCapture -> starting` -> Camera2 configured -> `localCapture -> capturing`.
   - **Crucial Rule:** `backendStatus` remains whatever backend confirmed (`OFFLINE` / `ONLINE`); `signaling` remains `DISCONNECTED`. The composite label reports `LOCAL PREVIEW ONLY`.
4. **Backend Status Reconciliation:**
   - Emits generation `N+1`, sets `isReconciling = true`.
   - On HTTP 200: updates `backendStatus` (`ONLINE`, `STREAMING`, `OFFLINE`), `activeViewerCount`, `lastReconciledAt`, clears error.
   - On Network Error: sets `backendStatus -> stale`, retains existing confirmed telemetry, records `reconciliationError`. Local capture is completely untouched.
   - On HTTP 401/403: sets `backendStatus -> unknown`, records authorization failure.
   - On HTTP 404: sets `backendStatus -> notFound`, `registration -> unregistered`.
5. **Local Capture Stop:**
   - `localCapture -> stopped`, preview detached. Backend status and registration remain intact.

---

### 5. Local Capture, Backend State, and Signaling-State Separation

The implementation strictly enforces complete separation across all three domains:

1. **Local Capture != Remote Streaming:**
   - A device capturing video via Camera2 to a Flutter `Texture` does **NOT** mean remote viewers can view the camera.
   - `isRemoteViewingAvailable` is defined as:
     ```dart
     bool get isRemoteViewingAvailable =>
         signaling == SignalingConnectionState.connected &&
         backendStatus == BackendCameraStatus.streaming;
     ```
   - If `isLocallyCapturing == true` but backend is `OFFLINE` or signaling is `DISCONNECTED`, `isRemoteViewingAvailable` returns `false`.
   - The UI displays `LOCAL PREVIEW ONLY` with primary blue badge styling instead of `LIVE STREAMING`.
2. **Signaling Connection != Hardware Capture:**
   - Signaling socket connectivity is tracked independently under `SignalingConnectionState`. Signaling can reconnect while capture runs steadily in the background.
3. **Backend-Reported State != Local Capture:**
   - Backend reports whether the cloud database considers the camera active, its viewer count, and heartbeat staleness.
   - A backend status query failure never causes the local capture engine to abort or report itself as stopped.

---

### 6. Request Freshness and Lifecycle-Generation Protection

To prevent asynchronous race conditions and out-of-order network responses:

1. **Monotonic Generation Counter (`_reconciliationGeneration`):**
   - Incremented synchronously whenever a new reconciliation request is initiated.
   - Captured as `final currentGen = _reconciliationGeneration`.
2. **Stale Response Discard Check:**
   - When the HTTP response arrives, the notifier validates:
     ```dart
     if (_reconciliationGeneration != currentGen || state.cameraId != targetCameraId) {
       return; // Discard stale response
     }
     ```
   - If a subsequent request was triggered (e.g. user refreshed rapidly, network latency jitter occurred, or camera was switched), the older response is discarded without mutating state.
3. **Account & Registration Invalidation:**
   - `invalidateInFlightRegistrations()` increments both `_registrationGeneration` and `_reconciliationGeneration`, ensuring in-flight reconciliation returns from prior sessions are dropped immediately.

---

### 7. Account-Switch and Lifecycle Safety

1. **Account Switch Isolation:**
   - When `AuthState` transitions to unauthenticated or to a different `userId`:
     - `notifier.invalidateInFlightRegistrations()` is called synchronously.
     - `_reconciliationGeneration` increments.
     - `clearCameraRegistration()` purges camera credentials from secure storage under `_storageLock`.
     - `connectionStatus` is reset to `const CameraConnectionStatusModel.unconfigured()`.
   - Prevents User A's camera status, viewer count, or camera ID from leaking into User B's session.
2. **App Lifecycle Safety (`AppLifecycleState`):**
   - App pausing, going inactive, or detaching does **NOT** terminate service-owned capture (Phase 21.5 supervisor policy).
   - Upon app resume (`AppLifecycleState.resumed`), `syncCaptureState()` synchronizes with native platform HAL reality, and `_checkPermissionsSafely()` issues a fresh `reconcileStatus()` if authenticated.
   - Informational status query failures never stop or degrade the running Camera2 engine.

---

### 8. Dashboard Changes

1. **Header Status Badge:**
   - Updated `CameraStatusBadge` to receive `connectionStatus: camera.connectionStatus`.
   - Clearly displays:
     - `NOT CONFIGURED` (grey) when unconfigured.
     - `LOCAL PREVIEW ONLY` (blue) when Camera2 is capturing but remote streaming is offline.
     - `OFFLINE` (grey) when registered but idle.
     - `LIVE STREAMING` (emerald green) when signaling is connected and backend confirms streaming.
     - `STATUS STALE` (amber) when status refresh fails.
2. **Stale Warning Banner:**
   - Rendered directly below the header when `camera.connectionStatus.isStale == true`.
   - Informs user that cached backend status is shown and local capture remains active, with a one-tap refresh button.
3. **Dedicated Decoupled Status Cards:**
   - **Camera2 Pipeline Card:** Displays native capture state (`CAPTURING`, `STOPPED`, `STARTING...`) and HAL hardware status.
   - **Backend Status Card:** Displays backend status (`OFFLINE`, `ONLINE`, `STREAMING`, `STALE (RETRYING)`), last sync timestamp, and an interactive refresh button with loading spinner during reconciliation.
   - **Signaling Gateway Card:** Clearly indicates `/ws/camera-signaling - Standby (Phase 21.6)`.
   - **Active Stream Viewers Card:** Displays authoritative viewer count (`0 Viewers (Standby)`), avoiding fabricated telemetry.

---

### 9. Tests Created or Updated

A comprehensive write-only test suite was created in `Android app/Android app code/test/unit/camera_status_reconciliation_test.dart`:

**TEST EXECUTION STATUS:**  
**NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28**

#### Scenarios Verified:
- **Scenario 1:** Local capture state is decoupled from backend server status (Camera2 capturing locally while backend reports OFFLINE; `isLocallyCapturing == true`, `isRemoteViewingAvailable == false`, composite label = `LOCAL PREVIEW ONLY`).
- **Scenario 2:** Signaling connection state is decoupled from local capture state (signaling connected while engine is idle does not claim capturing).
- **Scenario 3:** Network failures during status refresh do NOT fabricate STOPPED or OFFLINE state (marks status as `stale`, preserves active capture).
- **Scenario 4:** Stale responses for older camera IDs do not overwrite newer camera selection.
- **Scenario 5:** Monotonic lifecycle generations discard out-of-order network responses (Generation 1 returning after Generation 2 cannot overwrite Generation 2).
- **Scenario 6:** Account switching immediately invalidates in-flight reconciliations and purges status.
- **Scenario 7:** Missing backend status (HTTP 404) is handled honestly without fabricating viewers or online state.
- **Scenario 8:** Session expiration (HTTP 401/403) handles authorization loss without stopping the local native capture engine.
- **Scenario 9:** Successful reconciliation updates backend status, viewer count, and timestamp truthfully from backend data.
- **Scenario 10:** Remote viewing is NEVER reported as available solely because Camera2 is capturing (requires BOTH connected signaling AND backend streaming).
- **Scenario 11:** Storage engine, server instances, and file server credentials remain completely isolated and unaffected.

---

### 10. Static Inspection Performed and Exact Source Locations

Static source inspection was conducted across all relevant files without executing builds or runtime tests:
- `main website/Backend/src/routes/camera.ts:548-580` (`GET /api/v1/cameras/:cameraId/status` route definition).
- `main website/Backend/src/services/camera_service.ts:474-515` (`CameraService.getCameraStatus` return schema and database queries).
- `main website/Backend/prisma/schema.prisma:145-152` (`CameraStatus` and `CameraEndpointStatus` enums).
- `Android app/Android app code/lib/features/camera/application/camera_state.dart:46-145, 275-325, 540-620, 2040-2135` (`CameraState`, `CameraStateNotifier`, and provider registration).
- `Android app/Android app code/lib/features/camera/domain/entities/camera_connection_status.dart:1-255` (Multi-dimensional status model).
- `Android app/Android app code/lib/features/camera/domain/services/camera_status_reconciliation_service.dart:1-260` (HTTP reconciliation service).
- `Android app/Android app code/lib/features/camera/presentation/widgets/camera_status_badge.dart:1-140` (Decoupled badge renderer).
- `Android app/Android app code/lib/features/camera/presentation/camera_screen.dart:230-360, 595-680` (Dashboard integration).
- `Android app/Android app code/test/unit/camera_status_reconciliation_test.dart:1-400` (Write-only unit tests).

---

### 11. Remaining Limitations and Backend Contract Gaps

1. **Automatic Periodic Polling Deferred to Phase 21.6.2:**
   - In accordance with the prompt scope boundary, continuous background reconciliation loops, exponential backoff retries, and automatic periodic timers were not implemented in this batch. They will be integrated in Phase 21.6.2 alongside automatic reconnection logic.
2. **WebSocket Signaling Standby:**
   - The `/ws/camera-signaling` connection is modeled in `SignalingConnectionState`, but actual WebSocket socket management remains in standby until subsequent batches.
3. **WebRTC Media Transport:**
   - No media transport, TURN/SFU negotiation, or RTP streaming was implemented (strictly reserved for Phase 22).

---

### 12. Explicit Confirmation of Prohibited Commands and Out-of-Scope Work

- **Zero Test Executions:** No test runner, test framework, or test suite was executed.
- **Zero Prohibited Commands:**
  - `flutter test` — NOT RUN
  - `flutter analyze` — NOT RUN
  - `flutter build` — NOT RUN
  - `gradlew` / Gradle tasks — NOT RUN
  - Kotlin compilation — NOT RUN
  - Any compiler, analyzer, or runtime verification — NOT RUN
- **Zero Backend Changes:** No backend files, routes, Prisma schemas, or server logic were touched.
- **Zero Storage Modifications:** Storage engines, file server instances, and file server credentials were left completely untouched.
- **Scope Compliance:** Only Phase 21.6.1 deliverables were implemented. Phase 21.6.2 (automatic reconnection/retry loops) and Phase 22 (WebRTC transport) were strictly deferred.

---
**Status:** PHASE 21.6.1 COMPLETE — AWAITING REVIEW.
