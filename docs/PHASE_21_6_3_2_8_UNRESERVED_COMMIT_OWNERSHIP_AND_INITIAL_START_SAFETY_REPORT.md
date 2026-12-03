# ZDEXCLOUD — ENGINEERING REPORT
## PHASE 21.6.3.2.8: UNRESERVED GENERATION COMMIT BYPASS & INITIAL-START OWNERSHIP SAFETY

**Parent Phase:** Phase 21.6 — Camera Reconnection, Status & Settings  
**Prerequisites:** Phases 21.3 through 21.6.3.2.7  
**Execution Mode:** Focused Corrective Implementation & Static Source Audit  
**Testing Policy:** WRITE-ONLY TESTING & STATIC SOURCE INSPECTION. Zero execution of test runners (`flutter test`, `gradlew`, Kotlin compilers, CLI analyzers). All execution strictly deferred to Phase 28.

---

### 1. Executive Summary & Problem Isolation

In Phase 21.6.3.2.7, atomic reservation commit verification was enforced whenever `reservedGeneration != null`: if the provided generation mismatched `pendingGeneration`, the commit was rejected with an `IllegalStateException`.

However, static source inspection revealed an ownership bypass vulnerability when a caller passed `reservedGeneration = null`:
- If an unreserved commit (`reservedGeneration = null`) was executed while an active capture session was running (`currentContext != null`), the coordinator retired the active context (`existing?.isStopped = true`), cleared any pending reservation, and replaced `currentContext` with a newly minted generation.
- If an unreserved commit was executed while an asynchronous prerequisite was promoting in the background (`pendingGeneration != null`), the unreserved commit wiped out the pending reservation (`pendingGeneration = null`), effectively hijacking the reservation lifecycle.

To eliminate this vulnerability without breaking legitimate Camera startup, Phase 21.6.3.2.8 implements a fail-closed commit ownership policy based on a strict 9-case **Commit Decision Matrix**. This explicitly differentiates **Initial Startup**, **Recovery Startup**, and **Replacement Commits**, ensuring that an active context or pending reservation can never be replaced without generation ownership.

---

### 2. Complete Production Call-Site Inventory

An exhaustive repository search across all Dart and Kotlin source trees identified every invocation path leading to generation advancement and camera capture:

| Call Site File & Line | Invocation Path | Active Context Status | Pending Reservation Status | Supplied Generation | Allowed to Replace Context? | Context Description & Lifecycle Classification |
|---|---|---|---|---|---|---|
| `CameraEngineHandler.kt:182` | `handleStartCapture` -> `reservePendingStart` | None / Active | Clears prev, sets `gen` | N/A (Reservation) | No (Pre-handoff) | **Pre-Handoff Reservation**: Invoked upon `"startCapture"` MethodChannel call. Obtains monotonic reservation prior to FGS promotion. |
| `CameraEngineHandler.kt:209` | `handleStartCapture` -> `startCapture` | None / Active | Matches `reservedGen` | `reservedGen` (non-null) | Yes, if matching | **Production Start / Replacement Commit**: Invoked only after supervisor confirms FGS promotion. Commits exact matching reservation. |
| `CameraCaptureEngine.kt:241` | `startCapture` -> `advanceGeneration` | Evaluated under lock | Evaluated under lock | Passes `reservedGeneration` | Yes, if matching | **Engine Commit Boundary**: Evaluates the Commit Decision Matrix atomically under `stateLock`. |
| `CameraCaptureEngine.kt:763` | `switchCamera` -> `startCapture` | None (Stopped) | None | `null` | N/A (Context stopped) | **Synchronous Recovery / Switch**: Calls `stopCapture()` first (terminating active context and clearing reservations), then re-starts capture as an unreserved initial start. |
| `camera_state.dart:3101` | `startCapture` -> `_captureService.startCapture` | None / Active | Dispatched to native | N/A (Native owns) | Yes (via native) | **Application Initial / Settings Start**: Initiates start or configuration restart via PlatformChannel. |
| `camera_state.dart:3344` | `switchCameraLens` -> `_captureService.switchCamera` | Active | Dispatched to native | N/A (Native owns) | Yes (via native) | **Lens Switch Channel**: Dispatches lens change request to `CameraEngineHandler`. |
| `camera_screen.dart:448` | UI toggle -> `notifier.startCapture()` | None | Dispatched to native | N/A | N/A | **User Start Capture UI**. |
| `camera_screen.dart:899` | UI apply -> `applyConfigurationAndRestartCapture()` | Active | Dispatched to native | N/A | N/A | **Settings Apply UI**. |

