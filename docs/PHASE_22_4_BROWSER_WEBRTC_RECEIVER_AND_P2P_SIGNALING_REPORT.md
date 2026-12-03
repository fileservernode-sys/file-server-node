# PHASE 22.4 — BROWSER WEBRTC RECEIVER & P2P SIGNALING INTEGRATION REPORT

**Parent Phase:** Phase 22 — Live Streaming Infrastructure  
**Prerequisites:** Phases 22.1, 22.2, and 22.3 accepted  
**Execution Mode:** Focused Browser Media Transport Integration  
**Test Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.`

---

## 1. Authoritative Phase 22.4 Scope and Roadmap Alignment

Repository inspection confirms that no separate numbered `Phase 22.4` specification file exists in `docs/`. Authoritative browser-to-Android WebRTC P2P/TURN requirements are derived directly from:
- `docs/PHASE_19_4_CAMERA_TECHNICAL_FEASIBILITY_AUDIT_REPORT.md` (Section 4.3 offer/answer/trickle ICE/ICE-restart flow; Section 6.2 zero SFU in Phase 22).
- `docs/PHASE_19_5_CAMERA_SECURITY_PRIVACY_ARCHITECTURE_REPORT.md` (Section 3.3 Camera sends Offer -> Viewer answers; zero-trust `cvt_` viewing tokens; privacy/DTLS-SRTP boundaries).
- `docs/PHASE_20_5_CAMERA_SIGNALING_IMPLEMENTATION_REPORT.md` and `src/services/camera_signaling_service.ts` (`version: "1.0"`, `/ws/camera-signaling`).
- `docs/PHASE_22_1_WEBRTC_MEDIA_TRANSPORT_FOUNDATION_REPORT.md`, `PHASE_22_2_NATIVE_WEBRTC_PEERCONNECTION_ENGINE_REPORT.md`, and `PHASE_22_3_STUN_TURN_INFRASTRUCTURE_AND_EPHEMERAL_CREDENTIALS_REPORT.md`.

Scope strictly excludes: full Phase 23 Camera dashboard UI, unauthenticated public viewer HTML routes, SFU/LiveKit, adaptive bitrate, audio/recording, motion/AI detection, billing/admin features, Storage gateway changes, or unlocking `Phase22MediaTransportGate.isPhase22Implemented` / `isBrowserCodecCompatibilityVerified`.

---

## 2. Existing Backend and Android Protocol Contracts Inspected

Direct source audit across Backend, Android, and Frontend revealed exact protocol conventions and one critical offer/answer coordination gap that was reconciled cleanly:

- **Backend Control Plane (`src/routes/camera.ts`, `src/services/turn_credential_service.ts`, `src/services/camera_signaling_service.ts`):**
  - `POST /api/v1/cameras/:cameraId/view-token` returns `{ viewingToken, sessionId, cameraId, expiresAt, signalingPath }` via HttpOnly `__Host-zdex_session` + `x-zdex-csrf-token`.
  - `POST /api/v1/cameras/:cameraId/turn-credentials` accepts strict `{ sessionId }` and returns `{ cameraId, sessionId, expiresAtEpochSec, iceServers }` (`Cache-Control: no-store`).
  - `/ws/camera-signaling` accepts `VIEWER` `SIGNALING_AUTH` (browser `Origin` required + `wss://` enforced off-localhost), responds with `SIGNALING_AUTH_OK`, accepts `VIEWER` `SESSION_INITIATE` -> relays `SESSION_INITIATE` to `CAMERA`, and relays `WEBRTC_OFFER`, `WEBRTC_ANSWER`, `ICE_CANDIDATE`, `SESSION_RESTART`, `NEGOTIATION_FAILED`, `SESSION_TERMINATE`, `PEER_DISCONNECTED`, and `SIGNALING_DISCONNECTED`.
- **Android Peer Engine (`WebRtcNativePeerEngine.kt`, `CameraSignalingClient.kt`, `H264FrameBridge.kt`, `WebRtcMediaTransportFoundation.kt`):**
  - Gap reconciled: Phase 22.2 scaffolded `markLocalOfferCreated()`, `buildOfferJson()`, and `handleSignalingAnswer()`, yet `onSignalingEvent(SessionInitiate)` in `WebRtcNativePeerEngine.kt` previously created `PeerConnection` without invoking `createOffer`, and `CameraSignalingClient.kt` did not handle server `SIGNALING_DISCONNECTED` (`SESSION_SUPERSEDED` / close codes `4401`, `4403`, `4409`). Both were corrected cleanly so **Android `CAMERA` initiates `WEBRTC_OFFER`** upon `SESSION_INITIATE` and `SESSION_RESTART`, matching `PHASE_19_4` / `PHASE_19_5` and avoiding early-offer race conditions.
