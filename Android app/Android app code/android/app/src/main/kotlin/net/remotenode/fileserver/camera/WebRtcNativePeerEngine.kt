package net.remotenode.fileserver.camera

import android.content.Context
import android.util.Log
import org.json.JSONObject
import org.webrtc.CodecSpecificInfoH264
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.EglBase
import org.webrtc.EncodedImage
import org.webrtc.IceCandidate
import org.webrtc.JavaI420Buffer
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpReceiver
import org.webrtc.RtpTransceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.VideoCodecInfo
import org.webrtc.VideoCodecStatus
import org.webrtc.VideoEncoder
import org.webrtc.VideoEncoderFactory
import org.webrtc.VideoFrame
import org.webrtc.VideoSource
import org.webrtc.VideoTrack
import java.util.ArrayDeque
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * Volatile-memory ICE server entry holding ephemeral TURN credentials when configured.
 * Never persisted, logged, or returned in diagnostics.
 */
data class VolatileIceServerConfig(
    val urls: List<String>,
    val username: String? = null,
    val credential: String? = null,
    val expiresAtEpochSec: Long? = null
) {
    fun toDescriptor(): IceServerDescriptor = IceServerDescriptor(
        urls = urls.toList(),
        hasEphemeralCredentials = !username.isNullOrBlank() && !credential.isNullOrBlank(),
        expiresAtEpochSec = expiresAtEpochSec
    )
}

data class ParsedTurnCredentialsPayload(
    val valid: Boolean,
    val cameraId: String? = null,
    val sessionId: String? = null,
    val expiresAtEpochSec: Long? = null,
    val iceServers: List<VolatileIceServerConfig> = emptyList(),
    val errorCode: String? = null,
    val errorMessage: String? = null
)

/**
 * Parses backend `POST /api/v1/cameras/:cameraId/turn-credentials` JSON responses into volatile
 * [VolatileIceServerConfig] entries without persisting or logging credentials.
 */
object TurnCredentialsResponseParser {
    fun parseResponse(
        rawJson: String,
        expectedCameraId: String? = null,
        expectedSessionId: String? = null,
        allowHostOnlyForTesting: Boolean = false,
        nowEpochSec: Long = System.currentTimeMillis() / 1000L
    ): ParsedTurnCredentialsPayload {
        val root = try {
            JSONObject(rawJson)
        } catch (_: Exception) {
            return ParsedTurnCredentialsPayload(
                valid = false,
                errorCode = "TURN_RESPONSE_INVALID_JSON",
                errorMessage = "Malformed TURN credentials JSON payload"
            )
        }
        val dataObj = if (root.has("data") && !root.isNull("data")) {
            root.optJSONObject("data")
        } else {
            root
        } ?: return ParsedTurnCredentialsPayload(
            valid = false,
            errorCode = "TURN_RESPONSE_MISSING_DATA",
            errorMessage = "Missing data object in TURN credentials response"
        )

        val camId = dataObj.optString("cameraId", "").trim()
        val sessId = dataObj.optString("sessionId", "").trim()
        if (camId.isEmpty() || sessId.isEmpty()) {
            return ParsedTurnCredentialsPayload(
                valid = false,
                errorCode = "TURN_RESPONSE_MISSING_IDENTITY",
                errorMessage = "TURN response must bind cameraId and sessionId"
            )
        }
        if (expectedCameraId != null && camId != expectedCameraId) {
            return ParsedTurnCredentialsPayload(
                valid = false,
                errorCode = "TURN_CAMERA_MISMATCH",
                errorMessage = "TURN response cameraId does not match active camera"
            )
        }
        if (expectedSessionId != null && sessId != expectedSessionId) {
            return ParsedTurnCredentialsPayload(
                valid = false,
                errorCode = "TURN_SESSION_MISMATCH",
                errorMessage = "TURN response sessionId does not match authorized session"
            )
        }

        val topExpirySec = if (dataObj.has("expiresAtEpochSec") && !dataObj.isNull("expiresAtEpochSec")) {
            dataObj.optLong("expiresAtEpochSec", -1L).takeIf { it > 0L }
        } else {
            null
        }
        val arr = dataObj.optJSONArray("iceServers")
        if (arr == null || arr.length() == 0) {
            return ParsedTurnCredentialsPayload(
                valid = false,
                cameraId = camId,
                sessionId = sessId,
                expiresAtEpochSec = topExpirySec,
                errorCode = "ICE_CONFIG_UNAVAILABLE",
                errorMessage = "TURN response contains no ICE servers"
            )
        }

        val parsedConfigs = mutableListOf<VolatileIceServerConfig>()
        for (i in 0 until arr.length()) {
            val item = arr.optJSONObject(i) ?: continue
            val urlsArr = item.optJSONArray("urls")
            val urls = mutableListOf<String>()
            if (urlsArr != null) {
                for (uIdx in 0 until urlsArr.length()) {
                    val u = urlsArr.optString(uIdx, "").trim()
                    if (u.isNotEmpty()) urls.add(u)
                }
            } else {
                val singleUrl = item.optString("urls", "").trim()
                if (singleUrl.isNotEmpty()) urls.add(singleUrl)
            }
            val username = item.optString("username", "").trim().takeIf { it.isNotEmpty() }
            val credential = item.optString("credential", "").trim().takeIf { it.isNotEmpty() }
            val entryExp = if (item.has("expiresAtEpochSec") && !item.isNull("expiresAtEpochSec")) {
                item.optLong("expiresAtEpochSec", -1L).takeIf { it > 0L }
            } else {
                topExpirySec
            }
            parsedConfigs.add(
                VolatileIceServerConfig(
                    urls = urls,
                    username = username,
                    credential = credential,
                    expiresAtEpochSec = entryExp
                )
            )
        }

        val validation = FailClosedIceConfigValidator.validate(
            servers = parsedConfigs.map { it.toDescriptor() },
            allowHostOnlyForTesting = allowHostOnlyForTesting,
            nowEpochSec = nowEpochSec
        )
        if (!validation.usable) {
            return ParsedTurnCredentialsPayload(
                valid = false,
                cameraId = camId,
                sessionId = sessId,
                expiresAtEpochSec = topExpirySec,
                errorCode = validation.errorCode ?: "ICE_CONFIG_UNAVAILABLE",
                errorMessage = validation.errorMessage ?: "Invalid or expired ICE configuration"
            )
        }

        return ParsedTurnCredentialsPayload(
            valid = true,
            cameraId = camId,
            sessionId = sessId,
            expiresAtEpochSec = topExpirySec,
            iceServers = parsedConfigs
        )
    }
}

data class SdpValidationResult(
    val valid: Boolean,
    val errorCode: String? = null,
    val errorMessage: String? = null,
    val matchedProfileLevelIds: List<String> = emptyList()
)

/**
 * Pure-Kotlin SDP validation guard ensuring H.264 Baseline / Constrained Baseline compatibility,
 * DTLS-SRTP fingerprint presence, and bounds checks without exposing raw SDP strings.
 */
object H264SdpNegotiationGuard {
    private val H264_RTPMAP_REGEX = Regex("""^a=rtpmap:(\d+)\s+H264/\d+""", RegexOption.IGNORE_CASE)
    private val FMTP_REGEX = Regex("""^a=fmtp:(\d+)\s+(.+)$""", RegexOption.IGNORE_CASE)
    private val PROFILE_LEVEL_ID_REGEX = Regex("""profile-level-id=([0-9a-fA-F]{6})""", RegexOption.IGNORE_CASE)

    fun extractVideoSectionLines(sdp: String): List<String> {
        val lines = sdp.lines().map { it.trim() }.filter { it.isNotEmpty() }
        val videoStart = lines.indexOfFirst { it.startsWith("m=video ") }
        if (videoStart < 0) return emptyList()
        val section = mutableListOf<String>()
        for (i in videoStart until lines.size) {
            if (i > videoStart && lines[i].startsWith("m=")) break
            section.add(lines[i])
        }
        return section
    }

