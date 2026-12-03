# PHASE 23.6 — START, STOP AND REMOTE CAMERA CONTROLS REPORT

**Project:** ZdexCloud  
**Parent Phase:** Phase 23 — ZdexCloud Camera Website Dashboard  
**Batch:** 23.6 — Start, Stop and Remote Camera Controls  
**Prerequisites:** Phases 23.1–23.5 Accepted  
**Execution Mode:** Focused Implementation — Write-Only Testing  
**Test Execution Status:** NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28

---

## 1. Authoritative Phase 23.6 Roadmap Scope Confirmed

Inspection of `docs/PHASE_23_3_INDIVIDUAL_CAMERA_DETAIL_PAGE_REPORT.md`, `docs/PHASE_23_4_BROWSER_CAMERA_LIVE_VIEW_PLAYER_REPORT.md`, `docs/PHASE_23_5_CAMERA_CONNECTION_AND_AVAILABILITY_MONITORING_REPORT.md`, `docs/PHASE_20_2_CORRECTIVE_REVIEW_REPORT.md`, and `docs/PHASE_20_4_CAMERA_LIFECYCLE_AND_HEARTBEAT_REPORT.md` confirms the exact Phase 23.6 scope as **Start, Stop and Remote Camera Controls**, with zero roadmap discrepancy against the prompt:

- Remotely submit authenticated customer lifecycle commands (`Start Camera` / `Stop Camera`) from both the Overview Dashboard (`cameras.html`) and the Individual Camera Detail Page (`camera-details.html`).
- Maintain strict separation between Android Camera Engine lifecycle operations (`START` / `STOP`) and browser WebRTC live-view operations (`Start Viewing` / `Stop Viewing`).
- Accurately surface command states (`Ready to start`, `Ready to stop`, `Submitting command`, `Command pending`, `Command accepted`, `Camera starting`, `Camera running`, `Camera stopping`, `Camera stopped`, `Command rejected`, `Command timed out`, `Device unavailable`, `State unknown`), await real Android confirmation rather than fabricating live/stopped states, and support safe explicit retry without automatic double-submission.

---

## 2. Existing Backend Command & Android Acknowledgement Architecture Audited

Audit findings across `main website/Backend/src/routes/camera.ts`, `camera_service.ts`, `camera_lifecycle_service.ts`, `camera_device_identity_service.ts`, `camera_reconciliation_worker.ts`, and `Android app/Android app code/` (including `camera_status_reconciliation_service.dart`, `camera_state.dart`, `CameraEngineHandler.kt`, and `docs/PHASE_21_6_4_SCOPE_CLARIFICATION_REPORT.md`):

1. **Command Ingestion (`camera.ts` + `camera_service.ts`):**
   - `POST /api/v1/cameras/:cameraId/start` -> `CameraService.requestStartCamera`
   - `POST /api/v1/cameras/:cameraId/stop` -> `CameraService.requestStopCamera`
   - Commands are stored in `CameraInstance.metadata.pendingCommand` (`{ action: 'START' | 'STOP', commandId, requestedAt, requestedBy }`) and resolved into `metadata.lastCommandResolution`.
2. **Android Acknowledgement & Reconciliation (`camera.ts` + `camera_lifecycle_service.ts`):**
   - Android host devices confirm lifecycle states exclusively using `POST /api/v1/cameras/:cameraId/heartbeat` and `POST /api/v1/cameras/:cameraId/lifecycle` with `confirmedCommand`, `commandId`, `commandRequestedAt`, `errorCode`, and `errorMessage`.
   - `CameraLifecycleService.evaluateCommandResolution()` prevents delayed older confirmations from overriding newer commands (`409 STALE_COMMAND_CONFIRMATION`).
   - `CameraLifecycleService.reconcileStaleCameras()` (`CameraReconciliationWorker`) transitions stale/timed-out cameras using compare-and-set guards (`CAMERA_CONNECTING_TIMEOUT_MS = 120000ms`).