- **Frontend Auth & Module Pattern (`Frontend/js/config.js`, `Frontend/js/auth.js`, `Frontend/js/billing-api.js`):**
  - UMD modules attach to `window.*` while exporting CommonJS modules for deterministic Node unit testing.
  - `AuthService.initSession()` and `AuthService.apiRequest()` enforce cookie auth and in-memory CSRF headers without touching Web Storage for tokens.

---

## 3. Browser Receiver Architecture and Files Created / Modified

| File | Action | Purpose |
| --- | --- | --- |
| `main website/Frontend/js/camera-signaling-client.js` | Created | `/ws/camera-signaling` `v1.0` WebSocket client (`CameraSignalingSocketClient`), strict message validation/rejection, `wss://` URL derivation, immediate token wipe post-auth |
| `main website/Frontend/js/camera-webrtc-receiver.js` | Created | `CameraWebRtcReceiver` using native `RTCPeerConnection`, H.264 SDP validation & preference, candidate buffering, 7-stage frame-verified state machine, P2P vs `TURN_RELAY` stats check, autoplay handling, bounded reconnect |
| `main website/Frontend/js/camera-receiver-mount.js` | Created | Minimal isolated DOM/lifecycle controller (`mountMinimalCameraReceiver`) wiring `<video>`, user playback resume button, and `pagehide`/`beforeunload` disposal without exposing a public HTML route |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/WebRtcNativePeerEngine.kt` | Modified | Added `createAndSendOffer(handle, renegotiation)` triggered on `SessionInitiate` and `triggerIceRestart`, generation/terminal fencing in `handleSignalingAnswer`, and `SignalingDisconnected` handling |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraSignalingClient.kt` | Modified | Added `SignalingInboundEvent.SignalingDisconnected` parsing and non-reconnect guard on terminal server close codes (`4401`, `4403`, `4409`, `4500`, `SESSION_SUPERSEDED`) |
| `main website/Backend/tests/camera_browser_webrtc_receiver.test.ts` | Created | 6 write-only test suites covering browser protocol, auth/TURN validation, SDP/ICE ordering, 7-stage frame evidence, autoplay, cleanup, and isolation |
| `Android app/Android app code/android/app/src/test/kotlin/net/remotenode/fileserver/camera/WebRtcNativePeerEngineTest.kt` | Modified | Added `test12` & `test13` covering `SIGNALING_DISCONNECTED`, CAMERA-offer / VIEWER-answer coordination, H.264 guard preservation, and viewer/Storage isolation |

---

## 4. Viewer Authentication and Authorization Flow

1. `CameraWebRtcReceiver.startViewing(cameraId)` verifies active session auth via `AuthService.initSession()` (`__Host-zdex_session` cookie + in-memory `_inMemoryCsrfToken`).
2. Calls `POST /api/v1/cameras/:cameraId/view-token` with `credentials: 'include'` and `x-zdex-csrf-token` to receive `{ sessionId, viewingToken, expiresAt, signalingPath }`.
3. Calls `POST /api/v1/cameras/:cameraId/turn-credentials` with `{ sessionId }` to obtain ephemeral session-scoped `iceServers` and `expiresAtEpochSec`.
4. Schedules volatile expiry timer for `min(viewingExpiresAt, turnExpiresAtEpochSec * 1000)`.
5. Connects `CameraSignalingSocketClient` to derived `wss://.../ws/camera-signaling`, transmits `SIGNALING_AUTH` (`role: "VIEWER"`, `cameraId`, `sessionId`, `viewingToken`), and clears `_pendingViewingToken` immediately after `ws.send(...)`.
6. Never writes `cvt_` tokens, TURN passwords, or CSRF tokens to URL query parameters, browser history, `localStorage`, `sessionStorage`, analytics, or logs.

---

## 5. SDP / ICE Signaling Integration and Message Ordering

1. **Startup Sequence:** `SIGNALING_AUTH` -> `SIGNALING_AUTH_OK` (`cameraConnected` verified) -> Browser pre-creates `RTCPeerConnection` (`recvonly` H.264 preference + STUN/TURN `iceServers`) -> Browser emits `SESSION_INITIATE` -> Backend marks `CameraStreamSession` `NEGOTIATING` and notifies Android `CAMERA`.
2. **Offer/Answer Order:** Android `CAMERA` prepares `PeerConnection` (`SEND_ONLY`) -> validates & sets local SDP -> emits `WEBRTC_OFFER` -> Browser `VIEWER` validates SDP via `validateH264VideoSdp()`, applies `setRemoteDescription(offer)`, flushes pre-remote-SDP buffered ICE candidates (`max 64`), calls `createAnswer()`, validates answer SDP, calls `setLocalDescription(answer)`, and sends `WEBRTC_ANSWER` -> Android validates & sets remote answer, drains buffered ICE candidates, and updates state to `ICE_CHECKING`.
3. **Trickle & Pre-Setup ICE Candidates:** Any `ICE_CANDIDATE` received before `RTCPeerConnection` creation or before `setRemoteDescription` completes is buffered cleanly in memory (`MAX_BUFFERED_ICE_CANDIDATES = 64`) and flushed immediately once remote description succeeds.
4. **ICE / Session Restart:** `requestIceRestart()` emits `SESSION_RESTART` (only while session is unexpired and `PeerConnection` is non-terminal); Android executes `restartIce()` and generates a fresh `WEBRTC_OFFER { renegotiation: true }` without reusing failed/disposed connections. Full reconnects acquire fresh `view-token` + `turn-credentials` before creating a new `RTCPeerConnection`.

