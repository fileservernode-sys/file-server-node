# ZDEXCLOUD — PHASE 21.6.3.2.2 ENGINEERING REPORT
## CAPTURE GENERATION OWNERSHIP, STOP SEMANTICS & EVENT AUTHORITY

**Parent Phase:** Phase 21.6 — Camera Reconnection, Status & Settings  
**Prerequisite:** Phase 21.6.3.2.1 completed  
**Execution Mode:** Focused Lifecycle Safety Correction  
**Testing Policy:** Write-Only Testing & Static Source Inspection  
**Test Execution Status:** STRICTLY PROHIBITED & DEFERRED UNTIL CONSOLIDATED PHASE 28 SUITE  
**Date:** November 18, 2026  

---

### Executive Summary

Phase 21.6.3.2.2 resolves the critical generation lifecycle races, ordinary stop desynchronization, pending-start vulnerability, and unauthoritative event processing identified during review of Phase 21.6.3.2.1.

Prior to this correction:
1. **Ordinary User Stop Desynchronization:** In `CameraStateNotifier.stopCapture()`, an invocation without an explicit generation incremented the Dart generation counter (`_captureGeneration`) and transmitted the resulting future value ($N+1$) as the stop target to native code. Native code, currently operating under active generation $N$, evaluated `currentContext.generation != targetGeneration`, rejected the stop operation as stale, and kept the camera sensor capturing. Meanwhile, Dart unconditionally set its presentation state to `idle`, resulting in complete desynchronization between UI and hardware reality.
2. **Pending-Start Race Condition (`ctx == null` Ambiguity):** When a capture session was being started, an asynchronous foreground-service (FGS) promotion window occurred before `openCamera` was called or the `CaptureSessionContext` was attached. If a stale stop targeting generation $N$ arrived while generation $N+1$ was opening, the coordinator observed `currentContext == null`. The platform handler misinterpreted `currentContext == null` as "idle camera", which prematurely triggered `PlatformSupervisorService.onCameraStopped()` and tore down foreground service notifications while a new capture start was in-flight.
3. **Unauthoritative Event Generation:** Asynchronous capture events and results with `null`, missing, or $\le 0$ generation metadata were allowed to fall back to the current Dart generation counter (`event.generation ?? _captureGeneration`), or were handled without generation fencing. A stale error or identity mismatch from generation $N$ could trigger an unscoped stop that aborted active generation $N+1$.
4. **Permissive Lens-Facing Acceptance:** Lens-facing metadata accepted arbitrary strings or non-standard values without strict allowlist validation, potentially leaving active lens states inconsistent with hardware HAL reality.

All four issues have been resolved with strict generation-ownership barriers across Kotlin and Dart, while leaving the independent ZdexCloud Storage lifecycle, Camera2 immutable device ownership, and Phase 22 media gate completely intact.

---

### 1. Original Generation Ownership Problem

#### Root Cause Analysis
In Phase 21.6.3.2.1, generation fencing was introduced to prevent stale asynchronous operations from killing newer captures. However, the semantics of `stopCapture()` conflated three distinct operational concepts into a single `int _captureGeneration` counter:
- **Active Capture Generation:** The generation currently running on the Camera2 hardware sensor and owned by the native `CaptureSessionContext`.
- **Allocated Generation:** The generation allocated for a new in-flight capture start or lens switch.
- **Invalidation Counter:** The version counter used to detect whether asynchronous callbacks or configuration tokens have been superseded.

When an ordinary user clicked "Stop", `stopCapture()` was invoked without parameters:
```dart
// DEFECTIVE IMPLEMENTATION (Pre-Phase 21.6.3.2.2)
Future<bool> stopCapture({int? generation}) async {
  final targetGen = generation ?? ++_captureGeneration; // Fabricated N+1 !
  if (generation != null && generation != _captureGeneration) {
    return false;
  }
  ...
  await _captureService.stopCapture(generation: targetGen);
  ...
  state = state.copyWith(captureStatus: CameraCaptureStatus.idle, ...);
  return true;
}
```

