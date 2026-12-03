# PHASE 22.2 — NATIVE WEBRTC DEPENDENCY & PEERCONNECTION ENGINE REPORT

**Parent Phase:** Phase 22 — Live Streaming Infrastructure  
**Prerequisite:** Phase 22.1 accepted (`CAMERA_WEBRTC_MEDIA_TRANSPORT_FOUNDATION`)  
**Execution Mode:** Focused Native WebRTC Implementation (Write-Only)  
**Test Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.`

---

## 1. Phase 22.2 Scope & Roadmap Alignment

Phase 22.2 implements the Android native WebRTC peer-connection engine and H.264 media bridge defined as the next step after Phase 22.1 in `docs/PHASE_19_4_CAMERA_TECHNICAL_FEASIBILITY_AUDIT_REPORT.md` and the Phase 22.1 foundation contracts.

Implemented in this batch:
1. Official native WebRTC Android dependency (`io.getstream:stream-webrtc-android:1.3.10`) in Gradle with explicit native ABI filters (`armeabi-v7a`, `arm64-v8a`, `x86_64`) and `minSdk >= 21`.
2. Pure-Kotlin H.264 Annex-B / AVCC & SPS `profile-level-id` extraction utilities and bounded keyframe-prioritizing queue (`H264FrameBridge.kt`).
3. Fail-closed Android signaling WebSocket protocol and reconnect client (`CameraSignalingClient.kt`) matching backend `main website/Backend/src/services/camera_signaling_service.ts` (`version = "1.0"`, `/ws/camera-signaling`).
4. Native `org.webrtc.*` PeerConnection engine, custom `PreEncodedH264WebRtcEncoder` / `PreEncodedH264EncoderFactory` (`SEND_ONLY` video transceiver), pure-Kotlin `H264SdpNegotiationGuard` and `WebRtcSessionStateMachine`, and `WebRtcNativePeerAdapter` (`WebRtcNativePeerEngine.kt`).
5. Keyframe demand (`PARAMETER_KEY_REQUEST_SYNC_FRAME`) and Baseline profile hint (`AVCProfileBaseline` on API 26+) in `MediaCodecEncoder.kt` + generation-checked `requestKeyFrameForGeneration` in `CameraCaptureEngine.kt`.
6. Clean wiring into `PlatformSupervisorService.kt` and `CameraEngineHandler.kt`, plus non-secret native diagnostic parsing (`NativeWebRtcEngineDiagnosticSummary`) in Dart (`camera_media_transport_foundation.dart`).

Out-of-scope features explicitly NOT implemented in Phase 22.2:
- Browser WebRTC viewer player / frontend UI (remains later Phase 22 / web batch).
- Backend Coturn deployment and `GET /api/v1/camera/turn-credentials` endpoint (fail-closed `FailClosedIceConfigValidator` enforces absence of valid ICE/TURN config cleanly).
- Multi-viewer SFU / LiveKit, adaptive bitrate ladder, cloud recording, audio capture/transmission, motion detection, or billing UI.

---

## 2. Native WebRTC Dependency Integration

Modified `Android app/Android app code/android/app/build.gradle.kts`:
- Updated `minSdk = maxOf(flutter.minSdkVersion, 21)`.
- Added explicit `ndk.abiFilters += listOf("armeabi-v7a", "arm64-v8a", "x86_64")` inside `defaultConfig` matching native Chromium/WebRTC `.so` (`libjingle_peerconnection_so.so`) architectures while keeping `x86_64` emulator support intact.
- Added `implementation("io.getstream:stream-webrtc-android:1.3.10")` (provides standard `org.webrtc.*` bindings under Apache 2.0 / BSD terms).
- Verified `pubspec.yaml` and Gradle contain zero conflicting `flutter_webrtc` plugins or duplicate WebRTC AARs, and existing `com.squareup.okhttp3:okhttp:4.12.0` is reused for signaling WebSockets.

---

## 3. PeerConnection Engine Architecture

Implemented in `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/WebRtcNativePeerEngine.kt`:

- **`WebRtcNativePeerAdapter`** implements both `MediaTransportPeerAdapter` and `CameraSignalingEventsListener`:
  - Initializes `PeerConnectionFactory` (`EglBase`, `PreEncodedH264EncoderFactory`, `DefaultVideoDecoderFactory`) on Android via `initialize(context)` while staying safely uninitialized (failing closed) when loaded in plain JVM unit-test environments without `libjingle_peerconnection_so.so`.
  - Creates one isolated `PeerConnection`, `VideoSource(false)`, `VideoTrack`, and `RtpTransceiver` (`SEND_ONLY` direction, UNIFIED_PLAN, MAXBUNDLE, RTCP_MUX REQUIRE) per authorized viewer session (up to `maxActiveViewersPerCamera = 5`).
  - Handles `handleSignalingOffer`, `createAndSendAnswer`, `handleSignalingAnswer`, `handleRemoteIceCandidate`, and `triggerIceRestart` (`peerConnection.restartIce()`).
- **`WebRtcSessionStateMachine`** (pure-Kotlin, thread-safe):
  - Enforces capture generation fencing (`captureGeneration == expectedGeneration`) on all SDP/ICE transitions and callbacks.
  - Buffers remote ICE candidates (capped at `MAX_BUFFERED_ICE_CANDIDATES = 64`) until `setRemoteDescription` completes (`markRemoteDescriptionCommitted`), then drains them cleanly for `PeerConnection.addIceCandidate(...)`.
  - Exposes non-secret sanitized snapshots via `toSanitizedDiagnosticMap()` (never exposing raw SDP bodies, ICE candidate strings, or TURN secrets).

---

## 4. H.264 MediaCodec Bridge & SDP Profile Verification

To preserve existing Camera2 surface budgets (`LEGACY`/`LIMITED` devices cannot open an extra hardware camera surface alongside Flutter Preview + `MediaCodecEncoder`), encoded H.264 packets from `MediaCodecEncoder` are bridged directly into WebRTC:

1. **`MediaCodecEncoder.kt`**:
   - Requests `MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline` on API 26+ (best-effort; caught safely if hardware encoder rejects profile override).
   - Exposes `requestKeyFrame()` issuing `Bundle().putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0)`.
2. **`CameraCaptureEngine.kt`**:
   - Exposes `requestKeyFrameForGeneration(expectedGeneration)` so WebRTC PLI/FIR or initial negotiation only requests IDR frames for the active capture generation.
3. **`H264FrameBridge.kt`**:
   - `H264NalUtils.convertAvccToAnnexBIfNeeded(...)` normalizes 4-byte length-prefixed AVCC buffers to Annex-B (`00 00 00 01`) when needed.
   - `H264NalUtils.extractSpsProfileLevelIdHex(...)` and `isBrowserCompatibleBaselineProfile(...)` validate SPS NAL type 7 for Constrained Baseline (`42e0xx`) or Baseline (`4200xx`).
   - `composeAccessUnitWithSpsPps(...)` ensures Annex-B SPS/PPS are prepended to keyframes if omitted by HAL.
   - `BoundedH264FrameQueue` (`DEFAULT_CAPACITY = 30`) enforces monotonic `presentationTimeNs` and evicts oldest delta frames before keyframes under backpressure.
4. **`PreEncodedH264WebRtcEncoder` & `PreEncodedH264EncoderFactory`**:
   - Advertises H.264 `profile-level-id=42e01f`, `level-asymmetry-allowed=1`, `packetization-mode=1`.
   - `WebRtcNativePeerAdapter.pushEncodedFrame(...)` enqueues packets into the session's `BoundedH264FrameQueue` and feeds a minimal `16x16` `JavaI420Buffer` pacing tick (`frame.release()` in `finally`) into `VideoSource.capturerObserver`, prompting WebRTC's RTP packetizer to invoke `PreEncodedH264WebRtcEncoder.encode(...)` and emit `EncodedImage` direct buffers (`VideoFrameKey` / `VideoFrameDelta`) with exact `captureTimeNs`.
5. **`H264SdpNegotiationGuard`**:
   - Rejects remote/local SDPs lacking `m=video` (or port 0), lacking `a=fingerprint:` (DTLS-SRTP), lacking H.264 `a=rtpmap`, or specifying incompatible non-Baseline `profile-level-id` values (e.g. `64001f`).

---

## 5. Camera Signaling Client Integration

Implemented in `Android app/Android app code/android/app/src/main/kotlin/net/remotenode/fileserver/camera/CameraSignalingClient.kt`:

- **Protocol Fidelity (`CameraSignalingProtocol`)**:
  - Matches `main website/Backend/src/services/camera_signaling_service.ts` `version = "1.0"`.
  - Emits `SIGNALING_AUTH` with `role = "CAMERA"`, `cameraId`, `deviceId`, `credential` (no browser `Origin` header required for `CAMERA` sockets).
  - Serializes `WEBRTC_OFFER`, `WEBRTC_ANSWER`, `ICE_CANDIDATE`, and `NEGOTIATION_FAILED`.
  - Parses server `AUTH_OK`, `SESSION_INITIATE`, `WEBRTC_OFFER`, `WEBRTC_ANSWER`, `ICE_CANDIDATE`, `SESSION_RESTART`, `SESSION_TERMINATE`, `PEER_DISCONNECTED`, and `ERROR`.
  - Fail-closed checks reject binary frames (`BINARY_FRAMES_NOT_SUPPORTED`), forbidden media keys (`MEDIA_PAYLOAD_FORBIDDEN`), wrong protocol version, mismatched `cameraId`, and oversized SDP (>32768) or ICE (>4096).
- **Transport Hardening (`CameraSignalingClient`)**:
  - `isSecureSignalingUrl` requires `wss://` and path ending `/ws/camera-signaling` (with explicit opt-in toggle for loopback `ws://127.0.0.1` / `localhost` development).
  - Bounded exponential reconnect backoff (`1000ms` up to `30000ms`), stale generation socket fencing, and zero logging of credentials, SDP, or ICE bodies.

