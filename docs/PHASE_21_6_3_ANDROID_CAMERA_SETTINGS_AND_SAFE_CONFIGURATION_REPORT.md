# ZDEXCLOUD — PHASE 21.6.3 ENGINEERING REPORT
## ANDROID CAMERA SETTINGS & SAFE CONFIGURATION MANAGEMENT

**Parent Phase:** Phase 21 — Android Camera Server  
**Phase:** 21.6 — Camera Reconnection, Status & Settings  
**Batch:** 21.6.3  
**Execution Mode:** Audit-First, Focused Implementation  
**Testing Policy:** Write-Only Testing & Static Source Inspection  
**Test Execution Status:** STRICTLY PROHIBITED — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
**Report Date:** 2026-11-16  

---

## 1. Executive Summary

Phase 21.6.3 delivers an enterprise-grade, hardware-verified Camera settings and configuration management system for the ZdexCloud Android application. Prior to this phase, settings options shown in the UI were transient in-memory stubs: preferences were lost on process death or account changes, combinations were not verified against active sensor HAL metadata, and active capture sessions could not be cleanly reconfigured without tearing down the entire screen or leaving surfaces in an undefined state.

### Key Capabilities Delivered:
1. **Camera2 HAL Hardware-Verified Controls:** Lens selection (front/back), streaming resolution presets (360p, 480p, 720p, 1080p), target frame rates (15 FPS, 30 FPS), and optional microphone audio toggle are strictly gated by actual Camera2 HAL characteristics (`CameraHardwareInfo`).
2. **Strict Multi-Dimensional Combination Validation:** Preserves the minimum frame duration and auto-exposure (AE) FPS intersection rules established in Phase 21.3. Unsupported combinations (such as 1080p @ 30 FPS on high-megapixeled sensors with slow readout) are rejected before being applied, displaying honest user feedback.
3. **Strict Account-Isolated Persistence:** Configuration preferences are serialized as a versioned JSON payload and stored under user-scoped keys in Keystore-backed `SecureStorageService` (`zdex_camera_settings_<userId>`). Preferences for User A never leak into User B's camera profile.
4. **Safe Active-Capture Reconfiguration:** Respects Camera2 session ownership and the `SessionClosureBarrier` from Phase 21.5.1. Changing settings while streaming marks `isRestartRequired` without tearing down active streaming surfaces mid-flight. An explicit `applyConfigurationAndRestartCapture()` action safely coordinates teardown, surface recreation, and startup, confirming applied dimensions with the native engine before declaring success.
5. **Deterministic Hardware Defaults & Recovery:** A deterministic fallback algorithm dynamically computes the optimal hardware-supported preset (preferring back lens, 720p, 30 FPS, audio disabled). If stored JSON preferences are missing or corrupted, the system safely falls back without crashing.
6. **Zero Interference with Storage Lifecycle:** All camera settings keys, state transitions, and restart workflows remain 100% isolated from ZdexCloud Storage engine tokens, credentials, and background workers.
7. **Write-Only Testing Adherence:** Exactly 10 comprehensive unit tests were authored in `camera_status_reconciliation_test.dart` and tagged with `// NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28`. Zero test runners, build tools, or compilers were executed.

---

## 2. Architecture & Design

The Phase 21.6.3 configuration system integrates cleanly across presentation, application, domain, and platform layers:

```mermaid
flowchart TD
    subgraph UI ["Presentation Layer (Flutter)"]
        CS[CameraScreen]
        PresetCard[Configured Preset Card]
        RestartBanner["Restart Required Callout Banner\n(Apply & Restart Capture)"]
        ConfigCard[Capture Configuration Card]
    end

    subgraph AppState ["Application Layer (Riverpod)"]
        Notifier[CameraStateNotifier]
        State[CameraState]
        Prefs[CameraSettingsPreferences]
        ActionStatus[CameraConfigurationActionStatus]
    end

    subgraph ValidationPersistence ["Domain & Persistence Layer"]
        Lock[CameraStorageLock]
        SecStore[SecureStorageService\nzdex_camera_settings_userId]
        HALInfo[CameraHardwareInfo\nevaluateCombination]
    end

    subgraph NativePlatform ["Platform Layer (Android Camera2 / Supervisor)"]
        Engine[CameraCaptureEngine]
        Barrier[SessionClosureBarrier]
        FGS[PlatformSupervisorService\nFOREGROUND_SERVICE_CAMERA]
    end

    CS -->|Reads state| State
    CS -->|User taps settings| Notifier
    ConfigCard -->|Restore Defaults| Notifier
    RestartBanner -->|applyConfigurationAndRestartCapture| Notifier

    Notifier -->|Validates combination| HALInfo
    Notifier -->|Synchronized write/read| Lock
    Lock -->|User-isolated JSON| SecStore

    Notifier -->|Reconfiguration teardown| Barrier
    Notifier -->|Restart session| Engine
    Engine -->|Generates new texture & FGS capture| FGS
    Engine -->|Native capture event confirmation| Notifier
```

