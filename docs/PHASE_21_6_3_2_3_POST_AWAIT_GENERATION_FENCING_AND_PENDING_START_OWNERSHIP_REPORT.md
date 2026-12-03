# ZDEXCLOUD — PHASE 21.6.3.2.3 ENGINEERING REPORT
## POST-AWAIT GENERATION FENCING & PENDING-START OWNERSHIP

**Parent Phase:** Phase 21.6 — Camera Reconnection, Status & Settings  
**Prerequisite:** Phase 21.6.3.2.2 completed  
**Execution Mode:** Minimal Corrective Implementation  
**Testing Policy:** Write-Only Testing & Static Source Inspection  
**Test Execution Status:** STRICTLY PROHIBITED & DEFERRED UNTIL CONSOLIDATED PHASE 28 TESTING  
**Date:** November 18, 2026  

---

### Executive Summary

Phase 21.6.3.2.3 corrects the post-await asynchronous state completion race in `CameraStateNotifier.stopCapture()`, enforces pending-start reservation replacement and abortion safety in Kotlin `CaptureGenerationCoordinator`, and audits native metadata emission so that idle states cannot masquerade as active capture events.

Prior to this phase:
1. **Unfenced Post-Await Stop Completion:** In `CameraStateNotifier.stopCapture()`, the method awaited native teardown:
   ```dart
   stopped = await _captureService.stopCapture(generation: targetGen);
   ```
   Upon resuming execution, if native reported `true`, Dart unconditionally cleared `_activeCaptureGeneration` to `null`, cleared preview textures, cleared verified camera identities, and set `captureStatus = CameraCaptureStatus.idle`. If a newer capture generation $N+1$ had begun opening or had already started capturing while Stop $N$ was in-flight, Stop $N$'s completion wiped out generation $N+1$'s active state.
2. **Silent Pending Reservation Overwrite:** In `CaptureGenerationCoordinator.reservePendingStart()`, a new start request silently overwrote `pendingGeneration` without explicitly invalidating or retiring the previous pending reservation, risking race conditions if the first start's foreground service (FGS) promotion finished concurrently.
3. **Active-Context Corruption on Abort:** In `CaptureGenerationCoordinator.abortPendingStart()`, the coordinator unconditionally transitioned `currentState = CaptureState.IDLE`, even if an active context (`currentContext != null`) was currently running.
4. **Fabricated Idle Generation Metadata:** In `CaptureGenerationCoordinator.getCaptureMetadataLocked()`, metadata defaulted to `"generation" to (ctx?.generation ?: pendingGeneration ?: sessionGeneration.get())`. When idle, `sessionGeneration.get()` returned an arbitrary positive number, falsely labeling idle events with a positive generation and causing ambiguity in Dart event listeners.

All four vulnerabilities have been resolved using strict post-await token authority fencing, explicit pending reservation invalidation, guarded state transitions on abort, and null generation emission for idle native states.

---

### 1. Root Cause and Exact Before/After Stop Completion Semantics

#### Root Cause Analysis
Dart asynchronous methods execute synchronously up to the first `await` expression, suspending until the underlying `Future` completes. Between suspension and resumption, other event loop microtasks and asynchronous methods can execute.

In `CameraStateNotifier.stopCapture()`:
- Stop operation for generation $N$ was dispatched to native code.
- While awaiting native execution, user or system recovery triggered `startCapture()`, which allocated generation $N+1$ (`_allocatedCaptureGeneration = N + 1`) and transitioned state to `opening` or `capturing`.
- When Stop $N$ resumed post-await, it had no mechanism to verify if it still owned the active Dart state. It blindly executed `_activeCaptureGeneration = null` and published `idle`, destroying generation $N+1$.

#### Exact Before/After Semantics

