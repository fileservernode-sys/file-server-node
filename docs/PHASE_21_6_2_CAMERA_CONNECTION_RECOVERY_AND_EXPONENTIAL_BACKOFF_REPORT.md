# ZDEXCLOUD — PHASE 21.6.2 IMPLEMENTATION REPORT
## CAMERA CONNECTION RECOVERY, EXPONENTIAL BACKOFF & RETRY COORDINATION

**Parent Phase:** Phase 21 — Android Camera Server  
**Phase:** 21.6 — Camera Reconnection, Status & Settings  
**Batch:** 21.6.2  
**Prerequisite:** Phase 21.6.1.1.3  
**Execution Mode:** Focused Implementation  
**Testing Policy:** Write-Only Testing & Static Source Inspection  
**Test Execution Status:** STRICTLY PROHIBITED — ZERO TESTS EXECUTED — DEFERRED UNTIL CONSOLIDATED PHASE 28

---

### Executive Summary

Phase 21.6.2 implements an authoritative, generation-fenced, lifecycle-aware connection recovery architecture for ZdexCloud Android Camera mode. It delivers bounded exponential backoff with positive uniform jitter, strict single-flight concurrency gating, typed failure classification, and Flutter/Android lifecycle awareness, while rigorously preserving the five-point remote-viewing media gate, camera registration integrity, active Camera2 capture pipelines, and complete isolation from ZdexCloud Storage engines and credentials.

---

### 1. Exact Files Changed

| File Path | Nature of Change | Purpose |
| :--- | :--- | :--- |
| `Android app/Android app code/lib/features/camera/domain/entities/camera_connection_status.dart` | Modified | Added `CameraConnectionFailureType` enum (9 classified types), `CameraRecoveryMode` enum (7 lifecycle modes), 5 recovery fields to `CameraConnectionStatusModel`, getters (`isRecoveryScheduled`, `isAuthRequired`, `isReconnecting`, `displayRecoveryStatus`, `displayNextRetryCountdown`), updated `compositeSummaryLabel`, `copyWith`, `operator ==`, and `hashCode` via `Object.hashAll`. |
| `Android app/Android app code/lib/features/camera/domain/services/camera_connection_recovery_coordinator.dart` | Created | Dedicated authoritative connection recovery and backoff coordinator: implements `CameraBackoffPolicy` (exponential backoff with jitter), single active timer per generation, single-flight reconciliation and signaling locks, identity/generation fencing, and lifecycle suspension/resume. |
| `Android app/Android app code/lib/features/camera/application/camera_providers.dart` | Modified | Registered `cameraConnectionRecoveryCoordinatorProvider` and wired coordinator into `cameraStateProvider`. |
| `Android app/Android app code/lib/features/camera/application/camera_state.dart` | Modified | Integrated `CameraConnectionRecoveryCoordinator` into `CameraStateNotifier`: wired `reconcileStatus` to report typed failure/success events, wired `handleAppLifecycleState` to coordinate lifecycle background suspension and foreground resume, wired capture events to update local capture awareness, and cancelled recovery on logout/invalidation. |
| `Android app/Android app code/lib/features/camera/presentation/widgets/camera_status_badge.dart` | Modified | Added badge rendering for `AUTH REQUIRED` (red), `RECONNECTING...` (connecting/amber), `RETRY SCHEDULED` (connecting/amber), and `RECOVERY SUSPENDED` (muted). |
| `Android app/Android app code/lib/features/camera/presentation/camera_screen.dart` | Modified | Added prominent `Authentication Required` warning banner when session token expires, and enhanced Backend Status card subtitle to display live countdowns for scheduled retries (`Retry scheduled (14s) • Tap to sync`) and reconnecting states. |
| `Android app/Android app code/test/unit/camera_status_reconciliation_test.dart` | Modified | Added 19 comprehensive write-only unit tests covering all required recovery, backoff, jitter, concurrency, generation fencing, lifecycle, capture independence, Phase 22 media gate preservation, and storage isolation behaviors. |

