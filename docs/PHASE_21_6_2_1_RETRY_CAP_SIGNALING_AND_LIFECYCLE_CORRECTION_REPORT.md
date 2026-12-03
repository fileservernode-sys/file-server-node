# ZDEXCLOUD — PHASE 21.6.2.1 CORRECTIVE IMPLEMENTATION REPORT
## STRICT RETRY DELAY CAP, SIGNALING RECOVERY ACCURACY & BACKGROUND LIFECYCLE GUARANTEES

**Parent Phase:** Phase 21.6 — Camera Reconnection, Status & Settings  
**Batch:** Phase 21.6.2.1 (Corrective Implementation)  
**Prerequisite:** Phase 21.6.2  
**Testing Policy:** Write-Only Testing & Static Source Inspection  
**Test Execution Status:** STRICTLY PROHIBITED — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28  
**Report Date:** November 2026  

---

### Executive Summary

Phase 21.6.2 introduced exponential backoff recovery coordination and status reconciliation for the ZdexCloud Android Camera module. However, formal architectural review identified three integrity and lifecycle risks:
1. **Jitter Delay Exceeding Maximum Cap:** The backoff formula clamped base delay to `maxDelay` (30s) *before* applying positive jitter (+25%), allowing total delay to reach 37.5 seconds in violation of the strict 30-second ceiling. Furthermore, large attempt counts were vulnerable to integer/floating-point overflow.
2. **Untruthful Signaling Recovery Reporting:** Pre-Phase 22 has no operational WebSocket signaling client integrated. The recovery coordinator previously claimed signaling recovery was operational, presenting an untruthful capability state.
3. **Background Capture vs. Dart Lifecycle Ambiguity:** While native Camera2 capture runs reliably in a foreground service (`PlatformSupervisorService`), Android platform policies do not guarantee background Dart isolate timers. The UI did not clearly distinguish between continuous native capture and Dart background network synchronization.

Phase 21.6.2.1 performs minimal, surgical, and robust corrections across domain entities, services, application notifiers, presentation widgets, and unit test suites:
- **Strict Final Delay Cap & Overflow Invariant:** Enforced `min(boundedBase + jitter, maxDelay)` *after* jitter calculation, guaranteeing $totalDelay \le 30,000\text{ ms}$ under all conditions, and clamped attempt exponentiation to `min(attempt, 30)` to eliminate overflow.
- **Truthful Signaling Recovery Integration:** Introduced `isSignalingIntegrationAvailable` guard (`_signalingExecutor != null`). In Pre-Phase 22, `coordinateSignalingReconnection` truthfully returns `false` without fabricating success or bypassing the Phase 22 media gate.
- **Truthful Background Lifecycle Model:** Separated native capture continuity (`PlatformSupervisorService`) from Dart timers. Automated retries are suspended when backgrounded without capture; when backgrounded with active capture, the UI explicitly displays `CAPTURE CONTINUES` and subtitles `Capture active • Background status sync not guaranteed`. Returning to the foreground triggers a single-flight reconciliation.

All changes adhere strictly to the write-only testing policy. **No test runners, compilers, Gradle tasks, or Flutter commands were executed.**

---

### 1. Exact Files Changed

