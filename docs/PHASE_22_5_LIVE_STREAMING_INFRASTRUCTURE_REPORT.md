# PHASE 22.5 — WEBRTC TRAVERSAL RELIABILITY, NETWORK HANDOFF ICE RESTART & ZOMBIE SIGNALING TEARDOWN REPORT

**Parent Phase:** Phase 22 — Live Streaming Infrastructure  
**Prerequisites:** Phases 22.1, 22.2, 22.3, and 22.4 accepted  
**Execution Mode:** Focused Roadmap-Defined Reliability Batch (No Test/Build Execution)  
**Test Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.`

---

## 1. Authoritative Phase 22.5 Scope and Source Sections

Static repository inspection confirms there is no separate numbered `Phase 22.5` specification file in `docs/`. Authoritative requirements for completing Phase 22 before Phase 23 (Browser Camera Dashboard) are derived directly from:

- `docs/PHASE_19_4_CAMERA_TECHNICAL_FEASIBILITY_AUDIT_REPORT.md`:
  - **Section 8.2 (Bounded Reconnection Strategy & Zombie Session Protection):**
    - Network Handoff (`Wi-Fi <-> Cellular`): detect active `ConnectivityManager.NetworkCallback` switches and trigger WebRTC ICE restart (`peerConnection.restartIce()`) without tearing down the Camera2 sensor or encoder.
    - Bounded Jittered Reconnection: exponential backoff `min(30000, 1000 * 2^attempt) + random_jitter(0–1000 ms)` capped strictly at **6 consecutive attempts**, surfacing an error/exhausted state rather than spinning battery forever.
    - Zombie Session Protection: `10s` WebSocket `PING` heartbeat with `25s` silent zombie timeout reaping to evict stale dead sockets cleanly.
  - **Section 11.1 (`Phase 22: WebRTC, STUN/TURN & Traversal Reliability`):** separates Phase 22 live transport reliability from Phase 23 Browser Camera Dashboard UI and Phase 24 Recording/SFU/LiveKit.
- `docs/PHASE_19_5_CAMERA_SECURITY_PRIVACY_ARCHITECTURE_REPORT.md`:
  - **Section 11 (Phase 22 dependencies):** enforces strict signaling heartbeat timeouts (`25s`), automatic dead stream teardown, zero Storage interference, and preservation of privacy/credential boundaries.

Out of scope for Phase 22.5 (preserved untouched): Phase 23 Camera dashboard UI, Phase 24 SFU/LiveKit/recording/motion/AI, Phase 25–27 billing/Unified Pro/public site work, Phase 28 test execution, admin endpoints, Storage Gateway/tunnel logic, and unlocking `Phase22MediaTransportGate.isPhase22Implemented` or `isBrowserCodecCompatibilityVerified`.

---

## 2. Pre-Implementation Audit Gaps Identified

Cross-tier inspection across Backend (`camera_signaling_service.ts`), Android (`CameraSignalingClient.kt`, `WebRtcNativePeerEngine.kt`, `PlatformSupervisorService.kt`), and Browser (`camera-signaling-client.js`, `camera-webrtc-receiver.js`) identified four concrete Phase 22 gaps:

1. **Silent Zombie Signaling Sockets Were Never Reaped (`camera_signaling_service.ts`):** `runReaperCycle()` only checked `viewerConn.expiresAt <= now` and ignored `lastHeartbeatAt` on silent dead `CAMERA` or `VIEWER` sockets that lost TCP connectivity without sending a WebSocket `close` frame.
2. **Android Signaling Reconnect Was Unbounded and Lacked Jitter & App-Level `PING` (`CameraSignalingClient.kt`):** `scheduleReconnect()` incremented `reconnectAttempt` indefinitely without jitter (`0..1000 ms`) or the `6`-attempt ceiling (`RECONNECT_EXHAUSTED`), only retried inside `onFailure` (missing non-terminal `onClosed`), and sent OkHttp frame pings every `20s` without JSON `PING` frames (`10s`).
3. **Android Lacked Isolated Network Handoff ICE Restart Monitoring:** `WebRtcNativePeerAdapter.triggerIceRestart(sessionId)` only handled single-session restarts and was not connected to an Android `ConnectivityManager.NetworkCallback` observer isolated from Storage.
4. **Browser Receiver Retry Policy & Renegotiation Recovery Bugs (`camera-signaling-client.js`, `camera-webrtc-receiver.js`):** Browser used `HEARTBEAT_INTERVAL_MS = 20000` (narrow 5s margin against 25s backend timeout), `MAX_RECONNECT_ATTEMPTS = 3` (`1500 * 2^(k-1)` without jitter), and `oniceconnectionstatechange` / `onconnectionstatechange` failed to restore `_stage` out of `ReceiverStage.RECONNECTING` back to `REMOTE_FRAMES_RENDERED` after ICE restart renegotiation succeeded on an already-streaming `MediaStream`.

---

## 3. Exact Files Modified and Created

| File | Action | Key Symbols / Changes |
| --- | --- | --- |
| `main website/Backend/src/config/env.ts` | Modified | Added `CAMERA_SIGNALING_HEARTBEAT_TIMEOUT_MS` (`default: 25000`, `min: 5000`, `max: 300000`) |
| `main website/Backend/src/services/camera_signaling_service.ts` | Modified | Added `heartbeatTimeoutMs` config, `terminations.zombieHeartbeatTimeouts`, WS `ping`/`pong` + message `touchSocketHeartbeat`, and `runReaperCycle()` silent zombie `CAMERA`/`VIEWER` eviction (`HEARTBEAT_TIMEOUT`, close `4008`) |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraNetworkHandoffMonitor.kt` | Created | Added Camera-only `ConnectivityManager.NetworkCallback` monitor (`DEFAULT_DEBOUNCE_MS = 250L`) with baseline ignore, debounce, generation fencing, and zero Storage dependencies |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraSignalingClient.kt` | Modified | Enforced `MAX_RECONNECT_ATTEMPTS = 6`, `MAX_BACKOFF_MS = 30_000L`, `MAX_JITTER_MS = 1000L`, `HEARTBEAT_INTERVAL_MS = 10_000L`, `computeReconnectDelayMs`, JSON `PING` heartbeat, `RECONNECT_EXHAUSTED` callback/event, deduplicated `onClosed`/`onFailure` |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/WebRtcMediaTransportFoundation.kt` | Modified | Added `CameraMediaSessionCoordinator.getSession(sessionId)` |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/WebRtcNativePeerEngine.kt` | Modified | Added `triggerIceRestart(sessionId, reason)` fail-closed TURN expiry check & `onTurnRefreshNeeded` hook (`TURN_REFRESH_WINDOW_SEC = 60L`), `triggerIceRestartForActiveSessions(reason)`, auto ICE restart on `AuthOk` for `RECONNECTING` sessions, `isSignalingReconnectExhausted` & `iceRestartCount` diagnostics |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/PlatformSupervisorService.kt` | Modified | Wired `CameraNetworkHandoffMonitor` to Camera lifecycle (`handleStartCamera`, `startCameraResourceMonitoring`, `updateCameraResourceMonitoringGeneration`, `handleStopCamera`, `handleDataSyncTimeout`, `onDestroy`, `resetStateForTesting`) and routed handoffs via `handleCameraNetworkHandoff()` |
| `main website/Frontend/js/camera-signaling-client.js` | Modified | Aligned `HEARTBEAT_INTERVAL_MS` from `20000` to `10000` (`10s` `PING`) |
| `main website/Frontend/js/camera-webrtc-receiver.js` | Modified | Enforced `MAX_RECONNECT_ATTEMPTS = 6`, `MAX_BACKOFF_MS = 30000`, `MAX_RECONNECT_JITTER_MS = 1000`, `computeReconnectDelayMs`, `_jitterProvider`, `_restoreConnectedStageAfterRecovery()`, `_renegotiationCount` tracking, and post-renegotiation `RECONNECTING` stage restoration |
| `main website/Backend/tests/camera_webrtc_traversal_reliability.test.ts` | Created | 5 write-only Backend traversal reliability & zombie reaper tests |
| `main website/Backend/tests/camera_browser_webrtc_receiver.test.ts` | Modified | Appended Tests 7 & 8 (10s ping, 6-attempt jittered backoff/exhaustion, ICE restart renegotiation recovery, `HEARTBEAT_TIMEOUT`) |
| `Android app/Android app code/android/app/src/test/kotlin/net/remotenode/fileserver/camera/WebRtcNativePeerEngineTest.kt` | Modified | Appended `test14`–`test17` (jittered backoff curve, 6-attempt cap, terminal close codes, `CameraNetworkHandoffMonitor` fencing, Storage isolation) |