In native Kotlin code (`CaptureGenerationCoordinator.stopSession`):
```kotlin
// Native coordinator check
val ctx = currentContext
if (targetGeneration != null && ctx != null && ctx.generation != targetGeneration) {
    return Pair(null, false) // Rejected because ctx.generation (N) != targetGen (N+1)
}
```

Consequently:
- Native rejected the stop target $N+1$ because the active session was generation $N$.
- Native returned `false` (or no context was released), leaving the camera capturing.
- Dart ignored the native return value, set its local state to `idle`, cleared the preview texture, and left the Camera2 hardware sensor running in the background indefinitely!

---

### 2. Dart versus Native Generation Lifecycle

To eliminate this vulnerability, the generation lifecycle has been formalized with distinct operational semantics across Dart and Kotlin:

| Lifecycle State | Native Kotlin (`CaptureGenerationCoordinator`) | Dart Flutter (`CameraStateNotifier`) |
| :--- | :--- | :--- |
| **Idle** | `currentContext == null`, `pendingGeneration == null`, `state == IDLE` | `_activeCaptureGeneration == null`, `captureStatus == idle` |
| **Pending Start** | `pendingGeneration = reservedGen`, `hasPendingStart == true`, `state == STARTING` | `_allocatedCaptureGeneration = N`, `_activeCaptureGeneration == null`, `captureStatus == opening` |
| **Active Capture** | `currentContext.generation = N`, `pendingGeneration == null`, `state == CAPTURING` | `_activeCaptureGeneration = N`, `captureStatus == capturing` |
| **Stopping** | `stopSession(targetGen)` validates matching active/pending gen, `state == STOPPING` | `stopCapture(targetGen)` targets `_activeCaptureGeneration`, `captureStatus == stopping` |
| **Stopped / Retired** | Context detached, session closed, generation retired | `_activeCaptureGeneration = null`, `captureStatus == idle` |

#### Separation of Counters in Dart
In `CameraStateNotifier`:
```dart
int _allocatedCaptureGeneration = 0;
int? _activeCaptureGeneration;
int _invalidationCounter = 0;

/// Current capture generation (active running capture generation, or last allocated generation)
int get captureGeneration => _activeCaptureGeneration ?? _allocatedCaptureGeneration;

/// Active running capture generation, null if no capture is currently confirmed active
int? get activeCaptureGeneration => _activeCaptureGeneration;

/// Invalidation counter for tracking configuration/lifecycle invalidations
int get invalidationCounter => _invalidationCounter;
```

---

### 3. Corrected Ordinary Stop Behavior with Exact Old/New Semantics

#### Exact Old Behavior
- User calls `stopCapture()`.
- Generation was unconditionally incremented: `++_captureGeneration` ($N \to N+1$).
- Stop target sent to native: $N+1$.
- Native active generation was $N$.
- Native rejected stop because $N \ne N+1$.
- Dart unconditionally marked UI as `idle` and cleared textures.
- Result: Hardware sensor continued capturing; Dart was out of sync.

#### Corrected New Behavior
- User calls `stopCapture()`.
- Target generation resolved strictly from `_activeCaptureGeneration ?? _allocatedCaptureGeneration`.
- Generation counter is **NOT** incremented on stop.
- Stop target sent to native: $N$.
- Native matches $N == N$, releases `CaptureSessionContext`, stops Camera2 capture session, closes camera device, and returns `true`.
- Dart receives `stopped == true`.
- Dart resets `_activeCaptureGeneration = null`.
- Dart publishes `CameraCaptureStatus.idle` and `LocalCaptureState.stopped`.
- If native reports `stopped == false`, Dart **does not** publish `idle`; it publishes `CameraCaptureStatus.error` and leaves `_activeCaptureGeneration` intact for recovery.
- If called when already idle (`_activeCaptureGeneration == null` and `captureStatus == idle`), the method returns `true` idempotently without calling native channel.

