# ZDEXCLOUD — PHASE 23.4 ENGINEERING REPORT
## Phase 23.4 — Browser Camera Live-View Player

**Project:** ZdexCloud Personal Cloud Platform  
**Parent Phase:** Phase 23 — ZdexCloud Camera Website Dashboard  
**Batch:** Phase 23.4 — Browser Live-View Player  
**Prerequisites:** Phases 23.1, 23.2, and 23.3 accepted  
**Date:** 2026-12-03  
**Source-Level Status:** **COMPLETE (8-State Truthful Player, Live Control-Plane Pre-Flight, Timeout/Cancellation/Capability Hardening, and Write-Only Tests Implemented)**  
**Test Execution & Runtime Certification Status:** **`NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28`**

---

## 1. Authoritative Phase 23.4 Roadmap Scope Confirmed

- **Roadmap & Architecture Sources Inspected:**
  - `docs/PHASE_19_4_CAMERA_TECHNICAL_FEASIBILITY_AUDIT_REPORT.md` (§4.3 WebRTC offer/answer/trickle ICE/restart flow, §6.2 1:1 P2P + Coturn relay topology without SFU, §9.2 Browser Video Viewer, §11.1 Browser Camera Dashboard modal architecture, §12.2 V1 video-only scope).
  - `docs/PHASE_19_5_CAMERA_SECURITY_PRIVACY_ARCHITECTURE_REPORT.md` (§3–6 ephemeral `cvt_` viewing token + DTLS-SRTP transport, §10 Threat `T9` browser security & strict CSP, §11 Browser Dashboard Security).
  - `docs/PHASE_22_4_BROWSER_WEBRTC_RECEIVER_AND_P2P_SIGNALING_REPORT.md` through `docs/PHASE_22_7_FINAL_LIVE_STREAMING_INFRASTRUCTURE_REPORT.md` (Phase 22 media/signaling/TURN contracts).
  - `docs/PHASE_23_1_BROWSER_CAMERA_DASHBOARD_REPORT.md`, `docs/PHASE_23_2_CAMERA_OVERVIEW_AND_DEVICE_LISTING_REPORT.md`, `docs/PHASE_23_3_IMPLEMENTATION_REPORT.md`, and `docs/PHASE_23_3_INDIVIDUAL_CAMERA_DETAIL_PAGE_REPORT.md`.
- **Conflict Determination:** No conflict exists between the authoritative repository roadmap and the Phase 23.4 prompt (`23.4 — Browser Live-View Player`). Scope remains strictly confined to explicit customer-initiated live playback reusing the existing Phase 22 WebRTC + `/ws/camera-signaling` architecture.

---

## 2. Existing Phase 22 Receiver and Signaling Architecture Reused

Zero parallel WebRTC stacks, custom protocols, or SFU clients were added. All live playback reuses:

1. `main website/Frontend/js/camera-signaling-client.js` (`CameraSignalingSocketClient`, `deriveSignalingWebSocketUrl`, `v1.0` JSON signaling over `/ws/camera-signaling`, `wss://` off-localhost enforcement, immediate `viewingToken` clear post-`SIGNALING_AUTH`).
2. `main website/Frontend/js/camera-webrtc-receiver.js` (`CameraWebRtcReceiver` native `RTCPeerConnection` `recvonly` H.264 Baseline / Constrained Baseline validation via `validateH264VideoSdp`, fail-closed `validateTurnIceResponse` rejecting third-party relays, candidate buffering, bounded 6-attempt reconnect, `SESSION_RESTART` ICE restart, `requestVideoFrameCallback` first-frame gate, `getMediaStats()`).
3. `main website/Frontend/js/camera-receiver-mount.js` (`mountMinimalCameraReceiver` `<video>` mount & `pagehide`/`beforeunload` cleanup).
4. `main website/Frontend/js/camera-api.js` and `main website/Frontend/js/auth.js` (`__Host-zdex_session` HttpOnly cookie, in-memory `x-zdex-csrf-token`, `AbortSignal` support).

