# ZDEXCLOUD — PHASE 21.6.3.2.9 ENGINEERING REPORT
## COMMIT-REJECTION EXCEPTION ISOLATION & CAMERA STARTUP FAILURE PRESERVATION

**Parent Phase:** Phase 21.6 — Camera Reconnection, Status & Settings  
**Prerequisite:** Phase 21.6.3.2.8 (Unreserved Generation Commit Bypass & Initial-Start Ownership Safety)  
**Execution Mode:** Focused Corrective Implementation & Static Source Audit  
**Testing Policy:** WRITE-ONLY TESTING & STATIC SOURCE INSPECTION  
**Test Execution Status:** **STRICTLY PROHIBITED — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28**

---

## 1. Executive Summary

Phase 21.6.3.2.9 audits and resolves the exception-boundary weakness introduced in Phase 21.6.3.2.8 within `CameraEngineHandler.handleStartCapture()`.

In Phase 21.6.3.2.8, `CameraEngineHandler` caught generic `IllegalStateException` and mapped it directly to the Flutter platform error code `"COMMIT_REJECTED"`. However, multiple standard Android Camera2 and MediaCodec operations executed downstream of coordinator commit—such as `backgroundHandler ?: throw IllegalStateException("Camera background thread is not running")`, framework `CameraManager.openCamera(...)` under certain camera service conditions, and MediaCodec/Surface setup—also throw `IllegalStateException`. Because they shared the same exception base type, genuine post-commit hardware and startup failures were being erroneously misclassified as `"COMMIT_REJECTED"`, even though coordinator generation commit had already succeeded and entered `CaptureState.OPENING`.

To close this correctness gap without compromising any of the nine cases in the Phase 21.6.3.2.8 Commit Decision Matrix:
1. **Dedicated Exception Type:** Introduced `CommitRejectionException : IllegalStateException(message, cause)` in `CaptureGenerationCoordinator.kt`.
2. **Strict Rejection Origin:** Updated all six rejection branches in `CaptureGenerationCoordinator.advanceGeneration()` to throw `CommitRejectionException` exclusively when coordinator commit ownership validation fails.
3. **Narrowed Handler Catch Boundary:** Replaced `catch (e: IllegalStateException)` with `catch (e: CommitRejectionException)` in `CameraEngineHandler.handleStartCapture()`. Any non-rejection `IllegalStateException` or other exception thrown during Camera2 hardware opening, session configuration, or encoder initialization falls through to `catch (e: Exception)` and is reported as `"CAPTURE_ERROR"`.
4. **Post-Commit Failure Preservation:** Verified that when commit succeeds, any synchronous hardware or session initialization error in `CameraCaptureEngine.startCapture()` triggers coordinator `handleHalError(sessionCtx, "START_CAPTURE_FAILED", ...)` and `sessionCtx.releaseAll()`, transitioning the coordinator to terminal `CaptureState.ERROR` rather than leaving it silently stuck in `OPENING`.
5. **Supervisor and Reservation Race Immunity:** Implemented `stopSupervisorIfNoActiveOrPendingCapture()` helper ensuring that `PlatformSupervisorService.onCameraStopped()` is executed only if no active context exists, no pending start is waiting, and coordinator state is not `CAPTURING` or `OPENING`. In `abortPendingStart(reservedGen)`, cleanup is scoped strictly to the matching generation token to prevent stale failed starts from wiping a newer pending reservation.
6. **Dart Error Code Propagation:** Extended `CameraCaptureResult` and `CameraState` with `errorCode`/`captureErrorCode`, capturing `PlatformException.code` cleanly in Dart and passing it to state and listeners.

---

## 2. Exact Source Files and Changed Methods

### 2.1 Native Android Implementation

1. **`Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CaptureGenerationCoordinator.kt`**
   - **Lines 23–28:** Added dedicated `class CommitRejectionException(message: String, cause: Throwable? = null) : IllegalStateException(message, cause)`.
   - **`advanceGeneration()`:** Updated all six rejection branches across the 9-case matrix to throw `CommitRejectionException` instead of generic `IllegalStateException`.
   - **`abortPendingStart()`:** Verified generation scoping: aborts strictly when `pendingGeneration == reservedGeneration`.

2. **`Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraEngineHandler.kt`**
   - **`handleStartCapture()`:** Replaced `catch (e: IllegalStateException)` with `catch (e: CommitRejectionException)` returning error code `"COMMIT_REJECTED"`.
   - **`stopSupervisorIfNoActiveOrPendingCapture()`:** New atomic safety check verifying `activeContext == null && !coordinator.hasPendingStart && state != CAPTURING && state != OPENING` before calling `PlatformSupervisorService.onCameraStopped()`.
   - **Catch Blocks & `handleStopCapture()`:** Integrated `stopSupervisorIfNoActiveOrPendingCapture()` across all failure catch blocks and stop operations.

