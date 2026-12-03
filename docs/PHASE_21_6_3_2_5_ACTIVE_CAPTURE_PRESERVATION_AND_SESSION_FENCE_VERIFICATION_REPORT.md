# ZDEXCLOUD — PHASE 21.6.3.2.5 ENGINEERING REPORT
## ACTIVE CAPTURE PRESERVATION, LIFECYCLE SEMANTICS & ACCOUNT-SESSION FENCE VERIFICATION

**Parent Phase:** Phase 21.6 — Camera Reconnection, Status & Settings  
**Sub-Phase:** Phase 21.6.3.2.5  
**Prerequisite:** Phase 21.6.3.2.4 Completed  
**Execution Policy:** Write-Only Testing & Static Source Inspection  
**Test Execution Status:** STRICTLY PROHIBITED — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28

---

## 1. Executive Summary & Root Cause Analysis

### 1.1 Root Cause of the Active / Pending Ownership Ambiguity
During the audit of Phase 21.6.3.2.4, an architectural contradiction was identified between `CaptureGenerationCoordinator.reservePendingStart()` and Scenario 72 (`test72_abortPendingStart_while_active_context_exists_preserves_active_context`):

1. **Premature Context Invalidation in `reservePendingStart()`**:
   When `reservePendingStart()` was invoked, it performed:
   ```kotlin
   val existing = currentContext
   existing?.isStopped = true
   val gen = sessionGeneration.incrementAndGet()
   pendingGeneration = gen
   currentState = CaptureState.OPENING
   ```
   This immediately set `existing.isStopped = true` on the operational context, clobbered `currentState` from `CAPTURING` to `OPENING`, and incremented `sessionGeneration`.
2. **False Operational Claim in Scenario 72**:
   Scenario 72 asserted that aborting a pending start preserved the active context, but only checked `assertSame(ctx1, coordinator.activeContext)`. In reality, because `isGenerationActive(sessionCtx)` evaluated `!sessionCtx.isStopped && sessionCtx.generation == sessionGeneration.get() && currentContext === sessionCtx`, `ctx1` had already been invalidated:
   - `ctx1.isStopped` was `true`.
   - `ctx1.generation` ($N$) did not equal `sessionGeneration.get()` ($N+1$ or $N+2$).
   - `currentState` was stuck in `OPENING`.
   Thus, `ctx1` was a dead "zombie" context retaining an object reference but entirely stripped of operational and callback authority.
3. **Configuration Overwrite**:
   `reservePendingStart()` directly wrote `activeCameraId = selectedId`, `activeWidth = width`, etc. If a pending reservation was aborted, the active capture's telemetry retained the configuration of the aborted replacement rather than the hardware actually running.

### 1.2 Resolution Strategy (Seamless Active Capture Preservation)
In Phase 21.6.3.2.5:
- A pending reservation is explicitly defined as a **Configuration Transition / Replacement Request**.
- An active capture context ($Ctx_A$) remains **genuinely authorized and operational** while a replacement reservation is pending ($Ctx_A.isStopped == false$, `isGenerationActive(Ctx_A) == true`, `currentState == CAPTURING`).
- Pending configuration parameters (`pendingCameraId`, `pendingWidth`, `pendingHeight`, `pendingFps`) are isolated from active metadata.
- Context retirement occurs **strictly at replacement open** inside `advanceGeneration()` (`existing?.isStopped = true`), never during reservation.
- If a pending reservation aborts via `abortPendingStart()`, the active capture continues running seamlessly and retains `CAPTURING` state.
- All callback checks (`authorizeOnOpened`, `authorizeOnConfigured`, `transitionSessionState`, `onCaptureRequestStarted`, `onPreviewFrameAvailable`, `checkCaptureReady`, `handleTimeout`, `handleHalError`) evaluate `sessionCtx.generation == currentContext?.generation && currentContext === sessionCtx && !sessionCtx.isStopped`.
- In Dart, `StopOperationToken` has had its default value removed (`sessionGeneration = 0`), making explicit session generation strictly mandatory at compile-time.

