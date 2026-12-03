# PHASE 22.6 — END-TO-END CONTROL-PLANE <-> ANDROID WEBRTC SIGNALING & SESSION-SCOPED TURN EXECUTION BRIDGE REPORT

**Parent Phase:** Phase 22 — Live Streaming Infrastructure  
**Prerequisites:** Phases 22.1–22.5 accepted  
**Execution Mode:** Focused Implementation (Write-Only Testing)  
**Test Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28`

---

## 1. Exact Phase 22.6 Title and Roadmap Source

- **Batch Title:** **Phase 22.6 — End-to-End Control-Plane <-> Android WebRTC Signaling & Session-Scoped TURN Execution Bridge**
- **Authoritative Sources Inspected:**
  - `docs/PHASE_19_4_CAMERA_TECHNICAL_FEASIBILITY_AUDIT_REPORT.md` (§§4.3, 5.3, 8.1–8.2, §11.1 `Phase 22: WebRTC, STUN/TURN & Traversal Reliability`)
  - `docs/PHASE_19_5_CAMERA_SECURITY_PRIVACY_ARCHITECTURE_REPORT.md` (§§3.3, 5.2, 6.1, 11)
  - Existing Phase 22.1–22.5 reports (`PHASE_22_1_*`, `PHASE_22_2_*`, `PHASE_22_3_*`, `PHASE_22_4_*`, `PHASE_22_5_*`)

No separate Phase 22.6 specification file exists in `docs/`. Direct repository audit confirmed that although Phase 22.1–22.5 implemented Backend routes (`/ws/camera-signaling`, `POST /cameras/:cameraId/turn-credentials`), Browser WebRTC reception, and Android `WebRtcNativePeerEngine` / `CameraSignalingClient` internals, two concrete runtime gaps prevented real Android devices from initiating end-to-end streaming before Phase 23:

1. Android's `PlatformSupervisorService.connectCameraSignaling(...)` and `applyCameraTurnCredentialsForSession(...)` had zero runtime callers from Flutter/Android capture lifecycle (`CameraEngineHandler.kt` / `camera_state.dart`).
2. When `SESSION_INITIATE` arrived on Android, `WebRtcNativePeerAdapter` synchronously attempted `createAuthorizedSession(...)` with empty `sessionIceServers[sessionId]`, causing `FailClosedIceConfigValidator` to always fail closed with `ICE_CONFIG_UNAVAILABLE` because Android never fetched session-scoped TURN credentials from `POST /api/v1/cameras/:cameraId/turn-credentials`.

---

## 2. Scope and Acceptance Criteria

- Derive and validate Android HTTPS control-plane URLs (`wss://.../ws/camera-signaling` and `https://.../cameras/:cameraId/turn-credentials`), supporting `http`/`ws` strictly on explicit dev loopback hosts (`localhost`, `127.0.0.1`, Android emulator `10.0.2.2`) only when `allowInsecureDevLocalhost = true`.
- Fetch ephemeral session-bound TURN credentials asynchronously using `DeviceAuthCredential` (`Authorization: Bearer <dst_...>` + `X-Device-Id`) upon `SESSION_INITIATE` and deduplicated `TURN_CREDENTIALS_EXPIRING_SOON` refresh triggers, enforcing generation and expiry checks before and after network I/O.
- Bridge `CameraStateNotifier` -> MethodChannel `camera_engine` -> `PlatformSupervisorService` -> `CameraSignalingClient` / `WebRtcNativePeerAdapter`, syncing sanitized signaling state (`DISCONNECTED`, `CONNECTING`, `CONNECTED`, `RECONNECTING`, `ERROR`) cleanly back to Dart.
- Preserve existing synchronous test paths, fail-closed `Phase22MediaTransportGate.isPhase22Implemented = false`, and Storage isolation.

---

## 3. Files Inspected, Created, and Modified

