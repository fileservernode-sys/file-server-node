# ZDEXCLOUD — PHASE 21.6.1.1 IMPLEMENTATION REPORT
## REMOTE VIEWING AVAILABILITY GATING, REGISTRATION INTEGRITY & TELEMETRY ACCURACY

**Parent Phase:** Phase 21.6 — Camera Reconnection, Status & Settings  
**Prerequisite:** Phase 21.6.1  
**Batch:** 21.6.1.1  
**Execution Mode:** Focused Corrective Implementation  
**Testing Policy:** Write-Only Testing & Static Source Inspection  
**Test Execution Status:** **STRICTLY PROHIBITED — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28**

---

### 1. Exact Files Changed

#### Modified Domain Models & Services
1. `Android app/Android app code/lib/features/camera/domain/entities/camera_connection_status.dart`
   - Introduced `RemoteMediaTransportState` (`notCertified`, `negotiating`, `connected`, `failed`).
   - Added `RemoteMediaTransportState mediaTransport` gate field defaulting to `notCertified`.
   - Restructured `isRemoteViewingAvailable` to strictly require `isMediaTransportCertified` (Phase 22 gate).
   - Removed invented `activeSessionCount`; replaced with backend-aligned `bool? hasActiveSessions`.
   - Made `activeViewerCount` nullable (`int?`) to preserve unknown/unreconciled state without fabricating zero.
   - Added `DateTime? backendUpdatedAt` to track actual backend record update timestamps.
   - Updated `compositeSummaryLabel`, `displayViewerCount`, and `displaySessionStatus` to ensure honest standby reporting before Phase 22 certification.

2. `Android app/Android app code/lib/features/camera/domain/services/camera_status_reconciliation_service.dart`
   - Audited response mapping to eliminate synthesized session counts.
   - Parsed `hasActiveSessions` strictly as `bool?` directly from `json['data']['hasActiveSessions']`.
   - Preserved `null` for `activeViewerCount` when missing rather than defaulting to `0`.
   - Parsed `backendUpdatedAt` from `json['data']['updatedAt']`.
   - Updated `MockCameraStatusReconciliationService` to match these nullable types.

#### Modified Application & Presentation Components
3. `Android app/Android app code/lib/features/camera/application/camera_state.dart`
   - Fixed HTTP 404 handling in `CameraStateNotifier.reconcileStatus()`: HTTP 404 indicates a missing or unavailable Camera status resource on the backend; it **does not** unregister the device, does not clear `isRegistered`, does not reset `isConfigured`, and does not delete stored credentials or camera IDs.
   - Updated `isStreaming` to strictly check `connectionStatus.isRemoteViewingAvailable`.
   - Aligned `displayViewersCount` with `connectionStatus.displayViewerCount`.
   - Added getters `hasActiveSessions`, `activeViewerCountOrNull`, `backendUpdatedAt`, and `isMediaTransportCertified`.

4. `Android app/Android app code/lib/features/camera/presentation/widgets/camera_status_badge.dart`
   - Updated `CameraStatusBadge` to display `MEDIA TRANSPORT NOT CERTIFIED` instead of `LIVE STREAMING` when backend status is `STREAMING` but media transport is not certified.
   - Displays `RESOURCE NOT FOUND (404)` on HTTP 404.
   - Preserves `LOCAL PREVIEW ONLY` for active Camera2 hardware capture.

5. `Android app/Android app code/lib/features/camera/presentation/camera_screen.dart`
   - Updated "Active Stream Viewers" card to display `camera.displayViewersCount` (`Media Transport Not Certified (Phase 22)`) and `camera.connectionStatus.displaySessionStatus`.
   - Updated "Backend Status" card to show `RESOURCE NOT FOUND (404) • Status resource unavailable • Tap to retry` on 404.
   - Added dedicated "Remote Media Transport Gate" card informing the user that remote live viewing remains gated until Phase 22 media plane verification.

#### Updated Write-Only Tests
6. `Android app/Android app code/test/unit/camera_status_reconciliation_test.dart`
   - Updated to cover all 10 corrective verification scenarios.
   - Explicitly marked: **NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28**.

---

### 2. Remote Media Transport Gating Design

