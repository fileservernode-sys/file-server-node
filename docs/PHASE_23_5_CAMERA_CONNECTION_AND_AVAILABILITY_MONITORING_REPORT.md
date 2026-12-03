# PHASE 23.5 — CAMERA CONNECTION AND AVAILABILITY MONITORING REPORT

**Project:** ZdexCloud  
**Parent Phase:** Phase 23 — ZdexCloud Camera Website Dashboard  
**Batch:** 23.5 — Camera Connection and Availability Monitoring  
**Prerequisites:** Phases 23.1–23.4 Accepted  
**Execution Mode:** Focused Implementation — Write-Only Testing  
**Test Execution Status:** NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28

---

## 1. Executive Summary

Phase 23.5 implements read-only, non-secret, honest customer-facing camera connection and availability monitoring across both the ZdexCloud Camera Overview Dashboard (`cameras.html` / `camera-dashboard.js`) and the Individual Camera Detail Page (`camera-details.html` / `camera-details.js`), backed by truthful control-plane monitoring metadata in `CameraService` and `CameraSignalingService`.

Every monitoring view explicitly separates five distinct operational signals so no UI badge, status strip, or card row ever conflates persisted lifecycle state (`STREAMING`) with device reachability, WebSocket signaling attachment, or active browser media playback:

1. **Device Connectivity** (bound/unbound, credential eligibility/revocation, control-plane device connection state)
2. **Heartbeat Freshness** (`FRESH`, `STALE`, `MISSING`, `OFFLINE`, evaluated strictly against persisted camera heartbeat timestamps `lastSeenAt` and backend `CAMERA_HEARTBEAT_TIMEOUT_MS`)
3. **Backend Camera Lifecycle State** (`CameraInstance.status` such as `OFFLINE`, `CONNECTING`, `ONLINE`, `STREAMING`, `RECONNECTING`, `ERROR` plus any pending command label)
4. **Signaling Connectivity** (`CONNECTED`, `UNVERIFIED_OFF_INSTANCE`, `NOT_CONNECTED`, `UNKNOWN`, explicitly carrying `scope: 'LOCAL_PROCESS'` and multi-instance caveats)
5. **Browser Playback** (renders active video only after explicit user action and verified decoded/rendered media frames; never falsely claims live playback on overview tiles or read-only detail inspection)

---

## 2. Authoritative Architecture & Deployment Topology Audit

Before editing code, the repository's deployment readiness, lifecycle reconciliation, and WebSocket signaling architecture were audited against:

- `docs/PRODUCTION_READINESS.md`
- `docs/PHASE_20_4_CAMERA_LIFECYCLE_AND_HEARTBEAT_REPORT.md`
- `docs/PHASE_20_4_1_CAMERA_RECONCILIATION_SCHEDULER_REPORT.md`
- `docs/PHASE_20_5_CAMERA_SIGNALING_IMPLEMENTATION_REPORT.md`
- `docs/PHASE_22_5_LIVE_STREAMING_INFRASTRUCTURE_REPORT.md`
- `main website/Backend/src/config/env.ts`
- `main website/Backend/src/services/camera_lifecycle_service.ts`
- `main website/Backend/src/services/camera_reconciliation_worker.ts`

### Verified Runtime Topology Findings

- **Database & Control Plane:** Persisted camera inventory, heartbeats, and lifecycle transitions reside in MySQL via Prisma, with multi-replica coordination handled via transactional row locking and compare-and-set updates (`CameraReconciliationWorker` running every `30000ms` with `CAMERA_HEARTBEAT_TIMEOUT_MS = 90000`, `CAMERA_CONNECTING_TIMEOUT_MS = 120000`, and `CAMERA_RECONNECT_GRACE_MS = 180000`).
- **Process-Local Signaling Map:** `CameraSignalingService` tracks `cameraConnections`, `viewerConnections`, and `cameraViewerSlots` in process-local in-memory `Map` structures (`scope: 'LOCAL_PROCESS'`). As documented in `PHASE_20_5_CAMERA_SIGNALING_IMPLEMENTATION_REPORT.md` and `PHASE_20_4_1_CAMERA_RECONCILIATION_SCHEDULER_REPORT.md`, there is no Redis pub/sub or shared signaling presence table in the current architecture.
- **Architectural Honesty Consequence:** In single-node deployments, local WebSocket connection checks are authoritative; in horizontally scaled deployments without sticky routing, a camera WebSocket may be attached to another replica while showing `cameraConnected: false` on the handling HTTP API node. The backend and frontend explicitly disclose `UNVERIFIED_OFF_INSTANCE` / `LOCAL_PROCESS` instead of asserting global signaling absence.

