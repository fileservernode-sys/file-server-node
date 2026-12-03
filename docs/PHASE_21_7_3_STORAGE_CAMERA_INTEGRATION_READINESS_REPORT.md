# Phase 21.7.3 — Storage + Camera Integration Hardening & Readiness Review Report

**Parent Phase:** Phase 21.7 — Simultaneous Storage and Camera Operation  
**Prerequisites:** Phase 21.7.1 and Phase 21.7.2  
**Execution Mode:** Cross-Engine Integration Audit + Focused Corrections  
**Test Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.`

---

## 1. Cross-Engine Architecture Audit

Integrated static inspection was conducted across native Android and Flutter layers as a single combined application:
- **Native Platform & Storage:** `PlatformSupervisorService.kt`, `RemoteNodeServerService.kt`, `MainActivity.kt`, `BootReceiver.kt`, `LocalServerEngine.kt`, `RemoteNodeTunnelManager.kt`, `AndroidManifest.xml`, `android/app/build.gradle.kts`
- **Native Camera & Resource Telemetry:** `CameraEngineHandler.kt`, `CameraCaptureEngine.kt`, `CaptureGenerationCoordinator.kt`, `ResourceProtectionMonitor.kt`, `MediaCodecEncoder.kt`
- **Flutter UI, State & Platform Channels:** `lib/main.dart`, `camera_state.dart`, `camera_capture_service.dart`, `camera_resource_protection.dart`, `camera_screen.dart`, `camera_status_badge.dart`, `setup_state.dart`, `server_service.dart`, `server_status_screen.dart`, `home_screen.dart`, `remote_connection_service.dart`

### Concrete Integration Defects Identified & Corrected
1. **Activity-Bound Resource Monitor & Critical Thermal Safety Gap:** Previously `ResourceProtectionMonitor` and `ComponentCallbacks2` were instantiated inside Activity-owned `CameraEngineHandler.kt`, and critical thermal suspension (`stopCapture`) ran only in Dart `CameraStateNotifier.handleResourceTelemetry()` over Activity `MethodChannel`. When `MainActivity` was destroyed or backgrounded while Camera + Storage kept capturing under `PlatformSupervisorService`, `CameraEngineHandler.cleanUp()` called `resourceMonitor.stopMonitoring()`, eliminating background thermal/memory protection and leaving critical heat unable to stop Camera natively.
   - **Fix:** Moved authoritative `ResourceProtectionMonitor` ownership and `ComponentCallbacks2` registration into `PlatformSupervisorService`, keeping a decoupled optional UI listener for Flutter when `MainActivity` is attached, and added service-owned `ACTION_THERMAL_CRITICAL_PAUSE_CAMERA` / `pauseCameraForThermalCriticalLockedAndStop()` to stop only the active/pending Camera capture generation on `THERMAL_STATUS_CRITICAL` even when `MainActivity` is absent, while leaving Storage completely untouched.
2. **Stale Flutter State on Activity Recreation & Notification Actions:**
   - `CameraScreen` previously checked `camState.isCapturing && !camState.isPreviewAttached` on mount before querying native state (`syncCaptureState()`), missing running service-owned Camera sessions on Activity recreation and missing headless critical thermal pauses; `syncCaptureState()` also updated only `textureId` when `attachPreview()` succeeded and left `_activeCaptureGeneration` / `isResourceProtectionActive` stale when native Camera was stopped via notification `"Stop Camera"`.
   - `SetupStateNotifier`, `ZdexCloudApp` (`lib/main.dart`), and `ServerStatusScreen` did not re-sync local Storage HTTP / Gateway status on `AppLifecycleState.resumed`, leaving Storage UI stale after background notification `"Stop Storage"` or Android 15 timeout.
   - **Fix:** Added `syncLocalEngineStatus()` to `SetupStateNotifier` invoked on app resume in `main.dart` and `ServerStatusScreen`; updated `CameraScreen.initState()` / `didChangeAppLifecycleState(resumed)` and `CameraStateNotifier.syncCaptureState()` with `isPausedByThermalCritical` / `thermalCriticalPauseGeneration` propagation and full capture/preview state reconciliation; fixed `MockSupervisorCaptureService.stopCapture({int? generation})` signature alignment.
3. **Minor Dead Constant Cleanup:** Removed unused `KEEPALIVE_INTERVAL_MS` leftover in `RemoteNodeServerService.kt`.

---

## 2. Completed Lifecycle Matrix (Source-Verified Behavior)

*(All paths below are verified by static source inspection; runtime execution on device/emulator remains deferred until Phase 28.)*

| # | Scenario | Source Evidence & Verified Behavior |
| --- | --- | --- |
| 1 | Storage starts before Camera | `handleStartStorage()` sets `isStorageActive = true`, `storageServerState = "RUNNING"` (`storageLifecycleLock -> supervisorLock`); subsequent `reserveCameraStart()` + `handleStartCamera()` advances `cameraSupervisionGeneration` and updates FGS bitmask to `SPECIAL_USE \| [DATA_SYNC] \| CAMERA` without disturbing `LocalServerEngine` or `RemoteNodeTunnelManager`. |
| 2 | Camera starts before Storage | `handleStartCamera()` promotes FGS with `CAMERA` and keeps `isStorageActive = false`; subsequent `handleStartStorage()` starts `LocalServerEngine` and `RemoteNodeTunnelManager` while preserving `isCameraActive`, `activeCameraEngine`, and `CAMERA` FGS bitmask. |
| 3 | Both run simultaneously | `snapshotNotificationState()` reads both engine states atomically under `supervisorLock`, producing dual `"Storage & Camera active (Port ...)"` notification text and non-destructive `"Stop Storage"` + `"Stop Camera"` actions on `NOTIFICATION_ID = 9001`. |
| 4 | Storage stops while Camera remains active | `stopStorageLockedAndStopEngine()` and `handleStopStorage()` stop `LocalServerEngine` and `RemoteNodeTunnelManager` under `storageLifecycleLock` / `tunnelLifecycleLock`; `handleStopStorage()` sees `cameraKeepingAlive == true`, retains `WakeLock`/`WifiLock`, demotes FGS to `CAMERA`-only via `updateNotification()`, and does NOT stop `PlatformSupervisorService` or `resourceMonitorInstance`. |
| 5 | Camera stops while Storage remains active | `handleStopCamera()` (token or explicit) stops only `activeCameraEngine` / `captureGen`, calls `stopCameraResourceMonitoringIfCameraIdle()`, sees `isStorageActive == true`, preserves `WakeLock`/`WifiLock` and Storage/Tunnel, demotes FGS bitmask to Storage-only, and updates notification `9001`. |
| 6 | Storage reconnects while Camera captures | `RemoteNodeTunnelManager` reconnects on independent `workerExecutor` / `connectionGeneration`; `PlatformSupervisorService.tunnelListener` calls `updateNotification()` under `isStorageActive && !isSupervisorStopping`, preserving `CAMERA` FGS bitmask in `snapshotNotificationState()`. |
| 7 | Camera recovers while Storage reconnects | `CameraConnectionRecoveryCoordinator` operates strictly on Camera signaling/reconciliation generations; `RemoteNodeTunnelManager` shares zero locks or state with Camera recovery. |
| 8 | Camera encounters HAL failure while Storage runs | `CameraCaptureEngine` / `CameraEngineHandler` reports `ERROR` and invokes generation-scoped `onCameraStopped()` -> `handleStopCamera(tokenId > 0)` (stopping only failed `captureGen`), rolling back Camera while `isStorageActive` keeps Storage + foreground supervisor running. |
| 9 | Storage encounters tunnel failure while Camera runs | `RemoteNodeTunnelManager` enters `STATE_RECONNECTING` / `STATE_NETWORK_UNAVAILABLE` / `STATE_AUTH_FAILED`; `tunnelListener` only refreshes notification text (`computeStatusText` returns `"Storage & Camera active"` when both active) without touching `CameraCaptureEngine` or `isCameraActive`. |
| 10 | Camera enters thermal-critical protection while Storage runs | Both Dart (`CameraStateNotifier.handleResourceTelemetry`) when UI is active and native `PlatformSupervisorService.pauseCameraForThermalCriticalLockedAndStop()` when Activity is absent stop only the active/pending Camera capture generation (`cameraServerState = "THERMAL_PAUSED"`, `isCameraPausedByThermalCritical = true`), stop Camera resource monitoring, demote FGS to Storage-only, and never acquire `storageLifecycleLock` or stop `LocalServerEngine`/`RemoteNodeTunnelManager`. |
| 11 | System memory pressure while both engines run | `ResourceProtectionMonitor.evaluateMemorySamples()` and `PlatformSupervisorService` `ComponentCallbacks2` classify `ActivityManager.MemoryInfo` vs JVM heap cleanly without blaming Camera or stopping Storage; Dart applies only HAL-verified Camera step-down (with cooldown & user-preference fence). |
| 12 | Both engines stop concurrently | `handleStopAll()` stops Storage (`skipSupervisorDecision = true`) and Camera (`skipSupervisorDecision = true`) sequentially under non-inverting locks, followed by single `stopSupervisorIfNoEngines()` arbitration; `MainActivity` `"stopServer"` uses `stopStorageLockedAndStopEngine()` + generation-stamped `ACTION_STOP_STORAGE`. |
| 13 | Android process recreation with Storage desired | `PlatformSupervisorService.onStartCommand(intent = null)` checks `getDesiredServerEnabled` / `getDesiredTunnelEnabled` and restarts only `handleStartStorage(port)` (`START_STICKY`); `BootReceiver` restores Storage only on API `< 35` and suppresses `BOOT_COMPLETED` `dataSync` FGS launch on API `35+`. |
| 14 | Android process recreation with Camera previously active | `onStartCommand(intent = null)` never restarts Camera; if neither Storage nor Tunnel is desired and `!isCameraSupervisionActiveOrPromoting()`, calls `stopSupervisorIfNoEngines()` (`START_NOT_STICKY`). Dart `syncCaptureState()` reconciles native state without auto-starting capture. |
| 15 | Notification actions used while Flutter Activity is absent | Notification `"Stop Storage"` (`ACTION_STOP_STORAGE`) and `"Stop Camera"` (`ACTION_STOP_CAMERA`) execute directly in `PlatformSupervisorService` without needing `MainActivity`; on next app resume or Activity recreation, `syncLocalEngineStatus()` (Storage) and `syncCaptureState()` (Camera) align Flutter UI state with native reality. |

---

## 3. Android Foreground-Service Compatibility Findings

- `PlatformSupervisorService` (`AndroidManifest.xml` L62–69) declares `android:foregroundServiceType="dataSync|specialUse|camera"`, `android:exported="false"`, and truthful `PROPERTY_SPECIAL_USE_FGS_SUBTYPE`.
- `AndroidManifest.xml` declares `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_DATA_SYNC`, `FOREGROUND_SERVICE_SPECIAL_USE`, `FOREGROUND_SERVICE_CAMERA`, `POST_NOTIFICATIONS`, `RECEIVE_BOOT_COMPLETED`, `WAKE_LOCK`, and `CAMERA` / optional `RECORD_AUDIO` (`uses-feature required="false"`).
- `android/app/build.gradle.kts` binds `compileSdk = flutter.compileSdkVersion`, `minSdk = flutter.minSdkVersion`, `targetSdk = flutter.targetSdkVersion`.
- `promoteToForeground(..., throwOnFailure = true)` in `handleStartCamera()` propagates Android 14+ `SecurityException` as `"CAMERA_FGS_REJECTED"` without masking failure, rolling back `isCameraActive` while keeping Storage alive if active.
- `computeForegroundServiceType()` attaches `SPECIAL_USE` for ongoing HTTP Storage, attaches `DATA_SYNC` when bulk sync is active or API `< 35` (`UPSIDE_DOWN_CAKE` compatibility), attaches `CAMERA` only while `cameraActive == true`, and preserves surviving engine bits on dynamic updates.
- `onTimeout(startId, fgsType)` on API `35+` (`VANILLA_ICE_CREAM`) executes `handleDataSyncTimeout()` deadline-first (`stopForeground(STOP_FOREGROUND_REMOVE)` + `stopSelf()`, stopping `resourceMonitorInstance`, scheduling idempotent `SupervisorTeardownCoordinator` cleanup for Storage, Tunnel, Camera, and locks).

---

## 4. Legacy Service Ownership Findings

- `.RemoteNodeServerService` in `AndroidManifest.xml` declares `android:foregroundServiceType="specialUse"` (`android:exported="false"`) with explicit trampoline `PROPERTY_SPECIAL_USE_FGS_SUBTYPE` and zero `dataSync|camera` flags.
- `RemoteNodeServerService.kt` defines `NOTIFICATION_ID = 9002` (isolated from `PlatformSupervisorService.NOTIFICATION_ID = 9001`) and `isForegroundOwner: Boolean = false` (enforced `false` in `onCreate()`, `onStartCommand()`, and `onDestroy()`).
- `onStartCommand()` forwards legacy actions via `buildForwardingIntent()`, posts the transient API 26+ trampoline notification if invoked via `startForegroundService`, immediately relinquishes foreground (`stopForeground(STOP_FOREGROUND_REMOVE)`), resets `isForegroundOwner = false`, calls `stopSelf(startId)`, and returns `START_NOT_STICKY`.
- Zero `WakeLock`, `WifiLock`, `AlarmManager`, `BroadcastReceiver`, or engine-stop logic remains inside `RemoteNodeServerService.kt`.

---

## 5. Thermal and Memory Integration Findings

- **API Support & Truthfulness:** `ResourceProtectionMonitor` uses `PowerManager` thermal status APIs strictly on API `29+` (`Build.VERSION_CODES.Q`); API `< 29` explicitly reports `ThermalPressureLevel.UNAVAILABLE` (`"UNSUPPORTED_API_LEVEL"`) with zero battery-temperature fallback and zero polling wakeup timers.
- **Event-Driven Thermal & Discrete Memory Sampling:** Thermal transitions push via `OnThermalStatusChangedListener`; memory combines OS `ComponentCallbacks2` trim notifications with validated point-in-time / event-triggered `ActivityManager.MemoryInfo` (`isSystemMemoryLow`) vs. JVM heap (`isProcessHeapHigh`), rejecting invalid bounds (`totalMem <= 0`, `availMem > totalMem`) rather than fabricating continuous percentages.
- **No Claimed Dynamic Bitrate Adaptation:** `MediaCodecEncoder.kt` calculates bitrate once at `prepare()`. `CameraResourceProtectionPolicy` steps down FPS first and resolution next strictly across `CombinationSupportStatus.halVerified` sensor entries with no hardcoded `720p/30` fallback.
- **Oscillation & User Preference Protection:** `CameraStateNotifier` enforces `_protectionCooldown` (`30s`), `_recoveryHysteresis` (`60s`), and `_userPreferenceEpoch` fencing while keeping `selectedResolution` / `targetFps` intact separately from `protectedCaptureResolution` / `protectedCaptureFps`.

---

## 6. Activity-Absent Safety Behavior

- Prior to Phase 21.7.3, thermal monitoring lived inside Activity-owned `CameraEngineHandler`, leaving background Camera capture unprotected if `MainActivity` was destroyed or backgrounded.
- **Hardened Behavior:** `PlatformSupervisorService` now owns the single `ResourceProtectionMonitor` and `ComponentCallbacks2` registration throughout Camera supervision, independent of `MainActivity`. On `ThermalPressureLevel.CRITICAL` with matching active/pending generation, `PlatformSupervisorService` pauses Camera natively via `ACTION_THERMAL_CRITICAL_PAUSE_CAMERA` / `pauseCameraForThermalCriticalLockedAndStop()`, preserving Storage and demoting FGS bitmask/notification. When `MainActivity` later attaches or resumes, `syncCaptureState()` reads `isPausedByThermalCritical` / `thermalCriticalPauseGeneration` and aligns Camera UI state cleanly.

---

## 7. Process Recreation and Boot Restoration Findings

- `BootReceiver.kt` restores **Storage only** (`ACTION_START_STORAGE`) on API `< 35` when `getDesiredServerEnabled` is true, and persists `KEY_BOOT_RESTORE_SUPPRESSED = true` on API `35+` without launching a foreground service.
- Neither `BootReceiver`, `PlatformSupervisorService.onStartCommand(intent = null)`, `ZdexCloudApp`, nor `CameraStateNotifier.syncCaptureState()` ever auto-starts Camera capture or fabricates active capture after process death.
- `MainActivity` `"startServer"` clears `KEY_BOOT_RESTORE_SUPPRESSED = false` only on explicit user Storage start (`L477-478`).

---

## 8. Exact Files and Methods Modified (Phase 21.7.3)

| File | Methods / Symbols Modified |
| --- | --- |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/PlatformSupervisorService.kt` | Added `ACTION_THERMAL_CRITICAL_PAUSE_CAMERA`, `EXTRA_CAMERA_MONITORING_GEN`, `isCameraPausedByThermalCritical`, `lastThermalCriticalPauseGeneration`, service-owned `resourceMonitorInstance`, `getOrCreateResourceMonitor`, `setResourceTelemetryUiListener`, `clearResourceTelemetryUiListener`, `startCameraResourceMonitoring`, `updateCameraResourceMonitoringGeneration`, `stopCameraResourceMonitoringIfCameraIdle`, `probeResourceTelemetry`, `notifyMemoryTrimEvent`, `handleThermalCriticalTelemetry`, `pauseCameraForThermalCriticalLockedAndStop`, `handleThermalCriticalPauseCamera`, `registerSystemComponentCallbacks`, `unregisterSystemComponentCallbacks`; updated `reserveCameraStart`, `completeCameraShutdown`, `onCameraStarted`, `resetStateForTesting`, `onCreate`, `onStartCommand`, `handleDataSyncTimeout`, `handleStopCamera`, `onDestroy` |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/RemoteNodeServerService.kt` | Removed unused `KEEPALIVE_INTERVAL_MS` constant |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraEngineHandler.kt` | Removed Activity-bound `resourceMonitor` and `memoryTrimCallbacks`; delegated monitoring/probing/UI forwarding to `PlatformSupervisorService`; merged `isPausedByThermalCritical` & `thermalCriticalPauseGeneration` in `handleGetCaptureState()`; preserved monitoring across Activity `cleanUp()` while Camera active |
| `Android app/Android app code/lib/features/camera/domain/services/camera_capture_service.dart` | Added `isPausedByThermalCritical` & `thermalCriticalPauseGeneration` to `CameraCaptureResult` (`fromMap`, `toMap`, `copyWith`) |
| `Android app/Android app code/lib/features/camera/application/camera_state.dart` | Updated `syncCaptureState()` for Activity recreation preview/metadata sync, notification stop cleanup, and `isPausedByThermalCritical` reconciliation |
| `Android app/Android app code/lib/features/camera/presentation/camera_screen.dart` | Updated `initState` mount sequence (`syncCaptureState()` before preview check) and `didChangeAppLifecycleState(resumed)` `probeResourceTelemetry()` |
| `Android app/Android app code/lib/features/setup/application/setup_state.dart` | Added `SetupStateNotifier.syncLocalEngineStatus()` |
| `Android app/Android app code/lib/main.dart` | Invoked `setupStateProvider.notifier.syncLocalEngineStatus()` inside `_performResumeValidation()` |
| `Android app/Android app code/lib/features/server/presentation/server_status_screen.dart` | Added `WidgetsBindingObserver` + `didChangeAppLifecycleState` to refresh `_refreshServerStatus()` and `syncLocalEngineStatus()` on resume |
| `Android app/Android app code/android/app/src/test/kotlin/net/remotenode/fileserver/PlatformSupervisorServiceTest.kt` | Added `test81_activity_absent_critical_thermal_pauses_camera_only_without_stopping_storage` & `test82_stale_critical_thermal_telemetry_cannot_pause_newer_camera_generation` |
| `Android app/Android app code/test/unit/camera_resource_protection_test.dart` | Extended `_TrackingCaptureService` and added Activity-absent thermal-pause & Activity-recreation preview-reattach `syncCaptureState()` tests |
| `Android app/Android app code/test/unit/platform_supervisor_test.dart` | Aligned `MockSupervisorCaptureService.stopCapture({int? generation})` and added `syncLocalEngineStatus` regression test |

