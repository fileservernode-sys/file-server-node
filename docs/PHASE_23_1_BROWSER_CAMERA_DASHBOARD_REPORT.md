# ZDEXCLOUD — PHASE 23.1 ENGINEERING REPORT
## Browser Camera Dashboard Foundation, Entitlement Exposure, Strict CSP & Truthful Live Viewer UX

**Parent Phase:** Phase 23 — Browser Camera Dashboard & Viewer UX  
**Batch:** Phase 23.1 — First Roadmap-Defined Browser Camera Dashboard Batch  
**Prerequisites:** Phase 22.1–22.7 accepted as code-complete  
**Date:** 2026-12-03  
**Test Execution Status:** **NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28**

---

## 1. Exact Phase 23.1 Title and Authoritative Roadmap Source

No separate standalone `PHASE_23_1` specification document existed in `docs/` prior to this batch. Following the repository's authoritative roadmap and architecture documentation, the Phase 23.1 title, boundaries, dependencies, and acceptance criteria were derived directly from:

- **`docs/PHASE_19_4_CAMERA_TECHNICAL_FEASIBILITY_AUDIT_REPORT.md`** (§4.3 End-to-End WebRTC Flow, §6.2 Initial Media Topology Without SFU/LiveKit, §9.2 Browser Video Viewer Architecture, §11.1 *Phase 23: Browser Camera Dashboard*, §12.2 Video-Only V1 Scope).
- **`docs/PHASE_19_5_CAMERA_SECURITY_PRIVACY_ARCHITECTURE_REPORT.md`** (§4 Short-Lived Camera Viewing Tokens, §5–6 DTLS-SRTP End-to-End Media Security vs. SFU, §10 Threat `T9: Compromised Web Browser`, §11 *Phase 23: Browser Dashboard Security*).
- **`docs/PHASE_19_3_BATCH_3_2_SUBSCRIPTION_ENTITLEMENT_SPECIFICATION_REPORT.md`** (§10.1 Frontend Capacity Meters querying authoritative `maxCameras` bounds, §10.2 Product Isolation between Storage and Camera).
- **Phase 20 & Phase 22 Implementation Reports** (`docs/PHASE_20_2_CAMERA_BACKEND_API_FOUNDATION_REPORT.md`, `docs/PHASE_22_4_*` through `docs/PHASE_22_7_*`).

**Exact Derived Phase 23.1 Title:** *Authenticated Browser Camera Dashboard Foundation, Account Entitlement Capacity Meter, Strict Camera CSP & Truthful Single-Active WebRTC Live Player Modal*.

---

## 2. Scope and Acceptance Criteria

### Included Phase 23.1 Acceptance Criteria
1. Provide the authenticated customer Camera dashboard page (`main website/Frontend/pages/cameras.html`) matching the existing ZdexCloud dashboard shell, design tokens, and light SaaS visual language.
2. Connect exclusively to existing, authenticated Backend Camera and Device REST endpoints through `main website/Frontend/js/camera-api.js` (listing, status filters, capacity metrics, registration, settings updates, pairing challenge issuance, device association/dissociation, foreground Start/Stop control intents, and deletion with typed `<cameraName> DELETE` confirmation).
3. Reuse Phase 22 browser signaling and WebRTC transport modules (`camera-signaling-client.js`, `camera-webrtc-receiver.js`, `camera-receiver-mount.js`) inside a single-active live video player modal in `main website/Frontend/js/camera-dashboard.js`.
4. Enforce strict truthful viewer-state separation across Device Status, Signaling Status, WebRTC/ICE Path, and Rendered Video Frame Verification.
5. Enforce strict browser security boundaries (`script-src 'self'`, `frame-src 'none'`, `frame-ancestors 'none'`, `object-src 'none'`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, zero secret persistence in browser Web Storage, and zero raw challenge hash leakage).
6. Wire dashboard navigation links (`href="cameras.html"`) cleanly into existing authenticated dashboard drawers and sidebars without disturbing Storage functionality or breaking HTML invariants.

### Explicitly Deferred Out of Phase 23.1 Scope
- Simultaneous multi-tile live WebRTC grid playback or SFU/LiveKit fan-out (Phase 23.2+ / future SFU stage).
- Concurrent viewing session inspector drawer and historical `/api/v1/cameras/usage` analytics visualizations (Phase 23.2+).
- Phase 24 Mobile Camera UI, Phase 25 Customer Camera Billing Plan Seeding/Checkout, Phase 26 ZdexCloud Pro, Phase 27 Public Website/SEO, Phase 28 Consolidated Testing, and any Admin UI/API changes.

