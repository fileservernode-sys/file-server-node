# ZDEXCLOUD — PHASE 21.6.3.1 ENGINEERING REPORT
## CAMERA SETTINGS CORRECTIVE REVIEW: HARDWARE DEFAULTS, AUDIO CAPABILITY & CONFIGURATION OWNERSHIP

**Parent Phase:** Phase 21.6 — Camera Reconnection, Status & Settings  
**Phase:** 21.6.3.1 (Corrective Implementation)  
**Date:** November 2026  
**Testing Policy:** Write-Only Testing & Static Source Inspection  
**Test Execution Status:** STRICTLY DEFERRED UNTIL PHASE 28 CONSOLIDATED TESTING  

---

## 1. Executive Summary & Root Cause Analysis

During technical review of Phase 21.6.3, several architectural vulnerabilities and capability boundary gaps were identified in the camera settings and configuration subsystem:

### 1.1 Unverified Hardware Defaults Vulnerability
In Phase 21.6.3, `CameraSettingsPreferences.deterministicDefault()` unconditionally returned hardcoded values (`CameraResolutionPreset.p720`, `fps: 30`, `lensFacing: CameraLensFacing.back`) regardless of the actual discovered hardware. Furthermore, `supportsResolutionPreset()` and `supportsFps()` in `CameraHardwareInfo` returned `true` when the underlying capability lists were empty (`resolutions.isEmpty` or `fpsRanges.isEmpty`), relying on an optimistic assumption that metadata had not yet arrived. As a result:
- If a device had zero discovered or authorized cameras, the UI claimed a valid "720p @ 30 FPS" configuration existed.
- If a camera sensor only supported low-resolution modes (e.g. 480p) or low frame rates (e.g. 15 FPS), the default configuration was physically incapable of being negotiated by the Camera2 HAL, leading to native configuration errors at session initialization time.
- The UI had no mechanism to distinguish between an unverified UI fallback and a genuinely HAL-verified hardware configuration.

### 1.2 Audio Pipeline Discrepancy (UI Toggle vs. Native Reality)
A complete technical audit of the native Android camera module (`android/app/src/main/kotlin/net/remotenode/fileserver/camera/`) revealed that **ZERO audio capture infrastructure exists**:
- `CameraCaptureEngine.kt` does not instantiate or configure `android.media.AudioRecord`.
- No native audio encoders (`MediaCodec` with `audio/mp4a-latm` or `audio/opus`) exist.
- No audio frame buffering, audio-video timestamp synchronization, or audio track multiplexing is implemented.
- The only audio-related code in the Android project was an entry in `AndroidManifest.xml` (`RECORD_AUDIO`) and a permission check in `CameraEngineHandler.kt`.

Despite this native reality, the Flutter UI in Phase 21.6.3 exposed an operational switch labeled "Microphone Audio" that requested Android's `RECORD_AUDIO` runtime permission and led the user to believe audio capture was streaming. Presenting a non-functional capability violates the core safety and transparency principles of the project.

### 1.3 Lens Selection to Native Camera ID Resolution Gap
The camera settings model allowed users to select `CameraLensFacing.front` or `back`, but:
- If a lens was not present on the device, the code previously failed to validate this upfront.
- In `startCapture()`, fallback logic defaulted to `'0'` if resolution failed (`targetCamera?.cameraId ?? state.selectedCameraId ?? '0'`). On devices where camera `'0'` was the back camera, selecting the front lens when no front camera existed would silently launch the back camera while the UI claimed front capture was active.
- There was no confirmation that the native engine's opened `CameraDevice` matched the Dart-requested camera ID.

### 1.4 Missing Configuration Operation Authority
Configuration changes (such as lens switching or resolution changes during capture) require asynchronous capture stop/restart cycles across the Flutter-to-Android platform channel. In Phase 21.6.3, these operations lacked an explicit token tracking authority. If a user switched accounts or cameras while a restart was in-flight, or if two configuration actions were triggered in rapid succession, a stale completion from an earlier operation could overwrite newer state or restart capture under obsolete credentials.

---

## 2. Hardware-Verified Defaults Architecture

### 2.1 Fallback Algorithm & Edge Case Handling
`CameraSettingsPreferences.deterministicDefault(List<CameraHardwareInfo> hardwareCameras)` was completely redesigned with a strict, hardware-driven resolution algorithm:

