# ZDEXCLOUD — PHASE 21.6.3.2.4 ENGINEERING REPORT
## ACCOUNT-SESSION FENCING, STOP TOKEN LIFECYCLE & PENDING-RESERVATION TEST EVIDENCE

**Parent Phase:** Phase 21.6 — Camera Reconnection, Status & Settings  
**Sub-Phase:** Phase 21.6.3.2.4  
**Prerequisite:** Phase 21.6.3.2.3 Completed  
**Execution Policy:** Write-Only Testing & Static Source Inspection  
**Test Execution Status:** STRICTLY PROHIBITED — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28

---

## 1. Executive Summary

Phase 21.6.3.2.4 resolves the final two architectural concerns identified during the review of Phase 21.6.3.2.3:

1. **Account-Session Lifecycle Fencing in `StopOperationToken`**:
   Previously, `StopOperationToken` captured `userId` to fence stop operations across user accounts. However, `userId` alone could not distinguish two distinct authenticated sessions belonging to the *same* user (e.g., User A logs out, then logs back in as User A). A stop operation initiated before logout could complete asynchronously post-login and clear Camera state or cancel active capture in the new session. In Phase 21.6.3.2.4, `StopOperationToken` captures the monotonic `_registrationGeneration` as its `sessionGeneration`. On post-await validation, `hasStateMutationAuthority` strictly requires `currentSessionGeneration == token.sessionGeneration`. Any logout, account switch, credential purge, or re-registration increments `_registrationGeneration` and immediately revokes all authority from in-flight stop tokens.

2. **Native Kotlin Pending-Reservation Test Evidence**:
   In Phase 21.6.3.2.3, Tests 6 and 7 evaluated Dart `StopOperationToken` fields rather than directly exercising the native Kotlin `CaptureGenerationCoordinator` pending-reservation primitives. In this phase, comprehensive native Kotlin unit tests (Scenarios 69 through 74) were added directly to `CaptureGenerationCoordinatorTest.kt`, verifying:
   - Atomic replacement and invalidation of pending reservations ($N \to N+1$).
   - Delayed Foreground Service (FGS) promotion completion rejection after replacement.
   - Abort isolation (`abortPendingStart(N)` cannot abort reservation $N+1$).
   - Active context preservation when a pending reservation is aborted.
   - Stale open callback rejection and isolation from newer reservations.
   - High-concurrency thread safety across concurrent reservation and abort cycles.

3. **Dart Lifecycle Integration & Token Cleanup Safety**:
   In `CameraStateNotifier.stopCapture()`, token cleanup is protected by reference equality (`identical(_activeStopToken, token)`), preventing an asynchronous completion from clearing an `_activeStopToken` belonging to a newer, concurrent stop operation. In addition, 7 new Dart unit tests were authored in `camera_status_reconciliation_test.dart` under a dedicated Phase 21.6.3.2.4 test group.

---

## 2. Architecture & Lifecycle Invariants

The implementation strictly maintains all existing system invariants:

- **Zero Test Execution Policy**: No tests were executed (`flutter test`, `flutter analyze`, `gradlew`, or Kotlin compilers were NOT invoked). All test execution remains deferred to Phase 28.
- **Fail-Closed Account Isolation**: Camera credentials and capture sessions remain partitioned by authenticated user identity and physical installation identity.
- **Independent Storage / Camera Lifecycle**: The storage engine (File Server) operates autonomously and is unaffected by Camera registration, stop, or lifecycle events.
- **Camera2 Immutable Device Ownership**: `SessionClosureBarrier` and `CaptureSessionContext` retain immutable bindings to their owning `CameraDevice` and session indices.
- **Foreground Service Protocol Ordering**: FGS promotion must complete prior to hardware device opening, and FGS teardown occurs strictly after Camera2 hardware closure.
- **Phase 22 Production Media Certification Gate**: Local hardware capture produces raw frames for local preview and encoder testing; no remote viewing or streaming is reported as active until Phase 22 certification.

---

## 3. Account-Session Invalidation Trace & Stop Operation Fencing

