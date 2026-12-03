# ZDEXCLOUD — PHASE 21.6.3.2.6 ENGINEERING REPORT
## CAMERA REPLACEMENT HANDOFF, FAILURE ROLLBACK & ACTIVE-CONTEXT OWNERSHIP

**Parent Phase:** Phase 21.6 — Camera Reconnection, Status & Settings  
**Sub-Phase:** Phase 21.6.3.2.6  
**Prerequisite:** Phase 21.6.3.2.5 Completed  
**Execution Policy:** Write-Only Testing & Static Source Inspection  
**Test Execution Status:** STRICTLY PROHIBITED — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28

---

## 1. Executive Summary & Problem Resolution

### 1.1 The Lifecycle Contradiction
Phase 21.6.3.2.5 introduced an internal contradiction regarding active-context ownership during camera replacement:
- **Scenario 3** stated that `advanceGeneration()` atomically retires the old active context ($Ctx_A$) and commits ownership to the replacement ($Ctx_R$).
- **Scenario 4** stated that a hardware-open failure followed by `abortPendingStart()` preserves the old active context.

These two assertions are mutually exclusive if `advanceGeneration()` retires $Ctx_A$ before replacement hardware initialization succeeds. In Android Camera2, once an active CameraDevice is closed and its surfaces released, it cannot be magically restored or rolled back without a completely new initialization cycle.

### 1.2 The Technical Resolution: Explicit Two-Stage Handoff Boundary
In Phase 21.6.3.2.6, the handoff boundary is explicitly defined, formally partitioned, and implemented:

1. **Stage 1: Pre-Handoff (Reservation & FGS Promotion Phase)**
   - Triggered by `reservePendingStart()`.
   - The active context $Ctx_A$ remains **fully authorized, operational, and streaming** (`isStopped == false`, `isGenerationActive(Ctx_A) == true`, `currentState == CAPTURING`).
   - Active telemetry (`activeCameraId`, `activeWidth`, etc.) remains strictly bound to $Ctx_A$.
   - Any failure during this phase (FGS promotion rejected/timed out, cancellation, permission check failure) triggers `abortPendingStart(reservedGen)`. Because $Ctx_A$ was never stopped or touched, **$Ctx_A$ is genuinely preserved without interruption**.
2. **Stage 2: The Irreversible Handoff (Commit Point)**
   - Occurs strictly inside `CameraCaptureEngine.startCapture()` at the invocation of `advanceGeneration()`.
   - `advanceGeneration()` retires $Ctx_A$ (`Ctx_A.isStopped = true`), consumes `pendingGeneration`, establishes $Ctx_R$ as `currentContext`, and updates active telemetry.
   - Immediately following `advanceGeneration()`, `oldCtxToRelease?.releaseAll()` releases $Ctx_A$'s Camera2 hardware and surfaces outside coordinator locks.
   - **This handoff is strictly irreversible**.
3. **Post-Handoff Failure Handling**
   - Any failure occurring after `advanceGeneration()` (Camera2 `openCamera` synchronous exception, HAL `onError` callback, `onDisconnected`, session configuration failure, frame start timeout) belongs strictly to $Ctx_R$.
   - The coordinator invokes `handleHalError(sessionCtx, ...)` before `sessionCtx.releaseAll()`.
   - $Ctx_A$ is **NOT restored** (it was already retired and released).
   - The coordinator cleanly and truthfully enters `CaptureState.ERROR`, clearing `currentContext = null`.
   - `abortPendingStart()` is neither valid nor attempted post-handoff because the reservation was already consumed.

---

## 2. Actual Production Call Sequence with Source References

The complete replacement and start sequence follows a strict 10-step lifecycle across Flutter PlatformChannels and native Android services:

```mermaid
sequenceDiagram
    autonumber
    participant UI as Flutter Dart UI / StateNotifier
    participant Handler as CameraEngineHandler.kt
    participant Supervisor as PlatformSupervisorService.kt
    participant Coord as CaptureGenerationCoordinator.kt
    participant Engine as CameraCaptureEngine.kt
    participant HAL as Android Camera2 HAL

    UI->>Handler: startCapture / switchCamera (PlatformChannel)
    Note over Handler,Coord: [Stage 1: Pre-Handoff Reservation]
    Handler->>Coord: reservePendingStart(targetCameraId, width, height, fps)
    Note over Coord: Generates Gen_R; stores pending params<br/>Active Ctx_A remains CAPTURING & authorized!
    Handler->>Supervisor: requestCameraForegroundPromotion(activity, callback)
    Note over Supervisor: Asynchronous FGS promotion verification
    Supervisor-->>Handler: Promotion Success (callback on UI thread)
    Handler->>Coord: isPendingStartValid(Gen_R) -> true

    Note over Handler,Engine: [Stage 2: Irreversible Handoff & Commit]
    Handler->>Engine: startCapture(..., reservedGeneration = Gen_R)
    Engine->>Coord: advanceGeneration(..., reservedGeneration = Gen_R)
    Note over Coord: Ctx_A.isStopped = true (Retired!)<br/>pendingGen = null (Consumed!)<br/>currentContext = Ctx_R (Gen_R)<br/>currentState = OPENING
    Engine->>Engine: oldCtxToRelease?.releaseAll() (Outside lock!)
    Note over Engine,HAL: Ctx_A CameraDevice & Surfaces Closed!

    Note over Engine,HAL: [Stage 3: Hardware Initialization & Configuration]
    Engine->>HAL: cameraManager.openCamera(selectedId, StateCallback, handler)
    HAL-->>Engine: onOpened(camera)
    Engine->>Coord: authorizeOnOpened(Ctx_R) -> true (State -> CONFIGURING)
    Engine->>HAL: camera.createCaptureSession(surfaces, SessionStateCallback, handler)
    HAL-->>Engine: onConfigured(session)
    Engine->>Coord: authorizeOnConfigured(Ctx_R) -> true
    Engine->>HAL: session.setRepeatingRequest(previewRequest, CaptureCallback, handler)
    HAL-->>Engine: onCaptureStarted(timestamp, frameNumber)
    Engine->>Coord: onCaptureRequestStarted(Ctx_R, ...)
    HAL-->>Engine: SurfaceTexture.onFrameAvailable()
    Engine->>Coord: onPreviewFrameAvailable(Ctx_R)
    Note over Coord: currentState = CAPTURING<br/>Replacement Fully Operational!
```

