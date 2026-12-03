# ZDEXCLOUD — PHASE 23.2 ENGINEERING REPORT
## Active Viewer Sessions, Remote Revocation, Historical Usage Analytics, Camera Onboarding & Multi-Camera Diagnostics

**Parent Phase:** Phase 23 — Browser Camera Dashboard & Viewer UX  
**Batch:** Phase 23.2 — Active Viewer Sessions, Usage Analytics & Camera Onboarding  
**Prerequisites:** Phase 23.1 accepted as code-complete  
**Date:** 2026-12-03  
**Test Execution Status:** **NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28**

---

## 1. Exact Phase 23.2 Title and Authoritative Roadmap Sources

The Phase 23.2 scope, title, requirements, and boundaries were derived directly from the repository architecture reports and Phase 23.1 handoff specification:

- **`docs/PHASE_23_1_BROWSER_CAMERA_DASHBOARD_REPORT.md`** (§2 Deferred Phase 23.2+ Boundaries and §14 Next Roadmap Batch `Phase 23.2`: concurrent viewer session listing and remote revocation controls, historical usage analytics backed by `/api/v1/cameras/usage`, pairing/onboarding polish, and Phase 23 multi-camera diagnostics).
- **`docs/PHASE_19_4_CAMERA_TECHNICAL_FEASIBILITY_AUDIT_REPORT.md`** (§9.2 Component Responsibilities & Boundaries, §11.1 *Phase 23: Browser Camera Dashboard* status indicators, multi-camera diagnostics, statistics).
- **`docs/PHASE_19_5_CAMERA_SECURITY_PRIVACY_ARCHITECTURE_REPORT.md`** (§4 CVT & `CameraStreamSession` Security, §10 T9–T12 browser isolation, session revocation, audit redaction, §11 Phase 23 security).
- **`docs/PHASE_20_2_CAMERA_BACKEND_API_FOUNDATION_REPORT.md`** (§4.10 Usage Reporting over `CameraUsageRecord`, §4 Viewer Token & Session Tracking foundation).

**Exact Phase 23.2 Title:** *Active Viewer Sessions, Idempotent Remote Session Revocation, Historical Camera Usage Analytics, Guided Camera/Android Onboarding & Non-Secret Multi-Camera Diagnostics*.

---

## 2. Scope and Acceptance Criteria

### Accepted Phase 23.2 Deliverables
1. **Customer-Facing Active & Historical Viewer Session Listing:** Authenticated session inspection (`GET /api/v1/cameras/sessions` and `GET /api/v1/cameras/:cameraId/sessions`) exposing strictly non-secret metadata, distinguishing `ACTIVE_SIGNALING_CONNECTED`, `NEGOTIATING_SIGNALING_CONNECTED`, `PENDING_OR_DISCONNECTED`, `EXPIRED`, `REVOKED`, and `DISCONNECTED` without confusing a DB record alone with a live rendering browser.
2. **Safe Idempotent Remote Session Revocation:** Explicit confirmation workflow backed by `POST /api/v1/cameras/:cameraId/sessions/:sessionId/revoke`, deduplicating concurrent requests, preserving historical terminal states (`REVOKED`/`ENDED`/`TIMED_OUT`/`FAILED`), updating UI only after backend confirmation, and severing only the target viewer socket without halting Camera capture or other viewers.
3. **Historical Usage & Streaming Minutes (`GET /api/v1/cameras/usage` and `/api/v1/cameras/:cameraId/usage`):** Full dashboard filtering by camera, category, and UTC date/window presets displaying strictly persisted `CameraUsageRecord` values (`STREAMING_SECONDS` -> minutes, `ACTIVE_CAMERA_HOURS`, `TURN_RELAY_BYTES`, `STREAM_SESSION_COUNT`), explicitly distinguishing unpopulated telemetry (`Not Metered`) from verified zero usage without fabricating streaming minutes.
4. **Guided Camera & Android Onboarding Improvements:** Interactive 4-step Setup Guide modal (`#camera-onboarding-modal`), empty-state Setup Guide trigger, pending challenge expiry feedback inside `#camera-pairing-modal`, and explicit error recovery explanations for expired challenges, single-use consumed tokens, revoked device credentials, ownership conflicts, and Android 14+ foreground activation rules.
5. **Multi-Camera Health & Signaling Diagnostics:** Non-secret diagnostic cards backed solely by existing `GET /cameras/:id/status` and `GET /cameras/:id/signaling` endpoints separating host heartbeat health, WebSocket signaling attachment, viewer slot occupancy, pending control commands, and H.264 video-only codec metadata.

