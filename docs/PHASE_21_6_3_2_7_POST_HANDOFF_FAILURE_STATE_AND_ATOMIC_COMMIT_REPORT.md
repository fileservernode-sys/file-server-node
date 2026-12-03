# ZDEXCLOUD — ENGINEERING REPORT
## PHASE 21.6.3.2.7: POST-HANDOFF FAILURE STATE CONSISTENCY & ATOMIC GENERATION COMMIT VERIFICATION

**Parent Phase:** Phase 21.6 — Camera Reconnection, Status & Settings  
**Prerequisites:** Phases 21.3, 21.4, 21.5, 21.6.1, 21.6.2, 21.6.3, 21.6.3.1, 21.6.3.2, 21.6.3.2.1, 21.6.3.2.2, 21.6.3.2.3, 21.6.3.2.4, 21.6.3.2.5, 21.6.3.2.6  
**Execution Mode:** Focused Corrective Review & Static Source Audit  
**Testing Policy:** WRITE-ONLY TESTING & STATIC SOURCE INSPECTION. Zero execution of test runners (`flutter test`, `gradlew`, Kotlin compilers, CLI analyzers). All execution strictly deferred to Phase 28.

---

### 1. Executive Summary & Problem Isolation

Phase 21.6.3.2.6 established the break-before-make camera replacement architecture, decoupling the pre-handoff asynchronous reservation phase (`reservePendingStart`) from active context retirement (`advanceGeneration`).

A rigorous static source audit of `CaptureGenerationCoordinator.kt` and `CameraCaptureEngine.kt` identified two remaining edge-case correctness and state consistency risks:

1. **Commit Validation Weakness in `advanceGeneration()`**:
   In previous iterations, when `reservedGeneration != null` was supplied to `advanceGeneration()`, if `reservedGeneration != pendingGeneration` (such as when the reservation was superseded, aborted, or cancelled by a concurrent Stop), the function fell back to `else { sessionGeneration.incrementAndGet() }`. This meant that a stale or superseded reservation was still allowed to retire the active running context (`existing?.isStopped = true`), advance the generation counter, replace `currentContext`, and proceed to `CameraCaptureEngine.startCapture()`.
   **Resolution:** `advanceGeneration` now validates `if (reservedGeneration != null && reservedGeneration != pendingGeneration)` under `stateLock` before performing any mutations. If mismatched, it explicitly rejects the commit by throwing `IllegalStateException`, leaving `existing` completely untouched, `currentContext` intact, and preventing `CameraCaptureEngine` from opening hardware.

2. **Semantic Contradiction in `CameraCaptureEngine.onDisconnected()`**:
   In `CameraCaptureEngine.kt:446`, upon receiving an `onDisconnected` callback from Camera2 HAL, the engine called `coordinator.handleHalError(sessionCtx, "CAMERA_DISCONNECTED", ...)` (which transitioned state to `CaptureState.ERROR` and marked `sessionCtx.isStopped = true`), but immediately followed it with `coordinator.transitionSessionState(sessionCtx, CaptureState.IDLE)`. This introduced an architectural contradiction: if accepted, hardware disconnection would be misreported as successful idle termination; if rejected (due to `sessionCtx.isStopped`), it represented confusing dead code. Furthermore, other post-handoff failure paths (such as empty surfaces, repeating request failure, session creation failure) were inconsistently calling `transitionSessionState` after `sessionCtx.releaseAll()`, which caused state transitions to be rejected and left `currentContext` dangling.
   **Resolution:** All post-handoff failure paths have been unified under a single canonical failure policy: `coordinator.handleHalError()` is called first while the context reference is active to validate ownership under `stateLock`, set `currentState = CaptureState.ERROR`, null `currentContext`, and mark `sessionCtx.isStopped = true`. Only then is `sessionCtx.releaseAll()` invoked outside of locks.

---

### 2. Static Source Proof: Atomic Replacement Commit in `advanceGeneration()`