---

### 2. Existing Architecture Audited and Reused

The implementation reuses and builds upon established foundations without altering existing contracts:
1. **Status Reconciliation Service (`CameraStatusReconciliationService` & `HttpCameraStatusReconciliationService`):**
   - Retained the existing contract `GET /api/v1/cameras/:cameraId/status` returning `CameraReconciliationResult`.
   - Reused typed error classification (`isNetworkError`, `isAuthError`, `isNotFound`, `statusCode`).
2. **Phase 21.6.1 Status Model (`CameraConnectionStatusModel`):**
   - Retained independent multi-dimensional state modeling: local capture, registration, signaling, media transport, and backend status remain decoupled.
   - Preserved Phase 21.6.1.1.2 fail-closed gate: `isRemoteViewingAvailable` requires all 5 conditions, including physical Phase 22 WebRTC certification.
   - Preserved Phase 21.6.1.1 HTTP 404 registration integrity: 404 indicates a missing backend status entity, never deleting local device registration or stored credentials.
3. **Hardware Capture Architecture (`CameraCaptureService` & `PlatformSupervisorService`):**
   - Reused independent native Camera2 capture lifecycle running inside `PlatformSupervisorService`.
   - Capture pipeline failure and network reconciliation failures remain decoupled: a network timeout never stops active local hardware capture.
4. **Credential Isolation (`SecureStorageService` & `CameraStorageLock`):**
   - Reused synchronized camera credential isolation. Storage tokens, file server credentials, and gateway states remain untouched.

---

### 3. Retry Coordinator Design

The recovery architecture is centered in `CameraConnectionRecoveryCoordinator`:
- **Timer Management:** Retains at most one active `Timer? _retryTimer`. Any subsequent failure or cancellation immediately invalidates the previous timer before arming a new one.
- **Single-Flight Reconciliation Lock (`_isReconciliationInFlight`):** Ensures that only one status reconciliation request executes over the wire for a given generation at any time. Rapid timer fires or manual triggers skip duplicate in-flight requests.
- **Single-Flight Signaling Lock (`_isSignalingReconnectInFlight`):** Ensures signaling reconnection attempts cannot stack concurrently.
- **Decoupled Callbacks:** Communicates with `CameraStateNotifier` via typed callback `OnRecoveryStateChanged` and asynchronous executors `ReconciliationExecutor` and `SignalingReconnectExecutor`.
- **Clean Disposal:** `dispose()` cancels any active timer, resets attempts, and unbinds all executors to prevent memory or async leaks.

---

### 4. Backoff Formula, Default Values, Jitter, and Maximum Delay

The `CameraBackoffPolicy` implements bounded binary exponential backoff with positive uniform jitter:

#### Mathematical Formula
$$\text{rawDelay} = \text{initialDelay} \times (\text{multiplier})^{\text{attempt} - 1}$$
$$\text{clampedDelay} = \min(\text{rawDelay}, \text{maxDelay})$$
$$\text{jitter} = \text{clampedDelay} \times \text{jitterFactor} \times \text{Random().nextDouble()}$$
$$\text{totalDelay} = \text{clampedDelay} + \text{jitter}$$

#### Configured Default Values & Rationale

| Parameter | Value | Rationale |
| :--- | :--- | :--- |
| `initialDelay` | **1,000 ms** (1.0 s) | Provides prompt recovery for momentary Wi-Fi hiccups, AP roaming, or cellular handovers without excessive latency. |
| `multiplier` | **2.0** | Classic binary exponential growth to rapidly back off and relieve backend pressure during sustained network outages. |
| `maxDelay` | **30,000 ms** (30.0 s) | Exactly matched to the ZdexCloud backend 30-second heartbeat timeout threshold (`heartbeatTimeoutMs`), ensuring timely reconciliation once connectivity returns without flooding the server. |
| `jitterFactor` | **0.25** (25%) | Introduces uniform positive randomization to decorrelate concurrent client retries and eliminate synchronized reconnect thundering herds against backend API endpoints. |