| File Path | Component | Scope of Correction |
|:---|:---|:---|
| `Android app/Android app code/lib/features/camera/domain/entities/camera_connection_status.dart` | Domain Entity | Added `isAppBackgrounded`, `isBackgroundSyncNotGuaranteed`, updated `compositeSummaryLabel` (`'CAPTURE CONTINUES'`), updated `displayRecoveryStatus` (`'Capture active • Background status sync not guaranteed'`), updated `copyWith`, `operator ==`, and `hashCode`. |
| `Android app/Android app code/lib/features/camera/domain/services/camera_connection_recovery_coordinator.dart` | Domain Service | Fixed exponential backoff formula: clamped `safeAttempt = min(attempt, 30)`, enforced strict ceiling `min(boundedBase + jitter, maxDelay)`. Added `isSignalingIntegrationAvailable`, `isReconciliationIntegrationAvailable`, `isAppBackgrounded`, `isBackgroundSyncNotGuaranteed`. Guarded `coordinateSignalingReconnection`. Refined background lifecycle handling and foreground resume. Updated `OnRecoveryStateChanged` callback signature. |
| `Android app/Android app code/lib/features/camera/application/camera_state.dart` | Application StateNotifier | Updated `onStateChanged` listener in constructor to propagate `isAppBackgrounded`. Synchronized `isAppBackgrounded` into `state.connectionStatus` immediately upon `handleAppLifecycleState`. Passed updated lifecycle and capturing flags to coordinator. |
| `Android app/Android app code/lib/features/camera/presentation/widgets/camera_status_badge.dart` | Presentation Widget | Added badge branch for `conn.isLocallyCapturing && conn.isAppBackgrounded` displaying `'CAPTURE CONTINUES'` with `AppColors.primary`. |
| `Android app/Android app code/lib/features/camera/presentation/camera_screen.dart` | Presentation Screen | Subtitle in Backend Status card displays `'Capture active • Background status sync not guaranteed'` in primary color when `isBackgroundSyncNotGuaranteed` is active. |
| `Android app/Android app code/test/unit/camera_status_reconciliation_test.dart` | Unit Tests (Write-Only) | Added 14 new comprehensive unit tests (Scenarios 34 to 47 / Correctives 1 to 14) verifying strict delay cap, overflow protection, signaling accuracy, background suspension, capture continuity, and UI badge representations. Marked NOT RUN. |

---

### 2. Corrected Backoff Formula & Maximum-Delay Guarantee

#### 2.1 The Vulnerability in Phase 21.6.2
In Phase 21.6.2, `CameraBackoffPolicy.calculateDelay` computed:
```dart
// Phase 21.6.2 (Flawed):
final double boundedBaseSeconds = min(rawSeconds, maxSeconds);
final double jitterSeconds = boundedBaseSeconds * jitterFactor * rnd.nextDouble();
final double totalSeconds = boundedBaseSeconds + jitterSeconds;
return Duration(milliseconds: (totalSeconds * 1000.0).round());
```
When `boundedBaseSeconds` reached `maxSeconds` (30.0s) and `jitterFactor` was 0.25, `jitterSeconds` could be up to $30.0 \times 0.25 = 7.5\text{s}$, producing a total delay of:
$$30.0\text{s} + 7.5\text{s} = 37.5\text{ seconds } (37,500\text{ ms})$$
This violated the stated requirement that retry delay must never exceed 30 seconds. In addition, `pow(multiplier, attempt - 1)` for very large `attempt` values (e.g. `attempt > 1024`) could evaluate to `double.infinity`, causing potential crashes or NaN results.

#### 2.2 Corrected Implementation (Phase 21.6.2.1)
In `CameraBackoffPolicy.calculateDelay`:
```dart
Duration calculateDelay(int attempt, {Random? random}) {
  final double maxSeconds = maxDelay.inMilliseconds / 1000.0;
  if (attempt <= 0) {
    final double initialSec = initialDelay.inMilliseconds / 1000.0;
    final double safeInitial = max(0.0, min(initialSec, maxSeconds));
    return Duration(milliseconds: (safeInitial * 1000.0).round());
  }

  // Guard against floating-point overflow or infinity on very large attempts
  final int safeAttempt = min(attempt, 30);
  final double rawSeconds =
      (initialDelay.inMilliseconds / 1000.0) * pow(multiplier, safeAttempt - 1);
  final double boundedBaseSeconds = min(rawSeconds, maxSeconds);

  final rnd = random ?? Random();
  final double jitterSeconds =
      boundedBaseSeconds * jitterFactor * rnd.nextDouble();
  final double rawTotalSeconds = boundedBaseSeconds + jitterSeconds;

  // Strict invariant (Phase 21.6.2.1): enforce totalDelay <= maxDelay after jitter calculation
  final double finalSeconds = max(0.0, min(rawTotalSeconds, maxSeconds));

  return Duration(milliseconds: (finalSeconds * 1000.0).round());
}
```