3. **`Android app/Android app code/android/app/src/test/kotlin/net/remotenode/fileserver/camera/CaptureGenerationCoordinatorTest.kt`**
   - Added Scenarios 98 to 105 covering `CommitRejectionException` type isolation, unrelated `IllegalStateException` distinction, `openCamera` failure post-commit terminal `ERROR` transition, `onConfigureFailed` terminal `ERROR`, stale reservation cleanup safety, and preservation of active context and supervisor.

### 2.2 Flutter/Dart Implementation

1. **`Android app/Android app code/lib/features/camera/domain/services/camera_capture_service.dart`**
   - **`CameraCaptureResult`:** Added `final String? errorCode;` to constructor, `fromMap`, `toMap`, and `copyWith`.
   - **`CameraCaptureServiceImpl.startCapture()`:** In `on PlatformException catch (e)`, populated `errorCode: e.code`.

2. **`Android app/Android app code/lib/features/camera/application/camera_state.dart`**
   - **`CameraState`:** Added `final String? captureErrorCode;` to constructor and `copyWith`.
   - **`CameraStateNotifier.startCapture()`:** Populated `captureErrorCode: result.errorCode` on error results and `captureErrorCode: e is PlatformException ? e.code : 'UNKNOWN'` on exception catch.
   - **`CameraStateNotifier._eventSubscription`:** Populated `captureErrorCode: event.errorCode` on error events.

3. **`Android app/Android app code/test/unit/camera_status_reconciliation_test.dart`**
   - Updated `MockTestCaptureService` to support `mockErrorCode` and `mockErrorMessage`.
   - Added Scenarios 80 to 82 in test group `Phase 21.6.3.2.9: Commit-Rejection Exception Isolation & Startup Failure Preservation`.

---

## 3. Complete Before/After Exception Boundary Analysis

### 3.1 Before Phase 21.6.3.2.9 (The Conflation Flaw)

In Phase 21.6.3.2.8, the exception boundary was implemented as:

```kotlin
// BEFORE (Vulnerable to False Positive Commit Rejection)
try {
    val metadata = captureEngine.startCapture(
        cameraId = cameraId ?: "0",
        width = width,
        height = height,
        fps = fps,
        enableEncoder = enableEncoder,
        textureRegistry = flutterEngine.renderer,
        reservedGeneration = reservedGen
    )
    PlatformSupervisorService.attachActiveCameraEngine(captureEngine)
    result.success(metadata)
} catch (e: IllegalStateException) {
    // FLAW: Catches BOTH coordinator rejection AND any IllegalStateException inside CameraCaptureEngine.startCapture()!
    captureEngine.coordinator.abortPendingStart(reservedGen)
    stopSupervisorIfNoActiveOrPendingCapture()
    result.error("COMMIT_REJECTED", e.message, mapOf("cause" to "IllegalStateException"))
} catch (e: SecurityException) {
    ...
} catch (e: IllegalArgumentException) {
    ...
} catch (e: Exception) {
    ...
    result.error("CAPTURE_ERROR", e.localizedMessage, mapOf("cause" to e.javaClass.simpleName))
}
```

#### Operations Inside `CameraCaptureEngine.startCapture()` That Can Throw `IllegalStateException`:
1. `val backgroundHandler = this.backgroundHandler ?: throw IllegalStateException("Camera background thread is not running")` (Throws `IllegalStateException` post-commit).
2. Android OS framework `CameraManager.openCamera(...)` can throw `IllegalStateException` if the camera service is disabled or in an invalid state.
3. MediaCodec encoder configuration `MediaCodec.createEncoderByType(...)` can throw `IllegalStateException` if the codec is in an uninitialized state.
4. `Surface` or `SurfaceTexture` detachment or invalid surface access can throw `IllegalStateException`.

**Consequence of the Flaw:** If `advanceGeneration(reservedGen)` committed successfully (transitioning coordinator to `OPENING`), but `backgroundHandler` was null or `openCamera` threw `IllegalStateException`, the exception was caught by `catch (e: IllegalStateException)` and reported to Flutter as `"COMMIT_REJECTED"`. Flutter was falsely told that the coordinator rejected the reservation, masking the real hardware or thread initialization defect.

---

### 3.2 After Phase 21.6.3.2.9 (Isolate Commit Rejection)