#### Example Delay Progression (without jitter)
- Attempt 1: 1,000 ms (1s)
- Attempt 2: 2,000 ms (2s)
- Attempt 3: 4,000 ms (4s)
- Attempt 4: 8,000 ms (8s)
- Attempt 5: 16,000 ms (16s)
- Attempt 6+: 30,000 ms (30s capped)

---

### 5. Failure Classification and Retry Policy

Failures are strongly typed via `CameraConnectionFailureType`:

| Failure Type | Source / Status Code | Retryable? | Action Taken |
| :--- | :--- | :---: | :--- |
| `networkUnavailable` | SocketException, DNS failure, no route | **Yes** | Transition to `scheduled`, arm exponential backoff timer, mark backend status `stale`, preserve cached telemetry. |
| `connectionTimeout` | HTTP/TCP connection timeout (15s) | **Yes** | Transition to `scheduled`, arm exponential backoff timer, mark backend status `stale`. |
| `temporaryServerFailure` | HTTP 500, 502, 503, 504 | **Yes** | Transition to `scheduled`, arm exponential backoff timer, mark backend status `stale`. |
| `cameraNotFound` | HTTP 404 (status resource missing) | **Yes** | Transition to `scheduled`, arm exponential backoff timer, mark backend status `notFound`. **Does NOT delete credentials or unregister camera.** |
| `signalingFailure` | WebSocket disconnect / socket error | **Yes** | Transition to `scheduled`, invoke signaling reconnection executor under single-flight lock. |
| `authenticationExpired` | HTTP 401, token expired, invalid session | **No** | Transition to `authenticationRequired`, **cancel any retry timer**. Do NOT retry indefinitely until user logs in. |
| `authorizationDenied` | HTTP 403, permission denied | **No** | Transition to `authenticationRequired`, **cancel any retry timer**. |
| `invalidRequest` | HTTP 400, 422, malformed JSON | **No** | Transition to `idle`, log permanent client error, do not retry. |
| `explicitCancellation` | User logout, camera unregister | **No** | Transition to `idle`, cancel timer, reset attempt counters to 0. |

---

### 6. Generation Fencing and Concurrency Safeguards

To prevent race conditions, stale updates, and cross-account leaks across rapid user interactions:
1. **Monotonic Generation Counter (`_reconciliationGeneration`):**
   - Incremented prior to initiating any reconciliation request.
   - Any HTTP return or timer firing where `generation != _activeGeneration` is immediately dropped with zero state mutation.
2. **Account & Camera Identity Fencing:**
   - Every retry task is bound to `_activeUserId` and `_activeCameraId`.
   - If user logs out or switches accounts, `cancelRecovery(isAccountChange: true)` increments the coordinator generation, clears cached tokens, clears IDs, and disarms timers.
   - A late HTTP response from User A cannot update User B's state; a late response for Camera 1 cannot update Camera 2.
3. **Single-Flight Execution Locks:**
   - `_isReconciliationInFlight` prevents overlapping status queries.
   - `_isSignalingReconnectInFlight` prevents overlapping signaling reconnect loops.

---

### 7. Foreground/Background Lifecycle Behavior

The implementation respects Android background execution policies and battery conservation:
1. **Background Suspension without Active Capture:**
   - If the application is backgrounded (`paused`, `inactive`, `detached`) and `isLocallyCapturing == false` (no foreground service running camera hardware), automated retry timers are cancelled and state transitions to `CameraRecoveryMode.suspendedByLifecycle`.
   - This eliminates rogue background wakeups and battery drain when no user is watching and no background service is authorized.
2. **Foreground Service Exemption:**
   - When Camera2 capture is active (`isLocallyCapturing == true`), capture is hosted by the native `PlatformSupervisorService` foreground service with a persistent notification. Retry operations maintain status sync as appropriate.