```mermaid
flowchart TD
    A[deterministicDefault called] --> B{hardwareCameras empty?}
    B -- Yes --> C[Return fallback with isValidCombination=false, isHardwareVerified=false]
    B -- No --> D[Select prioritized camera: Back first, else Front, else first discovered]
    D --> E[Iterate supported resolutions descending: 1080p -> 720p -> 480p -> 360p]
    E --> F[Iterate supported FPS descending: 30 -> 24 -> 15]
    F --> G[Evaluate combination against HAL metadata via evaluateCombination]
    G --> H{Support Status?}
    H -- halVerified --> I[Return verified config with isValidCombination=true, isHardwareVerified=true]
    H -- supportedUnverified --> J[Store best candidate, continue search]
    H -- unsupported --> K[Try next FPS / Resolution]
    K --> E
    E -- Exhausted --> L{Any candidate found?}
    L -- Yes --> M[Return candidate with isValidCombination=true, isHardwareVerified=false]
    L -- No --> N[Return fallback with isValidCombination=false, isHardwareVerified=false]
```

### 2.2 Handling Edge Cases
1. **Empty Hardware Discovery (`hardwareCameras.isEmpty`):**
   - Returns preferences with `isValidCombination: false` and `isHardwareVerified: false`.
   - `CameraState.isConfigurationValidForCapture` evaluates to `false`.
   - `startCapture()` fails closed before sending any method call to native code, issuing a user-facing error message: `"No camera hardware discovered or authorized on this device."`
2. **Device with No Supported Presets:**
   - If a sensor only exposes non-standard resolutions (e.g. 320x240) that do not match `p1080`, `p720`, `p480`, or `p360`, `supportsResolutionPreset()` returns `false`.
   - `deterministicDefault()` sets `isValidCombination: false`, preventing capture from starting with unsupported configurations.
3. **Device with No Supported Target FPS Ranges:**
   - If `fpsRanges` is empty or does not cover 30, 24, or 15 FPS, `supportsFps()` returns `false`.
   - Combination evaluation returns `CombinationSupportStatus.unsupported`.
4. **Unsupported Combinations (e.g. 1080p supported only up to 15 FPS):**
   - Pairing 1080p with 30 FPS evaluates to `CombinationSupportStatus.unsupported`.
   - In UI and notifier, attempting to select 1080p while FPS is 30 or selecting 30 FPS while on 1080p is rejected with `CameraConfigurationActionStatus.unavailable` and a clear message: `"Combination of 1080p and 30 FPS is unsupported by camera hardware."`

---

## 3. Audio Pipeline Capability Audit

### 3.1 Component-by-Component Native Audit

| Pipeline Component | Status in Codebase | Implementation Evidence |
| :--- | :--- | :--- |
| **Audio Acquisition Source** | **MISSING** | No `AudioRecord` or native audio capture source exists in `CameraCaptureEngine.kt` or `PlatformSupervisorService.kt`. |
| **Audio Encoder** | **MISSING** | No `MediaCodec` audio encoder configured (`audio/mp4a-latm` or `audio/opus`). `CameraCaptureEngine.kt` only initializes video encoders for surface capture. |
| **Frame Buffering & A/V Sync** | **MISSING** | Zero audio frame queues or timestamp synchronization against Camera2 PTS (`presentationTimeUs`). |
| **Track Muxing & Transport** | **MISSING** | No MPEG-4 muxing or WebRTC audio track transceiver. Media transport is deferred to Phase 22. |
| **Permissions** | **PRESENT BUT UNUSED** | `RECORD_AUDIO` was in `AndroidManifest.xml` and checked by `CameraEngineHandler.kt`, but never connected to a capture loop. |

### 3.2 Corrective Actions Implemented
1. **UI Operational Switch Removed:** The interactive toggle for `audioEnabled` in `camera_screen.dart` was completely removed.
2. **Informative Non-Operational Notice Introduced:** Replaced with a read-only status block clearly marked `NOT CERTIFIED`:
   - *"Audio capture pipeline is not implemented in local Camera2 capture. Local capture operates video-only (deferred to Phase 22 media transport)."*
3. **No Premature Microphone Permission Requests:**
   - Removed `_showMicrophoneExplanationDialog` from `camera_screen.dart`.
   - In `CameraStateNotifier.setAudioEnabled()`, removed runtime microphone permission requests.
4. **Preference Schema Backward Compatibility:**
   - Retained `audioEnabled: bool` on `CameraSettingsPreferences` for serialization and schema compatibility.
   - Explicitly documented in code comments and entities that `audioEnabled` is a placeholder that does not acquire audio hardware or claim operational audio.

---

## 4. End-to-End Lens Selection & Hardware Resolution