In Phase 21.6.1, `isRemoteViewingAvailable` evaluated:
```dart
// Previous Phase 21.6.1 logic (Flawed)
bool get isRemoteViewingAvailable =>
    signaling == SignalingConnectionState.connected &&
    backendStatus == BackendCameraStatus.streaming;
```
This was identified as insufficient because a WebSocket signaling channel (`/ws/camera-signaling`) is merely a control plane for SDP/ICE negotiation. It provides **zero guarantee** that WebRTC media transport, RTP streams, or ICE candidates are flowing.

#### Phase 21.6.1.1 Corrective Architecture:
We introduced `RemoteMediaTransportState` to represent the physical video delivery plane:
```dart
enum RemoteMediaTransportState {
  notCertified,
  negotiating,
  connected,
  failed;

  bool get isCertified => this == connected;
  bool get isNotCertified => this == notCertified;
}
```
The remote viewing capability getter is now gated by three independent, mandatory conditions:
```dart
bool get isRemoteViewingAvailable =>
    isMediaTransportCertified &&
    signaling == SignalingConnectionState.connected &&
    backendStatus == BackendCameraStatus.streaming;
```

#### Gate Enforcement Rules:
1. `mediaTransport` defaults to `RemoteMediaTransportState.notCertified`.
2. Until Phase 22 implements and certifies WebRTC, TURN/SFU, and RTP pipelines, `isMediaTransportCertified` is unconditionally `false`.
3. Consequently, `isRemoteViewingAvailable` evaluates to `false` in all Pre-Phase 22 executions.
4. When backend status is `STREAMING`, the UI badge displays:
   `MEDIA TRANSPORT NOT CERTIFIED`
   rather than falsely claiming `LIVE STREAMING`.

---

### 3. Proof That Signaling and Backend Status Cannot Independently Enable Remote Viewing

The decoupling logic ensures that neither signaling, backend database status, nor native Camera2 capture can independently or in partial combination enable remote viewing:

| Dimension 1: Local Capture | Dimension 2: Signaling | Dimension 3: Backend Status | Dimension 4: Media Transport | Resulting `isRemoteViewingAvailable` | UI Badge Label |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `capturing` | `disconnected` | `offline` | `notCertified` | **`false`** | `LOCAL PREVIEW ONLY` |
| `stopped` | `connected` | `offline` | `notCertified` | **`false`** | `OFFLINE` |
| `stopped` | `connected` | `streaming` | `notCertified` | **`false`** | `MEDIA TRANSPORT NOT CERTIFIED` |
| `capturing` | `connected` | `streaming` | `notCertified` | **`false`** | `LOCAL PREVIEW ONLY` |
| `stopped` | `disconnected` | `streaming` | `notCertified` | **`false`** | `MEDIA TRANSPORT NOT CERTIFIED` |
| `capturing` | `connected` | `streaming` | `connected` (Phase 22) | **`true`** | `LIVE STREAMING` |

**Invariant Proof:** Since `mediaTransport` is `RemoteMediaTransportState.notCertified`, any Boolean evaluation of `isRemoteViewingAvailable` will evaluate `false && ...`, mathematically guaranteeing that no combination of local capture, WebSocket signaling, or backend status can report remote viewing availability prior to Phase 22.

---

### 4. HTTP 404 Handling Before and After

#### Before (Phase 21.6.1 Flaw):
```dart
// Phase 21.6.1 (Buggy Behavior):
if (result.isNotFound) {
  state = state.copyWith(
    isRegistered: false,                               // INCORRECT: Wipes registration
    isConfigured: false,                               // INCORRECT: Wipes configuration
    connectionStatus: state.connectionStatus.copyWith(
      backendStatus: BackendCameraStatus.notFound,
      registration: DeviceRegistrationState.unregistered, // INCORRECT: Marks unregistered
      reconciliationError: result.errorMessage ?? 'Camera instance not found on backend',
      isReconciling: false,
    ),
  );
  return;
}
```

#### After (Phase 21.6.1.1 Corrected):
```dart
// Phase 21.6.1.1 (Corrected Behavior):
if (result.isNotFound) {
  // REGISTRATION INTEGRITY INVARIANT (Phase 21.6.1.1):
  // HTTP 404 indicates the Camera status resource is missing or unready on backend.
  // It does NOT indicate device registration is missing or revoked.
  // Stored credentials, deviceId, isRegistered, and isConfigured are fully preserved
  // so that retry or refresh remains possible without wiping local state.
  state = state.copyWith(
    connectionStatus: state.connectionStatus.copyWith(
      backendStatus: BackendCameraStatus.notFound,
      reconciliationError:
          result.errorMessage ?? 'Camera status resource not found on backend (HTTP 404)',
      isReconciling: false,
    ),
  );
  return;
}
```