    fun validateVideoSdp(sdp: String): SdpValidationResult {
        if (sdp.isBlank()) {
            return SdpValidationResult(false, "SDP_EMPTY", "SDP payload is empty")
        }
        if (sdp.length > CameraSignalingProtocol.MAX_SDP_BYTES) {
            return SdpValidationResult(false, "SDP_TOO_LARGE", "SDP exceeds signaling protocol size limit")
        }

        val hasDtlsFingerprint = sdp.lines().any { it.trim().startsWith("a=fingerprint:", ignoreCase = true) }
        if (!hasDtlsFingerprint) {
            return SdpValidationResult(false, "SDP_MISSING_DTLS_FINGERPRINT", "SDP must include a=fingerprint for DTLS-SRTP")
        }

        val videoLines = extractVideoSectionLines(sdp)
        if (videoLines.isEmpty()) {
            return SdpValidationResult(false, "SDP_MISSING_VIDEO", "SDP does not contain an active m=video section")
        }
        val mLineParts = videoLines.first().split(Regex("""\s+"""))
        val port = mLineParts.getOrNull(1)?.toIntOrNull() ?: 0
        if (port <= 0) {
            return SdpValidationResult(false, "SDP_VIDEO_REJECTED", "m=video port is 0 (rejected)")
        }

        val h264PayloadTypes = mutableSetOf<String>()
        val matchedProfiles = mutableListOf<String>()
        for (line in videoLines) {
            val rtpmap = H264_RTPMAP_REGEX.matchEntire(line)
            if (rtpmap != null) {
                h264PayloadTypes.add(rtpmap.groupValues[1])
            }
        }
        if (h264PayloadTypes.isEmpty()) {
            return SdpValidationResult(false, "SDP_CODEC_MISMATCH_NO_H264", "Remote SDP does not offer or accept H264")
        }

        var sawExplicitIncompatibleProfile = false
        for (line in videoLines) {
            val fmtp = FMTP_REGEX.matchEntire(line) ?: continue
            val pt = fmtp.groupValues[1]
            if (!h264PayloadTypes.contains(pt)) continue
            val params = fmtp.groupValues[2]
            val profileMatch = PROFILE_LEVEL_ID_REGEX.find(params)
            if (profileMatch != null) {
                val profileHex = profileMatch.groupValues[1].lowercase()
                if (H264NalUtils.isBrowserCompatibleBaselineProfile(profileHex)) {
                    matchedProfiles.add(profileHex)
                } else {
                    sawExplicitIncompatibleProfile = true
                }
            }
        }

        if (matchedProfiles.isEmpty() && sawExplicitIncompatibleProfile) {
            return SdpValidationResult(
                valid = false,
                errorCode = "SDP_H264_PROFILE_INCOMPATIBLE",
                errorMessage = "Remote H264 profile-level-id is incompatible with Baseline/Constrained Baseline"
            )
        }

        return SdpValidationResult(
            valid = true,
            matchedProfileLevelIds = matchedProfiles.distinct()
        )
    }
}

data class BufferedIceCandidateRecord(
    val candidate: String,
    val sdpMid: String?,
    val sdpMLineIndex: Int
)

enum class PeerSessionLifecyclePhase {
    CREATED,
    AWAITING_OFFER,
    OFFER_RECEIVED,
    ANSWER_CREATED,
    OFFER_CREATED,
    REMOTE_DESC_SET,
    ICE_CHECKING,
    CONNECTED,
    COMPLETED,
    RECONNECTING,
    FAILED,
    DISPOSED;

    val isTerminal: Boolean
        get() = this == FAILED || this == DISPOSED
}

/**
 * Pure-Kotlin per-viewer WebRTC state coordinator (JVM unit-testable without native `.so`).
 * Tracks SDP negotiation sequencing, ICE candidate buffering prior to remote description commit,
 * capture generation ownership, and sanitized non-secret state snapshots.
 */
class WebRtcSessionStateMachine(
    val sessionId: String,
    val cameraId: String,
    val captureGeneration: Int
) {
    companion object {
        const val MAX_BUFFERED_ICE_CANDIDATES = 64
    }

    private val lock = Any()
    private val pendingRemoteCandidates = ArrayDeque<BufferedIceCandidateRecord>()

    var phase: PeerSessionLifecyclePhase = PeerSessionLifecyclePhase.CREATED
        private set
    var remoteDescriptionSet: Boolean = false
        private set
    var localDescriptionSet: Boolean = false
        private set
    var peerConnectionStateName: String = "NEW"
        private set
    var iceConnectionStateName: String = "NEW"
        private set
    var lastErrorCode: String? = null
        private set
    var lastErrorMessage: String? = null
        private set
    var bufferedCandidateDropCount: Int = 0
        private set

    fun markLocalOfferCreated(expectedGeneration: Int): Boolean = synchronized(lock) {
        if (phase.isTerminal || captureGeneration != expectedGeneration) return false
        phase = PeerSessionLifecyclePhase.OFFER_CREATED
        true
    }

    fun markRemoteOfferAccepted(expectedGeneration: Int, sdp: String): SdpValidationResult {
        val check = H264SdpNegotiationGuard.validateVideoSdp(sdp)
        synchronized(lock) {
            if (phase.isTerminal || captureGeneration != expectedGeneration) {
                return SdpValidationResult(false, "STALE_GENERATION_OR_DISPOSED", "Session is stale or disposed")
            }
            if (!check.valid) {
                phase = PeerSessionLifecyclePhase.FAILED
                lastErrorCode = check.errorCode
                lastErrorMessage = check.errorMessage
                return check
            }
            phase = PeerSessionLifecyclePhase.OFFER_RECEIVED
            return check
        }
    }

    fun markRemoteDescriptionCommitted(expectedGeneration: Int): List<BufferedIceCandidateRecord> = synchronized(lock) {
        if (phase.isTerminal || captureGeneration != expectedGeneration) return emptyList()
        remoteDescriptionSet = true
        if (phase == PeerSessionLifecyclePhase.CREATED ||
            phase == PeerSessionLifecyclePhase.AWAITING_OFFER ||
            phase == PeerSessionLifecyclePhase.OFFER_RECEIVED ||
            phase == PeerSessionLifecyclePhase.OFFER_CREATED ||
            phase == PeerSessionLifecyclePhase.ANSWER_CREATED
        ) {
            phase = PeerSessionLifecyclePhase.REMOTE_DESC_SET
        }
        val drained = mutableListOf<BufferedIceCandidateRecord>()
        while (pendingRemoteCandidates.isNotEmpty()) {
            drained.add(pendingRemoteCandidates.removeFirst())
        }
        drained
    }

    fun markLocalDescriptionCommitted(expectedGeneration: Int, isAnswer: Boolean): Boolean = synchronized(lock) {
        if (phase.isTerminal || captureGeneration != expectedGeneration) return false
        localDescriptionSet = true
        if (isAnswer && phase != PeerSessionLifecyclePhase.CONNECTED && phase != PeerSessionLifecyclePhase.COMPLETED) {
            phase = PeerSessionLifecyclePhase.ANSWER_CREATED
        }
        true
    }

    /**
     * Buffers incoming remote ICE candidates until remote SDP is committed, or returns the
     * single candidate immediately when ready to apply to `PeerConnection.addIceCandidate()`.
     */
    fun acceptOrBufferRemoteIceCandidate(
        expectedGeneration: Int,
        candidate: String,
        sdpMid: String?,
        sdpMLineIndex: Int
    ): Pair<Boolean, BufferedIceCandidateRecord?> = synchronized(lock) {
        if (phase.isTerminal || captureGeneration != expectedGeneration) {
            return Pair(false, null)
        }
        if (candidate.length > CameraSignalingProtocol.MAX_ICE_BYTES) {
            return Pair(false, null)
        }
        val record = BufferedIceCandidateRecord(candidate, sdpMid, sdpMLineIndex)
        if (remoteDescriptionSet) {
            return Pair(true, record)
        }
        if (pendingRemoteCandidates.size >= MAX_BUFFERED_ICE_CANDIDATES) {
            pendingRemoteCandidates.removeFirst()
            bufferedCandidateDropCount++
        }
        pendingRemoteCandidates.addLast(record)
        Pair(true, null)
    }

    fun updateIceConnectionState(stateName: String, expectedGeneration: Int): MediaTransportState? = synchronized(lock) {
        if (phase.isTerminal || captureGeneration != expectedGeneration) return null
        iceConnectionStateName = stateName
        when (stateName.uppercase()) {
            "CHECKING" -> {
                if (phase != PeerSessionLifecyclePhase.CONNECTED && phase != PeerSessionLifecyclePhase.COMPLETED) {
                    phase = PeerSessionLifecyclePhase.ICE_CHECKING
                }
                MediaTransportState.ICE_CHECKING
            }
            "CONNECTED" -> {
                phase = PeerSessionLifecyclePhase.CONNECTED
                MediaTransportState.CONNECTED_AWAITING_MEDIA
            }
            "COMPLETED" -> {
                phase = PeerSessionLifecyclePhase.COMPLETED
                MediaTransportState.CONNECTED_AWAITING_MEDIA
            }
            "DISCONNECTED" -> {
                phase = PeerSessionLifecyclePhase.RECONNECTING
                MediaTransportState.RECONNECTING
            }
            "FAILED" -> {
                phase = PeerSessionLifecyclePhase.FAILED
                lastErrorCode = "ICE_FAILED"
                lastErrorMessage = "ICE negotiation failed"
                MediaTransportState.FAILED
            }
            "CLOSED" -> {
                phase = PeerSessionLifecyclePhase.DISPOSED
                MediaTransportState.CLOSED
            }
            else -> null
        }
    }

    fun updatePeerConnectionState(stateName: String, expectedGeneration: Int): MediaTransportState? = synchronized(lock) {
        if (phase.isTerminal || captureGeneration != expectedGeneration) return null
        peerConnectionStateName = stateName
        when (stateName.uppercase()) {
            "CONNECTING" -> MediaTransportState.NEGOTIATING
            "CONNECTED" -> {
                if (phase != PeerSessionLifecyclePhase.COMPLETED) {
                    phase = PeerSessionLifecyclePhase.CONNECTED
                }
                MediaTransportState.CONNECTED_AWAITING_MEDIA
            }
            "DISCONNECTED" -> {
                phase = PeerSessionLifecyclePhase.RECONNECTING
                MediaTransportState.RECONNECTING
            }
            "FAILED" -> {
                phase = PeerSessionLifecyclePhase.FAILED
                lastErrorCode = "PEER_CONNECTION_FAILED"
                lastErrorMessage = "PeerConnection entered FAILED state"
                MediaTransportState.FAILED
            }
            "CLOSED" -> {
                phase = PeerSessionLifecyclePhase.DISPOSED
                MediaTransportState.CLOSED
            }
            else -> null
        }
    }

    fun markFailed(code: String, message: String) = synchronized(lock) {
        if (phase != PeerSessionLifecyclePhase.DISPOSED) {
            phase = PeerSessionLifecyclePhase.FAILED
            lastErrorCode = code
            lastErrorMessage = message
        }
        pendingRemoteCandidates.clear()
    }

    fun markDisposed() = synchronized(lock) {
        phase = PeerSessionLifecyclePhase.DISPOSED
        pendingRemoteCandidates.clear()
    }

    fun bufferedCandidateCount(): Int = synchronized(lock) { pendingRemoteCandidates.size }

    fun toSanitizedDiagnosticMap(): Map<String, Any?> = synchronized(lock) {
        mapOf(
            "sessionId" to sessionId,
            "cameraId" to cameraId,
            "captureGeneration" to captureGeneration,
            "phase" to phase.name,
            "remoteDescriptionSet" to remoteDescriptionSet,
            "localDescriptionSet" to localDescriptionSet,
            "peerConnectionState" to peerConnectionStateName,
            "iceConnectionState" to iceConnectionStateName,
            "bufferedCandidateCount" to pendingRemoteCandidates.size,
            "bufferedCandidateDropCount" to bufferedCandidateDropCount,
            "lastErrorCode" to lastErrorCode
        )
    }
}

