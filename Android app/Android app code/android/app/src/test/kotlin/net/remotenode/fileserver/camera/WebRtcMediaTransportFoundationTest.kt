// Execution Policy: WRITE-ONLY. ZERO TESTS EXECUTED.
// Test Execution Status: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.

package net.remotenode.fileserver.camera

import net.remotenode.fileserver.PlatformSupervisorService
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList

private class FakeWorkingPeerAdapter(
    private val throwOnPushForSession: String? = null
) : MediaTransportPeerAdapter {
    override val isMediaEngineAvailable: Boolean = true
    val closedSessions = CopyOnWriteArrayList<Pair<String, String>>()
    val pushedFrames = CopyOnWriteArrayList<Pair<String, Int>>()

    override fun preparePeerSession(
        request: AuthorizedMediaSessionRequest,
        cachedSpsPps: ByteArray?
    ): Pair<Boolean, String?> = Pair(true, null)

    override fun pushEncodedFrame(sessionId: String, packet: EncodedVideoFramePacket) {
        if (throwOnPushForSession == sessionId) {
            throw RuntimeException("Simulated peer transport write error")
        }
        pushedFrames.add(sessionId to packet.captureGeneration)
    }

    override fun closePeerSession(sessionId: String, reason: String) {
        closedSessions.add(sessionId to reason)
    }
}

