# Phase 21.7.2 — Thermal & Memory Resource Protection Report

**Parent Phase:** Phase 21.7 — Simultaneous Storage and Camera Operation  
**Prerequisite:** Phase 21.7.1  
**Execution Mode:** Focused Audit + Implementation  
**Test Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.`

---

## 1. Initial Device Resource & Capability Audit

Static source inspection was performed across the Android native platform layer and Flutter Camera feature layer before introducing thermal/memory protection:

- `PlatformSupervisorService.kt` (authoritative foreground-service and wakelock/wifilock owner)
- `RemoteNodeServerService.kt` and `AndroidManifest.xml` (legacy forwarding service & FGS type declarations)
- `MediaCodecEncoder.kt` (H.264 encoder configuration, bitrate assignment, and lifecycle)
- `CameraEngineHandler.kt`, `CameraCaptureEngine.kt`, `CaptureGenerationCoordinator.kt` (MethodChannel bridge, Camera2 capture & generation lifecycle)
- `camera_hardware_info.dart` (`CameraHardwareInfo`, `evaluateCombination`, `supportsResolutionPreset`, `supportsFps`)
- `camera_capture_service.dart`, `camera_state.dart`, `camera_screen.dart`

### Audit Findings
1. **Zero Pre-Existing Thermal/Memory Listeners:** No `PowerManager.OnThermalStatusChangedListener`, `ActivityManager.MemoryInfo` observer, or bitrate scaling logic existed anywhere in the repository.
2. **Legacy `RemoteNodeServerService.kt` Foreground Ownership Leak:** Although `PlatformSupervisorService` was the designated platform supervisor, `RemoteNodeServerService` still declared `android:foregroundServiceType="dataSync|specialUse|camera"` in `AndroidManifest.xml` and retained legacy `onTaskRemoved()`, `handleStartServer()`, `handleStopServer()`, `handleRestartServer()`, `WakeLock`/`WifiLock`/`AlarmManager` keepalive, `BroadcastReceiver` registration, and `updateNotification()` helpers that could conflict with single-owner foreground supervision.

---

## 2. Encoder, Camera2 & Bitrate Capability Findings

Static inspection of `MediaCodecEncoder.kt` confirmed:
- `KEY_BIT_RATE` is calculated once via `calculateDefaultBitrate(width, height)` inside `prepare()` prior to configuring `MediaCodec`.
- `MediaCodecEncoder` exposes **no** runtime `setParameters(Bundle.PARAMETER_KEY_VIDEO_BITRATE)` API and **no** dynamic bitrate modulation path.
- Changing Camera resolution or FPS requires a break-before-make restart of `CameraCaptureEngine` gated by `CaptureGenerationCoordinator` and `CameraStateNotifier`.
- **Truthfulness Guarantee:** Phase 21.7.2 does **not** claim or attempt unverified runtime encoder bitrate changes; resource protection acts strictly via verified FPS/resolution step-downs or thermal-critical capture suspension.

---

## 3. Legacy `RemoteNodeServerService` Foreground-Lifecycle & Manifest Hardening

To eliminate dual foreground-service risk when Storage and Camera run simultaneously under resource pressure:
- **`AndroidManifest.xml`:** Stripped `dataSync|camera` from `.RemoteNodeServerService`, leaving `android:foregroundServiceType="specialUse"` strictly as a legacy compatibility trampoline, while `.PlatformSupervisorService` remains the sole `dataSync|specialUse|camera` owner.
- **`RemoteNodeServerService.kt`:**
  - Added `@Volatile var isForegroundOwner: Boolean = false` (`private set`), forced `false` in `onCreate()`, `onStartCommand()`, and `onDestroy()`.
  - Extracted `Companion.buildForwardingIntent()` and removed legacy `handleStartServer()`, `handleStopServer()`, `handleRestartServer()`, `onTaskRemoved()`, `updateNotification()`, `WakeLock`, `WifiLock`, `AlarmManager`, and `BroadcastReceiver` plumbing.
  - Preserved API 26+ trampoline compliance inside `onStartCommand()` using isolated `NOTIFICATION_ID = 9002`, followed immediately by `stopForeground(...)`, `isForegroundOwner = false`, `stopSelf(startId)`, and `return START_NOT_STICKY`.

---

## 4. Native Android Thermal & Memory Telemetry (`ResourceProtectionMonitor`)

Implemented `ResourceProtectionMonitor.kt` with strict truthfulness, API compatibility, and Storage isolation:

- **Thermal Telemetry (API 29+ Only):**
  - Uses `PowerManager.getCurrentThermalStatus()` and `PowerManager.addThermalStatusListener(executor, listener)` on Android 10+ (`Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q`).
  - Conservative classification (`classifyThermalStatus`):
    - `THERMAL_STATUS_NONE`, `THERMAL_STATUS_LIGHT` -> `ThermalPressureLevel.NORMAL`
    - `THERMAL_STATUS_MODERATE`, `THERMAL_STATUS_SEVERE` -> `ThermalPressureLevel.WARNING`
    - `THERMAL_STATUS_CRITICAL`, `THERMAL_STATUS_EMERGENCY`, `THERMAL_STATUS_SHUTDOWN` -> `ThermalPressureLevel.CRITICAL`
    - `null` or unrecognized codes -> `ThermalPressureLevel.UNAVAILABLE`
  - On API `< 29` or unavailable `PowerManager`, explicitly reports `ThermalPressureLevel.UNAVAILABLE` (`isThermalAvailable = false`, reason `"UNSUPPORTED_API_LEVEL"`), with **zero** battery-temperature fallback and **zero** polling timers.
- **Distinct System vs. Process Memory Telemetry (`evaluateMemorySamples`):**
  - System-wide RAM uses `ActivityManager.MemoryInfo` (`availMem <= threshold`, `lowMemory == true`, or fallback `availMem / totalMem <= 0.12` when `threshold <= 0`).
  - Process JVM heap uses `Runtime.getRuntime()` (`usedBytes / maxBytes >= 0.85`).
  - Invalid readings (`totalMem <= 0`, `availMem < 0`, `availMem > totalMem`, `maxBytes <= 0`, `maxBytes == Long.MAX_VALUE`) evaluate cleanly without division-by-zero and report `MemoryPressureLevel.UNAVAILABLE` when system memory metrics are invalid.
  - `ComponentCallbacks2` (`onTrimMemory` / `onLowMemory`) wired in `CameraEngineHandler.kt` forwards OS memory trim warnings via `onMemoryTrimEvent(isWarning)` while keeping `isSystemMemoryLow` distinct from `isProcessHeapHigh`.

---

## 5. Capture Generation & Session Fencing

- **`ResourceProtectionMonitor.kt`:** Assigns a monotonic `monitoringGeneration` (`AtomicLong`) on `startMonitoring(captureGeneration)` and binds `boundCaptureGeneration`. `onThermalStatusEvent(monitoringGeneration, status)` and `stopMonitoring(expectedMonitoringGeneration)` ignore stale callbacks/stops after generation rotation or monitoring teardown.
- **`CameraEngineHandler.kt`:** Registers `resourceMonitor` + `ComponentCallbacks2`, starts/updates monitoring with `coordinator.activeCaptureGeneration` across capture startup/switch/error paths (`stopResourceMonitoringIfIdle()`, `cleanupFailedStart()`, `cleanUp()`), exposes `"getResourceTelemetry"` on the MethodChannel, and dispatches `"onResourcePressureChanged"` onto the UI thread (`mainHandler.post`).
- **`CameraStateNotifier` (`camera_state.dart`):**
  - `handleResourceTelemetry()` rejects any snapshot carrying a non-null `telemetry.generation` that does not match `_activeCaptureGeneration ?? _allocatedCaptureGeneration` (or when opening/configuring state is inactive).
  - Asynchronous stop/restart transitions (`_applyResourceProtectionStepDown`, `_restoreNormalQuality`, and critical suspension) capture and re-verify `_resourceActionCounter`, `_userPreferenceEpoch`, `_activeRegistrationUserId`, and `_registrationGeneration` before mutating state or restarting capture.

---

## 6. HAL-Verified Quality Step-Down Policy & No Hardcoded Fallback

Implemented `CameraResourceProtectionPolicy` in `camera_resource_protection.dart`:
- `selectSupportedStepDown(hardware, currentResolution, currentFps)` checks actual sensor metadata from `CameraHardwareInfo.evaluateCombination(preset, fps)`:
  1. Reduces FPS first (from `_standardCandidateFps = [60, 30, 24, 15, 10]` plus sensor `fpsRanges` min/max) strictly requiring `CombinationSupportStatus.halVerified`.
  2. Steps down resolution next (`_descendingPresets = [p1080, p720, p480, p360]`) only to a strictly lower `halVerified` preset/FPS combination.
  3. **No Hardcoded 720p/30 Fallback:** If `hardware == null` or no lower `halVerified` combination exists, returns `ResourceProtectionActionType.warnOnly` rather than forcing an unverified preset.

---

## 7. Anti-Oscillation Cooldown, Hysteresis & User-Preference Preservation

Implemented inside `CameraStateNotifier` (`camera_state.dart`):
- **Separated Protected Override vs. User Preferences:** User selections (`selectedResolution`, `targetFps`) are never overwritten during protection step-downs; temporary reductions are stored in `protectedCaptureResolution` and `protectedCaptureFps`, exposed via `effectiveCaptureResolution` and `effectiveCaptureFps`.
- **Cooldown & Hysteresis (`_protectionCooldown = 30s`, `_recoveryHysteresis = 60s`, injectable `_clock`):**
  - Warning step-downs respect `_protectionCooldown` and `_isResourceReconfigInFlight` to prevent restart storms on rapid thermal oscillation.
  - Critical thermal suspension bypasses cooldown for immediate safety.
  - Recovery via `_restoreNormalQuality()` requires sustained normal telemetry for both `_recoveryHysteresis` and `_protectionCooldown`.
- **User Preference Epoch Fence (`_userPreferenceEpoch`, `_protectionBasePrefEpoch`):** If the user manually updates resolution or FPS while protection is active or before recovery fires, `_userPreferenceEpoch` advances and prevents delayed normal telemetry from overwriting the newer user selection with old pre-protection settings.

---

## 8. Critical Thermal Safety Policy & Storage Independence

- Under `ThermalPressureLevel.critical`:
  - If Camera capture is active or opening, `CameraStateNotifier.handleResourceTelemetry()` invokes `stopCapture(generation: targetGen)`, sets `isCapturePausedByResourceSafety = true`, clears any temporary protected quality override, and surfaces `"Thermal Critical: Camera capture paused safely. Storage remains unaffected."`
- **Complete Storage Isolation:** Neither `ResourceProtectionMonitor`, `CameraEngineHandler`, `CameraResourceProtectionPolicy`, nor `CameraStateNotifier` calls `LocalServerEngine`, `RemoteNodeTunnelManager`, or `PlatformSupervisorService.stopStorageLockedAndStopEngine`. `PlatformSupervisorService` continues serving Storage & Tunnel traffic independently when Camera steps down or pauses on critical thermal pressure, and stopping Storage does not unregister Camera's `ResourceProtectionMonitor`.

---

## 9. Truthful UI Exposure in Camera Mode (`CameraScreen`)

Updated `camera_screen.dart` and `camera_state.dart`:
- `CameraScreenState.initState()` calls `ref.read(cameraProvider.notifier).probeResourceTelemetry()` on screen entry without starting Camera capture.
- Added `_buildResourceProtectionCard(CameraState camera)` rendering `ResourceProtectionStatus.displayLabel` across all 6 truthful states without fabricated degrees Celsius or synthetic memory percentages:
  - `Normal` (`ResourceProtectionStatus.normal`)
  - `Thermal Warning` (`ResourceProtectionStatus.thermalWarning`)
  - `Thermal Critical` (`ResourceProtectionStatus.thermalCritical`)
  - `Memory Warning` (`ResourceProtectionStatus.memoryWarning`, distinguishing `"Process memory pressure warning detected."` vs. `"System low-memory warning reported by Android OS."`)
  - `Resource Protection Active` (`ResourceProtectionStatus.protectionActive`, showing effective protected `resolution @ fps` and noting `"User preference preserved"`)
  - `Telemetry Unavailable` (`ResourceProtectionStatus.telemetryUnavailable`)
- Added `CameraResourceTelemetrySource` (`camera_resource_protection.dart`), implemented on `PlatformCameraCaptureService` (`camera_capture_service.dart`), keeping existing `CameraCaptureService` test mocks backwards-compatible.

---

## 10. Exact Files and Symbols Modified / Added

| File | Key Symbols / Changes |
| --- | --- |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/ResourceProtectionMonitor.kt` (NEW) | `ThermalPressureLevel`, `MemoryPressureLevel`, `ResourceTelemetrySnapshot`, `ResourceTelemetryListener`, `ResourceProtectionMonitor` (`startMonitoring`, `updateCaptureGeneration`, `stopMonitoring`, `probeSnapshot`, `onThermalStatusEvent`, `onMemoryTrimEvent`, `classifyThermalStatus`, `evaluateMemorySamples`) |
| `Android app/Android app code/android/app/src/main/AndroidManifest.xml` | `.RemoteNodeServerService` changed from `dataSync|specialUse|camera` to `specialUse` compatibility trampoline only |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/RemoteNodeServerService.kt` | `Companion.NOTIFICATION_ID` (`9002`), `Companion.isForegroundOwner` (`false`), `Companion.buildForwardingIntent`, `onCreate`, `onStartCommand`, `createNotificationChannel`, `buildTrampolineNotification`, `onDestroy`; deleted legacy `onTaskRemoved`, `handleStartServer`, `handleStopServer`, `handleRestartServer`, `updateNotification`, `WakeLock`/`WifiLock`/`AlarmManager`/receiver code |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraEngineHandler.kt` | `resourceTelemetryListener`, `resourceMonitor`, `memoryTrimCallbacks`, `"getResourceTelemetry"` MethodChannel handler, `"onResourcePressureChanged"` callback dispatch, `handleGetResourceTelemetry`, `stopResourceMonitoringIfIdle`, `cleanupFailedStart`, `cleanUp` |
| `Android app/Android app code/lib/features/camera/domain/entities/camera_resource_protection.dart` (NEW) | `ThermalPressureLevel`, `MemoryPressureLevel`, `ResourceProtectionStatus`, `CameraResourceTelemetry`, `ResourceProtectionActionType`, `ResourceProtectionDecision`, `CameraResourceProtectionPolicy`, `CameraResourceTelemetrySource`, `MockCameraResourceTelemetrySource` |
| `Android app/Android app code/lib/features/camera/domain/services/camera_capture_service.dart` | `PlatformCameraCaptureService` implementing `CameraResourceTelemetrySource` (`_resourceController`, `resourceEvents`, `getResourceTelemetry`, `_handleNativeCall` `'onResourcePressureChanged'`, `dispose`) |
| `Android app/Android app code/lib/features/camera/application/camera_state.dart` | `CameraState` (9 resource fields, `resourceProtectionStatus`, `effectiveCaptureResolution`, `effectiveCaptureFps`, `isRestartRequired`, `activeConfigurationSummary`, `copyWith`); `CameraStateNotifier` (`probeResourceTelemetry`, `_listenToResourceEvents`, `handleResourceTelemetry`, `_applyResourceProtectionStepDown`, `_restoreNormalQuality`, cooldown/hysteresis/`_userPreferenceEpoch` fencing) |
| `Android app/Android app code/lib/features/camera/presentation/camera_screen.dart` | `initState` `probeResourceTelemetry()` probe + `_buildResourceProtectionCard(CameraState camera)` |
| `Android app/Android app code/android/app/src/test/kotlin/net/remotenode/fileserver/camera/ResourceProtectionMonitorTest.kt` (NEW) | `test01`–`test06` (write-only Kotlin unit tests) |
| `Android app/Android app code/android/app/src/test/kotlin/net/remotenode/fileserver/PlatformSupervisorServiceTest.kt` | `test80_legacy_remote_node_server_service_never_owns_foreground_lifecycle` |
| `Android app/Android app code/test/unit/camera_resource_protection_test.dart` (NEW) | 9 write-only Dart unit tests |