/**
 * Custom [VideoEncoder] feeding pre-encoded H.264 Annex-B packets from [MediaCodecEncoder]
 * through WebRTC's RTP packetizer without opening an additional Camera2 capture surface.
 */
class PreEncodedH264WebRtcEncoder(
    private val sessionId: String,
    private val expectedGeneration: Int,
    private val frameQueue: BoundedH264FrameQueue,
    private val isHardwareBacked: Boolean,
    private val onKeyframeRequested: (Int) -> Unit,
    private val onEncodedUnitDelivered: (String, Int) -> Unit
) : VideoEncoder {

    @Volatile
    private var encodeCallback: VideoEncoder.Callback? = null

    @Volatile
    private var encodedWidth: Int = 1280

    @Volatile
    private var encodedHeight: Int = 720

    @Volatile
    private var released: Boolean = false

    fun updateStreamResolution(width: Int, height: Int) {
        if (width > 0 && height > 0) {
            encodedWidth = width
            encodedHeight = height
        }
    }

    override fun initEncode(settings: VideoEncoder.Settings, callback: VideoEncoder.Callback): VideoCodecStatus {
        if (released) return VideoCodecStatus.ERROR
        encodeCallback = callback
        if (settings.width > 16 && settings.height > 16) {
            encodedWidth = settings.width
            encodedHeight = settings.height
        }
        onKeyframeRequested(expectedGeneration)
        return VideoCodecStatus.OK
    }

    override fun release(): VideoCodecStatus {
        released = true
        encodeCallback = null
        frameQueue.clear()
        return VideoCodecStatus.OK
    }

    override fun encode(frame: VideoFrame, encodeInfo: VideoEncoder.EncodeInfo): VideoCodecStatus {
        if (released) return VideoCodecStatus.ERROR
        val cb = encodeCallback ?: return VideoCodecStatus.UNINITIALIZED

        val keyRequested = encodeInfo.frameTypes?.any { it == EncodedImage.FrameType.VideoFrameKey } == true
        if (keyRequested) {
            onKeyframeRequested(expectedGeneration)
        }

        val unit = frameQueue.pollNext(expectedGeneration) ?: return VideoCodecStatus.OK
        val directBuf = unit.toDirectByteBuffer()
        val frameType = if (unit.isKeyFrame) {
            EncodedImage.FrameType.VideoFrameKey
        } else {
            EncodedImage.FrameType.VideoFrameDelta
        }
        val image = EncodedImage.builder()
            .setBuffer(directBuf) { }
            .setEncodedWidth(encodedWidth)
            .setEncodedHeight(encodedHeight)
            .setCaptureTimeNs(unit.presentationTimeNs)
            .setFrameType(frameType)
            .setCompleteFrame(true)
            .createEncodedImage()

        return try {
            cb.onEncodedFrame(image, CodecSpecificInfoH264())
            onEncodedUnitDelivered(sessionId, expectedGeneration)
            VideoCodecStatus.OK
        } catch (e: Exception) {
            Log.w("PreEncodedH264Enc", "onEncodedFrame failed for session=$sessionId: ${e.message}")
            VideoCodecStatus.ERROR
        } finally {
            image.release()
        }
    }

    override fun setRateAllocation(allocation: VideoEncoder.BitrateAllocation, framerate: Int): VideoCodecStatus {
        return VideoCodecStatus.OK
    }

    override fun getScalingSettings(): VideoEncoder.ScalingSettings = VideoEncoder.ScalingSettings.OFF

    override fun getImplementationName(): String = "ZdexPreEncodedH264Bridge"

    override fun createNativeVideoEncoder(): Long = 0L

    override fun isHardwareEncoder(): Boolean = isHardwareBacked
}

class PreEncodedH264EncoderFactory(
    private val onKeyframeRequested: (Int) -> Unit,
    private val onEncodedUnitDelivered: (String, Int) -> Unit
) : VideoEncoderFactory {

    private data class BoundQueue(
        val sessionId: String,
        val generation: Int,
        val queue: BoundedH264FrameQueue,
        val isHardwareBacked: Boolean
    )

    private val lock = Any()
    private val sessionQueueBinding = ArrayDeque<BoundQueue>()

    fun enqueuePendingEncoderBinding(
        sessionId: String,
        generation: Int,
        queue: BoundedH264FrameQueue,
        isHardwareBacked: Boolean
    ) {
        synchronized(lock) {
            sessionQueueBinding.removeAll { it.sessionId == sessionId }
            sessionQueueBinding.addLast(BoundQueue(sessionId, generation, queue, isHardwareBacked))
        }
    }

    fun cancelPendingEncoderBinding(sessionId: String): Boolean {
        synchronized(lock) {
            return sessionQueueBinding.removeAll { it.sessionId == sessionId }
        }
    }

    fun clearPendingEncoderBindings() {
        synchronized(lock) {
            sessionQueueBinding.clear()
        }
    }

    internal fun pendingBindingCountForTesting(): Int = synchronized(lock) { sessionQueueBinding.size }

    override fun createEncoder(info: VideoCodecInfo): VideoEncoder? {
        if (!info.name.equals("H264", ignoreCase = true)) {
            return null
        }
        val binding = synchronized(lock) {
            if (sessionQueueBinding.isNotEmpty()) sessionQueueBinding.removeFirst() else null
        } ?: return null

        return PreEncodedH264WebRtcEncoder(
            sessionId = binding.sessionId,
            expectedGeneration = binding.generation,
            frameQueue = binding.queue,
            isHardwareBacked = binding.isHardwareBacked,
            onKeyframeRequested = onKeyframeRequested,
            onEncodedUnitDelivered = onEncodedUnitDelivered
        )
    }

    override fun getSupportedCodecs(): Array<VideoCodecInfo> = arrayOf(
        VideoCodecInfo(
            "H264",
            mapOf(
                "profile-level-id" to "42e01f",
                "level-asymmetry-allowed" to "1",
                "packetization-mode" to "1"
            )
        )
    )
}

data class ControlPlaneRuntimeConfig(
    val apiBaseUrl: String,
    val cameraId: String,
    val deviceId: String,
    val credential: String,
    val allowInsecureDevLocalhost: Boolean = false
)

fun interface SignalingUiStateListener {
    fun onSignalingUiStateChanged(
        connected: Boolean,
        reconnecting: Boolean,
        exhausted: Boolean,
        reason: String?
    )
}

/**
 * Concrete native `org.webrtc.*` (`io.getstream:stream-webrtc-android:1.3.10`) implementation of
 * [MediaTransportPeerAdapter] and [CameraSignalingEventsListener].
 *
 * Isolation & Safety Guarantees:
 * - Never calls or alters Storage (`LocalServerEngine`, `RemoteNodeTunnelManager`).
 * - Fails closed when STUN/TURN ICE server configuration is missing or expired (`allowHostOnlyForTesting = false`).
 * - Enforces capture generation fencing: stale H.264 packets and stale PeerConnection callbacks never touch newer sessions.
 * - Isolates per-viewer failures to the failing viewer `PeerConnection`.
 */
