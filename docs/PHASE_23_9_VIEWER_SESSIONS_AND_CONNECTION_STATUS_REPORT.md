# PHASE 23.9 — VIEWER SESSIONS AND CONNECTION STATUS REPORT

**Project:** ZdexCloud  
**Parent Phase:** Phase 23 — ZdexCloud Camera Website Dashboard  
**Batch:** 23.9 — Viewer Sessions and Connection Status  
**Prerequisites:** Phases 23.1–23.8 Accepted  
**Execution Mode:** Focused Implementation — Write-Only Testing  
**Test Execution Status:** NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28

---

## 1. Repository Audit & Existing Phase 23.2 Session Functionality

Inspection of `main website/Backend/prisma/schema.prisma`, `main website/Backend/src/routes/camera.ts`, `main website/Backend/src/services/camera_service.ts`, `main website/Backend/src/services/camera_signaling_service.ts`, `main website/Frontend/js/camera-api.js`, `main website/Frontend/js/camera-dashboard.js`, `main website/Frontend/pages/camera-details.html`, `main website/Frontend/js/camera-details.js`, `docs/PHASE_23_2_ACTIVE_VIEWER_SESSIONS_USAGE_AND_ONBOARDING_REPORT.md`, and Phases 23.4–23.8 reports confirmed existing Phase 23.2 viewer-session contracts and uncovered targeted Phase 23.9 gaps:

1. **Existing Backend Session Infrastructure Already Present (Reused Intact):**
   - `GET /api/v1/cameras/sessions` and `GET /api/v1/cameras/:cameraId/sessions` (`CameraService.listViewingSessions`).
   - `POST /api/v1/cameras/:cameraId/sessions/:sessionId/revoke` (`CameraService.revokeViewingSession`).
   - Strict non-secret projection omitting `sessionTokenHash`, raw `metadata`, and `viewerUserId`, combined with process-local signaling runtime inspection (`defaultCameraSignalingService.getViewerSessionRuntimeState` and `notifySessionRevoked`).
2. **Audit Gaps Closed in Phase 23.9 (Zero Duplicate Session State Machine or Parallel Protocol):**
   - **Route Path Validation:** `POST /cameras/:cameraId/sessions/:sessionId/revoke` previously lacked regex format checks (`safeIdRegex`) on `cameraId` and `sessionId`, and `listSessionsQuerySchema` lacked `safeIdRegex` on `cameraId`.
   - **Transaction Locking & Camera Ownership:** `CameraService.revokeViewingSession` previously queried `CameraStreamSession` outside the transaction without `FOR UPDATE` locking and needed explicit verification that `session.cameraInstance?.userId === userId` when `expectedCameraId` is supplied.
   - **Session DTO Explicit Scoping:** `listViewingSessions` lacked explicit `signalingScope: 'LOCAL_PROCESS'`, `signalingAvailabilityState`, `lastActivityAt` (`null` when no live WS heartbeat exists), and `mediaPlaybackVerified: false`.
   - **`CameraAPI.revokeViewingSession` AbortSignal Forwarding Bug:** `camera-api.js` omitted `opts` as the 6th argument to `executeRequest(...)` and did not validate `cameraId`/`sessionId` with `isValidCameraId`.
   - **Overview Session Read/Revoke Concurrency Guards:** Added `sessionsOpGen`, `sessionsMutationSeq`, `sessionsAbortController`, `revokeOpGen`, and `revokeAbortController` in `camera-dashboard.js`.
   - **Missing Individual Camera Detail Page Session Management & 6-Layer UI:** `camera-details.html` and `camera-details.js` had no per-camera Viewer Sessions inspection table, no per-session Revoke workflow, and no dedicated 6-layer connection architecture breakdown.

---

## 2. Existing APIs & Service Contracts Reused

No new endpoints, database migrations, or WebSocket message types were introduced:

- `GET /api/v1/cameras/:cameraId/sessions` (`CameraAPI.listViewingSessions` -> `CameraService.listViewingSessions`)
- `GET /api/v1/cameras/sessions` (overview dashboard preserved intact)
- `POST /api/v1/cameras/:cameraId/sessions/:sessionId/revoke` (`CameraAPI.revokeViewingSession` -> `CameraService.revokeViewingSession`)
- `GET /api/v1/cameras/:cameraId` (`CameraService.getCameraDetails`)
- `GET /api/v1/cameras/:cameraId/status` (`CameraService.getCameraStatus`)
- `GET /api/v1/cameras/:cameraId/signaling` (`defaultCameraSignalingService.getCameraSignalingState`)

---

## 3. Exact Frontend Session-Management Functionality Implemented

1. **Dedicated Viewer Sessions Section (`#detail-sessions-section` in `camera-details.html` & `camera-details.js`):**
   - Displays camera-scoped summary pills: `Active Authorizations` (`#detail-sessions-active-count`), `Local Signaling WS Attached` (`#detail-sessions-signaling-count`), `Checked` timestamp (`#detail-sessions-evaluated-at`), and explicit process-local scope note (`LOCAL_PROCESS`).
   - Supports independent **Refresh Sessions** (`#btn-detail-refresh-sessions`), status filtering (`#detail-sessions-status-filter`: All Active / `INITIATED` / `NEGOTIATING` / `ACTIVE` / `REVOKED` / `TIMED_OUT` / `ENDED` / `FAILED`), historical session toggle (`#detail-sessions-include-inactive`), and pagination (`#btn-detail-sessions-prev`, `#btn-detail-sessions-next`).
   - Each row renders masked `sessionRef`, `dbStatus`, truthful session & local signaling badge (`deriveDetailSessionRowView`), `transportType / protocol`, `createdAt`, `lastActivityAt` (`Not reported (Inactive)` unless a live WS heartbeat exists — never `updatedAt`), `expiresAt` / `endedAt` / `terminationReason`, and per-session **Revoke Session** button only when `!isTerminal && !isExpired`.
   - Displays truthful loading, empty, error, and post-revocation feedback states (`#detail-sessions-feedback`) without resetting unsaved Phase 23.8 settings edits.
2. **Individual Session Revocation Modal (`#camera-detail-revoke-session-modal`):**
   - Displays target camera name, masked `sessionRef`, state label, expiry timestamp, optional revocation reason input (`#detail-revoke-reason-input`), explicit scope warning explaining that only that single viewer session ends (leaving other viewers, Android capture, sibling cameras, and Storage unaffected), inline error display (`#detail-revoke-session-error`), and duplicate-click disabled state (`Confirm Revoke Session`).
   - Handles `REVOKED`, `alreadyRevoked`, `alreadyEnded` (`ENDED` / `TIMED_OUT` / `FAILED`), `401` session expiration, and `404` / network failures without false success claims.

---

## 4. Session Revocation Route & Authorization Details

- **Reused Route:** `POST /api/v1/cameras/:cameraId/sessions/:sessionId/revoke` (`main website/Backend/src/routes/camera.ts`):
  - Enforces `getAuthUser` (customer session + CSRF or customer Bearer token; blocks device tokens), `expensiveCustomerRateLimitConfig`, and strict `safeIdRegex` (`/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/`) on `cameraId` and `sessionId`.
- **Service Hardening (`CameraService.revokeViewingSession` in `camera_service.ts`):**
  - Acquires transactional `FOR UPDATE` row lock on `CameraStreamSession` (`$queryRaw` inside `prisma.$transaction`, preserving compatibility fallback if a unit mock omits `tx.cameraStreamSession.findUnique`).
  - Verifies both `session.cameraInstanceId === expectedCameraId` and `session.cameraInstance?.userId === userId` (failing closed with `404 NotFoundError`).
  - Preserves terminal states truthfully (`REVOKED` -> `alreadyRevoked: true`, `ENDED`/`FAILED`/`TIMED_OUT` -> `alreadyEnded: true`), marks naturally expired unexpired sessions `TIMED_OUT`, reconciles camera `STREAMING -> ONLINE` ONLY when `activeViewerCount === 0`, logs `VIEWING_SESSION_ENDED` audit event transactionally, and calls `defaultCameraSignalingService.notifySessionRevoked(sessionId, reason)` after transaction commit.

