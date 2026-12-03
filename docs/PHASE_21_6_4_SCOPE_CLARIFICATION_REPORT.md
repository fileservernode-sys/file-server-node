# Phase 21.6.4 — Scope Clarification Report

**Phase:** Phase 21.6.4 — Next Roadmap-Defined Camera Status, Reconnection & Settings Batch  
**Prerequisite:** Phase 21.6.3.2.10 (Complete)  
**Execution Status:** Scope Clarification Only — Zero Production/Test Code Modified  
**Test Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.`

---

## 1. Executive Determination

Static inspection of the repository confirms that **no authoritative roadmap document, architecture specification, or prior phase report defines a "Phase 21.6.4" batch or its acceptance criteria**.

- There is no `guidelines/` directory and no standalone roadmap file in the workspace.
- Across `docs/*.md` and the full repository, zero specifications define Phase `21.6.4`. The only mentions of `21.6.4` in existing documentation are stop-condition notices at the end of the `21.6.3`, `21.6.3.2.6`, and `21.6.3.2.7` reports instructing the implementer not to proceed to Phase `21.6.4`.
- Historically, Phase 21.6 was outlined as a single coarse batch (`Batch 21.6 — Camera Settings and Connection Lifecycle`) in [PHASE_21_1_ANDROID_CAMERA_ARCHITECTURE_AUDIT_REPORT.md](../docs/PHASE_21_1_ANDROID_CAMERA_ARCHITECTURE_AUDIT_REPORT.md) and subsequently subdivided into user-prompted implementation batches (`21.6.1`, `21.6.2`, `21.6.3`, and corrective sub-batches `21.6.1.1.3`, `21.6.2.1`, `21.6.2.2`, and `21.6.3.1` through `21.6.3.2.10`).

Because Phase 21.6.4 has no defined scope, and because remaining candidate items either conflict with prior explicit deferrals to **Phase 22** or require unresolved product/architecture decisions, **no code changes or speculative subphases were implemented**.

---

## 2. Authoritative Roadmap & Documentation Audit

### 2.1 Primary Roadmap Sources Inspected
1. **`docs/PHASE_19_4_CAMERA_TECHNICAL_FEASIBILITY_AUDIT_REPORT.md` (Section 11, Lines 420–579):**
   - Defines high-level phases: Phase 20 (Backend & Signaling), Phase 21 (Android Capture & FGS), Phase 22 (WebRTC/STUN/TURN), Phase 23 (Browser Dashboard), and Phase 24 (Recording/Motion).
   - Leaves key integration points marked `[OPEN]` (WebRTC AAR, Audio in V1, Signaling path/port, Thermal threshold).
2. **`docs/PHASE_21_1_ANDROID_CAMERA_ARCHITECTURE_AUDIT_REPORT.md` (Section 10, Lines 363–374):**
   - **Batch 21.6 — Camera Settings and Connection Lifecycle:**
     - Implement native `CameraSignalingClient` connecting to `/ws/v1/camera/signaling`.
     - Implement WebRTC `PeerConnection` negotiation: SDP offers/answers and trickle ICE candidate exchange.
     - Wire periodic heartbeat and lifecycle synchronization (`POST /api/v1/cameras/:cameraId/heartbeat` and `/lifecycle`).
     - Implement automatic reconnect on network transition.
   - **Batch 21.7 — Simultaneous Storage and Camera Operation:**
     - End-to-end verification of concurrent File Server and Camera streaming operation.
     - Thermal and memory safeguards (auto-downscale FPS if device overheats).
     - Independent shutdown verification (Storage vs. Camera).
     - Clean reboot restoration via `BootReceiver` for both services.
3. **`docs/PHASE_20_4_CAMERA_LIFECYCLE_AND_HEARTBEAT_REPORT.md`:**
   - Documents implemented backend routes (`POST /api/v1/cameras/:cameraId/heartbeat`, `POST /api/v1/cameras/:cameraId/lifecycle`, `GET /api/v1/cameras/:cameraId/status`, `start`, `stop`), backend timeouts (`90s` heartbeat, `120s` connecting, `180s` reconnect grace), device authentication (`DeviceAuthCredential` / `SERVER_RUNTIME` `dst_<deviceId>_...`), and `commandId` superseding.

---

## 3. Already-Completed Phase 21.6 Work (Do Not Reopen)

Inspection of the Phase 21.6 documentation series confirms the following work is complete:

| Batch | Report | Implemented Scope |
| --- | --- | --- |
| **21.6.1** (+ `21.6.1.1.3`) | `PHASE_21_6_1_ANDROID_CAMERA_STATUS_MODEL_AND_RECONCILIATION_REPORT.md` | Camera status model, state reconciliation, and fail-closed media certification gates. |
| **21.6.2** (`21.6.2.1`, `21.6.2.2`) | `PHASE_21_6_2_CAMERA_CONNECTION_RECOVERY_AND_EXPONENTIAL_BACKOFF_REPORT.md` (`2_1`, `2_2`) | `CameraConnectionRecoveryCoordinator`, bounded exponential backoff (`1s`–`30s` strict post-jitter cap, `0.25` jitter), `RecoveryOperationToken` atomic ownership, truthful background UI (`CAPTURE CONTINUES`), and `isSignalingIntegrationAvailable` pre-Phase 22 gating. |
| **21.6.3** (`21.6.3.1`, `21.6.3.2`) | `PHASE_21_6_3_ANDROID_CAMERA_SETTINGS_AND_SAFE_CONFIGURATION_REPORT.md` (`3_1`, `3_2`) | Per-user local settings persistence (`zdex_camera_settings_<userId>`), HAL validation, `isRestartRequired`, `applyConfigurationAndRestartCapture`, restore defaults, hardware-driven defaults, non-operational audio UI removal (`NOT CERTIFIED`), lens-to-ID resolution, and native camera identity confirmation. |
| **21.6.3.2.1 – 21.6.3.2.10** | `PHASE_21_6_3_2_10_GENERATION_SAFE_SUPERVISOR_SHUTDOWN_AND_ERROR_STATE_RECOVERY_REPORT.md` | Generation ownership, `StopOperationToken`, account-session fencing (`_registrationGeneration`), atomic replacement handoff/commit, commit-rejection exception isolation, generation-safe supervisor shutdown, and `captureErrorCode` recovery cleanup. |

---

## 4. Genuine Outstanding Items & Missing Scope Definitions

Comparing `PHASE_21_1` Batch 21.6 and `PHASE_20_4` against the current codebase reveals four candidate areas, **none of which are assigned to a Phase 21.6.4 specification**, alongside explicit cross-phase boundary conflicts.

### Candidate A — Android Heartbeat & Lifecycle Reporter + `pendingCommand` Handling
- **Current Backend (`main website/Backend/src/routes/camera.ts`):**
  - `POST /cameras/:cameraId/heartbeat` (line 311)
  - `POST /cameras/:cameraId/lifecycle` (line 373)
  - `GET /cameras/:cameraId/status` (line 435 — note that `PHASE_21_6_1` cited lines 548–580, which have shifted in the current file)
- **Current Android Gap:** Static search across `Android app/Android app code/lib/features/camera/**` and `Android app/Android app code/android/app/src/main/kotlin/**` shows **zero** calls to `/heartbeat`, `/lifecycle`, or `pendingCommand` handling.
- **Missing Requirements Blocking Implementation:**
  1. **Batch Assignment:** Should Android heartbeat and lifecycle reporting be implemented in Phase `21.6.4`, deferred to Phase `21.7` (with background/boot lifecycle), or paired with Phase `22` signaling/streaming?
  2. **Authentication Credential Model:** Backend `PHASE_20_4` expects device credentials (`DeviceAuthCredential` / `SERVER_RUNTIME` `dst_<deviceId>_...` or `zdc_`), whereas Android currently uses user-session auth/device registration flows. Should `21.6.4` implement device-token provisioning (`PUT /cameras/:cameraId/device` or `POST /cameras/pair-device`) or specify how Android authenticates `/heartbeat` and `/lifecycle`?
  3. **Execution Context & Cadence:** Given the backend `90s` heartbeat timeout, should heartbeats run via a Dart foreground timer or natively inside `PlatformSupervisorService` so heartbeats survive backgrounding/screen-off?
  4. **`pendingCommand` Execution Semantics:** When a heartbeat response returns `pendingCommand` (`START` / `STOP`), how should remote `START` behave under Android 14+ restrictions on starting a `CAMERA` foreground service from the background (e.g., execute only while foregrounded/active vs. surface actionable notification/status)?

### Candidate B — Network Transition Auto-Reconnection Wiring (`NetworkWatcher`)
- **Current State:**
  - `MainActivity.kt` (lines 36, 114–136) already exposes `NETWORK_EVENT_CHANNEL = "net.remotenode.fileserver/network_events"` streaming `NetworkWatcher` events to Flutter, plus `"getNetworkStatus"` on `CHANNEL`.
  - `CameraConnectionRecoveryCoordinator` already implements backoff/retry coordination, but Camera has **no subscription** to `NetworkWatcher` / `net.remotenode.fileserver/network_events`.
- **Missing Requirements Blocking Implementation:**
  1. Should `21.6.4` subscribe Camera state reconciliation and recovery to `net.remotenode.fileserver/network_events`?
  2. What debounce window, offline short-circuit behavior (pause/defer retries while network is unavailable vs. immediate reconciliation trigger on restoration), and user-initiated-stop guard rules apply?

### Candidate C — WebSocket Signaling & WebRTC Negotiation (Conflicting Phase Boundary)
- **Roadmap Contradiction:**
  - `docs/PHASE_21_1_ANDROID_CAMERA_ARCHITECTURE_AUDIT_REPORT.md` (lines 364–365) placed `CameraSignalingClient` (`/ws/v1/camera/signaling`) and WebRTC `PeerConnection` SDP/ICE negotiation inside Batch `21.6`.
  - However, `PHASE_21_6_1`, `PHASE_21_6_2` (lines 198–199), and `PHASE_21_6_3_2` (Section 9, lines 257–260) **explicitly deferred** both WebSocket signaling (`/ws/camera-signaling`) and WebRTC media transport/audio capture to **Phase 22**.
- **Endpoint Naming Ambiguity:**
  - Three different signaling path strings appear across documentation and code:
    - `/ws/v1/camera/signaling` (`PHASE_21_1`, line 364)
    - `/ws/camera-signaling` (`PHASE_19_4` line 530, `PHASE_21_6_1` line 111, `camera_screen.dart` line 532)
    - `GET /cameras/:cameraId/signaling` (`main website/Backend/src/routes/camera.ts`, line 693)
- **Conclusion:** Implementing signaling or WebRTC in `21.6.4` would violate both the prior Phase `21.6.2`/`21.6.3.2` Phase-22 deferrals and the rule against skipping ahead to Phase 22.

### Candidate D — Backend Camera Settings / Metadata Sync & Pairing Consumption
- **Current Backend (`main website/Backend/src/routes/camera.ts`):**
  - Exposes `POST /cameras` (L105), `GET /cameras` (L138), `GET /cameras/:cameraId` (L188), `PATCH /cameras/:cameraId` (L212), `POST /cameras/:cameraId/pairing-challenge` (L627), and `POST /cameras/pair-device` (L659).
- **Current Android State:**
  - `camera_state.dart` persists settings locally per user (`zdex_camera_settings_<userId>`).
- **Missing Requirements Blocking Implementation:**
  1. Whether Phase `21.6.4` requires syncing camera name, capabilities, or selected capture configuration to the backend via `PATCH /cameras/:cameraId` (or registering via `POST /cameras` / `POST /cameras/pair-device`), or whether backend settings sync is out of scope for Phase 21.6.

---

## 5. Questions Required to Unblock Phase 21.6.4

Before any Phase 21.6.4 implementation begins, please confirm:

1. **Is a Phase 21.6.4 batch still needed at all**, or is Phase 21.6 considered complete with `21.6.3.2.10` so work should proceed directly to **Phase 21.7** (Simultaneous Storage and Camera Operation)?
2. **If Phase 21.6.4 is desired, which exact items belong in its scope?**
   - **Item 1:** Android heartbeat & lifecycle reporting (`POST /api/v1/cameras/:cameraId/heartbeat` & `/lifecycle`) + `pendingCommand` handling — including auth token type (`dst_`/`zdc_` device auth vs. user token), cadence vs. `90s` backend timeout, Dart vs. native `PlatformSupervisorService` timer, and Android 14+ background `START` policy.
   - **Item 2:** Wiring `NetworkWatcher` (`net.remotenode.fileserver/network_events`) into `CameraConnectionRecoveryCoordinator` / reconciliation — including debounce and offline-short-circuit semantics.
   - **Item 3:** Backend camera metadata/settings sync (`PATCH /cameras/:cameraId`) and/or pairing flow (`POST /cameras/pair-device`).
3. **Confirm Signaling & Audio stay in Phase 22:** Confirm that WebSocket signaling (`/ws/camera-signaling` vs. `/ws/v1/camera/signaling` vs. `GET /cameras/:cameraId/signaling`), WebRTC `PeerConnection`, and native audio remain strictly deferred to Phase 22 as documented in `21.6.2` and `21.6.3.2`.

---

## 6. Verification & Scope Compliance Summary

- **Files Modified / Created:** Only this report (`docs/PHASE_21_6_4_SCOPE_CLARIFICATION_REPORT.md`) was created. Zero application, native, backend, or test files were modified.
- **Boundary Compliance:** Storage features remain untouched; Phase 21.5 and Phase 21.6.3.2.10 invariants remain intact; Phase 21.7 and Phase 22 were not entered; zero admin work performed.
- **Testing & Validation Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.`
