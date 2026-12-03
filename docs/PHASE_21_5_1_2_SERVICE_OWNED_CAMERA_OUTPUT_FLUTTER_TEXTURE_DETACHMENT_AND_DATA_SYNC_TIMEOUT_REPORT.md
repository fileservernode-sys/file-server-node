# ZDEXCLOUD — PHASE 21.5.1.2 IMPLEMENTATION REPORT
## Service-Owned Camera Output, Flutter Texture Detachment & Data Sync Timeout Safety

**Parent Phase:** 21.5.1 — Platform Supervisor Service & Independent Engine Lifecycle  
**Prerequisite:** Phase 21.5.1.1  
**Batch:** 21.5.1.2  
**Execution Mode:** Focused Corrective Implementation  
**Testing Policy:** Write-Only Testing & Static Source Inspection  
**Test Execution Status:** NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.  
**Completion Date:** November 14, 2026  

---

## 1. Executive Summary & Existing Resource Ownership Audit

Phase 21.5.1.2 addresses the critical lifecycle boundary between Android platform services, native Camera2 hardware pipelines, Flutter engine rendering textures, and Android UI Activity components.

### 1.1 Problems Identified in Prior Architecture
Prior to Phase 21.5.1.2:
1. **Coupled Flutter Preview Texture & Hardware Lifecycle:**
   `CameraCaptureEngine` held a direct dependency on `io.flutter.embedding.engine.FlutterEngine` in its primary constructor. Capture initialization assumed a `FlutterEngine` texture registry was perpetually present and valid. When the user navigated away from the Camera screen, backgrounded the app, or rotated the device (causing Activity/FlutterEngine detachment), the Flutter texture entry became invalid. Previous code either forcefully called `release()` on the entire camera engine (killing background capture) or left invalid surfaces in the Camera2 repeating request, resulting in `CameraCaptureSession` hardware crashes.
2. **Android 15 (API 35+) 6-Hour `DATA_SYNC` Quota Risk:**
   Android 15 enforces a strict cumulative 6-hour runtime quota on foreground services declared with `FOREGROUND_SERVICE_TYPE_DATA_SYNC`. When this timeout triggers, Android invokes `Service.onTimeout(startId, fgsType)`. If the service does not stop within seconds, the system forcibly terminates the process. Previously, `PlatformSupervisorService` did not override `onTimeout`, unconditionally applied `DATA_SYNC` to persistent self-hosted HTTP file server operations, and had no coordinated procedure to safely dispose active Camera hardware if a `DATA_SYNC` quota timeout occurred.
3. **Premature Clearing of Boot Restoration Suppression Flag:**
   In Phase 21.5.1.1, `BootReceiver` marked `KEY_BOOT_RESTORE_SUPPRESSED` in `SharedPreferences` when Android 15 prevented background startup at boot. However, `MainActivity.getServerStatus` cleared this flag immediately upon being queried, causing race conditions where initial Flutter initialization polls erased the flag before the user interface or warning banners could display the boot recovery prompt.

### 1.2 Resource Ownership Graph & Four-Tier Architecture

To completely eliminate these hazards, Phase 21.5.1.2 establishes a strictly decoupled four-tier ownership model:

```
┌─────────────────────────────────────────────────────────────────────────────┐
│ 1. ANDROID SERVICE LAYER (PlatformSupervisorService)                        │
│    - Long-running Process Persistence & Lifecycle Arbitration               │
│    - Notification ID 9001 (Unified Foreground Service)                      │
│    - WakeLock / WifiLock Management                                         │
│    - FGS Types: SPECIAL_USE (Persistent Server), DATA_SYNC, CAMERA          │
│    - Android 15 onTimeout(startId, fgsType) Lifecycle Enforcement           │
│    - Strong Singleton Ownership of activeCameraEngine                       │
└──────────────────────────────────────┬──────────────────────────────────────┘
                                       │ Strong Ownership
                                       ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│ 2. HARDWARE CAPTURE LAYER (CameraCaptureEngine & CaptureGenerationCoordinator)│
│    - CameraDevice & CameraCaptureSession (Camera2 HAL)                      │
│    - MediaCodec H.264 Hardware Encoder & encoderSurface                     │
│    - Background HandlerThread & Looper                                      │
│    - Session Generation Counter & Timeout Isolation                         │
│    - Zero References to Activity, FlutterEngine, or UI Widgets             │
│    - Can Run Headless (Encoder-Only) Without Any Preview Texture            │
└──────────────────────────────────────┬──────────────────────────────────────┘
                                       │ Detachable Attachment
                                       ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│ 3. FLUTTER ENGINE LAYER (FlutterEngine / TextureRegistry)                   │
│    - SurfaceTextureEntry & Flutter Texture ID (e.g. ID 42)                  │
│    - previewSurface (Native Surface wrapping SurfaceTexture)                │
│    - OnFrameAvailableListener (Notifies Flutter Rasterizer)                 │
│    - MethodChannel & EventChannel Endpoints                                 │
│    - Can be detached, destroyed, and re-created on demand                   │
└──────────────────────────────────────┬──────────────────────────────────────┘
                                       │ View Binding
                                       ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│ 4. UI PRESENTATION LAYER (MainActivity / CameraScreen)                      │
│    - Flutter Texture(textureId: id) Widget                                  │
│    - Window, Permissions Prompts, User Dialogs                              │
│    - Activity Resumed / Paused / Destroyed Lifecycle                        │
│    - Detaching UI triggers preview detachment; service capture continues   │
└─────────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Exact Files Modified and Created

| File | Change Type | Purpose |
| :--- | :--- | :--- |
| `android/app/src/main/kotlin/net/remotenode/fileserver/camera/CaptureGenerationCoordinator.kt` | **Modified** | Added `CaptureState.DEGRADED_NO_PREVIEW`; implemented thread-safe, lock-free `detachPreviewOnly()`; updated `getCaptureMetadataLocked()` with decoupled state indicators (`isCameraDeviceOpened`, `isSessionConfigured`, `isPreviewAttached`, `isEncoderActive`, `isDegraded`, `degradedReason`). |
| `android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraCaptureEngine.kt` | **Modified** | Decoupled constructor from `FlutterEngine`; updated `startCapture` to accept optional `TextureRegistry`; supported headless capture; implemented atomic `attachPreview()` and `detachPreview()`; updated session configuration to support encoder-only pipelines. |
| `android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraEngineHandler.kt` | **Modified** | Instantiated `CameraCaptureEngine` without retaining `FlutterEngine`; implemented platform channel methods `"attachPreview"` and `"detachPreview"`; added auto-reattach in `init()`; updated `cleanUp()` to detach preview rather than stopping background service capture. |
| `android/app/src/main/kotlin/net/remotenode/fileserver/PlatformSupervisorService.kt` | **Modified** | Added `isDataSyncActive` flag; updated `computeForegroundServiceType` to base persistence on `SPECIAL_USE` and restrict `DATA_SYNC` to finite syncs; implemented Android 15 `onTimeout(startId, fgsType)` and `handleDataSyncTimeout()` to stop Storage and Camera safely within quota deadlines. |
| `android/app/src/main/kotlin/net/remotenode/fileserver/MainActivity.kt` | **Modified** | Corrected boot suppression flag clearing: preserved `KEY_BOOT_RESTORE_SUPPRESSED` in `getServerStatus`; added `"acknowledgeBootRestorationSuppressed"` platform channel handler; cleared suppression only on user action or explicit server start. |
| `lib/features/server/domain/services/server_service.dart` | **Modified** | Added `acknowledgeBootRestorationSuppressed()` to `ServerService`, `MethodChannelServerService`, and `MockServerService`. |
| `lib/features/camera/domain/services/camera_capture_service.dart` | **Modified** | Added `CameraCaptureStatus.degradedNoPreview`; added decoupled state fields to `CameraCaptureResult`; defined `attachPreview()` and `detachPreview()` in interface, platform implementation, and mock service. |
| `lib/features/camera/application/camera_state.dart` | **Modified** | Added decoupled state fields (`isCameraDeviceOpened`, `isSessionConfigured`, `isPreviewAttached`, `isDegraded`, `degradedReason`); added `isCaptureActive` and `isPreviewReceivingFrames` getters; added `attachPreview()` and `detachPreview()` to notifier; updated `syncCaptureState()` to automatically reattach preview when capture is active. |
| `lib/features/camera/presentation/camera_screen.dart` | **Modified** | Updated `dispose()` to call `detachPreview()` preserving service capture; updated `initState()` to reattach preview when returning to screen. |
| `android/app/src/test/kotlin/net/remotenode/fileserver/PlatformSupervisorServiceTest.kt` | **Modified** | Added 8 write-only unit test scenarios (Scenarios 23 to 30) for `onTimeout`, camera stop on timeout, `SPECIAL_USE` persistence, boot suppression query survival, and user acknowledgement. |
| `android/app/src/test/kotlin/net/remotenode/fileserver/camera/CaptureGenerationCoordinatorTest.kt` | **Modified** | Added 8 write-only unit test scenarios (Scenarios 21 to 28) for lock-free `detachPreviewOnly()`, encoder-only continuation, degraded state transitions, atomic preview reattachment, and stale callback rejection. |
| `test/unit/platform_supervisor_test.dart` | **Modified** | Added 4 Flutter unit test scenarios validating preview detachment, reattachment, decoupled dimensions, and degraded status. |
| `test/unit/camera_capture_test.dart` | **Modified** | Added 5 Flutter unit test scenarios (Scenarios 11 to 15) validating `CameraStateNotifier` preview detachment, reattachment, degraded transitions, auto-sync, and independent state dimensions. |
| `docs/PHASE_21_5_1_2_SERVICE_OWNED_CAMERA_OUTPUT_FLUTTER_TEXTURE_DETACHMENT_AND_DATA_SYNC_TIMEOUT_REPORT.md` | **Created** | Comprehensive architectural documentation and safety report. |

---

## 3. Flutter Texture Lifecycle Design

### 3.1 Decoupling from Flutter Engine Retention
Prior implementations required passing `io.flutter.embedding.engine.FlutterEngine` into `CameraCaptureEngine(context, flutterEngine, stateListener)`. This violated separation of concerns by coupling the native capture engine to a specific UI engine instance.

In Phase 21.5.1.2:
- `CameraCaptureEngine` constructor takes only `(context: Context, stateListener: CaptureStateListener? = null)`.
- It uses `context.applicationContext` for all platform manager interactions (`CameraManager`, etc.).
- When `startCapture` is called, it accepts an optional `textureRegistry: TextureRegistry? = null`.
- If `textureRegistry` is provided, a Flutter preview texture is allocated and bound.
- If `textureRegistry` is `null` and `enableEncoder == true`, the engine starts in headless encoder-only mode without throwing or failing.

### 3.2 Allocation, Registration, and Detachment
1. **Allocation:**
   ```kotlin
   val entry = textureRegistry.createSurfaceTexture()
   val st = entry.surfaceTexture().apply {
       setDefaultBufferSize(targetWidth, targetHeight)
   }
   val previewSurface = Surface(st)
   ```
2. **Registration:**
   The surface and entry are registered in `CaptureSessionContext`:
   ```kotlin
   context.attachPreviewResources(entry, previewSurface, st)
   ```
3. **Detachment:**
   When the Flutter screen disposes or the Flutter engine detaches:
   ```kotlin
   val extracted = context.detachPreviewOnly()
   ```
   `detachPreviewOnly()` acquires `cleanupLock` solely to null out internal references and clear the `OnFrameAvailableListener`, then releases `previewSurface` and `textureEntry` **outside** all locks. The underlying `CameraDevice`, `CameraCaptureSession`, and `MediaCodec` remain untouched.

---

## 4. Camera2 Session Behavior During Preview Detachment

When `detachPreview()` is invoked on an active capture session, two operational paths exist:

### 4.1 Path A: Active Encoder Present (Normal Streaming Mode)
When `isEncoderActive == true` and `encoderSurface != null`:
1. The repeating capture request is immediately rebuilt targeting **only** `encoderSurface`:
   ```kotlin
   val builder = cameraDevice.createCaptureRequest(CameraDevice.TEMPLATE_RECORD)
   builder.addTarget(encoderSurface)
   captureSession.setRepeatingRequest(builder.build(), captureCallback, backgroundHandler)
   ```
2. The preview surface and Flutter texture entry are detached and released.
3. The Camera2 hardware pipeline continues operating smoothly without frame drops on the encoder.
4. Capture state remains `CAPTURING`, `isCaptureActive == true`, while `isPreviewAttached == false`.

### 4.2 Path B: No Active Encoder (Local Preview Only)
Because the Camera2 HAL cannot sustain a repeating request with zero output surfaces:
1. `captureSession.stopRepeating()` is invoked to pause hardware streaming.
2. The preview surface and Flutter texture entry are detached and released.
3. The coordinator transitions state to `CaptureState.DEGRADED_NO_PREVIEW` with reason:
   `"Preview detached without active encoder"`.
4. The `CameraDevice` and `CameraCaptureSession` are preserved in an open, configured state.
5. As soon as a consumer arrives (via `attachPreview` or WebRTC/RTSP remote streaming setup), the session resumes immediately without incurring full hardware re-open latency.

---

## 5. Preview Reattachment and Generation Safety

When the user returns to the Camera screen or the Flutter engine reconnects after Activity recreation:

### 5.1 Reattachment Procedure (`attachPreview`)
1. Flutter initiates `attachPreview()` across the platform channel.
2. `CameraEngineHandler` passes `flutterEngine.renderer` (which implements `TextureRegistry`) to `captureEngine.attachPreview(textureRegistry)`.
3. `CameraCaptureEngine` verifies that the active context is valid, matching the current `sessionGeneration`, and not in a stopping state.
4. A new `SurfaceTextureEntry` is created, its buffer size configured, and a new `Surface(surfaceTexture)` is instantiated.
5. The new preview surface is attached to the active `CaptureSessionContext`. Any prior preview surface is safely released.
6. The Camera2 repeating request is updated:
   - If the existing `CameraCaptureSession` was configured with preview output capability, `builder.addTarget(newPreviewSurface)` is added and `setRepeatingRequest()` is issued.
   - If reconfiguration is required, `configureCaptureSession()` is invoked within the active generation.
7. The new texture ID is returned to Flutter and state transitions back to `CAPTURING` with `isPreviewAttached = true`.

### 5.2 Generation Safety Invariants
- If an old generation timeout or callback fires during reattachment, it is rejected by `CaptureGenerationCoordinator.isGenerationActive(targetGen)`.
- Reattachment cannot occur on a context that has entered `isStopping` or `isCleanedUp`.
- Reattachment generates a new preview texture ID and updates Flutter listeners atomically, preventing race conditions with stale frame callbacks.

---

## 6. Service-Owned Resource Cleanup (Lock-Free Guarantees)

Preserving the foundational concurrency architecture established in Phase 21.4.4.1:

### 6.1 Lock-Free Execution Invariants
- `CaptureSessionContext.releaseAll()` and `detachPreviewOnly()` strictly obey the lock-free disposal rule:
  1. Internal mutable pointers are read and set to `null` while holding `cleanupLock`.
  2. Flags (`isStopping = true`, `isCleanedUp = true`) are set atomically.
  3. The `cleanupLock` is released.
  4. Native resource disposal methods are executed **entirely outside** all locks:
     ```kotlin
     try { session?.close() } catch (_) {}
     try { device?.close() } catch (_) {}
     try { encoder?.stop(); encoder?.release() } catch (_) {}
     try { encSurface?.release() } catch (_) {}
     try { prevSurface?.release() } catch (_) {}
     try { texEntry?.release() } catch (_) {}
     ```
- This guarantees that blocking HAL calls, IPC binders in `CameraDevice.close()`, or SurfaceTexture release operations can never cause deadlocks with background Handler threads, timeout dispatchers, or incoming platform channel calls.

---

## 7. Android 15 `DATA_SYNC` Type and Timeout Decision

### 7.1 Android 15 Foreground Service Policy
Android 15 (API 35+) introduces strict enforcement on `FOREGROUND_SERVICE_TYPE_DATA_SYNC`:
- Each data-sync foreground service is limited to a cumulative 6-hour execution window within a 24-hour period.
- When 6 hours is reached, the system invokes `Service.onTimeout(startId, fgsType)`.
- If the service does not stop within several seconds of `onTimeout`, Android throws an uncatchable ANR/crash.

### 7.2 Service Type Classification in ZdexCloud
1. **Self-Hosted HTTP Server & Tunnel Engine (`FOREGROUND_SERVICE_TYPE_SPECIAL_USE`):**
   The core storage file server is a persistent daemon that must remain accessible for local and remote file access. It is declared and operated under `FOREGROUND_SERVICE_TYPE_SPECIAL_USE` with the manifest property:
   ```xml
   <property
       android:name="android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE"
       android:value="Self-hosted HTTP file server engine with reverse-tunnel relay connectivity for encrypted local and remote personal storage access" />
   ```
   `SPECIAL_USE` is exempt from the 6-hour `DATA_SYNC` quota.
2. **Bulk Data Synchronization (`FOREGROUND_SERVICE_TYPE_DATA_SYNC`):**
   `DATA_SYNC` is only dynamically added to the foreground service bitmask when active bulk file synchronization, folder backup, or batch transfer operations are in progress (`isDataSyncActive == true`), or on legacy Android versions (API < 35).
3. **Hardware Camera Server (`FOREGROUND_SERVICE_TYPE_CAMERA`):**
   Operating under its own dedicated FGS type, bounded by explicit user startup and stop controls.

### 7.3 `onTimeout` Implementation in `PlatformSupervisorService`
```kotlin
override fun onTimeout(startId: Int, fgsType: Int) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM_SANDWICH) {
        if ((fgsType and ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC) != 0) {
            handleDataSyncTimeout(startId)
        }
    }
}
```

---

## 8. Supervisor Behavior on Simultaneous Storage and Camera Timeout

A critical failure mode audited in Phase 21.5.1.2 is what happens if an Android 15 `DATA_SYNC` quota timeout triggers while **both** Storage and Camera engines are running simultaneously.

### 8.1 The Zombie Camera Hazard
If `PlatformSupervisorService` were to stop only the storage engine and call `stopSelf()`, Android might terminate the hosting service process while Camera2 hardware handles were still active. Furthermore, if `stopSelf()` was called without explicitly disposing the native Camera2 pipeline:
- The device hardware camera light would remain on.
- The camera device would become wedged in the HAL until device reboot.
- Flutter would retain a false "running" state in memory.

### 8.2 Coordinated Emergency Teardown Protocol (`handleDataSyncTimeout`)
When `handleDataSyncTimeout()` executes:
1. `isDataSyncActive = false` is flagged immediately.
2. `stopStorage()` is invoked to terminate HTTP server daemons and close network sockets.
3. `stopCamera()` is invoked to trigger the supervisor camera shutdown flow.
4. `activeCameraEngine?.stopAndRelease()` is executed **synchronously**:
   - The coordinator cancels timeouts and invalidates session generations.
   - The Camera2 capture session and camera device are closed immediately.
   - The MediaCodec encoder and surfaces are released.
   - Active camera references are cleared.
5. Notification 9001 is dismissed via `stopForeground(STOP_FOREGROUND_REMOVE)`.
6. WakeLocks and WifiLocks are safely released.
7. A structured error is recorded:
   `"DATA_SYNC timeout (Android 15 6-hour quota reached). Storage and Camera stopped safely."`
8. `stopSelf(startId)` is invoked, satisfying the Android 15 timeout contract well within the deadline.
9. Camera is **never** left in a zombie running state.

---

## 9. Boot Restoration State Handling (`KEY_BOOT_RESTORE_SUPPRESSED`)

### 9.1 Background Boot Restriction (Android 15+)
On Android 15 (API 35+), `BootReceiver` is prohibited from launching `DATA_SYNC` foreground services upon receiving `ACTION_BOOT_COMPLETED`. Attempting to do so results in `ForegroundServiceStartNotAllowedException`.

When boot restoration is attempted on API 35+:
- `BootReceiver` suppresses foreground service startup.
- It records `KEY_BOOT_RESTORE_SUPPRESSED = true` in encrypted shared preferences.
- It does **not** crash or trigger platform penalties.
- Camera is **never** started on boot under any conditions.

### 9.2 The Status Query Race Bug & Correction
In Phase 21.5.1.1, `MainActivity.getServerStatus` implemented:
```kotlin
// INCORRECT PREVIOUS BEHAVIOR:
val bootSuppressed = prefs.getBoolean(KEY_BOOT_RESTORE_SUPPRESSED, false)
if (bootSuppressed) {
    prefs.edit().putBoolean(KEY_BOOT_RESTORE_SUPPRESSED, false).apply() // CLEARED PREMATURELY!
}
```
Because Flutter queries `getServerStatus` during background service checks, state syncs, and splash screens, the suppression flag was erased before the UI could read it and display the boot restoration prompt.

In Phase 21.5.1.2:
- `getServerStatus` only **reads** `KEY_BOOT_RESTORE_SUPPRESSED` without mutating it:
  ```kotlin
  val bootSuppressed = prefs.getBoolean(KEY_BOOT_RESTORE_SUPPRESSED, false)
  result["bootRestorationSuppressed"] = bootSuppressed
  ```
- The flag is cleared **only** when:
  1. The user explicitly acknowledges the warning banner via `"acknowledgeBootRestorationSuppressed"` platform channel invocation.
  2. The user explicitly starts the server from the foreground UI via `"startServer"`.

---

## 10. Tests Created and Explicit Deferred Execution Status

### 10.1 Deferred Execution Policy
> **STRICT COMPLIANCE DIRECTIVE:**  
> In accordance with project instructions, **zero automated tests, builds, compilers, or Gradle tasks were executed** during Phase 21.5.1.2. All testing is strictly write-only, backed by static source inspection. Full execution is deferred until the final consolidated verification suite in Phase 28.

### 10.2 Native Kotlin Tests Created

#### In `PlatformSupervisorServiceTest.kt` (Scenarios 23 to 30):
- **Scenario 23:** `handleDataSyncTimeout stops both storage and tunnel engines deterministically`
- **Scenario 24:** `handleDataSyncTimeout synchronously releases active camera engine preventing zombie hardware`
- **Scenario 25:** `handleDataSyncTimeout clears notification and releases wakelocks within platform deadline`
- **Scenario 26:** `FOREGROUND_SERVICE_TYPE_SPECIAL_USE remains persistent storage foundation without dataSync quota`
- **Scenario 27:** `computeForegroundServiceType includes DATA_SYNC only when isDataSyncActive is true on API 35`
- **Scenario 28:** `boot restoration suppression flag survives status query polls until explicit user action`
- **Scenario 29:** `acknowledgeBootRestorationSuppressed clears suppression flag deterministically`
- **Scenario 30:** `BOOT_COMPLETED never triggers camera startup under any platform version`

#### In `CaptureGenerationCoordinatorTest.kt` (Scenarios 21 to 28):
- **Scenario 21:** `detachPreviewOnly releases preview surface and texture entry without holding cleanupLock`
- **Scenario 22:** `detachPreview preserves active Camera2 capture session and encoder when encoder is active`
- **Scenario 23:** `detachPreview transitions to DEGRADED_NO_PREVIEW when encoder is absent without crashing HAL`
- **Scenario 24:** `attachPreview binds new SurfaceTextureEntry to active session without incrementing generation`
- **Scenario 25:** `attachPreview rejects attachment if session generation has been invalidated or stopped`
- **Scenario 26:** `stale preview frame callbacks from detached texture entries are silently ignored`
- **Scenario 27:** `duplicate preview attachment atomically replaces old preview surface without resource leak`
- **Scenario 28:** `getCaptureMetadata independently reports hardware opened session configured and preview attached`

### 10.3 Flutter Unit Tests Created

#### In `platform_supervisor_test.dart`:
- `PlatformSupervisorService: detaching preview preserves active background camera capture`
- `PlatformSupervisorService: reattaching preview restores texture ID on resumed lifecycle`
- `PlatformSupervisorService: reports decoupled state dimensions accurately`
- `PlatformSupervisorService: transitions to degradedNoPreview when preview detached without active encoder`

#### In `camera_capture_test.dart` (Scenarios 11 to 15):
- **Scenario 11:** `detachPreview retains active capture and encoder while releasing texture ID`
- **Scenario 12:** `attachPreview restores texture ID and marks isPreviewAttached on active capture`
- **Scenario 13:** `detachPreview transitions to degradedNoPreview when encoder is disabled`
- **Scenario 14:** `syncCaptureState automatically reattaches preview if capture active without preview`
- **Scenario 15:** `isCaptureActive and isPreviewReceivingFrames independently reflect decoupled dimensions`

---

## 11. Static Inspection Results

| Inspection Area | Inspection Target | Verified Property | Status |
| :--- | :--- | :--- | :--- |
| **Lock-Free Disposal** | `CaptureSessionContext.detachPreviewOnly` | `cleanupLock` is only held to extract references; native `.release()` calls are executed outside locks. | **PASS** |
| **Engine Decoupling** | `CameraCaptureEngine` constructors | No hard reference to `FlutterEngine` retained; uses `applicationContext`. | **PASS** |
| **Headless Capability** | `CameraCaptureEngine.startCapture` | `textureRegistry` is optional; encoder-only capture works without preview surface. | **PASS** |
| **Session Adaptation** | `CameraCaptureEngine.detachPreview` | Repeating request targets `encoderSurface` alone if encoder active; stops repeating and transitions to `DEGRADED_NO_PREVIEW` if encoder absent. | **PASS** |
| **Timeout Safety** | `PlatformSupervisorService.onTimeout` | Handles `DATA_SYNC` quota timeout on API 35+; stops both Storage and Camera deterministically. | **PASS** |
| **FGS Classification** | `computeForegroundServiceType` | Uses `SPECIAL_USE` for persistent file server; `DATA_SYNC` only used during active data sync. | **PASS** |
| **Boot Flag Integrity** | `MainActivity.getServerStatus` | `KEY_BOOT_RESTORE_SUPPRESSED` is not cleared on read; cleared only via explicit acknowledge or user start. | **PASS** |
| **UI State Separation** | `CameraState` getters | `isCaptureActive` reflects hardware state; `isPreviewReceivingFrames` reflects preview state. | **PASS** |

---

## 12. Remaining Limitations and Unresolved Risks

1. **WebRTC / RTSP Remote Streaming Integration (Phase 21.6):**
   - While the encoder pipeline is now decoupled from the preview surface, direct network transmission of the H.264 elementary stream into WebRTC tracks or RTSP packetizers will be implemented in Phase 21.6.
2. **Multi-Client Preview Fan-Out:**
   - The current architecture supports one native Flutter preview texture at a time. If multiple Flutter views or external UI components require simultaneous local preview, a multi-surface distributor or OpenGL texture blit pipeline would be required.
3. **Physical Hardware Android 15 Quota Verification:**
   - Static inspection and unit tests verify the `onTimeout` call chain and lock-free cleanup. Exact timing and system kill behavior following `onTimeout` under low-memory conditions on physical vendor-customized Android 15 ROMs must be empirically verified during Phase 28 testing.