---

## 4. Network Handoff & In-Place ICE Restart Flow

1. `PlatformSupervisorService.handleStartCamera()` starts `CameraNetworkHandoffMonitor` (`startCameraNetworkHandoffMonitoring`) after foreground promotion and keeps `activeCaptureGeneration` synchronized via `startCameraResourceMonitoring` and `updateCameraResourceMonitoringGeneration`.
2. `CameraNetworkHandoffMonitor` records the baseline network on startup/first observation without emitting a startup restart, ignoring duplicate events on the same network signature.
3. On a genuine switch (e.g., `WIFI <-> CELLULAR`), `CameraNetworkHandoffMonitor` debounces rapid OS transition callbacks (`250 ms`), verifies active `monitoringGeneration`, and invokes `PlatformSupervisorService.handleCameraNetworkHandoff()`.
4. `handleCameraNetworkHandoff()` verifies `isCameraActive && !isSupervisorStopping` and capture generation match, then invokes `nativeWebRtcPeerAdapter.triggerIceRestartForActiveSessions(...)`.
5. `WebRtcNativePeerAdapter.triggerIceRestart()` validates volatile ICE/TURN freshness via `FailClosedIceConfigValidator.validate(...)` (calling `onTurnRefreshNeeded` proactively within `60s` of expiry and failing closed if expired), invokes `peerConnection.restartIce()`, transitions session state to `MediaTransportState.RECONNECTING`, and dispatches a fresh `WEBRTC_OFFER { renegotiation: true }` without stopping `CameraCaptureEngine` or `MediaCodecEncoder`.
6. On transient signaling reconnect (`AuthOk` while existing non-terminal PeerConnections are in `RECONNECTING`), Android automatically triggers `triggerIceRestart(sid, "SIGNALING_RECONNECTED")`.