---

### 5. Registration and Credential Preservation Behavior

Under Phase 21.6.1.1:
1. **Device Registration Separation:**
   - Physical device registration and user account ownership are governed by device registration endpoints (`/api/v1/devices/register`) and verified via `verifyCredentialOwnership()`.
   - An HTTP 404 on `GET /api/v1/cameras/:cameraId/status` only indicates that the specific Camera status endpoint could not locate or load the camera record in that query.
   - It **must not** tear down device registration or unbind the camera.
2. **SecureStorage Credential Preservation:**
   - Secure storage keys (`zdex_camera_device_id`, `zdex_camera_instance_id`, `zdex_camera_device_credential`, `zdex_camera_user_id`, `zdex_camera_installation_id`) remain strictly intact under `CameraStorageLock`.
   - Credentials are deleted **only** upon:
     - Explicit user account logout (`clearCameraRegistration()`).
     - Cryptographic credential verification failure across different users (`verifyCredentialOwnership()`).
     - Physical hardware installation ID mismatch.
3. **Local Capture State Preservation:**
   - If Camera2 is currently capturing video to the Flutter `Texture`, an HTTP 404 status response leaves the capture pipeline untouched.
   - The user is presented with a retry option on the Backend Status card (`Status resource unavailable (404) • Tap to retry`).

---

### 6. Telemetry Field Audit (Boolean vs. Numeric Fields)

A static inspection of the backend implementation in `main website/Backend/src/services/camera_service.ts:474-515` confirmed the exact schema of `GET /api/v1/cameras/:cameraId/status`:

```typescript
// Backend Source Contract: CameraService.getCameraStatus
{
  cameraId: string;
  status: CameraStatus;            // 'OFFLINE' | 'CONNECTING' | 'ONLINE' | 'STREAMING' | 'RECONNECTING' | 'ERROR'
  lastSeenAt: Date | null;
  startedAt: Date | null;
  stoppedAt: Date | null;
  hasActiveSessions: boolean;       // BOOLEAN ONLY!
  activeViewerCount: number;        // INTEGER COUNT
  isHeartbeatStale: boolean;
  heartbeatTimeoutMs: number;
  pendingCommand: Record<string, any> | null;
  lastCommandResolution: Record<string, any> | null;
  updatedAt: Date;                  // TIMESTAMP
}
```

#### Field-by-Field Audit & Corrections:
1. **`hasActiveSessions`:**
   - *Previous Error:* Synthesized into an `activeSessionCount` integer by adding `(hasActiveSessions == true ? 1 : 0) + activeSessionCount`.
   - *Correction:* Removed `activeSessionCount`. Stored as `final bool? hasActiveSessions`. Represented as a boolean state (`Active Session (Remote Transport Standby)` vs `No Active Sessions`).
2. **`activeViewerCount`:**
   - *Previous Error:* Defaulted to `0` when unqueried, implying a confirmed zero-viewer state.
   - *Correction:* Changed to `final int? activeViewerCount`. Preserves `null` when unqueried, displaying `Telemetry Unavailable`. When stale, explicitly displays `$activeViewerCount Viewers (Cached)`.
3. **`updatedAt`:**
   - *Previous Error:* Omitted backend record update time; used only client reconciliation timestamp.
   - *Correction:* Added `final DateTime? backendUpdatedAt` populated directly from backend response `data['updatedAt']`.

---

### 7. Dashboard Changes

1. **Header Badge:**
   - Shows `MEDIA TRANSPORT NOT CERTIFIED` (amber) if backend status is `STREAMING`.
   - Shows `RESOURCE NOT FOUND (404)` (amber) if status query returned 404.
   - Shows `LOCAL PREVIEW ONLY` (blue) if Camera2 is capturing locally.
   - Never displays `LIVE STREAMING` before Phase 22.
2. **Active Stream Viewers Card:**
   - Displays `Media Transport Not Certified (Phase 22)` as the primary value.
   - Subtitle displays `Active Session (Remote Transport Standby)` when `hasActiveSessions == true`.
3. **Backend Status Card:**
   - When 404 occurs, displays `RESOURCE NOT FOUND (404)` with subtitle `Status resource unavailable (404) • Tap to retry`.
   - Retains full manual sync / retry capability.
