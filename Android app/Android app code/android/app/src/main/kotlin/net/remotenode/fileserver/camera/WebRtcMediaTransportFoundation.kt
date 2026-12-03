package net.remotenode.fileserver.camera

import android.util.Log
import java.util.concurrent.ConcurrentHashMap

/**
 * WebRTC Media Transport Lifecycle States (Phase 22.1 Foundation).
 *
 * Truthfulness Invariant:
 * - [CONNECTED_AWAITING_MEDIA] indicates peer/ICE handshake completion without confirmed video packets.
 * - [STREAMING_CONFIRMED] is permitted ONLY after real encoded H.264 media frames are delivered and confirmed.
 */
enum class MediaTransportState {
    IDLE,
    PREPARING,
    AWAITING_SIGNALING,
    NEGOTIATING,
    ICE_CHECKING,
    CONNECTED_AWAITING_MEDIA,
    STREAMING_CONFIRMED,
    RECONNECTING,
    FAILED,
    CLOSED;

    val isTerminal: Boolean
        get() = this == FAILED || this == CLOSED

    val isMediaConfirmed: Boolean
        get() = this == STREAMING_CONFIRMED
}

enum class WebRtcTransportType {
    P2P,
    TURN_RELAY,
    SFU
}

enum class IceTransportPolicyMode {
    ALL,
    RELAY_ONLY
}

/**
 * Encryption boundary classification (Prompt Section 4.7 / Phase 19.5):
 * WebRTC uses DTLS-SRTP transport encryption (end-to-end across P2P and Coturn TURN relay).
 * Any future central SFU or cloud recorder terminates DTLS-SRTP unless separate MLS/SFrame E2EE is added.
 */
enum class MediaEncryptionMode(
    val isEndToEndAcrossDirectAndTurnRelay: Boolean,
    val isEndToEndAcrossFutureSfu: Boolean
) {
    DTLS_SRTP_TRANSPORT(
        isEndToEndAcrossDirectAndTurnRelay = true,
        isEndToEndAcrossFutureSfu = false
    )
}

/**
 * H.264 codec negotiation profile summary (Phase 22.1).
 * Note: Android hardware MediaCodec H.264 availability NEVER implies browser playback compatibility
 * without explicit SDP profile negotiation (e.g., Constrained Baseline / Baseline).
 */
data class MediaCodecProfileSpec(
    val mimeType: String = "video/avc",
    val preferredSdpCodecs: List<String> = listOf("H264"),
    val preferredProfileLevelIds: List<String> = listOf("42e01f", "42001f"),
    val isHardwareEncoderAvailable: Boolean = false,
    val selectedCodecName: String? = null,
    val isBrowserCodecCompatibilityVerified: Boolean = false
)

/**
 * Architectural strategy metadata for Android Camera -> WebRTC live transport.
 */
data class WebRtcStrategyDescriptor(
    val architecture: String = "ANDROID_NATIVE_WEBRTC_PEER_CONNECTION",
    val candidateAndroidLibrary: String = "io.getstream:stream-webrtc-android",
    val signalingPath: String = "/ws/camera-signaling",
    val controlPlaneSeparated: Boolean = true,
    val storageGatewayIsolated: Boolean = true,
    val encryptionMode: MediaEncryptionMode = MediaEncryptionMode.DTLS_SRTP_TRANSPORT,
    val audioSupportedInV1: Boolean = false,
    val mediaPipelineImplemented: Boolean = false,
    val maxActiveViewersPerCamera: Int = 5
) {
    fun toMap(): Map<String, Any?> = mapOf(
        "architecture" to architecture,
        "candidateAndroidLibrary" to candidateAndroidLibrary,
        "signalingPath" to signalingPath,
        "controlPlaneSeparated" to controlPlaneSeparated,
        "storageGatewayIsolated" to storageGatewayIsolated,
        "encryptionMode" to encryptionMode.name,
        "endToEndAcrossDirectAndTurnRelay" to encryptionMode.isEndToEndAcrossDirectAndTurnRelay,
        "endToEndAcrossFutureSfu" to encryptionMode.isEndToEndAcrossFutureSfu,
        "audioSupportedInV1" to audioSupportedInV1,
        "mediaPipelineImplemented" to mediaPipelineImplemented,
        "maxActiveViewersPerCamera" to maxActiveViewersPerCamera
    )
}