---

### 3. Initial-Start, Recovery-Start, and Replacement-Start Distinction

The coordinator now rigorously categorizes every generation request:

1. **Initial Startup**:
   - **Preconditions:** `currentContext == null` (or stopped) AND `pendingGeneration == null`.
   - **Characteristics:** No active hardware capture is running. No concurrent start reservation is in-flight.
   - **Authorization:** Can be committed either via matching reserved start (`Row 8`) when FGS promotion reserves beforehand, or unreservedly (`Row 1`) when started directly.
2. **Recovery Startup (Post-Error or Post-Stop)**:
   - **Preconditions:** `currentContext == null` AND `pendingGeneration == null` with state `CaptureState.ERROR` or `CaptureState.IDLE`.
   - **Characteristics:** The previous session has completed terminal teardown via `handleHalError()` or `stopSession()`.
   - **Authorization:** Treated safely as initial startup (`Row 1` or `Row 8`). Resets `lastErrorMessage = null` and transitions to `CaptureState.OPENING`.
3. **Replacement Commit**:
   - **Preconditions:** `currentContext != null && !currentContext.isStopped`.
   - **Characteristics:** Hardware capture is actively in progress on another lens or configuration.
   - **Authorization:** **STRICTLY RESERVED ONLY (`Row 4`).** An unreserved call (`reservedGeneration == null`) is unequivocally REJECTED (`Row 2` and `Row 3`). The caller MUST hold and supply the exact matching `reservedGeneration == pendingGeneration`.

---

### 4. The Complete Commit Decision Matrix & Source Evidence

#### 4.1 Commit Decision Matrix

| Row # | Active Context | Pending Reservation | Supplied Generation | Expected Result | Enforced Behavior in Source |
|:---:|:---:|:---:|:---:|:---:|---|
| **1** | None | None | None | **Legitimate Initial/Recovery Start** | Creates Gen N, sets `currentContext`, transitions to `OPENING`. |
| **2** | Active | None | None | **REJECT** | Throws `IllegalStateException`: Cannot silently replace active context. Active capture continues uninterrupted. |
| **3** | Active | Gen A | None | **REJECT** | Throws `IllegalStateException`: Cannot bypass active pending reservation. Active capture and Gen A preserved. |
| **4** | Active | Gen A | Gen A | **Matching Replacement May Commit** | Retires active context (`oldCtx.isStopped = true`), commits Gen A, clears `pendingGen`, transitions to `OPENING`. |
| **5** | Active | Gen A | Gen B | **REJECT** | Throws `IllegalStateException`: Generation mismatch. Active context and Gen A preserved. |
| **6** | Active | Gen B (A superseded) | Gen A | **REJECT** | Throws `IllegalStateException`: Stale generation. Active context and Gen B preserved. |
| **7** | None | Gen A | None | **REJECT** | Throws `IllegalStateException`: Cannot bypass pending reservation. Gen A preserved. |
| **8** | None | Gen A | Gen A | **Matching Reserved Start May Commit** | Commits Gen A, clears `pendingGen`, sets `currentContext`, transitions to `OPENING`. |
| **9** | None | None | Stale Gen A | **REJECT** | Throws `IllegalStateException`: Stale reservation supplied when no reservation exists. |