---

## 2. Exact Active and Pending Generation Semantics

| Component | Active Capture State | Pending Reservation State | Terminal / Idle State |
|---|---|---|---|
| **`currentContext`** | Non-null `CaptureSessionContext` ($Ctx_A$) | Retains $Ctx_A$ until replacement | `null` |
| **`currentContext.isStopped`** | `false` | `false` (remains active!) | `true` |
| **`pendingGeneration`** | `null` | Integer $Gen_R$ ($Gen_R > Gen_A$) | `null` |
| **`hasPendingStart`** | `false` | `true` | `false` |
| **`isGenerationActive(Ctx_A)`** | `true` | `true` | `false` |
| **`isPendingStartValid(Gen_R)`** | `false` (no pending) | `true` | `false` |
| **`currentState`** | `CAPTURING` (or `CONFIGURING`) | `CAPTURING` (active context state) | `IDLE` |
| **Active Telemetry (`activeCameraId`)** | $CameraId_A$ | $CameraId_A$ (preserved!) | Last known / `null` |
| **Pending Telemetry (`pendingCameraId`)** | `null` | $CameraId_R$ (isolated) | `null` |

---

## 3. State-Transition Table for All Six Scenarios

### Scenario 1: Active Capture with No Pending Reservation
- **Preconditions**: `advanceGeneration("0", 1280, 720, 30)` completed; frame verified.
- **`currentContext`**: $Ctx_1$ (Gen 1). `isStopped = false`.
- **`pendingGeneration`**: `null`. `hasPendingStart = false`.
- **`currentState`**: `CaptureState.CAPTURING`.
- **`isGenerationActive(Ctx_1)`**: `true`.
- **Callback Authority**: Frames and repeat requests from $Ctx_1$ are accepted.

### Scenario 2: Active Capture While a Replacement Reservation is Pending
- **Trigger**: `reservePendingStart("1", 1920, 1080, 60)` called while $Ctx_1$ is capturing.
- **`currentContext`**: Retains $Ctx_1$ (Gen 1). `isStopped = false`.
- **`pendingGeneration`**: 2. `hasPendingStart = true`. `pendingStartGeneration = 2`.
- **`currentState`**: `CaptureState.CAPTURING` (retained, NOT clobbered to `OPENING`).
- **`activeCameraId`**: "0" (retained). `pendingCameraId`: "1" (isolated).
- **`isGenerationActive(Ctx_1)`**: `true`.
- **Callback Authority**: $Ctx_1$ preview continues without glitching. No hardware opened yet for Gen 2.

### Scenario 3: Successful Replacement
- **Trigger**: FGS promotion succeeds; `advanceGeneration("1", 1920, 1080, 60, reservedGeneration = 2)` called.
- **`currentContext`**: Transitions to $Ctx_2$ (Gen 2). `isStopped = false`.
- **Old Context**: $Ctx_1$ returned as `oldCtxToRelease`; `Ctx_1.isStopped = true`.
- **Teardown**: `oldCtxToRelease?.releaseAll()` called outside lock to release Camera 0.
- **`pendingGeneration`**: `null`. `hasPendingStart = false`.
- **`currentState`**: Transitions to `CaptureState.OPENING` (for Camera 1).
- **`isGenerationActive(Ctx_1)`**: `false` (stale/stopped).
- **`isGenerationActive(Ctx_2)`**: `true`. Transitions to `CONFIGURING` then `CAPTURING`.

### Scenario 4: Failed Replacement Followed by Abort
- **Trigger**: FGS promotion rejected or hardware open throws; `abortPendingStart(2)` called.
- **`pendingGeneration`**: Cleared to `null`. `hasPendingStart = false`.
- **`pendingCameraId`**: Cleared to `null`.
- **`currentContext`**: Retains $Ctx_1$ (Gen 1). `isStopped = false`.
- **`currentState`**: Retains `CaptureState.CAPTURING` (NOT collapsed to `IDLE`).
- **`isGenerationActive(Ctx_1)`**: `true`.
- **State Notification**: No `IDLE` notification fired; active capture continues streaming.