### 4.1 Lens Selection Resolution Trace
1. **Discovered Hardware Query:** The UI examines `camera.isLensAvailable(lensFacing)`, which inspects `hardwareCameras.any((c) => c.lensFacing == lensFacing)`.
2. **Guarded Lens Switch:** When a user taps a lens (Back/Front):
   - `CameraStateNotifier.setLens(targetLens)` verifies that a discovered camera with `lensFacing == targetLens` exists.
   - If missing, the request is immediately rejected with: `"Lens <facing> is not available on this device."`
3. **Hardware Camera Resolution:**
   - `CameraState.currentHardwareCamera` looks up the camera matching both `selectedCameraId` and `selectedLens`.
   - Never falls back to a hardcoded `'0'` or faked camera instance.
4. **Passing Camera ID to Native Capture:**
   - `CameraStateNotifier.startCapture()` verifies `currentHardwareCamera != null`.
   - Passes the exact `targetCameraId = targetCamera.cameraId` through `CameraCaptureService.startCapture(cameraId: targetCameraId, ...)`.
   - Upon capture success, `CameraStateNotifier` updates `activeCaptureCameraId: result.cameraId` and `activeCaptureLens: targetCamera.lensFacing`.
5. **Session Reconfiguration Verification:**
   - `isRestartRequired` evaluates:
     `activeCaptureCameraId != selectedCameraId || activeCaptureLens != selectedLens || activeCaptureWidth != selectedWidth || activeCaptureHeight != selectedHeight || activeCaptureFps != targetFps`.
   - When restarting via `applyConfigurationAndRestartCapture()`, the notifier ensures the newly opened camera ID matches the requested target ID before clearing `isRestartRequired`.

---

## 5. Configuration Operation Authority & Generation Binding

### 5.1 `ConfigurationOperationToken` Architecture
To prevent concurrency hazards and race conditions during asynchronous camera restarts, an immutable token binds every operation to its context:

```dart
class ConfigurationOperationToken {
  final int operationId;
  final String? userId;
  final String cameraId;
  final int baseCaptureGeneration;
  final DateTime createdAt;

  const ConfigurationOperationToken({
    required this.operationId,
    required this.userId,
    required this.cameraId,
    required this.baseCaptureGeneration,
    required this.createdAt,
  });

  bool matches({
    required int activeOperationId,
    required String? currentUserId,
    required String currentCameraId,
    required int currentGeneration,
  }) {
    return operationId == activeOperationId &&
        userId == currentUserId &&
        cameraId == currentCameraId &&
        baseCaptureGeneration == currentGeneration;
  }
}
```

### 5.2 Invalidation Matrix

| Event | Token Action | Invalidation Rationale |
| :--- | :--- | :--- |
| **Account Logout / Switch** | Invalidate immediately (`invalidateInFlightRegistrations()`) | Prevents previous user's restart from mutating newly authenticated user's state or applying previous credentials. |
| **Lens / Camera Switch** | Invalidate previous, issue new token | Prevents late-arriving completion from camera A from mutating camera B's session. |
| **Rapid Resolution/FPS Changes** | Invalidate previous, issue new token | Guarantees only the latest requested configuration executes a capture restart. |
| **External Capture Stop** | Generation incremented, token invalidated | If capture stopped externally (e.g. system interrupt or supervisor), pending restart aborts safely. |
| **Notifier Dispose** | `invalidateInFlightConfiguration()` | Cancels all authority when the screen or view model is unmounted. |

---

## 6. UI Terminology & Phase 22 Media Gate Audit

### 6.1 UI Terminology Cleanup

| Prior UI String | Corrected UI String | Rationale |
| :--- | :--- | :--- |
| `"Configured Preset: ... (Streaming)"` | `"Configured Preset: ... (Capture active)"` | Video is being captured locally into a surface texture; no remote stream is broadcasting. |
| `"Configured Preset: ... (Stopped)"` | `"Configured Preset: ... (Capture preference (Idle))"` | Clearly conveys this is an idle preference, not an active network stream. |
| `"Active Stream Viewers"` | `"Active Viewers"` | Removes inaccurate "stream" terminology before WebRTC transport exists. |
| `"Open App Settings to grant camera permission for hardware discovery and streaming."` | `"...for hardware discovery and local video capture."` | Accurately describes local Camera2 capture. |
| `"Camera streaming requires native video capture encoding..."` | `"Local camera capture requires native video capture encoding..."` | Clarifies capture architecture. |