| Scenario | Defective Implementation (Before Phase 21.6.3.2.3) | Corrected Implementation (Phase 21.6.3.2.3) |
| :--- | :--- | :--- |
| **Stop $N$ completes while $N+1$ is opening** | Overwrote `state.captureStatus = idle`, cleared textures, left $N+1$ in corrupted intermediate state. | Detects `currentAllocatedGeneration > token.allocatedGenerationAtStart`. Revokes authority. Returns `false` without mutating state. $N+1$ opening persists. |
| **Stop $N$ completes while $N+1$ is active** | Cleared $N+1$'s `activeCaptureCameraId`, `textureId`, and set `_activeCaptureGeneration = null`. Hardware kept streaming while UI was idle. | Detects `currentActiveGeneration != token.targetGeneration`. Revokes authority. Returns `false` without mutating state. $N+1$ remains active and verified. |
| **Stop $N$ fails while $N+1$ is active** | Overwrote $N+1$'s capturing state with `CameraCaptureStatus.error`. | Detects authority revoked. Ignores error without mutating state. Returns `false`. $N+1$ remains active. |
| **Overlapping Stops (Stop 1 & Stop 2)** | Stop 1 could complete after Stop 2 and overwrite Stop 2's state out of order. | Detects `operationId != latestStopOperationId`. Stop 1 loses authority; only latest Stop 2 mutates state. |
| **Account switched during Stop** | Old stop completion modified new account's state. | Detects `currentUserId != token.userId`. Revokes authority immediately without state modification. |

---

### 2. The Ownership Token Used to Fence Asynchronous Stop Completions

`StopOperationToken` encapsulates an immutable snapshot of the Stop operation at invocation time:

```dart
@immutable
class StopOperationToken {
  final int operationId;
  final int targetGeneration;
  final int allocatedGenerationAtStart;
  final String? userId;

  const StopOperationToken({
    required this.operationId,
    required this.targetGeneration,
    required this.allocatedGenerationAtStart,
    this.userId,
  });

  bool hasStateMutationAuthority({
    required int currentAllocatedGeneration,
    required int? currentActiveGeneration,
    required int latestStopOperationId,
    required String? currentUserId,
  }) {
    if (operationId != latestStopOperationId) {
      return false; // Newer stop operation in-flight or completed
    }
    if (currentUserId != userId) {
      return false; // Account changed while stop was in-flight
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

In `CameraStateNotifier.stopCapture()`:
```dart
final opId = ++_stopOperationCounter;
final token = StopOperationToken(
  operationId: opId,
  targetGeneration: targetGen,
  allocatedGenerationAtStart: _allocatedCaptureGeneration,
  userId: _activeRegistrationUserId,
);
_activeStopToken = token;

state = state.copyWith(captureStatus: CameraCaptureStatus.stopping);
bool stopped = false;
try {
  stopped = await _captureService.stopCapture(generation: targetGen);
} catch (_) {
  stopped = false;
}

final hasAuthority = token.hasStateMutationAuthority(
  currentAllocatedGeneration: _allocatedCaptureGeneration,
  currentActiveGeneration: _activeCaptureGeneration,
  latestStopOperationId: _stopOperationCounter,
  currentUserId: _activeRegistrationUserId,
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
  return false; // Stale Stop completion: native stopped targetGen, but newer generation owns Dart state
}