class WebRtcMediaTransportFoundationTest {

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test01_fail_closed_unimplemented_peer_adapter_prevents_fake_streaming() {
        val coord = CameraMediaSessionCoordinator()
        assertFalse(coord.strategy.mediaPipelineImplemented)
        assertTrue(coord.strategy.controlPlaneSeparated)
        assertTrue(coord.strategy.storageGatewayIsolated)
        assertFalse(coord.strategy.audioSupportedInV1)

        val result = coord.createAuthorizedSession(
            AuthorizedMediaSessionRequest(
                cameraId = "cam_1",
                sessionId = "sess_1",
                captureGeneration = 1,
                expiresAtMs = System.currentTimeMillis() + 60_000L,
                isAuthorized = true
            )
        )

        assertFalse(result.accepted)
        assertEquals("WEBRTC_PEER_ENGINE_NOT_INTEGRATED", result.errorCode)
        assertNull(result.session)
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test02_unauthorized_and_expired_requests_cannot_create_media_session() {
        var nowMs = 1_700_000_000_000L
        val coord = CameraMediaSessionCoordinator(
            peerAdapter = FakeWorkingPeerAdapter(),
            clockMs = { nowMs }
        )

        val unauth = coord.createAuthorizedSession(
            AuthorizedMediaSessionRequest(
                cameraId = "cam_1",
                sessionId = "sess_unauth",
                captureGeneration = 2,
                expiresAtMs = nowMs + 60_000L,
                isAuthorized = false
            )
        )
        assertFalse(unauth.accepted)
        assertEquals("VIEWER_UNAUTHORIZED", unauth.errorCode)

        val expired = coord.createAuthorizedSession(
            AuthorizedMediaSessionRequest(
                cameraId = "cam_1",
                sessionId = "sess_expired",
                captureGeneration = 2,
                expiresAtMs = nowMs - 1L,
                isAuthorized = true
            )
        )
        assertFalse(expired.accepted)
        assertEquals("SESSION_TOKEN_EXPIRED", expired.errorCode)
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test03_streaming_confirmation_requires_real_sps_pps_and_forwarded_frames() {
        var nowMs = 1_700_000_000_000L
        val adapter = FakeWorkingPeerAdapter()
        val coord = CameraMediaSessionCoordinator(
            peerAdapter = adapter,
            clockMs = { nowMs }
        )

        val created = coord.createAuthorizedSession(
            AuthorizedMediaSessionRequest(
                cameraId = "cam_1",
                sessionId = "sess_live",
                captureGeneration = 3,
                expiresAtMs = nowMs + 60_000L,
                isAuthorized = true
            )
        )
        assertTrue(created.accepted)
        assertFalse(coord.markMediaDeliveryConfirmed("sess_live", captureGeneration = 3))

        // Handshake/ICE connected without video frames still cannot claim STREAMING_CONFIRMED
        assertTrue(coord.updateSessionState("sess_live", MediaTransportState.CONNECTED_AWAITING_MEDIA, 3))
        assertFalse(coord.getSession("sess_live")!!.isRemoteStreamingConfirmed)

        // Supply SPS/PPS + real H.264 access unit for generation 3
        coord.onSpsPpsConfig(3, byteArrayOf(0x00, 0x00, 0x00, 0x01, 0x67))
        coord.onEncodedVideoFrame(
            EncodedVideoFramePacket(
                captureGeneration = 3,
                spsPpsConfig = byteArrayOf(0x00, 0x00, 0x00, 0x01, 0x67),
                payload = byteArrayOf(0x00, 0x00, 0x00, 0x01, 0x65, 0x01),
                isKeyFrame = true,
                presentationTimeUs = 1_000L
            )
        )

        assertTrue(coord.markMediaDeliveryConfirmed("sess_live", captureGeneration = 3))
        val active = coord.getSession("sess_live")!!
        assertTrue(active.isRemoteStreamingConfirmed)
        assertEquals(1L, active.forwardedFrameCount)
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test04_generation_invalidation_and_revocation_preserve_storage_lifecycle() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = true)

        var nowMs = 1_700_000_000_000L
        val adapter = FakeWorkingPeerAdapter()
        val coord = CameraMediaSessionCoordinator(peerAdapter = adapter, clockMs = { nowMs })

        coord.onSpsPpsConfig(10, byteArrayOf(0x00, 0x00, 0x00, 0x01, 0x67))
        coord.createAuthorizedSession(
            AuthorizedMediaSessionRequest(
                cameraId = "cam_1",
                sessionId = "sess_10",
                captureGeneration = 10,
                expiresAtMs = nowMs + 60_000L,
                isAuthorized = true
            )
        )

        // Stale capture generation packets must not advance sess_10
        coord.onEncodedVideoFrame(
            EncodedVideoFramePacket(9, null, byteArrayOf(1, 2, 3), false, 500L)
        )
        assertEquals(0L, coord.getSession("sess_10")!!.forwardedFrameCount)

        // Revoking session or invalidating capture generation leaves Storage completely untouched
        assertEquals(1, coord.invalidateForCaptureGeneration(10, "CAPTURE_STOPPED"))
        assertNull(coord.getSession("sess_10"))
        assertTrue(adapter.closedSessions.any { it.first == "sess_10" && it.second == "CAPTURE_STOPPED" })
        assertTrue(PlatformSupervisorService.isStorageActive)
        assertEquals("RUNNING", PlatformSupervisorService.storageServerState)
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test05_failing_peer_adapter_isolates_failure_to_single_session() {
        var nowMs = 1_700_000_000_000L
        val adapter = FakeWorkingPeerAdapter(throwOnPushForSession = "sess_bad")
        val coord = CameraMediaSessionCoordinator(peerAdapter = adapter, clockMs = { nowMs })

        coord.onSpsPpsConfig(7, byteArrayOf(0x00, 0x00, 0x00, 0x01, 0x67))
        coord.createAuthorizedSession(
            AuthorizedMediaSessionRequest("cam_1", "sess_bad", 7, nowMs + 60_000L, true)
        )
        coord.createAuthorizedSession(
            AuthorizedMediaSessionRequest("cam_1", "sess_good", 7, nowMs + 60_000L, true)
        )

        // Pushing encoded frame must NOT throw to MediaCodecEncoder / CameraCaptureEngine
        coord.onEncodedVideoFrame(
            EncodedVideoFramePacket(7, null, byteArrayOf(0x01, 0x02), true, 2_000L)
        )

        assertNull(coord.getSession("sess_bad"))
        assertNotNull(coord.getSession("sess_good"))
        assertEquals(1L, coord.getSession("sess_good")!!.forwardedFrameCount)
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test06_encoder_availability_never_claims_browser_compatibility_or_sfu_e2ee() {
        val coord = CameraMediaSessionCoordinator()
        coord.updateEncoderMetadata(
            isHardwareEncoderAvailable = true,
            selectedCodecName = "c2.qti.avc.encoder",
            isBrowserCodecCompatibilityVerified = false
        )

        val state = coord.getFoundationDiagnosticState()
        val codecMap = state["codecProfile"] as Map<*, *>
        val strategyMap = state["strategy"] as Map<*, *>

        assertEquals(true, codecMap["isHardwareEncoderAvailable"])
        assertEquals(false, codecMap["isBrowserCodecCompatibilityVerified"])
        assertEquals(false, strategyMap["mediaPipelineImplemented"])
        assertEquals(false, strategyMap["endToEndAcrossFutureSfu"])
        assertEquals(true, strategyMap["endToEndAcrossDirectAndTurnRelay"])
    }
}