### Explicitly Out of Scope
- Phase 23.3+ or simultaneous multi-tile live WebRTC grid playback / SFU (Phase 24+).
- Phase 24 local/cloud recording pipelines or motion/AI analytics.
- Phase 25 billing SKU creation, checkout flows, or new commercial entitlement rules.
- Phase 26 ZdexCloud Pro, Phase 27 public website/SEO, Phase 28 consolidated test execution, and all admin APIs/UI.

---

## 3. API and Data-Schema Audit

Direct inspection of `routes/camera.ts`, `camera_service.ts`, `camera_signaling_service.ts`, `camera_device_identity_service.ts`, `routes/device.ts`, and `prisma/schema.prisma` surfaced three critical findings:

1. **Missing Customer Session-Listing Endpoints:**
   - Prior to Phase 23.2, `routes/camera.ts` exposed `POST /cameras/:cameraId/sessions/:sessionId/revoke` and `GET /cameras/:cameraId/status` (aggregate `activeViewerCount`), but had **no customer `GET /cameras/sessions` or `GET /cameras/:cameraId/sessions` endpoint** (only admin read-only routes existed under `/api/v1/admin/cameras`).
   - Implemented cleanly in `CameraService.listViewingSessions` and registered in `routes/camera.ts` (`/cameras/sessions` strictly ahead of `/cameras/:cameraId` to prevent path collisions).
2. **`CameraService.revokeViewingSession` Overwrote Already-Terminal States:**
   - Previously, calling `revokeViewingSession` on an already `ENDED` or expired session updated `status` to `REVOKED` and overwrote `endedAt`.
   - Refined inside `camera_service.ts` to preserve `REVOKED` idempotently (`alreadyRevoked: true`), preserve `ENDED`/`FAILED`/`TIMED_OUT` history (`alreadyEnded: true`), and promote expired-but-unreconciled sessions cleanly to `TIMED_OUT` instead of falsifying revocation history.
3. **`CameraUsageRecord` Read-Only Foundation & Usage Metering Gap (`GET /api/v1/cameras/usage`):**
   - `prisma.cameraUsageRecord` defines `category` (`STREAMING_SECONDS`, `ACTIVE_CAMERA_HOURS`, `TURN_RELAY_BYTES`, `STREAM_SESSION_COUNT`), `quantity` (`BigInt`), `unit`, `periodStart`, and `periodEnd`.
   - Static inspection across all backend services confirmed **no background metering writer currently creates automatic `CameraUsageRecord` rows when WebRTC sessions run or end**. Furthermore, `GET /cameras/usage` `usageQuerySchema` lacked `cameraId` query filtering (scoping requires `GET /cameras/:cameraId/usage`), and bare `YYYY-MM-DD` `to` dates parsed to `00:00:00.000Z` midnight instead of inclusive end-of-day.
   - Kept usage semantics strictly honest without inventing billing rules or fabricating streaming minutes from signaling wall-clock timestamps: enriched `CameraService.getUsageRecords` safely with `YYYY-MM-DDT23:59:59.999Z` inclusive `to` handling, `cameraName` lookup, category totals summary, and explicit `meteringAvailable` + `meteringNotice` disclosure.

---

## 4. Files Inspected, Created, and Modified