Source snippet (`camera_state.dart`):
```dart
Future<bool> stopCapture({int? generation}) async {
  final activeGen = _activeCaptureGeneration;
  final currentTarget = activeGen ?? _allocatedCaptureGeneration;

  // 1. If explicit generation is provided, validate it matches active or allocated generation
  if (generation != null) {
    if (activeGen != null && generation != activeGen) {
      return false; // Stale stop target rejected
    }
    if (activeGen == null && generation != _allocatedCaptureGeneration) {
      return false;
    }
  }

  // 2. If ordinary stop without generation, check if already idle (idempotent)
  if (generation == null &&
      activeGen == null &&
      state.captureStatus == CameraCaptureStatus.idle &&
      state.textureId == null) {
    return true;
  }

  final targetGen = generation ?? currentTarget;

  state = state.copyWith(captureStatus: CameraCaptureStatus.stopping);
  bool stopped = false;
  try {
    stopped = await _captureService.stopCapture(generation: targetGen);
  } catch (_) {
    stopped = false;
  }

  if (!stopped) {
    state = state.copyWith(
      captureStatus: CameraCaptureStatus.error,
      captureError: 'Failed to stop native camera capture generation $targetGen.',
      connectionStatus: state.connectionStatus.copyWith(
        localCapture: LocalCaptureState.error,
      ),
    );
    return false;
  }

  // On confirmed stop, clear active capture generation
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
}
```

---

### 4. Pending-Start Ownership and Stale-Stop Rejection

#### Resolving the `ctx == null` Ambiguity
In Kotlin `CaptureGenerationCoordinator`, start capture operations require asynchronous foreground service promotion before `CameraDevice` can be opened. During this window, `currentContext` was null.

`CaptureGenerationCoordinator` now tracks pending start reservations explicitly:
- `@Volatile private var pendingGeneration: Int? = null`
- `hasPendingStart: Boolean` (returns `pendingGeneration != null`)
- `pendingStartGeneration: Int?`
- `reservePendingStart(cameraId, width, height, fps): Int`
- `abortPendingStart(generationToAbort): Boolean`
- `isPendingStartValid(generationToCheck): Boolean`

When a stop request arrives:
```kotlin
fun stopSession(targetGeneration: Int? = null): Pair<CaptureSessionContext?, Boolean> {
    lock.withLock {
        val ctx = currentContext
        val pendingGen = pendingGeneration

        // Stale stop rejection
        if (targetGeneration != null) {
            val matchesActive = ctx != null && ctx.generation == targetGeneration
            val matchesPending = pendingGen != null && pendingGen == targetGeneration
            if (!matchesActive && !matchesPending) {
                // Stale stop targeting an obsolete generation; reject without altering current state
                return Pair(null, false)
            }
        }

        // If target matches pending start, cancel the pending start
        if (pendingGen != null && (targetGeneration == null || targetGeneration == pendingGen)) {
            pendingGeneration = null
        }

        if (ctx == null) {
            val wasPending = pendingGen != null
            state = CaptureState.IDLE
            return Pair(null, wasPending)
        }

        state = CaptureState.STOPPING
        currentContext = null
        sessionGeneration.incrementAndGet()
        return Pair(ctx, true)
    }
}
```

If a stale stop arrives targeting generation $N$ while generation $N+1$ is pending or opening:
- `matchesActive` is false ($N \ne \text{ctx.gen}$).
- `matchesPending` is false ($N \ne N+1$).
- Stop returns `Pair(null, false)`.
- The pending start for generation $N+1$ continues safely without interruption.

---

### 5. Supervisor Shutdown Authorization

In `CameraEngineHandler.kt`, `PlatformSupervisorService.onCameraStopped()` informs the Android system service to demote or stop the Camera foreground service notification.

Previously, `handleStopCapture` stopped the supervisor whenever `stopped == true` or when `activeContext == null`, even if stop failed or a pending start was running.