---

## 3. Frontend Architecture Audit

Inspection of `main website/Frontend/**` and `main website/Backend/**` identified the exact architecture patterns and concrete integration gaps addressed before dashboard implementation:

1. **Static Authenticated Dashboard Shell Pattern:**
   - All authenticated pages (`servers.html`, `subscription.html`, `billing.html`, `transactions.html`, `invoices.html`, `activity.html`, `notifications.html`, `settings.html`) use static HTML + CSS custom properties (`variables.css`: `#2563EB`, `#0F172A`, `#FAFAFC`, `#FFFFFF`, `Plus Jakarta Sans`, `JetBrains Mono`) + desktop `.dashboard-sidebar` + mobile `.mobile-nav-drawer` + `auth.js` session hydration + `main.js` + `notification-center.js`.
   - Note on Apache routing: `Frontend/.htaccess` already rewrites `^([a-zA-Z0-9_-]+)/?$` to `pages/$1.html`, enabling clean `/cameras` routing seamlessly alongside `/pages/cameras.html`.
   - Existing dashboard HTML invariants disallow `—` (em dashes), decorative Unicode arrows, and emojis.
2. **Audit Gaps Discovered and Resolved in Phase 23.1:**
   - **`auth.js` Strict-CSP & Route Gap:** `auth.js` omitted `cameras` from both `isProtectedPage` checks and emitted inline `onclick="this.parentElement.remove()"` inside `showSessionWarningBanner` (incompatible with strict `script-src 'self'`). Fixed by adding `currentPath.includes('cameras')` and replacing inline `onclick=` with `.zdex-session-warning-dismiss` + `addEventListener`.
   - **Backend `listCameras` Missing Device & Entitlements Data:** `CameraService.listCameras` previously omitted the linked `device` record and user camera entitlements (`maxCameras`, `liveStreamingEnabled`, `planCode`), and raw `metadata.pairingChallenge.challengeHash` was not sanitized in list/detail reads. Fixed in `camera_service.ts`.
   - **Missing Camera Dashboard CSP Headers:** `app.ts` applied strict CSP headers only to `/admin*`. Added `getCameraDashboardCspHeader` in `security.ts` and attached Camera CSP + `X-Frame-Options: DENY` + `Referrer-Policy: no-referrer` on `/cameras*` and `/api/v1/cameras*` routes.
   - **Receiver Telemetry & Pre-Auth Revocation Gap:** `camera-webrtc-receiver.js` lacked a `getMediaStats()` reader and did not expose `sessionIdToRevoke` when aborted prior to `SIGNALING_AUTH_OK`. Added `getMediaStats()` and updated `stop(reason)` return shape cleanly without altering WebRTC media security or Android transport.
   - **Button Touch-Target Audit (`components.css` `.btn-sm`):** Shared `.btn-sm` sets `min-height: 36px` in `components.css`, which would leave header/player/modal small buttons below the mandatory 44px touch target requirement. Fixed scoped inside `camera-dashboard.css` using `.camera-dashboard-page` overrides without altering unrelated dashboard pages.

---

## 4. Files Inspected, Created, and Modified

### Created Files
- `main website/Frontend/pages/cameras.html` — Authenticated Camera dashboard page with external scripts only and zero inline event attributes.
- `main website/Frontend/css/camera-dashboard.css` — Light SaaS styles extending `variables.css`, `components.css`, and `dashboard-shell.css` with scoped 44px minimum target enforcement (`.camera-dashboard-page .btn-sm`, `.drawer-close-btn`, `.mobile-menu-toggle`).
- `main website/Frontend/js/camera-api.js` — UMD client (`window.CameraAPI`) wrapping verified Camera and Device REST endpoints.
- `main website/Frontend/js/camera-dashboard.js` — UMD dashboard controller and pure state helpers (`window.ZdexCameraDashboard`).
- `main website/Backend/tests/camera_browser_dashboard.test.ts` — Write-only 7-suite verification covering HTML/CSP invariants, navigation links, backend headers, sanitization, `CameraAPI`, truthful state rules, `mountMinimalCameraReceiver` reuse, and pre-auth revocation.
- `docs/PHASE_23_1_BROWSER_CAMERA_DASHBOARD_REPORT.md` — This engineering report.