### Created Files
- `main website/Backend/tests/camera_dashboard_sessions_usage_onboarding.test.ts` — Write-only 6-suite verification covering customer session listing, idempotent/truthful revocation, usage date bounds/honesty, route order & CSP regression, `CameraAPI`, pure Phase 23.2 state functions, and controller flows.
- `docs/PHASE_23_2_ACTIVE_VIEWER_SESSIONS_USAGE_AND_ONBOARDING_REPORT.md` — This engineering report.

### Modified Files
- `main website/Backend/src/services/camera_signaling_service.ts` — Added read-only non-secret `getViewerSessionRuntimeState(sessionId)`.
- `main website/Backend/src/services/camera_service.ts` — Added `ListViewingSessionsQuery` and `listViewingSessions`, hardened `revokeViewingSession` terminal-state preservation, and enhanced `getUsageRecords` with inclusive `YYYY-MM-DD` `to` UTC boundary normalization, `cameraName`, category `summary`, `meteringAvailable`, and `meteringNotice`.
- `main website/Backend/src/routes/camera.ts` — Imported `CameraStreamSessionStatus`, added `listSessionsQuerySchema`, registered `GET /cameras/sessions` before `/cameras/:cameraId`, and registered `GET /cameras/:cameraId/sessions`.
- `main website/Frontend/js/camera-api.js` — Added `listViewingSessions`, `getUsageRecords`, single-flight deduplication (`deduplicate = true`) on `revokeViewingSession`, and normalized error messages (`INVALID_PAIRING_TOKEN`, `PAIRING_TOKEN_EXPIRED`, `FORBIDDEN`).
- `main website/Frontend/css/camera-dashboard.css` — Added responsive panel/table/badge/KPI/diagnostic/onboarding/pagination styles inheriting `variables.css` tokens and 44px touch target rules.
- `main website/Frontend/pages/cameras.html` — Added Setup Guide button, Multi-Camera Health & Signaling Diagnostics section, Active & Recent Viewer Sessions table + filters, Historical Usage & Streaming Minutes section, Modal 6 (Remote Session Revocation Confirmation), Modal 7 (Onboarding & Foreground Guide), and inline pairing status/error elements in Modal 4.
- `main website/Frontend/js/camera-dashboard.js` — Added `classifySessionTruthfulState`, `computeUsagePresentation`, `summarizeCameraDiagnostics`, pairing countdown/error clarity, session/usage/diagnostic state management & renderers, confirmation revocation handler, and non-disruptive polling.

---

## 5. Active Viewer-Session Implementation

- **Endpoint Routing & Projection (`camera.ts` & `camera_service.ts`):**
  - `GET /api/v1/cameras/sessions` supports `cameraId`, `status` (`CameraStreamSessionStatus`), `includeInactive` (`'true'|'false'`), `page`, and `limit` (`1..50`). `GET /api/v1/cameras/:cameraId/sessions` enforces per-camera ownership first (`404 NotFoundError` if unowned).
  - Queries use an explicit Prisma `select` excluding `sessionTokenHash`, raw `metadata`, and `viewerUserId`. Each session exposes `{ sessionId, sessionRef, cameraId, cameraName, cameraStatus, dbStatus, effectiveState, signalingConnected, signalingConnectedAt, signalingLastHeartbeatAt, transportType, protocol, startedAt, endedAt, expiresAt, durationSeconds, terminationReason, isExpired, isRevocable, createdAt, updatedAt }`.
- **Anti-Inference UI Separation (`classifySessionTruthfulState` & `#camera-sessions-section`):**
  - Summary counters explicitly contrast `Active DB Records` vs `Live Signaling Attached`. A DB `ACTIVE` session lacking an attached socket displays `'Authorized (No Live Socket)'` (`PENDING_OR_DISCONNECTED`), never faking live playback.
  - Background session refreshes run silently (`refreshSessions(true)`) without stopping, detaching, or mutating the active WebRTC player (`state.activeReceiver`).

---

## 6. Revocation Implementation and Authorization Handling

