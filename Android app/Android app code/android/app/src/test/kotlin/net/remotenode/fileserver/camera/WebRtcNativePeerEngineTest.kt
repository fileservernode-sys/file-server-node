// Execution Policy: WRITE-ONLY. ZERO TESTS EXECUTED.
// Test Execution Status: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.

package net.remotenode.fileserver.camera

import net.remotenode.fileserver.PlatformSupervisorService
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class WebRtcNativePeerEngineTest {

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test01_sdp_guard_accepts_h264_constrained_baseline_and_rejects_mismatched_codecs() {
        val validSdp = listOf(
            "v=0",
            "o=- 1 2 IN IP4 127.0.0.1",
            "s=-",
            "t=0 0",
            "m=video 9 UDP/TLS/RTP/SAVPF 96",
            "a=fingerprint:sha-256 AA:BB:CC",
            "a=rtpmap:96 H264/90000",
            "a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f"
        ).joinToString("\r\n")

        val validRes = H264SdpNegotiationGuard.validateVideoSdp(validSdp)
        assertTrue(validRes.valid)
        assertEquals(listOf("42e01f"), validRes.matchedProfileLevelIds)

        val vp8OnlySdp = listOf(
            "v=0",
            "m=video 9 UDP/TLS/RTP/SAVPF 96",
            "a=fingerprint:sha-256 AA:BB:CC",
            "a=rtpmap:96 VP8/90000"
        ).joinToString("\r\n")
        val noH264 = H264SdpNegotiationGuard.validateVideoSdp(vp8OnlySdp)
        assertFalse(noH264.valid)
        assertEquals("SDP_CODEC_MISMATCH_NO_H264", noH264.errorCode)

        val highProfileOnlySdp = listOf(
            "v=0",
            "m=video 9 UDP/TLS/RTP/SAVPF 96",
            "a=fingerprint:sha-256 AA:BB:CC",
            "a=rtpmap:96 H264/90000",
            "a=fmtp:96 packetization-mode=1;profile-level-id=64001f"
        ).joinToString("\r\n")
        val incompatibleProfile = H264SdpNegotiationGuard.validateVideoSdp(highProfileOnlySdp)
        assertFalse(incompatibleProfile.valid)
        assertEquals("SDP_H264_PROFILE_INCOMPATIBLE", incompatibleProfile.errorCode)

        val missingDtls = listOf(
            "v=0",
            "m=video 9 UDP/TLS/RTP/SAVPF 96",
            "a=rtpmap:96 H264/90000"
        ).joinToString("\r\n")
        assertEquals("SDP_MISSING_DTLS_FINGERPRINT", H264SdpNegotiationGuard.validateVideoSdp(missingDtls).errorCode)
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test02_ice_candidate_buffering_flushes_only_after_remote_description_commit() {
        val sm = WebRtcSessionStateMachine(
            sessionId = "sess_ice",
            cameraId = "cam_1",
            captureGeneration = 4
        )

        // Pre-remote-SDP ICE candidate must buffer rather than fail
        val preCommit = sm.acceptOrBufferRemoteIceCandidate(
            expectedGeneration = 4,
            candidate = "candidate:1 1 UDP 2122252543 192.0.2.10 50000 typ host",
            sdpMid = "0",
            sdpMLineIndex = 0
        )
        assertTrue(preCommit.first)
        assertNull(preCommit.second)
        assertEquals(1, sm.bufferedCandidateCount())

        // Stale capture generation candidate must be rejected
        val staleCand = sm.acceptOrBufferRemoteIceCandidate(
            expectedGeneration = 3,
            candidate = "candidate:2 1 UDP 2122252543 192.0.2.11 50001 typ host",
            sdpMid = "0",
            sdpMLineIndex = 0
        )
        assertFalse(staleCand.first)
        assertEquals(1, sm.bufferedCandidateCount())

        // Committing remote description flushes buffered candidates cleanly
        val drained = sm.markRemoteDescriptionCommitted(expectedGeneration = 4)
        assertEquals(1, drained.size)
        assertEquals(0, sm.bufferedCandidateCount())
        assertTrue(sm.remoteDescriptionSet)

        // Subsequent candidate returns immediately for PeerConnection.addIceCandidate
        val postCommit = sm.acceptOrBufferRemoteIceCandidate(
            expectedGeneration = 4,
            candidate = "candidate:3 1 UDP 2122252543 192.0.2.12 50002 typ host",
            sdpMid = "0",
            sdpMLineIndex = 0
        )
        assertTrue(postCommit.first)
        assertNotNull(postCommit.second)

        sm.markDisposed()
        assertEquals(PeerSessionLifecyclePhase.DISPOSED, sm.phase)
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test03_h264_bridge_normalizes_avcc_sps_profile_and_enforces_bounded_keyframe_priority() {
        // AVCC 4-byte length prefixed SPS (42 e0 1f) + PPS
        val spsAvcc = byteArrayOf(
            0x00, 0x00, 0x00, 0x04,
            0x67, 0x42, 0xE0.toByte(), 0x1F
        )
        val profile = H264NalUtils.extractSpsProfileLevelIdHex(spsAvcc)
        assertEquals("42e01f", profile)
        assertTrue(H264NalUtils.isBrowserCompatibleBaselineProfile(profile))
        assertFalse(H264NalUtils.isBrowserCompatibleBaselineProfile("640028"))

        val annexBConfig = H264NalUtils.convertAvccToAnnexBIfNeeded(spsAvcc)
        assertTrue(H264NalUtils.startsWithAnnexBStartCode(annexBConfig))

        val queue = BoundedH264FrameQueue(maxCapacity = 3)
        assertTrue(queue.enqueue(EncodedVideoFramePacket(5, annexBConfig, byteArrayOf(0, 0, 0, 1, 0x65, 1), true, 100L)))
        assertTrue(queue.enqueue(EncodedVideoFramePacket(5, null, byteArrayOf(0, 0, 0, 1, 0x41, 2), false, 200L)))
        assertTrue(queue.enqueue(EncodedVideoFramePacket(5, null, byteArrayOf(0, 0, 0, 1, 0x41, 3), false, 300L)))
        // Exceeding capacity drops oldest delta frame while preserving initial keyframe
        assertTrue(queue.enqueue(EncodedVideoFramePacket(5, null, byteArrayOf(0, 0, 0, 1, 0x41, 4), false, 400L)))
        assertEquals(1L, queue.droppedFrameCount)

        // Polling with wrong generation discards stale items fail-closed
        assertNull(queue.pollNext(expectedGeneration = 6))
        assertEquals(0, queue.size())
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test04_fail_closed_ice_config_validator_rejects_missing_or_expired_turn() {
        val missing = FailClosedIceConfigValidator.validate(emptyList(), allowHostOnlyForTesting = false)
        assertFalse(missing.usable)
        assertEquals("ICE_CONFIG_UNAVAILABLE", missing.errorCode)

        val turnNoCreds = FailClosedIceConfigValidator.validate(
            listOf(IceServerDescriptor(urls = listOf("turn:turn.example.com:3478"), hasEphemeralCredentials = false)),
            nowEpochSec = 1000L
        )
        assertFalse(turnNoCreds.usable)
        assertEquals("TURN_CREDENTIALS_MISSING", turnNoCreds.errorCode)

        val turnExpired = FailClosedIceConfigValidator.validate(
            listOf(IceServerDescriptor(urls = listOf("turns:turn.example.com:5349"), hasEphemeralCredentials = true, expiresAtEpochSec = 999L)),
            nowEpochSec = 1000L
        )
        assertFalse(turnExpired.usable)
        assertEquals("TURN_CREDENTIALS_EXPIRED", turnExpired.errorCode)

        val valid = FailClosedIceConfigValidator.validate(
            listOf(IceServerDescriptor(urls = listOf("turns:turn.example.com:5349"), hasEphemeralCredentials = true, expiresAtEpochSec = 1600L)),
            nowEpochSec = 1000L
        )
        assertTrue(valid.usable)
        assertEquals(1, valid.validServers.size)
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test05_signaling_protocol_matches_backend_auth_and_rejects_media_payload_or_wrong_camera() {
        val authJson = JSONObject(CameraSignalingProtocol.buildCameraAuthJson("cam_1", "dev_1", "secret_tok"))
        assertEquals("1.0", authJson.getString("version"))
        assertEquals("SIGNALING_AUTH", authJson.getString("type"))
        assertEquals("CAMERA", authJson.getString("role"))
        assertEquals("cam_1", authJson.getString("cameraId"))

        assertTrue(CameraSignalingClient.isSecureSignalingUrl("wss://node.example.com/ws/camera-signaling"))
        assertFalse(CameraSignalingClient.isSecureSignalingUrl("ws://node.example.com/ws/camera-signaling"))
        assertTrue(CameraSignalingClient.isSecureSignalingUrl("ws://127.0.0.1:4000/ws/camera-signaling", allowInsecureDevLocalhost = true))
        assertFalse(CameraSignalingClient.isSecureSignalingUrl("wss://node.example.com/ws/wrong-path"))

        val forbiddenFrame = JSONObject().apply {
            put("version", "1.0")
            put("type", "WEBRTC_OFFER")
            put("cameraId", "cam_1")
            put("sessionId", "s1")
            put("dataBase64", "AAAA")
        }.toString()
        val rejectedMedia = CameraSignalingProtocol.parseIncomingMessage(forbiddenFrame, "cam_1")
        assertTrue(rejectedMedia is SignalingInboundEvent.ProtocolRejected)
        assertEquals("MEDIA_PAYLOAD_FORBIDDEN", (rejectedMedia as SignalingInboundEvent.ProtocolRejected).code)

        val mismatchedCamera = JSONObject().apply {
            put("version", "1.0")
            put("type", "SESSION_INITIATE")
            put("cameraId", "cam_other")
            put("sessionId", "s2")
            put("expiresAt", "2026-12-02T00:00:00Z")
        }.toString()
        val rejectedCam = CameraSignalingProtocol.parseIncomingMessage(mismatchedCamera, "cam_1")
        assertTrue(rejectedCam is SignalingInboundEvent.ProtocolRejected)
        assertEquals("CAMERA_MISMATCH", (rejectedCam as SignalingInboundEvent.ProtocolRejected).code)

        val authOk = JSONObject().apply {
            put("version", "1.0")
            put("type", "AUTH_OK")
            put("cameraId", "cam_1")
            put("signalingEpoch", 7L)
            put("activeViewers", 1)
        }.toString()
        val parsedAuth = CameraSignalingProtocol.parseIncomingMessage(authOk, "cam_1")
        assertTrue(parsedAuth is SignalingInboundEvent.AuthOk)
        assertEquals(7L, (parsedAuth as SignalingInboundEvent.AuthOk).epoch)
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test06_native_peer_adapter_diagnostics_contain_no_secrets_and_preserve_storage_isolation() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = false)

        val coord = PlatformSupervisorService.mediaSessionCoordinator
        val adapter = PlatformSupervisorService.nativeWebRtcPeerAdapter

        // Attempting to configure expired TURN credentials fails closed without affecting Storage
        val configured = PlatformSupervisorService.updateCameraIceServers(
            listOf(
                VolatileIceServerConfig(
                    urls = listOf("turns:turn.example.com:5349"),
                    username = "ephemeral_user",
                    credential = "super_secret_hmac_value",
                    expiresAtEpochSec = 1L
                )
            )
        )
        assertFalse(configured)

        val diagJson = JSONObject(adapter.getNativeDiagnosticSnapshot()).toString()
        assertFalse(diagJson.contains("super_secret_hmac_value"))
        assertFalse(diagJson.contains("ephemeral_user"))
        assertEquals(false, adapter.getNativeDiagnosticSnapshot()["iceConfigured"])
        assertTrue(coord.strategy.storageGatewayIsolated)

        // Supervisor destruction cleanup leaves Storage semantics crisp in isolated test state
        adapter.shutdownRuntimeResources("THERMAL_CRITICAL")
        assertTrue(PlatformSupervisorService.isStorageActive)
        assertEquals("RUNNING", PlatformSupervisorService.storageServerState)
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test07_viewer_fault_isolation_and_stale_generation_rejection() {
        val viewerA = WebRtcSessionStateMachine("sess_a", "cam_1", captureGeneration = 8)
        val viewerB = WebRtcSessionStateMachine("sess_b", "cam_1", captureGeneration = 8)

        val validOffer = listOf(
            "v=0",
            "m=video 9 UDP/TLS/RTP/SAVPF 96",
            "a=fingerprint:sha-256 AA:BB:CC",
            "a=rtpmap:96 H264/90000",
            "a=fmtp:96 packetization-mode=1;profile-level-id=42e01f"
        ).joinToString("\r\n")

        assertTrue(viewerA.markRemoteOfferAccepted(8, validOffer).valid)
        assertTrue(viewerB.markRemoteOfferAccepted(8, validOffer).valid)

        // Viewer A fails independently without mutating Viewer B
        viewerA.updatePeerConnectionState("FAILED", expectedGeneration = 8)
        assertEquals(PeerSessionLifecyclePhase.FAILED, viewerA.phase)
        assertEquals("PEER_CONNECTION_FAILED", viewerA.lastErrorCode)

        assertEquals(PeerSessionLifecyclePhase.OFFER_RECEIVED, viewerB.phase)
        assertEquals(
            MediaTransportState.CONNECTED_AWAITING_MEDIA,
            viewerB.updatePeerConnectionState("CONNECTED", expectedGeneration = 8)
        )

        // Stale capture generation callback against Viewer B must be rejected
        assertNull(viewerB.updateIceConnectionState("FAILED", expectedGeneration = 7))
        assertEquals(PeerSessionLifecyclePhase.CONNECTED, viewerB.phase)
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test08_uninitialized_native_adapter_fails_closed_on_session_creation() {
        PlatformSupervisorService.resetStateForTesting()
        val res = PlatformSupervisorService.mediaSessionCoordinator.createAuthorizedSession(
            AuthorizedMediaSessionRequest(
                cameraId = "cam_1",
                sessionId = "sess_no_native_factory",
                captureGeneration = 1,
                expiresAtMs = System.currentTimeMillis() + 60_000L,
                isAuthorized = true
            )
        )
        assertFalse(res.accepted)
        assertEquals("PEER_CONNECTION_FACTORY_UNINITIALIZED", res.errorCode)
        assertNull(res.session)
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test09_turn_response_parser_validates_ownership_and_rejects_expired_or_third_party_ice() {
        val nowSec = 1_800_000_000L
        val expSec = nowSec + 600L
        val backendPayload = """
            {
              "success": true,
              "data": {
                "cameraId": "cam_1",
                "sessionId": "cvs_1",
                "realm": "turn.zdexcloud.example",
                "ttlSeconds": 600,
                "expiresAtEpochSec": $expSec,
                "iceServers": [
                  { "urls": ["stun:turn.zdexcloud.example:3478"] },
                  {
                    "urls": ["turn:turn.zdexcloud.example:3478?transport=udp", "turns:turn.zdexcloud.example:5349?transport=tcp"],
                    "username": "${expSec}:usr_1:cvs_1:CAMERA",
                    "credential": "hmac_base64_value_here",
                    "hasEphemeralCredentials": true,
                    "expiresAtEpochSec": $expSec
                  }
                ]
              }
            }
        """.trimIndent()

        val valid = TurnCredentialsResponseParser.parseResponse(
            rawJson = backendPayload,
            expectedCameraId = "cam_1",
            expectedSessionId = "cvs_1",
            nowEpochSec = nowSec
        )
        assertTrue(valid.valid)
        assertEquals(2, valid.iceServers.size)
        assertEquals(expSec, valid.expiresAtEpochSec)

        // Camera or session mismatch must fail closed
        val camMismatch = TurnCredentialsResponseParser.parseResponse(
            rawJson = backendPayload,
            expectedCameraId = "cam_other",
            expectedSessionId = "cvs_1",
            nowEpochSec = nowSec
        )
        assertFalse(camMismatch.valid)
        assertEquals("TURN_CAMERA_MISMATCH", camMismatch.errorCode)

        // Expired credentials rejected fail-closed
        val expired = TurnCredentialsResponseParser.parseResponse(
            rawJson = backendPayload,
            expectedCameraId = "cam_1",
            expectedSessionId = "cvs_1",
            nowEpochSec = expSec + 1L
        )
        assertFalse(expired.valid)
        assertEquals("TURN_CREDENTIALS_EXPIRED", expired.errorCode)

        // Third-party public fallback host rejected
        val thirdParty = FailClosedIceConfigValidator.validate(
            servers = listOf(
                IceServerDescriptor(
                    urls = listOf("turn:openrelay.metered.ca:80"),
                    hasEphemeralCredentials = true,
                    expiresAtEpochSec = expSec
                )
            ),
            allowHostOnlyForTesting = false,
            nowEpochSec = nowSec
        )
        assertFalse(thirdParty.usable)
        assertEquals("ICE_THIRD_PARTY_FORBIDDEN", thirdParty.errorCode)

        // Invalid URI scheme rejected
        val badScheme = FailClosedIceConfigValidator.validate(
            servers = listOf(IceServerDescriptor(urls = listOf("http://turn.example.com"), hasEphemeralCredentials = false)),
            nowEpochSec = nowSec
        )
        assertFalse(badScheme.usable)
        assertEquals("ICE_URL_SCHEME_INVALID", badScheme.errorCode)
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test10_session_volatile_turn_credentials_cleared_on_revocation_termination_and_expiry() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = false)

        val adapter = PlatformSupervisorService.nativeWebRtcPeerAdapter
        val nowSec = System.currentTimeMillis() / 1000L
        val expSec = nowSec + 300L
        val jsonPayload = """
            {
              "cameraId": "cam_vol_1",
              "sessionId": "cvs_vol_1",
              "expiresAtEpochSec": $expSec,
              "iceServers": [
                {
                  "urls": ["turns:turn.zdexcloud.example:5349?transport=tcp"],
                  "username": "${expSec}:usr_1:cvs_vol_1:CAMERA",
                  "credential": "secret_ephemeral_hmac_tok",
                  "expiresAtEpochSec": $expSec
                }
              ]
            }
        """.trimIndent()

        val loaded = adapter.applyTurnCredentialsJsonForSession("cam_vol_1", "cvs_vol_1", jsonPayload, nowSec)
        assertTrue(loaded.usable)
        assertTrue(adapter.hasSessionIceCredentials("cvs_vol_1", nowSec))

        // Diagnostics expose non-secret readiness boolean ONLY, never raw URLs/username/credential
        val diagStr = JSONObject(adapter.getNativeDiagnosticSnapshot()).toString()
        assertFalse(diagStr.contains("secret_ephemeral_hmac_tok"))
        assertFalse(diagStr.contains("turn.zdexcloud.example"))
        assertEquals(true, adapter.getNativeDiagnosticSnapshot()["iceConfigured"])

        // Signaling termination clears session credentials immediately in volatile memory
        adapter.onSignalingEvent(SignalingInboundEvent.SessionTerminated("cam_vol_1", "cvs_vol_1", "REVOKED_BY_USER"))
        assertFalse(adapter.hasSessionIceCredentials("cvs_vol_1", nowSec))
        assertEquals(false, adapter.getNativeDiagnosticSnapshot()["iceConfigured"])

        // Reload and test expiry pruning + permanent peer disconnect cleanup
        assertTrue(adapter.applyTurnCredentialsJsonForSession("cam_vol_1", "cvs_vol_2", jsonPayload.replace("cvs_vol_1", "cvs_vol_2"), nowSec).usable)
        adapter.onSignalingEvent(SignalingInboundEvent.PeerDisconnected("cam_vol_1", "cvs_vol_2", temporary = false))
        assertFalse(adapter.hasSessionIceCredentials("cvs_vol_2", nowSec))

        // Storage state untouched
        assertTrue(PlatformSupervisorService.isStorageActive)
        assertEquals("RUNNING", PlatformSupervisorService.storageServerState)
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test11_expired_session_credentials_cannot_be_reused_after_deadline() {
        PlatformSupervisorService.resetStateForTesting()
        val adapter = PlatformSupervisorService.nativeWebRtcPeerAdapter
        val t0 = 1_850_000_000L
        val expSec = t0 + 100L

        val applied = adapter.setSessionVolatileIceServers(
            sessionId = "cvs_exp_reuse",
            servers = listOf(
                VolatileIceServerConfig(
                    urls = listOf("turn:turn.zdexcloud.example:3478?transport=udp"),
                    username = "${expSec}:usr_1:cvs_exp_reuse:CAMERA",
                    credential = "hmac_ephemeral_val",
                    expiresAtEpochSec = expSec
                )
            ),
            nowEpochSec = t0
        )
        assertTrue(applied.usable)
        assertTrue(adapter.hasSessionIceCredentials("cvs_exp_reuse", t0 + 50L))
        assertFalse(adapter.hasSessionIceCredentials("cvs_exp_reuse", expSec + 1L))

        adapter.pruneExpiredVolatileIceServers(expSec + 1L)
        assertFalse(adapter.hasSessionIceCredentials("cvs_exp_reuse", t0))
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test12_signaling_protocol_handles_superseded_disconnect_without_error() {
        val raw = JSONObject().apply {
            put("version", "1.0")
            put("type", "SIGNALING_DISCONNECTED")
            put("cameraId", "cam_1")
            put("code", "SESSION_SUPERSEDED")
            put("reason", "Newer camera signaling connection established")
        }.toString()

        val parsed = CameraSignalingProtocol.parseIncomingMessage(raw, "cam_1")
        assertTrue(parsed is SignalingInboundEvent.SignalingDisconnected)
        val evt = parsed as SignalingInboundEvent.SignalingDisconnected
        assertEquals("SESSION_SUPERSEDED", evt.code)
        assertEquals("cam_1", evt.cameraId)
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test13_camera_offer_json_and_browser_answer_guard_enforce_h264_and_viewer_isolation() {
        val offerSdp = listOf(
            "v=0",
            "m=video 9 UDP/TLS/RTP/SAVPF 96",
            "a=fingerprint:sha-256 AA:BB:CC:DD",
            "a=sendonly",
            "a=rtpmap:96 H264/90000",
            "a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f"
        ).joinToString("\r\n")

        val offerPayload = JSONObject(CameraSignalingProtocol.buildOfferJson("cam_1", "cvs_browser_1", offerSdp, renegotiation = false))
        assertEquals("WEBRTC_OFFER", offerPayload.getString("type"))
        assertEquals("offer", offerPayload.getString("sdpType"))
        assertEquals("cvs_browser_1", offerPayload.getString("sessionId"))

        // Compatible answer passes guard
        val goodAnswer = offerSdp.replace("a=sendonly", "a=recvonly")
        assertTrue(H264SdpNegotiationGuard.validateVideoSdp(goodAnswer).valid)

        // Browser answer dropping H264 for VP9 or downgrading profile fails closed cleanly
        val noH264Answer = goodAnswer.replace("H264/90000", "VP9/90000")
        assertEquals("SDP_CODEC_MISMATCH_NO_H264", H264SdpNegotiationGuard.validateVideoSdp(noH264Answer).errorCode)

        // Terminating failing viewer A never closes viewer B or affects Storage
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = true)
        val smA = WebRtcSessionStateMachine("cvs_browser_1", "cam_1", captureGeneration = 10)
        val smB = WebRtcSessionStateMachine("cvs_browser_2", "cam_1", captureGeneration = 10)
        smA.markFailed("SDP_CODEC_MISMATCH_NO_H264", "No H264")
        assertEquals(PeerSessionLifecyclePhase.FAILED, smA.phase)
        assertEquals(PeerSessionLifecyclePhase.CREATED, smB.phase)
        assertTrue(PlatformSupervisorService.isStorageActive)
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test14_signaling_client_enforces_jittered_backoff_and_six_attempt_exhaustion_cap() {
        assertEquals(6, CameraSignalingClient.MAX_RECONNECT_ATTEMPTS)
        assertEquals(10_000L, CameraSignalingClient.HEARTBEAT_INTERVAL_MS)
        assertEquals(1250L, CameraSignalingClient.computeReconnectDelayMs(0, 250L))
        assertEquals(2250L, CameraSignalingClient.computeReconnectDelayMs(1, 250L))
        assertEquals(4250L, CameraSignalingClient.computeReconnectDelayMs(2, 250L))
        assertEquals(8250L, CameraSignalingClient.computeReconnectDelayMs(3, 250L))
        assertEquals(16250L, CameraSignalingClient.computeReconnectDelayMs(4, 250L))
        assertEquals(31000L, CameraSignalingClient.computeReconnectDelayMs(5, 5000L))

        val states = mutableListOf<Triple<Boolean, Boolean, String?>>()
        val events = mutableListOf<SignalingInboundEvent>()
        val client = CameraSignalingClient(
            listener = object : CameraSignalingEventsListener {
                override fun onSignalingConnectionStateChanged(connected: Boolean, reconnecting: Boolean, reason: String?) {
                    states.add(Triple(connected, reconnecting, reason))
                }

                override fun onSignalingEvent(event: SignalingInboundEvent) {
                    events.add(event)
                }
            },
            jitterProvider = { 150L }
        )

        client.configureReconnectSessionForTesting(
            signalingUrl = "wss://api.zdexcloud.example/ws/camera-signaling",
            cameraId = "cam_retry_1",
            deviceId = "dev_1",
            credential = "dst_secret_retry",
            allowInsecureDevLocalhost = false
        )

        val expectedDelays = listOf(1150L, 2150L, 4150L, 8150L, 16150L, 30150L)
        for (i in 0 until 6) {
            assertTrue(client.simulateTransportDropForTesting(1006, "Drop $i"))
            assertEquals(i + 1, client.currentReconnectAttempt)
            assertEquals(expectedDelays[i], client.lastScheduledReconnectDelayMs)
            assertFalse(client.isReconnectExhausted)
            assertEquals(true, states.last().second)
        }

        // 7th failure reaches the strict 6-attempt ceiling and emits RECONNECT_EXHAUSTED
        assertTrue(client.simulateTransportDropForTesting(1006, "Drop 6"))
        assertTrue(client.isReconnectExhausted)
        assertEquals(Triple(false, false, "RECONNECT_EXHAUSTED"), states.last())
        assertTrue(events.any { it is SignalingInboundEvent.SignalingDisconnected && it.code == "RECONNECT_EXHAUSTED" })

        val pingJson = JSONObject(CameraSignalingProtocol.buildPingJson("cam_retry_1"))
        assertEquals("PING", pingJson.getString("type"))
        assertEquals("1.0", pingJson.getString("version"))
        client.dispose()
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test15_signaling_client_terminal_close_codes_never_trigger_reconnect() {
        val states = mutableListOf<Triple<Boolean, Boolean, String?>>()
        val client = CameraSignalingClient(
            listener = object : CameraSignalingEventsListener {
                override fun onSignalingConnectionStateChanged(connected: Boolean, reconnecting: Boolean, reason: String?) {
                    states.add(Triple(connected, reconnecting, reason))
                }

                override fun onSignalingEvent(event: SignalingInboundEvent) {}
            }
        )

        client.configureReconnectSessionForTesting(
            signalingUrl = "wss://api.zdexcloud.example/ws/camera-signaling",
            cameraId = "cam_term_1",
            deviceId = "dev_1",
            credential = "dst_secret_term",
            allowInsecureDevLocalhost = false
        )

        for (terminalCode in listOf(1000, 4401, 4403, 4409, 4500)) {
            assertFalse(client.simulateTransportDropForTesting(terminalCode, "Terminal $terminalCode"))
            assertEquals(0, client.currentReconnectAttempt)
            assertEquals(false, states.last().second)
        }
        client.dispose()
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test16_network_handoff_monitor_ignores_initial_bind_and_fences_stopped_generations() {
        val handoffs = mutableListOf<Triple<Int?, Long, String>>()
        val monitor = CameraNetworkHandoffMonitor(
            context = null,
            listener = CameraNetworkHandoffListener { capGen, monGen, summary ->
                handoffs.add(Triple(capGen, monGen, summary))
            },
            debounceMs = 0L
        )

        val gen1 = monitor.startMonitoring(captureGeneration = 11)
        // Initial network registration sets baseline without triggering ICE restart
        monitor.simulateNetworkChangeForTesting("NET_100:WIFI", "WIFI", immediateDispatch = true)
        assertEquals(0, handoffs.size)

        // Switching WIFI -> CELLULAR dispatches generation-stamped handoff once
        monitor.simulateNetworkChangeForTesting("NET_101:CELLULAR", "CELLULAR", immediateDispatch = true)
        assertEquals(1, handoffs.size)
        assertEquals(Triple(11, gen1, "CELLULAR"), handoffs[0])

        // Duplicate notification on same network must not fire again
        monitor.simulateNetworkChangeForTesting("NET_101:CELLULAR", "CELLULAR", immediateDispatch = true)
        assertEquals(1, handoffs.size)

        // After stopping monitor, further OS changes cannot fire
        assertTrue(monitor.stopMonitoring(gen1))
        monitor.simulateNetworkChangeForTesting("NET_102:WIFI", "WIFI", immediateDispatch = true)
        assertEquals(1, handoffs.size)
        monitor.dispose()
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test17_supervisor_camera_handoff_preserves_storage_and_adapter_enforces_reconnect_exhausted_state() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = true)

        val adapter = PlatformSupervisorService.nativeWebRtcPeerAdapter
        adapter.onSignalingEvent(
            SignalingInboundEvent.SignalingDisconnected(
                cameraId = "cam_1",
                code = "RECONNECT_EXHAUSTED",
                reason = "Exceeded maximum 6 consecutive signaling reconnect attempts"
            )
        )

        val diag = adapter.getNativeDiagnosticSnapshot()
        assertEquals(true, diag["isSignalingReconnectExhausted"])
        assertEquals(false, diag["isSignalingConnected"])
        assertEquals("RECONNECT_EXHAUSTED", diag["lastSignalingReason"])

        // Storage engine and service remain completely unaffected by Camera network handoffs or reconnect exhaustion
        val restarted = PlatformSupervisorService.handleCameraNetworkHandoff(captureGeneration = 1, transportSummary = "CELLULAR")
        assertEquals(0, restarted) // Zero prepared PeerConnections in JVM unit test; safe non-crashing no-op
        assertTrue(PlatformSupervisorService.isStorageActive)
        assertEquals("RUNNING", PlatformSupervisorService.storageServerState)

        // Recovering via SIGNALING_AUTH_OK clears RECONNECT_EXHAUSTED cleanly
        adapter.onSignalingEvent(SignalingInboundEvent.AuthOk(cameraId = "cam_1", epoch = 2L, activeViewers = 0))
        assertEquals(false, adapter.getNativeDiagnosticSnapshot()["isSignalingReconnectExhausted"])
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test18_turn_credential_client_derives_urls_safely_and_rejects_insecure_non_loopback_hosts() {
        assertEquals(
            "wss://api.zdexcloud.com/ws/camera-signaling",
            CameraTurnCredentialClient.deriveSignalingWebSocketUrl("https://api.zdexcloud.com/api/v1")
        )
        assertNull(
            CameraTurnCredentialClient.deriveSignalingWebSocketUrl(
                "http://10.0.2.2:4000/api/v1",
                allowInsecureDevLocalhost = false
            )
        )
        assertEquals(
            "ws://10.0.2.2:4000/ws/camera-signaling",
            CameraTurnCredentialClient.deriveSignalingWebSocketUrl(
                "http://10.0.2.2:4000/api/v1",
                allowInsecureDevLocalhost = true
            )
        )
        assertNull(
            CameraTurnCredentialClient.deriveSignalingWebSocketUrl(
                "http://untrusted.example.com/api/v1",
                allowInsecureDevLocalhost = true
            )
        )
        assertEquals(
            "https://api.zdexcloud.com/api/v1/cameras/cam_abc/turn-credentials",
            CameraTurnCredentialClient.buildTurnCredentialsEndpointUrl(
                "https://api.zdexcloud.com/api/v1/",
                "cam_abc"
            )
        )
        assertNull(
            CameraTurnCredentialClient.buildTurnCredentialsEndpointUrl(
                "http://untrusted.example.com/api/v1",
                "cam_abc",
                allowInsecureDevLocalhost = true
            )
        )
        assertTrue(CameraSignalingClient.isSecureSignalingUrl("ws://10.0.2.2:4000/ws/camera-signaling", true))
        assertFalse(CameraSignalingClient.isSecureSignalingUrl("ws://10.0.2.2:4000/ws/camera-signaling", false))
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test19_native_adapter_fetches_session_turn_credentials_on_session_initiate_and_guards_stale_generations() {
        val nowSec = System.currentTimeMillis() / 1000L
        val expSec = nowSec + 300L
        val futureIso = java.time.Instant.ofEpochSecond(expSec).toString()
        val fetchCalledLatch = java.util.concurrent.CountDownLatch(1)
        val staleStartLatch = java.util.concurrent.CountDownLatch(1)
        val staleReleaseLatch = java.util.concurrent.CountDownLatch(1)
        val staleDoneLatch = java.util.concurrent.CountDownLatch(1)
        val capturedArgs = mutableListOf<List<Any>>()

        val coordinator = CameraMediaSessionCoordinator()
        val adapter = WebRtcNativePeerAdapter(
            mediaCoordinatorProvider = { coordinator },
            keyframeRequestCallback = { true },
            allowHostOnlyForTesting = false,
            turnCredentialFetcher = { api, cam, dev, cred, sid, allowDev ->
                capturedArgs.add(listOf(api, cam, dev, cred, sid, allowDev))
                if (sid == "cvs_stale_2") {
                    staleStartLatch.countDown()
                    staleReleaseLatch.await(2, java.util.concurrent.TimeUnit.SECONDS)
                    staleDoneLatch.countDown()
                }
                val body = """
                    {
                      "success": true,
                      "data": {
                        "cameraId": "$cam",
                        "sessionId": "$sid",
                        "expiresAtEpochSec": $expSec,
                        "iceServers": [
                          {
                            "urls": ["turns:turn.zdexcloud.example:5349?transport=tcp"],
                            "username": "${expSec}:usr_1:$sid:CAMERA",
                            "credential": "secret_fetched_turn_hmac",
                            "expiresAtEpochSec": $expSec
                          }
                        ]
                      }
                    }
                """.trimIndent()
                if (sid == "cvs_async_1") {
                    fetchCalledLatch.countDown()
                }
                TurnCredentialFetchResult(success = true, rawBody = body)
            }
        )

        adapter.updateCaptureGenerationContext("cam_async", generation = 5, isHardwareEncoder = true)
        assertTrue(
            adapter.setControlPlaneConfig(
                apiBaseUrl = "https://api.zdexcloud.com/api/v1",
                cameraId = "cam_async",
                deviceId = "dev_async",
                credential = "dst_device_secret_1",
                allowInsecureDevLocalhost = false
            )
        )

        adapter.onSignalingEvent(
            SignalingInboundEvent.SessionInitiate(
                cameraId = "cam_async",
                sessionId = "cvs_async_1",
                expiresAtIso = futureIso,
                requestId = "req_1"
            )
        )

        assertTrue(fetchCalledLatch.await(2, java.util.concurrent.TimeUnit.SECONDS))
        Thread.sleep(50)
        assertEquals(listOf("https://api.zdexcloud.com/api/v1", "cam_async", "dev_async", "dst_device_secret_1", "cvs_async_1", false), capturedArgs.first())
        assertTrue(adapter.hasSessionIceCredentials("cvs_async_1", nowSec))
        assertFalse(JSONObject(adapter.getNativeDiagnosticSnapshot()).toString().contains("secret_fetched_turn_hmac"))

        // Now trigger second session and invalidate control plane while TURN fetch is in flight
        adapter.onSignalingEvent(
            SignalingInboundEvent.SessionInitiate(
                cameraId = "cam_async",
                sessionId = "cvs_stale_2",
                expiresAtIso = futureIso,
                requestId = "req_2"
            )
        )
        assertTrue(staleStartLatch.await(2, java.util.concurrent.TimeUnit.SECONDS))
        adapter.clearControlPlaneConfig()
        staleReleaseLatch.countDown()
        assertTrue(staleDoneLatch.await(2, java.util.concurrent.TimeUnit.SECONDS))
        Thread.sleep(50)
        assertFalse(adapter.hasSessionIceCredentials("cvs_stale_2", nowSec))
        adapter.dispose()
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test20_native_adapter_fails_closed_when_turn_fetch_fails_without_touching_storage() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = true)
        val futureIso = java.time.Instant.now().plusSeconds(300).toString()
        val latch = java.util.concurrent.CountDownLatch(1)

        val coordinator = CameraMediaSessionCoordinator()
        val adapter = WebRtcNativePeerAdapter(
            mediaCoordinatorProvider = { coordinator },
            keyframeRequestCallback = { true },
            allowHostOnlyForTesting = false,
            turnCredentialFetcher = { _, _, _, _, _, _ ->
                latch.countDown()
                TurnCredentialFetchResult(
                    success = false,
                    errorCode = "TURN_UNAVAILABLE",
                    errorMessage = "Coturn not provisioned"
                )
            }
        )
        adapter.updateCaptureGenerationContext("cam_fail", generation = 2, isHardwareEncoder = false)
        adapter.setControlPlaneConfig("https://api.zdexcloud.com/api/v1", "cam_fail", "dev_1", "dst_cred")
        adapter.onSignalingEvent(SignalingInboundEvent.SessionInitiate("cam_fail", "cvs_fail_1", futureIso, null))

        assertTrue(latch.await(2, java.util.concurrent.TimeUnit.SECONDS))
        Thread.sleep(40)
        assertFalse(adapter.hasSessionIceCredentials("cvs_fail_1"))
        assertTrue(PlatformSupervisorService.isStorageActive)
        assertEquals("RUNNING", PlatformSupervisorService.storageServerState)
        adapter.dispose()
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test21_supervisor_control_plane_config_clears_credentials_and_emits_ui_signaling_states() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = true)

        val observed = mutableListOf<Triple<Boolean, Boolean, String?>>()
        val listener = SignalingUiStateListener { connected, reconnecting, _, reason ->
            observed.add(Triple(connected, reconnecting, reason))
        }
        PlatformSupervisorService.setSignalingStateUiListener(listener)

        // Plaintext HTTP off-localhost must fail closed without storing control-plane credentials
        val rejected = PlatformSupervisorService.connectCameraSignaling(
            context = null,
            signalingUrl = "",
            cameraId = "cam_1",
            deviceId = "dev_1",
            credential = "dst_secret",
            allowInsecureDevLocalhost = false,
            apiBaseUrl = "http://api.insecure.example/api/v1"
        )
        assertFalse(rejected)
        assertFalse(PlatformSupervisorService.nativeWebRtcPeerAdapter.hasControlPlaneConfig())

        PlatformSupervisorService.nativeWebRtcPeerAdapter.setControlPlaneConfig(
            apiBaseUrl = "https://api.zdexcloud.com/api/v1",
            cameraId = "cam_1",
            deviceId = "dev_1",
            credential = "dst_secret",
            allowInsecureDevLocalhost = false
        )
        assertTrue(PlatformSupervisorService.nativeWebRtcPeerAdapter.hasControlPlaneConfig())

        PlatformSupervisorService.nativeWebRtcPeerAdapter.onSignalingConnectionStateChanged(
            connected = true,
            reconnecting = false,
            reason = null
        )
        assertTrue(observed.any { it.first })

        PlatformSupervisorService.disconnectCameraSignaling("TEST_STOP")
        assertFalse(PlatformSupervisorService.nativeWebRtcPeerAdapter.hasControlPlaneConfig())
        assertTrue(PlatformSupervisorService.isStorageActive)
        assertEquals("RUNNING", PlatformSupervisorService.storageServerState)
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test22_pre_encoded_h264_encoder_factory_deduplicates_and_cancels_pending_bindings_cleanly() {
        val factory = PreEncodedH264EncoderFactory(
            onKeyframeRequested = {},
            onEncodedUnitDelivered = { _, _ -> }
        )
        val queueA = BoundedH264FrameQueue()
        val queueB = BoundedH264FrameQueue()

        factory.enqueuePendingEncoderBinding("sess_A", 1, queueA, true)
        factory.enqueuePendingEncoderBinding("sess_A", 2, queueA, true)
        assertEquals(1, factory.pendingBindingCountForTesting())

        factory.enqueuePendingEncoderBinding("sess_B", 2, queueB, true)
        assertEquals(2, factory.pendingBindingCountForTesting())

        // Cancelled sess_A before native WebRTC invokes createEncoder must NOT leak onto sess_B
        assertTrue(factory.cancelPendingEncoderBinding("sess_A"))
        assertEquals(1, factory.pendingBindingCountForTesting())

        val packetB = EncodedVideoFramePacket(
            captureGeneration = 2,
            spsPpsConfig = byteArrayOf(0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xE0.toByte(), 0x1F),
            payload = byteArrayOf(0x00, 0x00, 0x00, 0x01, 0x65, 0x88.toByte()),
            isKeyFrame = true,
            presentationTimeUs = 1000L
        )
        queueB.enqueue(packetB)
        assertEquals(1, queueB.size())

        val h264Info = org.webrtc.VideoCodecInfo("H264", emptyMap())
        val created = factory.createEncoder(h264Info)
        assertNotNull(created)
        assertEquals(0, factory.pendingBindingCountForTesting())
        assertNull(factory.createEncoder(org.webrtc.VideoCodecInfo("VP8", emptyMap())))

        factory.enqueuePendingEncoderBinding("sess_C", 3, BoundedH264FrameQueue(), false)
        factory.clearPendingEncoderBindings()
        assertEquals(0, factory.pendingBindingCountForTesting())
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test23_ice_and_peer_connection_failed_states_revoke_coordinator_slots_cleanly() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = true)
        val closedIds = mutableListOf<String>()
        val coordinator = CameraMediaSessionCoordinator(
            peerAdapter = object : MediaTransportPeerAdapter {
                override val isMediaEngineAvailable: Boolean = true
                override fun preparePeerSession(request: AuthorizedMediaSessionRequest, cachedSpsPps: ByteArray?): Pair<Boolean, String?> =
                    Pair(true, null)
                override fun pushEncodedFrame(sessionId: String, packet: EncodedVideoFramePacket) {}
                override fun closePeerSession(sessionId: String, reason: String) {
                    closedIds.add("$sessionId:$reason")
                }
            },
            maxActiveSessions = 1
        )
        val futureMs = System.currentTimeMillis() + 60_000L
        assertTrue(
            coordinator.createAuthorizedSession(
                AuthorizedMediaSessionRequest("cam_1", "sess_slot_1", captureGeneration = 1, expiresAtMs = futureMs, isAuthorized = true)
            ).accepted
        )
        // Second viewer hits maxActiveSessions = 1 before failure cleanup
        assertEquals(
            "VIEWER_CAPACITY_EXCEEDED",
            coordinator.createAuthorizedSession(
                AuthorizedMediaSessionRequest("cam_1", "sess_slot_2", captureGeneration = 1, expiresAtMs = futureMs, isAuthorized = true)
            ).errorCode
        )

        val sm = WebRtcSessionStateMachine("sess_slot_1", "cam_1", captureGeneration = 1)
        assertEquals(MediaTransportState.FAILED, sm.updateIceConnectionState("FAILED", expectedGeneration = 1))
        assertTrue(coordinator.revokeSession("sess_slot_1", "ICE_FAILED"))
        assertTrue(closedIds.contains("sess_slot_1:ICE_FAILED"))

        // Slot is cleanly freed for new viewer session and Storage stays active
        assertTrue(
            coordinator.createAuthorizedSession(
                AuthorizedMediaSessionRequest("cam_1", "sess_slot_2", captureGeneration = 1, expiresAtMs = futureMs, isAuthorized = true)
            ).accepted
        )
        assertTrue(PlatformSupervisorService.isStorageActive)
    }
}
