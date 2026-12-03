# Phase 21.7.1 — Storage + Camera Coexistence and Independent Lifecycle Report

**Parent Phase:** Phase 21.7 — Simultaneous Storage and Camera Operation  
**Prerequisite:** Phase 21.6.3.2.10  
**Execution Mode:** Focused Audit + Implementation  
**Test Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.`

---

## 1. Initial Architecture and Lifecycle Audit

Static source inspection was performed across:
- `PlatformSupervisorService.kt` (Android foreground-service owner, notification actions, `SupervisorTeardownCoordinator`, lock hierarchy, and engine state tracking)
- `RemoteNodeServerService.kt` (legacy forwarding trampoline and persisted Storage/tunnel preferences)
- `MainActivity.kt` (MethodChannel / EventChannel handlers `server_engine`, `network_events`, `tunnel_events`, `camera_engine`)
- `CameraEngineHandler.kt`, `CameraCaptureEngine.kt`, `CaptureGenerationCoordinator.kt` (Camera2 generation, session closure barriers, preview/encoder surface pipeline)
- `RemoteNodeTunnelManager.kt` and `LocalServerEngine.kt` (Storage embedded HTTP server and WebSocket relay tunnel)
- `BootReceiver.kt` and `AndroidManifest.xml` (reboot/process restoration and FGS permissions/declarations)
- `lib/features/camera/**`, `lib/features/server/**`, `lib/features/setup/**`, and `lib/features/remote/**`
- `PlatformSupervisorServiceTest.kt` and `platform_supervisor_test.dart`

### Critical Defects Identified During Audit
1. **`RemoteNodeServerService.kt` Notification Collision & Destructive `onDestroy()`:**
   - `RemoteNodeServerService` shared `NOTIFICATION_ID = 9001` with `PlatformSupervisorService`, subscribed to `RemoteNodeTunnelManager.addListener`, left itself in foreground on `ACTION_SET_CREDENTIALS`, and checked `if (isServiceRunning) engine.stop()` in `onDestroy()` (where `isServiceRunning` delegates to `PlatformSupervisorService.isStorageActive`). Whenever `RemoteNodeServerService` forwarded an intent and called `stopSelf()`, its `onDestroy()` could stop the active Storage HTTP engine or cancel/overwrite notification `9001`.
2. **`MainActivity.kt` `"stopServer"` Lock & Generation Bypass:**
   - `"stopServer"` called `RemoteNodeTunnelManager.stopTunnel()` and `RemoteNodeServerService.engine.stop()` directly on the Main thread outside `PlatformSupervisorService.storageLifecycleLock`, `tunnelLifecycleLock`, and `supervisorLock`, racing with queued `ACTION_STOP_STORAGE` / `ACTION_START_STORAGE` intents.
3. **`SupervisorTeardownCoordinator` Permanently Exhausted After First `onDestroy()`:**
   - `PlatformSupervisorService.teardownCoordinator` is a companion singleton whose `reset()` was never called in production `onDestroy()` or `onCreate()`, causing subsequent teardown/timeout cycles in the same OS process to skip native cleanup (`compareAndSet(false, true)` failing).
4. **`promoteToForeground()` Exception Swallowing in `handleStartCamera()` & Missing Failure Cleanup:**
   - `promoteToForeground()` caught and swallowed `Exception` (including `SecurityException`), causing `handleStartCamera()` to report Camera FGS promotion success even when Android 14+ rejected `FOREGROUND_SERVICE_TYPE_CAMERA`.
   - `handleStartStorage()` acquired locks/keepalive before `engine.start()` and left a zombie foreground service + locks alive if `engine.start()` failed while Camera was idle, and did not re-check `isSupervisorStopping || activeStorageGeneration != targetGen` after `engine.start()`.
5. **Notification `"Stop Camera"` (`ACTION_STOP_CAMERA`) vs. `CameraEngineHandler` Listener Loss & Duplicate Shutdown Churn:**
   - Explicit `ACTION_STOP_CAMERA` called `engineToStop?.release()`, clearing `captureEngine.stateListener` and `coordinator.stateListener` while an active `MainActivity` still held `captureEngine`.
   - `stopCapture()` inside `handleStopCamera(null)` also emitted `IDLE` back to `CameraEngineHandler.captureStateListener`, re-triggering `tryAcquireCameraShutdownToken()` even though Camera supervision was already `IDLE` and `STOPPED`.
6. **Non-Atomic Notification Snapshot & `handleStopAll()` Redundant Stop:**
   - `updateNotification()` previously read `isStorageActive`, `isCameraActive`, and `activePort` outside `supervisorLock` across `buildStatusText()`, `buildNotification()`, and `calculateForegroundServiceType()`.
   - `wakeLock`/`wifiLock` access lacked synchronization between Main-thread service handlers and the background `SupervisorTimeoutTeardown` completion thread.
   - `handleDataSyncTimeout()` did not cancel/fail in-flight `pendingCameraPromotionCallbacks` or release `cameraShutdownLatch`.

---

## 2. Exact Files and Methods Modified

| File | Methods / Symbols Modified or Added |
| --- | --- |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/RemoteNodeServerService.kt` | `Companion.NOTIFICATION_ID` (`9002`), `onCreate()`, `onStartCommand()`, `onDestroy()` |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/MainActivity.kt` | `configureFlutterEngine()` (`"setCredentials"` and `"stopServer"` MethodChannel handlers) |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraEngineHandler.kt` | `isCleanedUp`, `ensureEngineStateListener()`, `handleStartCapture()`, `handleStopCapture()`, `handleSwitchCamera()`, `handleGetCaptureState()`, `handleAttachPreview()`, `handleDetachPreview()`, `cleanUp()` |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/PlatformSupervisorService.kt` | `EXTRA_STORAGE_GENERATION`, `isCameraSupervisionActiveOrPromoting()`, `SupervisorNotificationSnapshot`, `snapshotNotificationState()`, `stopStorageLockedAndStopEngine()`, `tryAcquireCameraShutdownToken()`, `onCameraStarted()`, `onCreate()`, `onStartCommand()`, `handleDataSyncTimeout()`, `handleStartStorage()`, `handleStopStorage()`, `handleStartCamera()`, `handleStopCamera()`, `handleStopAll()`, `stopSupervisorIfNoEngines()`, `promoteToForeground()`, `calculateForegroundServiceType()`, `updateNotification()`, `buildStatusText()`, `buildNotification()`, `acquireWakeLock()`, `releaseWakeLock()`, `acquireWifiLock()`, `releaseWifiLock()`, `onDestroy()` |
| `Android app/Android app code/android/app/src/test/kotlin/net/remotenode/fileserver/PlatformSupervisorServiceTest.kt` | Added Scenarios `test70` through `test79` |
| `Android app/Android app code/test/unit/platform_supervisor_test.dart` | Added 3 Phase 21.7.1 Dart unit tests |

---

## 3. Simultaneous Operation Behavior

- Starting Storage (`ACTION_START_STORAGE`) acquires `storageLifecycleLock`, advances `activeStorageGeneration`, starts `LocalServerEngine`, and updates only Storage flags (`isStorageActive`, `storageServerState`) and `supervisorState` (`RUNNING`), leaving `isCameraActive`, `cameraServerState`, `cameraSupervisionState`, `activeCameraGeneration`, and `activeCameraEngine` untouched.
- Starting Camera (`requestCameraForegroundPromotion` -> `ACTION_START_CAMERA` -> `CameraCaptureEngine.startCapture()`) reserves and commits only Camera supervision and capture generations, promoting the foreground service bitmask to include `FOREGROUND_SERVICE_TYPE_CAMERA` alongside Storage's `FOREGROUND_SERVICE_TYPE_SPECIAL_USE` (and `DATA_SYNC` when active or API < 35).
- Tunnel reconnects (`RemoteNodeTunnelManager.handleNetworkEvent` -> `tunnelListener`) refresh notification text only while `isStorageActive && !isSupervisorStopping` under a consistent snapshot, keeping `FOREGROUND_SERVICE_TYPE_CAMERA` intact whenever Camera is active.

---

## 4. Independent Shutdown Behavior

1. **Stopping Camera while Storage is running:** `handleStopCamera` stops only Camera (scoped to `captureGen` for automatic/error teardown, or explicit engine stop/release for user `"Stop Camera"`), preserves WakeLock/WifiLock and tunnel/Storage state, demotes FGS type to Storage-only, and refreshes notification `9001` without stopping `PlatformSupervisorService`.
2. **Stopping Storage while Camera is capturing:** `stopStorageLockedAndStopEngine()` and `handleStopStorage()` stop `LocalServerEngine` and `RemoteNodeTunnelManager` under their respective locks (`storageLifecycleLock`, `tunnelLifecycleLock`), preserve WakeLock/WifiLock while Camera is active or promoting, demote FGS type to `FOREGROUND_SERVICE_TYPE_CAMERA` only, and maintain the foreground supervisor.
3. **Camera startup failure while Storage is running:** If `promoteToForeground` fails (`CAMERA_FGS_REJECTED`) or `CameraCaptureEngine.startCapture()` throws / hits HAL timeout, Camera rolls back cleanly (`isCameraActive = false`, `cameraSupervisionState = IDLE`), while Storage remains `RUNNING` and notification/FGS demotes cleanly to Storage-only.
4. **Storage startup failure while Camera is active:** `handleStartStorage()` records `storageServerState = "START_FAILED"`, retains `supervisorState = "RUNNING"`, keeps Camera locks and FGS type `CAMERA` untouched, and does not trigger supervisor shutdown; if Camera is also inactive, it releases locks and shuts down cleanly without leaving an idle foreground service.
5. **Camera recovery while Storage reconnects:** `CameraConnectionRecoveryCoordinator` and `RemoteNodeTunnelManager` operate on completely disjoint locks, state models, and generation counters.
6. **Concurrent stop requests for both engines:** Synchronized via non-inverting locks and `stopStorageLockedAndStopEngine()` + `tryAcquireCameraShutdownToken()` / `handleStopAll()` (single final `stopSupervisorIfNoEngines()` arbitration).
7. **Supervisor shutdown with one engine active:** `stopSupervisorIfNoEngines()` refuses shutdown whenever either `isStorageActive`, `isCameraActive`, `isCameraPromotionInFlight`, `queuedCameraPromotionAfterShutdown`, or an active/pending `CaptureGenerationCoordinator` state exists.
8. **Stale callbacks from either engine:** `activeStorageGeneration` / `targetStorageGeneration` fences stale Storage starts/stops and `SupervisorTeardownCoordinator` workers; `CameraShutdownToken`, `cameraSupervisionGeneration`, and `CaptureGenerationCoordinator` epochs fence stale Camera stops and errors.

---

## 5. Foreground-Service and Notification Coordination

- `PlatformSupervisorService` is the single active foreground notification owner (`NOTIFICATION_ID = 9001`); `RemoteNodeServerService` uses an isolated legacy ID (`9002`) so its trampoline `stopSelf()` cannot cancel the supervisor notification.
- `snapshotNotificationState()` reads `isStorageActive`, `isCameraActive`, `isDataSyncActive`, `activePort`, and `isSupervisorStopping` under a single `supervisorLock` critical section so status text, FGS bitmask (`SPECIAL_USE`, `DATA_SYNC`, `CAMERA`), and non-destructive `"Stop Storage"` / `"Stop Camera"` notification actions always match.
- Stopping one engine updates notification `9001` and promotes with the remaining engine's FGS bitmask; zero active engines triggers `stopForeground(STOP_FOREGROUND_REMOVE)` and `stopSelfResult(latestStartId)` (or `stopSelf()`).
- Re-binding `CameraEngineHandler.captureEngine.stateListener` on subsequent operations prevents a notification `"Stop Camera"` from permanently breaking Flutter capture state callbacks when Storage keeps the app process alive.

---

## 6. Boot Restoration Restrictions

- Inspected `BootReceiver.kt`: restores **Storage only** (`ACTION_START_STORAGE`) on API < 35 when `getDesiredServerEnabled(context)` is true, suppresses `BOOT_COMPLETED` `dataSync` FGS launch on API 35+ with `KEY_BOOT_RESTORE_SUPPRESSED`, and **never** starts Camera.
- Inspected `PlatformSupervisorService.onStartCommand(intent = null)`: OS sticky process recreation restores Storage only if `storageDesired || tunnelDesired`; otherwise stops cleanly if `!isCameraSupervisionActiveOrPromoting()`, never auto-starting Camera or fabricating an active Camera state.
- Inspected Dart `CameraStateNotifier`: `startCapture()` is invoked only via explicit user action or user-triggered `applyConfigurationAndRestartCapture()`, never from init/boot/resume/reconciliation.

---

## 7. Lock Ordering and Generation Ownership

Enforced strict lock hierarchy across the platform layer (zero lock inversions):
- **Level 1 (Domain Locks, never nested with each other):** `PlatformSupervisorService.storageLifecycleLock`, `PlatformSupervisorService.tunnelLifecycleLock`, `CameraCaptureEngine.captureLifecycleLock`
- **Level 2:** `PlatformSupervisorService.supervisorLock` (never held across blocking `LocalServerEngine.start/stop`, `RemoteNodeTunnelManager.start/stop`, `CameraCaptureEngine.stopCapture/release`, or `ServiceCompat.startForeground` calls)
- **Level 3:** `CaptureGenerationCoordinator.stateLock`
- **Level 4 (Leaf Locks):** `CaptureSessionContext.cleanupLock`, `SessionClosureBarrier.lock`, `PlatformSupervisorService.wakeWifiLock`

---

## 8. Tests Authored and Execution Status

**Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.`

### Kotlin Unit Tests (`PlatformSupervisorServiceTest.kt`, Scenarios 70–79)
- `test70_camera_remains_active_and_untouched_after_storage_shutdown`
- `test71_storage_remains_active_and_fgs_demoted_after_camera_shutdown`
- `test72_both_engines_simultaneous_operation_and_fgs_snapshot`
- `test73_storage_startup_failure_does_not_stop_active_camera`
- `test74_camera_failure_does_not_stop_active_storage`
- `test75_foreground_service_type_transitions_preserve_surviving_engine`
- `test76_stale_callbacks_from_either_engine_cannot_terminate_newer_generation`
- `test77_concurrent_storage_and_camera_shutdown_preserves_state_and_lock_order`
- `test78_teardown_coordinator_reset_and_idempotent_idle_shutdown_token`
- `test79_boot_and_process_recreation_never_auto_starts_camera`

### Dart Unit Tests (`test/unit/platform_supervisor_test.dart`)
- `'camera state remains unaffected when storage stops independently'`
- `'storage reports inactive when only camera supervisor is running'`
- `'app resume and process recreation sync never auto-starts camera capture'`

---

## 9. Static Inspection Findings

- Confirmed zero references to `camera_engine` / Camera classes inside Storage/Setup/Remote Dart services and zero references to `server_engine` / Storage classes inside `lib/features/camera/**`.
- Confirmed `RemoteNodeTunnelManager` listeners notify UI/supervisor notification updates only and never stop or alter Camera hardware or generation state.
- Confirmed `handleStartCamera()` now clears `isCameraPromotionInFlight = false` inside the `catch` rollback path **before** invoking `stopSupervisorIfNoEngines()` when Storage is idle, preventing a stuck `isCameraPromotionInFlight == true` guard from blocking shutdown on FGS rejection.
- Confirmed `SupervisorTeardownCoordinator.reset()` is invoked cleanly in `onDestroy()` (when completed and not executing) and `onCreate()` so service restarts within the same process never inherit an exhausted teardown flag.

---

## 10. Remaining Risks and Dependencies for Subsequent Phase 21.7 Batches

- **Thermal and Memory Auto-Downscaling (Deferred Future Phase 21.7 Batch):** Simultaneous Storage I/O/tunnel traffic and H.264 MediaCodec Camera encoding share device CPU, memory, and thermal headroom; temperature/memory observers and adaptive FPS/bitrate throttling remain intentionally deferred to a later Phase 21.7 batch.
- **Notification Action State Sync Without Activity:** When the user taps `"Stop Storage"` directly on the persistent notification while the app UI is closed, `PlatformSupervisorService` and `LocalServerEngine` stop truthfully, and `MainActivity`/`SetupStateNotifier` rely on foreground resume status sync (`getServerStatus()`) to reflect the stopped state upon reopening.
- **Unexecuted Tests:** All new Kotlin and Dart tests are write-only per policy and must be compiled and verified during Phase 28 consolidated testing.