#### 2.3 Mathematical Proof of Strict Maximum Delay
Let:
- $T_{\text{init}} = 1.0\text{ s}$
- $M = 2.0$
- $T_{\text{max}} = 30.0\text{ s}$
- $J_f = 0.25$
- $R \in [0.0, 1.0]$ (uniform random variable)
- $A \ge 1$ (attempt count)

1. **Attempt Bound:** $A_{\text{safe}} = \min(A, 30)$. Since $A \ge 1$, $1 \le A_{\text{safe}} \le 30$.
2. **Power Evaluation:** $2^{A_{\text{safe}} - 1} \le 2^{29} = 536,870,912 < \infty$. No overflow or Infinity occurs.
3. **Base Delay:** $T_{\text{raw}} = 1.0 \times 2^{A_{\text{safe}} - 1}$.
4. **Bounded Base:** $T_{\text{base}} = \min(T_{\text{raw}}, 30.0)$. Thus $1.0 \le T_{\text{base}} \le 30.0$.
5. **Jitter Calculation:** $T_{\text{jitter}} = T_{\text{base}} \times 0.25 \times R$. Since $0 \le R \le 1$, $0 \le T_{\text{jitter}} \le 7.5\text{ s}$.
6. **Raw Sum:** $T_{\text{sum}} = T_{\text{base}} + T_{\text{jitter}} \in [1.0, 37.5]\text{ s}$.
7. **Strict Ceiling Clamp:**
   $$T_{\text{final}} = \max\left(0.0, \min(T_{\text{sum}}, T_{\text{max}})\right) = \max\left(0.0, \min(T_{\text{sum}}, 30.0)\right)$$
   Therefore, for all $A \in [1, \infty)$ and all $R \in [0.0, 1.0]$:
   $$\mathbf{0 \le T_{\text{final}} \le 30.0\text{ seconds (30,000 ms)}}$$
   $\mathbf{T_{\text{final}} \le T_{\text{max}}}$ **holds unconditionally.** $\blacksquare$

#### 2.4 Progression Schedule with Strict Ceiling
With default configuration ($T_{\text{init}} = 1\text{s}$, $M = 2.0$, $T_{\text{max}} = 30\text{s}$, $J_f = 0.25$):

| Attempt ($A$) | $T_{\text{raw}}$ | $T_{\text{base}}$ | Min Delay ($R=0.0$) | Mid Delay ($R=0.5$) | Max Delay Before Clamp ($R=1.0$) | **Final Clamped Delay ($T_{\text{final}}$)** |
|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| 1 | 1.0s | 1.0s | 1,000 ms | 1,125 ms | 1,250 ms | **1,250 ms** |
| 2 | 2.0s | 2.0s | 2,000 ms | 2,250 ms | 2,500 ms | **2,500 ms** |
| 3 | 4.0s | 4.0s | 4,000 ms | 4,500 ms | 5,000 ms | **5,000 ms** |
| 4 | 8.0s | 8.0s | 8,000 ms | 9,000 ms | 10,000 ms | **10,000 ms** |
| 5 | 16.0s | 16.0s | 16,000 ms | 18,000 ms | 20,000 ms | **20,000 ms** |
| 6 | 32.0s | 30.0s | 30,000 ms | 30,000 ms (clamped from 33.75s) | 30,000 ms (clamped from 37.5s) | **30,000 ms** |
| 7+ | $\ge 64.0$s | 30.0s | 30,000 ms | 30,000 ms | 30,000 ms | **30,000 ms** |
| $\ge 31$ | $\ge 2^{30}$s | 30.0s | 30,000 ms | 30,000 ms | 30,000 ms | **30,000 ms** |

---

### 3. Truthful Signaling Recovery Integration

#### 3.1 Architectural State Prior to Phase 21.6.2.1
Phase 21.6.2 introduced `coordinateSignalingReconnection({required int generation})` in `CameraConnectionRecoveryCoordinator`. While designed to coordinate signaling reconnection with generation fencing, the report described signaling recovery as operational even though no physical WebSocket client has been built (WebSocket signaling is scheduled for Phase 22).