3. **Foreground Resume:**
   - When the application returns to `resumed`, `handleLifecycleState` checks if recovery was previously suspended. If eligible, it immediately triggers an on-demand reconciliation to refresh status seamlessly.

---

### 8. Dashboard State Changes

The Camera dashboard UI accurately surfaces all recovery states without misleading the user:
1. **Authentication Required:**
   - Prominent red warning banner: `"Camera authentication expired or unauthorized. Please re-authenticate your session to resume backend synchronization."`
   - Badge displays red `AUTH REQUIRED`.
2. **Scheduled Retry with Live Countdown:**
   - Backend Status card subtitle displays live remaining time: `"Retry scheduled (14s) • Tap to sync"`.
   - Badge displays amber `RETRY SCHEDULED`.
3. **Reconnecting:**
   - Status card subtitle displays: `"Reconnecting with backend..."`.
   - Badge displays amber `RECONNECTING...`.
4. **Suspended by Lifecycle:**
   - Badge displays muted `RECOVERY SUSPENDED`.
5. **Phase 22 Media Transport Invariant:**
   - Remote viewing badge remains strictly `LOCAL PREVIEW ONLY` or `MEDIA TRANSPORT NOT CERTIFIED`.
   - It is structurally impossible to show `LIVE STREAMING` prior to Phase 22 WebRTC certification.

---

### 9. Tests Created or Updated (Explicitly Marked NOT RUN)

All 19 verification scenarios requested in Section 8 of the prompt were authored in `Android app/Android app code/test/unit/camera_status_reconciliation_test.dart` under the policy **TESTS CREATED — NOT RUN — DEFERRED UNTIL PHASE 28**:

| Scenario | Test Title | Invariant Verified | Execution Status |
| :---: | :--- | :--- | :---: |
| **1** | `Recovery Scenario 1: Exponential backoff progression without jitter` | Delays follow $1\text{s} \to 2\text{s} \to 4\text{s} \to 8\text{s} \to 16\text{s} \to 30\text{s}$. | **NOT RUN** |
| **2** | `Recovery Scenario 2: Maximum retry delay is strictly enforced` | Delay never exceeds `maxDelay` across large attempt counts. | **NOT RUN** |
| **3** | `Recovery Scenario 3: Jitter bounds are strictly within 0% to jitterFactor range` | Jitter is bounded between 0% and 25% of clamped base delay. | **NOT RUN** |
| **4** | `Recovery Scenario 4: Backoff attempt counter and timers reset upon successful recovery` | Attempt count resets to 0, timer cancels, mode is `recovered`. | **NOT RUN** |
| **5** | `Recovery Scenario 5: Multiple rapid failures maintain strictly one active retry timer` | New failure cancels prior timer; exactly one schedule active. | **NOT RUN** |
| **6** | `Recovery Scenario 6: In-flight reconciliation lock prevents concurrent duplicate executions` | In-flight request blocks duplicate overlapping query. | **NOT RUN** |
| **7** | `Recovery Scenario 7: In-flight signaling lock prevents overlapping reconnect attempts` | In-flight signaling reconnect blocks duplicate attempt. | **NOT RUN** |
| **8** | `Recovery Scenario 8: Failures or responses from obsolete account generations are discarded` | Stale response from User A does not mutate User B state. | **NOT RUN** |
| **9** | `Recovery Scenario 9: Failures from obsolete camera instances are discarded` | Stale response from Camera 1 does not mutate Camera 2 state. | **NOT RUN** |
| **10** | `Recovery Scenario 10: User logout cancels all scheduled retries and resets coordinator` | Logout cancels timers, clears IDs, and returns mode to `idle`. | **NOT RUN** |
| **11** | `Recovery Scenario 11: AuthenticationExpired transitions to authenticationRequired and stops retrying` | 401/403 failure sets `authenticationRequired` with 0 retries. | **NOT RUN** |
| **12** | `Recovery Scenario 12: HTTP 404 from status query schedules backoff retry without clearing registration or credentials` | 404 sets `notFound`, preserves credentials and registration. | **NOT RUN** |
| **13** | `Recovery Scenario 13: Network failure marks status stale while preserving last-known telemetry` | Stale status retains viewer counts without fabricating 0. | **NOT RUN** |
| **14** | `Recovery Scenario 14: Background transition without active capture suspends retry work` | Background transition sets `suspendedByLifecycle`, disarms timer. | **NOT RUN** |
| **15** | `Recovery Scenario 15: Returning to foreground resumes suspended recovery work` | Resuming foreground triggers on-demand reconciliation. | **NOT RUN** |
| **16** | `Recovery Scenario 16: Repeated reconciliation failures do not stop active Camera2 capture` | Hardware capture continues running during network outages. | **NOT RUN** |
| **17** | `Recovery Scenario 17: Signaling reconnection alone does not bypass Phase 22 media gate` | Signaling connected does NOT grant remote viewing availability. | **NOT RUN** |
| **18** | `Recovery Scenario 18: File server and storage credentials remain untouched across retry lifecycle` | Storage tokens and endpoints are completely unaffected. | **NOT RUN** |
| **19** | `Recovery Scenario 19: Coordinator dispose cancels active timers and unbinds cleanly` | Coordinator `dispose()` clears timers and unbinds callbacks. | **NOT RUN** |