---

## 3. Existing Player Host / Location Selected and Rationale

- **Selected Player Host (`cameras.html` `#camera-player-modal` + `camera-dashboard.js`):**
  - Inspection confirmed `#camera-player-modal` in `main website/Frontend/pages/cameras.html` was intentionally created in Phase 23.1 directly implementing `PHASE_19_4` §11.1 (`video player modal in the web frontend`).
  - Reusing and upgrading `#camera-player-modal` enforces a strict single-active browser player per tab, reuses `ZdexCameraReceiverMount` / `CameraWebRtcReceiver`, and preserves all Phase 23.1–23.2 integration contracts.
- **Detail Page (`camera-details.html`) Decision — Clean Navigation Link Instead of Second Player:**
  - Under `PHASE_19_4` §11.1 and `PHASE_23_3_INDIVIDUAL_CAMERA_DETAIL_PAGE_REPORT.md`, `camera-details.html` remains the fast read-only camera/device inspection page and links directly into the canonical single player page via `#detail-open-live-link` (`cameras.html?cameraId=<encodedId>`).
  - When `cameras.html?cameraId=<id>` loads, `selectFocusedCameraFromSearch` highlights the chosen camera card (`camera-card--selected` + `.camera-focus-banner`) **without auto-starting playback** — the customer must explicitly click `View Live Stream` or `Start Viewing`.

---

## 4. Files Inspected, Created, and Modified

### Inspected (Read-Only)
- `docs/PHASE_19_4_CAMERA_TECHNICAL_FEASIBILITY_AUDIT_REPORT.md`, `PHASE_19_5_CAMERA_SECURITY_PRIVACY_ARCHITECTURE_REPORT.md`, `PHASE_22_4_BROWSER_WEBRTC_RECEIVER_AND_P2P_SIGNALING_REPORT.md`, `PHASE_23_1_BROWSER_CAMERA_DASHBOARD_REPORT.md`, `PHASE_23_3_IMPLEMENTATION_REPORT.md`, `PHASE_23_3_INDIVIDUAL_CAMERA_DETAIL_PAGE_REPORT.md`
- `main website/Frontend/pages/cameras.html`, `camera-details.html`
- `main website/Frontend/js/camera-dashboard.js`, `camera-details.js`, `camera-api.js`, `camera-receiver-mount.js`, `camera-signaling-client.js`, `camera-webrtc-receiver.js`, `auth.js`
- `main website/Frontend/css/camera-dashboard.css`
- `main website/Backend/src/routes/camera.ts`, `src/services/camera_service.ts`, `src/services/camera_signaling_service.ts`, `src/utils/security.ts`
- `main website/Backend/tests/camera_browser_webrtc_receiver.test.ts`, `camera_browser_dashboard.test.ts`

### Created
- `main website/Backend/tests/camera_browser_live_view_player.test.ts` — Write-only 7-suite verification covering no-auto-start behavior, pre-flight blocking of offline/unentitled/disconnected cameras before `view-token`, all 8 truthful player states, receiver timeouts & capability checks, single-active switching & `Stop -> Ended -> Start` idempotency, stale callback/pre-flight race cancellation, autoplay recovery, logout/expiry teardown, strict Camera CSP invariants, and Phase 23.1–23.3 / Storage preservation.
- `docs/PHASE_23_4_BROWSER_CAMERA_LIVE_VIEW_PLAYER_REPORT.md` — This engineering report.