---

## 11. Tests Authored and Execution Status

**Test Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.`  
*(Per Phase 21.7.2 testing policy, zero Flutter tests, Android tests, Gradle builds, compilers, or analyzers were executed.)*

### Kotlin Tests (`ResourceProtectionMonitorTest.kt` & `PlatformSupervisorServiceTest.kt`)
- `test01_thermal_status_listener_registration_and_cleanup`
- `test02_unsupported_thermal_api_reports_unavailable_without_battery_fallback`
- `test03_stale_thermal_callbacks_after_generation_change_are_discarded`
- `test04_memory_telemetry_unavailable_and_invalid_samples_handled_cleanly`
- `test05_thermal_classification_tiers_are_conservative_and_honest`
- `test06_storage_shutdown_does_not_destroy_active_camera_monitoring`
- `test80_legacy_remote_node_server_service_never_owns_foreground_lifecycle`

### Dart Tests (`test/unit/camera_resource_protection_test.dart`)
- `'unsupported thermal API reports Telemetry Unavailable cleanly without fabricated data'`
- `'thermal warning causes only HAL-verified quality step-down and preserves user preferences'`
- `'never invents hardcoded 720p/30 fallback when sensor has no lower HAL-verified combination'`
- `'stale thermal callbacks for older capture generation are discarded'`
- `'critical thermal stops Camera capture cleanly and leaves Storage completely unaffected'`
- `'repeated thermal oscillations inside cooldown window do not cause restart storms'`
- `'recovery requires hysteresis and does not override newer user-selected settings'`
- `'invalid memory telemetry reports unavailable cleanly and genuine memory warning protects Camera without stopping Storage'`
- `'sustained normal telemetry after cooldown and hysteresis restores original user preferences cleanly'`

---

## 12. Remaining Scope Constraints, Risks & Phase 28 Verification Items

- **Scope Discipline:** No Phase 22 media transport, audio streaming, motion/AI detection, or recording work was added, and the next Phase 21.7 batch was not started.
- **No Unverified Runtime Bitrate Adaptation:** `MediaCodecEncoder.kt` bitrate remains fixed at `prepare()`; quality adaptation is bounded strictly to HAL-verified FPS/resolution reconfiguration or thermal-critical suspension.
- **Phase 28 Execution Required:** All new Kotlin and Dart production files and regression tests were validated by static source inspection only and must be compiled, analyzed, and executed during Phase 28 consolidated testing.