3. **Android App Contract Limitation Verified in Source:**
   - The Android client queries `GET /api/v1/cameras/:cameraId/status` (`camera_status_reconciliation_service.dart`), manages foreground Camera Mode (`CameraEngineHandler.kt`), and honors Android 14+ foreground-only camera startup rules (Phase 21 / Phase 22). No automatic background wakeup on Android 14+ or separate Android command-push channel was invented; the UI honestly instructs customers when Android foreground readiness is required.
4. **Targeted Gaps Identified & Fixed (Zero Parallel Command System, Zero DB Migrations):**
   - Added transactional `FOR UPDATE` row locking inside `requestStartCamera` and `requestStopCamera` to prevent concurrent duplicate `commandId` overwrites.
   - Applied `sanitizeCameraMetadataForViewer()` to `/start` and `/stop` responses so raw `pairingChallenge` or token metadata is never leaked in command responses.
   - Enforced device binding (`CAMERA_NOT_LINKED_TO_DEVICE`) and credential/claim eligibility (`DEVICE_REVOKED`, `CREDENTIAL_EXPIRED`, `CAMERA_DEVICE_NOT_ELIGIBLE`) inside `requestStartCamera`, and allowed owners without streaming entitlement to still safely stop running cameras.
   - Allowed safe manual re-issuance if an existing `pendingCommand` has already exceeded `CAMERA_CONNECTING_TIMEOUT_MS` (`120000ms`), while maintaining strict idempotency within the active window.
   - Extended `evaluateCommandResolution` (`ERROR` failing pending `STOP`) and `reconcileStaleCameras` (marking timed-out `STOP` as `TIMED_OUT` alongside `START` when moving stale cameras `OFFLINE`).

---

## 3. Exact APIs and Command Contracts Reused

No new endpoints, command enums, or proprietary payload schemas were invented:

- `POST /api/v1/cameras/:cameraId/start` (`CameraAPI.startCamera` -> `CameraService.requestStartCamera`)
- `POST /api/v1/cameras/:cameraId/stop` (`CameraAPI.stopCamera` -> `CameraService.requestStopCamera`)
- `GET /api/v1/cameras/:cameraId/status` (`CameraAPI.getCameraStatus` -> `CameraService.getCameraStatus`, extended additively with `commandTimeoutMs`)
- `GET /api/v1/cameras/:cameraId` (`CameraAPI.getCameraDetails` -> `CameraService.getCameraDetails`)
- `GET /api/v1/cameras` (`CameraAPI.listCameras` -> `CameraService.listCameras`)
- Device endpoints preserved intact: `POST /api/v1/cameras/:cameraId/heartbeat` and `POST /api/v1/cameras/:cameraId/lifecycle`.

---

## 4. Backend Authorization, Ownership & Entitlement Behavior

- Every customer command route invokes `getAuthUser(request)` (verified session cookie + CSRF token or customer Bearer token; rejects `dst_*` device-runtime tokens) and `cameraIdParamSchema` regex validation (`/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/`).
- Protected under `expensiveCustomerRateLimitConfig`.
- `requestStartCamera` & `requestStopCamera` verify `camera.userId === userId` inside the database transaction and throw `NotFoundError` (`404`) for missing or unowned cameras (anti-enumeration).
- `requestStartCamera` requires active streaming entitlement (`403 CAMERA_STREAMING_NOT_ENTITLED`), an associated device (`403 CAMERA_NOT_LINKED_TO_DEVICE`), and valid non-revoked/non-expired device credentials (`DEVICE_REVOKED`, `CREDENTIAL_EXPIRED`, `CAMERA_DEVICE_NOT_ELIGIBLE`).
- `requestStopCamera` permits camera owners to stop an active/pending camera even if streaming entitlement expired, while blocking non-offline unbound cameras cleanly.
- All start/stop acceptances and denials persist `CameraAccessAuditEvent` entries transactionally inside Prisma.

---

## 5. Start Camera Workflow