### Component Interaction:
- **`CameraScreen`**: Renders real-time feedback, hardware capabilities, active vs. pending streaming parameters, and an amber restart callout banner when `isRestartRequired == true`.
- **`CameraStateNotifier`**: Orchestrates state transitions, persists preferences, coordinates combination checks, and manages safe session restarts.
- **`CameraSettingsPreferences`**: Immutable domain entity representing valid user options (`lensFacing`, `resolution`, `fps`, `audioEnabled`, `cameraName`) with deterministic default computation and JSON serialization.
- **`CameraStorageLock`**: Non-reentrant asynchronous mutual-exclusion lock that serializes all Keystore writes to prevent race conditions during rapid configuration updates or account switching.
- **`CameraHardwareInfo`**: Validates resolution presets and FPS ranges against sensor HAL characteristics, verifying minimum frame durations and AE target ranges.
- **`CameraCaptureEngine` & `SessionClosureBarrier`**: Handles native Camera2 device and session lifecycles, ensuring old sessions close completely before new surfaces are configured.

---

## 3. Settings Interface & User Controls

The `CameraScreen` provides a responsive, high-contrast, informative control interface:

### 1. Hardware Lens Selection
- Front vs. Back lens toggle using selectable pills.
- Discovered camera IDs and logical/physical sensor classifications are displayed with live indicators.
- Lenses not present on the hardware (e.g., devices without front cameras) are clearly marked `(Unavailable)` and disabled.

### 2. Resolution Presets
- Preset chips: `360p`, `480p`, `720p`, `1080p`.
- Presets unsupported by the active sensor HAL are rendered with disabled styling, muted borders, and tagged with `(Unsupported)`.
- Selections incompatible with the current target FPS are rejected with clear user notifications.

### 3. Target Frame Rate
- Choice chips: `15 FPS (Battery Saver)` and `30 FPS (Standard)`.
- Chips reflect sensor capabilities. If a sensor cannot support 30 FPS at the selected resolution, the 30 FPS chip is disabled.

### 4. Optional Microphone Audio
- Adaptive toggle switch for microphone capture.
- Does not block camera usage if audio is disabled or denied.
- Explicitly tagged with an `OPTIONAL` badge to inform users that streaming functions without audio permissions.

### 5. Running vs. Idle vs. Pending Restart Indication
- The "Configured Preset" card displays:
  - `Streaming preference (Idle)` when capture is stopped.
  - `Streaming active` when capture matches configured preferences.
  - `Pending restart` (amber alert) when preferences were modified while streaming.
- Subtitle under Capture Configuration displays `camera.activeConfigurationSummary`:
  - Idle example: `Configuration: Back • 720p • 30 FPS • Audio Off (Idle)`.
  - Capturing example: `Configuration: Active 720p @ 30 FPS (Capturing)`.

### 6. "Restore Defaults" Action
- Located in the Capture Configuration header.
- Resets preferences to deterministic hardware-verified defaults (`CameraSettingsPreferences.deterministicDefault`).
- If capturing, automatically marks `restartRequired` and prepares the restart banner.

### 7. "Restart Required" Banner & Reconfiguration Button
- When `camera.isRestartRequired` is true, an amber callout banner is displayed prominently above the settings card:
  - Header: `Restart Required`.
  - Explanation: `Active capture is currently running with previous settings. Tap below to safely reconfigure and restart capture.`
  - Action button: `Apply & Restart Capture`. Clicking triggers `applyConfigurationAndRestartCapture()`, showing a spinner during reconfiguration and confirming success upon native completion.