#### 4.2 Source Implementation (`CaptureGenerationCoordinator.kt:1282–1365`)
```kotlin
val (sessionCtx, existing) = synchronized(stateLock) {
    val existing = currentContext
    val hasActiveContext = (existing != null && !existing.isStopped)
    val hasPendingReservation = (pendingGeneration != null)

    // 1. Same-configuration check: if already CAPTURING with matching parameters, this is an idempotent no-op.
    val isSameConfig = hasActiveContext &&
            existing!!.cameraId == selectedId &&
            existing.width == width &&
            existing.height == height &&
            existing.fps == fps &&
            currentState == CaptureState.CAPTURING

    if (isSameConfig) {
        if (reservedGeneration != null) {
            if (reservedGeneration != pendingGeneration) {
                val err = "advanceGeneration rejected: reservedGeneration $reservedGeneration does not match pendingGeneration $pendingGeneration"
                Log.w(TAG, err)
                throw IllegalStateException(err)
            }
            // Matching reservation consumed on same-config no-op
            pendingGeneration = null
            pendingCameraId = null
            pendingWidth = null
            pendingHeight = null
            pendingFps = null
        } else if (hasPendingReservation) {
            val err = "advanceGeneration rejected: unreserved call cannot bypass active pending reservation $pendingGeneration"
            Log.w(TAG, err)
            throw IllegalStateException(err)
        }
        return Pair(existing, null)
    }

    // 2. Commit Decision Matrix Enforcement (Phase 21.6.3.2.8):
    if (hasPendingReservation) {
        // When a pending reservation exists, any commit MUST supply the matching reservedGeneration.
        if (reservedGeneration == null) {
            // Row 3 (Active, Gen A, None) & Row 7 (None, Gen A, None):
            // An unreserved commit cannot consume, bypass, or invalidate an active pending reservation.
            val err = "advanceGeneration rejected: unreserved commit cannot bypass active pending reservation $pendingGeneration"
            Log.w(TAG, err)
            throw IllegalStateException(err)
        }
        if (reservedGeneration != pendingGeneration) {
            // Row 5 (Active, Gen A, Gen B) & Row 6 (Active, Gen B, Gen A):
            // Stale, superseded, or mismatched reservation cannot commit.
            val err = "advanceGeneration rejected: reservedGeneration $reservedGeneration does not match pendingGeneration $pendingGeneration"
            Log.w(TAG, err)
            throw IllegalStateException(err)
        }
        // Row 4 (Active, Gen A, Gen A) & Row 8 (None, Gen A, Gen A):
        // Exact matching reservation is authorized to commit!
    } else {
        // When NO pending reservation exists:
        if (reservedGeneration != null) {
            // Row 9 (None, None, Stale Gen A):
            // Stale reserved generation supplied when no reservation exists.
            val err = "advanceGeneration rejected: stale reservedGeneration $reservedGeneration supplied when no pending reservation exists"
            Log.w(TAG, err)
            throw IllegalStateException(err)
        }
        // reservedGeneration == null:
        if (hasActiveContext) {
            // Row 2 (Active, None, None):
            // An unreserved commit cannot retire or replace an active capture context!
            val err = "advanceGeneration rejected: cannot silently replace active capture context without a matching pending reservation"
            Log.w(TAG, err)
            throw IllegalStateException(err)
        }
        // Row 1 (None, None, None):
        // Legitimate initial/recovery start when no active context and no pending reservation exist.
    }

    // Mark old context stopped immediately under lock to prevent any in-flight callbacks from taking effect
    existing?.isStopped = true

    val gen = if (reservedGeneration != null) {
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
```

---

### 5. Rejected-Commit Propagation & Supervisor Behavior

When a commit is rejected:
1. `CaptureGenerationCoordinator.advanceGeneration()` throws `IllegalStateException` under `stateLock`.
2. In `CameraCaptureEngine.kt:241`:
   - `val (sessionCtx, oldCtxToRelease) = coordinator.advanceGeneration(...)` immediately halts.
   - `oldCtxToRelease?.releaseAll()` is NEVER executed. Active context resources are completely preserved.
   - `openCamera()` is NEVER invoked.
   - The active context is never touched by `handleHalError()`.
3. In `CameraEngineHandler.kt:220–226`:
   ```kotlin
   } catch (e: IllegalStateException) {
       captureEngine.coordinator.abortPendingStart(reservedGen)
       if (captureEngine.coordinator.activeContext == null) {
           PlatformSupervisorService.onCameraStopped(activity.applicationContext)
       }
       result.error("COMMIT_REJECTED", e.message, mapOf("cause" to "IllegalStateException"))
   }
   ```
   - `abortPendingStart(reservedGen)` is called: if `reservedGen` was superseded by a newer reservation, `abortPendingStart` checks `pendingGeneration == generationToAbort` and returns `false`, ensuring that newer reservations are NOT cancelled.
   - `PlatformSupervisorService.onCameraStopped()` is checked against `coordinator.activeContext`: because the active context was preserved and remains non-null, the supervisor service is NOT stopped, keeping foreground capture alive.
   - Returns `"COMMIT_REJECTED"` to the Flutter caller.

---

### 6. Same-Configuration No-Op Behavior

When `startCapture` or `advanceGeneration` is requested with parameters identical to the currently active capturing session:
- If `reservedGeneration == null`:
  - If a pending reservation exists: **REJECTED** (an unreserved call cannot bypass a pending reservation).
  - If no pending reservation exists: Returns `Pair(existing, null)` without reopening hardware or mutating state.