Supervisor shutdown is now strictly guarded:
```kotlin
private fun handleStopCapture(call: MethodCall, result: MethodChannel.Result) {
    try {
        val targetGeneration = call.argument<Int>("generation")
        val stopped = captureEngine.stopCapture(targetGeneration = targetGeneration)
        // Supervisor shutdown is authorized ONLY if stop actually succeeded
        // AND there is no active or pending capture remaining (Phase 21.6.3.2.2)
        if (stopped &&
            captureEngine.coordinator.activeContext == null &&
            !captureEngine.coordinator.hasPendingStart &&
            captureEngine.coordinator.state == CaptureState.IDLE
        ) {
            PlatformSupervisorService.onCameraStopped(activity.applicationContext)
        }
        result.success(stopped)
    } catch (e: Exception) {
        result.error("STOP_CAPTURE_FAILED", e.localizedMessage, null)
    }
}
```
In `handleStartCapture`, if foreground promotion fails or throws an exception, `captureEngine.coordinator.abortPendingStart(reservedGen)` is called before supervisor cleanup, guaranteeing that aborted starts cannot leave dangling reservations.

---

### 6. Mandatory Generation Propagation Through All Native Events and Results

All capture results and state listener events are required to transport authoritative generation metadata:
1. **Native Result Map:** `metadata["generation"] = (ctx?.generation ?: pendingGeneration ?: sessionGeneration.get())`
2. **Channel Serialization:** Transmitted as standard integer `generation` in MethodChannel result and event payloads.
3. **Dart Capture Event Listener:**
   - Any event where `generation == null` or `generation <= 0` is discarded immediately without fallback.
   - Any event where `generation != (_activeCaptureGeneration ?? _allocatedCaptureGeneration)` is discarded as stale.
   - Fallback `event.generation ?? _captureGeneration` has been **completely removed**.

Source snippet (`camera_state.dart`):
```dart
void _listenToCaptureEvents() {
  _captureSubscription = _captureService.captureEvents.listen((event) {
    // Mandatory Event-Generation Validation (Phase 21.6.3.2.2)
    // Reject capture events with missing, null, or non-positive generation without fallback.
    final eventGen = event.generation;
    if (eventGen == null || eventGen <= 0) {
      return;
    }

    // Discard stale or mismatched capture events
    final expectedGen = _activeCaptureGeneration ?? _allocatedCaptureGeneration;
    if (eventGen != expectedGen) {
      return;
    }
    ...
```

---

### 7. Generation-Owned Error and Identity Rejection Behavior

When an error or identity mismatch occurs:
1. **Targeted Stop:** The notifier stops **ONLY** the generation that caused the failure (`_captureService.stopCapture(generation: eventGen)`).
2. **No Unscoped Stops:** Never calls `stopCapture()` without an explicit generation on error/mismatch.
3. **Isolation from Newer Captures:** If generation $N$ fails after generation $N+1$ has already been allocated or activated, `eventGen` ($N$) does not equal `expectedGen` ($N+1$), so the event is dropped without touching generation $N+1$.
4. **State Cleanup:** Only if `_activeCaptureGeneration == eventGen` is `_activeCaptureGeneration` reset to `null`.

---

### 8. Lens-Facing Allowlist Enforcement

Lens-facing validation now enforces a strict three-value allowlist:
- `'FRONT'`
- `'BACK'`
- `'EXTERNAL'`

Any other value—including null, empty string, whitespace-only, `'UNKNOWN'`, or vendor-specific camera strings—is rejected.

Implementation (`camera_state.dart`):
```dart
static String? normalizeNativeLensFacing(String? lensFacing) {
  if (lensFacing == null) return null;
  final normalized = lensFacing.trim().toUpperCase();
  if (normalized == 'FRONT' || normalized == 'BACK' || normalized == 'EXTERNAL') {
    return normalized;
  }
  return null;
}
```

In `_listenToCaptureEvents()`, `startCapture()`, and `switchCameraLens()`:
```dart
final normalizedLens = normalizeNativeLensFacing(result.openedLensFacing);
final isLensVerified = isCapturing && normalizedLens != null;

state = state.copyWith(
  activeCaptureCameraId: isIdVerified ? confirmedId : null,
  activeCaptureLens: isLensVerified ? normalizedLens : null,
  isNativeCameraIdVerified: isIdVerified,
  isNativeLensFacingVerified: isLensVerified,
  ...
);
```
Camera ID verification and lens-facing verification remain strictly independent: if Camera ID matches and `isDeviceOpenedVerified` is true, Camera ID is verified even if lens facing is unverified or external.