- **Backend Ownership & Isolation (`CameraService.revokeViewingSession`):**
  - Accepts calls only if `session.viewerUserId === userId || session.cameraInstance?.userId === userId` (and matching `expectedCameraId`), otherwise failing closed with `404 NotFoundError`.
  - Preserves terminal states truthfully (`REVOKED` -> `{ alreadyRevoked: true }`, `ENDED`/`FAILED`/`TIMED_OUT` -> `{ alreadyEnded: true }`), marks expired unexpired rows `TIMED_OUT`, and transitions active unexpired rows to `REVOKED`, calling `CameraLifecycleService.reconcileCameraStreamingStateWithTx` (`STREAMING -> ONLINE`, never `OFFLINE`) and `defaultCameraSignalingService.notifySessionRevoked` (closes only that viewer WebSocket with code `4403`, leaving host Android signaling and unrelated viewers intact).
- **Frontend Revocation Flow:**
  - Clicking **Revoke** on a revocable row opens Modal 6 (`#camera-revoke-session-modal`) showing non-secret session metadata and an explanation of viewer-scoped impact.
  - Concurrent duplicate clicks are prevented by BOTH `state.revokingSessionId` button disabling in `camera-dashboard.js` AND `deduplicate = true` single-flight promise caching in `CameraAPI.revokeViewingSession`.
  - Sessions table, counts, and camera summary update **only after** backend HTTP confirmation.

---

## 7. Usage Analytics and Metric Definitions

- **Backend & Frontend Integration (`GET /api/v1/cameras/usage`, `GET /api/v1/cameras/:cameraId/usage`):**
  - Account-wide queries route to `/cameras/usage`; per-camera queries route cleanly to `/cameras/:cameraId/usage`.
  - Supported filters: Camera Scope, Metric Category (`ALL`, `STREAMING_SECONDS`, `ACTIVE_CAMERA_HOURS`, `TURN_RELAY_BYTES`, `STREAM_SESSION_COUNT`), Measurement Window presets (`Last 30 Days`, `Last 7 Days`, `All Recorded Time`, or `Custom UTC Date Range`), and pagination (`Previous` / `Next`).
- **Metric Truthfulness & Documented Backend Gap (`computeUsagePresentation`):**
  - All totals sum strictly persisted `CameraUsageRecord` rows within the explicitly labeled UTC period (`periodFilter.from` to `periodFilter.to`, `timezone: 'UTC'`).
  - `STREAMING_SECONDS` totals convert cleanly to `min` (`Math.round((seconds / 60) * 100) / 100`).
  - When zero rows exist for a category or period (`meteringAvailable === false`), KPI cards display **`Not Metered`** (with helper explanation) rather than `'0'`; explicit zero (`"0"` quantity in a persisted row) displays `'0 min'`.
  - **Documented Gap:** No backend worker currently converts completed WebRTC playback into `CameraUsageRecord` rows automatically; dashboard banners surface this directly so users never mistake unpopulated metering or signaling lease windows for metered video duration.

---

## 8. Camera/Device Onboarding Improvements

- Reviewed `CameraDeviceIdentityService` (`associateCameraWithDevice`, `dissociateCameraFromDevice`, `createPairingChallenge`, `consumePairingChallenge`) and `routes/device.ts` (`GET /devices`, credential revocation handling).
- Added:
  - **4-Step Interactive Onboarding Guide (`#camera-onboarding-modal`):** Step 1 (Register Camera slot), Step 2 (Bind enrolled owned Android device or generate single-use 10-minute `pct_` pairing challenge consumed by Android `/cameras/pair-device`), Step 3 (Launch ZdexCloud Android in the **foreground** and start Camera Mode, explaining Android 14+ foreground-service restriction and OS green camera indicator), and Step 4 (Verify readiness & live frame-verified WebRTC playback).
  - **Troubleshooting Reference & Ephemeral Challenge State:** Clear error handling for expired tokens (`PAIRING_TOKEN_EXPIRED`, with countdown reaching expiry message), single-use invalid/consumed tokens (`INVALID_PAIRING_TOKEN`), revoked device credentials (`DEVICE_REVOKED`), and cross-account ownership conflicts. Tokens stay strictly in-memory inside `state.pairingState` and are wiped via `scrubPairingState()`.