---

## 5. Bounded Jittered Reconnection Policy

Both Android (`CameraSignalingClient.kt`) and Browser (`camera-webrtc-receiver.js`) enforce the identical `PHASE_19_4` Section 8.2 curve:
- **Formula:** `min(30000, 1000 * 2^attempt) + bounded_jitter(0..1000 ms)` across attempt indices `0..5` (base delays `1s, 2s, 4s, 8s, 16s, 30s`).
- **Ceiling:** Strictly capped at `MAX_RECONNECT_ATTEMPTS = 6`. On exceeding 6 consecutive failures:
  - Android transitions to `isReconnectExhausted = true`, clears transient credentials/config, emits `onSignalingConnectionStateChanged(connected = false, reconnecting = false, reason = "RECONNECT_EXHAUSTED")` and `SignalingInboundEvent.SignalingDisconnected(..., "RECONNECT_EXHAUSTED", ...)`, and surfaces `isSignalingReconnectExhausted = true` in `WebRtcNativePeerAdapter.getNativeDiagnosticSnapshot()`.
  - Browser transitions to `ReceiverStage.FAILED` (`lastErrorCode = 'RECONNECT_EXHAUSTED'`) and scrubs `_iceServersVolatile`.
- **Non-Retryable Server Rejections:** Terminal close codes (`1000`, `4401`, `4403`, `4409`, `4500`) and `SESSION_SUPERSEDED` bypass reconnection immediately.