1. Customer inspects owned camera on `cameras.html` or `camera-details.html`.
2. `deriveCameraCommandState` evaluates latest control-plane status, binding, credential eligibility, entitlement, heartbeat staleness, and `pendingCommand`.
3. Clicking **Start Camera** (or **Retry Start Command**) opens an explicit confirmation modal (`#camera-command-modal` or `#camera-detail-command-modal`) displaying target camera name, safe ref, bound device, current status, Storage independence note, and Android 14+ foreground note.
4. Customer clicks **Confirm Start Camera**.
5. Client submits `CameraAPI.startCamera(cameraId, { signal })` with `AbortController` + generation guard.
6. UI displays `Command accepted` (`stateConfirmedByDevice: false`, `CONNECTING`), updates overview/detail status via backend read endpoints without auto-starting browser WebRTC playback or claiming `ONLINE`/`STREAMING`.
7. UI reflects `Camera running` only after Android reports `ONLINE`/`STREAMING` via `/heartbeat` or `/lifecycle`, or `Command timed out` / `Command rejected` on expiry or error.

---

## 6. Stop Camera Workflow

1. Clicking **Stop Camera** opens the explicit confirmation dialog warning when `STREAMING` / active viewers exist (noting browser viewers end only when Android confirms shutdown) and warning when heartbeats are stale.
2. Confirming calls `CameraAPI.stopCamera(cameraId, { signal })`.
3. Backend records `pendingCommand: { action: 'STOP', commandId, requestedAt, requestedBy }` while keeping current active status (`ONLINE` / `STREAMING` / etc.) intact and never terminating browser sessions prematurely.
4. UI displays `Command accepted` / `Camera stopping` until Android confirms `OFFLINE` via `/lifecycle` or `/heartbeat` (resolving `lastCommandResolution.status = 'CONFIRMED'`), or until `ERROR` / timeout occurs.
5. Storage servers (`ServerInstance`, gateway tunnels, `PlatformSupervisorService`, file-server APIs) remain completely unaffected.

---

## 7. Command Lifecycle & Acknowledgement Mapping

Implemented in `deriveCameraCommandState(camera, entitlements, cmdUiCtx, nowMs)` inside `main website/Frontend/js/camera-dashboard.js`:

| Customer Label | Mapped Backend / Control-Plane Condition |
| --- | --- |
| `Ready to start` | `OFFLINE`, bound, eligible, entitled, no active pending command |
| `Ready to stop` | `RECONNECTING` or eligible active camera without blocking pending `STOP` |
| `Submitting command` | Ephemeral client HTTP `POST /start` or `POST /stop` in flight |
| `Command pending` | `pendingCommand` exists (`START` or `STOP`) from persisted state before local submit confirmation |
| `Command accepted` | Recent `POST` returned `commandAccepted: true` matching current `pendingCommand.commandId` |
| `Camera starting` | `status === 'CONNECTING'` or `START` pending without device confirmation |
| `Camera running` | Device-confirmed `ONLINE` or `STREAMING` (with no pending `STOP`) |
| `Camera stopping` | `pendingCommand.action === 'STOP'` awaiting Android `OFFLINE` confirmation |
| `Camera stopped` | `status === 'OFFLINE'` when not ready to start / post-stop state |
| `Command rejected` | HTTP rejection, `lastCommandResolution.status === 'FAILED'`, or `status === 'ERROR'` |
| `Command timed out` | Elapsed pending command `>= commandTimeoutMs` (`120s`) or `lastCommandResolution.status === 'TIMED_OUT'` |
| `Device unavailable` | Unbound slot, revoked/expired/ineligible credential, unentitled offline camera, or explicitly offline device |
| `State unknown` | Unrecognized lifecycle state |

All pending and resolved commands normalize via `extractPendingCommandLabel` and `lastResolutionSummary`, preventing `[object Object]` rendering.

---

## 8. Idempotency, Concurrency, Retry & Stale-Response Protections