### Scenario 5: Pending Replacement Superseded by Another Reservation
- **Trigger**: While Gen 2 is pending, `reservePendingStart("0", 3840, 2160, 30)` called, generating Gen 3.
- **`pendingGeneration`**: Transitions from 2 to 3.
- **Validation**: `isPendingStartValid(2) == false`, `isPendingStartValid(3) == true`.
- **`currentContext`**: $Ctx_1$ remains active and authorized throughout (`isGenerationActive(Ctx_1) == true`).
- **Delayed Callback**: If delayed FGS promotion for Gen 2 finishes, `isPendingStartValid(2)` returns `false`; Gen 2 is dropped.

### Scenario 6: Stop During Pending Replacement
- **Trigger**: User presses Stop; `stopSession(targetGeneration = null)` called.
- **`pendingGeneration`**: Cleared to `null`. `hasPendingStart = false`.
- **`currentContext`**: $Ctx_1.isStopped = true$; `currentContext = null`.
- **`currentState`**: `CaptureState.IDLE`.
- **Release**: $Ctx_1$ returned as `stoppedCtx` and released outside lock.
- **Outcome**: Both active stream and pending startup are terminated cleanly.

---

## 4. Operational Evidence for Active Capture Preservation

### 4.1 Native Source Evidence (`CaptureGenerationCoordinator.kt`)