---

## 6. Zombie Socket Detection & Teardown Behavior

- **Heartbeat Cadence:** Browser `CameraSignalingSocketClient` and Android `CameraSignalingClient` emit `version: "1.0"` `PING` frames every `10000 ms` (Android also sets OkHttp `.pingInterval(10_000L, MILLISECONDS)`).
- **Backend Tracking:** `camera_signaling_service.ts` refreshes `conn.lastHeartbeatAt` on `PING`/`PONG`, WebSocket `ping`/`pong` control frames (`touchSocketHeartbeat`), and valid authenticated signaling traffic.
- **Reaper Timeout (`CAMERA_SIGNALING_HEARTBEAT_TIMEOUT_MS`, default `25000 ms`):**
  - **Silent `CAMERA` socket:** Epoch-guarded removal from `cameraConnections`, sends `SIGNALING_DISCONNECTED` (`code: 'HEARTBEAT_TIMEOUT'`) and closes socket (`4008`), notifies attached viewers with `PEER_DISCONNECTED { role: 'CAMERA', temporary: true }`, and **does not** overwrite physical `CameraInstance.status` to `OFFLINE` (preserving Phase 20.4 90s/180s reconciler ownership).
  - **Silent `VIEWER` socket:** Epoch-guarded removal from `viewerConnections`, releases concurrency slot immediately (`releaseViewerSlot`), notifies `CAMERA` with `PEER_DISCONNECTED { role: 'VIEWER', temporary: false }` so Android closes the dead PeerConnection immediately without wasting H.264 encoder cycles, sends `SIGNALING_DISCONNECTED` (`code: 'HEARTBEAT_TIMEOUT'`), and closes socket (`4008`).

---

## 7. Browser Renegotiation & Recovery Behavior

- When temporary camera disconnect (`PEER_DISCONNECTED { temporary: true }`) or ICE `'disconnected'` puts an active viewer into `ReceiverStage.RECONNECTING`, the existing `RTCPeerConnection` and `<video>.srcObject` `MediaStream` remain intact.
- Incoming renegotiation `WEBRTC_OFFER { renegotiation: true }` validates H.264 SDP profiles (`validateH264VideoSdp`), increments `_renegotiationCount`, commits offer/answer, and upon `iceConnectionState` / `connectionState` reaching `'connected'` or `'completed'`, `_restoreConnectedStageAfterRecovery()` restores `REMOTE_FRAMES_RENDERED`, `REMOTE_VIDEO_TRACK_RECEIVED`, `AUTOPLAY_BLOCKED`, or `ICE_CONNECTED` cleanly instead of leaving `_stage` stuck in `RECONNECTING`.

---

## 8. Storage Isolation Verification

- Zero modifications to Android Storage (`LocalServerEngine.kt`, `RemoteNodeTunnelManager.kt`, `RemoteNodeServerService.kt`) or Backend Storage (`GatewayService`, `/tunnel`, Storage routes/models).
- `CameraNetworkHandoffMonitor` listens exclusively on Camera lifecycle hooks in `PlatformSupervisorService` and dispatches strictly to `nativeWebRtcPeerAdapter`; Storage tunneling keeps its own independent lifecycle and is never restarted or interrupted during Camera handoffs, reconnect exhaustion, or zombie reaping.

---

## 9. Security & Privacy Invariants

- Fail-closed TURN/ICE validation (`FailClosedIceConfigValidator` & `validateTurnIceResponse`) remains strictly enforced across ICE restarts (`triggerIceRestart` revokes expired TURN sessions rather than falling back to third-party public STUN/TURN servers).
- Terminal disconnect / exhaustion clears held signaling credentials (`activeCredential = null`) and volatile browser ICE configs (`_iceServersVolatile = null`).
- Zero SDP payloads, ICE candidates, `cvt_` viewing tokens, `dst_` credentials, or TURN secrets are logged or persisted.

---

## 10. Tests Authored and Execution Status