### Modified
- `main website/Frontend/js/auth.js` — Dispatched `zdex:auth-session-ended` custom event inside both `'CUSTOMER_LOGGED_OUT'` BroadcastChannel handling and `handleSessionExpired` so active WebRTC players tear down synchronously before navigation.
- `main website/Frontend/js/camera-webrtc-receiver.js` — Added `ReceiverStage.PREPARING`, `checkBrowserMediaSupport()`, `AbortSignal` pass-through in `_requestApi`, `onOrphanedSessionCreated` callback when `stop()`/epoch replacement races `POST /view-token`, and `.unref()`-safe stage timeout guards (`HOST_SIGNALING_TIMEOUT` 15s, `HOST_SDP_TIMEOUT` 15s, `HOST_NO_MEDIA_RECEIVED` 20s) cleared deterministically on milestones and teardown.
- `main website/Frontend/pages/cameras.html` — Added explicit `#btn-player-start` (`Start Viewing`) control alongside existing `#btn-player-stop` (`Stop Viewing`), `#btn-player-retry`, `#btn-player-unblock-play`, `#btn-player-reconnect`, and `#btn-player-fullscreen`.
- `main website/Frontend/css/camera-dashboard.css` — Added `.camera-card--selected`, `.camera-focus-banner`, and 44px minimum target overrides for `#btn-player-start`, `#btn-player-stop`, `#btn-player-retry`, `#btn-player-unblock-play`, and `.camera-player-controls .btn`.
- `main website/Frontend/js/camera-dashboard.js` — Upgraded `deriveTruthfulViewerState` to the complete 8-state machine (`PLAYER_STATES`), added `selectFocusedCameraFromSearch`, wired live control-plane pre-flight (`/cameras/:cameraId`, `/status`, `/signaling`) ahead of `/view-token` when available, added `liveViewerOpGen` + `preFlightAbortController` fencing, distinguished `#btn-player-stop` (`Ended` + `Start Viewing` available) from `#btn-close-player-modal`, fixed `localhost` API base alignment, and wired `zdex:auth-session-ended` synchronous player teardown.
- `main website/Frontend/pages/camera-details.html` & `main website/Frontend/js/camera-details.js` — Updated `#detail-open-live-link` (`Open Live View on Cameras`) to target `cameras.html?cameraId=<encodedId>` without embedding a second `<video>` player or auto-starting streams.

---

## 5. API, Token, TURN, and Signaling Integration Details

1. **Pre-Flight Readiness Check (Customer Gesture Required):**
   - Clicking `View Live Stream` (card CTA) or `Start Viewing` opens `#camera-player-modal` in **`Preparing`** state and executes live pre-flight verification across `GET /api/v1/cameras/:cameraId`, `GET /api/v1/cameras/:cameraId/status`, and `GET /api/v1/cameras/:cameraId/signaling` (skipped only when legacy stripped test mocks omit those read methods).
   - If the camera is offline, stale-heartbeat, credential-revoked, not entitled, unowned (`404`/`403`), session-expired (`401`), or signaling host disconnected (`signaling.cameraConnected === false`), the player stops cleanly in **`Failed`** without minting viewing tokens or TURN credentials.
2. **Authoritative Media Session Setup (`CameraWebRtcReceiver`):**
   - `POST /api/v1/cameras/:cameraId/view-token` (ephemeral `cvt_` viewing token + `sessionId`) -> `POST /api/v1/cameras/:cameraId/turn-credentials` (`{ sessionId }`, short-lived HMAC STUN/TURN `iceServers`) -> `/ws/camera-signaling` (`SIGNALING_AUTH` -> `SIGNALING_AUTH_OK` -> `SESSION_INITIATE` -> `WEBRTC_OFFER` -> `WEBRTC_ANSWER` -> trickle `ICE_CANDIDATE`).
   - All requests use cookie auth (`__Host-zdex_session`) and in-memory `x-zdex-csrf-token`; secrets reside exclusively in transient JS instance memory and are nulled on close/abort.

---

## 6. Player State Machine and Rendered-Frame Verification Mechanism

`deriveTruthfulViewerState` maps backend/receiver telemetry strictly into 8 mutually understandable `PLAYER_STATES` without fabricating FPS, codec, or bitrate metrics:

| Player State (`playerState`) | Condition & Truth Boundary | Live Video Gate |
|---|---|---|
| **Idle** (`IDLE`) | `!isViewingThisCamera` (no viewing session requested) | `false` |
| **Preparing** (`PREPARING`) | Pre-flight status/signaling checks or `view-token` + `turn-credentials` setup in progress | `false` |
| **Connecting** (`CONNECTING`) | `AUTHORIZATION_OBTAINED`, `SIGNALING_AUTHENTICATED`, `PEER_CONNECTION_CREATED`, or `SDP_NEGOTIATION_COMPLETED` | `false` |
| **Waiting for video** (`WAITING_FOR_VIDEO`) | `ICE_CONNECTED` or `REMOTE_VIDEO_TRACK_RECEIVED` without confirmed decoded frames yet (also surfaces `AUTOPLAY_BLOCKED` for user play click) | `false` |
| **Live** (`LIVE` / `LIVE_RENDERED`) | **Strictly gated on `snapshot.isStreamingRendered === true && milestones.remoteFramesRendered === true`** | **`true`** |
| **Reconnecting** (`RECONNECTING`) | Transient WebSocket/ICE interruption or `SESSION_RESTART` backoff recovery (`<= 6` attempts) | `false` |
| **Failed** (`FAILED`) | Capability failure, auth/entitlement denial, offline/disconnected signaling, timeouts (`HOST_SIGNALING_TIMEOUT`, `HOST_SDP_TIMEOUT`, `HOST_NO_MEDIA_RECEIVED`), ICE/SDP error, or exhausted retries | `false` |
| **Ended** (`ENDED`) | User clicked `Stop Viewing` (`viewer_clicked_stop`) or remote `SESSION_TERMINATE` / clean `CLOSED`; offers `Start Viewing` to restart | `false` |

Frame confirmation reuses `CameraWebRtcReceiver._startFrameVerification` (`video.requestVideoFrameCallback` requiring non-zero `width`/`height` and `presentedFrames > 0`, or fallback `<video>` dimensions + advancing playback + `pc.getStats()` `inbound-rtp` `framesDecoded > 0`). Real stats render `'--'` whenever unavailable.

---

## 7. Start, Stop, Teardown, and Stale-Generation Protections

- **One Active Player & Generation Fencing:** `openLiveViewer` increments `state.liveViewerOpGen`, aborts any in-flight pre-flight requests (`state.preFlightAbortController`), invokes `await stopActiveStream('switch_camera', { skipGenBump: true })`, and verifies `myOpGen === state.liveViewerOpGen && !state.disposed && state.activeCameraId === cameraId` after every await. Inside `buildReceiverOptions`, `onStateChange` discards events from stale generations.
- **Pre-Token Cancellation Orphan Cleanup:** Aborting/stopping inside `CameraWebRtcReceiver` aborts `this._requestAbortController`, bumps `this._epoch`, and if `POST /view-token` resolves late for a cancelled epoch, invokes `onOrphanedSessionCreated(cameraId, sessionId)` -> best-effort `CameraAPI.revokeViewingSession`.
- **Clean Stop / Close / Exit Teardown:** `stopActiveStream` pauses `<video>`, sets `srcObject = null`, calls `receiver.stop(reason)` (sending `SESSION_TERMINATE` when WS is open or calling HTTP `revokeViewingSession` when terminated pre-auth), unmounts `ZdexCameraReceiverMount`, clears stats/phase timers, and nulls ICE/session state. `cleanupOnExit` and `zdex:auth-session-ended` execute teardown across `pagehide`, `beforeunload`, logout buttons, and `BroadcastChannel` logout / `401` expiry.

---

## 8. CSP, Authentication, Authorization, and Secret-Handling Safeguards

- **Camera CSP (`security.ts` + `app.ts`):** Unchanged and fail-closed (`script-src 'self'`, `media-src 'self' blob: mediastream:`, `frame-src 'none'`, `frame-ancestors 'none'`, `object-src 'none'`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, HTTPS + WSS ZdexCloud `connect-src` with zero wildcards).
- **Zero Static/Storage Violations (Verified Read-Only Post-Edit):** PowerShell `.NET regex` verification across `cameras.html`, `camera-details.html`, `camera-dashboard.js`, `camera-details.js`, `camera-webrtc-receiver.js`, and `camera-dashboard.css` confirmed zero em dashes, zero Unicode arrows, zero inline `<script>` / `on*=` attributes in HTML, and zero runtime `localStorage`/`sessionStorage` calls (`camera-webrtc-receiver.js` line 11 only mentions them inside a header security policy comment).
- **Anti-Enumeration & Zero Secret Exposure:** Customer errors map into sanitized UX messages without exposing internal signaling URLs, `cvt_` tokens, `pct_` challenges, raw `installationId`, TURN HMAC credentials, or cross-account camera existence.