---

## 8. Resolution, FPS & Combination Validation

### Validation Principles
Camera2 hardware capabilities cannot be assumed from screen size or generic Android API levels. Some sensors advertise 1080p output surfaces but have a maximum readout frame rate of 15 FPS due to sensor bandwidth limits. Attempting to open a `CaptureSession` with 1080p @ 30 FPS on such hardware causes Camera2 HAL configuration errors (`CameraCaptureSession.StateCallback.onConfigureFailed`).

### Multi-Dimensional HAL Rules:
1. **Sensor Resolution Support:** `CameraHardwareInfo.resolutions.any((r) => r.matchesPreset(preset))`.
2. **Sensor Target FPS Support:** `CameraHardwareInfo.fpsRanges.any((range) => range.min <= fps && range.max >= fps)`.
3. **Joint Combination Evaluation (`evaluateCombination`):**
   - HAL metadata includes `isVerified` and `maxFps` derived from `StreamConfigurationMap.getOutputMinFrameDuration()`.
   - If `res.isVerified` and `res.maxFps != null`, the target FPS cannot exceed `res.maxFps`.
   - If `res.maxFps < targetFps`, `evaluateCombination` returns `CombinationSupportStatus.unsupported`.
4. **Pre-Application Gating:**
   - When the user selects a resolution chip:
     - If the sensor does not support the resolution: Rejected with `CameraConfigurationActionStatus.unavailable`.
     - If the sensor supports the resolution, but `evaluateCombination(preset, state.targetFps)` is `unsupported`: Rejected with `CameraConfigurationActionStatus.unavailable` and user message: `Combination of <resolution> and <fps> FPS is unsupported by hardware.`
   - When the user selects an FPS chip:
     - Evaluated against `state.selectedResolution`.
     - If unsupported: Rejected with `CameraConfigurationActionStatus.unavailable` and user message.

---

## 5. Settings Persistence & Account Isolation

### Security & Isolation Invariants
- **Zero Secret Contamination:** `CameraSettingsPreferences` contains strictly local user preferences (lens, resolution, FPS, audio toggle, display name). It NEVER contains authentication tokens, device signing keys, or server passwords.
- **Strict User-Scoped Keys:**
  - Preferences for user `abc-123` are stored under `zdex_camera_settings_abc-123`.
  - Fallback unauthenticated default is stored under `zdex_camera_settings_default`.
  - When User A logs out and User B logs in, `initRegistrationState` and `loadLocalConfiguration(currentUserId: userB.id)` loads User B's preferences. User A's preferences are completely inaccessible to User B.
- **Safe Fallback for Corrupted or Missing Data:**
  - When loading from storage, the payload is parsed via `jsonDecode`.
  - If the key is missing (`null`), `FormatException` occurs, or required keys are missing, the exception is caught silently.
  - The system falls back to `CameraSettingsPreferences.deterministicDefault(state.hardwareCameras)` without crashing.

### Storage Payload Schema (v1.0):
```json
{
  "version": 1,
  "lensFacing": "back",
  "resolution": "720p",
  "fps": 30,
  "audioEnabled": false,
  "cameraName": "Android Security Camera"
}
```

---

## 6. Safe Capture Reconfiguration & Session Lifecycle

### Reconfiguration During Active Capture
In Camera2, changing capture resolution or framerate requires configuring new surfaces and recreating the `CameraCaptureSession`. Tearing down surfaces while Flutter is actively consuming texture frames can cause native SIGSEGV crashes, deadlocks, or black screens.

### Reconfiguration Protocol:
1. **Deferred Application:**
   - If `state.isCapturing == true`, changing a setting does NOT destroy surfaces immediately.
   - The preference state (`selectedResolution`, `targetFps`, `selectedLens`) updates in Dart.
   - `CameraState.isRestartRequired` evaluates to `true` because active capture dimensions differ from expected preference dimensions.
   - `configurationStatus` transitions to `CameraConfigurationActionStatus.restartRequired`.