#### 3.2 Truthful Capability Decoupling
Phase 21.6.2.1 establishes truthful status inspection:
1. **Explicit Integration Availability Flags:**
   ```dart
   /// Whether an operational signaling client executor is currently integrated (Phase 21.6.2.1)
   bool get isSignalingIntegrationAvailable => _signalingExecutor != null;

   /// Whether an operational backend status reconciliation executor is currently integrated
   bool get isReconciliationIntegrationAvailable => _reconcileExecutor != null;
   ```
2. **Truthful Return Contract on Reconnection Coordination:**
   `coordinateSignalingReconnection` now returns `Future<bool>`:
   ```dart
   Future<bool> coordinateSignalingReconnection({required int generation}) async {
     if (generation != _activeGeneration) {
       AppLogger.warning(
           '[CameraRecoveryCoordinator] Signaling reconnect rejected for obsolete generation ($generation vs $_activeGeneration).');
       return false;
     }

     if (!isSignalingIntegrationAvailable) {
       AppLogger.info(
           '[CameraRecoveryCoordinator] Signaling client integration deferred to Phase 22; signaling executor not connected.');
       return false;
     }

     if (_isSignalingReconnectInFlight) {
       AppLogger.warning(
           '[CameraRecoveryCoordinator] Signaling reconnection attempt already active. Skipping duplicate.');
       return false;
     }

     _isSignalingReconnectInFlight = true;
     try {
       await _signalingExecutor!(generation: generation);
       return true;
     } catch (e) {
       AppLogger.error(
           '[CameraRecoveryCoordinator] Error during signaling reconnection: $e');
       return false;
     } finally {
       _isSignalingReconnectInFlight = false;
     }
   }
   ```
3. **No Fabrication of Connected State:**
   In Pre-Phase 22, `_signalingExecutor` is not attached. Calls to `coordinateSignalingReconnection` immediately return `false` without spinning retry loops or fabricating a connected signaling state.
4. **Preserved Phase 22 Media Transport Gate:**
   Even if signaling state were simulated as connected (`SignalingConnectionState.connected`), the strict, fail-closed `Phase22MediaTransportGate.isCertified` unconditionally evaluates to `false`, guaranteeing that remote viewing availability remains `false`.

---

### 4. Background Lifecycle Recovery & Presentation Guarantees

#### 4.1 Native Platform Reality vs. Dart Execution Realities
Android applications have distinct execution boundaries:
- **Native Camera2 Foreground Service (`PlatformSupervisorService`):** Holds a foreground service notification with `FOREGROUND_SERVICE_TYPE_CAMERA` and a partial wake lock. The hardware camera session, OpenGL/surface rendering, and hardware MediaCodec encoders run continuously in the background without being suspended by Android Doze mode.
- **Dart VM / Flutter Isolate:** When the Flutter activity moves to the background (`paused`, `inactive`, `detached`), the OS may throttle, delay, or completely pause the Dart main isolate event loop to save battery. While Dart `Timer` objects might fire eventually, their timing is non-deterministic and network synchronization cannot be guaranteed.

#### 4.2 Decoupled Lifecycle Behavior
Phase 21.6.2.1 explicitly separates these two domains:

```
                          ┌─────────────────────────────────────┐
                          │     App Lifecycle State Change      │
                          └──────────────────┬──────────────────┘
                                             │
                       ┌─────────────────────┴─────────────────────┐
                       ▼                                           ▼
             [App Backgrounded]                           [App Resumed to FG]
                       │                                           │
         ┌─────────────┴─────────────┐                             │
         ▼                           ▼                             ▼
  [Local Capture OFF]        [Local Capture ON]           [Resume Reconciliation]
         │                           │                             │
  • Cancel retry timer        • Native capture continues    • Cancel any pending timer
  • Mode = suspendedBy-         via PlatformSupervisor      • Execute 1 single-flight
    Lifecycle                 • Do NOT claim Dart sync        reconciliation request
  • Battery conserved           guaranteed                  • Sync HAL state with
  • Zero background network   • Badge: CAPTURE CONTINUES      syncCaptureState()
    chatter                   • Subtitle: Sync not guar.
```