4. **Remote Media Transport Gate Card:**
   - Dedicated card added under Camera Information:
     - Title: `Remote Media Transport Gate`
     - Status: `NOT CERTIFIED (PHASE 22)`
     - Description: `WebRTC media transport is not certified. Remote live viewing remains gated until Phase 22.`

---

### 8. Tests Created or Updated

All 10 scenarios required by Phase 21.6.1.1 were authored in `Android app/Android app code/test/unit/camera_status_reconciliation_test.dart`:

**TEST EXECUTION STATUS:**  
**NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28**

- **Scenario 1:** Signaling connected + backend STREAMING still does not enable remote viewing before Phase 22 certification (`isRemoteViewingAvailable == false`, `isStreaming == false`).
- **Scenario 2:** Local capture + signaling connected still does not prove media transport (`isMediaTransportCertified == false`, badge = `LOCAL PREVIEW ONLY`).
- **Scenario 3:** Backend STREAMING without verified media transport does not display LIVE STREAMING (displays `MEDIA TRANSPORT NOT CERTIFIED`).
- **Scenario 4:** A missing Camera status resource (HTTP 404) does not automatically unregister the device (`isRegistered` remains `true`, registration remains `registered`).
- **Scenario 5:** HTTP 404 does not delete stored Camera credentials or wipe local camera identity (`mockStorage` retains all keys, `cameraId` preserved).
- **Scenario 6:** Authoritative registration response can still update registration state correctly.
- **Scenario 7:** `hasActiveSessions` remains a boolean and is not converted into an authoritative numeric count (`isA<bool>()`).
- **Scenario 8:** Missing telemetry remains unavailable (null) rather than being fabricated as zero (`activeViewerCount == null`, `displaySessionStatus == 'Session Status Unavailable'`).
- **Scenario 9:** Stale viewer counts are visibly distinguished from fresh values (`4 Viewers (Cached)`).
- **Scenario 10:** Storage status, server instances, and file server credentials remain unaffected.

---

### 9. Static Source Inspection and Exact Locations

- `main website/Backend/src/services/camera_service.ts:474-515`: Verified exact `CameraService.getCameraStatus` return contract.
- `Android app/Android app code/lib/features/camera/domain/entities/camera_connection_status.dart:65-155`: Verified `RemoteMediaTransportState` and `isRemoteViewingAvailable` logic.
- `Android app/Android app code/lib/features/camera/domain/services/camera_status_reconciliation_service.dart:10-75, 230-285`: Verified elimination of synthesized `activeSessionCount` and nullable telemetry preservation.
- `Android app/Android app code/lib/features/camera/application/camera_state.dart:280-320, 2195-2270`: Verified HTTP 404 credential/registration preservation and media transport gating.
- `Android app/Android app code/lib/features/camera/presentation/widgets/camera_status_badge.dart:30-75`: Verified honest badge labels without `LIVE STREAMING`.
- `Android app/Android app code/lib/features/camera/presentation/camera_screen.dart:575-715`: Verified telemetry rendering and Phase 22 gate notice.
- `Android app/Android app code/test/unit/camera_status_reconciliation_test.dart:1-420`: Verified 10 unit test scenarios.

---

### 10. Remaining Limitations

1. **Phase 22 Media Transport Required:**
   - WebRTC signaling negotiation, SDP exchange, ICE candidates, and RTP media streaming are not yet implemented. Remote viewing availability will remain strictly `false` until Phase 22 media transport is implemented and certified.
2. **Reconnection & Retry Loop Deferred:**
   - Continuous background retry loops and exponential backoff are deferred to Phase 21.6.2.

---

### 11. Explicit Confirmation of Prohibited Commands and Out-of-Scope Work

- **Zero Test Executions:** No test runner, test framework, or test suite was executed.
- **Zero Prohibited Commands:**
  - `flutter test` — NOT RUN
  - `flutter analyze` — NOT RUN
  - `flutter build` — NOT RUN
  - `gradlew` / Gradle tasks — NOT RUN
  - Kotlin compilation — NOT RUN
  - Any compiler, analyzer, or runtime verification — NOT RUN
- **Zero Backend Changes:** No backend files, routes, Prisma schemas, or server logic were touched.
- **Zero Storage Engine Modifications:** Storage engines, file server instances, and file server credentials were left completely untouched.
- **Scope Compliance:** Only Phase 21.6.1.1 deliverables were implemented.

---
**Status:** PHASE 21.6.1.1 COMPLETE — AWAITING REVIEW.