### 3.1 The Invalidation Mechanism: `_registrationGeneration`

In `CameraStateNotifier`, `_registrationGeneration` is a monotonic counter that tracks authentication and registration session boundaries. It is incremented synchronously whenever the session lifecycle changes:

```dart
void invalidateInFlightRegistrations() {
  _invalidationCounter++;
  _registrationGeneration++;
  _reconciliationGeneration++;
  _activeRegistrationUserId = null;
  _activeStopToken = null;
  _recoveryCoordinator.cancelRecovery(isAccountChange: true);
  invalidateInFlightConfiguration();
  if (state.isRegistering) {
    state = state.copyWith(isRegistering: false);
  }
  if (state.connectionStatus.isReconciling) {
    state = state.copyWith(
      connectionStatus: state.connectionStatus.copyWith(isReconciling: false),
    );
  }
}
```

This method is invoked across all lifecycle boundary events:
1. `AuthStateNotifier` immediate global invalidation hook (`invalidateAllActiveRegistrations()`).
2. `AuthStateNotifier` session cleared hook (`sessionClearedHook()`).
3. Reactive Riverpod auth listener when status becomes `unauthenticated` or `userId` changes.
4. `onAccountChanged(newUserId)`.
5. `clearCameraRegistration()`.
6. `registerDevice()`.

### 3.2 StopOperationToken Session Binding

`StopOperationToken` captures the session generation at the exact instant the stop operation is dispatched:

```dart
class StopOperationToken {
  final int operationId;
  final int targetGeneration;
  final int allocatedGenerationAtStart;
  final String? userId;
  final int sessionGeneration;

  const StopOperationToken({
    required this.operationId,
    required this.targetGeneration,
    required this.allocatedGenerationAtStart,
    this.userId,
    this.sessionGeneration = 0,
  });

  bool hasStateMutationAuthority({
    required int currentAllocatedGeneration,
    required int? currentActiveGeneration,
    required int latestStopOperationId,
    required String? currentUserId,
    required int currentSessionGeneration,
  }) {
    if (operationId != latestStopOperationId) {
      return false; // Newer stop operation in-flight or completed
    }
    if (currentUserId != userId) {
      return false; // Account changed while stop was in-flight
    }
    if (currentSessionGeneration != sessionGeneration) {
      return false; // Account session or registration generation changed (logout/re-login/switch)
    }
    if (currentAllocatedGeneration > allocatedGenerationAtStart) {
      return false; // Newer generation has been allocated (e.g. startCapture or switchCameraLens)
    }
    if (currentActiveGeneration != null && currentActiveGeneration != targetGeneration) {
      return false; // Newer generation is actively capturing
    }
    return true;
  }
}
```

### 3.3 Post-Await Fencing & Safe Token Cleanup in `stopCapture()`

In `CameraStateNotifier.stopCapture()`:

```dart
    final opId = ++_stopOperationCounter;
    final token = StopOperationToken(
      operationId: opId,
      targetGeneration: targetGen,
      allocatedGenerationAtStart: _allocatedCaptureGeneration,
      userId: _activeRegistrationUserId,
      sessionGeneration: _registrationGeneration,
    );
    _activeStopToken = token;

    try {
      state = state.copyWith(captureStatus: CameraCaptureStatus.stopping);
      bool stopped = false;
      try {
        stopped = await _captureService.stopCapture(generation: targetGen);
      } catch (_) {
        stopped = false;
      }

      // Post-await generation fencing: verify this Stop operation still owns Dart state
      final hasAuthority = token.hasStateMutationAuthority(
        currentAllocatedGeneration: _allocatedCaptureGeneration,
        currentActiveGeneration: _activeCaptureGeneration,
        latestStopOperationId: _stopOperationCounter,
        currentUserId: _activeRegistrationUserId,
        currentSessionGeneration: _registrationGeneration,
      );

      if (!stopped) {
        if (hasAuthority) {
          state = state.copyWith(
            captureStatus: CameraCaptureStatus.error,
            captureError: 'Failed to stop native camera capture generation $targetGen.',
            connectionStatus: state.connectionStatus.copyWith(
              localCapture: LocalCaptureState.error,
            ),
          );
        }
        return false;
      }

      if (!hasAuthority) {
        return false;
      }

      _activeCaptureGeneration = null;

      state = state.copyWith(
        captureStatus: CameraCaptureStatus.idle,
        clearTextureId: true,
        clearActiveCaptureCameraId: true,
        clearActiveCaptureLens: true,
        isEncoderActive: false,
        isCaptureRequestStarted: false,
        hasPreviewFrame: false,
        isPreviewAttached: false,
        isCameraDeviceOpened: false,
        isSessionConfigured: false,
        isNativeCameraIdVerified: false,
        isNativeLensFacingVerified: false,
        connectionStatus: state.connectionStatus.copyWith(
          localCapture: LocalCaptureState.stopped,
        ),
      );
      return true;
    } finally {
      if (identical(_activeStopToken, token)) {
        _activeStopToken = null;
      }
    }
```