1. **Background without active capture:**
   - Any scheduled recovery timer is cancelled immediately via `_cancelTimerOnly()`.
   - Recovery mode transitions to `CameraRecoveryMode.suspendedByLifecycle`.
   - Prevents background battery drain and complies with Android background execution limits.
2. **Background with active capture:**
   - Native Camera2 capture continues running under `PlatformSupervisorService`.
   - The coordinator records `isAppBackgrounded = true`.
   - State model computes `isBackgroundSyncNotGuaranteed = isAppBackgrounded && isLocallyCapturing`.
   - UI summary badge displays `'CAPTURE CONTINUES'`.
   - Subtitle in Backend Status card displays `'Capture active • Background status sync not guaranteed'` in primary color.
   - The system **never** fabricates background status synchronization as guaranteed or completed.
3. **Resumed to foreground:**
   - If recovery was suspended or a failure was pending, any stale timer is cancelled.
   - Coordinator triggers exactly one single-flight reconciliation attempt:
     `_executeScheduledRetry(generation: _activeGeneration)`.
   - `CameraStateNotifier.syncCaptureState()` queries native platform HAL state to ensure Flutter matches camera reality.

---

### 5. Lifecycle, Identity & Concurrency Safeguards

1. **Generation and Identity Fencing:**
   - Every coordinator action is tagged with `generation`, `activeUserId`, and `activeCameraId`.
   - Timers or network responses originating from older generations or different cameras are discarded without mutating state:
     ```dart
     if (generation != _activeGeneration || cameraId != _activeCameraId) {
       AppLogger.warning('[CameraRecoveryCoordinator] Discarding failure from obsolete generation...');
       return;
     }
     ```
2. **Single-Flight In-Flight Concurrency Locks:**
   - Status reconciliation is guarded by `_isReconciliationInFlight`. If a timer fires or user taps "Refresh" while an HTTP query is in-flight, duplicate execution is rejected.
   - Signaling reconnection is guarded by `_isSignalingReconnectInFlight`.
3. **Single Active Timer Invariant:**
   - Multiple rapid failure reports always cancel any pre-existing timer before scheduling a new one (`_cancelTimerOnly()`).
   - Runaway timer loops or duplicate schedule timers are physically impossible.
4. **Clean Disposal:**
   - In `dispose()`, timers are cancelled, and all callbacks (`_onStateChanged`, `_reconcileExecutor`, `_signalingExecutor`) are dereferenced to prevent memory leaks or posthumous state mutations.

---

### 6. Write-Only Test Suite Verification

Fourteen new comprehensive unit test cases (Scenarios 34 to 47 / Correctives 1 to 14) were authored in `Android app/Android app code/test/unit/camera_status_reconciliation_test.dart`.

> [!IMPORTANT]
> **WRITE-ONLY TESTING POLICY ENFORCED:**  
> In accordance with project instructions, **none of these tests were executed**. No test runner (`flutter test`), compiler (`flutter analyze`), build tool, or Gradle daemon was invoked. Testing is deferred until consolidated integration in Phase 28.