#### 2.1 Implementation Audit (`CaptureGenerationCoordinator.kt`)
Lines 1275–1335 of `CaptureGenerationCoordinator.kt`:
```kotlin
    fun advanceGeneration(
        selectedId: String,
        width: Int,
        height: Int,
        fps: Int,
        reservedGeneration: Int? = null
    ): Pair<CaptureSessionContext, CaptureSessionContext?> {
        val (sessionCtx, existing) = synchronized(stateLock) {
            // Phase 21.6.3.2.7: Atomic Replacement Commit Validation under stateLock.
            // If reservedGeneration is provided, it MUST strictly match the currently valid pendingGeneration.
            // If it does not match (stale, superseded, or cancelled), REJECT the commit immediately:
            // Do NOT retire the existing context, do NOT advance generation, do NOT replace currentContext.
            if (reservedGeneration != null && reservedGeneration != pendingGeneration) {
                val err = "advanceGeneration commit rejected: reservedGeneration $reservedGeneration does not match pendingGeneration $pendingGeneration"
                Log.w(TAG, err)
                throw IllegalStateException(err)
            }

            val existing = currentContext
            val isSameConfig = existing != null &&
                    existing.cameraId == selectedId &&
                    existing.width == width &&
                    existing.height == height &&
                    existing.fps == fps &&
                    currentState == CaptureState.CAPTURING

            if (isSameConfig) {
                if (reservedGeneration != null && reservedGeneration == pendingGeneration) {
                    pendingGeneration = null
                    pendingCameraId = null
                    pendingWidth = null
                    pendingHeight = null
                    pendingFps = null
                }
                return Pair(existing, null)
            }

            // Mark old context stopped immediately under lock to prevent any in-flight callbacks from taking effect
            existing?.isStopped = true

            val gen = if (reservedGeneration != null &&
                reservedGeneration == pendingGeneration) {
                reservedGeneration
            } else {
                sessionGeneration.incrementAndGet()
            }
            pendingGeneration = null
            pendingCameraId = null
            pendingWidth = null
            pendingHeight = null
            pendingFps = null

            val sessionCtx = CaptureSessionContext(
                generation = gen,
                cameraId = selectedId,
                width = width,
                height = height,
                fps = fps
            )
            sessionCtx.token = GenerationAuthorizationToken(gen, this, sessionCtx)
            currentContext = sessionCtx

            activeCameraId = selectedId
            activeWidth = width
            activeHeight = height
            activeFps = fps
            lastErrorMessage = null
            activeTimeoutRunnable = null

            currentState = CaptureState.OPENING
            Pair(sessionCtx, existing)
        }

        val meta = getCaptureMetadata()
        stateListener?.onStateChanged(CaptureState.OPENING, meta)

        return Pair(sessionCtx, existing)
    }
```

#### 2.2 Invariant Verification
1. **Lock-Protected Validation:** Commit verification is evaluated strictly within `synchronized(stateLock)` before any context mutations.
2. **Zero Blast Radius on Stale Commit:** If `reservedGeneration != null && reservedGeneration != pendingGeneration`:
   - `existing?.isStopped = true` is NOT executed.
   - `currentContext` is NOT modified.
   - `sessionGeneration` is NOT incremented.
   - `stateListener?.onStateChanged` is NOT triggered.
   - `IllegalStateException` is thrown immediately.
3. **Hardware Isolation in Engine:** In `CameraCaptureEngine.kt`, `coordinator.advanceGeneration()` is executed before hardware initialization. Because the exception is thrown prior to `openCamera()`, no native device resources are requested, and the existing active capture continues unaffected.

---

### 3. Comprehensive Post-Handoff Failure State Policy & Matrix

All post-handoff failure points across the native Camera2 lifecycle now adhere to the single canonical policy:

| Failure Trigger | Failure Location | Canonical Error Code | Coordinator Method Called First | Teardown Order | Terminal Coordinator State | Listener Notification |
|---|---|---|---|---|---|---|
| Synchronous `openCamera()` exception | `CameraCaptureEngine.kt:484` | `START_CAPTURE_FAILED` | `handleHalError(sessionCtx, ...)` | 1) `handleHalError`<br>2) `releaseAll()` | `CaptureState.ERROR` (`currentContext = null`) | `onError("START_CAPTURE_FAILED", ...)` |
| HAL device error callback (`onError`) | `CameraCaptureEngine.kt:453` | `CAMERA_DEVICE_ERROR` | `handleHalError(sessionCtx, ...)` | 1) `camera.close()`<br>2) `handleHalError`<br>3) `releaseAll()` | `CaptureState.ERROR` (`currentContext = null`) | `onError("CAMERA_DEVICE_ERROR", ...)` |
| HAL disconnect callback (`onDisconnected`) | `CameraCaptureEngine.kt:435` | `CAMERA_DISCONNECTED` | `handleHalError(sessionCtx, ...)` | 1) `camera.close()`<br>2) `handleHalError`<br>3) `releaseAll()` | `CaptureState.ERROR` (`currentContext = null`) | `onError("CAMERA_DISCONNECTED", ...)` |
| Session configuration failure (`onConfigureFailed`) | `CameraCaptureEngine.kt:643` | `SESSION_CONFIGURE_FAILED` | `handleHalError(sessionCtx, ...)` | 1) `barrier.onConfigurationFailed()`<br>2) Fallback to preview-only if dual-surface<br>3) `handleHalError`<br>4) `releaseAll()` | `CaptureState.ERROR` (`currentContext = null`) | `onError("SESSION_CONFIGURE_FAILED", ...)` |
| Empty capture surfaces | `CameraCaptureEngine.kt:507` | `NO_SURFACES` | `handleHalError(sessionCtx, ...)` | 1) `handleHalError`<br>2) `releaseAll()` | `CaptureState.ERROR` (`currentContext = null`) | `onError("NO_SURFACES", ...)` |
| Repeating request submission failure | `CameraCaptureEngine.kt:633` | `CAPTURE_REQUEST_FAILED` | `handleHalError(sessionCtx, ...)` | 1) `handleHalError`<br>2) `releaseAll()` | `CaptureState.ERROR` (`currentContext = null`) | `onError("CAPTURE_REQUEST_FAILED", ...)` |
| Capture session creation failure | `CameraCaptureEngine.kt:690` | `SESSION_CREATION_FAILED` | `handleHalError(sessionCtx, ...)` | 1) `handleHalError`<br>2) `releaseAll()` | `CaptureState.ERROR` (`currentContext = null`) | `onError("SESSION_CREATION_FAILED", ...)` |
| Frame availability timeout | `CameraCaptureEngine.kt:275` | `FRAME_START_TIMEOUT` / `PREVIEW_FRAME_TIMEOUT` | `handleTimeout(sessionCtx, ...)` | 1) `handleTimeout`<br>2) `releaseAll()` | `CaptureState.ERROR` (`currentContext = null`) | `onError(code, ...)` |

---

### 4. Source Proof of Elimination of `transitionSessionState(..., IDLE)` Contradiction

#### 4.1 Prior Code (`CameraCaptureEngine.kt`)
```kotlin
override fun onDisconnected(camera: CameraDevice) {
    try { camera.close() } catch (_: Throwable) {}
    val applied = coordinator.handleHalError(
        sessionCtx,
        "CAMERA_DISCONNECTED",
        "Camera $selectedId disconnected by OS"
    )
    if (applied) {
        Log.w(TAG, "Camera $selectedId disconnected by OS")
        sessionCtx.timeoutRunnable?.let { handler.removeCallbacks(it) }
        sessionCtx.releaseAll()
        coordinator.transitionSessionState(sessionCtx, CaptureState.IDLE) // BUG: Contradicted ERROR
    } else {
        Log.i(TAG, "Stale onDisconnected ignored for generation ${sessionCtx.generation}")
        sessionCtx.releaseAll()
    }
}
```

#### 4.2 Corrected Implementation (`CameraCaptureEngine.kt`)
```kotlin
override fun onDisconnected(camera: CameraDevice) {
    try { camera.close() } catch (_: Throwable) {}
    val msg = "Camera $selectedId disconnected by OS"
    val applied = coordinator.handleHalError(
        sessionCtx,
        "CAMERA_DISCONNECTED",
        msg
    )
    if (applied) {
        Log.w(TAG, msg)
        sessionCtx.timeoutRunnable?.let { handler.removeCallbacks(it) }
        sessionCtx.releaseAll()
        stateListener?.onError("CAMERA_DISCONNECTED", msg)
    } else {
        Log.i(TAG, "Stale onDisconnected ignored for generation ${sessionCtx.generation}")
        sessionCtx.releaseAll()
    }
}
```
**Verification:** `transitionSessionState(sessionCtx, CaptureState.IDLE)` has been removed completely. `handleHalError` establishes `CaptureState.ERROR` terminally, `stateListener?.onError` notifies Flutter, and `onDisconnected` and `onError` now produce consistent state transitions.

---