---

## 5. Session Ownership & Viewer Isolation Safeguards

- Cross-tenant and cross-camera session lookups/revocations fail closed with `404 NotFoundError`.
- `notifySessionRevoked(sessionId, reason)` closes ONLY the targeted viewer WebSocket (`viewerConnections.get(sessionId)`, close code `4403`) and sends a `SESSION_TERMINATE` notice for that `sessionId`, keeping unrelated concurrent viewers on the same camera, Android `cameraConnections`, and sibling cameras untouched.
- Closing the detail page or session modal never triggers revocation; customer explicit confirmation is required, distinct from browser `Stop Viewing` playback termination.

---

## 6. Connection-Status Layers & Sources of Truth

Implemented in `deriveCameraConnectionLayersPresentation` (`#detail-connection-layers-section` / `#detail-connection-layers-grid`), reusing `deriveCameraMonitoringSummary`:

1. **Camera Device Connectivity:** `device.status`, `device.connection`, `deviceId`, and `isCredentialRevoked` / claim eligibility (`No Device Bound`, `Device Online`, `Credential Revoked`, etc.).
2. **Camera Heartbeat:** Evaluated strictly from persisted `camera.lastSeenAt` vs `heartbeatTimeoutMs` (`Fresh`, `Stale`, `Missing / Unverified`, `Offline`), never substituting `updatedAt`.
3. **Camera Lifecycle:** Persisted `camera.status` (`OFFLINE`, `CONNECTING`, `ONLINE`, `STREAMING`, `RECONNECTING`, `ERROR`) plus `pendingCommand` context without inferring physical confirmation when stale or pending.
4. **Signaling Connectivity:** Process-local `defaultCameraSignalingService.getCameraSignalingState`, explicitly preserving `LOCAL_PROCESS` and `UNVERIFIED_OFF_INSTANCE` rather than claiming global disconnection.
5. **Viewer Session State:** `GET /api/v1/cameras/:cameraId/sessions` distinguishing `activeSessionCount` (DB authorizations) from `signalingConnectedCount` (local WS sockets attached).
6. **Browser Playback:** Explicitly reported as `Not Playing` / `Not Active (Video Frames Not Rendered)` on the inspection page (reusing Phase 23.4/23.5 truth separation).

---

## 7. Polling, Stale-Response & Cleanup Protections

- Bounded poller (`createBoundedMonitorPoller`) pauses when hidden, resumes cleanly, applies exponential backoff on transient failures, and stops fatally on `401`/`403`/`404`.
- Silent refreshes call `loadCameraSessions({ silent: true })` without resetting unsaved Phase 23.8 form state (`settingsState.dirty`) or dispatching Camera Start/Stop commands.
- `sessionsState.generation`, `revokeGeneration`, `loadedCameraId`, `mutationSeq`, and `AbortController` discard slow read responses that started prior to a newer revocation or camera switch, and clean up all active listeners/requests on `logout`, `zdex:auth-session-ended`, `pagehide`, and `dispose()`.
- Destructive revocations never retry automatically on failure.

---

## 8. Security & Secret-Handling Safeguards

- Zero exposure of `sessionTokenHash`, raw `metadata`, TURN passwords, `signalingUrl`, connection tokens, viewer user IDs, or private IPs; session UI displays masked `sessionRef` only.
- All dynamic values are escaped via `escapeHtml` or `.textContent`.
- Strict CSP (`script-src 'self'`), zero inline scripts/handlers, zero `localStorage`/`sessionStorage`, and accessible controls with `>=44px` minimum touch targets.

---

## 9. Storage, Android & WebRTC Boundaries Preserved