### Modified Files
- `main website/Backend/src/services/camera_service.ts` — Added `sanitizeCameraMetadataForViewer`, included `device` summary, and resolved `entitlements` inside `listCameras`.
- `main website/Backend/src/utils/security.ts` — Added exported `getCameraDashboardCspHeader(options)`.
- `main website/Backend/src/app.ts` — Attached Camera CSP, `X-Frame-Options: DENY`, and `Referrer-Policy: no-referrer` headers on `/cameras*` and `/api/v1/cameras*` in `onSend` while keeping `/admin*` unchanged.
- `main website/Frontend/js/auth.js` — Protected `cameras` pages in `isProtectedPage` and removed inline `onclick` from `showSessionWarningBanner`.
- `main website/Frontend/js/camera-webrtc-receiver.js` — Added `getMediaStats()` non-secret inbound telemetry delta computation and `sessionIdToRevoke` in `stop(reason)`.
- `main website/Backend/tests/camera_browser_webrtc_receiver.test.ts` — Added Test 9 covering `getMediaStats()` and pre-handshake `sessionIdToRevoke`.
- Navigation links (`href="cameras.html"`) inserted into both `.drawer-nav-list` and `.dashboard-sidebar` across:
  - `main website/Frontend/pages/servers.html`
  - `main website/Frontend/pages/subscription.html`
  - `main website/Frontend/pages/transactions.html`
  - `main website/Frontend/pages/invoices.html`
  - `main website/Frontend/pages/billing.html`
  - `main website/Frontend/pages/activity.html`
  - `main website/Frontend/pages/notifications.html`
  - `main website/Frontend/pages/settings.html`

---

## 5. API and Authentication Integration

- **Authentication & CSRF Reuse (`auth.js`):**
  - `camera-dashboard.js` initializes sessions via `AuthService.initSession({ requireAuth: true })`, redirecting unauthenticated browsers cleanly to `login.html`.
  - All API requests pass through `CameraAPI` resolving `overrideRequestApi || window.apiRequest || window.AuthService.apiRequest`, preserving the existing HttpOnly `__Host-zdex_session` cookie and in-memory `x-zdex-csrf-token` header flow without duplicating auth logic.
- **Verified Backend Endpoints Consumed:**
  - `GET /cameras` (`listCameras` returning `{ cameras, totalCount, page, limit, hasMore, entitlements }`)
  - `GET /cameras/:cameraId`, `GET /cameras/:cameraId/status`, `GET /cameras/:cameraId/signaling`
  - `POST /cameras` (`registerCamera`), `PATCH /cameras/:cameraId` (`updateCameraConfig` via `sanitizeConfigPatch`), `DELETE /cameras/:cameraId` (`unregisterCamera`)
  - `POST /cameras/:cameraId/start`, `POST /cameras/:cameraId/stop`
  - `POST /cameras/:cameraId/pairing-challenge`, `PUT /cameras/:cameraId/device`, `DELETE /cameras/:cameraId/device`
  - `POST /cameras/:cameraId/sessions/:sessionId/revoke`
  - `GET /devices` (`listOwnedDevices` for host device dropdowns)
  - Viewing token (`POST /cameras/:cameraId/view-token`) and TURN credentials (`POST /cameras/:cameraId/turn-credentials`) remain strictly inside `CameraWebRtcReceiver`, never cached in dashboard UI state or Web Storage.
- **Deduplication & Error Normalization:** `_inFlightMutations` deduplicates concurrent identical write mutations cleanly; `normalizeCameraError` translates structured backend/WebRTC codes (`CAMERA_SUBSCRIPTION_REQUIRED`, `MAX_CAMERAS_REACHED`, `TURN_UNAVAILABLE`, `CAMERA_SIGNALING_OFFLINE`, `VIEWER_CAPACITY_EXCEEDED`, `SESSION_EXPIRED`, `SESSION_REVOKED`, `RECONNECT_EXHAUSTED`, etc.).

---

## 6. Reuse of Phase 22 Signaling and Receiver Modules

Rather than building duplicate WebRTC or WebSocket clients, `cameras.html` and `camera-dashboard.js` reuse all three Phase 22 browser modules directly:

1. **`camera-receiver-mount.js` (`ZdexCameraReceiverMount.mountMinimalCameraReceiver`):**
   - `createMountedReceiver(cameraId, videoEl)` invokes `mountMinimalCameraReceiver({ cameraId, videoElement: videoEl, playbackButton: el('btn-player-unblock-play'), receiverOptions })` with clean fallback to direct `CameraWebRtcReceiver` construction only in stripped-down test mocks.
   - Switching streams or closing the modal stops the session FIRST (`receiver.stop(reason)`) and then calls `mounted.unmount()` so `window` (`pagehide`, `beforeunload`) and button listeners are cleanly removed on every close cycle.
2. **`camera-webrtc-receiver.js` (`CameraWebRtcReceiver`):**
   - Drives viewing authorization (`CVT`), session-bound ephemeral Coturn STUN/TURN configuration, H.264 Baseline/Constrained Baseline SDP constraints & validation, candidate buffering, bounded 6-attempt jittered reconnection, ICE restart renegotiation, `requestVideoFrameCallback` first-frame verification, and `getMediaStats()` 1-second inbound stats polling.
3. **`camera-signaling-client.js`:**
   - Used internally by `CameraWebRtcReceiver` for strict version-guarded JSON control framing (`SIGNALING_AUTH`, `SESSION_INITIATE`, `WEBRTC_OFFER`, `WEBRTC_ANSWER`, `ICE_CANDIDATE`, `SESSION_TERMINATE`, `PING`/`PONG`). Zero raw media payloads transit WebSocket signaling.

---

## 7. UI and Responsive Implementation

- **Visual Alignment:** Reuses `variables.css` palette (`#2563EB` primary blue, `#0F172A` slate navy headings, `#FAFAFC` canvas background, `#FFFFFF` elevated cards), `Plus Jakarta Sans` UI typography, `JetBrains Mono` technical readouts, and inline Lucide vector icons (`viewBox="0 0 24 24"`).
- **Responsive Grid & Live Modal:**
  - `.camera-kpi-grid` adapts cleanly (`4` -> `2` -> `1` columns), `.camera-grid` adapts (`3` -> `2` -> `1` columns), and `.camera-player-layout` places the dark 16:9 `<video>` frame alongside telemetry diagnostics (`1.65fr 1fr`, stacking below `900px`).
- **Accessibility & Touch Targets:**
  - All primary buttons, `.btn-sm` buttons inside `body.camera-dashboard-page`, header sign-out button, filter tabs, search input, card action menus, close icons, modal footer controls, and drawer toggles maintain `>= 44px` minimum target size.
- **Content Honesty:** Explicitly avoids false audio, cloud DVR/recording, motion detection, AI detection, PTZ, or silent Android background wake-on-view advertising. All HTML and UI strings contain zero emojis, zero Unicode arrows, and zero `—` em dashes.

---

## 8. Truthful Viewer-State Handling

`deriveTruthfulViewerState(camera, liveContext)` renders **four independent truth dimensions** across every camera card and inside the live player telemetry panel:

1. **Device / Control-Plane Status (`deviceDimension`):** `UNBOUND`, `STALE_HEARTBEAT`, `OFFLINE` (`Host Offline`), `ONLINE` (`Ready (Standby)`), `CONNECTING` (`Starting`), `RECONNECTING`, `ERROR` (`Host Error`), and `STREAMING` (`Capture Active`). Control-plane `STREAMING` never turns into browser `Live Video Verified`.
2. **Signaling Status (`signalingDimension`):** Tracks `IDLE`, `REQUESTING_CVT`, `AUTHORIZATION_OBTAINED`, `SIGNALING_AUTH_OK`, `RECONNECTING`, and explicit faults (`CAMERA_SIGNALING_OFFLINE`, `HOST_SIGNALING_TIMEOUT`, `SESSION_EXPIRED`, `SESSION_REVOKED`).
3. **WebRTC / ICE Transport Status (`transportDimension`):** Reflects `DIRECT_P2P`, `TURN_RELAY`, `NEGOTIATING`, `FAILED`, or `IDLE`, alongside `DTLS-SRTP Active` / `DTLS-SRTP Negotiating` / `DTLS-SRTP Pending`.
4. **Rendered Video Gate (`playbackDimension`):**
   - `LIVE_RENDERED` (`Live Video Verified`, `isLiveRendered: true`) is allowed **only when `isViewingThisCamera && snapshot.isStreamingRendered === true && snapshot.milestones.remoteFramesRendered === true`**.
   - Pre-frame stages (including `REMOTE_VIDEO_TRACK_RECEIVED` when `remoteFramesRendered === false`) display non-live awaiting states (`Waiting First Frame`), keeping the dark viewport overlay visible until actual decoded frames arrive.
   - `AUTOPLAY_BLOCKED` surfaces **Play Stream** (`retryPlayback()`), `RECONNECTING` shows live bounded ICE attempt progress, failures map cleanly to actionable error descriptions without fake video, and real inbound telemetry renders `'--'` until `getMediaStats()` supplies valid values.