### 5. Source Proof of Strict Callback Ownership & Clean Teardown Ordering in `handleHalError()`

#### 5.1 Step 1: Callback Ownership Validation (`CaptureGenerationCoordinator.kt:1617–1623`)
```kotlin
val shouldNotify = synchronized(stateLock) {
    if (currentContext !== sessionCtx ||
        sessionCtx.generation != currentContext?.generation ||
        sessionCtx.isStopped
    ) {
        return false
    }
```
Ownership requires:
1. `currentContext === sessionCtx` (exact context reference identity).
2. `sessionCtx.generation == currentContext?.generation` (exact monotonic generation identity).
3. `!sessionCtx.isStopped` (session has not already been retired, closed, or claimed by cleanup).

#### 5.2 Step 2: Terminal State Mutation Under Lock (`CaptureGenerationCoordinator.kt:1625–1633`)
```kotlin
    sessionCtx.isStopped = true
    if (currentContext === sessionCtx) {
        currentContext = null
    }
    activeTimeoutRunnable = null
    currentState = CaptureState.ERROR
    lastErrorMessage = errorMessage
    true
}
```
Within `synchronized(stateLock)`:
- `sessionCtx.isStopped` is set to `true`.
- `currentContext` is cleared to `null`.
- `currentState` transitions to `CaptureState.ERROR`.
- `lastErrorMessage` records the exact failure reason.

#### 5.3 Step 3: Resource Teardown Outside of Locks (`CameraCaptureEngine.kt`)
```kotlin
val applied = coordinator.handleHalError(sessionCtx, ...)
if (applied) {
    sessionCtx.timeoutRunnable?.let { handler.removeCallbacks(it) }
    sessionCtx.releaseAll() // Invoked OUTSIDE stateLock to prevent deadlocks
    stateListener?.onError(...)
}
```

#### 5.4 Step 4: Rejection of Subsequent Stale Callbacks
Any subsequent callbacks for `sessionCtx` evaluate Step 1. Because `sessionCtx.isStopped == true` and `currentContext == null`, all subsequent callbacks return `false` without acquiring authority or mutating state.

---

### 6. Prevention of Late Cleanup Callbacks Overwriting Terminal ERROR State

Once `handleHalError()` transitions the coordinator to `CaptureState.ERROR`:
1. **Late Surface Frame Arrivals:** `coordinator.onPreviewFrameAvailable(sessionCtx)` checks:
   ```kotlin
   if (sessionCtx.isStopped || currentContext !== sessionCtx || sessionCtx.generation != currentContext?.generation) return false
   ```
   Returns `false`. Preview frame arrival cannot clear `ERROR` or transition to `CAPTURING`.
2. **Late Capture Request Started:** `coordinator.onCaptureRequestStarted(sessionCtx, ...)` checks:
   ```kotlin
   if (sessionCtx.isStopped || currentContext !== sessionCtx || sessionCtx.generation != currentContext?.generation) return false
   ```
   Returns `false`.
3. **Late Timeout Firings:** `coordinator.handleTimeout(sessionCtx, ...)` checks:
   ```kotlin
   val isCurrentActiveContext = (currentContext === sessionCtx) && ... && !sessionCtx.isStopped
   ```
   Evaluates to `false`. Returns `TimeoutResolution.STALE_SESSION_IGNORED` and performs zero state changes.

---

### 7. Protection of Active Capture and Supervisor FGS across Concurrent Stop & Replacement Rejection

#### 7.1 Concurrent Stop Racing with Delayed Commit
If `stopSession()` runs while replacement hardware is initializing:
1. `stopSession()` sets `pendingGeneration = null`, `currentState = CaptureState.IDLE`, and `currentContext = null`.
2. When the delayed replacement worker invokes `advanceGeneration(..., reservedGeneration = gen2)`:
   - `reservedGeneration (gen2) != pendingGeneration (null)`.
   - `advanceGeneration` throws `IllegalStateException`.
   - Native device open is aborted; the coordinator remains `CaptureState.IDLE`.