---

## 6. Fail-Closed ICE/TURN Credential Handling

- `FailClosedIceConfigValidator` rejects:
  - Empty ICE configuration unless explicit `allowHostOnlyForTesting = true` (default `false` in production) -> `ICE_CONFIG_UNAVAILABLE`.
  - Any `turn:` / `turns:` server lacking ephemeral credentials -> `TURN_CREDENTIALS_MISSING`.
  - Any expired TURN credentials (`expiresAtEpochSec == null || expiresAtEpochSec <= nowEpochSec`) -> `TURN_CREDENTIALS_EXPIRED`.
- `VolatileIceServerConfig` holds credentials strictly in volatile memory inside `WebRtcNativePeerAdapter`, converts to non-secret `IceServerDescriptor` for validation, clears immediately on `disconnectCameraSignaling()` / `shutdownRuntimeResources()`, and never exposes usernames, passwords, or URLs in diagnostics or Dart state.

---

## 7. Generation Safety, Thermal Pause & Teardown Lifecycle

Wired into `PlatformSupervisorService.kt` and `CameraEngineHandler.kt`:
- `PlatformSupervisorService` owns a lazy `nativeWebRtcPeerAdapter` passed into `CameraMediaSessionCoordinator`, initialized via `ensureNativeWebRtcInitialized(context)` when `CameraEngineHandler` attaches or `PlatformSupervisorService.onCameraStarted(...)` runs.
- `CameraEngineHandler` updates `nativeWebRtcPeerAdapter.updateCaptureGenerationContext(...)` after `startCapture` and `switchCamera` and exposes sanitized `"nativeEngine"` state inside `handleGetMediaTransportFoundationState`.
- During thermal critical pause (`THERMAL_CRITICAL`), `PlatformSupervisorService` invalidates sessions for the affected capture generation (`invalidateForCaptureGeneration`), closing all active viewer PeerConnections for that generation.
- During `stopCameraEngine` and `onDestroy`, active peer sessions close deterministically on `ZdexWebRtcPeerExec`, signaling disconnects, volatile ICE credentials clear, and `shutdownRuntimeResources()` releases `PeerConnectionFactory` and `EglBase` while allowing safe re-initialization if the service restarts in the same Android process.