### Inspected (Unmodified Contracts)
- `main website/Backend/src/routes/camera.ts` (`POST /cameras/:cameraId/turn-credentials` device auth & JSON contract)
- `main website/Backend/src/services/camera_signaling_service.ts` (`SIGNALING_AUTH`, `SESSION_INITIATE`, heartbeat/reaper)
- `Android app/Android app code/lib/core/config/app_config.dart` (`apiBaseUrl`, environment flags)
- `Android app/Android app code/lib/features/camera/domain/entities/camera_connection_status.dart` (`Phase22MediaTransportGate`, `SignalingConnectionState`)
- `Android app/Android app code/android/app/build.gradle.kts` (`okhttp:4.12.0`, `stream-webrtc-android:1.3.10`)

### Created / Modified
| File | Action | Key Changes |
| --- | --- | --- |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraTurnCredentialClient.kt` | Created | `TurnCredentialFetchResult`, `deriveSignalingWebSocketUrl`, `buildTurnCredentialsEndpointUrl`, `fetchSessionTurnCredentials` (`Authorization: Bearer`, `X-Device-Id`, `Cache-Control: no-store`, bounded timeouts) |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraSignalingClient.kt` | Modified | Extended `isSecureSignalingUrl` to recognize Android emulator loopback `10.0.2.2` strictly when `allowInsecureDevLocalhost == true` |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/WebRtcNativePeerEngine.kt` | Modified | Added `ControlPlaneRuntimeConfig`, `SignalingUiStateListener`, injectable `turnCredentialFetcher`, async `SessionInitiate` TURN fetch + generation/epoch fencing, `scheduleProactiveTurnRefreshIfConfigured`, `controlPlaneConfigured` diagnostic |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/PlatformSupervisorService.kt` | Modified | Added `setSignalingStateUiListener`/`clearSignalingStateUiListener`, updated `connectCameraSignaling` with `apiBaseUrl` & derived WSS URL + fail-closed cleanup, wiped `controlPlaneConfig` in `disconnectCameraSignaling` and `resetStateForTesting` |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraEngineHandler.kt` | Modified | Added `signalingUiListener` (`onSignalingStateChanged`), MethodChannel `"connectSignaling"` (`handleConnectSignaling`), and `"disconnectSignaling"` (`handleDisconnectSignaling`) |
| `Android app/Android app code/lib/features/camera/domain/entities/camera_media_transport_foundation.dart` | Modified | Added `isSignalingReconnectExhausted`/`iceRestartCount` to `NativeWebRtcEngineDiagnosticSummary`, `CameraSignalingStatusEvent`, and `CameraSignalingBridge` |
| `Android app/Android app code/lib/features/camera/domain/services/camera_capture_service.dart` | Modified | Implemented `CameraSignalingBridge` on `PlatformCameraCaptureService` (`onSignalingStateChanged`, `connectSignaling`, `disconnectSignaling`) without altering `CameraCaptureService` or `MockCameraCaptureService` |
| `Android app/Android app code/lib/features/camera/application/camera_state.dart` | Modified | Subscribed to `CameraSignalingBridge`, connected signaling post verified `startCapture()` & post registration-while-capturing, disconnected on `stopCapture()` (excluding thermal step-downs) and account/registration invalidation |
| `Android app/Android app code/android/app/src/test/kotlin/net/remotenode/fileserver/camera/WebRtcNativePeerEngineTest.kt` | Modified | Appended write-only `test18`–`test21` |
| `Android app/Android app code/test/unit/camera_signaling_turn_bridge_test.dart` | Created | 4 write-only Flutter unit tests covering Dart signaling bridge, account ownership/invalidation, diagnostics, and gate preservation |

---

## 4. Implementation Details

1. **Android Ephemeral TURN Fetch (`CameraTurnCredentialClient.kt` & `WebRtcNativePeerEngine.kt`):**
   - If session ICE credentials are already loaded (unit tests / preloaded sessions), `SessionInitiate` continues synchronously.
   - Otherwise, `WebRtcNativePeerAdapter` checks `controlPlaneConfig`, executes `turnCredentialFetcher` on `peerExecutor`, verifies `!isDisposed`, `controlPlaneEpoch`, `activeCaptureGeneration`, and `expiresAtMs` both before and after the call, validates via `applyTurnCredentialsJsonForSession`, and only then invokes `createAuthorizedSession` + `createAndSendOffer(renegotiation = false)`.
   - On failure (`TURN_UNAVAILABLE`, `TURN_CAMERA_MISMATCH`, invalid response), emits `NEGOTIATION_FAILED` and never falls back to third-party relays.
   - On `TURN_CREDENTIALS_EXPIRING_SOON` during `triggerIceRestart`, `scheduleProactiveTurnRefreshIfConfigured()` issues a single deduplicated async refresh per `sessionId`.
2. **Flutter <-> Native Signaling Bridge (`camera_state.dart` -> `CameraEngineHandler.kt` -> `PlatformSupervisorService.kt`):**
   - After `startCapture()` confirms hardware open + device ID match, `CameraStateNotifier._syncCameraSignalingConnectionIfReady()` reads owned `zdex_camera_user_id`, `zdex_camera_device_id`, `zdex_camera_instance_id`, and `zdex_camera_device_credential` under `_storageLock`, verifies capture & session generation match, and invokes `connectSignaling(...)`.
   - `handleStopCapture` (`stopCapture`), `onAccountChanged`, `invalidateInFlightRegistrations`, and native `handleStopCamera` invoke `disconnectCameraSignaling` and clear control-plane credentials and session ICE entries.

---

## 5. Existing Architecture and Contracts Preserved

- Android `CAMERA` continues creating `WEBRTC_OFFER`; Browser `VIEWER` creates `WEBRTC_ANSWER` over `/ws/camera-signaling`.
- P2P + Coturn TURN fallback preserved (`zero SFU / LiveKit`).
- Phase 22.5 bounded jittered 6-attempt reconnect (`MAX_RECONNECT_ATTEMPTS = 6`), 10s `PING`, 25s zombie socket reaper, and `CameraNetworkHandoffMonitor` ICE restart preserved intact.
- `Phase22MediaTransportGate.isPhase22Implemented` and `isBrowserCodecCompatibilityVerified` remain locked `false`.

---

## 6. Security and Lifecycle Analysis

- **Fail-Closed Transport:** Off-localhost plaintext `http://` and `ws://` control-plane URLs are rejected by `CameraTurnCredentialClient` and `PlatformSupervisorService.connectCameraSignaling` without storing credentials.
- **Credential Hygiene:** `dst_` credentials and returned TURN passwords exist only in native volatile memory (`ControlPlaneRuntimeConfig`, `sessionIceServers`), cleared on `disconnectCameraSignaling`, `clearControlPlaneConfig`, `shutdownRuntimeResources`, and `onDestroy`. Zero secrets appear in `onSignalingStateChanged` or `getNativeDiagnosticSnapshot`.
- **Ownership & Generation Fencing:** `CameraStateNotifier` verifies active user ID ownership in `_storageLock` before reading credentials and checks capture generation + session generation both before and after storage access; Android checks `controlPlaneEpoch` and `activeCaptureGeneration` across async TURN fetches.