---

## 9. Regression Tests Added or Updated

**Test Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.`

- **`PlatformSupervisorServiceTest.kt`:**
  - `test81_activity_absent_critical_thermal_pauses_camera_only_without_stopping_storage`
  - `test82_stale_critical_thermal_telemetry_cannot_pause_newer_camera_generation`
- **`test/unit/camera_resource_protection_test.dart`:**
  - `'syncCaptureState reconciles Activity-absent thermal critical pause cleanly'`
  - `'syncCaptureState reattaches preview and restores capturing state after Activity recreation'`
- **`test/unit/platform_supervisor_test.dart`:**
  - `'syncLocalEngineStatus aligns SetupState after background Stop Storage notification without touching Camera'`

---

## 10. Static Inspection Performed

- Verified lock acquisition order across `PlatformSupervisorService`, `CaptureGenerationCoordinator`, `CameraCaptureEngine`, and `ResourceProtectionMonitor` (strict Level 1 -> Level 2 -> Level 3 -> Level 4 hierarchy; zero blocking calls inside `supervisorLock`).
- Verified single FGS notification ownership (`9001` in `PlatformSupervisorService`, `9002` transient in `RemoteNodeServerService`) and manifest declarations/permissions in `AndroidManifest.xml`.
- Verified `git status -s` and `git diff --stat` confirming all Phase 21.7.3 changes remain strictly scoped to integration hardening and write-only tests.
- No compilers, builds, Gradle tasks, Flutter tests, or automated analyzers were executed per mandatory testing restrictions.

---

## 11. Unresolved Risks and Explicit Phase 22 Dependencies

- **Runtime Verification Deferred (Phase 28):** Device-level Camera2 HAL interactions, Android 14+/15+ FGS promotion/timeout enforcement (`onTimeout`, `CAMERA_FGS_REJECTED`), `PowerManager` thermal callbacks on physical hardware, and Flutter widget rebuild timing require Phase 28 runtime compilation and on-device testing.
- **Notification `"Stop Camera"` -> UI Sync Without Resume:** If the user dismisses or taps `"Stop Camera"` while `MainActivity` is still visible (`onCaptureStateChanged(IDLE)`), UI updates immediately; if Activity is absent, UI relies on `syncCaptureState()` upon Activity launch or resume (now wired in both `initState()` and `didChangeAppLifecycleState(resumed)`).
- **Explicit Phase 22 Dependencies:** Remote WebRTC / media transport, H.264 packet transmission from `MediaCodecEncoder`, remote viewer gating certification (`isMediaTransportCertified`), and audio streaming remain intentionally deferred until Phase 22+.

---

## 12. Confirmation That Storage and Camera Remain Independent

Confirmed by static source inspection:
- `LocalServerEngine` and `RemoteNodeTunnelManager` have zero references to Camera APIs, `CameraCaptureEngine`, or `ResourceProtectionMonitor`.
- `CameraCaptureEngine`, `CaptureGenerationCoordinator`, `ResourceProtectionMonitor`, and Dart `lib/features/camera/**` contain zero calls to stop, restart, or reconfigure Storage or Tunnel services.
- `PlatformSupervisorService` maintains isolated Storage and Camera generations, failure states, notification actions, FGS type bitmasks, and thermal safety teardown paths.

---

## 13. Confirmation That No Admin Work Was Performed

Confirmed: zero admin dashboards, admin APIs, administrative override controls, billing/ops tools, or non-Phase 21.7 features (Phase 22 media transport, audio streaming, recording, motion detection, or AI detection) were added or modified.