---

### 10. Static Inspection Findings and Remaining Limitations

#### Static Inspection Findings
1. **Type Safety & Hash Code Safety:**
   - Dart's `Object.hash` accepts a maximum of 20 positional parameters. Because `CameraConnectionStatusModel` now contains 25 fields, `Object.hashAll([...])` was implemented to guarantee runtime stability and prevent argument count exceptions.
2. **Backoff Jitter Determinism:**
   - `CameraBackoffPolicy` accepts an optional `Random` instance, allowing deterministic pseudo-random injection (`DeterministicRandom`) in write-only tests while utilizing system entropy in production.
3. **Fail-Closed Pre-Phase-22 Security:**
   - Audited all constructors and getters. Pre-Phase-22 media transport certification remains hard-locked to `false`, structurally barring remote viewing bypasses.

#### Remaining Limitations
- **Phase 22 Media Transport:** Actual physical WebRTC peer connections, SDP negotiation, and RTP streaming remain unimplemented (scheduled for Phase 22). Remote viewing availability remains truthful and fail-closed.
- **WebSocket Signaling Socket:** The WebSocket signaling client endpoint (`/ws/camera-signaling`) will be physically integrated alongside WebRTC peer negotiation in Phase 22. The recovery coordinator provides the single-flight locking and generation fencing ready for that integration.

---

### 11. Confirmation of Architectural Boundaries

- **ZdexCloud Storage Engines & Gateway:** **UNTOUCHED.** Zero lines modified in Storage engines, file server services, or gateway configs.
- **ZdexCloud Backend & Database:** **UNTOUCHED.** Zero backend files, zero API schemas, zero Prisma schemas, and zero migrations modified.
- **Foreground Services:** **UNTOUCHED.** No second foreground service introduced. All native operations remain under `PlatformSupervisorService`.

---

### 12. Confirmation of Testing Policy Compliance

In strict compliance with user instructions:
- `flutter test`: **NOT RUN**
- `flutter analyze`: **NOT RUN**
- `flutter build`: **NOT RUN**
- `gradlew` / Gradle tasks: **NOT RUN**
- Kotlin / Java compilers: **NOT RUN**
- Any test runner / runtime analyzer: **NOT RUN**

All verification was performed strictly via **static source inspection, architectural audits, and write-only test authoring**. Full test execution is deferred until consolidated testing in Phase 28.