---

## 3. Five-Signal Monitoring Truth Model

| Signal | Source of Truth | Never Conflated With | Customer-Visible Outputs |
| --- | --- | --- | --- |
| **1. Device Connectivity** | `device.connection.status`, `device.status`, credential/claim revocation, `deviceId` binding | `CameraInstance.status` or browser video playback | `Device Online`, `Device Reconnecting`, `Device Offline`, `No Device Bound`, `Credential Revoked`, `Unknown` |
| **2. Heartbeat Freshness** | Persisted `camera.lastSeenAt`, `isHeartbeatStale`, and backend `heartbeatTimeoutMs` (`90s`) | `camera.updatedAt` (record edits), signaling pings, or viewer state | `FRESH`, `STALE`, `MISSING`, `OFFLINE` + relative contact time |
| **3. Backend Lifecycle State** | Persisted `CameraInstance.status` + `pendingCommand` | Device reachability, signaling WS, or browser decoded video | `ONLINE`, `STREAMING`, `CONNECTING`, `RECONNECTING`, `OFFLINE`, `ERROR` |
| **4. Signaling Connectivity** | In-process `CameraSignalingService.getCameraSignalingState(cameraId)` | Global cluster presence or Android HTTP heartbeats | `Connected (This Node)`, `Unverified (Local Check)`, `Not Connected`, `Unknown` |
| **5. Browser Playback** | Active in-page `camera-webrtc-receiver.js` state (`LIVE_MEDIA_PLAYING` + rendered frames) | Backend `STREAMING` status or Android capture state | `Viewing Live Video` / `Not Playing` / `Playback: Not Playing` (read-only detail view) |

---

## 4. Heartbeat Freshness vs `updatedAt` Separation

A key availability requirement is never treating metadata/config updates (`CameraInstance.updatedAt`) as proof that a camera host is online:

- `CameraService.computeHeartbeatMonitoring()` computes `hasReportedHeartbeat`, `heartbeatAgeMs`, `isHeartbeatStale`, `heartbeatStatus` (`'FRESH' | 'STALE' | 'MISSING' | 'OFFLINE'`), and `lastSuccessfulContactAt` strictly from real contact timestamps (`camera.lastSeenAt`, `device.lastSeenAt`, `device.connections[0].lastHeartbeatAt`, `endpoint.lastHeartbeatAt`, `signaling.lastHeartbeatAt`).
- A camera with `lastSeenAt = null` whose `updatedAt` changed seconds ago remains `heartbeatStatus: 'MISSING'` (`UNKNOWN` availability), both on backend responses and in `deriveCameraMonitoringSummary()`.
- Active or transitioning cameras exceeding `CAMERA_HEARTBEAT_TIMEOUT_MS` (`90000ms` by default; `120000ms` for `CONNECTING`) report `heartbeatStatus: 'STALE'` and `DEGRADED_STALE` without falsely pretending to be healthy or online.

---

## 5. Process-Local Signaling Visibility & Limitation Disclosure

### `main website/Backend/src/services/camera_signaling_service.ts`

- Extended `CameraSignalingPublicState` and `getCameraSignalingState(cameraId)` with additive, non-breaking fields:
  - `scope: 'LOCAL_PROCESS'`
  - `connectivityStatus: 'CONNECTED_LOCAL' | 'UNVERIFIED_OFF_INSTANCE'`
  - `availabilityAuthoritative: cameraConnected` (true when attached to the handling API instance; false when not found in the local `cameraConnections` map).