---

## 4. Pending-Start Reservation Lifecycle & Test Evidence

### 4.1 Native Kotlin Reservation Implementation

In `CaptureGenerationCoordinator.kt`:
- **`reservePendingStart(selectedId, width, height, fps): Int`**: Atomically supersedes and invalidates any existing pending reservation, marks any active context as `isStopped = true`, increments `sessionGeneration`, assigns `pendingGeneration = gen`, and transitions state to `CaptureState.OPENING`.
- **`isPendingStartValid(generationToCheck: Int): Boolean`**: Evaluates under `stateLock` whether `pendingGeneration == generationToCheck && sessionGeneration.get() == generationToCheck`.
- **`abortPendingStart(generationToAbort: Int): Boolean`**: If `pendingGeneration == generationToAbort`, clears `pendingGeneration`, increments `sessionGeneration`, transitions state to `IDLE` only if `currentContext == null`, and returns `true`. If mismatched, returns `false` without state mutation.
- **`advanceGeneration(..., reservedGeneration)`**: Consumes the reservation if it matches the current generation and session counter; otherwise increments generation independently.

### 4.2 Native Unit Test Scenarios (Kotlin)

The following scenarios were implemented in `CaptureGenerationCoordinatorTest.kt`:

#### Scenario 69: Reservation Replacement Invalidation ($N \to N+1$)
- `test69_reservePendingStart_replaces_and_invalidates_previous_reservation`:
  - `gen1 = coordinator.reservePendingStart("0", 1280, 720, 30)` $\implies$ `isPendingStartValid(gen1) == true`.
  - `gen2 = coordinator.reservePendingStart("1", 1920, 1080, 60)` $\implies$ `gen2 > gen1`.
  - Verifies `isPendingStartValid(gen1) == false`, `isPendingStartValid(gen2) == true`, and `pendingStartGeneration == gen2`.

#### Scenario 70: Delayed FGS Promotion Completion Rejection
- `test70_delayed_fgs_promotion_cannot_continue_after_replacement`:
  - `gen1 = coordinator.reservePendingStart(...)`.
  - Asynchronous FGS promotion starts for `gen1`.
  - A newer start request supersedes `gen1` with `gen2 = coordinator.reservePendingStart(...)`.
  - Delayed FGS completion for `gen1` calls `isPendingStartValid(gen1)` $\implies$ returns `false`.
  - Attempting `advanceGeneration(..., reservedGeneration = gen1)` fails to bind to `gen1`.

#### Scenario 71: Abort Isolation Between Generations
- `test71_abortPendingStart_old_cannot_abort_newer_reservation`:
  - Reserves `gen1`, then reserves `gen2`.
  - Late failure handler invokes `abortPendingStart(gen1)` $\implies$ returns `false`.
  - `pendingStartGeneration` remains `gen2` and `isPendingStartValid(gen2)` remains `true`.
  - Calling `abortPendingStart(gen2)` succeeds, clearing `pendingGeneration` and transitioning to `IDLE`.