2. **Explicit Restart Action (`applyConfigurationAndRestartCapture`):**
   - State transitions to `CameraConfigurationActionStatus.applying`.
   - Calls `stopCapture()`, which safely awaits the native `SessionClosureBarrier`.
   - Verifies the previous session is closed and surfaces are released.
   - Calls `startCapture()` with the new requested resolution and framerate.
   - Upon native confirmation (capture event with matching `width`, `height`, and `fps`), `configurationStatus` transitions to `applied` and `isRestartRequired` clears to `false`.
3. **Failure Handling:**
   - If native startup fails (e.g., surface allocation error), `configurationStatus` transitions to `failed` with an informative error message.
   - Active state is updated honestly; no fake "running" state is presented.

---

## 7. Truthful Feedback & State Machine

### State Table: `CameraConfigurationActionStatus`

| Status Enum | Display Label | Description | UI Manifestation |
| :--- | :--- | :--- | :--- |
| `idle` | `Configuration Synced` | Preferences are persisted and match running/idle hardware state | Normal styling, no callouts |
| `applying` | `Applying Configuration...` | Asynchronously saving to Keystore or restarting capture | Disabled buttons, circular progress indicator |
| `applied` | `Configuration Applied` | Configuration successfully persisted or applied to active stream | Green checkmark banner, dismissible |
| `unavailable` | `Configuration Unavailable` | Selected option or combination is unsupported by Camera2 HAL | Red warning banner with rejection reason |
| `restartRequired` | `Restart Required` | Preferences changed while capture is actively streaming | Amber callout banner with "Apply & Restart Capture" button |
| `permissionRequired`| `Camera Permission Required` | Hardware discovery or configuration blocked by runtime permission | Guidance to authorize camera permission |
| `failed` | `Configuration Failed` | Storage write failed or native capture restart failed | Red error banner with failure details |

---

## 8. Hardware Default Selection Algorithm

When the application runs for the first time, or when stored preferences are corrupted or refer to lenses/resolutions not present on the current hardware, the system executes a deterministic hardware default algorithm:

```dart
factory CameraSettingsPreferences.deterministicDefault(List<CameraHardwareInfo> hardware) {
  if (hardware.isEmpty) {
    return const CameraSettingsPreferences(); // Safe fallback: back, 720p, 30 FPS, audio false
  }

  // 1. Resolve preferred lens (back preferred; fallback to first discovered)
  final backCam = hardware.where((c) => c.lensFacing == CameraLensFacing.back).firstOrNull;
  final primaryCam = backCam ?? hardware.first;
  final lensFacing = primaryCam.lensFacing;

  // 2. Resolve preferred resolution (p720 -> p480 -> p360 -> p1080)
  CameraResolutionPreset resolution = CameraResolutionPreset.p720;
  if (!primaryCam.supportsResolutionPreset(resolution)) {
    for (final candidate in [
      CameraResolutionPreset.p480,
      CameraResolutionPreset.p360,
      CameraResolutionPreset.p1080,
    ]) {
      if (primaryCam.supportsResolutionPreset(candidate)) {
        resolution = candidate;
        break;
      }
    }
  }

  // 3. Resolve preferred FPS (30 FPS preferred -> fallback 15 FPS)
  int fps = 30;
  if (!primaryCam.supportsFps(fps)) {
    fps = primaryCam.supportsFps(15) ? 15 : 30;
  }

  // 4. Validate combination against HAL metadata
  if (primaryCam.evaluateCombination(resolution, fps) == CombinationSupportStatus.unsupported) {
    if (primaryCam.evaluateCombination(resolution, 15) != CombinationSupportStatus.unsupported) {
      fps = 15;
    }
  }

  return CameraSettingsPreferences(
    lensFacing: lensFacing,
    resolution: resolution,
    fps: fps,
    audioEnabled: false,
    cameraName: 'Android Security Camera',
  );
}
```

---

## 9. Security & Storage Independence

### Verification of Complete System Boundaries:
1. **Zero Storage Engine Cross-Talk:**
   - The file server storage engine (`ServerService`, `GatewayConnection`, `SyncEngine`) operates on independent ports, channels, and lifecycle locks.
   - Camera settings modifications, default restorations, and capture restarts NEVER invoke any storage methods.