- Preserved all existing WebSocket signaling auth, eviction, epoch tracking, reaper, and rate-limiting behavior without inventing distributed Redis/DB presence infrastructure.

---

## 6. Backend Monitoring Payload Additions (`camera_service.ts`)

### `main website/Backend/src/services/camera_service.ts`

- Added `private static computeHeartbeatMonitoring(...)` to centralize heartbeat freshness and last-contact calculation identically for overview projection, detail projection, and `/status` polling.
- Updated `projectCameraForCustomer(...)` (backing `listCameras` and `getCameraDetails`) with:
  - Non-secret `monitoring` summary (`heartbeatStatus`, `heartbeatAgeMs`, `hasReportedHeartbeat`, `lastSuccessfulContactAt`, `deviceConnectivityState`, `signalingScope: 'LOCAL_PROCESS'`, `signalingAvailabilityState`, `evaluatedAt`).
  - `signaling.scope` and `signaling.availabilityAuthoritative`.
- Updated `getCameraStatus(...)` and its TypeScript return signature with additive fields:
  - `hasReportedHeartbeat`, `heartbeatStatus`, `heartbeatAgeMs`, `lastSuccessfulContactAt`, `evaluatedAt`.
- Preserved strict user scoping (`userId` ownership filtering and `NotFoundError` fail-closed responses) and full redaction of `installationId`, `connectionToken`, `pairingChallenge` hashes, `ipAddress`, and TURN credentials.

---

## 7. Camera Overview Dashboard Monitoring UI

### `main website/Frontend/pages/cameras.html` & `main website/Frontend/css/camera-dashboard.css`

- Added `#camera-monitoring-status-bar` containing:
  - `#monitoring-sync-badge` and `#monitoring-sync-text` for live monitoring/pause/backoff/fatal sync feedback
  - `#monitoring-stale-count`, `#monitoring-offline-count`, `#monitoring-unknown-count` summary pills computed purely from observed state
  - `#monitoring-signaling-note` disclosing the process-local signaling visibility scope
- Styled `.camera-monitoring-bar`, `.camera-monitoring-meta`, `.camera-monitoring-counts`, `.camera-monitoring-pill`, and `.camera-monitoring-scope-note` cleanly in `camera-dashboard.css` without touching unrelated Storage styling.

### `main website/Frontend/js/camera-dashboard.js`

- Implemented `deriveCameraMonitoringSummary(camera, liveContext, nowMs)` and extended `computeDashboardSummary()` with `monitoringCounts` (`staleOrDegraded`, `offlineOrUnavailable`, `unknown`, `unverifiedSignaling`).
- Updated `deriveTruthfulViewerState()` idle signaling branch to emit `'UNVERIFIED_OFF_INSTANCE'` (`'Unverified (Local Check)'`) when the host shows recent control-plane activity while the local process has no active WebSocket attachment.
- Updated camera card `.camera-truth-panel` rows to show `Registration`, `Device Connectivity`, `Lifecycle State`, `Heartbeat Freshness`, `Last Contact`, `Signaling`, `Transport Path`, and `Browser Playback`.
- Updated background monitoring on the overview page to use a single `GET /cameras` (`listCameras`) request per poll cycle rather than issuing N redundant `/status` or `/signaling` calls.

---

## 8. Individual Camera Detail Page Monitoring Integration

### `main website/Frontend/pages/camera-details.html` & `main website/Frontend/js/camera-details.js`

- Added `#detail-playback-badge` (`Playback: Not Playing` on read-only view) and `#detail-monitoring-bar` (`#detail-monitoring-sync`, `#detail-signaling-scope-note`) in `.camera-detail-hero`.
- Extended `deriveCameraDetailPresentation()` to merge Phase 23.5 `/status` monitoring fields and reuse `deriveCameraMonitoringSummary()` to surface:
  - `Monitoring Assessment`, `Device Connectivity`, `Last Successful Contact`, `Heartbeat Freshness` (`FRESH` / `STALE` / `MISSING`), `Heartbeat Timeout Window`, `Signaling Channel State`, `Signaling Visibility Scope` (`LOCAL_PROCESS`), and `Browser Video Playback` (`Not Active`).