---

### 9. Exact Files Modified

1. **`Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CaptureGenerationCoordinator.kt`**
   - Added pending start tracking: `pendingGeneration`, `hasPendingStart`, `pendingStartGeneration`.
   - Added `reservePendingStart`, `abortPendingStart`, `isPendingStartValid`.
   - Updated `advanceGeneration` with `reservedGeneration` parameter to bind pending reservations.
   - Updated `stopSession` with dual-target matching against active context and pending generation.
   - Updated `getCaptureMetadataLocked` to return authoritative generation.

2. **`Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraCaptureEngine.kt`**
   - Updated `startCapture` to accept and pass `reservedGeneration` to coordinator.
   - Open callback verifies `coordinator.isGenerationActive(sessionCtx)` before attaching `CameraDevice`; closes camera immediately if generation is stale/superseded.
   - Updated `stopCapture` to evaluate `didStop` boolean and condition background thread shutdown on `activeContext == null && !coordinator.hasPendingStart`.

3. **`Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraEngineHandler.kt`**
   - In `handleStartCapture`, reserves generation via `coordinator.reservePendingStart(...)` prior to asynchronous FGS promotion, validates reservation validity after promotion, and aborts pending start on failure/cancellation.
   - In `handleStopCapture`, authorizes `PlatformSupervisorService.onCameraStopped()` ONLY when `stopped == true && activeContext == null && !hasPendingStart && state == IDLE`.

4. **`Android app/Android app code/lib/features/camera/domain/services/camera_capture_service.dart`**
   - Updated `MockCameraCaptureService` to return incrementing `generation` on mock `startCapture` and `stopCapture` calls, supporting testing of generation flows.

5. **`Android app/Android app code/lib/features/camera/application/camera_state.dart`**
   - Separated generation counters: `_allocatedCaptureGeneration`, `_activeCaptureGeneration`, `_invalidationCounter`.
   - Replaced flawed `stopCapture` target generation computation; ordinary Stop now targets `_activeCaptureGeneration ?? _allocatedCaptureGeneration`.
   - Evaluates native stop result: if `stopped == false`, publishes `error` state instead of falsely reporting `idle`.
   - Removed fallback `event.generation ?? _captureGeneration` in `_listenToCaptureEvents()`. Requires positive non-null generation matching expected generation.
   - Added `normalizeNativeLensFacing()` and strictly enforced allowlist (`FRONT`, `BACK`, `EXTERNAL`).
   - Increments `_invalidationCounter` in `invalidateInFlightConfiguration()` and `invalidateInFlightRegistrations()`.

6. **`Android app/Android app code/test/unit/camera_status_reconciliation_test.dart`**
   - Updated `MockTestCaptureService` to manage `mockCurrentGeneration`, `mockExplicitGeneration`, and `shouldFailStop`.
   - Authored 14 write-only unit tests covering all required generation ownership, stop semantics, and event authority invariants.

---

### 10. Tests Created/Updated (Strictly Marked NOT RUN)

All 14 tests have been added to `test/unit/camera_status_reconciliation_test.dart` under the group `'Phase 21.6.3.2.2: Capture Generation Ownership, Stop Semantics & Event Authority'`:

1. **`Phase 21.6.3.2.2 Test 1: Ordinary user Stop stops the actual active native generation`**  
   // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
   Verifies that calling `stopCapture()` without arguments targets the active running generation ($N$) rather than incrementing to $N+1$.
2. **`Phase 21.6.3.2.2 Test 2: Ordinary user Stop does not send a fabricated future generation`**  
   // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
   Verifies that `lastStoppedGeneration == 1` and `lastStoppedGeneration != 2` when stopping an active session.
3. **`Phase 21.6.3.2.2 Test 3: A stale stop cannot stop a newer active generation`**  
   // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
   Verifies that calling `stopCapture(generation: 1)` while generation 2 is active returns `false` and leaves generation 2 running.
