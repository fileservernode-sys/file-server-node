# Phase 22.1 — WebRTC Media Transport Foundation & Architecture Report

**Parent Phase:** Phase 22 — Live Streaming Infrastructure  
**Prerequisite:** Phase 21.7.3  
**Execution Mode:** Repository Audit + Roadmap-Defined Foundation Implementation  
**Test Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.`

---

## 1. Authoritative Phase 22.1 Scope and Acceptance Criteria

Static inspection of all repository documentation confirms that no standalone `"Phase 22.1"` specification file exists; instead, Phase 22 boundaries and security requirements are defined across:
- `docs/PHASE_19_4_CAMERA_TECHNICAL_FEASIBILITY_AUDIT_REPORT.md` (Sections 9–12: `Phase 22: WebRTC, Coturn & Traversal`, DTLS-SRTP media plane decoupled from Storage Gateway, native Android WebRTC AAR vs `io.getstream:stream-webrtc-android`, Coturn STUN/TURN, V1 video-only)
- `docs/PHASE_19_5_CAMERA_SECURITY_PRIVACY_ARCHITECTURE_REPORT.md` (zero-trust `cvt_` viewing tokens, separation from Storage `ServerInstance`, transport-level DTLS-SRTP vs SFU encryption honesty, `<= 5s` session revocation)
- `docs/PHASE_20_2_CAMERA_BACKEND_API_FOUNDATION_REPORT.md`, `docs/PHASE_20_5_CAMERA_SIGNALING_IMPLEMENTATION_REPORT.md`, and `docs/PHASE_20_5_1_CAMERA_SIGNALING_SECURITY_AND_CONCURRENCY_REPORT.md`
- `Android app/Android app code/lib/features/camera/domain/entities/camera_connection_status.dart` (`Phase22MediaTransportGate`, `RemoteMediaTransportState`, `Phase22CertificationToken`)

**Missing Roadmap Gap Documented:** Because no repository file breaks Phase 22 into numbered `22.1`/`22.2` sub-tasks, this Phase 22.1 batch implements strictly the foundational architecture, encoder output bridge, session coordination, fail-closed gating, and non-secret backend capability contracts without absorbing deferred `22.2+` deliverables (Coturn deployment, WebRTC Gradle dependency bundling, SFU, adaptive bitrate, browser video player UI, or audio).

---

## 2. Initial Android, Backend, and Website Audit

- **Android (`Android app/Android app code`)**:
  - `CameraCaptureEngine.kt` and `MediaCodecEncoder.kt` produced Surface-backed H.264 (`video/avc`) access units (`onCodecConfig`, `onEncodedFrame`), but `CameraCaptureEngine` (`L346–352`) left `onEncodedFrame(...) {}` empty and only logged `onCodecConfig(...)`.
  - Zero WebRTC dependencies existed in `android/app/build.gradle.kts` or `pubspec.yaml`; zero native WebRTC session coordinator or `/ws/camera-signaling` client existed.
  - `Phase22MediaTransportGate.isPhase22Implemented` (`camera_connection_status.dart`) was hard-locked `false`.
- **Backend (`main website/Backend`)**:
  - Control-plane REST (`src/routes/camera.ts`, `src/services/camera_service.ts`, `src/services/camera_lifecycle_service.ts`) and `/ws/camera-signaling` (`src/services/camera_signaling_service.ts`) were implemented for authentication, `cvt_` viewing tokens (15-min TTL), device auth (`DeviceAuthCredential` / `dst_`), TLS/Origin hardening, monotonic epoch eviction, concurrency slot ceilings, and binary/media-payload rejection (`MEDIA_PAYLOAD_FORBIDDEN`).
  - `schema.prisma` (`CameraStreamSession`, `CameraTransportType`) and `env.ts` had no TURN server deployment variables, no TURN secret, and no backend media-foundation descriptor or fail-closed media-activation contract.
- **Website (`main website/Frontend`)**:
  - Inspected `Frontend/pages/*.html` and `Frontend/js/*.js`: **zero** Camera dashboard, WebRTC player (`RTCPeerConnection`), `/ws/camera-signaling` browser client, or `view-token` consumer exists yet (only marketing FAQ reference to QR scanning and Storage server pages exist).

---

## 3. Existing Media / Signaling Components and Actual Capabilities

| Component | Actual Verified Capability | Limitation |
| --- | --- | --- |
| `CameraCaptureEngine.kt` + `MediaCodecEncoder.kt` | Produces live Camera2 frames and Surface-input H.264 (`video/avc`) SPS/PPS + NAL payloads | Previously discarded `onEncodedFrame`; bitrate fixed at `prepare()` |
| `PlatformSupervisorService.kt` | Single FGS owner (`dataSync\|specialUse\|camera`), thermal/memory safety, isolated Storage & Camera lifecycles | Previously had no media session coordinator attached |
| `camera_signaling_service.ts` | Authenticated JSON `version: "1.0"` control plane on `/ws/camera-signaling` (`WEBRTC_OFFER`, `WEBRTC_ANSWER`, `ICE_CANDIDATE`, `SESSION_RESTART`, `SESSION_TERMINATE`) | Carries control messages only (`MEDIA_PAYLOAD_FORBIDDEN` blocks media bytes); never deploys TURN/SFU |
| `camera_service.ts` + `camera_lifecycle_service.ts` | Issues `cvt_` viewing tokens (`POST /view-token`), revokes sessions (`POST /revoke`), blocks `STREAMING` without an `ACTIVE` session | Does not confirm physical media frames on its own |
| `camera_connection_status.dart` | Enforces fail-closed `Phase22MediaTransportGate.isPhase22Implemented == false` | Prevents false "Live Streaming" claims |

---

## 4. Architecture Selected and Why It Fits the Repository

- **Selected Strategy:** Direct Android native WebRTC peer transport (`ANDROID_NATIVE_WEBRTC_PEER_CONNECTION`, candidate library `io.getstream:stream-webrtc-android` deferred to Phase 22.2 Gradle integration) feeding encoded Camera2/`MediaCodecEncoder` H.264 frames directly from `PlatformSupervisorService`-owned `CameraCaptureEngine` to authorized browser viewers over DTLS-SRTP (P2P first, Coturn TURN relay in Phase 22.2+, optional SFU in Phase 24).
- **Why It Fits:**
  - Keeps Flutter UI cleanly decoupled from high-rate encoded video buffers (zero PlatformChannel frame copying).
  - Keeps Camera2 capture and `MediaCodecEncoder` independent of per-viewer transport failures and isolates media completely from Storage `LocalServerEngine` and `RemoteNodeTunnelManager` (`/tunnel`).
  - Reuses `/ws/camera-signaling` strictly for control plane (auth, `cvt_`, SDP/ICE), avoiding a parallel auth or signaling stack.

---

## 5. Exact Files and Methods Modified / Created

| File | Changes / Symbols |
| --- | --- |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/WebRtcMediaTransportFoundation.kt` (NEW) | Added `MediaTransportState`, `WebRtcTransportType`, `IceTransportPolicyMode`, `MediaEncryptionMode`, `MediaCodecProfileSpec`, `WebRtcStrategyDescriptor`, `IceServerDescriptor`, `EncodedVideoFramePacket`, `EncodedVideoSink`, `AuthorizedMediaSessionRequest`, `MediaSessionCreateResult`, `MediaTransportPeerAdapter`, `UnimplementedWebRtcPeerAdapter`, `MediaTransportSession`, and `CameraMediaSessionCoordinator` |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraCaptureEngine.kt` | Added `attachEncodedVideoSink()`, `detachEncodedVideoSink()`, `encodedVideoSink`, `latestSpsPpsConfig`; wired `onCodecConfig`, `onEncodedFrame`, and `stopCapture()` generation invalidation cleanly without breaking capture/preview |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/PlatformSupervisorService.kt` | Added `mediaSessionCoordinator = CameraMediaSessionCoordinator()`; invalidated matching generation / sessions in `pauseCameraForThermalCriticalLockedAndStop()`, `handleStopCamera()`, `handleDataSyncTimeout()`, `onDestroy()`, and `resetStateForTesting()` |
| `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraEngineHandler.kt` | Attached `PlatformSupervisorService.mediaSessionCoordinator` as `EncodedVideoSink` on `captureEngine`; added `"getMediaTransportFoundationState"` MethodChannel handler (`handleGetMediaTransportFoundationState()`) preserving `isBrowserCodecCompatibilityVerified = false` |
| `Android app/Android app code/lib/features/camera/domain/entities/camera_media_transport_foundation.dart` (NEW) | Added `WebRtcTransportProtocol`, `MediaEncryptionClassification`, `CameraCodecNegotiationProfile`, `CameraMediaSessionState`, `CameraMediaTransportArchitecture`, `CameraMediaSessionSummary`, `CameraMediaTransportSource` |
| `Android app/Android app code/lib/features/camera/domain/services/camera_capture_service.dart` | Implemented `CameraMediaTransportSource.getMediaTransportFoundationState()` on `PlatformCameraCaptureService` |
| `main website/Backend/src/services/camera_webrtc_architecture.ts` (NEW) | Added `WebRtcMediaFoundationDescriptor`, `getNonSecretMediaFoundationDescriptor()`, `inspectH264SdpNegotiationContract()`, `evaluateMediaSessionActivationGate()` |
| `main website/Backend/src/routes/camera.ts` | Extended `GET /api/v1/cameras/:cameraId/signaling` response with non-secret `mediaFoundation` metadata |
| `Android app/Android app code/android/app/src/test/kotlin/net/remotenode/fileserver/camera/WebRtcMediaTransportFoundationTest.kt` (NEW) | Added 6 write-only Kotlin foundation unit tests |
| `Android app/Android app code/test/unit/camera_media_transport_foundation_test.dart` (NEW) | Added 4 write-only Dart foundation unit tests |
| `main website/Backend/tests/camera_webrtc_architecture.test.ts` (NEW) | Added 3 write-only Backend architecture/gating tests |

---

## 6. Media-Session and Authorization Boundaries

- Creating an Android media session (`CameraMediaSessionCoordinator.createAuthorizedSession`) requires `isAuthorized == true`, non-empty `cameraId`/`sessionId`, active `captureGeneration > 0`, unexpired `expiresAtMs > now`, and concurrency `<= 5` active viewers.
- Default `UnimplementedWebRtcPeerAdapter` fails closed with `WEBRTC_PEER_ENGINE_NOT_INTEGRATED` until real peer transport is integrated in Phase 22.2+.
- On both Android (`MediaTransportSession.isRemoteStreamingConfirmed`) and Dart (`CameraMediaSessionSummary.canPromoteToStreaming`) and Backend (`evaluateMediaSessionActivationGate`), streaming promotion requires: (a) `mediaPipelineImplemented == true`, (b) valid non-expired session & `CAMERA_STREAMING` entitlement, (c) ICE connected, and (d) confirmed SPS/PPS + real forwarded video frames.
- Stopping Camera, hitting thermal critical pause, `DATA_SYNC` timeout, or `onDestroy()` immediately invalidates affected capture generations or all active media sessions.

---

## 7. Storage Isolation Evidence

- Zero modifications to `LocalServerEngine.kt`, `RemoteNodeTunnelManager.kt`, `RemoteNodeServerService.kt` Storage behavior, `src/gateway/gateway_service.ts`, or Storage billing/auth routes.
- Media sinks and session coordinators live exclusively inside `net.remotenode.fileserver.camera.*` and `PlatformSupervisorService.mediaSessionCoordinator` with a dedicated leaf `sessionLock`; failing peer adapters terminate only the offending viewer session and cannot stop `LocalServerEngine`, `RemoteNodeTunnelManager`, or `CameraCaptureEngine`.

---

## 8. Security and Credential-Handling Details

- Raw `cvt_` viewing tokens, `DeviceAuthCredential` secrets, raw SPS/PPS bytes, SDP strings, and ICE candidates/passwords are **never** returned in `getMediaTransportFoundationState()` or `GET /cameras/:cameraId/signaling` `mediaFoundation`.
- No hardcoded or placeholder TURN credentials were added; TURN HMAC-SHA1 credential issuance remains marked `DEFERRED_TO_PHASE_22_2` with `turnCredentialTtlSeconds: 600`.
- `MediaEncryptionMode.DTLS_SRTP_TRANSPORT` / `MediaEncryptionClassification.dtlsSrtpTransport` explicitly records `isEndToEndAcrossDirectAndTurnRelay = true` and `isEndToEndAcrossFutureSfu = false` so application-layer E2EE is not falsely claimed for future SFUs.

---

## 9. Tests Authored and Execution Status

**Test Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.`

- **`WebRtcMediaTransportFoundationTest.kt`:** `test01`–`test06` (fail-closed unimplemented adapter, unauthorized/expired rejection, SPS/PPS + frame confirmation gating, generation invalidation & Storage isolation, failing-peer fault isolation, honest H.264/SFU metadata).
- **`test/unit/camera_media_transport_foundation_test.dart`:** 4 tests verifying `Phase22MediaTransportGate.isPhase22Implemented == false`, H.264 compatibility non-assumption, blocked streaming promotion, and DTLS-SRTP encryption metadata.
- **`main website/Backend/tests/camera_webrtc_architecture.test.ts`:** 3 tests verifying non-secret foundation descriptor, H.264 SDP contract inspector (`42e01f` + `a=fingerprint:`), and fail-closed `evaluateMediaSessionActivationGate`.

---

## 10. Static Inspection Findings

- Confirmed `Phase22MediaTransportGate.isPhase22Implemented` remains `false` in `camera_connection_status.dart`.
- Confirmed `CameraCaptureEngine` `onCodecConfig`/`onEncodedFrame` callbacks wrap sink invocation in `try/catch` and release `MediaCodec` output buffers inside `MediaCodecEncoder`'s existing `finally` block.
- Confirmed `GET /cameras/:cameraId/signaling` keeps existing `signaling` keys untouched while adding non-secret `mediaFoundation`.
- Confirmed zero compilers, builds, Gradle tasks, Flutter tests, or backend test runners were executed.

---

## 11. Remaining Dependencies for Subsequent Phase 22 Batches

1. **Phase 22.2 (Native WebRTC Dependency & PeerConnection Engine):** Bundle vetted WebRTC AAR (e.g., `io.getstream:stream-webrtc-android`) in `build.gradle.kts`, implement real `MediaTransportPeerAdapter` wrapping `PeerConnectionFactory` / `VideoEncoder` H.264 bridge, and wire `/ws/camera-signaling` client on Android.
2. **STUN/TURN Provisioning & Ephemeral HMAC Credentials:** Deploy Coturn (`3478`/`5349`/`443`), configure backend HMAC-SHA1 secret env validation, and implement authorized ephemeral TURN credential endpoint.
3. **Browser Viewer & Renegotiation / ICE Restart Resilience (Phase 22.x / 23):** Implement browser `RTCPeerConnection` + `<video>` playback consumer, ICE restart/network handoff recovery, adaptive quality feedback, and multi-viewer scaling (SFU if justified).
4. **End-to-End Verification & Media Certification (Phase 22 Final / Phase 28):** Only after physical P2P/TURN frame delivery is verified on devices can `Phase22MediaTransportGate` be unlocked.

---

## 12. Capability Readiness Classification

| Capability | Classification |
| --- | --- |
| Android Camera2 capture + Surface H.264 encoding (`CameraCaptureEngine`, `MediaCodecEncoder`) | **Implemented (Local Capture & Encoding)** |
| Android `EncodedVideoSink` hook + `CameraMediaSessionCoordinator` + `getMediaTransportFoundationState` | **Implemented (Phase 22.1 Foundation)** |
| Backend REST APIs, `cvt_` viewing tokens, `/ws/camera-signaling` control plane, `mediaFoundation` metadata & SDP contract inspector | **Implemented (Control Plane & 22.1 Contract)** |
| H.264 browser compatibility & end-to-end DTLS-SRTP media delivery across P2P/TURN | **Partially Implemented (Contracts & gates present; WebRTC AAR & Coturn deferred to Phase 22.2+)** |
| Live WebRTC PeerConnection (`RTCPeerConnection` on Android & Browser), STUN/TURN deployment, SFU, adaptive bitrate, audio, recording | **Not Yet Implemented (Deferred per Roadmap)** |
