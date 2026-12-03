# PHASE 22.3 — STUN/TURN INFRASTRUCTURE & EPHEMERAL CREDENTIAL ISSUANCE REPORT

**Parent Phase:** Phase 22 — Live Streaming Infrastructure  
**Prerequisite:** Phase 22.2 accepted  
**Execution Mode:** Backend Security + TURN Infrastructure Implementation  
**Test Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.`

---

## 1. Authoritative Phase 22.3 Scope and Roadmap Alignment

Repository inspection confirms that no numbered `Phase 22.3` specification document exists separately in `docs/`. Authoritative STUN/TURN requirements are defined across:
- `docs/PHASE_19_4_CAMERA_TECHNICAL_FEASIBILITY_AUDIT_REPORT.md` (Section 5: Coturn `3478` UDP/TCP, `5349` TLS/DTLS, optional `443` fallback, `49152–65535` UDP relay range, `--use-auth-secret` HMAC-SHA1 with `600s` TTL; Section 6.2: zero SFU in Phase 22).
- `docs/PHASE_19_5_CAMERA_SECURITY_PRIVACY_ARCHITECTURE_REPORT.md` (Section 5.2: `POST /api/v1/cameras/:cameraId/turn-credentials` with session/user binding, active camera entitlement, `5 req/min` rate limit, `user-quota`/`no-multicast-peers`; Section 6.1: Layer-4 DTLS-SRTP passthrough privacy).
- `docs/PHASE_22_1_WEBRTC_MEDIA_TRANSPORT_FOUNDATION_REPORT.md` and `docs/PHASE_22_2_NATIVE_WEBRTC_PEERCONNECTION_ENGINE_REPORT.md` (Android native `WebRtcNativePeerAdapter` + `FailClosedIceConfigValidator` expecting volatile short-lived credentials and rejecting unconfigured/expired TURN).

**Endpoint Reconciliation:** `PHASE_19_4` Section 5.3 sketched `GET /api/v1/camera/turn-credentials`, whereas `PHASE_19_5` Section 5.2 and `src/routes/camera.ts` standardized Camera actions under `/api/v1/cameras/:cameraId/*` (`POST /api/v1/cameras/:cameraId/turn-credentials`). Phase 22.3 implements **`POST /api/v1/cameras/:cameraId/turn-credentials`** so cookie requests enforce CSRF protection, credentials are never cached by GET proxies (`Cache-Control: no-store`), and `sessionId` is sent cleanly in the JSON body instead of query parameters.

No SFU (LiveKit/mediasoup), browser WebRTC UI, audio, recording, billing changes, or gate unlocks (`Phase22MediaTransportGate.isPhase22Implemented` stays `false`) are introduced.

---

## 2. Coturn Deployment Architecture and Configuration

Implemented under `infra/coturn/`:
- **`turnserver.conf.template`:**
  - Listeners: `listening-port` (`3478` UDP/TCP STUN/TURN), conditional TLS/DTLS listener (`5349` via `tls-listening-port`, `cert`, `pkey`, strong ECDHE cipher list, SSLv2/SSLv3 disabled), configurable `listening-ip`, `external-ip` (for cloud public/private NAT mapping), and optional `relay-ip`.
  - Ephemeral Authentication Only: Enables `use-auth-secret` + `static-auth-secret` with `stale-nonce=600` and `fingerprint`. Contains **no** `no-auth` or static `user=` credentials.
  - Bounded Relay Ports: `min-port=49152`, `max-port=65535`.
  - Administrative & SSRF Hardening: Disables Telnet CLI (`no-cli`), omits `web-admin`, sets `no-multicast-peers` and `no-loopback-peers`, denies peer relaying to internal/private ranges (`0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16` metadata IP, `172.16.0.0/12`, `192.168.0.0/16`, `::1`, `fe80::/10`, `fc00::/7`), and sets allocation ceilings (`user-quota=5`, `total-quota=1000`).
- **`entrypoint.sh`:**
  - Fails closed if `TURN_REALM`, `TURN_SHARED_SECRET` (<32 chars or placeholder strings), `COTURN_EXTERNAL_IP`, or relay/listener ports are missing or invalid.
  - When `TURN_TLS_ENABLED=true`, validates that certificate & key files exist and are readable.
  - Materializes runtime `turnserver.conf` using literal `awk` string replacement under `umask 077` + `chmod 600` without ever printing `TURN_SHARED_SECRET`.
- **`docker-compose.yml` & `README.md`:**
  - Uses `network_mode: host` on Linux VM to avoid userland Docker proxy NAT/port-range bottlenecks across 16,384 relay UDP ports, drops all capabilities except `NET_BIND_SERVICE`, uses `read_only: true` + `tmpfs`, exposes no CLI/admin ports, and documents firewall security-group rules (`3478 UDP/TCP`, `5349 TCP`, optional `443 TCP` multiplexer/dedicated IP, `49152–65535 UDP` inbound/outbound; `5766`/`8080` blocked).

**Transport Privacy Truthfulness:** Coturn forwards encrypted DTLS-SRTP UDP/TCP media packets at Layer 4 without access to DTLS keys, preserving endpoint DTLS-SRTP between Android Camera and viewer; Phase 22 does not introduce or claim application-layer SFrame E2EE.

---

## 3. Files Created and Modified

| File | Action | Purpose |
| --- | --- | --- |
| `infra/coturn/turnserver.conf.template` | Created | Hardened Coturn configuration template (`use-auth-secret`, SSRF deny list, bounded relay range) |
| `infra/coturn/entrypoint.sh` | Created | Fail-closed config validation, literal secret injection, `0600` permissions |
| `infra/coturn/docker-compose.yml` | Created | Host-networked hardened container definition for `coturn/coturn:4.6.3-alpine` |
| `infra/coturn/.env.example` | Created | Coturn environment template with non-secret placeholders |
| `infra/coturn/README.md` | Created | Firewall matrix, TLS cert setup, secret rotation, and relay privacy docs |
| `main website/Backend/src/config/env.ts` | Modified | Added `TURN_*` Zod schema variables, defaults, port range check, strict-env `.superRefine` guard |
| `main website/Backend/src/config/turn_config.ts` | Created | Pure `validateTurnConfiguration()` & `computeCoturnHmacSha1Credential()` |
| `main website/Backend/src/config/env_validator.ts` | Modified | Wired `validateTurnConfiguration()` and non-secret `turnConfigured`/`turnTlsEnabled` summary |
| `main website/Backend/src/services/turn_credential_service.ts` | Created | `TurnCredentialService.issueCredentialsForAuthorizedSession()` with DB/entitlement/concurrency checks |
| `main website/Backend/src/middleware/rate_limit_presets.ts` | Modified | Added `cameraTurnCredentialRateLimitConfig` (`5 req/min` per caller identity + camera + IP) |
| `main website/Backend/src/routes/camera.ts` | Modified | Added `POST /api/v1/cameras/:cameraId/turn-credentials` with viewer & linked device auth |
| `main website/Backend/src/observability/redaction_patterns.ts` | Modified | Added `/turnsharedsecret/i` to shared redaction patterns |
| `main website/Backend/src/app.ts` | Modified | Added `TURN_SHARED_SECRET`, `turnSharedSecret`, `*.credential`, `*.iceServers`, `data.iceServers` to Pino `redact` |
| `main website/Backend/.env.example` | Modified | Added development TURN template defaults (`TURN_ENABLED=false`) |
| `main website/Backend/.env.staging.example` | Modified | Added staging TURN placeholders separated from dev/prod |
| `main website/Backend/.env.render.example` | Modified | Added Render staging/production TURN placeholders |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraSignalingClient.kt` | Modified | Added scheme validation (`ICE_URL_SCHEME_INVALID`) & third-party public relay rejection (`ICE_THIRD_PARTY_FORBIDDEN`) in `FailClosedIceConfigValidator` |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/WebRtcNativePeerEngine.kt` | Modified | Added `TurnCredentialsResponseParser`, session-bound volatile ICE credential map, expiry pruning, and clearing on termination/revocation/replacement |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/PlatformSupervisorService.kt` | Modified | Added `applyCameraTurnCredentialsForSession()` and `clearCameraSessionIceServers()` helpers |
| `main website/Backend/tests/camera_turn_credentials.test.ts` | Created | 6 write-only Backend tests covering Coturn config, HMAC, auth, ownership, limits, redaction |
| `Android app/Android app code/android/app/src/test/kotlin/net/remotenode/fileserver/camera/WebRtcNativePeerEngineTest.kt` | Modified | Added `test09`–`test11` covering Android JSON parsing, mismatch/expiry rejection, volatile cleanup, third-party host rejection |

---

## 4. Environment Variables and Secret-Management Requirements

Backend variables defined in `src/config/env.ts` and validated by `src/config/turn_config.ts` + `src/config/env_validator.ts`:
- `TURN_ENABLED` (`boolean`, default `false`)
- `TURN_SHARED_SECRET` (`string`, minimum `32` characters, rejects placeholders like `REPLACE_WITH_*`, `dev-secret`, `test-secret`, etc.)
- `TURN_REALM` (`string`, valid domain name; loopback/private hosts rejected in `production`/`staging`)
- `TURN_PUBLIC_HOSTS` (`string`, comma-separated domain/IP entries; rejects third-party public STUN/TURN domains like `stun.l.google.com`/`openrelay.metered.ca`, and rejects loopback/private IPs in `production`/`staging`)
- `TURN_UDP_PORT` (`1..65535`, default `3478`)
- `TURN_TCP_PORT` (`1..65535`, default `3478`)
- `TURN_TLS_ENABLED` (`boolean`, default `false`)
- `TURN_TLS_HOST` (`string`, hostname when TLS enabled)
- `TURN_TLS_PORT` (`1..65535`, default `5349`)
- `TURN_TLS_CERT_CONFIGURED` (`boolean`, must be `true` when `TURN_TLS_ENABLED=true` in `production`/`staging`)
- `TURN_RELAY_MIN_PORT` / `TURN_RELAY_MAX_PORT` (`1024..65535`, defaults `49152`–`65535`, min < max, >=100 port span)
- `TURN_CREDENTIAL_TTL_SECONDS` (`60..3600`, default `600`)

Startup env validation and endpoint issuance fail closed whenever mandatory TURN configuration is missing or invalid in production, never falling back to public third-party STUN/TURN servers or dev defaults, and never printing `TURN_SHARED_SECRET`.

---

## 5. TURN REST HMAC Credential Generation Details

Implemented in `computeCoturnHmacSha1Credential()` and `TurnCredentialService`:
1. Computes `effectiveTtlSeconds = Math.min(configuredTtlSeconds, remainingSessionSec)` where `configuredTtlSeconds` defaults to `600`.
2. Sets `expiresAtEpochSec = Math.floor(nowMs / 1000) + effectiveTtlSeconds`.
3. Builds RFC 5766 Coturn REST username: `` `${expiresAtEpochSec}:${actor.userId}:${session.id}:${roleTag}` `` where `roleTag` is `'VIEWER'` or `'CAMERA'`.
4. Computes HMAC-SHA1 Base64 credential: `crypto.createHmac('sha1', sharedSecret).update(username).digest('base64')`.
5. Returns non-secret STUN URLs + scoped ephemeral TURN `iceServers` entries matching W3C `RTCIceServer` and Android `TurnCredentialsResponseParser`.

---

## 6. Endpoint Authorization and Session-Ownership Checks

`POST /api/v1/cameras/:cameraId/turn-credentials` (strict JSON body `{ sessionId }`, rejecting unknown fields or unnecessary raw `cvt_` tokens):
1. **Authentication:** Accepts either interactive owner/viewer session via `getAuthUser(request)` (enforcing CSRF on `__Host-zdex_session` cookies and blocking `dst_` tokens on user paths) OR the linked Camera hardware device via `CameraLifecycleService.authenticateDeviceRequest(request)` (`x-device-credential` or `Bearer dst_...`). Conflicting mixed cookie + device headers fail closed with `401 CONFLICTING_CREDENTIALS`.
2. **Ownership & State:** Verifies `CameraInstance` exists, belongs to `actor.userId` (and `camera.deviceId === actor.deviceId` for `DEVICE` actors), and is in connectable state (`CONNECTING`, `ONLINE`, `STREAMING`, `RECONNECTING`).
3. **Session Binding:** Verifies `CameraStreamSession` exists, `session.cameraInstanceId === camera.id`, `session.viewerUserId === actor.userId`, status is non-terminal (rejects `REVOKED`, `ENDED`, `FAILED`, `TIMED_OUT`), and `session.expiresAt > now` (transitioning overdue sessions to `TIMED_OUT`).
4. **Entitlement & Concurrency:** Evaluates `EntitlementService.resolveUserEntitlements(actor.userId)` (`liveStreamingEnabled`) and enforces `CAMERA_SIGNALING_MAX_VIEWERS_PER_CAMERA` across active DB sessions and signaling viewer count.
5. **Rate Limit & Response Headers:** Protected by `cameraTurnCredentialRateLimitConfig` (`5 req/min`), sets `Cache-Control: no-store, no-cache, must-revalidate, private` and `Pragma: no-cache`, and records a non-secret `TURN_CREDENTIALS_ISSUED` audit event.

---

## 7. Credential Expiry and Rotation Behavior

- Server-side Coturn enforces expiry deterministically via the unix timestamp prefix inside the HMAC-signed `username`; once `expiresAtEpochSec` passes, Coturn rejects allocations with `401`.
- Backend clamps issued credential lifetime so it can never exceed `session.expiresAt`.
- Client-side responses carry both `expiresAt` (ISO-8601) and `expiresAtEpochSec`.
- Because credentials are bounded to `<= 600` seconds and zero long-lived TURN accounts exist, rotating `TURN_SHARED_SECRET` invalidates stale tokens within 10 minutes (with multi-host DNS or drained failover recommended in `infra/coturn/README.md` for zero-drop rotation).

---

## 8. Android ICE Configuration Integration

- `FailClosedIceConfigValidator` (`CameraSignalingClient.kt`) validates scheme (`stun:`, `turn:`, `turns:`), rejects third-party fallback relays (`ICE_THIRD_PARTY_FORBIDDEN`), requires non-blank ephemeral HMAC credentials on `turn:`/`turns:`, and rejects expired timestamps (`TURN_CREDENTIALS_EXPIRED`).
- `TurnCredentialsResponseParser` (`WebRtcNativePeerEngine.kt`) consumes backend `POST /api/v1/cameras/:cameraId/turn-credentials` JSON, enforces `cameraId`/`sessionId` match (`TURN_CAMERA_MISMATCH`/`TURN_SESSION_MISMATCH`), and converts entries into `VolatileIceServerConfig` stored exclusively in memory (`sessionIceServers`).
- `WebRtcNativePeerAdapter` prunes expired credentials on session prepare/snapshot (`preparePeerSession`, `getNativeDiagnosticSnapshot`), clears session credentials immediately upon `closePeerSession`, `SessionTerminated`, permanent `PeerDisconnected`, expired `SessionInitiate`, `disconnectCameraSignaling`, and `shutdownRuntimeResources`.
- `getNativeDiagnosticSnapshot()` exposes only boolean `iceConfigured` and optional `iceErrorCode`, keeping ICE URLs, usernames, and credentials completely out of logs and Flutter state. `Phase22MediaTransportGate.isPhase22Implemented` stays `false`.

---

## 9. Security and Storage-Isolation Evidence

- `TURN_SHARED_SECRET`, `turnSharedSecret`, `iceServers`, and `credential` are redacted in Fastify Pino config (`src/app.ts`) and shared sanitizers (`redaction_patterns.ts`, `logger.ts`, `error_sanitizer.ts`).
- Storage HTTP file server (`LocalServerEngine.kt`), Storage outbound WebSocket gateway (`src/gateway/gateway_service.ts`, `RemoteNodeTunnelManager.kt`), and `ServerInstance` lifecycle share zero locks or failure paths with TURN credential issuance or Coturn failures; a `503 TURN_UNAVAILABLE` never interrupts Camera2 local capture, Storage, or `PlatformSupervisorService`.

---

## 10. Tests Authored and Exact Deferred Execution Status

**Test Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.`

- **Backend (`main website/Backend/tests/camera_turn_credentials.test.ts` — 6 suites):**
  1. Coturn template & entrypoint hardening (`use-auth-secret`, `no-cli`, `denied-peer-ip`, `chmod 600`, no `no-auth` / `web-admin`).
  2. Standard Coturn RFC 5766 HMAC-SHA1 generation matching `username` + Base64 HMAC digest without exposing shared secret.
  3. TTL clamping to shorter session expiration and fail-closed rejection / `TIMED_OUT` transition of expired sessions.
  4. Missing/placeholder secret rejection (`503 TURN_UNAVAILABLE`), production third-party host rejection, and `TURN_TLS_CERT_CONFIGURED` verification in `validateTurnConfiguration()` & `validateEnvironment()`.
  5. Unauthenticated `401`, cross-account `404`, session/camera mismatch `403`, revoked session `403`, missing entitlement `403`, linked device credential `200` (`:CAMERA` username + `no-store` header).
  6. Rate limiting (`5 req/min` -> 6th returns `429 RATE_LIMITED`), audit/log/error secret redaction, and Storage isolation.
- **Android (`WebRtcNativePeerEngineTest.kt` — added `test09`, `test10`, `test11`):**
  - `test09`: Parses backend JSON response cleanly; rejects camera mismatch, expired credentials, third-party relays, and invalid URI schemes.
  - `test10`: Confirms session-scoped volatile ICE storage clearing on `SessionTerminated` & `PeerDisconnected`, redaction from `getNativeDiagnosticSnapshot()`, and Storage active state preservation.
  - `test11`: Confirms expired credentials cannot be reused past `expiresAtEpochSec` and are pruned.

---

## 11. Deployment Dependencies and Unresolved Infrastructure Requirements

1. **External TURN VM / Container Provisioning:** A live Ubuntu/Linux node with static public IPv4 (and optional IPv6), DNS A/AAAA record for `TURN_REALM`, and cloud firewall allowing `3478 UDP/TCP`, `5349 TCP`, and `49152–65535 UDP` does not exist inside this codebase and must be provisioned by operations.
2. **TLS Certificates for `turns:`:** Let's Encrypt / CA certificates (`fullchain.pem`, `privkey.pem`) must be issued for the live TURN hostname before setting `TURN_TLS_ENABLED=true` and `TURN_TLS_CERT_CONFIGURED=true`.
3. **Runtime Secret Injection:** Identical 256-bit `TURN_SHARED_SECRET` values must be injected via secret manager into both Backend runtime environment and Coturn's `.env` before `POST /api/v1/cameras/:cameraId/turn-credentials` will return `200 OK` (until then it safely fails closed with `503 TURN_UNAVAILABLE`).

---

## 12. Actual Implemented Capabilities vs. Deferred Capabilities

| Capability | Status | Details |
| --- | --- | --- |
| Hardened Coturn deployment config (`infra/coturn/*`) | **Implemented (Deployment Artifacts)** | `use-auth-secret`, bounded `49152–65535` UDP relay, SSRF deny-list, `no-cli`, conditional TLS |
| Backend TURN config & production fail-closed validator | **Implemented** | `env.ts`, `turn_config.ts`, `env_validator.ts`, zero third-party/dev fallback |
| Authorized ephemeral TURN credential endpoint (`POST /api/v1/cameras/:cameraId/turn-credentials`) | **Implemented** | Session/camera/entitlement/concurrency checks, `5 req/min` limit, HMAC-SHA1 (`600s` max TTL), `no-store`, privacy-safe audit |
| Android ICE response parsing & volatile session clearing | **Implemented** | `TurnCredentialsResponseParser`, third-party/scheme guard, session revocation/expiry clearing |
| Live Coturn VM deployment, CA TLS certs, real `TURN_SHARED_SECRET` | **Deferred (Infrastructure Ops)** | Must be provisioned cleanly outside Git |
| Browser WebRTC viewer player UI & end-to-end SDP/TURN calling flow | **Deferred (Later Phase 22 batch)** | `Phase22MediaTransportGate.isPhase22Implemented` stays `false` |
| SFU / LiveKit, ABR, audio, cloud recording, runtime verification | **Deferred (Phases 23–28)** | Zero tests executed; deferred to Phase 28 |