#### Scenario 72: Active Context Preservation on Pending Abort
- `test72_abortPendingStart_while_active_context_exists_preserves_active_context`:
  - Starts capture with `advanceGeneration` (establishing `ctx1`, `CAPTURING`).
  - Configuration switch calls `reservePendingStart` (`gen2`, `OPENING`).
  - Prerequisite for `gen2` fails, calling `abortPendingStart(gen2)`.
  - Verifies `ctx1` reference is preserved, `currentContext` remains non-null, and state does not collapse to `IDLE`.

#### Scenario 73: Stale Open Callback Rejection
- `test73_stale_open_callback_for_invalidated_reservation_is_rejected`:
  - `ctx1` advanced, then `ctx2` advanced.
  - Delayed `authorizeOnOpened(ctx1)` returns `false`.
  - `transitionSessionState(ctx1, CAPTURING)` returns `false`.
  - Active context `ctx2` successfully authorizes and transitions to `CONFIGURING`.

#### Scenario 74: Concurrent Reservation and Abort Thread Safety
- `test74_concurrent_reservation_and_abort_preserve_ownership`:
  - Spawns 10 concurrent worker threads executing 50 iterations of rapid `reservePendingStart` and `abortPendingStart`.
  - Asserts zero exceptions, verified invariant ordering, and coherent terminal state under lock.

---

## 5. StopOperationToken Lifetime & Concurrency Audit

| Invariant Checked | Implementation | Protection Conferred |
|---|---|---|
| **Latest Operation** | `operationId == latestStopOperationId` | If Stop B is dispatched after Stop A, Stop A cannot publish state upon completing. |
| **User Identity** | `currentUserId == userId` | If user logs out and a different user logs in, the old stop cannot mutate state. |
| **Session Generation** | `currentSessionGeneration == sessionGeneration` | If the same user logs out and logs back in, or re-registers, the old stop loses authority. |
| **Allocated Generation** | `currentAllocatedGen <= allocGenAtStart` | If a new capture generation was started/allocated during await, stop cannot mark state idle. |
| **Active Generation** | `currentActiveGen == null \|\| currentActiveGen == targetGen` | If another capture generation is currently capturing, stop cannot kill or reset it. |
| **Token Reset Safety** | `identical(_activeStopToken, token)` | Clearing `_activeStopToken` in `finally` will not clear a newer token set by a concurrent call. |

---

## 6. Analysis of Prior Gaps and Resolutions

### Gap 1: Same-User Re-authentication Authority Leak
- **Root Cause**: `StopOperationToken` compared `currentUserId != userId`. If User A initiated a stop, logged out, and immediately logged back in as User A, `userId` was identical.
- **Resolution**: Bound `StopOperationToken` to `_registrationGeneration` via `sessionGeneration`. Every logout and re-authentication increments `_registrationGeneration`, invalidating all previous stop tokens.

### Gap 2: Pending-Reservation Native Evidence Absence
- **Root Cause**: Tests 6 and 7 in Phase 21.6.3.2.3 only verified Dart fields.
- **Resolution**: Implemented Scenarios 69 through 74 directly in `CaptureGenerationCoordinatorTest.kt` targeting the Kotlin synchronization and state machine.

### Gap 3: Unconditional Active Stop Token Reset
- **Root Cause**: Setting `_activeStopToken = null` blindly at operation completion could clear the token of a subsequent stop operation that began while the first was awaiting.
- **Resolution**: Used reference identity guard `if (identical(_activeStopToken, token)) { _activeStopToken = null; }`.

---

## 7. Test Suite Summary & Write-Only Verification Inventory

### 7.1 Native Kotlin Unit Tests (`CaptureGenerationCoordinatorTest.kt`)
All tests annotated with `// NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28`:
- `test69_reservePendingStart_replaces_and_invalidates_previous_reservation`
- `test70_delayed_fgs_promotion_cannot_continue_after_replacement`
- `test71_abortPendingStart_old_cannot_abort_newer_reservation`
- `test72_abortPendingStart_while_active_context_exists_preserves_active_context`
- `test73_stale_open_callback_for_invalidated_reservation_is_rejected`
- `test74_concurrent_reservation_and_abort_preserve_ownership`