---

## 9. Security and Privacy Assessment

- **Strict Camera CSP:** `getCameraDashboardCspHeader` sets `script-src 'self'`, `frame-src 'none'`, `frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `media-src 'self' blob: mediastream:`, and ZdexCloud-restricted `connect-src`. `app.ts` adds `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer` on `/cameras*` and `/api/v1/cameras*`.
- **Zero Persistent Credential Leakage:** No viewing tokens (`cvt_`), TURN HMAC credentials, CSRF tokens, or pairing tokens (`pct_`) are placed in URLs, query parameters, `localStorage`, or `sessionStorage`. Pairing challenge tokens live only in ephemeral modal state and are wiped (`scrubPairingState()`) immediately on manual clear, modal close, or page unload. Raw `pairingChallenge.challengeHash` is stripped backend-side by `sanitizeCameraMetadataForViewer`.
- **Viewer Isolation & Clean Teardown:** Only one active WebRTC receiver may run at a time; switching cameras stops the active stream first. Closing the live player modal before signaling authentication invokes `CameraAPI.revokeViewingSession(cameraId, sessionIdToRevoke)` best-effort. `pagehide`, `beforeunload`, `Escape`, and logout buttons (`#btn-logout`, `#btn-drawer-logout`) run `cleanupOnExit()` synchronously. All user/device strings are HTML-escaped via `escapeHtml` or assigned via `.textContent`.

---

## 10. Storage Isolation and Regression Assessment

- Zero edits to Storage runtime files (`gateway_service.ts`, `/tunnel` relay routes, `file-manager-embedded.js`, Android `LocalServerEngine.kt`, `RemoteNodeTunnelManager.kt`, or `RemoteNodeServerService.kt`) or Android Camera transport (`WebRtcNativePeerEngine.kt`, `CameraCaptureEngine.kt`).
- `servers.html` received only the `Cameras` sidebar and mobile drawer navigation links (`Servers & Nodes` card logic and Storage APIs remain isolated).
- Storage-only plans (`maxCameras: 0`, `liveStreamingEnabled: false`) are resolved cleanly via `EntitlementService.resolveUserEntitlements(userId).camera` and render a non-blocking entitlement notice banner on `cameras.html` linking to `subscription.html` without disrupting Storage operations.
- Regression check across all 9 dashboard HTML pages confirms zero `—` em dashes introduced, `auth.js` free of inline `onclick` attributes, and `/admin*` CSP untouched.

---

## 11. Tests Created or Updated

Under the mandatory write-only testing policy (zero test/build/type-check execution):