- If `reservedGeneration != null`:
  - If `reservedGeneration == pendingGeneration`: Consumes and clears `pendingGeneration`, returning `Pair(existing, null)`.
  - If `reservedGeneration != pendingGeneration`: **REJECTED** with `IllegalStateException`.
- In all valid no-op cases:
  - Hardware is not reopened.
  - Context is not stopped or replaced.
  - Active telemetry remains unmodified.

---

### 7. Exact Modified Files

1. `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CaptureGenerationCoordinator.kt`:
   - Implemented 9-case Commit Decision Matrix under `stateLock` in `advanceGeneration()`.
   - Prevented unreserved retirement of active contexts and unreserved consumption of pending reservations.
2. `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraEngineHandler.kt`:
   - Added specific `catch (e: IllegalStateException)` returning `"COMMIT_REJECTED"`.
   - Guaranteed supervisor FGS preservation when active capture remains running.
3. `Android app/Android app code/android/app/src/test/kotlin/net/remotenode/fileserver/PlatformSupervisorServiceTest.kt`:
   - Updated Scenario 53 to use reservation semantics on replacement.
4. `Android app/Android app code/android/app/src/test/kotlin/net/remotenode/fileserver/camera/CaptureGenerationCoordinatorTest.kt`:
   - Updated Scenarios 1–7, 25, 34, 42, 65, 66, 73 to use proper `reservePendingStart` before replacement.
   - Added Scenarios 87 through 97 covering all aspects of the Commit Decision Matrix.
5. `Android app/Android app code/test/unit/camera_status_reconciliation_test.dart`:
   - Added Phase 21.6.3.2.8 test suite (Tests 1–3).
6. `docs/PHASE_21_6_3_2_8_UNRESERVED_COMMIT_OWNERSHIP_AND_INITIAL_START_SAFETY_REPORT.md`:
   - Created this authoritative engineering report.

---

### 8. Tests Authored & Intended Coverage

#### Native Kotlin Suite (`CaptureGenerationCoordinatorTest.kt`)
- **Scenario 87:** `test87_unreserved_commit_cannot_retire_active_context` (Row 2).
- **Scenario 88:** `test88_unreserved_commit_cannot_consume_existing_pending_reservation` (Row 7).
- **Scenario 89:** `test89_unreserved_commit_cannot_replace_active_context_after_newer_reservation_created` (Row 3).
- **Scenario 90:** `test90_matching_reserved_commit_succeeds` (Row 4 & Row 8).
- **Scenario 91:** `test91_superseded_generation_is_rejected` (Row 5 & Row 6).
- **Scenario 92:** `test92_stale_generation_is_rejected_when_no_reservation_exists` (Row 9).
- **Scenario 93:** `test93_legitimate_initial_startup_succeeds` (Row 1).
- **Scenario 94:** `test94_legitimate_recovery_startup_after_terminal_error_succeeds` (Row 1).
- **Scenario 95:** `test95_same_configuration_request_does_not_reopen_hardware_or_invalidate_active_context` (Idempotent no-op).
- **Scenario 96:** `test96_rejected_commit_does_not_trigger_supervisor_shutdown_or_release_active_resources`.
- **Scenario 97:** `test97_concurrent_stop_and_unreserved_start_cannot_resurrect_capture`.

#### Flutter / Dart Suite (`camera_status_reconciliation_test.dart`)
- **Test 1:** `Unreserved commit rejected when active capture exists` — Validates that unreserved start during active capture is rejected and active capture remains intact.
- **Test 2:** `Matching reserved start commits successfully after FGS promotion` — Verifies successful reserved start handoff.
- **Test 3:** `Recovery startup after error succeeds and clears error status` — Verifies legitimate recovery startup after terminal error.

---

### 9. Explicit Testing Status

> [!IMPORTANT]
> **TEST STATUS: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.**  
> In strict compliance with the testing policy, zero tests, builds, compilers, or analyzers were executed. All source modifications and tests were verified exclusively via static source inspection, syntactic structure review, and AST analysis.

---

### 10. Confirmation of Unchanged Invariants

- **Storage Engine:** Storage, WebDAV server, account isolation, and filesystem engines remain completely decoupled and untouched.
- **Camera2 Lifecycle & Closure Barriers:** `SessionClosureBarrier`, immutable `CameraDevice` references, and lock order remain 100% intact.
- **Phase 22 Media Certification Gate:** No media or streaming certification gates were bypassed or altered.