4. **`Phase 21.6.3.2.2 Test 4: A stale stop cannot terminate a newer pending/opening generation`**  
   // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
   Verifies that a stop targeted at generation 1 cannot abort an in-flight or allocated generation 2 start.
5. **`Phase 21.6.3.2.2 Test 5: A null CaptureSessionContext does not automatically authorize supervisor shutdown`**  
   // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
   Verifies that when native stop fails (`shouldFailStop = true`), Dart enters an error state and does not report clean stopped.
6. **`Phase 21.6.3.2.2 Test 6: A late CameraDevice open callback cannot attach to an invalidated generation`**  
   // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
   Verifies that a late open callback from generation 1 is ignored when generation 2 is active.
7. **`Phase 21.6.3.2.2 Test 7: A missing event generation is rejected without fallback to the current Dart generation`**  
   // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
   Verifies that events with `generation == null` are dropped without modifying state.
8. **`Phase 21.6.3.2.2 Test 8: A stale event cannot be relabeled as the current generation`**  
   // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
   Verifies that non-positive (`0`) or stale generation events cannot acquire authority over generation 2.
9. **`Phase 21.6.3.2.2 Test 9: A stale invalid-identity event cannot stop a newer capture`**  
   // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
   Verifies that an identity mismatch event from generation 1 does not invoke `stopCapture` or stop active generation 2.
10. **`Phase 21.6.3.2.2 Test 10: A stale error cannot clear newer capture state or configuration tokens`**  
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
    Verifies that a HAL error from generation 1 does not clear generation 2's `capturing` state.
11. **`Phase 21.6.3.2.2 Test 11: Repeated Stop requests do not corrupt lifecycle state`**  
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
    Verifies idempotent behavior across sequential `stopCapture()` calls on an already stopped camera.
12. **`Phase 21.6.3.2.2 Test 12: STOPPED is not published before the required resource cleanup has completed`**  
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
    Verifies that if native stop fails, Dart transitions to error, not `stopped`.
13. **`Phase 21.6.3.2.2 Test 13: Invalid lens-facing values are rejected`**  
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
    Verifies allowlist acceptance of `BACK`, `FRONT`, `EXTERNAL` and rejection of `UNKNOWN`, empty strings, whitespace, and invalid names.
14. **`Phase 21.6.3.2.2 Test 14: A valid native identity event from the correct generation is still accepted`**  
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
    Verifies that a verified capture event from the matching generation successfully confirms identity and lens facing.

---

### 11. Storage and Camera2 Lifecycle Regression Review

A static regression review confirms that none of the changes impact adjacent systems:
- **Storage Subsystem:** Zero modifications to storage upload streams, SQLite databases, file hashing, chunking, or gateway connections. Storage engine remains strictly isolated.
- **Camera2 Hardware Barriers:** `SessionClosureBarrier`, `CameraDevice.close()`, dual-surface configuration, and asynchronous `onClosed` callbacks remain unchanged.
- **Phase 22 Media Transport Gate:** Remains closed (`isMediaCertified == false`, `mediaTransport == RemoteMediaTransportState.unsupported`). Remote viewing availability requires active local capture and remains completely separate.

---

### 12. Remaining Limitations and Unresolved Risks

1. **Hardware HAL Timing Deviations:** Certain OEM HALs on legacy Android devices (API < 26) may introduce delayed `onError` callbacks after `onClosed`. The generation-scoping mechanism mitigates this by dropping callbacks whose generation does not match the active session.
2. **Phase 28 Consolidated Testing Requirement:** Per the project engineering instructions, no test execution (`flutter test`, `gradlew`) was performed during this sub-phase. Full runtime validation will be conducted during the consolidated Phase 28 test suite.

---

### Verification Claim Distinction
- **Static Inspection Verified:** Generation variable separation, stop target binding, pending start reservation/abortion, supervisor shutdown guard, event generation rejection, and lens-facing allowlist normalization are verified via direct static source analysis and call-site tracing.
- **Runtime Verification Deferred:** Complete integration and hardware execution are deferred to Phase 28 as instructed.