| Scenario / Corrective | Target Invariant | Expected Behavior |
|:---|:---|:---|
| **Corrective 1** | Normal exponential backoff progression | $A=1 \to 1\text{s}, A=2 \to 2\text{s}, A=3 \to 4\text{s}, A=4 \to 8\text{s}, A=5 \to 16\text{s}, A=6 \to 30\text{s}$. |
| **Corrective 2** | Positive jitter calculation | With $R=0.5$ (+12.5% jitter), intermediate delays match: $A=1 \to 1125\text{ms}, A=2 \to 2250\text{ms}, \dots, A=6 \to 30000\text{ms}$. |
| **Corrective 3** | Maximum jitter strictly capped at maxDelay | With $R=1.0$ (+25% jitter), $A=5 \to 20000\text{ms}$. $A=6$ raw sum is 37.5s, strictly clamped to 30,000 ms. |
| **Corrective 4** | Universal strict delay ceiling ($totalDelay \le 30,000\text{ ms}$) | Verified across attempts $1 \dots 20$ and random draws $R \in [0.0, 0.25, 0.5, 0.75, 1.0]$. Delay is non-negative and $\le 30,000\text{ ms}$. |
| **Corrective 5** | Large attempt count overflow protection | Evaluated with $A \in [31, 50, 100, 1000, 100000]$. Safe exponentiation prevents `Infinity` or negative values; returns 30,000 ms. |
| **Corrective 6** | Attempt counter reset on successful reconciliation | Five failures advance attempt to 5 and schedule timer. `handleSuccess(generation: 1)` resets attempt to 0, cancels timer, and sets mode to `recovered`. |
| **Corrective 7** | Missing signaling executor returns false | In Pre-Phase 22, `_signalingExecutor == null`. Calling `coordinateSignalingReconnection` returns `false` without fabricating success. |
| **Corrective 8** | Signaling failure cannot fabricate connected state | A signaling failure leaves `signaling` disconnected and sets mode to `scheduled`, never fabricating a connected socket. |
| **Corrective 9** | Signaling availability decoupled from reconciliation | `isReconciliationIntegrationAvailable` is true while `isSignalingIntegrationAvailable` is false when only reconciliation executor is wired. |
| **Corrective 10** | Signaling state cannot bypass Phase 22 media gate | Even with `signaling: connected` and `backendStatus: streaming`, `isMediaTransportCertified` and `isRemoteViewingAvailable` remain `false`. |
| **Corrective 11** | Backgrounding without capture suspends recovery timers | Backgrounding app (`AppLifecycleState.paused`) when `isLocallyCapturing: false` cancels active retry timer and sets mode to `suspendedByLifecycle`. |
| **Corrective 12** | Backgrounding with active capture preserves capture & reports sync honestly | Backgrounding with `isLocallyCapturing: true` preserves capture. Status model computes `isBackgroundSyncNotGuaranteed == true`, badge displays `'CAPTURE CONTINUES'`, subtitle displays `'Capture active • Background status sync not guaranteed'`. Backend status is NOT fabricated. |
| **Corrective 13** | Foreground resume triggers single-flight reconciliation | Returning from `paused` to `resumed` triggers exactly one single-flight reconciliation execution without creating duplicate timers or requests. |
| **Corrective 14** | UI badge and recovery status distinctions | Verifies `CAPTURE CONTINUES` vs `LOCAL PREVIEW ONLY` and `Capture active • Background status sync not guaranteed` vs `Idle` between background and foreground states. |

---

### 7. Static Inspection Findings & Remaining Limitations

1. **Pre-Phase-22 Media & Signaling Boundaries:**
   - Physical WebRTC peer connections, SDP offer/answer exchange, ICE candidates, and WebSocket signaling client remain completely unintegrated (deferred to Phase 22).
   - The status model and recovery coordinator truthfully reflect this state: `mediaTransport` is locked to `RemoteMediaTransportState.notCertified`, and `coordinateSignalingReconnection` returns `false`.
2. **Android Doze & Battery Optimization Constraints:**
   - Although `PlatformSupervisorService` holds a foreground service notification, OEM battery managers (e.g. Samsung OneUI, Xiaomi MIUI/HyperOS) may throttle background network sockets.
   - The UI messaging (`'Capture active • Background status sync not guaranteed'`) provides honest transparency to end users rather than promising unrealistic background network guarantees.
3. **Storage & Database Non-Interference:**
   - All ZdexCloud Storage engines, file server instances, storage credential keys (`zdex_storage_token`, `zdex_server_instance_id`), Prisma schemas, and SQLite databases remain completely untouched.

---

### 8. Strict Compliance Confirmations

- [x] **Zero backend modifications:** No Node.js, Prisma, or TypeScript backend files were modified.
- [x] **Zero Storage engine modifications:** File server storage services, chunked upload managers, and gateway handlers were untouched.
- [x] **Zero unauthorized dependencies:** No new third-party plugins, packages, or native binaries were introduced.
- [x] **Zero prohibited test or build executions:** Write-only testing policy strictly observed. No `flutter test`, `flutter analyze`, `flutter build`, `gradlew`, or test runners were executed.
- [x] **Execution stopped at phase boundary:** Phase 21.6.2.1 is complete. No Phase 21.6.3 or Phase 22 work was started.