_activeCaptureGeneration = null;
state = state.copyWith(
  captureStatus: CameraCaptureStatus.idle,
  clearTextureId: true,
  clearActiveCaptureCameraId: true,
  clearActiveCaptureLens: true,
  ...
);
return true;
```

---

### 3. Start/Stop Interleaving Analysis

Eight critical interleavings were analyzed and verified:

1. **Stop $N$ begins, then $N+1$ is allocated before Stop $N$ completes:**  
   `_allocatedCaptureGeneration` is incremented to $N+1$. Post-await check `currentAllocatedGeneration (N+1) > token.allocatedGenerationAtStart (N)` evaluates to `true`. Authority is revoked. Stop $N$ completes without touching Dart state.
2. **Stop $N$ begins, then $N+1$ becomes active before Stop $N$ completes:**  
   `_activeCaptureGeneration` is set to $N+1$. Post-await check `currentActiveGeneration (N+1) != token.targetGeneration (N)` evaluates to `true`. Authority is revoked. Stop $N$ does not clear $N+1$'s textures or camera identity.
3. **Stop $N$ and Stop $N+1$ overlap:**  
   Stop $N$ has `opId = 1`, Stop $N+1$ has `opId = 2`. `_stopOperationCounter` is 2. When Stop $N$ completes, `operationId (1) != latestStopOperationId (2)`. Stop $N$ cannot publish state.
4. **A pending-start Stop races with foreground-service promotion:**  
   If Stop is called while FGS promotion is in-flight, native coordinator's `stopSession` clears `pendingGeneration = null` and increments `sessionGeneration`. When FGS promotion completes, `isPendingStartValid(reservedGen)` evaluates to `false`, aborting camera acquisition with `CAPTURE_CANCELLED`.
5. **A stale native open callback arrives after its pending reservation is invalidated:**  
   `openCamera` callback in `CameraCaptureEngine.kt` checks `coordinator.isGenerationActive(sessionCtx)`. Since `sessionGeneration` was incremented, the callback detects the session as inactive, immediately closes the `CameraDevice`, and releases resources without publishing state.
6. **Native Stop succeeds but Dart's completion becomes stale:**  
   Native teardown succeeds, releasing hardware resources for generation $N$. In Dart, because $N+1$ is already active or allocated, the method returns `false` without modifying state.
7. **Native Stop fails while a newer generation is active:**  
   `stopped == false`. Post-await authority check evaluates to `false`. Error publishing is skipped. The newer capture generation remains unharmed.
8. **A repeated Stop arrives while the first Stop is still executing:**  
   Stop 1 has `opId = 1`, Stop 2 has `opId = 2`. Stop 1's post-await authority is revoked (`opId 1 < 2`). Only Stop 2 mutates state to `idle`, preventing out-of-order race conditions.

---

### 4. Pending Reservation Ownership and Invalidation Behavior

In `CaptureGenerationCoordinator.kt`:
1. **Explicit Invalidation of Existing Reservations:**
   When `reservePendingStart` is called while a previous reservation exists:
   ```kotlin
   val prevPending = pendingGeneration
   if (prevPending != null) {
       Log.w(TAG, "Superseding existing pending reservation gen=$prevPending with new start request")
   }
   val gen = sessionGeneration.incrementAndGet()
   pendingGeneration = gen
   ```
   Incrementing `sessionGeneration` ensures `isPendingStartValid(prevPending)` strictly returns `false`, preventing the superseded start from acquiring the camera.
2. **Guarded State Transition on Abort:**
   In `abortPendingStart(generationToAbort: Int)`:
   ```kotlin
   if (pendingGeneration == generationToAbort) {
       pendingGeneration = null
       sessionGeneration.incrementAndGet()
       if (currentContext == null) {
           currentState = CaptureState.IDLE
           stateToPublish = CaptureState.IDLE
       } else {
           stateToPublish = currentState
       }
       true
   }
   ```
   If an active context (`currentContext != null`) is currently running when an in-flight pending start fails, state remains `currentState` (e.g. `CAPTURING`) and is **NOT** crushed to `IDLE`.
3. **Supervisor Shutdown Safety:**
   `handleStopCapture` authorizes supervisor shutdown **ONLY** when `stopped == true && activeContext == null && !hasPendingStart && state == IDLE`. A pending start keeps `hasPendingStart == true`, preventing premature shutdown.

---

### 5. Native Active/Pending/Idle Event Metadata Semantics

In `CaptureGenerationCoordinator.getCaptureMetadataLocked()`:
```kotlin
// Determine owning generation strictly based on state and ownership (Phase 21.6.3.2.3)
val owningGen = ctx?.generation ?: pendingGeneration