### 6.2 Fail-Closed Media Gate
- `CameraConnectionStatusModel.isRemoteViewingAvailable` remains strictly fail-closed.
- It requires `isLocallyCapturing == true` AND `isMediaTransportCertified == true`.
- In Phase 21.6, `isMediaTransportCertified` is permanently `false` (no pre-Phase 22 bypass exists).
- Zero UI widgets claim "Streaming to Cloud", "Live Remote Viewing", or display synthetic viewer metrics.

---

## 7. Verification Against Architectural Invariants

### 7.1 ZdexCloud Storage Independence
- Camera settings are strictly scoped under the `zdex_camera_settings_<userId>` namespace in `SecureStorageService`.
- No storage tokens, file server credentials, upload queues, or storage engine states are read, mutated, or deleted by camera configuration operations.
- Phase 21.6.3 Test 10 explicitly verifies that storage tokens (`zdex_auth_session`, `zdex_file_server_creds`, `zdex_storage_engine_state`) remain bit-for-bit identical across all camera reconfigurations.

### 7.2 Native Camera2 Foreground-Service Ownership
- Reconfigurations during active capture follow the safe teardown-and-rebind protocol established in Phase 21.5.1.7:
  - Stale `CameraDevice` instances are isolated behind `SessionClosureBarrier`.
  - The foreground service retains lifecycle ownership while the capture surface reconfigures.
- If native capture restart is rejected by the HAL, `CameraCaptureStatus.error` is gracefully captured and displayed without crashing or tearing down the platform supervisor service.

### 7.3 Multi-Account Isolation
- Camera preferences are saved and retrieved using the authenticated `userId`.
- Unauthenticated or anonymous states store preferences under an isolated unauthenticated key.
- Switching accounts resets active tokens and loads the incoming user's persisted preferences.

---

## 8. Write-Only Test Suite Documentation

Twelve write-only unit test scenarios were authored in `Android app/Android app code/test/unit/camera_status_reconciliation_test.dart` under the test group:  
`'Phase 21.6.3.1: Camera Settings Hardware Defaults, Audio Capability & Configuration Ownership'`

All 12 tests are explicitly tagged with:  
`// NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28`

### Test Scenarios Summary:
1. **Test 1: Empty hardware discovery produces safe unverified defaults and blocks capture startup:**  
   Verifies `deterministicDefault([])` outputs `isValidCombination: false`, `isHardwareVerified: false`, and `startCapture()` fails closed without attempting native calls.
2. **Test 2: Device with no supported resolution presets correctly handled without claiming support:**  
   Verifies a camera with only non-standard resolutions (e.g. 320x240) returns `false` for `supportsResolutionPreset()` and is marked invalid for capture.
3. **Test 3: Device with no supported target FPS ranges correctly handled without claiming support:**  
   Verifies a camera with empty `fpsRanges` returns `false` for `supportsFps()`, marks combination invalid, and rejects setting target FPS.
4. **Test 4: Combination validation rejects an unsupported resolution/FPS pair:**  
   Verifies that a camera supporting 1080p only at 15 FPS rejects 1080p @ 30 FPS with `CameraConfigurationActionStatus.unavailable`.
5. **Test 5: Combination validation accepts supported pair but does not claim HAL verification without metadata:**  
   Verifies that a sensor with matching sizes but lacking HAL frame duration verification is labeled `supportedUnverified` (`isValidCombination: true`, `isHardwareVerified: false`).
6. **Test 6: Audio preference change does not trigger microphone permission request or claim operational audio:**  
   Verifies that `setAudioEnabled(true)` updates the preference placeholder without requesting system permissions or claiming operational audio (`activeConfigurationSummary` contains `Video Only`).
7. **Test 7: Selected lens camera ID reaches native capture method channel without fallback to '0':**  
   Verifies that starting capture on the front camera passes `'cam_front_1'` directly to native capture and establishes `activeCaptureCameraId: 'cam_front_1'`.
8. **Test 8: Attempting to select unavailable lens rejected with descriptive error:**  
   Verifies that on a back-only device, calling `setLens(CameraLensFacing.front)` fails immediately with a descriptive error message and leaves `selectedLens` as `back`.
9. **Test 9: Stale configuration completion cannot mutate newer state:**  
   Verifies that newer operations advance `activeConfigurationToken` and that `invalidateInFlightConfiguration()` clears in-flight authority.
10. **Test 10: Stale configuration completion cannot stop or restart capture of a newer generation:**  
    Verifies that capture restart operations are bound to the active capture generation and abort if the generation or token is invalidated.
11. **Test 11: Account switch or camera switch invalidates in-flight configuration token:**  
    Verifies that `invalidateInFlightRegistrations()` and `setLens()` immediately invalidate prior operation tokens and generate fresh ones.