1. **Created `main website/Backend/tests/camera_browser_dashboard.test.ts`** (7 `node:test` suites):
   - Suite 1: Validates `cameras.html`, `camera-api.js`, `camera-dashboard.js`, `camera-dashboard.css` existence; 44px `.btn-sm` CSS rule & `camera-dashboard-page` class; `Plus Jakarta Sans` / `JetBrains Mono`; Phase 22 module script tags; zero inline `<script>`, zero `on*=` attributes, zero em dashes/Unicode arrows/emojis; honest copy (no fake audio/recording/AI/motion/PTZ claims); zero `localStorage`/`sessionStorage` usage.
   - Suite 2: Validates `href="cameras.html"` links in both mobile drawer & desktop sidebar across all 9 dashboard HTML files, zero em dashes preserved across all edited pages, and `auth.js` `cameras` protection + zero `onclick=`.
   - Suite 3: Verifies `getCameraDashboardCspHeader` output rules and Fastify `buildApp()` `inject` response headers (`Content-Security-Policy`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`) on `/api/v1/cameras` while preserving `/admin` CSP.
   - Suite 4: Verifies `CameraService.listCameras` strips raw `challengeHash`, exposes `pairingChallengeStatus`, and returns resolved `entitlements`.
   - Suite 5: Verifies `CameraAPI.sanitizeConfigPatch`, single-flight mutation deduplication, and `normalizeCameraError`.
   - Suite 6: Exhaustively validates `deriveTruthfulViewerState`, `computeDashboardSummary`, and `canAttemptLiveView` across control-plane `STREAMING`, all pre-frame WebRTC stages (including `REMOTE_VIDEO_TRACK_RECEIVED` without `remoteFramesRendered`), `LIVE_RENDERED`, `AUTOPLAY_BLOCKED`, `DIRECT_P2P` vs `TURN_RELAY`, stale heartbeats, offline hosts, and quota limits.
   - Suite 7: Simulates `createCameraDashboardController` end-to-end with mock DOM, `mountMinimalCameraReceiver` (`mountHelper`), `formatMediaStatsSummary`, pre-handshake `revokeViewingSession`, and clean `dispose()` teardown.
2. **Updated `main website/Backend/tests/camera_browser_webrtc_receiver.test.ts`** (added Test 9):
   - Verifies `CameraWebRtcReceiver.getMediaStats()` delta computation (kbps & FPS without leaking candidate IPs or `cvt_` secrets) and `stop()` exposing `sessionIdToRevoke` when aborted prior to `SIGNALING_AUTH_OK`.

---

## 12. Exact Deferred Test Execution Status

**`NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28`**

Only read-only static source inspections (`read_file` and `Select-String`) were performed. Zero unit test runners, Node test suites, browser tests, TypeScript compilers (`tsc`), linters, analyzers, Gradle tasks, or Flutter commands were executed.

---

## 13. Implemented Versus Runtime-Unverified Capabilities

| Capability | Implementation Status | Runtime Verification Status |
|---|---|---|
| Authenticated `cameras.html` & Responsive Light SaaS UI | **Code Complete** | **NOT RUN — DEFERRED TO PHASE 28** |
| Scoped 44px Minimum Interactive Target Enforcement (`.camera-dashboard-page .btn-sm`) | **Code Complete** | **NOT RUN — DEFERRED TO PHASE 28** |
| Dashboard Navigation Links Across All 8 Existing Customer Pages | **Code Complete** | **NOT RUN — DEFERRED TO PHASE 28** |
| `CameraAPI` Endpoints, Config Sanitization & Single-Flight Mutations | **Code Complete** | **NOT RUN — DEFERRED TO PHASE 28** |
| Phase 22 Reuse (`mountMinimalCameraReceiver`, `CameraWebRtcReceiver`, Signaling Client) | **Code Complete** | **NOT RUN — DEFERRED TO PHASE 28** |
| Backend `listCameras` Entitlements, Metadata Sanitization & Strict Camera CSP | **Code Complete** | **NOT RUN — DEFERRED TO PHASE 28** |
| Truthful 4-Dimension State Machine, `getMediaStats()`, Pre-Auth Session Revocation | **Code Complete** | **NOT RUN — DEFERRED TO PHASE 28** |
| Live Browser <-> Backend <-> Coturn <-> Android H.264 Stream Playback | **Wired (Protocol & UI)** | **NOT RUN — DEFERRED TO PHASE 28** |

---

## 14. Remaining Limitations and the Next Roadmap-Defined Phase 23 Batch

### Remaining Limitations
1. **Runtime Infrastructure Dependencies:** End-to-end live playback requires a running backend with `/ws/camera-signaling`, reachable ZdexCloud `coturn` STUN/TURN services for non-direct NAT traversal, and an enrolled Android host actively running ZdexCloud Camera Mode in the foreground (Android 14+ foreground-service restriction).
2. **Single-Stream Player Constraint:** Only one WebRTC live stream is active per browser tab inside the Phase 23.1 player modal; simultaneous multi-tile video grid playback is not part of Phase 23.1.
3. **Entitlement Plan Purchase Path:** Customer-facing self-serve Camera/Unified Pro SKU checkout and catalog plan seeding remain deferred to Phase 25.

### Next Roadmap Batch (`Phase 23.2`)
- **Phase 23.2 — Browser Camera Dashboard Follow-Up Batch:** Active concurrent viewer session listing and remote session revocation controls, historical usage & streaming minutes dashboard views backed by `/api/v1/cameras/usage`, enhanced camera/device onboarding & pairing guidance, and any Phase 23 multi-camera diagnostic views defined in Phase 19.4/19.5 without crossing into Phase 24 Mobile UX or Phase 25 Billing Expansion.