---

## 9. Multi-Camera Diagnostic Capabilities

- **`summarizeCameraDiagnostics` & `#camera-diagnostics-grid`:**
  - Queries existing authenticated endpoints (`GET /api/v1/cameras/:cameraId/status` and `GET /api/v1/cameras/:cameraId/signaling`) on load and explicit **Run Diagnostics** trigger without creating a new diagnostics backend subsystem or touching active WebRTC connections.
  - Displays four distinct non-secret diagnostic dimensions per camera:
    1. **Host / Device Health:** `ONLINE`/`STREAMING`/`OFFLINE`/`ERROR`/`Heartbeat Stale`/`Unbound`, heartbeat recency, pending/resolved control commands.
    2. **Signaling Channel:** Host WebSocket connectivity (`Host WS Attached` vs `Host WS Disconnected`).
    3. **Viewer Occupancy:** Live WebSocket slots (`activeViewerConnections / maxViewersPerCamera`) alongside DB `activeViewerCount`.
    4. **Media Contract:** `H264 | Video Only | DTLS_SRTP_TRANSPORT`.
  - Zero IPs, candidate addresses, SDPs, TURN passwords, or viewing tokens are requested or shown.

---

## 10. Security and Privacy Assessment

- **Strict Camera CSP Preserved:** Zero inline `<script>` elements, zero `on*=` attributes, `script-src 'self'`, `frame-src 'none'`, `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`.
- **Fail-Closed Ownership & Redaction:** Customer session and usage endpoints verify ownership on every query (`404 NotFoundError` anti-enumeration), strip `sessionTokenHash` and raw `metadata`, mask raw session IDs (`sessionRef`) in UI readouts, and pass all server/user strings through `escapeHtml` or `.textContent`.
- **Zero Web Storage Secrets:** Static checks verified zero occurrences of `localStorage` or `sessionStorage` across Phase 23 Frontend Camera modules (`camera-api.js`, `camera-dashboard.js`) and zero pairing/viewing tokens in URLs.

---

## 11. Storage Isolation and Regression Assessment

- **Storage Subsystem Unmodified:** Zero edits to `gateway_service.ts`, `/tunnel` WebSocket gateway routing, `file-manager-embedded.js`, Android Kotlin `LocalServerEngine.kt` / `RemoteNodeTunnelManager.kt` / `RemoteNodeServerService.kt`, or Storage dashboard cards.
- **Android & Billing Unmodified:** Zero edits to Android Camera capture/WebRTC transport or Phase 25 billing checkout/catalog code.
- **Backward Compatibility Preserved:** `revokeViewingSession` retains `{ success, sessionId }` compatibility; `getUsageRecords` preserves `{ usageRecords, totalCount, page, limit }`; Phase 23.1 `createCameraDashboardController` guards optional Phase 23.2 API methods cleanly when stripped-down mocks are injected. Static checks confirm zero em dashes (`\u2014`) across updated HTML/JS/CSS files.

---

## 12. Tests Created or Updated