---

## 7. Storage Isolation and Regression Assessment

- Zero edits to `LocalServerEngine.kt`, `RemoteNodeTunnelManager.kt`, `RemoteNodeServerService.kt`, Storage Gateway (`gateway_service.ts`), or `zdex_storage_*` keys.
- `CameraSignalingBridge` is a separate interface on `PlatformCameraCaptureService`, avoiding breaking changes to existing `CameraCaptureService` mock implementations across Phase 21 tests.
- Starting local Camera2 capture without registration/credentials cleanly skips `connectSignaling` without breaking local preview or Storage.

---

## 8. Tests Created or Updated

1. **`WebRtcNativePeerEngineTest.kt`** (`test18`–`test21`):
   - `test18`: Signaling WebSocket & TURN REST URL derivation, `10.0.2.2` loopback policy, and non-loopback HTTP rejection.
   - `test19`: Async `SessionInitiate` TURN fetch via injectable fetcher, secret redaction in diagnostics, and stale generation/control-plane invalidation discarding delayed TURN credentials.
   - `test20`: Fail-closed handling on `TURN_UNAVAILABLE` preserving Storage engine active state.
   - `test21`: `PlatformSupervisorService` fail-closed URL validation, UI signaling state callbacks, credential wipe on disconnect, and Storage isolation.