---

## 6. H.264 Negotiation Behavior and Limitations

- **Enforced Policy (`validateH264VideoSdp` & `H264SdpNegotiationGuard`):**
  - Requires active `m=video` (port > 0), `a=fingerprint:` (DTLS-SRTP mandatory), and `H264/90000`.
  - Browser transceiver prioritizes H.264 Constrained Baseline (`42e0..`) and Baseline (`4200..`) via `RTCRtpReceiver.getCapabilities('video')` / `transceiver.setCodecPreferences(...)` where supported.
  - Fails closed with `SDP_H264_PROFILE_INCOMPATIBLE` if incompatible H.264 profiles (e.g., High `6400xx`) are negotiated without Baseline fallback. Neither Android nor browser validation rules were weakened.
- **Unverified Hardware/Browser Playback Limit:** Live compatibility across physical Android MediaCodec H.264 encoders and Chrome/Firefox/Safari decoders remains **not yet runtime-verified**; `isBrowserCodecCompatibilityVerified` remains `false` and `Phase22MediaTransportGate.isPhase22Implemented` stays `false`.

---

## 7. TURN Credential Integration and Deployment Dependencies

- `validateTurnIceResponse` enforces fail-closed validation against the Phase 22.3 `/turn-credentials` response: requires matching `cameraId` and `sessionId`, future `expiresAtEpochSec`, valid `stun:`/`turn:`/`turns:` URLs, non-empty ephemeral `username`/`credential` on all TURN entries, and rejects third-party public relays (`stun.l.google.com`, `openrelay.metered.ca`, etc.).
- No hardcoded or long-lived TURN credentials exist anywhere in Frontend JS or Android assets.
- `_inspectCandidatePairStats` reads `pc.getStats()` (`transport.selectedCandidatePairId` / nominated `candidate-pair`) to report `DIRECT_P2P` vs `TURN_RELAY`.
- **Operational Dependency:** Real WAN/NAT traversal requires provisioning an external Coturn deployment (`infra/coturn/*`) and runtime `TURN_*` secrets per Phase 22.3; until provisioned, `/turn-credentials` cleanly fails closed with `503 TURN_UNAVAILABLE`.
- **Encryption Truthfulness:** DTLS-SRTP endpoint encryption between Android Camera and browser is preserved through Layer-4 Coturn UDP/TCP packet forwarding; application-layer E2EE (e.g., SFrame/MLS) is NOT claimed or implemented.

---

## 8. Actual Remote-Track / Rendering Evidence Implemented

`CameraWebRtcReceiver` distinguishes all 7 evidence stages explicitly inside `getStateSnapshot()`:
1. `authorizationObtained` (`AUTHORIZATION_OBTAINED` — `view-token` + `turn-credentials` valid)
2. `signalingAuthenticated` (`SIGNALING_AUTHENTICATED` — `SIGNALING_AUTH_OK`)
3. `peerConnectionCreated` (`PEER_CONNECTION_CREATED` — `RTCPeerConnection` created)
4. `sdpNegotiationCompleted` (`SDP_NEGOTIATION_COMPLETED` — remote offer & local answer committed and sent)
5. `iceConnectedOrCompleted` (`ICE_CONNECTED` — `iceConnectionState` `connected`/`completed` or `connectionState` `connected`)
6. `remoteTrackReceived` (`REMOTE_VIDEO_TRACK_RECEIVED` — `ontrack` fired for `video`, supports arriving before or after `<video>` attachment)
7. `remoteFramesRendered` (`REMOTE_FRAMES_RENDERED` — confirmed by `videoElement.requestVideoFrameCallback` non-zero `width`/`height` & `presentedFrames > 0`, or fallback `<video>` dimensions + advancing playback + `pc.getStats()` `inbound-rtp` `framesDecoded > 0`)