---

## 8. Storage Isolation & Security Preservation

- Storage (`LocalServerEngine`, `RemoteNodeTunnelManager`, `FOREGROUND_SERVICE_TYPE_SPECIAL_USE` / `DATA_SYNC`) shares zero locks with `WebRtcNativePeerAdapter` or `CameraMediaSessionCoordinator`.
- WebRTC initialization errors, SDP validation failures, ICE unavailability, or signaling disconnects remain strictly isolated to Camera media sessions and cannot degrade or stop Storage.
- `Phase22MediaTransportGate.isPhase22Implemented` remains `false` and `isBrowserCodecCompatibilityVerified` remains `false` so unverified media streaming is never misreported as live or certified.

---

## 9. Authoritative SFU Roadmap Reconciliation

Per `docs/PHASE_19_4_CAMERA_TECHNICAL_FEASIBILITY_AUDIT_REPORT.md`:
- **Section 6.1 & Section 6.2**: Phase 22 enforces **zero SFU** deployment (`P2P` + Coturn `TURN_RELAY`, max `5` viewers per camera), preserving end-to-end DTLS-SRTP media encryption across both direct P2P and Coturn relay.
- **Section 4.1, 6.1 & 11.1 Reconciliation**: Future migration to an SFU (specifically **LiveKit SFU**) is deferred to **Phase 23 / Phase 24** only if multi-viewer fan-out demand (>2 concurrent viewers) or cloud recording justifies server-side SFU infrastructure, at which point explicit E2EE boundaries apply (`isEndToEndAcrossFutureSfu == false` without separate SFrame/MLS key exchange).