```kotlin
// AFTER (Strict Exception Boundary)
try {
    val metadata = captureEngine.startCapture(
        cameraId = cameraId ?: "0",
        width = width,
        height = height,
        fps = fps,
        enableEncoder = enableEncoder,
        textureRegistry = flutterEngine.renderer,
        reservedGeneration = reservedGen
    )
    PlatformSupervisorService.attachActiveCameraEngine(captureEngine)
    result.success(metadata)
} catch (e: CommitRejectionException) {
    // STRICT: ONLY thrown by CaptureGenerationCoordinator.advanceGeneration() validation!
    captureEngine.coordinator.abortPendingStart(reservedGen)
    stopSupervisorIfNoActiveOrPendingCapture()
    result.error("COMMIT_REJECTED", e.message, mapOf("cause" to "CommitRejectionException"))
} catch (e: SecurityException) {
    captureEngine.coordinator.abortPendingStart(reservedGen)
    stopSupervisorIfNoActiveOrPendingCapture()
    result.error("PERMISSION_DENIED", e.message, null)
} catch (e: IllegalArgumentException) {
    captureEngine.coordinator.abortPendingStart(reservedGen)
    stopSupervisorIfNoActiveOrPendingCapture()
    result.error("INVALID_CONFIGURATION", e.message, null)
} catch (e: Exception) {
    // All post-commit hardware failures (including post-commit IllegalStateException) fall through here:
    captureEngine.coordinator.abortPendingStart(reservedGen)
    stopSupervisorIfNoActiveOrPendingCapture()
    result.error("CAPTURE_ERROR", e.localizedMessage, mapOf("cause" to e.javaClass.simpleName))
}
```

---

## 4. Dedicated Rejection Mechanism & Origin Verification

### 4.1 Class Definition

```kotlin
// CaptureGenerationCoordinator.kt:23-28
class CommitRejectionException(
    message: String,
    cause: Throwable? = null
) : IllegalStateException(message, cause)
```

`CommitRejectionException` inherits from `IllegalStateException` so that any external or higher-level caller that inspects standard Kotlin/Java state exceptions remains compatible, while `CameraEngineHandler` can catch `CommitRejectionException` specifically.

### 4.2 Exact Rejection Sites in `CaptureGenerationCoordinator.advanceGeneration()`

Every rejection in `advanceGeneration()` now instantiates `CommitRejectionException`:

| Matrix Case | Condition | Thrown Exception |
|---|---|---|
| **Case 2** | `currentContext != null && pendingGeneration == null && reservedGeneration == null` | `throw CommitRejectionException("advanceGeneration rejected: cannot silently replace active capture context without a matching pending reservation (Case 2).")` |
| **Case 3** | `currentContext != null && pendingGeneration == null && reservedGeneration != null` | `throw CommitRejectionException("advanceGeneration rejected: reserved generation $reservedGeneration does not match pending reservation (none pending) (Case 3).")` |
| **Case 5** | `currentContext != null && pendingGeneration != null && reservedGeneration != pendingGeneration` | `throw CommitRejectionException("advanceGeneration rejected: reserved generation $reservedGeneration does not match pending reservation $pendingGeneration (Case 5).")` |
| **Case 6** | `currentContext != null && pendingGeneration != null && reservedGeneration == null` | `throw CommitRejectionException("advanceGeneration rejected: unreserved commit attempted while pending reservation $pendingGeneration is waiting (Case 6).")` |
| **Case 7** | `currentContext == null && pendingGeneration != null && reservedGeneration == null` | `throw CommitRejectionException("advanceGeneration rejected: unreserved commit attempted while pending reservation $pendingGeneration is waiting (Case 7).")` |
| **Case 9** | `currentContext == null && pendingGeneration == null && reservedGeneration != null` | `throw CommitRejectionException("advanceGeneration rejected: reserved generation $reservedGeneration does not match pending reservation (none pending) (Case 9).")` |

All nine cases of the Phase 21.6.3.2.8 Decision Matrix are preserved exactly; only the exception type thrown on rejections was refined from generic `IllegalStateException` to `CommitRejectionException`.

---

## 5. Evidence: Post-Commit Failures Use the Normal Camera Failure Path

When coordinator commit succeeds:
1. `coordinator.advanceGeneration(reservedGeneration)` executes successfully.
2. The coordinator increments `sessionGeneration`, clears `pendingGeneration`, creates a new `SessionContext(newGeneration)`, sets `currentContext = newContext`, and sets `currentState = CaptureState.OPENING`.
3. Execution proceeds in `CameraCaptureEngine.startCapture()` to:
   - Check `backgroundHandler`
   - Create output surfaces (`SurfaceTextureEntry`, `Surface`)
   - Call `cameraManager.openCamera(cameraId, cameraStateCallback, backgroundHandler)`