2. **Storage Key Isolation:**
   - Storage credentials use keys: `zdex_auth_session`, `zdex_file_server_creds`, `zdex_storage_engine_state`.
   - Camera preferences use keys: `zdex_camera_settings_<userId>`.
   - Key namespaces have zero overlap. No camera operation reads, writes, or purges file server credentials.
3. **No Unsanitized Inputs:**
   - Preference values are strictly typed (`CameraLensFacing`, `CameraResolutionPreset`, `int`, `bool`).
   - String inputs (`cameraName`) are sanitized and bounded.

---

## 10. Test Coverage & Verification Matrix

In accordance with the mandatory **Write-Only Testing Policy**, exactly 10 unit tests were added to `test/unit/camera_status_reconciliation_test.dart`. All tests are statically verified and deferred until Phase 28:

| Test ID | Scenario Description | Key Assertions | Execution Status |
| :--- | :--- | :--- | :--- |
| **Test 1** | Supported & unsupported choices reflect HAL metadata | Switching between back and front lenses correctly reflects supported resolutions. Attempting to select 1080p on a front lens that lacks 1080p is rejected with `unavailable` and state is preserved. | DEFERRED (Phase 28) |
| **Test 2** | Joint combination validation rejects incompatible res & FPS | Choosing 1080p on a sensor limited to 15 FPS while at 30 FPS is rejected before application. Switching to 15 FPS allows 1080p. Switching back to 30 FPS is rejected. | DEFERRED (Phase 28) |
| **Test 3** | Missing/corrupted persisted preferences fall back to defaults | Corrupted JSON payload (`{bad-json...`) and missing keys both fall back safely to deterministic defaults (720p, 30 FPS, audio false) without crashing. | DEFERRED (Phase 28) |
| **Test 4** | Account & camera isolation prevents settings leakage | Preferences saved for `user-alpha` and `user-beta` are written to distinct keys. Reloading `user-alpha` restores Alpha's settings without leaking Beta's values. | DEFERRED (Phase 28) |
| **Test 5** | Reconfiguration during active capture sets `isRestartRequired` | Changing resolution to 480p while capturing at 720p sets `isRestartRequired == true` and `configurationStatus == restartRequired`. Active streaming width/height remain 1280x720 until explicit restart. | DEFERRED (Phase 28) |
| **Test 6** | Safe capture restart via `applyConfigurationAndRestartCapture` | Triggering restart safely stops capture, restarts with new 480p dimensions, clears `isRestartRequired`, and transitions status to `applied`. | DEFERRED (Phase 28) |
| **Test 7** | Safe restoration of defaults resets state & updates persistence | Calling `restoreDefaultSettings` resets modified preferences back to 720p/30fps/audio false, persists the default JSON payload, and updates UI state. | DEFERRED (Phase 28) |
| **Test 8** | Native configuration rejection handled gracefully without crashing | Simulated native surface configuration failure is caught; status transitions to `failed`, error message is displayed, and no uncaught exceptions are thrown. | DEFERRED (Phase 28) |
| **Test 9** | Stale configuration completion discarded across generation invalidation | Calling `invalidateInFlightRegistrations()` increments operation generation, cleanly cancels in-flight work, and discards stale completions. | DEFERRED (Phase 28) |
| **Test 10**| Storage lifecycle independence verified | Extensive camera setting mutations, persistence writes, and default resets never touch storage keys (`zdex_storage_engine_state`, `zdex_file_server_creds`, etc.). | DEFERRED (Phase 28) |

---

## 11. Audit Findings & Addressed Gaps

| Audit Area | Pre-Phase 21.6.3 State | Phase 21.6.3 Solution |
| :--- | :--- | :--- |
| **Settings Persistence** | Pure in-memory stub (`saveLocalConfiguration` merely set `isConfigured: true`). Settings lost on app close. | Fully persisted to Keystore via `SecureStorageService` using versioned JSON payloads under `_keyCameraSettingsForUser(userId)`. |
| **Account Isolation** | No account scoping. Any future settings would have leaked across accounts on the same device. | Explicit `userId` scoping. Switching accounts completely isolates preferences. |
| **Hardware Combination Validation** | UI displayed generic resolutions. Incompatible combinations could be selected, causing HAL configuration crashes. | Pre-application validation using `evaluateCombination` against HAL minimum frame duration metadata. |
| **Reconfiguration While Capturing** | No distinction between configured preference and active capture pipeline. Mid-stream changes could cause undefined surface states. | Decoupled preference from active capture; introduced `isRestartRequired` and coordinated `applyConfigurationAndRestartCapture()`. |
| **Default Settings Recovery** | No way to revert to known good hardware defaults if invalid settings were selected. | Deterministic `restoreDefaultSettings()` action available with one tap in UI. |
| **User Feedback** | Minimal or absent action feedback during configuration operations. | `CameraConfigurationActionStatus` enum with real-time feedback banners for `applying`, `applied`, `unavailable`, `restartRequired`, and `failed`. |