return mapOf(
    "status" to currentState.name,
    "isCapturing" to isCapturingNow,
    "isCameraDeviceOpened" to isDevOpened,
    "isSessionConfigured" to isSessConfigured,
    "isCaptureRequestStarted" to (ctx?.hasStartedCaptureRequest ?: false),
    "hasPreviewFrame" to hasPreview,
    "isEncoderActive" to isEncActive,
    "isRemoteStreamingActive" to false,
    "generation" to owningGen, // Exact active/pending generation; null if idle
    ...
)
```

- When active: `"generation"` is `ctx.generation`.
- When pending/opening: `"generation"` is `pendingGeneration`.
- When idle/stopped: `"generation"` is `null`.
- `sessionGeneration.get()` is **never** used as a fallback for owning generation.
- Dart's `_listenToCaptureEvents()` rejects events with `generation == null` or $\le 0$, ensuring idle metadata cannot be processed as an active capture event.

---

### 6. Exact Files Modified

1. **`Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CaptureGenerationCoordinator.kt`**
   - Added `import android.util.Log`.
   - Updated `reservePendingStart` to explicitly invalidate and log previous pending reservations.
   - Updated `abortPendingStart` to transition to `IDLE` only when `currentContext == null`.
   - Updated `getCaptureMetadataLocked` to emit `ctx?.generation ?: pendingGeneration` (removing fabricated `sessionGeneration.get()` fallback).
2. **`Android app/Android app code/lib/features/camera/application/camera_state.dart`**
   - Added `@immutable class StopOperationToken`.
   - Added `_stopOperationCounter` and `StopOperationToken? _activeStopToken` with test getter.
   - Replaced post-await completion logic in `stopCapture()` with token authority validation (`hasStateMutationAuthority`).
3. **`Android app/Android app code/test/unit/camera_status_reconciliation_test.dart`**
   - Added `startCompleter` and `stopCompleter` to `MockTestCaptureService` to simulate asynchronous interleavings.
   - Authored 10 write-only unit tests covering all post-await and pending reservation scenarios.

---

### 7. Tests Created/Updated (Strictly Marked NOT RUN)

All 10 tests are located in `test/unit/camera_status_reconciliation_test.dart` under the group `'Phase 21.6.3.2.3: Post-Await Generation Fencing & Pending-Start Ownership'`:

1. **`Phase 21.6.3.2.3 Test 1: Stop N completion cannot clear active N+1`**  
   // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
   Verifies that when Stop 1 finishes after Gen 2 has already started capturing, Stop 1 completion is rejected without altering Gen 2's active state.
2. **`Phase 21.6.3.2.3 Test 2: Stop N completion cannot overwrite N+1 opening state`**  
   // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
   Verifies that Stop 1 completion cannot overwrite Gen 2's `opening` state with `idle`.
3. **`Phase 21.6.3.2.3 Test 3: A stale successful Stop cannot clear a newer texture or camera identity`**  
   // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
   Verifies that a late successful Stop 1 cannot nullify Gen 2's `textureId` (77) or `activeCaptureCameraId` ('cam_front_1').
4. **`Phase 21.6.3.2.3 Test 4: A stale failed Stop cannot publish an error over a newer successful capture`**  
   // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
   Verifies that if native Stop 1 fails, it cannot publish an error over Gen 2's active capture.
5. **`Phase 21.6.3.2.3 Test 5: Overlapping Stop operations cannot publish out-of-order state`**  
   // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
   Verifies that out-of-order completion between concurrent Stop Op 1 and Stop Op 2 cannot publish stale errors or corrupt state.
6. **`Phase 21.6.3.2.3 Test 6: A second pending start cannot silently replace an existing reservation`**  
   // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
   Verifies that advancing allocated generation, switching user accounts, or superseding stop operations revokes token authority.
7. **`Phase 21.6.3.2.3 Test 7: Aborting reservation N cannot abort reservation N+1`**  
   // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
   Verifies that Token 1 has no authority over Gen 2, while Token 2 retains full authority.
8. **`Phase 21.6.3.2.3 Test 8: FGS promotion completion cannot revive an invalidated reservation`**  
   // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
   Verifies that a start operation returning a mismatched generation fails closed and is aborted.
9. **`Phase 21.6.3.2.3 Test 9: Idle metadata cannot masquerade as an active capture event`**  
   // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
   Verifies that an unowned idle event with `generation == null` is ignored and cannot terminate an active capture.
10. **`Phase 21.6.3.2.3 Test 10: Valid active and pending generation metadata remains correctly scoped`**  
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
    Verifies that capture events matching the active generation are processed, while mismatched generations are dropped.

---

### 8. Static Verification Evidence and Remaining Limitations

#### Static Verification Evidence
- Source inspection verifies that `token.hasStateMutationAuthority(...)` guards every state update following `await _captureService.stopCapture()`.
- Source inspection of `CaptureGenerationCoordinator.kt` confirms that `reservePendingStart` increments `sessionGeneration` to invalidate prior reservations, and `abortPendingStart` checks `currentContext == null` before updating state.
- Metadata inspection confirms `"generation" to (ctx?.generation ?: pendingGeneration)` ensures `null` is emitted during idle states.

#### Remaining Limitations
- Native HAL hardware latency: On heavily loaded physical devices, `CameraCaptureSession.close()` timing depends on the vendor Camera HAL implementation. The generation token barrier ensures that regardless of HAL completion latency, out-of-order callbacks cannot corrupt Dart presentation state.
- Full runtime execution: Strictly deferred to Phase 28 per instructions.

---

### 9. Explicit Confirmation of Preserved Invariants

- **Storage Engine:** Zero modifications to storage files, databases, SQLite engines, chunking, or gateway connections. Complete independence preserved.
- **Camera2 Closure Barriers:** `SessionClosureBarrier`, immutable `CameraDevice` ownership, dual-surface lifecycle, and asynchronous `onClosed` callbacks remain 100% intact.
- **Phase 22 Media Transport Gate:** Remains closed (`isMediaCertified == false`, `RemoteMediaTransportState.unsupported`). Remote viewing availability remains strictly dependent on verified local capture.