If an exception occurs at any point post-commit (e.g. `backgroundHandler` null, `openCamera` security or state exception, or surface creation error), `CameraCaptureEngine.startCapture()` enters its catch block:

```kotlin
// CameraCaptureEngine.kt:294-307
} catch (e: Exception) {
    Log.e(TAG, "Failed to start camera capture for camera $cameraId: ${e.message}", e)
    sessionCtx?.let { ctx ->
        coordinator.handleHalError(ctx, "START_CAPTURE_FAILED", e.message ?: "Failed to start capture")
        ctx.releaseAll()
    }
    stateListener?.onError(coordinator.getCaptureMetadata())
    throw e
}
```

### State Machine Transition on Post-Commit Failure:
- `coordinator.handleHalError(sessionCtx, "START_CAPTURE_FAILED", ...)` sets `currentState = CaptureState.ERROR`.
- `sessionCtx.releaseAll()` releases any provisional textures/surfaces allocated for that context.
- `stateListener?.onError(...)` publishes the error metadata to the Dart method channel.
- `throw e` re-throws the exception to `CameraEngineHandler.handleStartCapture()`.
- In `CameraEngineHandler`, because `e` is an `IllegalStateException` (or other standard exception) and NOT a `CommitRejectionException`, it skips `catch (e: CommitRejectionException)` and lands in `catch (e: Exception)`.
- `CameraEngineHandler` responds to Flutter with `result.error("CAPTURE_ERROR", e.localizedMessage, ...)`.
- **Result:** The coordinator is in `CaptureState.ERROR` (never stuck in `OPENING`), resources are freed, and Flutter receives `"CAPTURE_ERROR"`, matching the normal hardware failure path.

---

## 6. Reservation & Supervisor Race Analysis

### 6.1 Stale Failed Start Cannot Abort a Newer Pending Reservation

Consider the following race:
1. Start request A allocates reservation `gen = 2` and begins asynchronous FGS promotion.
2. Start request B arrives, superseding request A, and allocates reservation `gen = 3`.
3. FGS promotion for request A fails or is cancelled, triggering `abortPendingStart(reservedGen = 2)`.

**Protection in `CaptureGenerationCoordinator.abortPendingStart`:**
```kotlin
fun abortPendingStart(reservedGen: Int): Boolean {
    return synchronized(stateLock) {
        if (pendingGeneration == reservedGen) {
            pendingGeneration = null
            pendingCameraId = null
            pendingWidth = null
            pendingHeight = null
            pendingFps = null
            true
        } else {
            // Superseded or already committed: do NOT touch!
            false
        }
    }
}
```
Because `pendingGeneration` is 3 and `reservedGen` is 2, `abortPendingStart` returns `false` and does NOT clear reservation 3.

### 6.2 Supervisor Is Not Stopped If Active Capture or Newer Reservation Exists

In `CameraEngineHandler.kt`:
```kotlin
private fun stopSupervisorIfNoActiveOrPendingCapture() {
    val coordinator = captureEngine.coordinator
    if (coordinator.activeContext == null &&
        !coordinator.hasPendingStart &&
        coordinator.state != CaptureState.CAPTURING &&
        coordinator.state != CaptureState.OPENING
    ) {
        PlatformSupervisorService.onCameraStopped(activity.applicationContext)
    }
}
```

#### Race Verification Scenarios:
1. **Commit Rejected with Running Active Capture (Case 5 / Case 6):**
   - An active capture is running (`activeContext != null`, `state == CAPTURING`).
   - A concurrent start is rejected with `CommitRejectionException`.
   - `CameraEngineHandler` catches `CommitRejectionException` and calls `stopSupervisorIfNoActiveOrPendingCapture()`.
   - Because `coordinator.activeContext != null` and `state == CAPTURING`, the supervisor is **NOT** stopped. The active Camera2 capture continues running uninterrupted in foreground.
2. **Commit Succeeded, Newer Start Pending in Background:**
   - Generation 2 commits and is in `OPENING`.
   - A rapid re-start reserves Generation 3 (`coordinator.hasPendingStart == true`).
   - If an error occurs on Generation 2, `stopSupervisorIfNoActiveOrPendingCapture()` sees `hasPendingStart == true` and does **NOT** kill the foreground service while Generation 3 is awaiting promotion.
3. **True Terminal Failure with No Active or Pending Capture:**
   - Initial startup fails post-commit. `activeContext` is cleared by `handleHalError`/`releaseAll`, `hasPendingStart == false`, and `state == ERROR`.
   - `stopSupervisorIfNoActiveOrPendingCapture()` detects that no active or pending capture remains and safely shuts down the foreground service via `PlatformSupervisorService.onCameraStopped()`.