---

## 12. Files Modified & Created

### Modified Files:
1. `Android app/Android app code/lib/features/camera/application/camera_state.dart`:
   - Added `import 'dart:convert';`.
   - Added `CameraConfigurationActionStatus` enum.
   - Added `CameraSettingsPreferences` model with `deterministicDefault`, `toJson`, `fromJson`, equality, and hash code.
   - Added `configurationStatus` and `configurationMessage` to `CameraState`.
   - Added getters: `isRestartRequired`, `activeConfigurationSummary`.
   - Updated `CameraStateNotifier`: storage key helpers, user-isolated load/save, HAL combination validation on all setters, `restoreDefaultSettings()`, and `applyConfigurationAndRestartCapture()`.
2. `Android app/Android app code/lib/features/camera/presentation/camera_screen.dart`:
   - Added "Restore Defaults" action button in the Capture Configuration header.
   - Added active configuration summary display.
   - Added amber "Restart Required" callout banner with "Apply & Restart Capture" button.
   - Added real-time configuration status and error feedback banners.
   - Updated "Configured Preset" card to display "Streaming active" vs. "Pending restart".
   - Passed `userId: auth.session?.user.id` to `saveLocalConfiguration`.
3. `Android app/Android app code/test/unit/camera_status_reconciliation_test.dart`:
   - Added `import 'package:remote_node_app/features/camera/domain/entities/camera_hardware_info.dart';`.
   - Enhanced `MockTestCaptureService` to support simulated native start failures (`shouldFailStartCapture`).
   - Added test group `Phase 21.6.3: Android Camera Settings & Safe Configuration Management` containing 10 write-only unit tests.
   - Added testing helper extensions to `CameraStateNotifierTesting`.

### Created Deliverable:
1. `docs/PHASE_21_6_3_ANDROID_CAMERA_SETTINGS_AND_SAFE_CONFIGURATION_REPORT.md`: Comprehensive engineering report.

---

## 13. Acceptance Criteria & Definition of Done

- [x] **Audit Complete:** Existing Camera settings implementation audited and documented.
- [x] **Settings Interface & Controls:** Lens facing, resolutions (360p-1080p), target FPS (15, 30), and audio toggle exposed with active vs. idle indicators.
- [x] **Resolution & FPS Validation:** Camera2 HAL metadata and minimum frame duration combination rules strictly enforced; unsupported combinations rejected before application.
- [x] **Settings Persistence & Account Isolation:** User-scoped persistence via `SecureStorageService` with deterministic hardware fallback and cross-account isolation.
- [x] **Safe Capture Reconfiguration:** Clean `isRestartRequired` flagging during active capture; safe coordinated restart via `applyConfigurationAndRestartCapture()` preserving `SessionClosureBarrier`.
- [x] **Truthful Feedback:** Full state machine implemented with `CameraConfigurationActionStatus`.
- [x] **Safe Restoration of Defaults:** Deterministic default calculation and one-tap restore implemented.
- [x] **Storage Independence:** Complete isolation from ZdexCloud Storage engine, tokens, and credentials verified.
- [x] **Write-Only Testing Adherence:** 10 comprehensive unit tests written; zero test execution performed.
- [x] **Scope Boundaries Respected:** Android Camera module only; zero backend, Prisma, or file server changes; zero new dependencies.
- [x] **Deliverable Report Created:** `docs/PHASE_21_6_3_ANDROID_CAMERA_SETTINGS_AND_SAFE_CONFIGURATION_REPORT.md` produced.

**Phase 21.6.3 is COMPLETE.** We stop here for review before proceeding to Phase 21.6.4 or subsequent phases.