- **Created [camera_dashboard_sessions_usage_onboarding.test.ts](file:///d:/YOUM%20PATEL/Desktop/Projects/File%20Server%20Project/main%20website/Backend/tests/camera_dashboard_sessions_usage_onboarding.test.ts)** (6 suites using `node:test` + `node:assert/strict`):
  - **Suite 1:** Verifies `CameraService.listViewingSessions` ownership `404` checks, strict Prisma `select` exclusion of `sessionTokenHash`/`metadata`/`viewerUserId`, and non-conflation of DB `ACTIVE` vs live signaling WS state (`PENDING_OR_DISCONNECTED` vs `ACTIVE_SIGNALING_CONNECTED` vs `EXPIRED`).
  - **Suite 2:** Verifies `CameraService.revokeViewingSession` anti-enumeration `404`, idempotent `REVOKED` preservation, terminal `ENDED` preservation, expired `TIMED_OUT` transition without falsely marking `REVOKED`, and signaling socket revocation dispatch.
  - **Suite 3:** Verifies `CameraService.getUsageRecords` UTC `YYYY-MM-DD` bounds (`00:00:00Z`..`23:59:59.999Z`), `meteringAvailable: false` honesty on empty results, and accurate `STREAMING_SECONDS` -> `meteredStreamingMinutes` aggregation.
  - **Suite 4:** Verifies `/cameras/sessions` registration precedence before `/cameras/:cameraId` and Fastify `inject` enforcement of authentication (`401`) and strict Camera CSP/frame/referrer headers on `/api/v1/cameras/sessions` and `/api/v1/cameras/usage`.
  - **Suite 5:** Verifies `CameraAPI.listViewingSessions`, `getUsageRecords`, single-flight `revokeViewingSession` deduplication, and Phase 23.2 error normalization.
  - **Suite 6:** Verifies `classifySessionTruthfulState`, `computeUsagePresentation` (`Not Metered` vs explicit `0 min`), `summarizeCameraDiagnostics`, end-to-end controller session revocation modal -> UI refresh without interrupting active players, and zero em dashes / inline scripts / Web Storage usage across HTML/JS/CSS files.

---

## 13. Exact Deferred Test Status

**`NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28`**

Only read-only source inspections (`read_file` and `Select-String`) were run. No Node tests, backend suites, browser tests, TypeScript compilers (`tsc`), linters, analyzers, Gradle tasks, or Flutter commands were executed.

---

## 14. Implemented Versus Runtime-Unverified Capabilities

| Capability | Implementation Status | Runtime Verification Status |
|---|---|---|
| `GET /cameras/sessions` & `GET /cameras/:cameraId/sessions` Non-Secret DTOs | **Code Complete** | **NOT RUN — DEFERRED TO PHASE 28** |
| Idempotent & Terminal-Preserving `revokeViewingSession` + UI Confirmation Modal | **Code Complete** | **NOT RUN — DEFERRED TO PHASE 28** |
| `/cameras/usage` & `/cameras/:cameraId/usage` UI Filters, Periods & Metering Honesty | **Code Complete** | **NOT RUN — DEFERRED TO PHASE 28** |
| Guided 4-Step Camera/Android Onboarding Modal & Pairing Error Recovery UX | **Code Complete** | **NOT RUN — DEFERRED TO PHASE 28** |
| Multi-Camera Host & Signaling Diagnostics Cards (`/status` + `/signaling`) | **Code Complete** | **NOT RUN — DEFERRED TO PHASE 28** |
| End-to-End Multi-Viewer Signaling Revocation & Metered DB Population Runtime Tests | **Protocol/UI Wired (Metering Writer Unimplemented)** | **NOT RUN — DEFERRED TO PHASE 28** |

---

## 15. Remaining Limitations and the Next Roadmap-Defined Phase 23 Batch

### Remaining Limitations
1. **Usage Metering Writer Gap:** `CameraUsageRecord` provides the persisted query foundation (`GET /api/v1/cameras/usage`), while automated background aggregation populating `STREAMING_SECONDS`, `ACTIVE_CAMERA_HOURS`, `TURN_RELAY_BYTES`, and `STREAM_SESSION_COUNT` rows is not yet implemented; empty usage views disclose this transparently.
2. **Signaling State Process Locality:** `defaultCameraSignalingService.getViewerSessionRuntimeState` reflects in-memory WebSocket connections in the active API process (matching Phase 20 single-node signaling architecture).
3. **Single-Stream Browser Player:** Simultaneous multi-tile live video grids and customer self-serve Camera billing SKUs remain deferred to future stages (Phase 24+/25).

### Next Roadmap Progression
- **Next Recommended Batch / Phase:** Subject to your acceptance of Phase 23.2 (completing Phase 23 Browser Camera Dashboard & Viewer UX customer session, usage, onboarding, and diagnostics scope cleanly without entering multi-tile SFU/recording), confirm readiness before advancing to the next roadmap phase (**Phase 24 — Mobile Camera UX / Recording Scope** or remaining Phase 23 polish if explicitly prioritized).