- **Database Locking:** `requestStartCamera` and `requestStopCamera` acquire `SELECT ... FOR UPDATE` row locks inside `prisma.$transaction`.
- **Idempotency:** Repeated `START` while `START` is unexpired `< 120s` returns the existing `commandId` with `idempotent: true`; repeated `STOP` while `STOP` is unexpired returns the existing `commandId` with `idempotent: true`; already active/offline states return `stateConfirmedByDevice: true, idempotent: true`.
- **Safe Manual Retry:** Timed-out `pendingCommand` entries (`>= 120s`), `TIMED_OUT` resolutions, `FAILED` errors, or client rejections enable explicit retry buttons without automatic background retries.
- **Race Protection:** `camera-api.js` forwards `AbortSignal` and deduplicates simultaneous mutating calls; `camera-dashboard.js` (`commandOpGenByCameraId` + `commandAbortByCameraId`) and `camera-details.js` (`commandState.generation` + `commandState.abortController`) discard any superseded asynchronous completion.

---

## 9. Overview & Detail Page UI Integration

- **Overview (`cameras.html`, `camera-dashboard.js`, `camera-dashboard.css`):**
  - Added `#camera-command-modal` confirmation dialog.
  - Added `Command State` truth row inside `.camera-truth-panel`, updated dropdown menu item & 44px card CTA (`Start Camera` / `Stop Camera` / `Retry ...`) with disabled state & tooltip reasons when ineligible/pending, independent of `View Live Stream`.
- **Detail Page (`camera-details.html`, `camera-details.js`, `camera-dashboard.css`):**
  - Added `#detail-command-controls` (`#detail-command-status-badge`, `#detail-command-status-text`, `#btn-detail-start-camera`, `#btn-detail-stop-camera`, `#btn-detail-retry-command`) and `#camera-detail-command-modal` dialog.
  - Preserved all Phase 23.3 diagnostic tables and added `Command Lifecycle Status` row in `#detail-command-list`.

---

## 10. Monitoring & Live-View Interaction

- Background Phase 23.5 `createBoundedMonitorPoller` cycles strictly execute read-only polling and never submit lifecycle commands.
- Successful or rejected manual command execution immediately triggers silent status refresh (`refreshCameras(true)` / `loadCameraDetails({ silent: true })`).
- Browser WebRTC viewing (`View Live Stream` / `#btn-player-start`) never auto-starts upon `Start Camera`, and stopping browser playback never stops the Android camera engine.
- If a camera stops while a viewer session is active, Phase 22 signaling & Phase 23.4 receiver handle real session teardown independently.

---

## 11. Security, Privacy & CSP Safeguards

- Strict `script-src 'self'` CSP compliance preserved (`inlineScript = 0`, `inlineAttr = 0` verified statically).
- Zero `localStorage`/`sessionStorage` persistence (`webStorage = 0` verified statically).
- Zero em dashes, Unicode arrows, or emojis across modified frontend files (verified statically).
- All `/start` and `/stop` responses sanitized via `sanitizeCameraMetadataForViewer`.
- `401` responses halt monitoring & commands cleanly via session expiry handling; `zdex:auth-session-ended`, logout, `pagehide`, `beforeunload`, and `dispose()` abort pending commands, close confirmation modals, and detach listeners.

---

## 12. Files Inspected, Created & Modified

### Inspected (Read-Only)
- `main website/Backend/src/routes/camera.ts`
- `main website/Backend/src/middleware/customer-auth.ts`
- `main website/Backend/src/services/camera_device_identity_service.ts`
- `Android app/Android app code/lib/features/camera/domain/services/camera_status_reconciliation_service.dart`
- `docs/PHASE_19_4_CAMERA_TECHNICAL_FEASIBILITY_AUDIT_REPORT.md`, `docs/PHASE_19_5_CAMERA_SECURITY_PRIVACY_ARCHITECTURE_REPORT.md`, `docs/PHASE_20_2_CORRECTIVE_REVIEW_REPORT.md`, `docs/PHASE_20_4_CAMERA_LIFECYCLE_AND_HEARTBEAT_REPORT.md`, `docs/PHASE_21_6_4_SCOPE_CLARIFICATION_REPORT.md`, `docs/PHASE_23_1_BROWSER_CAMERA_DASHBOARD_REPORT.md` through `docs/PHASE_23_5_CAMERA_CONNECTION_AND_AVAILABILITY_MONITORING_REPORT.md`
- `main website/Backend/tests/camera_lifecycle_and_heartbeat.test.ts`, `camera_api_foundation.test.ts`, `camera_overview_and_device_listing.test.ts`, `camera_detail_page.test.ts`