---

## 9. Browser Autoplay and Compatibility Handling

- Explicit user clicks (`View Live Stream` / `Start Viewing` / `Retry Viewing`) trigger playback as direct user gestures.
- If the browser still throws `NotAllowedError`, `CameraWebRtcReceiver` enters `AUTOPLAY_BLOCKED`, clears the no-frame timeout until user action resumes playback, exposes `#btn-player-unblock-play` (`Play Stream`), and resumes frame timeout monitoring cleanly upon `retryPlayback()`.
- `checkBrowserMediaSupport()` fails fast with `WEBRTC_UNSUPPORTED` when `RTCPeerConnection` or `WebSocket` is absent before issuing server tokens.

---

## 10. Tests Created or Updated

- **Created:** [camera_browser_live_view_player.test.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/tests/camera_browser_live_view_player.test.ts) (7 `node:test` suites covering no-auto-start, live pre-flight fail-closed behavior before token/TURN minting, all 8 player states, receiver timeouts (`HOST_SIGNALING_TIMEOUT`, `HOST_NO_MEDIA_RECEIVED`) & `checkBrowserMediaSupport`, single-active switching / `Stop -> Ended -> Start` / auth-expiry teardown, static CSP/storage invariants + Fastify `inject`, and stale-callback isolation + `AUTOPLAY_BLOCKED` recovery).

---

## 11. Exact Deferred Test Status

**Mandatory Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28`

Only read-only file inspections and non-executing PowerShell static string/regex checks were performed. Zero Node tests, browser automation, `tsc` builds, linters, analyzers, Gradle commands, or Flutter commands were executed.

---

## 12. Known Limitations and Phase 28 Runtime Verification Requirements

1. **Browser, Hardware Encoder, Network, and Coturn Runtime Verification Pending:** Real Chrome/Firefox/Safari `RTCPeerConnection` H.264 Constrained Baseline decoding, Android MediaCodec stream startup, live `wss://` `/ws/camera-signaling` relay latency, browser autoplay edge cases across Safari/iOS/Desktop Chrome, and Coturn ephemeral HMAC ICE traversal cannot be certified from static inspection and require live runtime verification in Phase 28.
2. **Real Signaling Pre-Flight Process Locality:** `GET /api/v1/cameras/:cameraId/signaling` inspects the active API process's in-memory `defaultCameraSignalingService` map (single API node / current deployment topology).

---

## 13. Confirmation: Phases 23.1–23.3 and Storage Preserved

- Preserved Phases 23.1–23.3 completely (`cameras.html` KPI cards, overview grid, device listing `#camera-devices-section`, diagnostics `#camera-diagnostics-section`, sessions `#camera-sessions-section`, usage `#camera-usage-section`, onboarding modal, modals/actions, and `camera-details.html` detail inspection).
- Preserved Storage routes, `gateway_service.ts`, `/tunnel`, `servers.html`, `server-discovery.js`, `file-manager-embedded.js`, and Android Storage services with zero edits.

---

## 14. Confirmation: Phases 23.5–23.11 and Phase 24+ Not Implemented

Confirmed zero implementation of Phase 23.5 automated continuous connection/availability polling infrastructure, Phase 23.6 remote start/stop detail workflows, Phase 23.7 multi-camera management, Phase 23.8 config editing, Phase 23.9 session revocation UI, Phase 23.10 dashboard-wide responsive redesign, Phase 23.11 certification, Phase 24 recording/motion/SFU/LiveKit, or Phase 25+ billing/admin/Pro features.