- Wired bounded background refresh into `createCameraDetailsController` using `loadCameraDetails({ silent: true, signal })`:
  - Preserves already-loaded camera diagnostics and raises a non-destructive `#detail-supplementary-notice` warning during transient errors instead of wiping the detail page.
  - Starts monitoring only when a camera resolves into `'loaded'` state (never background-polling invalid, missing, unauthenticated, forbidden, or missing cameras).

---

## 9. Bounded Polling, Overlap Prevention & Exponential Backoff

Both pages reuse `createBoundedMonitorPoller(options)` in `main website/Frontend/js/camera-dashboard.js`:

- **Default Cadence:** `MONITOR_POLL_INTERVAL_MS = 20000` (20s) with bounded jitter (`<= 1500ms`) rather than unthrottled fast loops.
- **Single-Flight Mutex:** Skips scheduled interval triggers whenever a poll request is still in-flight (`overlap_skipped`), while allowing explicit manual refresh triggers to abort superseded in-flight requests cleanly.
- **Visibility-Aware Lifecycle:** Automatically clears pending timers and pauses polling while `document.hidden === true` (`pausedHidden: true`), then performs a single catch-up poll when returning to foreground visibility.
- **Bounded Exponential Backoff:** Scales delay across consecutive transient failures (`20s -> 40s -> 80s -> 120s` capped at `MONITOR_MAX_BACKOFF_MS = 120000`), immediately resetting consecutive failures and delay back to baseline upon recovery.

---

## 10. Cancellation, Fatal Halt & Session Cleanup

- **Stale Response Fencing:** `refreshCameras` and `loadCameraDetails` combine per-request `AbortController` signals with monotonic generation counters (`refreshCamerasGen` and `requestGeneration`) so delayed out-of-order HTTP responses cannot overwrite fresher UI state.
- **Fail-Closed Auth/Permission/Not-Found Halt:** `401`, `403` (overview & detail), and `404` (detail) immediately terminate active polling (`stoppedFatal = true`), clear timers, and transition UI state safely without retry storms.
- **Lifecycle Teardown:** Logout buttons (`#btn-logout`, `#btn-drawer-logout`), `zdex:auth-session-ended` events, `pagehide`, `beforeunload`, and `dispose()` synchronously abort active requests, stop/dispose `monitorPoller`, clear timers (`state.pollTimer = null`), and detach event listeners.

---

## 11. Security, Tenant Isolation & Anti-Fabrication Guarantees

- **Zero Fake Analytics:** No uptime percentages, quality scores, packet-loss ratings, bitrate charts, or fabricated contact timestamps were added.
- **Zero Web Storage Secrets:** All monitoring state remains strictly in memory (`localStorage = 0`, `sessionStorage = 0`).
- **CSP `script-src 'self'` Compliance:** Zero inline `<script>` blocks and zero inline `on*=` attributes in modified HTML files.
- **UI Copy & Character Invariants:** Zero em dashes, zero Unicode arrows, and zero emojis across all modified frontend assets.
- **Scope Boundary Preserved:** Zero changes to Phase 23.6–23.11 controls, Phase 24+ capabilities, Phase 22 media transport, or ZdexCloud Storage.

---

## 12. Write-Only Verification & Static Inspection Summary

Per Phase 23.5 testing policy, **no tests, builds, compilers, type-checkers, linters, analyzers, or runtime commands were executed.**

### Static Read-Only Frontend File Verification

Executed read-only PowerShell `.NET` regex check across all 5 modified frontend files:

- `main website/Frontend/pages/cameras.html`: `em=0 | arrow=0 | emoji=0 | inlineScript=0 | inlineAttr=0 | webStorage=0`
- `main website/Frontend/pages/camera-details.html`: `em=0 | arrow=0 | emoji=0 | inlineScript=0 | inlineAttr=0 | webStorage=0`
- `main website/Frontend/js/camera-dashboard.js`: `em=0 | arrow=0 | emoji=0 | inlineScript=0 | inlineAttr=0 | webStorage=0`
- `main website/Frontend/js/camera-details.js`: `em=0 | arrow=0 | emoji=0 | inlineScript=0 | inlineAttr=0 | webStorage=0`
- `main website/Frontend/css/camera-dashboard.css`: `em=0 | arrow=0 | emoji=0 | inlineScript=0 | inlineAttr=0 | webStorage=0`

### Deferred Automated Test Suite Created

- `main website/Backend/tests/camera_connection_monitoring.test.ts` (7 test suites covering 5-signal separation, `CameraSignalingService` `LOCAL_PROCESS` disclosure, `CameraService` heartbeat vs `updatedAt` + secret stripping + cross-tenant `NotFoundError`, `createBoundedMonitorPoller` interval/mutex/visibility/backoff/fatal halt, overview single-request polling & race fencing, detail silent-poll resilience & 404/401/dispose halt, and static HTML/JS/CSS CSP invariants).

---

## 13. Regression & Compatibility Safeguards

- `CameraDashboard.computeDashboardSummary`, `deriveTruthfulViewerState`, `deriveCameraOverviewInfo`, `pollTimer` (`null` on `dispose()`), and all existing Phase 23.1–23.4 DOM selectors and actions remain backward-compatible.
- `CameraDetails` keeps `'Host WebSocket Attached'` substring compatibility in `detail-signaling-list`, preserves `init()`/`refresh()` returning controller `state`, and keeps `?cameraId=` strictly as an untrusted lookup identifier.
- `CameraService.getCameraStatus` and `listCameras` preserve all prior fields additively alongside monitoring fields.

---

## 14. Modified & Created Files Inventory

| File Path | Change Type | Purpose |
| --- | --- | --- |
| `main website/Backend/src/services/camera_signaling_service.ts` | Modified | Added `scope: 'LOCAL_PROCESS'`, `connectivityStatus`, and `availabilityAuthoritative` to `getCameraSignalingState` |
| `main website/Backend/src/services/camera_service.ts` | Modified | Added `computeHeartbeatMonitoring`, `monitoring` object on camera projections, and additive fields + TypeScript return types on `getCameraStatus` |
| `main website/Frontend/pages/cameras.html` | Modified | Added `#camera-monitoring-status-bar` sync badge, stale/offline/unknown counters, and signaling scope disclosure |
| `main website/Frontend/pages/camera-details.html` | Modified | Added `#detail-playback-badge` and `#detail-monitoring-bar` (`#detail-monitoring-sync`, `#detail-signaling-scope-note`) |
| `main website/Frontend/css/camera-dashboard.css` | Modified | Added `.camera-monitoring-bar`, `.camera-monitoring-meta`, `.camera-monitoring-counts`, `.camera-monitoring-pill`, and `.camera-monitoring-scope-note` |
| `main website/Frontend/js/camera-dashboard.js` | Modified | Added `MONITOR_POLL_INTERVAL_MS`, `MONITOR_MAX_BACKOFF_MS`, `deriveCameraMonitoringSummary`, `createBoundedMonitorPoller`, single-list overview polling, 5-signal card truth rows, and abort/generation/fatal/auth teardown |
| `main website/Frontend/js/camera-details.js` | Modified | Integrated `deriveCameraMonitoringSummary` and bounded poller with silent background refresh warnings, `LOCAL_PROCESS` signaling disclosure, and fatal/session cleanup |
| `main website/Backend/tests/camera_connection_monitoring.test.ts` | Created | Comprehensive Phase 23.5 write-only unit & integration test suite |
| `docs/PHASE_23_5_CAMERA_CONNECTION_AND_AVAILABILITY_MONITORING_REPORT.md` | Created | Authoritative Phase 23.5 engineering completion report |

---

## 15. Test Execution Status & Stop Boundary

- **Test Execution Status:** NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
- **Phase Boundary:** Implementation and write-only tests are complete for Phase 23.5 only. Execution pauses here awaiting review before Phase 23.6.