### Source Code References:
1. `reservePendingStart`: [`CameraEngineHandler.kt:182`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraEngineHandler.kt#L182)
2. FGS Promotion Request: [`CameraEngineHandler.kt:191`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraEngineHandler.kt#L191)
3. `advanceGeneration` & Old Context Retirement: [`CameraCaptureEngine.kt:241`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraCaptureEngine.kt#L241)
4. Old Context Resource Release (`releaseAll`): [`CameraCaptureEngine.kt:250`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraCaptureEngine.kt#L250)
5. Native `openCamera`: [`CameraCaptureEngine.kt:379`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraCaptureEngine.kt#L379)
6. `onOpened` & `authorizeOnOpened`: [`CameraCaptureEngine.kt:380, 418`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraCaptureEngine.kt#L380)
7. Capture Session Creation: [`CameraCaptureEngine.kt:432, 532`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraCaptureEngine.kt#L432)
8. `onConfigured` & `authorizeOnConfigured`: [`CameraCaptureEngine.kt:539`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraCaptureEngine.kt#L539)
9. Capture Request Submission: [`CameraCaptureEngine.kt:566`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraCaptureEngine.kt#L566)
10. Preview Frame Availability Verification: [`CameraCaptureEngine.kt:323`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraCaptureEngine.kt#L323)

---

## 3. The Selected Handoff Boundary & Technical Justification

### 3.1 Why Make-Before-Break is Unsupported in Hardware
The question of whether replacement preparation can occur concurrently while the old context remains active was thoroughly evaluated against Android Camera2 hardware specifications:
1. **Concurrent Camera Limitations**: Across Android, concurrent opening of multiple `CameraDevice` instances is restricted. Even on Android 11+ devices with concurrent streaming support, hardware pipelines share ISP bandwidth, and opening a second camera without specific multi-camera stream combinations results in `ERROR_MAX_CAMERAS_IN_USE` or OS eviction (`onDisconnected()`) of the first camera.
2. **Reconfiguration on the Same Sensor**: When switching resolution, framerate, or encoder profile on the *same* physical sensor (e.g. Back 720p $\to$ Back 1080p), Android CameraManager strictly rejects opening the same Camera ID twice with `ERROR_CAMERA_IN_USE`.
3. **Execution Reality**: In `CameraCaptureEngine.kt` at line 250, `oldCtxToRelease?.releaseAll()` is called prior to calling `openCamera()`.

Therefore, the system is strictly **break-before-make** at the hardware level.

### 3.2 The Exact Handoff Boundary
The irreversible handoff boundary is **`advanceGeneration()`**.
- **Before `advanceGeneration()`**: No hardware changes have occurred. The old context is completely intact. Aborting preserves the old context.
- **At `advanceGeneration()`**: Ownership transfers to the replacement. The old context is retired and released.
- **After `advanceGeneration()`**: The old context is gone. Any subsequent failure transitions the coordinator to `CaptureState.ERROR`. Rollback to the retired context is neither possible nor reported.

---

## 4. State-Transition Table Across All Replacement Lifecycle States

| State / Operation | Trigger / Method | Active Context ($Ctx_A$) | Replacement Context ($Ctx_R$) | Pending Gen | Coordinator State | Telemetry Displayed | Callback Authority |
|---|---|---|---|---|---|---|---|
| **1. Baseline Active** | Initial capture open | Gen $A$ (Active) | None | `null` | `CAPTURING` | Camera $A$ parameters | $Ctx_A$ only |
| **2. Reservation (Pre-Handoff)** | `reservePendingStart()` | Gen $A$ (Active, `!isStopped`) | Not created | Gen $R$ | `CAPTURING` | Camera $A$ parameters | $Ctx_A$ only |
| **3. Pre-Handoff Abort** | `abortPendingStart(Gen_R)` | Gen $A$ (Active, `!isStopped`) | None | `null` | `CAPTURING` | Camera $A$ parameters | $Ctx_A$ only |
| **4. Pre-Handoff Supersession** | `reservePendingStart(Gen_R2)` | Gen $A$ (Active, `!isStopped`) | None | Gen $R2$ | `CAPTURING` | Camera $A$ parameters | $Ctx_A$ only |
| **5. Handoff Commit** | `advanceGeneration(Gen_R)` | Gen $A$ (`isStopped = true`, released) | Gen $R$ (`currentContext`, `!isStopped`) | `null` | `OPENING` | Camera $R$ parameters | $Ctx_R$ only |
| **6. Configuration & Frame Ready** | `onConfigured` + `onPreviewFrame` | Retired | Gen $R$ (Active) | `null` | `CAPTURING` | Camera $R$ parameters | $Ctx_R$ only |
| **7. Post-Handoff Failure** | `handleHalError(Ctx_R)` | Retired | Gen $R$ (`isStopped = true`, released, `currentContext = null`) | `null` | `ERROR` | Camera $R$ parameters + error | None |
| **8. Stop During Replacement** | `stopSession()` | Gen $A$ (`isStopped = true`, released, `currentContext = null`) | Cancelled / Cleared | `null` | `IDLE` | Cleared / `IDLE` | None |

---

## 5. Comprehensive Failure-Point Recovery Matrix

```
[Start Replacement Request]
        │
        ▼
   reservePendingStart()
        │
        ├────────────────────────────────────────┐
        ▼                                        ▼
[Pre-Handoff Failures]                  [FGS Promotion Confirmed]
• FGS Rejected / Timed Out                       │
• Permission Denied                              ▼
• User Cancelled                        advanceGeneration() ◄── [IRREVERSIBLE HANDOFF BOUNDARY]
• Superseded by New Start                        │
        │                                        ├───────────────────────────────────┐
        ▼                                        ▼                                   ▼
abortPendingStart()                      oldCtx.releaseAll()                 [Post-Handoff Failures]
        │                                        │                           • openCamera throws
        ▼                                        ▼                           • HAL onError (IN_USE/DEVICE)
Ctx_A Preserved & Continues              cameraManager.openCamera()          • HAL onDisconnected
State: CAPTURING                                 │                           • onConfigureFailed
Telemetry: Ctx_A                                 ▼                           • Frame Start Timeout
                                         onOpened()                                  │
                                                 │                                   ▼
                                                 ▼                           handleHalError(Ctx_R)
                                         configureCaptureSession()                   │
                                                 │                                   ▼
                                                 ▼                           Ctx_R.releaseAll()
                                         onConfigured()                      currentContext = null
                                                 │                           State: ERROR
                                                 ▼                           Telemetry: Error message
                                         onPreviewFrameAvailable()           Ctx_A NOT restored!
                                                 │
                                                 ▼
                                         Capture Operational (CAPTURING)
```

### Detailed Failure Recovery Specifications:
1. **FGS Promotion Rejection / Timeout**: Occurs pre-handoff. `abortPendingStart(reservedGen)` resets pending reservation; $Ctx_A$ is preserved and continues streaming.
2. **Permission Check Failure at `startCapture`**: Occurs pre-handoff. `abortPendingStart(reservedGen)` clears reservation; $Ctx_A$ remains operational; caller receives `PERMISSION_DENIED`.
3. **Native `openCamera` Throws Exception**: Occurs post-handoff. $Ctx_A$ was already retired and released. $Ctx_R$ invokes `handleHalError(sessionCtx, ...)` and `sessionCtx.releaseAll()`. State becomes `ERROR`. $Ctx_A$ is NOT restored.
4. **Camera HAL Disconnect (`onDisconnected`)**: Occurs post-handoff. $Ctx_R$ invokes `handleHalError(...)` and `sessionCtx.releaseAll()`. State becomes `IDLE`/`ERROR`. $Ctx_A$ is NOT restored.
5. **Camera HAL Device Error (`onError`)**: Occurs post-handoff. $Ctx_R$ invokes `handleHalError(...)` and `sessionCtx.releaseAll()`. State becomes `ERROR`. $Ctx_A$ is NOT restored.
6. **Capture-Session Configuration Failure (`onConfigureFailed`)**: Occurs post-handoff. $Ctx_R$ invokes `handleHalError(...)` and `sessionCtx.releaseAll()`. State becomes `ERROR`. $Ctx_A$ is NOT restored.
7. **Frame Availability Timeout (`FRAME_START_TIMEOUT`)**: Occurs post-handoff. Context times out via `handleTimeout(...)` and releases $Ctx_R$. State becomes `ERROR`. $Ctx_A$ is NOT restored.

---

## 6. Generation & Resource-Ownership Analysis

### 6.1 State and Context Isolation
- **Lock Ordering**: State transitions and context replacement execute strictly under `stateLock` in `CaptureGenerationCoordinator.kt`.
- **Resource Release Lock Freedom**: In accordance with Phase 21.5.1.7, all CameraDevice closures, surface releases, encoder teardowns, and closure barrier callbacks execute **completely outside of `stateLock` and `cleanupLock`** to prevent Binder/HandlerThread deadlocks.
- **Closure Barrier Integrity**: `SessionClosureBarrier` maintains an immutable reference to its owning `CameraDevice` and session index. Old barriers released during `oldCtxToRelease?.releaseAll()` release only resources belonging to their bound owner.
- **Account Generation Fencing**: As verified in Phase 21.6.3.2.5, every authentication boundary increments `_registrationGeneration`, invalidating any in-flight stop operation.

---

## 7. Exact Files Modified

1. **[`CameraCaptureEngine.kt`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraCaptureEngine.kt#L484-L491)**:
   - Updated the `startCapture()` failure catch block to invoke `coordinator.handleHalError(sessionCtx, "START_CAPTURE_FAILED", msg)` *before* `sessionCtx.releaseAll()`.
   - Guaranteed that post-handoff synchronous exceptions cleanly transition the coordinator to `CaptureState.ERROR` and set `currentContext = null` under lock before resources are cleaned up.
2. **[`CaptureGenerationCoordinatorTest.kt`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/test/kotlin/net/remotenode/fileserver/camera/CaptureGenerationCoordinatorTest.kt#L2060-L2165)**:
   - Added **Scenario 78 (`test78_failure_after_handoff_does_not_restore_retired_context`)**: Verifies that failure after `advanceGeneration()` transitions to `CaptureState.ERROR` and does NOT falsely report the retired context as operational.
   - Added **Scenario 79 (`test79_active_telemetry_unchanged_until_handoff`)**: Verifies that active telemetry remains strictly bound to the running capture throughout the reservation phase and transitions to replacement parameters only upon handoff.
   - Added **Scenario 80 (`test80_fgs_rejection_before_handoff_preserves_active_context_and_telemetry`)**: Verifies that pre-handoff FGS rejection clears the reservation and preserves active capture and telemetry.
3. **[`camera_status_reconciliation_test.dart`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/test/unit/camera_status_reconciliation_test.dart#L4060-L4145)**:
   - Added `Phase 21.6.3.2.6: Replacement Handoff Boundary & Failure Rollback` test group:
     - **Test 1**: Start capture failure before handoff preserves existing active capture state.
     - **Test 2**: Failure after handoff transitions to error and does NOT restore retired context.
     - **Test 3**: Stale callbacks cannot commit a superseded replacement.

---

## 8. Test Suite Summary & Write-Only Verification Inventory

All tests authored and updated are strictly write-only and annotated:
`NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28`

### 8.1 Native Kotlin Unit Tests (`CaptureGenerationCoordinatorTest.kt`)
- `test69_reservePendingStart_replaces_and_invalidates_previous_reservation`
- `test70_delayed_fgs_promotion_cannot_continue_after_replacement`
- `test71_abortPendingStart_old_cannot_abort_newer_reservation`
- `test72_abortPendingStart_while_active_context_exists_preserves_active_context`
- `test73_stale_open_callback_for_invalidated_reservation_is_rejected`
- `test74_concurrent_reservation_and_abort_preserve_ownership`
- `test75_stale_pending_callbacks_cannot_mutate_active_capture`
- `test76_successful_replacement_transitions_ownership_exactly_once`
- `test77_stopSession_during_pending_replacement_stops_both_cleanly`
- `test78_failure_after_handoff_does_not_restore_retired_context` *(New)*
- `test79_active_telemetry_unchanged_until_handoff` *(New)*
- `test80_fgs_rejection_before_handoff_preserves_active_context_and_telemetry` *(New)*

### 8.2 Dart Unit Tests (`camera_status_reconciliation_test.dart`)
- **Phase 21.6.3.2.6 Group**:
  - `Test 1: Start capture failure before handoff preserves existing active capture state`
  - `Test 2: Failure after handoff does NOT restore retired context`
  - `Test 3: Stale callbacks cannot commit a superseded replacement`

---

## 9. Confirmation of Invariants & Boundaries

- **Storage Engine**: Zero modifications. Storage file server and gateway operations remain strictly isolated.
- **Phase 21.5 Camera2 Closure Barriers**: `SessionClosureBarrier`, immutable `owningDevice`, and asynchronous release locks remain intact and unmodified.
- **Phase 22 Media Gate**: Local hardware capture produces raw frames for preview texture display and encoder diagnostics only; no remote streaming or online status is reported.
- **Zero Test Execution**: Adhered to strictly. No tests, compilers, or analyzers were executed.

---

## 10. Phase Sign-Off & Next Steps

Phase 21.6.3.2.6 has resolved the active-context handoff contradiction, established the exact two-stage boundary, and aligned both native and Dart implementations with hardware reality.

Awaiting user review and authorization before proceeding to Phase 21.6.4 or subsequent phases.