/**
 * Non-secret STUN/TURN configuration descriptor. Raw TURN credentials or shared HMAC secrets
 * MUST NEVER be logged or exposed in diagnostic payloads.
 */
data class IceServerDescriptor(
    val urls: List<String>,
    val hasEphemeralCredentials: Boolean,
    val expiresAtEpochSec: Long? = null
)

/**
 * Generation-stamped encoded H.264 access unit passed from [MediaCodecEncoder] / [CameraCaptureEngine]
 * into the WebRTC transport boundary.
 */
data class EncodedVideoFramePacket(
    val captureGeneration: Int,
    val spsPpsConfig: ByteArray?,
    val payload: ByteArray,
    val isKeyFrame: Boolean,
    val presentationTimeUs: Long
)

/**
 * Non-blocking sink interface connecting Camera2/MediaCodec H.264 output to WebRTC media transport.
 */
interface EncodedVideoSink {
    fun onSpsPpsConfig(captureGeneration: Int, spsPpsData: ByteArray)
    fun onEncodedVideoFrame(packet: EncodedVideoFramePacket)
    fun onCaptureGenerationInvalidated(captureGeneration: Int, reason: String)
}

/**
 * Request validating viewer authorization & capture binding before creating a media transport session.
 */
data class AuthorizedMediaSessionRequest(
    val cameraId: String,
    val sessionId: String,
    val captureGeneration: Int,
    val expiresAtMs: Long,
    val isAuthorized: Boolean,
    val transportType: WebRtcTransportType = WebRtcTransportType.P2P,
    val icePolicy: IceTransportPolicyMode = IceTransportPolicyMode.ALL
)

data class MediaSessionCreateResult(
    val accepted: Boolean,
    val errorCode: String? = null,
    val errorMessage: String? = null,
    val session: MediaTransportSession? = null
)

/**
 * Runtime-neutral adapter boundary for Phase 22.2 PeerConnection integration.
 */
interface MediaTransportPeerAdapter {
    val isMediaEngineAvailable: Boolean

    fun preparePeerSession(
        request: AuthorizedMediaSessionRequest,
        cachedSpsPps: ByteArray?
    ): Pair<Boolean, String?>

    fun pushEncodedFrame(sessionId: String, packet: EncodedVideoFramePacket)

    fun closePeerSession(sessionId: String, reason: String)
}

/**
 * Fail-closed Phase 22.1 stub adapter preventing forged streams or fake media certification
 * prior to WebRTC native dependency integration in Phase 22.2.
 */
class UnimplementedWebRtcPeerAdapter : MediaTransportPeerAdapter {
    override val isMediaEngineAvailable: Boolean = false

    override fun preparePeerSession(
        request: AuthorizedMediaSessionRequest,
        cachedSpsPps: ByteArray?
    ): Pair<Boolean, String?> = Pair(false, "WEBRTC_PEER_ENGINE_NOT_INTEGRATED")

    override fun pushEncodedFrame(sessionId: String, packet: EncodedVideoFramePacket) {
        // Intentional no-op: peer engine not yet integrated in Phase 22.1
    }

    override fun closePeerSession(sessionId: String, reason: String) {}
}

/**
 * Immutable view of a single authorized viewer's media transport session.
 */
data class MediaTransportSession(
    val sessionId: String,
    val cameraId: String,
    val captureGeneration: Int,
    val transportType: WebRtcTransportType,
    val icePolicy: IceTransportPolicyMode,
    val state: MediaTransportState,
    val expiresAtMs: Long,
    val hasSpsPpsConfig: Boolean,
    val forwardedFrameCount: Long,
    val mediaConfirmedAtMs: Long?,
    val terminationReason: String? = null
) {
    val isRemoteStreamingConfirmed: Boolean
        get() = state == MediaTransportState.STREAMING_CONFIRMED &&
            forwardedFrameCount > 0L &&
            mediaConfirmedAtMs != null &&
            hasSpsPpsConfig

    fun toSanitizedMap(nowMs: Long): Map<String, Any?> = mapOf(
        "sessionId" to sessionId,
        "cameraId" to cameraId,
        "captureGeneration" to captureGeneration,
        "transportType" to transportType.name,
        "icePolicy" to icePolicy.name,
        "state" to state.name,
        "isExpired" to (expiresAtMs <= nowMs),
        "hasSpsPpsConfig" to hasSpsPpsConfig,
        "forwardedFrameCount" to forwardedFrameCount,
        "isRemoteStreamingConfirmed" to isRemoteStreamingConfirmed,
        "terminationReason" to terminationReason
    )
}