**Test Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.`

1. **`main website/Backend/tests/camera_webrtc_traversal_reliability.test.ts`** (5 scenarios):
   - Env validation of `CAMERA_SIGNALING_HEARTBEAT_TIMEOUT_MS` (`25000 ms` default, `[5000..300000]` bounds).
   - Silent `VIEWER` zombie reaping (`HEARTBEAT_TIMEOUT` / `4008`), slot release, and `PEER_DISCONNECTED { temporary: false }` to camera.
   - Silent `CAMERA` zombie reaping (`HEARTBEAT_TIMEOUT` / `4008`), `PEER_DISCONNECTED { temporary: true }` to viewer, preserving DB `CameraInstance.status`.
   - Active `PING` heartbeats preventing false zombie reaping alongside `SESSION_RESTART` -> `WEBRTC_OFFER { renegotiation: true }`.
   - Coexistence with `GatewayService` isolation.
2. **`main website/Backend/tests/camera_browser_webrtc_receiver.test.ts`** (Tests 7–8):
   - Test 7: `10s` `PING` interval, `6`-attempt jittered backoff progression, and `RECONNECT_EXHAUSTED` failure transition.
   - Test 8: `PEER_DISCONNECTED { temporary: true }` -> `WEBRTC_OFFER { renegotiation: true }` -> restored `REMOTE_FRAMES_RENDERED` with preserved video stream, plus `SIGNALING_DISCONNECTED` (`HEARTBEAT_TIMEOUT`).
3. **`Android app/.../camera/WebRtcNativePeerEngineTest.kt`** (`test14`–`test17`):
   - `test14`: Jittered backoff math, strict 6-attempt cap, `RECONNECT_EXHAUSTED` callbacks, and `PING` serialization.
   - `test15`: Non-reconnection on terminal close codes (`1000`, `4401`, `4403`, `4409`, `4500`).
   - `test16`: `CameraNetworkHandoffMonitor` initial-bind ignore, single switch firing, duplicate suppression, and generation fencing on stop.
   - `test17`: `PlatformSupervisorService.handleCameraNetworkHandoff` + `RECONNECT_EXHAUSTED` diagnostics leaving Storage untouched and clearing cleanly on `AuthOk`.

---

## 11. Deferred Dependencies and Remaining Pre-Phase-23 Boundary

- Physical device network handoff transitions (Android Wi-Fi <-> Cellular switching across NATs), live Coturn relay fallback, hardware MediaCodec <-> Chrome/Firefox/Safari decoder compatibility, and full test suite compilation/execution remain **unexecuted and deferred to Phase 28** (and infrastructure deployment per Phase 22.3).
- Accordingly, `Phase22MediaTransportGate.isPhase22Implemented` and `isBrowserCodecCompatibilityVerified` remain **hard-locked `false`**.

---

## 12. Capability Readiness Matrix

| Capability | Status | Verification Scope |
| --- | --- | --- |
| Backend zombie `CAMERA`/`VIEWER` heartbeat timeout reaper (`25s` default) | **Implemented (Code + Write-Only Tests)** | Runtime execution deferred to Phase 28 |
| Android bounded jittered signaling reconnect (`max 6`, `1s..30s + 0..1s`), `10s` `PING` & exhaustion state | **Implemented (Code + Write-Only Tests)** | Runtime execution deferred to Phase 28 |
| Android Camera-isolated `ConnectivityManager` handoff monitor & active-session `restartIce()` | **Implemented (Code + Write-Only Tests)** | Device handoff test deferred to Phase 28 |
| Browser `10s` `PING`, `6`-attempt jittered backoff, & renegotiation stage recovery | **Implemented (Code + Write-Only Tests)** | Browser execution deferred to Phase 28 |
| End-to-end physical NAT traversal, Coturn live relay & Phase 22 gate unlock | **Blocked Pending Infra & Phase 28 Execution** | `isPhase22Implemented = false` preserved |
| Phase 23 Browser Camera Dashboard / Phase 24 SFU & Recording | **Not Started (Out of Scope)** | Roadmap-deferred |