---

## 10. Write-Only Tests Added & Execution Status

**Test Execution Status:** `NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.`

1. **`Android app/Android app code/android/app/src/test/kotlin/net/remotenode/fileserver/camera/WebRtcNativePeerEngineTest.kt`** (8 unit tests):
   - `test01_sdp_guard_accepts_h264_constrained_baseline_and_rejects_mismatched_codecs`
   - `test02_ice_candidate_buffering_flushes_only_after_remote_description_commit`
   - `test03_h264_bridge_normalizes_avcc_sps_profile_and_enforces_bounded_keyframe_priority`
   - `test04_fail_closed_ice_config_validator_rejects_missing_or_expired_turn`
   - `test05_signaling_protocol_matches_backend_auth_and_rejects_media_payload_or_wrong_camera`
   - `test06_native_peer_adapter_diagnostics_contain_no_secrets_and_preserve_storage_isolation`
   - `test07_viewer_fault_isolation_and_stale_generation_rejection`
   - `test08_uninitialized_native_adapter_fails_closed_on_session_creation`
2. **`Android app/Android app code/test/unit/camera_media_transport_foundation_test.dart`** (added test #5):
   - Verifies `NativeWebRtcEngineDiagnosticSummary` fail-closed parsing (`ICE_CONFIG_UNAVAILABLE`, SDK artifact metadata) while confirming `Phase22MediaTransportGate.isPhase22Implemented == false` and `isRemoteViewingCertified == false`.

---

## 11. Remaining Deferrals & Honest Readiness Limits

- **Build & Runtime Unverified:** Zero Gradle compiles, Kotlin tests, Flutter tests, or Android APK builds were run in Phase 22.2 (per write-only testing policy). Native JNI symbol loading (`libjingle_peerconnection_so.so`), actual `PeerConnectionFactory` creation on physical hardware/emulators, and `PreEncodedH264WebRtcEncoder` RTP packetization require Phase 28 on-device execution.
- **Browser Interoperability Pending:** Hardware H.264 encoder output compatibility (`isBrowserCodecCompatibilityVerified`) across real Chrome/Firefox/Safari WebRTC stacks cannot be verified purely from static code and stays `false` until live browser+device testing.
- **TURN Infrastructure Deferred:** No Coturn server or backend `/api/v1/camera/turn-credentials` endpoint exists yet; NAT traversal beyond LAN relies on that backend/infrastructure batch before end-to-end WAN streaming can be certified.