/**
 * CameraMediaSessionCoordinator — Thread-safe, Storage-isolated WebRTC media session registry
 * and H.264 encoded-frame fan-out bridge (Phase 22.1 Foundation).
 *
 * Safety & Lock Guarantees:
 * - Uses only its own leaf [sessionLock]; NEVER acquires supervisor/storage/Camera2 locks inside it.
 * - Rejects unauthenticated, expired, revoked, or over-capacity viewer media sessions fail-closed.
 * - Rejects stale capture generations so old Camera2/MediaCodec buffers never cross into new sessions.
 * - Peer adapter failures affect ONLY the failing session and never destabilize Camera2 capture,
 *   Flutter local preview, `PlatformSupervisorService`, or `LocalServerEngine` / `RemoteNodeTunnelManager`.
 */
class CameraMediaSessionCoordinator(
    private val peerAdapter: MediaTransportPeerAdapter = UnimplementedWebRtcPeerAdapter(),
    private val clockMs: () -> Long = { System.currentTimeMillis() },
    private val maxActiveSessions: Int = DEFAULT_MAX_ACTIVE_VIEWERS
) : EncodedVideoSink {

    companion object {
        private const val TAG = "CameraMediaCoord"
        const val DEFAULT_MAX_ACTIVE_VIEWERS = 5
    }

    private val sessionLock = Any()
    private val sessions = ConcurrentHashMap<String, MediaTransportSession>()
    private val cachedSpsPpsByGeneration = ConcurrentHashMap<Int, ByteArray>()

    @Volatile
    private var codecSpec: MediaCodecProfileSpec = MediaCodecProfileSpec()

    val strategy: WebRtcStrategyDescriptor
        get() = WebRtcStrategyDescriptor(
            mediaPipelineImplemented = peerAdapter.isMediaEngineAvailable,
            maxActiveViewersPerCamera = maxActiveSessions
        )

    fun updateEncoderMetadata(
        isHardwareEncoderAvailable: Boolean,
        selectedCodecName: String?,
        isBrowserCodecCompatibilityVerified: Boolean = false
    ) {
        synchronized(sessionLock) {
            codecSpec = codecSpec.copy(
                isHardwareEncoderAvailable = isHardwareEncoderAvailable,
                selectedCodecName = selectedCodecName,
                isBrowserCodecCompatibilityVerified = isBrowserCodecCompatibilityVerified
            )
        }
    }

    fun hasCachedSpsPps(captureGeneration: Int): Boolean =
        cachedSpsPpsByGeneration.containsKey(captureGeneration)

    fun getSession(sessionId: String): MediaTransportSession? =
        synchronized(sessionLock) { sessions[sessionId] }

    fun createAuthorizedSession(request: AuthorizedMediaSessionRequest): MediaSessionCreateResult {
        val now = clockMs()
        if (!request.isAuthorized) {
            return MediaSessionCreateResult(
                accepted = false,
                errorCode = "VIEWER_UNAUTHORIZED",
                errorMessage = "Viewer authorization is required to create a media session."
            )
        }
        if (request.cameraId.isBlank() || request.sessionId.isBlank() || request.captureGeneration <= 0) {
            return MediaSessionCreateResult(
                accepted = false,
                errorCode = "INVALID_MEDIA_SESSION_REQUEST",
                errorMessage = "Valid cameraId, sessionId, and active captureGeneration are required."
            )
        }
        if (request.expiresAtMs <= now) {
            return MediaSessionCreateResult(
                accepted = false,
                errorCode = "SESSION_TOKEN_EXPIRED",
                errorMessage = "Expired viewer authorization cannot create a new media session."
            )
        }

        val cachedConfig: ByteArray?
        synchronized(sessionLock) {
            val activeCount = sessions.values.count { !it.state.isTerminal && it.expiresAtMs > now }
            val existing = sessions[request.sessionId]
            if (existing == null && activeCount >= maxActiveSessions) {
                return MediaSessionCreateResult(
                    accepted = false,
                    errorCode = "VIEWER_CAPACITY_EXCEEDED",
                    errorMessage = "Maximum active media viewers ($maxActiveSessions) reached."
                )
            }
            cachedConfig = cachedSpsPpsByGeneration[request.captureGeneration]
        }

        val (prepared, failureCode) = try {
            peerAdapter.preparePeerSession(request, cachedConfig)
        } catch (e: Exception) {
            Pair(false, e.message ?: "PEER_PREPARE_EXCEPTION")
        }

        if (!prepared) {
            return MediaSessionCreateResult(
                accepted = false,
                errorCode = failureCode ?: "WEBRTC_PEER_UNAVAILABLE",
                errorMessage = "WebRTC peer transport is not available (${failureCode ?: "UNKNOWN"})."
            )
        }

        val created = MediaTransportSession(
            sessionId = request.sessionId,
            cameraId = request.cameraId,
            captureGeneration = request.captureGeneration,
            transportType = request.transportType,
            icePolicy = request.icePolicy,
            state = MediaTransportState.AWAITING_SIGNALING,
            expiresAtMs = request.expiresAtMs,
            hasSpsPpsConfig = cachedConfig != null,
            forwardedFrameCount = 0L,
            mediaConfirmedAtMs = null
        )

        synchronized(sessionLock) {
            sessions[request.sessionId] = created
        }
        return MediaSessionCreateResult(accepted = true, session = created)
    }

    fun updateSessionState(
        sessionId: String,
        targetState: MediaTransportState,
        captureGeneration: Int
    ): Boolean {
        val now = clockMs()
        synchronized(sessionLock) {
            val existing = sessions[sessionId] ?: return false
            if (existing.captureGeneration != captureGeneration || existing.state.isTerminal) {
                return false
            }
            if (targetState == MediaTransportState.STREAMING_CONFIRMED) {
                if (!peerAdapter.isMediaEngineAvailable ||
                    existing.expiresAtMs <= now ||
                    !existing.hasSpsPpsConfig ||
                    existing.forwardedFrameCount <= 0L
                ) {
                    return false
                }
                sessions[sessionId] = existing.copy(
                    state = MediaTransportState.STREAMING_CONFIRMED,
                    mediaConfirmedAtMs = existing.mediaConfirmedAtMs ?: now
                )
                return true
            }
            sessions[sessionId] = existing.copy(state = targetState)
            return true
        }
    }

    fun markMediaDeliveryConfirmed(sessionId: String, captureGeneration: Int): Boolean {
        return updateSessionState(sessionId, MediaTransportState.STREAMING_CONFIRMED, captureGeneration)
    }

    fun getSession(sessionId: String): MediaTransportSession? = synchronized(sessionLock) {
        sessions[sessionId]
    }

    fun revokeSession(sessionId: String, reason: String = "SESSION_REVOKED"): Boolean {
        val removed = synchronized(sessionLock) {
            val existing = sessions.remove(sessionId) ?: return false
            existing.copy(state = MediaTransportState.CLOSED, terminationReason = reason)
        }
        try {
            peerAdapter.closePeerSession(removed.sessionId, reason)
        } catch (e: Exception) {
            Log.w(TAG, "Non-fatal peer close error for ${removed.sessionId}: ${e.message}")
        }
        return true
    }

    fun invalidateForCaptureGeneration(captureGeneration: Int, reason: String = "CAPTURE_STOPPED"): Int {
        if (captureGeneration <= 0) return 0
        cachedSpsPpsByGeneration.remove(captureGeneration)
        val toClose = synchronized(sessionLock) {
            val matching = sessions.values.filter { it.captureGeneration == captureGeneration }
            matching.forEach { sessions.remove(it.sessionId) }
            matching
        }
        toClose.forEach { sess ->
            try {
                peerAdapter.closePeerSession(sess.sessionId, reason)
            } catch (_: Exception) {}
        }
        return toClose.size
    }

    fun invalidateAllSessions(reason: String = "ALL_SESSIONS_INVALIDATED"): Int {
        cachedSpsPpsByGeneration.clear()
        val toClose = synchronized(sessionLock) {
            val all = sessions.values.toList()
            sessions.clear()
            all
        }
        toClose.forEach { sess ->
            try {
                peerAdapter.closePeerSession(sess.sessionId, reason)
            } catch (_: Exception) {}
        }
        return toClose.size
    }

    override fun onSpsPpsConfig(captureGeneration: Int, spsPpsData: ByteArray) {
        if (captureGeneration <= 0 || spsPpsData.isEmpty()) return
        val copy = spsPpsData.copyOf()
        cachedSpsPpsByGeneration[captureGeneration] = copy
        synchronized(sessionLock) {
            sessions.forEach { (id, sess) ->
                if (sess.captureGeneration == captureGeneration && !sess.state.isTerminal) {
                    sessions[id] = sess.copy(hasSpsPpsConfig = true)
                }
            }
        }
    }

    override fun onEncodedVideoFrame(packet: EncodedVideoFramePacket) {
        if (packet.captureGeneration <= 0 || packet.payload.isEmpty()) return
        val now = clockMs()
        val targets: List<MediaTransportSession>
        val expiredToRevoke: List<MediaTransportSession>

        synchronized(sessionLock) {
            val matching = sessions.values.filter {
                it.captureGeneration == packet.captureGeneration && !it.state.isTerminal
            }
            expiredToRevoke = matching.filter { it.expiresAtMs <= now }
            expiredToRevoke.forEach { sessions.remove(it.sessionId) }

            targets = matching.filter { it.expiresAtMs > now }
            targets.forEach { sess ->
                sessions[sess.sessionId] = sess.copy(
                    forwardedFrameCount = sess.forwardedFrameCount + 1L,
                    hasSpsPpsConfig = sess.hasSpsPpsConfig || packet.spsPpsConfig != null
                )
            }
        }

        expiredToRevoke.forEach { expired ->
            try {
                peerAdapter.closePeerSession(expired.sessionId, "TOKEN_EXPIRED")
            } catch (_: Exception) {}
        }

        targets.forEach { target ->
            try {
                peerAdapter.pushEncodedFrame(target.sessionId, packet)
            } catch (e: Exception) {
                Log.w(TAG, "Peer frame push failed for session=${target.sessionId}: ${e.message}")
                revokeSession(target.sessionId, "PEER_FRAME_PUSH_FAILED")
            }
        }
    }

    override fun onCaptureGenerationInvalidated(captureGeneration: Int, reason: String) {
        invalidateForCaptureGeneration(captureGeneration, reason)
    }

    fun getFoundationDiagnosticState(): Map<String, Any?> {
        val now = clockMs()
        val snapshotSessions: List<Map<String, Any?>>
        val specCopy: MediaCodecProfileSpec
        synchronized(sessionLock) {
            snapshotSessions = sessions.values.map { it.toSanitizedMap(now) }
            specCopy = codecSpec
        }
        return mapOf(
            "strategy" to strategy.toMap(),
            "codecProfile" to mapOf(
                "mimeType" to specCopy.mimeType,
                "preferredSdpCodecs" to specCopy.preferredSdpCodecs,
                "preferredProfileLevelIds" to specCopy.preferredProfileLevelIds,
                "isHardwareEncoderAvailable" to specCopy.isHardwareEncoderAvailable,
                "selectedCodecName" to specCopy.selectedCodecName,
                "isBrowserCodecCompatibilityVerified" to specCopy.isBrowserCodecCompatibilityVerified
            ),
            "cachedSpsPpsGenerationsCount" to cachedSpsPpsByGeneration.size,
            "activeSessionCount" to snapshotSessions.size,
            "sessions" to snapshotSessions
        )
    }
}