- `isStreamingRendered` evaluates to `true` **only** when `remoteFramesRendered === true`, `!autoplayBlocked`, and session is active.
- Autoplay rejection (`NotAllowedError` from `video.play()`) sets `autoplayBlocked = true` (`AUTOPLAY_BLOCKED`), retains the stream, and provides explicit user-gesture `retryPlayback()`.

---

## 9. Session Cleanup and Viewer Isolation

- Handles viewer `stop()`, `dispose()`, `mountMinimalCameraReceiver().unmount()`, `pagehide`, `beforeunload`, `SESSION_EXPIRED`, `SESSION_REVOKED`, `SESSION_TERMINATE`, `NEGOTIATION_FAILED`, permanent `PEER_DISCONNECTED`, `SIGNALING_DISCONNECTED`, and ICE/PC `failed`/`closed`.
- Sends `SESSION_TERMINATE` when signaling is open, stops remote `MediaStreamTrack`s, detaches `<video>.srcObject = null`, cancels `requestVideoFrameCallback` & timers, closes `RTCPeerConnection` and WebSocket, nulls `_iceServersVolatile` / `_sessionId`, and increments `_epoch` so late callbacks cannot touch newer sessions.
- Closing or failing one browser viewer affects only that viewer's `sessionId`; Android Camera capture, other viewers, and Storage remain isolated.

---

## 10. Security and Storage-Isolation Evidence

- Zero viewing tokens (`cvt_`), SDP blobs, ICE candidates, CSRF tokens, or TURN credentials appear in console logs, URLs, browser `history`, `localStorage`, or `sessionStorage`.
- `deriveSignalingWebSocketUrl` rejects plaintext `ws://` off-localhost and connects exclusively to `/ws/camera-signaling`.
- Forbidden binary frames and media-injection keys (`dataBase64`, `videoFrame`, `chunk`, etc.) fail closed.
- Storage `GatewayService`, `/tunnel`, `file-manager-embedded.js`, and Android `LocalServerEngine` / `RemoteNodeTunnelManager` are completely unmodified.

---

## 11. Tests Authored and Exact Deferred Execution Status

**Test Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.`

1. **`main website/Backend/tests/camera_browser_webrtc_receiver.test.ts`** (6 write-only suites):
   - Suite 1: VIEWER signaling payload builders, `wss://` URL derivation, malformed/binary/oversized/forbidden-key/wrong-camera/wrong-session rejection.
   - Suite 2: Fail-closed TURN response checks (third-party relays & expired credentials rejected) and H.264 SDP profile validation (`42e01f` pass; VP8/High profile/missing DTLS fail).
   - Suite 3: End-to-end CAMERA-offer/VIEWER-answer ordering, pre-SDP ICE buffering & flush, all 7 milestone stages before `isStreamingRendered === true`, pre-attach track binding, `TURN_RELAY` stats detection, clean teardown.
   - Suite 4: Browser `NotAllowedError` autoplay rejection handling & `retryPlayback()` resumption.
   - Suite 5: Stale callback fencing via monotonic epoch after `unmount()`.
   - Suite 6: Protocol version rejection, `SESSION_TERMINATE` credential scrub, and Web Storage / Storage non-interference.
2. **`Android app/.../WebRtcNativePeerEngineTest.kt`** (`test12` & `test13`):
   - `SIGNALING_DISCONNECTED` handling, CAMERA offer / VIEWER answer H.264 coordination, and Storage/viewer isolation.

---

## 12. Actual Implemented Capabilities vs. Runtime-Unverified or Deferred Capabilities

| Capability | Status | Details |
| --- | --- | --- |
| Browser signaling client (`/ws/camera-signaling` `v1.0`) | **Implemented (Code + Write-Only Tests)** | Fail-closed schema/size/role/origin/WSS validation |
| Browser native `RTCPeerConnection` H.264 receiver + 7-stage frame gate | **Implemented (Code + Write-Only Tests)** | Co-ordinated with Android CAMERA Offer (`SEND_ONLY` <-> `recvonly`), candidate buffering, P2P vs TURN stats, autoplay recovery |
| Minimal isolated mount controller (`camera-receiver-mount.js`) | **Implemented** | Reusable widget controller without public unauthenticated viewer HTML route |
| Cross-device Android MediaCodec <-> Chrome/Firefox/Safari WebRTC playback | **Runtime-Unverified (Deferred to Phase 28)** | `isBrowserCodecCompatibilityVerified` and `Phase22MediaTransportGate.isPhase22Implemented` remain `false` |
| Live Coturn WAN relay validation | **Infrastructure-Deferred** | Depends on external Coturn VM/TLS/secrets from Phase 22.3 |
| Full Phase 23 Camera Dashboard, SFU/LiveKit, ABR, audio, recording | **Out of Scope / Deferred** | Deferred per roadmap |