- Zero edits to ZdexCloud Storage routes, models, quotas, `/tunnel`, `PlatformSupervisorService`, Android app (`Android app/`), WebRTC transport/TURN/SFU, billing, or admin modules.
- Single-active-browser-player design on `cameras.html` remains intact without multi-tile playback.

---

## 10. Tests Created & Read-Only Static Verification Output

### Test Suite Created (Write-Only)

Created `main website/Backend/tests/camera_viewer_sessions_and_connection_status.test.ts` (797 lines, 5 test cases inside `describe('Phase 23.9 — Viewer Sessions and Connection Status [NOT RUN — DEFERRED TO PHASE 28]')`):

1. `1. Enforces session ownership, camera-to-session binding, row-locked revocation isolation, idempotent history, and secret redaction` (line 351)
2. `2. Fastify session routes validate IDs, enforce 401/404 ownership, and handle per-session revocation` (line 507)
3. `3. Connection layers and session rows preserve LOCAL_PROCESS, UNVERIFIED_OFF_INSTANCE, no updatedAt substitution, and non-inferred playback` (line 580)
4. `4. Detail page controller loads camera sessions, prevents duplicate revocation, discards slow reads after revoke & camera switch, and disposes cleanly` (line 627)
5. `5. Enforces CSP, Web Storage, CameraAPI AbortSignal forwarding, and Phase 23.1–23.8 regression invariants` (line 768)

### Read-Only Frontend Static Hygiene Check Output

Executed strictly read-only PowerShell `.NET regex` inspection across all 6 frontend files:

```text
main website\Frontend\pages\cameras.html : em=0 arrow=0 emoji=0 inlineScript=0 inlineAttr=0 webStorage=0
main website\Frontend\pages\camera-details.html : em=0 arrow=0 emoji=0 inlineScript=0 inlineAttr=0 webStorage=0
main website\Frontend\js\camera-api.js : em=0 arrow=0 emoji=0 inlineScript=0 inlineAttr=0 webStorage=0
main website\Frontend\js\camera-dashboard.js : em=0 arrow=0 emoji=0 inlineScript=0 inlineAttr=0 webStorage=0
main website\Frontend\js\camera-details.js : em=0 arrow=0 emoji=0 inlineScript=0 inlineAttr=0 webStorage=0
main website\Frontend\css\camera-dashboard.css : em=0 arrow=0 emoji=0 inlineScript=0 inlineAttr=0 webStorage=0
```

---

## 11. Deferred Test Execution Status

**`NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28`**

Per the mandatory write-only testing policy, zero tests, builds, TypeScript checks, linters, formatters, static analyzers, or browser automation checks were executed.

---

## 12. Known Limitations & Phase 28 Runtime Verification Requirements

1. **Source-Level vs. Runtime Status:** MySQL `FOR UPDATE` locking in `revokeViewingSession`, Fastify `safeIdRegex` route parsing, WebSocket `4403` teardown, DOM session pagination/filtering, and `tsc` compilation are verified by static source inspection only until Phase 28 executes the test suite and builds.
2. **Process-Local Signaling Scope (`LOCAL_PROCESS`):** Viewer WebSocket attachment counts reflect the handling Node API instance only (`UNVERIFIED_OFF_INSTANCE` when disconnected locally while DB row remains active).
3. **Phase 28 Verification Checklist:** Run `camera_viewer_sessions_and_connection_status.test.ts` and Phases 23.1–23.8 suites, verify MySQL row locks under concurrent revoke/timeout calls, verify live WS teardown closes only the targeted viewer socket, and inspect responsive table/modal ergonomics across desktop and mobile viewports.

---

## 13. Confirmation That Phases 23.1–23.8 Remain Intact

- All Phases 23.1–23.8 features (overview multi-camera grid/filters/pagination/unlink/delete, live-view player, monitoring poller, remote Start/Stop controls, overview session/usage/diagnostics panels, and Phase 23.8 Camera Configuration & Settings UI with unsaved-change protection) remain intact.
- Phases 23.10, 23.11, and 24+ were **not** started or implemented.