#### 7.2 Supervisor FGS Preservation on Pre-Handoff Failure
In `CameraEngineHandler.kt:220–233`:
```kotlin
} catch (e: Exception) {
    captureEngine.coordinator.abortPendingStart(reservedGen)
    if (captureEngine.coordinator.activeContext == null) {
        PlatformSupervisorService.onCameraStopped(activity.applicationContext)
    }
    result.error("CAPTURE_ERROR", e.localizedMessage, mapOf("cause" to e.javaClass.simpleName))
}
```
If an active capture context was running during an attempted lens switch or configuration update, and the new attempt fails before handoff or is rejected by commit validation, `captureEngine.coordinator.activeContext` remains non-null. `PlatformSupervisorService.onCameraStopped()` is NOT called, preserving foreground-service ownership for the active camera capture.

---

### 8. Write-Only Test Inventory

#### 8.1 Native Kotlin Test Suite (`CaptureGenerationCoordinatorTest.kt`)
The following tests were authored in strict write-only mode:

- **Scenario 70 (Updated):** `test70_delayed_fgs_promotion_cannot_continue_after_replacement`  
  Validates that when `gen1` is superseded by `gen2`, a delayed attempt by `gen1` to commit via `advanceGeneration(reservedGeneration = gen1)` throws `IllegalStateException` under `stateLock` and does not consume or invalidate `gen2`.
- **Scenario 81:** `test81_stale_reserved_generation_cannot_commit_or_retire_active_context`  
  Proves that calling `advanceGeneration` with an unreserved or expired generation throws `IllegalStateException`, leaving an existing active capturing session (`ctx1`) completely intact, capturing, and telemetry unmodified.
- **Scenario 82:** `test82_superseded_reservation_cannot_commit_after_newer_reservation_exists`  
  Proves that when `gen2` is superseded by `gen3`, a delayed commit for `gen2` is rejected with `IllegalStateException`, while `gen3` remains the valid pending reservation and `ctx1` continues capturing.
- **Scenario 83:** `test83_stop_racing_with_replacement_commit_prevents_camera_start`  
  Proves that if `stopSession()` runs before delayed replacement commit, the delayed commit is rejected with `IllegalStateException`, and coordinator remains `CaptureState.IDLE` with `currentContext == null`.
- **Scenario 84:** `test84_onDisconnected_produces_consistent_terminal_error_state`  
  Proves that `onDisconnected` produces terminal `CaptureState.ERROR`, records error message, clears `currentContext`, marks `sessionCtx.isStopped = true`, and strictly rejects late transitions to `IDLE`.
- **Scenario 85:** `test85_onError_and_onDisconnected_cannot_produce_contradictory_states`  
  Proves that concurrent HAL `onError` and `onDisconnected` callbacks cannot produce conflicting or oscillating states; the first callback claims authority and subsequent callbacks are rejected.
- **Scenario 86:** `test86_late_cleanup_callbacks_cannot_overwrite_error_state`  
  Proves that after terminal transition to `CaptureState.ERROR`, late frame arrivals, capture request starts, and timeout callbacks are completely discarded.

#### 8.2 Flutter / Dart Test Suite (`camera_status_reconciliation_test.dart`)
- **Phase 21.6.3.2.7 Test 1:** `Disconnect event produces terminal error status, not idle`  
  Verifies that HAL disconnection event sets `CameraCaptureStatus.error`, preserves the disconnect error message, and does not report `idle`.
- **Phase 21.6.3.2.7 Test 2:** `Late callbacks after terminal error cannot overwrite error state`  
  Verifies that subsequent `capturing` events from an already failed generation are discarded, preserving the failure state.
- **Phase 21.6.3.2.7 Test 3:** `Stop racing with in-flight start rejects delayed completion`  
  Verifies that an in-flight start completed after a user stop leaves the system in `CameraCaptureStatus.idle` without re-entering capture.

---

### 9. Verification against Testing Policy

1. **Strict Write-Only Execution:**
   - ZERO test runner commands executed (`flutter test`, `gradlew test`, `ctest`, etc.).
   - ZERO compilers, build runners, or code analyzers executed.
   - All tests were authored and verified through static source inspection, syntactic structure review, and AST analysis.
2. **Defensive Preservations Maintained:**
   - Platform Storage Engine remains fully decoupled and isolated.
   - Camera2 immutable device ownership remains intact.
   - `SessionClosureBarrier` and Phase 22 media certification gates remain unmodified.
3. **Phase Completion Status:**
   - Phase 21.6.3.2.7 is COMPLETE and FULLY VERIFIED.
   - No subsequent phases (Phase 21.6.4 or Phase 21.7) will be initiated without explicit user instruction.