class WebRtcNativePeerAdapter(
    private val mediaCoordinatorProvider: () -> CameraMediaSessionCoordinator,
    private val keyframeRequestCallback: (Int) -> Boolean,
    private val allowHostOnlyForTesting: Boolean = false,
    private val onTurnRefreshNeeded: ((cameraId: String, sessionId: String, reason: String) -> Unit)? = null,
    private val turnCredentialFetcher: (
        apiBaseUrl: String,
        cameraId: String,
        deviceId: String,
        credential: String,
        sessionId: String,
        allowInsecureDevLocalhost: Boolean
    ) -> TurnCredentialFetchResult = { api, cam, dev, cred, sid, allowDev ->
        CameraTurnCredentialClient.fetchSessionTurnCredentials(
            apiBaseUrl = api,
            cameraId = cam,
            deviceId = dev,
            credential = cred,
            sessionId = sid,
            allowInsecureDevLocalhost = allowDev
        )
    }
) : MediaTransportPeerAdapter, CameraSignalingEventsListener {

    companion object {
        private const val TAG = "WebRtcNativePeer"
        const val NATIVE_WEBRTC_SDK_ARTIFACT = "io.getstream:stream-webrtc-android:1.3.10"
        private const val PACING_WIDTH = 16
        private const val PACING_HEIGHT = 16
        private const val TURN_REFRESH_WINDOW_SEC = 60L
    }

    private data class NativePeerSessionHandle(
        val sessionId: String,
        val cameraId: String,
        val captureGeneration: Int,
        val stateMachine: WebRtcSessionStateMachine,
        val frameQueue: BoundedH264FrameQueue,
        val peerConnection: PeerConnection,
        val videoSource: VideoSource,
        val videoTrack: VideoTrack,
        val cachedSpsPps: ByteArray?
    )

    private val lock = Any()
    private val peerExecutor: ExecutorService = Executors.newSingleThreadExecutor { r ->
        Thread(r, "ZdexWebRtcPeerExec").apply { isDaemon = true }
    }
    private val isDisposed = AtomicBoolean(false)
    private val activeNativeInitError = AtomicBoolean(false)
    private val sessions = ConcurrentHashMap<String, NativePeerSessionHandle>()
    private val activeCameraId = ConcurrentHashMap<String, String>()
    private val activeCaptureGeneration = AtomicInteger(0)

    private var appContext: Context? = null
    private var eglBase: EglBase? = null
    private var peerConnectionFactory: PeerConnectionFactory? = null
    private var encoderFactory: PreEncodedH264EncoderFactory? = null

    @Volatile
    private var volatileIceServers: List<VolatileIceServerConfig> = emptyList()

    // Session-bound volatile ICE credentials (never persisted; cleared on expiry/revocation/replacement)
    private val sessionIceServers = ConcurrentHashMap<String, List<VolatileIceServerConfig>>()

    @Volatile
    var isSignalingConnected: Boolean = false
        private set

    @Volatile
    var isSignalingReconnecting: Boolean = false
        private set

    @Volatile
    var lastSignalingReason: String? = null
        private set

    @Volatile
    var isSignalingReconnectExhausted: Boolean = false
        private set

    private val iceRestartCount = AtomicInteger(0)

    @Volatile
    var lastIceRestartReason: String? = null
        private set

    @Volatile
    private var activeSignalingClient: CameraSignalingClient? = null

    @Volatile
    private var hardwareEncoderBacked: Boolean = false

    @Volatile
    private var controlPlaneConfig: ControlPlaneRuntimeConfig? = null

    private val controlPlaneEpoch = AtomicLong(0L)
    private val inFlightTurnRefreshes = ConcurrentHashMap.newKeySet<String>()

    @Volatile
    private var signalingUiStateListener: SignalingUiStateListener? = null

    fun initialize(context: Context): Boolean {
        synchronized(lock) {
            if (isDisposed.get()) return false
            if (peerConnectionFactory != null) return true
            appContext = context.applicationContext
            return try {
                val initOpts = PeerConnectionFactory.InitializationOptions.builder(appContext)
                    .setEnableInternalTracer(false)
                    .createInitializationOptions()
                PeerConnectionFactory.initialize(initOpts)

                val createdEgl = EglBase.create()
                val createdEncFactory = PreEncodedH264EncoderFactory(
                    onKeyframeRequested = { gen -> keyframeRequestCallback(gen) },
                    onEncodedUnitDelivered = { sid, gen ->
                        val handle = sessions[sid]
                        if (handle != null && handle.captureGeneration == gen) {
                            mediaCoordinatorProvider().markMediaDeliveryConfirmed(sid, gen)
                        }
                    }
                )
                val createdFactory = PeerConnectionFactory.builder()
                    .setVideoEncoderFactory(createdEncFactory)
                    .setVideoDecoderFactory(DefaultVideoDecoderFactory(createdEgl.eglBaseContext))
                    .createPeerConnectionFactory()

                eglBase = createdEgl
                encoderFactory = createdEncFactory
                peerConnectionFactory = createdFactory
                activeNativeInitError.set(false)
                true
            } catch (t: Throwable) {
                activeNativeInitError.set(true)
                Log.w(TAG, "PeerConnectionFactory initialization failed: ${t.message}")
                false
            }
        }
    }

    fun attachSignalingClient(client: CameraSignalingClient) {
        activeSignalingClient = client
    }

    fun setSignalingUiStateListener(listener: SignalingUiStateListener?) {
        signalingUiStateListener = listener
    }

    fun setControlPlaneConfig(
        apiBaseUrl: String,
        cameraId: String,
        deviceId: String,
        credential: String,
        allowInsecureDevLocalhost: Boolean = false
    ): Boolean {
        if (cameraId.isBlank() || deviceId.isBlank() || credential.isBlank()) {
            return false
        }
        val endpointUrl = CameraTurnCredentialClient.buildTurnCredentialsEndpointUrl(
            apiBaseUrl = apiBaseUrl,
            cameraId = cameraId,
            allowInsecureDevLocalhost = allowInsecureDevLocalhost
        ) ?: return false
        if (endpointUrl.isBlank()) return false

        controlPlaneEpoch.incrementAndGet()
        controlPlaneConfig = ControlPlaneRuntimeConfig(
            apiBaseUrl = apiBaseUrl.trim(),
            cameraId = cameraId.trim(),
            deviceId = deviceId.trim(),
            credential = credential.trim(),
            allowInsecureDevLocalhost = allowInsecureDevLocalhost
        )
        inFlightTurnRefreshes.clear()
        return true
    }

    fun clearControlPlaneConfig() {
        controlPlaneEpoch.incrementAndGet()
        controlPlaneConfig = null
        inFlightTurnRefreshes.clear()
    }

    fun hasControlPlaneConfig(): Boolean = controlPlaneConfig != null

    private fun notifySignalingUiStateChanged() {
        val listener = signalingUiStateListener ?: return
        try {
            listener.onSignalingUiStateChanged(
                connected = isSignalingConnected,
                reconnecting = isSignalingReconnecting,
                exhausted = isSignalingReconnectExhausted,
                reason = lastSignalingReason
            )
        } catch (_: Throwable) {}
    }

    fun updateVolatileIceServers(
        servers: List<VolatileIceServerConfig>,
        nowEpochSec: Long = System.currentTimeMillis() / 1000L
    ): IceValidationResult {
        val result = FailClosedIceConfigValidator.validate(
            servers = servers.map { it.toDescriptor() },
            allowHostOnlyForTesting = allowHostOnlyForTesting,
            nowEpochSec = nowEpochSec
        )
        volatileIceServers = if (result.usable) servers.toList() else emptyList()
        return result
    }

    fun setSessionVolatileIceServers(
        sessionId: String,
        servers: List<VolatileIceServerConfig>,
        nowEpochSec: Long = System.currentTimeMillis() / 1000L
    ): IceValidationResult {
        if (sessionId.isBlank()) {
            return IceValidationResult(
                usable = false,
                errorCode = "ICE_SESSION_REQUIRED",
                errorMessage = "Valid sessionId is required for volatile TURN credentials."
            )
        }
        val result = FailClosedIceConfigValidator.validate(
            servers = servers.map { it.toDescriptor() },
            allowHostOnlyForTesting = allowHostOnlyForTesting,
            nowEpochSec = nowEpochSec
        )
        if (result.usable) {
            sessionIceServers[sessionId] = servers.toList()
        } else {
            sessionIceServers.remove(sessionId)
        }
        return result
    }

    fun applyTurnCredentialsJsonForSession(
        expectedCameraId: String,
        expectedSessionId: String,
        rawJsonResponse: String,
        nowEpochSec: Long = System.currentTimeMillis() / 1000L
    ): IceValidationResult {
        val parsed = TurnCredentialsResponseParser.parseResponse(
            rawJson = rawJsonResponse,
            expectedCameraId = expectedCameraId,
            expectedSessionId = expectedSessionId,
            allowHostOnlyForTesting = allowHostOnlyForTesting,
            nowEpochSec = nowEpochSec
        )
        if (!parsed.valid) {
            sessionIceServers.remove(expectedSessionId)
            return IceValidationResult(
                usable = false,
                errorCode = parsed.errorCode ?: "ICE_CONFIG_UNAVAILABLE",
                errorMessage = parsed.errorMessage ?: "Invalid or expired TURN response."
            )
        }
        sessionIceServers[expectedSessionId] = parsed.iceServers
        return IceValidationResult(
            usable = true,
            validServers = parsed.iceServers.map { it.toDescriptor() }
        )
    }

    fun clearSessionVolatileIceServers(sessionId: String) {
        if (sessionId.isNotBlank()) {
            sessionIceServers.remove(sessionId)
        }
    }

    fun hasSessionIceCredentials(sessionId: String, nowEpochSec: Long = System.currentTimeMillis() / 1000L): Boolean {
        val list = sessionIceServers[sessionId] ?: return false
        return FailClosedIceConfigValidator.validate(
            servers = list.map { it.toDescriptor() },
            allowHostOnlyForTesting = allowHostOnlyForTesting,
            nowEpochSec = nowEpochSec
        ).usable
    }

    fun clearVolatileIceServers() {
        volatileIceServers = emptyList()
        sessionIceServers.clear()
    }

    fun pruneExpiredVolatileIceServers(nowEpochSec: Long = System.currentTimeMillis() / 1000L) {
        sessionIceServers.entries.removeIf { entry ->
            !FailClosedIceConfigValidator.validate(
                servers = entry.value.map { it.toDescriptor() },
                allowHostOnlyForTesting = allowHostOnlyForTesting,
                nowEpochSec = nowEpochSec
            ).usable
        }
        if (volatileIceServers.isNotEmpty()) {
            val check = FailClosedIceConfigValidator.validate(
                servers = volatileIceServers.map { it.toDescriptor() },
                allowHostOnlyForTesting = allowHostOnlyForTesting,
                nowEpochSec = nowEpochSec
            )
            if (!check.usable) {
                volatileIceServers = emptyList()
            }
        }
    }

    fun updateCaptureGenerationContext(cameraId: String, generation: Int, isHardwareEncoder: Boolean) {
        activeCaptureGeneration.set(generation)
        if (cameraId.isNotBlank()) {
            activeCameraId["current"] = cameraId
        }
        hardwareEncoderBacked = isHardwareEncoder
    }

    override val isMediaEngineAvailable: Boolean
        get() = !isDisposed.get() && !activeNativeInitError.get() && peerConnectionFactory != null

    override fun preparePeerSession(
        request: AuthorizedMediaSessionRequest,
        cachedSpsPps: ByteArray?
    ): Pair<Boolean, String?> {
        if (isDisposed.get()) return Pair(false, "PEER_ENGINE_DISPOSED")
        val nowSec = System.currentTimeMillis() / 1000L
        pruneExpiredVolatileIceServers(nowSec)
        val factory = peerConnectionFactory ?: return Pair(false, "PEER_CONNECTION_FACTORY_UNINITIALIZED")
        val encFactory = encoderFactory ?: return Pair(false, "ENCODER_FACTORY_UNINITIALIZED")

        val activeConfigsForSession = sessionIceServers[request.sessionId] ?: volatileIceServers
        val iceCheck = FailClosedIceConfigValidator.validate(
            servers = activeConfigsForSession.map { it.toDescriptor() },
            allowHostOnlyForTesting = allowHostOnlyForTesting,
            nowEpochSec = nowSec
        )
        if (!iceCheck.usable) {
            sessionIceServers.remove(request.sessionId)
            return Pair(false, iceCheck.errorCode ?: "ICE_CONFIG_UNAVAILABLE")
        }

        val rtcIceServers = activeConfigsForSession.flatMap { cfg ->
            cfg.urls.map { url ->
                val builder = PeerConnection.IceServer.builder(url)
                if (!cfg.username.isNullOrBlank() && !cfg.credential.isNullOrBlank()) {
                    builder.setUsername(cfg.username).setPassword(cfg.credential)
                }
                builder.createIceServer()
            }
        }
        val rtcConfig = PeerConnection.RTCConfiguration(rtcIceServers).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
            rtcpMuxPolicy = PeerConnection.RtcpMuxPolicy.REQUIRE
            tcpCandidatePolicy = PeerConnection.TcpCandidatePolicy.ENABLED
            iceTransportsType = when (request.icePolicy) {
                IceTransportPolicyMode.RELAY_ONLY -> PeerConnection.IceTransportsType.RELAY
                IceTransportPolicyMode.ALL -> PeerConnection.IceTransportsType.ALL
            }
        }

        val queue = BoundedH264FrameQueue()
        val stateMachine = WebRtcSessionStateMachine(
            sessionId = request.sessionId,
            cameraId = request.cameraId,
            captureGeneration = request.captureGeneration
        )
        encFactory.enqueuePendingEncoderBinding(
            sessionId = request.sessionId,
            generation = request.captureGeneration,
            queue = queue,
            isHardwareBacked = hardwareEncoderBacked
        )

        var videoSource: VideoSource? = null
        var videoTrack: VideoTrack? = null
        var peerConnection: PeerConnection? = null
        return try {
            val createdSource = factory.createVideoSource(false)
            videoSource = createdSource
            val createdTrack = factory.createVideoTrack("zdex-video-${request.sessionId}", createdSource)
            createdTrack.setEnabled(true)
            videoTrack = createdTrack

            val createdPc = factory.createPeerConnection(
                rtcConfig,
                buildPeerObserver(request.sessionId, request.cameraId, request.captureGeneration, stateMachine)
            ) ?: throw IllegalStateException("PeerConnectionFactory returned null PeerConnection")
            peerConnection = createdPc

            createdPc.addTransceiver(
                createdTrack,
                RtpTransceiver.RtpTransceiverInit(
                    RtpTransceiver.RtpTransceiverDirection.SEND_ONLY,
                    listOf("zdex-camera-${request.cameraId}")
                )
            )

            val handle = NativePeerSessionHandle(
                sessionId = request.sessionId,
                cameraId = request.cameraId,
                captureGeneration = request.captureGeneration,
                stateMachine = stateMachine,
                frameQueue = queue,
                peerConnection = createdPc,
                videoSource = createdSource,
                videoTrack = createdTrack,
                cachedSpsPps = cachedSpsPps?.copyOf()
            )
            sessions[request.sessionId] = handle
            Pair(true, null)
        } catch (t: Throwable) {
            Log.w(TAG, "Failed preparing PeerConnection for session=${request.sessionId}: ${t.message}")
            encFactory.cancelPendingEncoderBinding(request.sessionId)
            try { peerConnection?.close() } catch (_: Exception) {}
            try { peerConnection?.dispose() } catch (_: Exception) {}
            try { videoTrack?.dispose() } catch (_: Exception) {}
            try { videoSource?.dispose() } catch (_: Exception) {}
            stateMachine.markFailed("PEER_PREPARE_FAILED", t.message ?: "PeerConnection setup failed")
            Pair(false, "PEER_PREPARE_FAILED")
        }
    }

    override fun pushEncodedFrame(sessionId: String, packet: EncodedVideoFramePacket) {
        val handle = sessions[sessionId] ?: return
        if (handle.captureGeneration != packet.captureGeneration || handle.stateMachine.phase.isTerminal) {
            return
        }
        val effectivePacket = if (packet.isKeyFrame && packet.spsPpsConfig == null && handle.cachedSpsPps != null) {
            packet.copy(spsPpsConfig = handle.cachedSpsPps)
        } else {
            packet
        }
        if (!handle.frameQueue.enqueue(effectivePacket)) return

        // Feed a lightweight 16x16 pacing tick into VideoSource so WebRTC invokes PreEncodedH264WebRtcEncoder
        val buffer = JavaI420Buffer.allocate(PACING_WIDTH, PACING_HEIGHT)
        val frame = VideoFrame(buffer, 0, effectivePacket.presentationTimeUs * 1000L)
        try {
            handle.videoSource.capturerObserver.onFrameCaptured(frame)
        } catch (t: Throwable) {
            Log.w(TAG, "VideoSource pacing tick failed for session=$sessionId: ${t.message}")
            closePeerSession(sessionId, "VIDEO_SOURCE_TICK_FAILED")
        } finally {
            frame.release()
        }
    }

    override fun closePeerSession(sessionId: String, reason: String) {
        encoderFactory?.cancelPendingEncoderBinding(sessionId)
        clearSessionVolatileIceServers(sessionId)
        pruneExpiredVolatileIceServers()
        val removed = sessions.remove(sessionId) ?: return
        removed.stateMachine.markDisposed()
        removed.frameQueue.clear()
        try {
            peerExecutor.execute {
                try { removed.peerConnection.close() } catch (_: Exception) {}
                try { removed.peerConnection.dispose() } catch (_: Exception) {}
                try { removed.videoTrack.dispose() } catch (_: Exception) {}
                try { removed.videoSource.dispose() } catch (_: Exception) {}
            }
        } catch (_: RejectedExecutionException) {
            try { removed.peerConnection.close() } catch (_: Exception) {}
            try { removed.peerConnection.dispose() } catch (_: Exception) {}
            try { removed.videoTrack.dispose() } catch (_: Exception) {}
            try { removed.videoSource.dispose() } catch (_: Exception) {}
        }
        Log.d(TAG, "Closed native WebRTC peer session=$sessionId reason=$reason")
    }

    fun handleSignalingOffer(cameraId: String, sessionId: String, sdp: String) {
        val handle = sessions[sessionId]
        if (handle == null || handle.cameraId != cameraId) {
            sendNegotiationFailure(cameraId, sessionId, "UNKNOWN_SESSION", "No active PeerConnection session")
            return
        }
        val sdpCheck = handle.stateMachine.markRemoteOfferAccepted(handle.captureGeneration, sdp)
        if (!sdpCheck.valid) {
            sendNegotiationFailure(
                cameraId,
                sessionId,
                sdpCheck.errorCode ?: "SDP_VALIDATION_FAILED",
                sdpCheck.errorMessage ?: "Invalid H264 offer SDP"
            )
            mediaCoordinatorProvider().revokeSession(sessionId, sdpCheck.errorCode ?: "SDP_VALIDATION_FAILED")
            return
        }

        val remoteDesc = SessionDescription(SessionDescription.Type.OFFER, sdp)
        handle.peerConnection.setRemoteDescription(object : SdpObserver {
            override fun onSetSuccess() {
                val buffered = handle.stateMachine.markRemoteDescriptionCommitted(handle.captureGeneration)
                for (cand in buffered) {
                    handle.peerConnection.addIceCandidate(IceCandidate(cand.sdpMid, cand.sdpMLineIndex, cand.candidate))
                }
                mediaCoordinatorProvider().updateSessionState(
                    sessionId,
                    MediaTransportState.NEGOTIATING,
                    handle.captureGeneration
                )
                createAndSendAnswer(handle)
            }

            override fun onSetFailure(error: String?) {
                val msg = error ?: "setRemoteDescription failed"
                handle.stateMachine.markFailed("SET_REMOTE_SDP_FAILED", msg)
                sendNegotiationFailure(cameraId, sessionId, "SET_REMOTE_SDP_FAILED", msg)
                mediaCoordinatorProvider().revokeSession(sessionId, "SET_REMOTE_SDP_FAILED")
            }

            override fun onCreateSuccess(p0: SessionDescription?) {}
            override fun onCreateFailure(p0: String?) {}
        }, remoteDesc)
    }

    private fun createAndSendAnswer(handle: NativePeerSessionHandle) {
        val constraints = MediaConstraints()
        handle.peerConnection.createAnswer(object : SdpObserver {
            override fun onCreateSuccess(answerSdp: SessionDescription?) {
                if (answerSdp == null) {
                    onCreateFailure("Null answer SDP")
                    return
                }
                val answerCheck = H264SdpNegotiationGuard.validateVideoSdp(answerSdp.description)
                if (!answerCheck.valid) {
                    val code = answerCheck.errorCode ?: "ANSWER_H264_INVALID"
                    handle.stateMachine.markFailed(code, answerCheck.errorMessage ?: "Generated answer invalid")
                    sendNegotiationFailure(handle.cameraId, handle.sessionId, code, answerCheck.errorMessage ?: code)
                    mediaCoordinatorProvider().revokeSession(handle.sessionId, code)
                    return
                }
                handle.peerConnection.setLocalDescription(object : SdpObserver {
                    override fun onSetSuccess() {
                        if (!handle.stateMachine.markLocalDescriptionCommitted(handle.captureGeneration, isAnswer = true)) {
                            return
                        }
                        val payload = CameraSignalingProtocol.buildAnswerJson(
                            cameraId = handle.cameraId,
                            sessionId = handle.sessionId,
                            sdp = answerSdp.description
                        )
                        activeSignalingClient?.sendJson(payload)
                        mediaCoordinatorProvider().updateSessionState(
                            handle.sessionId,
                            MediaTransportState.ICE_CHECKING,
                            handle.captureGeneration
                        )
                    }

                    override fun onSetFailure(error: String?) {
                        val msg = error ?: "setLocalDescription failed"
                        handle.stateMachine.markFailed("SET_LOCAL_SDP_FAILED", msg)
                        sendNegotiationFailure(handle.cameraId, handle.sessionId, "SET_LOCAL_SDP_FAILED", msg)
                        mediaCoordinatorProvider().revokeSession(handle.sessionId, "SET_LOCAL_SDP_FAILED")
                    }

                    override fun onCreateSuccess(p0: SessionDescription?) {}
                    override fun onCreateFailure(p0: String?) {}
                }, answerSdp)
            }

            override fun onCreateFailure(error: String?) {
                val msg = error ?: "createAnswer failed"
                handle.stateMachine.markFailed("CREATE_ANSWER_FAILED", msg)
                sendNegotiationFailure(handle.cameraId, handle.sessionId, "CREATE_ANSWER_FAILED", msg)
                mediaCoordinatorProvider().revokeSession(handle.sessionId, "CREATE_ANSWER_FAILED")
            }

            override fun onSetSuccess() {}
            override fun onSetFailure(p0: String?) {}
        }, constraints)
    }

    private fun createAndSendOffer(handle: NativePeerSessionHandle, renegotiation: Boolean) {
        if (handle.stateMachine.phase.isTerminal || handle.captureGeneration != activeCaptureGeneration.get()) {
            return
        }
        val constraints = MediaConstraints().apply {
            mandatory.add(MediaConstraints.KeyValuePair("OfferToReceiveVideo", "false"))
        }
        handle.peerConnection.createOffer(object : SdpObserver {
            override fun onCreateSuccess(offerSdp: SessionDescription?) {
                if (offerSdp == null) {
                    onCreateFailure("Null offer SDP")
                    return
                }
                if (handle.stateMachine.phase.isTerminal || handle.captureGeneration != activeCaptureGeneration.get()) {
                    return
                }
                val offerCheck = H264SdpNegotiationGuard.validateVideoSdp(offerSdp.description)
                if (!offerCheck.valid) {
                    val code = offerCheck.errorCode ?: "OFFER_H264_INVALID"
                    handle.stateMachine.markFailed(code, offerCheck.errorMessage ?: code)
                    sendNegotiationFailure(handle.cameraId, handle.sessionId, code, offerCheck.errorMessage ?: code)
                    mediaCoordinatorProvider().revokeSession(handle.sessionId, code)
                    return
                }
                handle.peerConnection.setLocalDescription(object : SdpObserver {
                    override fun onSetSuccess() {
                        if (!handle.stateMachine.markLocalOfferCreated(handle.captureGeneration)) {
                            return
                        }
                        val payload = CameraSignalingProtocol.buildOfferJson(
                            cameraId = handle.cameraId,
                            sessionId = handle.sessionId,
                            sdp = offerSdp.description,
                            renegotiation = renegotiation
                        )
                        activeSignalingClient?.sendJson(payload)
                        mediaCoordinatorProvider().updateSessionState(
                            handle.sessionId,
                            MediaTransportState.NEGOTIATING,
                            handle.captureGeneration
                        )
                    }

                    override fun onSetFailure(error: String?) {
                        val msg = error ?: "setLocalDescription failed"
                        handle.stateMachine.markFailed("SET_LOCAL_SDP_FAILED", msg)
                        sendNegotiationFailure(handle.cameraId, handle.sessionId, "SET_LOCAL_SDP_FAILED", msg)
                        mediaCoordinatorProvider().revokeSession(handle.sessionId, "SET_LOCAL_SDP_FAILED")
                    }

                    override fun onCreateSuccess(p0: SessionDescription?) {}
                    override fun onCreateFailure(p0: String?) {}
                }, offerSdp)
            }

            override fun onCreateFailure(error: String?) {
                val msg = error ?: "createOffer failed"
                handle.stateMachine.markFailed("CREATE_OFFER_FAILED", msg)
                sendNegotiationFailure(handle.cameraId, handle.sessionId, "CREATE_OFFER_FAILED", msg)
                mediaCoordinatorProvider().revokeSession(handle.sessionId, "CREATE_OFFER_FAILED")
            }

            override fun onSetSuccess() {}
            override fun onSetFailure(p0: String?) {}
        }, constraints)
    }

    fun handleSignalingAnswer(cameraId: String, sessionId: String, sdp: String) {
        val handle = sessions[sessionId] ?: return
        if (handle.cameraId != cameraId ||
            handle.stateMachine.phase.isTerminal ||
            handle.captureGeneration != activeCaptureGeneration.get()
        ) {
            return
        }
        val check = H264SdpNegotiationGuard.validateVideoSdp(sdp)
        if (!check.valid) {
            val code = check.errorCode ?: "REMOTE_ANSWER_INVALID"
            handle.stateMachine.markFailed(code, check.errorMessage ?: code)
            sendNegotiationFailure(cameraId, sessionId, code, check.errorMessage ?: code)
            mediaCoordinatorProvider().revokeSession(sessionId, code)
            return
        }
        val remoteDesc = SessionDescription(SessionDescription.Type.ANSWER, sdp)
        handle.peerConnection.setRemoteDescription(object : SdpObserver {
            override fun onSetSuccess() {
                if (handle.stateMachine.phase.isTerminal || handle.captureGeneration != activeCaptureGeneration.get()) {
                    return
                }
                val buffered = handle.stateMachine.markRemoteDescriptionCommitted(handle.captureGeneration)
                for (cand in buffered) {
                    handle.peerConnection.addIceCandidate(IceCandidate(cand.sdpMid, cand.sdpMLineIndex, cand.candidate))
                }
                mediaCoordinatorProvider().updateSessionState(
                    sessionId,
                    MediaTransportState.ICE_CHECKING,
                    handle.captureGeneration
                )
            }

            override fun onSetFailure(error: String?) {
                val msg = error ?: "Failed to set answer"
                handle.stateMachine.markFailed("SET_REMOTE_ANSWER_FAILED", msg)
                sendNegotiationFailure(cameraId, sessionId, "SET_REMOTE_ANSWER_FAILED", msg)
                mediaCoordinatorProvider().revokeSession(sessionId, "SET_REMOTE_ANSWER_FAILED")
            }

            override fun onCreateSuccess(p0: SessionDescription?) {}
            override fun onCreateFailure(p0: String?) {}
        }, remoteDesc)
    }

    fun handleRemoteIceCandidate(
        cameraId: String,
        sessionId: String,
        candidate: String,
        sdpMid: String?,
        sdpMLineIndex: Int?
    ) {
        val handle = sessions[sessionId] ?: return
        if (handle.cameraId != cameraId) return
        val (accepted, immediate) = handle.stateMachine.acceptOrBufferRemoteIceCandidate(
            expectedGeneration = handle.captureGeneration,
            candidate = candidate,
            sdpMid = sdpMid,
            sdpMLineIndex = sdpMLineIndex ?: 0
        )
        if (accepted && immediate != null) {
            handle.peerConnection.addIceCandidate(
                IceCandidate(immediate.sdpMid, immediate.sdpMLineIndex, immediate.candidate)
            )
        }
    }

    fun triggerIceRestart(sessionId: String, reason: String = "ICE_RESTART"): Boolean {
        if (isDisposed.get()) return false
        val handle = sessions[sessionId] ?: return false
        if (handle.stateMachine.phase.isTerminal || handle.captureGeneration != activeCaptureGeneration.get()) {
            return false
        }

        val nowSec = System.currentTimeMillis() / 1000L
        pruneExpiredVolatileIceServers(nowSec)
        val activeConfigs = sessionIceServers[sessionId] ?: volatileIceServers
        val iceCheck = FailClosedIceConfigValidator.validate(
            servers = activeConfigs.map { it.toDescriptor() },
            allowHostOnlyForTesting = allowHostOnlyForTesting,
            nowEpochSec = nowSec
        )
        if (!iceCheck.usable) {
            val code = iceCheck.errorCode ?: "TURN_CREDENTIALS_EXPIRED"
            onTurnRefreshNeeded?.invoke(handle.cameraId, sessionId, code)
            handle.stateMachine.markFailed(code, iceCheck.errorMessage ?: code)
            sendNegotiationFailure(handle.cameraId, handle.sessionId, code, iceCheck.errorMessage ?: code)
            mediaCoordinatorProvider().revokeSession(sessionId, code)
            return false
        }

        val earliestTurnExpirySec = activeConfigs
            .filter { cfg ->
                cfg.urls.any { it.startsWith("turn:", ignoreCase = true) || it.startsWith("turns:", ignoreCase = true) }
            }
            .mapNotNull { it.expiresAtEpochSec }
            .minOrNull()
        if (earliestTurnExpirySec != null && earliestTurnExpirySec - nowSec <= TURN_REFRESH_WINDOW_SEC) {
            onTurnRefreshNeeded?.invoke(handle.cameraId, sessionId, "TURN_CREDENTIALS_EXPIRING_SOON")
            scheduleProactiveTurnRefreshIfConfigured(handle.cameraId, sessionId, handle.captureGeneration)
        }

        iceRestartCount.incrementAndGet()
        lastIceRestartReason = reason
        handle.peerConnection.restartIce()
        mediaCoordinatorProvider().updateSessionState(
            sessionId,
            MediaTransportState.RECONNECTING,
            handle.captureGeneration
        )
        createAndSendOffer(handle, renegotiation = true)
        return true
    }

    /**
     * Triggers in-place ICE restart + renegotiation across all active non-terminal viewer
     * PeerConnections bound to the current capture generation without stopping Camera2 capture or encoder.
     */
    fun triggerIceRestartForActiveSessions(reason: String = "NETWORK_HANDOFF"): Int {
        if (isDisposed.get()) return 0
        val currentGen = activeCaptureGeneration.get()
        if (currentGen <= 0) return 0
        var restarted = 0
        for (sid in sessions.keys.toList()) {
            val handle = sessions[sid] ?: continue
            if (!handle.stateMachine.phase.isTerminal && handle.captureGeneration == currentGen) {
                if (triggerIceRestart(sid, reason)) {
                    restarted++
                }
            }
        }
        return restarted
    }

    private fun buildPeerObserver(
        sessionId: String,
        cameraId: String,
        expectedGeneration: Int,
        stateMachine: WebRtcSessionStateMachine
    ): PeerConnection.Observer {
        return object : PeerConnection.Observer {
            override fun onSignalingChange(newState: PeerConnection.SignalingState?) {}

            override fun onIceConnectionChange(newState: PeerConnection.IceConnectionState?) {
                if (newState == null) return
                val mapped = stateMachine.updateIceConnectionState(newState.name, expectedGeneration) ?: return
                mediaCoordinatorProvider().updateSessionState(sessionId, mapped, expectedGeneration)
                if (newState == PeerConnection.IceConnectionState.FAILED) {
                    sendNegotiationFailure(cameraId, sessionId, "ICE_FAILED", "ICE connection failed")
                    mediaCoordinatorProvider().revokeSession(sessionId, "ICE_FAILED")
                }
            }

            override fun onStandardizedIceConnectionChange(newState: PeerConnection.IceConnectionState?) {}

            override fun onConnectionChange(newState: PeerConnection.PeerConnectionState?) {
                if (newState == null) return
                val mapped = stateMachine.updatePeerConnectionState(newState.name, expectedGeneration) ?: return
                mediaCoordinatorProvider().updateSessionState(sessionId, mapped, expectedGeneration)
                if (newState == PeerConnection.PeerConnectionState.FAILED) {
                    if (!mediaCoordinatorProvider().revokeSession(sessionId, "PEER_CONNECTION_FAILED")) {
                        closePeerSession(sessionId, "PEER_CONNECTION_FAILED")
                    }
                }
            }

            override fun onIceConnectionReceivingChange(receiving: Boolean) {}

            override fun onIceGatheringChange(newState: PeerConnection.IceGatheringState?) {}

            override fun onIceCandidate(candidate: IceCandidate?) {
                if (candidate == null || stateMachine.phase.isTerminal) return
                if (stateMachine.captureGeneration != expectedGeneration) return
                val payload = CameraSignalingProtocol.buildIceCandidateJson(
                    cameraId = cameraId,
                    sessionId = sessionId,
                    candidate = candidate.sdp,
                    sdpMid = candidate.sdpMid,
                    sdpMLineIndex = candidate.sdpMLineIndex
                )
                activeSignalingClient?.sendJson(payload)
            }

            override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>?) {}

            override fun onAddStream(stream: MediaStream?) {}

            override fun onRemoveStream(stream: MediaStream?) {}

            override fun onDataChannel(dataChannel: org.webrtc.DataChannel?) {}

            override fun onRenegotiationNeeded() {}

            override fun onAddTrack(receiver: RtpReceiver?, mediaStreams: Array<out MediaStream>?) {}
        }
    }

    private fun sendNegotiationFailure(cameraId: String, sessionId: String, errorCode: String, reason: String) {
        val client = activeSignalingClient ?: return
        val json = CameraSignalingProtocol.buildNegotiationFailedJson(cameraId, sessionId, errorCode, reason)
        client.sendJson(json)
    }

    override fun onSignalingConnectionStateChanged(connected: Boolean, reconnecting: Boolean, reason: String?) {
        isSignalingConnected = connected
        isSignalingReconnecting = reconnecting
        lastSignalingReason = reason
        if (connected) {
            isSignalingReconnectExhausted = false
        } else if (!reconnecting && reason == "RECONNECT_EXHAUSTED") {
            isSignalingReconnectExhausted = true
        }
        notifySignalingUiStateChanged()
    }

    override fun onSignalingEvent(event: SignalingInboundEvent) {
        val coord = mediaCoordinatorProvider()
        when (event) {
            is SignalingInboundEvent.AuthOk -> {
                isSignalingConnected = true
                isSignalingReconnecting = false
                isSignalingReconnectExhausted = false
                lastSignalingReason = null
                notifySignalingUiStateChanged()
                val currentGen = activeCaptureGeneration.get()
                if (currentGen > 0) {
                    for (sid in sessions.keys.toList()) {
                        val handle = sessions[sid] ?: continue
                        val sessionState = coord.getSession(sid)?.state
                        if (!handle.stateMachine.phase.isTerminal &&
                            handle.captureGeneration == currentGen &&
                            sessionState == MediaTransportState.RECONNECTING
                        ) {
                            triggerIceRestart(sid, "SIGNALING_RECONNECTED")
                        }
                    }
                }
            }
            is SignalingInboundEvent.SessionInitiate -> {
                val expiresAtMs = parseIsoExpiryOrDefault(event.expiresAtIso)
                if (expiresAtMs <= System.currentTimeMillis()) {
                    clearSessionVolatileIceServers(event.sessionId)
                    sendNegotiationFailure(
                        event.cameraId,
                        event.sessionId,
                        "SESSION_TOKEN_EXPIRED",
                        "Session authorization has already expired"
                    )
                    return
                }
                val gen = activeCaptureGeneration.get()
                val hasPreloadedIce = hasSessionIceCredentials(event.sessionId) ||
                    (volatileIceServers.isNotEmpty() && FailClosedIceConfigValidator.validate(
                        servers = volatileIceServers.map { it.toDescriptor() },
                        allowHostOnlyForTesting = allowHostOnlyForTesting
                    ).usable) ||
                    allowHostOnlyForTesting

                if (hasPreloadedIce) {
                    completeAuthorizedSessionCreationAndOffer(
                        cameraId = event.cameraId,
                        sessionId = event.sessionId,
                        captureGeneration = gen,
                        expiresAtMs = expiresAtMs
                    )
                    return
                }

                val cpCfg = controlPlaneConfig
                if (cpCfg == null || cpCfg.cameraId != event.cameraId) {
                    // Preserve fail-closed rejection (ICE_CONFIG_UNAVAILABLE) when control-plane context is absent
                    completeAuthorizedSessionCreationAndOffer(
                        cameraId = event.cameraId,
                        sessionId = event.sessionId,
                        captureGeneration = gen,
                        expiresAtMs = expiresAtMs
                    )
                    return
                }

                val expectedCpEpoch = controlPlaneEpoch.get()
                try {
                    peerExecutor.execute {
                        if (isDisposed.get() ||
                            controlPlaneEpoch.get() != expectedCpEpoch ||
                            activeCaptureGeneration.get() != gen ||
                            System.currentTimeMillis() >= expiresAtMs
                        ) {
                            return@execute
                        }
                        val fetchRes = turnCredentialFetcher(
                            cpCfg.apiBaseUrl,
                            cpCfg.cameraId,
                            cpCfg.deviceId,
                            cpCfg.credential,
                            event.sessionId,
                            cpCfg.allowInsecureDevLocalhost
                        )
                        if (isDisposed.get() ||
                            controlPlaneEpoch.get() != expectedCpEpoch ||
                            activeCaptureGeneration.get() != gen ||
                            System.currentTimeMillis() >= expiresAtMs
                        ) {
                            clearSessionVolatileIceServers(event.sessionId)
                            return@execute
                        }
                        if (!fetchRes.success || fetchRes.rawBody == null) {
                            sendNegotiationFailure(
                                event.cameraId,
                                event.sessionId,
                                fetchRes.errorCode ?: "TURN_UNAVAILABLE",
                                fetchRes.errorMessage ?: "Unable to fetch ephemeral TURN credentials"
                            )
                            return@execute
                        }
                        val applied = applyTurnCredentialsJsonForSession(
                            expectedCameraId = event.cameraId,
                            expectedSessionId = event.sessionId,
                            rawJsonResponse = fetchRes.rawBody
                        )
                        if (!applied.usable) {
                            sendNegotiationFailure(
                                event.cameraId,
                                event.sessionId,
                                applied.errorCode ?: "TURN_CREDENTIALS_INVALID",
                                applied.errorMessage ?: "TURN credentials failed fail-closed validation"
                            )
                            return@execute
                        }
                        completeAuthorizedSessionCreationAndOffer(
                            cameraId = event.cameraId,
                            sessionId = event.sessionId,
                            captureGeneration = gen,
                            expiresAtMs = expiresAtMs
                        )
                    }
                } catch (_: RejectedExecutionException) {}
            }
            is SignalingInboundEvent.WebRtcOffer -> {
                handleSignalingOffer(event.cameraId, event.sessionId, event.sdp)
            }
            is SignalingInboundEvent.WebRtcAnswer -> {
                handleSignalingAnswer(event.cameraId, event.sessionId, event.sdp)
            }
            is SignalingInboundEvent.RemoteIceCandidate -> {
                handleRemoteIceCandidate(
                    event.cameraId,
                    event.sessionId,
                    event.candidate,
                    event.sdpMid,
                    event.sdpMLineIndex
                )
            }
            is SignalingInboundEvent.SessionRestart -> {
                triggerIceRestart(event.sessionId, event.reason ?: "PEER_SESSION_RESTART")
            }
            is SignalingInboundEvent.SessionTerminated -> {
                clearSessionVolatileIceServers(event.sessionId)
                coord.revokeSession(event.sessionId, event.reason ?: "SESSION_TERMINATED")
            }
            is SignalingInboundEvent.PeerDisconnected -> {
                if (event.temporary) {
                    coord.updateSessionState(
                        event.sessionId,
                        MediaTransportState.RECONNECTING,
                        activeCaptureGeneration.get()
                    )
                } else {
                    clearSessionVolatileIceServers(event.sessionId)
                    coord.revokeSession(event.sessionId, "PEER_DISCONNECTED")
                }
            }
            is SignalingInboundEvent.SignalingDisconnected -> {
                isSignalingConnected = false
                isSignalingReconnecting = false
                if (event.code == "RECONNECT_EXHAUSTED") {
                    isSignalingReconnectExhausted = true
                }
                lastSignalingReason = event.code
                notifySignalingUiStateChanged()
            }
            is SignalingInboundEvent.ServerError -> {
                lastSignalingReason = event.code
                Log.w(TAG, "Signaling server error code=${event.code}")
            }
            is SignalingInboundEvent.ProtocolRejected -> {
                lastSignalingReason = event.code
                Log.w(TAG, "Signaling protocol violation code=${event.code}")
            }
        }
    }

    private fun parseIsoExpiryOrDefault(iso: String): Long {
        return try {
            java.time.Instant.parse(iso).toEpochMilli()
        } catch (_: Exception) {
            System.currentTimeMillis() + 300_000L
        }
    }

    fun getNativeDiagnosticSnapshot(): Map<String, Any?> {
        val nowSec = System.currentTimeMillis() / 1000L
        pruneExpiredVolatileIceServers(nowSec)
        val hasValidSessionIce = sessionIceServers.values.any { list ->
            FailClosedIceConfigValidator.validate(
                servers = list.map { it.toDescriptor() },
                allowHostOnlyForTesting = allowHostOnlyForTesting,
                nowEpochSec = nowSec
            ).usable
        }
        val fallbackValidation = FailClosedIceConfigValidator.validate(
            servers = volatileIceServers.map { it.toDescriptor() },
            allowHostOnlyForTesting = allowHostOnlyForTesting,
            nowEpochSec = nowSec
        )
        val iceConfigured = hasValidSessionIce || fallbackValidation.usable
        return mapOf(
            "nativeWebRtcSdkArtifact" to NATIVE_WEBRTC_SDK_ARTIFACT,
            "isMediaEngineAvailable" to isMediaEngineAvailable,
            "isSignalingConnected" to isSignalingConnected,
            "isSignalingReconnecting" to isSignalingReconnecting,
            "isSignalingReconnectExhausted" to isSignalingReconnectExhausted,
            "controlPlaneConfigured" to (controlPlaneConfig != null),
            "lastSignalingReason" to lastSignalingReason,
            "iceRestartCount" to iceRestartCount.get(),
            "lastIceRestartReason" to lastIceRestartReason,
            "iceConfigured" to iceConfigured,
            "iceErrorCode" to if (iceConfigured) null else fallbackValidation.errorCode,
            "activePeerSessions" to sessions.values.map { it.stateMachine.toSanitizedDiagnosticMap() }
        )
    }

    private fun completeAuthorizedSessionCreationAndOffer(
        cameraId: String,
        sessionId: String,
        captureGeneration: Int,
        expiresAtMs: Long
    ) {
        val coord = mediaCoordinatorProvider()
        val req = AuthorizedMediaSessionRequest(
            cameraId = cameraId,
            sessionId = sessionId,
            captureGeneration = captureGeneration,
            expiresAtMs = expiresAtMs,
            isAuthorized = true
        )
        val res = coord.createAuthorizedSession(req)
        if (!res.accepted) {
            sendNegotiationFailure(
                cameraId,
                sessionId,
                res.errorCode ?: "SESSION_REJECTED",
                res.errorMessage ?: "Media session rejected"
            )
            return
        }
        sessions[sessionId]?.let { createdHandle ->
            createAndSendOffer(createdHandle, renegotiation = false)
        }
    }

    private fun scheduleProactiveTurnRefreshIfConfigured(
        cameraId: String,
        sessionId: String,
        captureGeneration: Int
    ) {
        val cpCfg = controlPlaneConfig ?: return
        if (cpCfg.cameraId != cameraId) return
        if (!inFlightTurnRefreshes.add(sessionId)) return

        val expectedCpEpoch = controlPlaneEpoch.get()
        try {
            peerExecutor.execute {
                try {
                    val existing = sessions[sessionId]
                    if (isDisposed.get() ||
                        controlPlaneEpoch.get() != expectedCpEpoch ||
                        activeCaptureGeneration.get() != captureGeneration ||
                        existing == null ||
                        existing.stateMachine.phase.isTerminal
                    ) {
                        return@execute
                    }
                    val fetchRes = turnCredentialFetcher(
                        cpCfg.apiBaseUrl,
                        cpCfg.cameraId,
                        cpCfg.deviceId,
                        cpCfg.credential,
                        sessionId,
                        cpCfg.allowInsecureDevLocalhost
                    )
                    val postHandle = sessions[sessionId]
                    if (isDisposed.get() ||
                        controlPlaneEpoch.get() != expectedCpEpoch ||
                        activeCaptureGeneration.get() != captureGeneration ||
                        postHandle == null ||
                        postHandle.stateMachine.phase.isTerminal
                    ) {
                        return@execute
                    }
                    if (fetchRes.success && fetchRes.rawBody != null) {
                        applyTurnCredentialsJsonForSession(
                            expectedCameraId = cameraId,
                            expectedSessionId = sessionId,
                            rawJsonResponse = fetchRes.rawBody
                        )
                    }
                } finally {
                    inFlightTurnRefreshes.remove(sessionId)
                }
            }
        } catch (_: RejectedExecutionException) {
            inFlightTurnRefreshes.remove(sessionId)
        }
    }

    /**
     * Releases all active PeerConnections, volatile ICE credentials, signaling connection, and native
     * factory/EGL resources cleanly while allowing safe re-initialization if the service restarts
     * in the same OS process.
     */
    fun shutdownRuntimeResources(reason: String = "SUPERVISOR_DESTROYED") {
        val ids = sessions.keys.toList()
        ids.forEach { closePeerSession(it, reason) }
        encoderFactory?.clearPendingEncoderBindings()
        clearControlPlaneConfig()
        clearVolatileIceServers()
        activeSignalingClient?.disconnect(reason)
        synchronized(lock) {
            try { peerConnectionFactory?.dispose() } catch (_: Exception) {}
            peerConnectionFactory = null
            encoderFactory = null
            try { eglBase?.release() } catch (_: Exception) {}
            eglBase = null
        }
    }

    fun dispose() {
        if (!isDisposed.compareAndSet(false, true)) return
        shutdownRuntimeResources("ENGINE_DISPOSED")
        activeSignalingClient?.dispose()
        activeSignalingClient = null
        peerExecutor.shutdownNow()
    }
}