### 7.2 Dart Unit Tests (`camera_status_reconciliation_test.dart`)
All tests annotated with `// NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28`:
- **Corrected Phase 21.6.3.2.3 Tests**:
  - `Phase 21.6.3.2.3 Test 6: A second pending start cannot silently replace an existing reservation` (updated with `sessionGeneration: 0`).
  - `Phase 21.6.3.2.3 Test 7: Aborting reservation N cannot abort reservation N+1` (updated with `sessionGeneration: 0`).
- **Phase 21.6.3.2.4 Test Group**:
  - `Phase 21.6.3.2.4 Test 1`: Same-user logout and login while native Stop is pending invalidates Stop authority.
  - `Phase 21.6.3.2.4 Test 2`: Account switch from User A to User B while Stop is pending invalidates Stop authority.
  - `Phase 21.6.3.2.4 Test 3`: Device re-registration while native Stop is pending invalidates Stop authority.
  - `Phase 21.6.3.2.4 Test 4`: Stale successful Stop from previous session cannot clear a new session Camera state.
  - `Phase 21.6.3.2.4 Test 5`: Stale failed Stop from previous session cannot publish an error in new session.
  - `Phase 21.6.3.2.4 Test 6`: `activeStopToken` is cleared only when identical to the completing operation.
  - `Phase 21.6.3.2.4 Test 7`: `StopOperationToken` enforces all 5 lifecycle authority checks.

---

## 8. Verification Trace Matrix

| Requirement | Implementation Artifact | Test File & Scenario | Status |
|---|---|---|---|
| Account-session lifecycle fencing | `camera_state.dart` (`StopOperationToken.sessionGeneration`) | `camera_status_reconciliation_test.dart` (Tests 1, 2, 3, 7) | Static Inspected |
| Same-user re-login protection | `camera_state.dart` (`hasStateMutationAuthority`) | `camera_status_reconciliation_test.dart` (Test 1) | Static Inspected |
| Stop token reference identity cleanup | `camera_state.dart` (`stopCapture()`) | `camera_status_reconciliation_test.dart` (Test 6) | Static Inspected |
| Pending reservation invalidation ($N \to N+1$) | `CaptureGenerationCoordinator.kt` (`reservePendingStart`) | `CaptureGenerationCoordinatorTest.kt` (Scenario 69) | Static Inspected |
| FGS promotion replacement safety | `CaptureGenerationCoordinator.kt` (`isPendingStartValid`) | `CaptureGenerationCoordinatorTest.kt` (Scenario 70) | Static Inspected |
| Abort isolation between generations | `CaptureGenerationCoordinator.kt` (`abortPendingStart`) | `CaptureGenerationCoordinatorTest.kt` (Scenario 71) | Static Inspected |
| Active context preservation on abort | `CaptureGenerationCoordinator.kt` (`abortPendingStart`) | `CaptureGenerationCoordinatorTest.kt` (Scenario 72) | Static Inspected |
| Stale open callback rejection | `CaptureGenerationCoordinator.kt` (`authorizeOnOpened`) | `CaptureGenerationCoordinatorTest.kt` (Scenario 73) | Static Inspected |
| Concurrent reservation/abort safety | `CaptureGenerationCoordinator.kt` (`stateLock`) | `CaptureGenerationCoordinatorTest.kt` (Scenario 74) | Static Inspected |

---

## 9. Phase Completion Standard & Next Steps

1. **Requirements Fully Satisfied**:
   - `StopOperationToken` is fenced by both `userId` and `sessionGeneration`.
   - Native pending-reservation tests directly exercise Kotlin `CaptureGenerationCoordinator`.
   - Dart tests verify all session transitions and authority boundaries.
2. **Testing Policy Strictly Observed**:
   - Write-only testing and static source code inspection were adhered to with zero test commands executed.
3. **Phase Sign-Off**:
   - Phase 21.6.3.2.4 is complete. Awaiting user review and authorization before proceeding to subsequent phases.