### Modified
- `main website/Backend/src/services/camera_lifecycle_service.ts`
- `main website/Backend/src/services/camera_service.ts`
- `main website/Frontend/js/camera-api.js`
- `main website/Frontend/pages/cameras.html`
- `main website/Frontend/pages/camera-details.html`
- `main website/Frontend/css/camera-dashboard.css`
- `main website/Frontend/js/camera-dashboard.js`
- `main website/Frontend/js/camera-details.js`

### Created
- `main website/Backend/tests/camera_remote_controls.test.ts`
- `docs/PHASE_23_6_REMOTE_CAMERA_CONTROLS_REPORT.md`

---

## 13. Tests Created or Updated

Created `main website/Backend/tests/camera_remote_controls.test.ts` (7 suites, **write-only — not executed**):
1. Backend ownership, entitlement, binding, revocation, expiry, secret stripping, row locking, duplicate idempotency, and post-timeout retry validation.
2. `CameraLifecycleService` `STOP`/`START` error failure recording & stale timeout resolution without touching Storage records.
3. `deriveCameraCommandState` coverage across all 13 customer command labels & `[object Object]` prevention.
4. Overview controller confirmation gating, duplicate prevention, live-viewer isolation, rejection retry, and auth-expiry teardown.
5. Detail page controller remote controls, confirmation modal, timed-out retry, in-flight `AbortController` teardown, and listener cleanup.
6. Fastify route `inject` coverage for `POST /api/v1/cameras/:cameraId/start` & `/stop` (`401`, `400`, `404`, sanitized `200`).
7. Static CSP, Web Storage, em dash, Unicode arrow, and emoji invariants across all 6 frontend files.

Also executed read-only PowerShell `.NET` regex check across `cameras.html`, `camera-details.html`, `camera-api.js`, `camera-dashboard.js`, `camera-details.js`, and `camera-dashboard.css`: all reported `em=0 | arrow=0 | emoji=0 | inlineScript=0 | inlineAttr=0 | webStorage=0`.

---

## 14. Exact Deferred Test Status

`NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28`

*(All TypeScript, Node test suites, builds, linters, and browser runtime interactions remain unexecuted per Phase 23.6 write-only rules; behavior described above is established from source-level inspection and static file checks rather than runtime test execution.)*

---

## 15. Known Limitations & Phase 28 Runtime Verification Requirements

- **Source-Level vs Runtime Distinction:** Database row-locking SQL (`SELECT id FROM CameraInstance WHERE id = ? FOR UPDATE`), CSRF cookie round-trips, Fastify rate limiting, UI modal accessibility, and end-to-end Android heartbeat/lifecycle confirmation must be verified at runtime during consolidated Phase 28 integration testing.
- **Android 14+ Background Execution Boundary:** Android does not silently wake camera capture from cold background state; customers must still open ZdexCloud Camera Mode in the foreground on Android for pending `START` commands to confirm into `ONLINE`/`STREAMING`.

---

## 16. Confirmation: Phases 23.1–23.5 & Storage Preserved

- All Phases 23.1–23.5 APIs, overview/detail layouts, truthful 5-signal monitoring (`deriveCameraMonitoringSummary`), bounded poller (`createBoundedMonitorPoller`), session listing, usage panels, diagnostics, and WebRTC live player controls (`Start Viewing` / `Stop Viewing`) remain intact.
- Zero Storage APIs, `PlatformSupervisorService`, file-server tunnels, gateway routing, or Android Storage lifecycle behaviors were modified.

---

## 17. Confirmation: Out-of-Scope Phases Not Implemented

Confirmed zero implementation of Phase 23.7 (multiple-camera management), Phase 23.8 (configuration editing UI expansion), Phase 23.9 (detail-page viewer revocation UI), Phase 23.10 (dashboard-wide redesign), Phase 23.11 (final certification), Phase 24+ (recording, motion detection, notifications), billing/Pro expansions, admin controls, or Phase 22 WebRTC transport modifications.