In [`CaptureGenerationCoordinator.kt`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CaptureGenerationCoordinator.kt#L1182-L1228):
```kotlin
fun reservePendingStart(
    selectedId: String,
    width: Int,
    height: Int,
    fps: Int
): Int {
    var shouldNotify = false
    val gen = synchronized(stateLock) {
        val prevPending = pendingGeneration
        if (prevPending != null) {
            Log.w(TAG, "Superseding existing pending reservation gen=$prevPending with new start request")
        }

        val gen = sessionGeneration.incrementAndGet()
        pendingGeneration = gen

        pendingCameraId = selectedId
        pendingWidth = width
        pendingHeight = height
        pendingFps = fps

        // If no active context is currently running, transition coordinator to OPENING.
        // If an active context is already running, it continues capturing seamlessly.
        if (currentContext == null) {
            activeCameraId = selectedId
            activeWidth = width
            activeHeight = height
            activeFps = fps
            lastErrorMessage = null
            activeTimeoutRunnable = null

            currentState = CaptureState.OPENING
            shouldNotify = true
        }
        gen
    }
    if (shouldNotify) {
        val meta = getCaptureMetadata()
        stateListener?.onStateChanged(CaptureState.OPENING, meta)
    }
    return gen
}
```

And in `isGenerationActive()`:
```kotlin
fun isGenerationActive(sessionCtx: CaptureSessionContext): Boolean {
    return synchronized(stateLock) {
        !sessionCtx.isStopped &&
        currentContext === sessionCtx &&
        sessionCtx.generation == currentContext?.generation
    }
}
```

**Key Evidence**:
1. `existing?.isStopped = true` was completely eliminated from `reservePendingStart()`.
2. `currentContext` is never mutated during reservation.
3. `sessionCtx.generation == currentContext?.generation` decouples active context authorization from pending reservations.
4. Active capture callbacks continue to be processed with zero interruption while `pendingGeneration != null`.

---

## 5. Same-User Logout / Re-Login Lifecycle Trace & Hook Evidence

### 5.1 Source-Level Hook Registration & Firing Order

```mermaid
sequenceDiagram
    autonumber
    participant App as Application / User
    participant Auth as AuthStateNotifier
    participant CamStatic as CameraStateNotifier (Static)
    participant CamInstance as CameraStateNotifier (Instance)
    participant Storage as Camera Secure Storage

    App->>Auth: logout()
    Note over Auth: Step 1: Synchronous Immediate Hooks
    Auth->>CamStatic: _fireImmediateInvalidation() -> invalidateAllActiveRegistrations()
    CamStatic->>CamInstance: invalidateInFlightRegistrations()
    Note over CamInstance: _registrationGeneration++ (e.g. Gen 5 -> Gen 6)<br/>_activeStopToken = null<br/>_activeRegistrationUserId = null
    
    Note over Auth: Step 2: Asynchronous Global Session Cleared
    Auth->>CamInstance: notifySessionCleared() -> sessionClearedHook()
    CamInstance->>CamInstance: invalidateInFlightRegistrations() (_registrationGeneration++ -> Gen 7)
    CamInstance->>Storage: clearCameraRegistration() (purges device/camera keys)

    Note over Auth: Step 3: Reactive State Update
    Auth->>CamInstance: ref.listen(authStateProvider) (status == unauthenticated)
    CamInstance->>CamInstance: invalidateInFlightRegistrations() (_registrationGeneration++ -> Gen 8)

    App->>Auth: login(same user credentials)
    Auth->>CamInstance: ref.listen(authStateProvider) / onAccountChanged(userId)
    CamInstance->>CamInstance: detects _activeRegistrationUserId == null != userId
    CamInstance->>CamInstance: invalidateInFlightRegistrations() (_registrationGeneration++ -> Gen 9)
    CamInstance->>CamInstance: _activeRegistrationUserId = userId

    Note over CamInstance: Delayed Native Stop from Step 0 Arrives
    CamInstance->>CamInstance: token.hasStateMutationAuthority(currentSessionGen: 9)
    Note over CamInstance: Token has sessionGeneration: 5 != 9<br/>AUTHORITY REVOKED -> REJECTED
```

### 5.2 Source File References
- **Immediate Hook Registration**: [`main.dart:20, 76`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server Project/Android app/Android app code/lib/main.dart#L20).
- **Immediate Hook Execution**: [`auth_state.dart:390`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/lib/features/auth/application/auth_state.dart#L390).
- **Global Session Cleared Execution**: [`auth_state.dart:398`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/lib/features/auth/application/auth_state.dart#L398).
- **Reactive Auth Listener**: [`camera_state.dart:3793-3804`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/lib/features/camera/application/camera_state.dart#L3793-L3804).
- **Generation Increment**: [`camera_state.dart:1194`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/lib/features/camera/application/camera_state.dart#L1194).

---

## 6. StopOperationToken Construction Sites & Explicit Generation Evidence

### 6.1 Constructor Definition
In [`camera_state.dart`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/lib/features/camera/application/camera_state.dart#L1004-L1010):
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
    required this.sessionGeneration, // REQUIRED: Default = 0 removed!
  });
```

### 6.2 Complete Construction Inventory
Every construction site across the repository supplies an explicit `sessionGeneration`:

1. **Production Construction** ([`camera_state.dart:3235`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/lib/features/camera/application/camera_state.dart#L3235)):
   ```dart
   final token = StopOperationToken(
     operationId: opId,
     targetGeneration: targetGen,
     allocatedGenerationAtStart: _allocatedCaptureGeneration,
     userId: _activeRegistrationUserId,
     sessionGeneration: _registrationGeneration, // Explicit production value
   );
   ```
2. **Test Construction 1 & 2** ([`camera_status_reconciliation_test.dart:3536, 3577, 3584`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/test/unit/camera_status_reconciliation_test.dart#L3536)): Explicitly passes `sessionGeneration: 0`.
3. **Test Construction 3, 4, 5** ([`camera_status_reconciliation_test.dart:3827, 3834, 3849`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/test/unit/camera_status_reconciliation_test.dart#L3827)): Explicitly passes `sessionGeneration: 1`.
4. **Test Construction 6** ([`camera_status_reconciliation_test.dart:4077`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/test/unit/camera_status_reconciliation_test.dart#L4077)): Explicitly passes `sessionGeneration: 7`.

No silent default fallback exists. Any future attempt to instantiate `StopOperationToken` without `sessionGeneration` fails at compile time.

---

## 7. Tests Authored & Updated (NOT RUN)

All tests are annotated with `// NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28`.

### 7.1 Native Kotlin Unit Tests (`CaptureGenerationCoordinatorTest.kt`)
- **Updated Scenario 72 (`test72`)**: Aborting pending replacement while older active context exists preserves active context operational authority (`isGenerationActive(ctx1) == true`, `ctx1.isStopped == false`, `coordinator.state == CAPTURING`).
- **New Scenario 75 (`test75`)**: Stale pending-start callbacks cannot mutate active capture or release its resources.
- **New Scenario 76 (`test76`)**: Successful replacement transitions ownership exactly once and invalidates the old context outside lock.
- **New Scenario 77 (`test77`)**: Stop operation during pending replacement stops active capture and cancels pending reservation simultaneously.

### 7.2 Dart Unit Tests (`camera_status_reconciliation_test.dart`)
- **Phase 21.6.3.2.5 Test 1**: Real `AuthStateNotifier` logout invalidation hook advances registration generation and revokes in-flight Stop.
- **Phase 21.6.3.2.5 Test 2**: Real `sessionClearedHook` async invocation guarantees Stop token revocation.
- **Phase 21.6.3.2.5 Test 3**: Account switch from User A to User B revokes in-flight Stop authority via `onAccountChanged`.
- **Phase 21.6.3.2.5 Test 4**: Device re-registration via `registerDevice` advances registration generation and revokes Stop.
- **Phase 21.6.3.2.5 Test 5**: Duplicate hook invocations maintain strictly monotonic generation without contradictory state.
- **Phase 21.6.3.2.5 Test 6**: `StopOperationToken` requires explicit `sessionGeneration` without default fallback.

---

## 8. Exact Files Modified

1. **[`CaptureGenerationCoordinator.kt`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CaptureGenerationCoordinator.kt)**:
   - Added pending configuration metadata fields (`pendingCameraId`, `pendingWidth`, `pendingHeight`, `pendingFps`).
   - Decoupled `reservePendingStart()` from active context invalidation.
   - Preserved active capture telemetry and `CAPTURING` state during pending reservations.
   - Updated `isGenerationActive` and all callback authorizations to check `currentContext?.generation == sessionCtx.generation && currentContext === sessionCtx && !sessionCtx.isStopped`.
2. **[`camera_state.dart`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/lib/features/camera/application/camera_state.dart)**:
   - Removed default `sessionGeneration = 0` from `StopOperationToken` constructor, enforcing `required this.sessionGeneration`.
3. **[`CaptureGenerationCoordinatorTest.kt`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/android/app/src/test/kotlin/net/remotenode/fileserver/camera/CaptureGenerationCoordinatorTest.kt)**:
   - Updated Scenario 72; added Scenarios 75, 76, and 77.
4. **[`camera_status_reconciliation_test.dart`](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/Android%20app/Android%20app%20code/test/unit/camera_status_reconciliation_test.dart)**:
   - Added Phase 21.6.3.2.5 test group with Tests 1 through 6.

---

## 9. Confirmation of Preservation Invariants

- **Storage Engine**: Zero modifications. Storage file serving and credentials remain completely isolated.
- **Camera2 Closure Barriers**: `SessionClosureBarrier`, immutable `owningDevice`, and lock hierarchies are strictly preserved.
- **Phase 22 Production Media Certification Gate**: Remains intact; local capture does not report remote streaming or online status.
- **Testing Policy**: Strictly observed. Zero test commands executed.

---

## 10. Phase Sign-Off & Next Steps

Phase 21.6.3.2.5 has resolved the active capture preservation ambiguity, verified the complete real-world account lifecycle invalidation hook cascade, and enforced mandatory explicit session generation.

All implementation and write-only testing are complete. Awaiting user review and authorization.