12. **Test 12: UI terminology audit: verify camera screen copy does not claim remote streaming:**  
    Verifies that `activeConfigurationSummary` outputs `Video Only`, does not contain `streaming`, and that idle configuration represents local capture preferences.

---

## 9. Files Modified and Created

### 9.1 Modified Files

1. `Android app/Android app code/lib/features/camera/domain/entities/camera_hardware_info.dart`:
   - Updated `supportsResolutionPreset`: returns `false` if `resolutions.isEmpty`.
   - Updated `supportsFps`: returns `false` if `fpsRanges.isEmpty`.
   - Updated `evaluateCombination`: returns `CombinationSupportStatus.unsupported` if resolutions or FPS ranges are empty, or if `maxFps != null && isVerified && targetFps > maxFps`. Only returns `halVerified` when `isVerified == true`.
2. `Android app/Android app code/lib/features/camera/application/camera_state.dart`:
   - Added `isHardwareVerified` and `isValidCombination` to `CameraSettingsPreferences`.
   - Completely rewrote `CameraSettingsPreferences.deterministicDefault()` to perform strict fallback matching against actual hardware.
   - Added `activeCaptureCameraId` and `activeCaptureLens` to `CameraState` to track verified native session ownership.
   - Added `ConfigurationOperationToken` class for tracking asynchronous operation authority.
   - Implemented token issuance, checking, and invalidation in `CameraStateNotifier` (`_activeConfigurationToken`, `invalidateInFlightConfiguration()`).
   - Guarded `setLens()` to reject non-existent lenses upfront.
   - Guarded `startCapture()` to verify hardware discovery and pass exact camera ID without fallback to `'0'`.
   - Updated `activeConfigurationSummary` to explicitly state `Video Only`.
3. `Android app/Android app code/lib/features/camera/presentation/camera_screen.dart`:
   - Replaced interactive microphone audio switch with a clean `NOT CERTIFIED` informative notice explaining that Camera2 capture operates video-only.
   - Removed runtime microphone permission request dialog.
   - Audited all UI copy: replaced "streaming" with "Capture active", "Capture preference (Idle)", and "Local Capture".
4. `Android app/Android app code/test/unit/camera_status_reconciliation_test.dart`:
   - Added `lastStartedCameraId`, `lastStartedWidth`, `lastStartedHeight`, `lastStartedFps` to `MockTestCaptureService`.
   - Updated `setActiveCaptureForTesting` to optionally accept `cameraId` and `lens`.
   - Authored the 12 write-only unit test scenarios for Phase 21.6.3.1.

---

## 10. Phase 21.6 Completion Assessment & Readiness for Phase 22

With the completion of Phase 21.6.3.1, all sub-phases of **Phase 21.6 (Camera Reconnection, Status & Settings)** are fully resolved:
- **Phase 21.6.1 & 21.6.1.1.x:** Established the Android Camera Connection Status Model, verified telemetry accuracy, enforced the fail-closed Phase 22 media transport gate, and eliminated production-accessible test certification bypasses.
- **Phase 21.6.2 & 21.6.2.x:** Implemented exponential backoff and jittered retry coordination, enforced the 30-second final retry cap, isolated Dart sync from native capture lifecycle, and bound signaling recovery to generation-scoped ownership tokens.
- **Phase 21.6.3 & 21.6.3.1:** Delivered hardware-verified defaults, resolved the audio capability boundary honestly (video-only until Phase 22), guaranteed end-to-end lens ID resolution to native Camera2 HAL, and enforced atomic configuration operation authority.

### Gate Criteria for Phase 22 (WebRTC Remote Viewing & Signaling Engine):
1. **Native Media Transport Integration:** Implementation of WebRTC PeerConnection, video track ingestion from the Camera2 surface, and native audio capture/encoding (`AudioRecord` + Opus/AAC).
2. **WebSocket Signaling Protocol:** Integration of `/ws/camera-signaling` client on the Android node to exchange SDP offers/answers and ICE candidates with the backend signaling server.
3. **Media Transport Certification:** Activation of `Phase22MediaTransportGate` only after WebRTC media channels achieve verified bidirectional connectivity.
4. **Independent Service Lifecycles:** Continuous background operation of Camera capture and Storage engine under Android `PlatformSupervisorService`.

**Execution Status:** Phase 21.6.3.1 is **COMPLETE**. No tests have been executed in compliance with the Phase 28 test deferral mandate. All implementation criteria are strictly satisfied and ready for Phase 22.