---

## 7. Write-Only Test Coverage Summary

### 7.1 Native Scenarios in `CaptureGenerationCoordinatorTest.kt`

- **Scenario 98 (`test98_advanceGeneration_rejection_throws_CommitRejectionException_not_generic_IllegalStateException`):**  
  Verifies that coordinator commit rejections throw `CommitRejectionException` and not generic `IllegalStateException`.
- **Scenario 99 (`test99_unrelated_IllegalStateException_thrown_during_startup_does_not_produce_COMMIT_REJECTED`):**  
  Simulates an unrelated post-commit `IllegalStateException` (such as backgroundHandler null) and confirms it does not trigger `catch (e: CommitRejectionException)` and is handled as `CAPTURE_ERROR`.
- **Scenario 100 (`test100_post_commit_failure_transitions_to_terminal_ERROR_and_does_not_remain_in_OPENING`):**  
  Verifies that post-commit `handleHalError()` transitions state from `OPENING` to `ERROR`, recording error message and clearing active context.
- **Scenario 101 (`test101_post_commit_openCamera_failure_cleans_up_and_authorizes_supervisor_stop_if_no_pending_start`):**  
  Verifies that an `openCamera` failure cleans up resources and authorizes supervisor shutdown when no newer start is pending.
- **Scenario 102 (`test102_stale_failed_operation_cannot_abort_newer_pending_reservation`):**  
  Verifies that `abortPendingStart(gen2)` does not clear a newer reservation `gen3`.
- **Scenario 103 (`test103_rejected_commit_preserves_active_context_and_does_not_clear_activeContext`):**  
  Verifies that a commit rejection preserves the existing running `activeContext` and keeps `CaptureState.CAPTURING`.
- **Scenario 104 (`test104_post_commit_failure_does_not_release_or_mutate_newer_generation`):**  
  Verifies that a stale failure callback for retired Generation 1 is rejected by `handleHalError` and does not mutate or stop active Generation 2.
- **Scenario 105 (`test105_all_decision_matrix_rejections_throw_CommitRejectionException`):**  
  Exercises all rejection rows of the 9-case Commit Decision Matrix (Rows 2, 5, 6, 7, 9) and verifies that every one throws `CommitRejectionException`.

### 7.2 Flutter/Dart Scenarios in `camera_status_reconciliation_test.dart`

- **Scenario 80 (`Phase 21.6.3.2.9 Test 1: Coordinator commit rejection produces COMMIT_REJECTED error code`):**  
  Verifies that when native returns `COMMIT_REJECTED`, `CameraStateNotifier` updates `state.captureStatus` to `error`, sets `state.captureErrorCode = 'COMMIT_REJECTED'`, and records the descriptive rejection error.
- **Scenario 81 (`Phase 21.6.3.2.9 Test 2: Unrelated hardware IllegalStateException produces CAPTURE_ERROR, not COMMIT_REJECTED`):**  
  Verifies that post-commit hardware startup failure produces `captureErrorCode = 'CAPTURE_ERROR'` and never `COMMIT_REJECTED`.
- **Scenario 82 (`Phase 21.6.3.2.9 Test 3: Post-commit failure transitions to terminal ERROR and does not stay in opening`):**  
  Verifies that a post-commit failure event from Camera2 `onConfigureFailed` transitions `captureStatus` to `error` and sets `captureErrorCode = 'CAPTURE_SESSION_CONFIGURE_FAILED'`.

---

## 8. Explicit Test Execution Status

> [!IMPORTANT]
> **TEST STATUS: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.**
> In strict compliance with the project instructions, no test runners (`flutter test`, `gradlew test`), builds, compilers, analyzers, or executable validation commands were run during Phase 21.6.3.2.9. All verification was conducted exclusively via static source analysis and write-only test authoring.

---

## 9. Architectural Invariant Affirmation

1. **Storage Subsystem Independence:** File server tokens, WebDAV/SMB/HTTP listeners, and storage sync remain completely isolated and unaffected by camera exception handling.
2. **Phase 21.5 Lifecycle Guarantees:** Immutable `CameraDevice` ownership, `SessionClosureBarrier` terminal resource release, and break-before-make replacement remain fully enforced.
3. **Nine-Case Decision Matrix:** All nine commit decision cases established in Phase 21.6.3.2.8 are preserved without modification.
4. **Phase 22 Media Certification Gate:** `isRemoteStreamingActive` remains `false` across all states; remote media streaming remains strictly gated behind Phase 22.

---
*End of Phase 21.6.3.2.9 Report.*