2. **`test/unit/camera_signaling_turn_bridge_test.dart`** (4 suites):
   - Auto-connect on verified `startCapture()` and clean disconnect on `stopCapture()`, keeping `zdex_storage_server_token` untouched.
   - `CameraSignalingStatusEvent` state mapping while keeping `Phase22MediaTransportGate.isPhase22Implemented`, `isMediaTransportCertified`, and `isRemoteViewingAvailable` unconditionally `false`.
   - Account ownership enforcement + immediate disconnect on `onAccountChanged`.
   - Phase 22.6 `NativeWebRtcEngineDiagnosticSummary` & `CameraSignalingStatusEvent` map parsing.

---

## 9. Exact Deferred Test Execution Status

`NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28`

Zero Gradle tasks, Kotlin JUnit tests, Flutter tests, analyzers, builds, or linters were executed during Phase 22.6.

---

## 10. Implemented Versus Runtime-Unverified Capabilities

| Capability | Status | Scope / Constraint |
| --- | --- | --- |
| Android `CAMERA` control-plane TURN fetch on `SESSION_INITIATE` + proactive refresh | **Implemented (Code + Write-Only Tests)** | Runtime HTTP <-> Backend test deferred to Phase 28 |
| Dart <-> Android MethodChannel signaling connect/disconnect & status sync | **Implemented (Code + Write-Only Tests)** | On-device Flutter <-> Kotlin execution deferred to Phase 28 |
| Emulator `10.0.2.2` dev loopback handling with production TLS enforcement | **Implemented (Code + Write-Only Tests)** | Requires emulator + local backend runtime verification |
| End-to-end physical NAT traversal, hardware H.264 browser decoding & certification | **Runtime-Unverified** | `isBrowserCodecCompatibilityVerified` and `Phase22MediaTransportGate.isPhase22Implemented` remain `false` |

---

## 11. External Infrastructure and Deployment Dependencies

- Live WAN connectivity between Android Camera and browser viewers still depends on provisioning an external Coturn server (`infra/coturn/*`) with valid CA TLS certificates (`turns:`), static public IP/firewall ports (`3478`, `5349`, `49152–65535 UDP`), and matching `TURN_SHARED_SECRET` / `TURN_*` backend environment variables per Phase 22.3.
- Without external Coturn configured, backend `POST /cameras/:cameraId/turn-credentials` returns `503 TURN_UNAVAILABLE` and Android cleanly reports `NEGOTIATION_FAILED`.

---

## 12. Remaining Limitations and Next Roadmap-Defined Batch

- Physical-device `PeerConnectionFactory` media delivery (`PreEncodedH264WebRtcEncoder`), real Coturn relay allocation, and browser `<video>` rendering verification await runtime execution in Phase 28 (or Phase 23 UI integration + infra provisioning).
- Notice `CameraStateNotifier.startCapture()` syncs signaling automatically, while Phase 23 Browser Camera Dashboard will consume the browser receiver modules (`camera-webrtc-receiver.js` / `camera-receiver-mount.js`) inside an authenticated dashboard page.
- **Next Roadmap Batch:** Phase 22 code infrastructure is feature-complete for 1:1 P2P + Coturn fallback live streaming; proceed only when explicitly directed to Phase 23 (Browser Camera Dashboard) or any approved verification batch.
