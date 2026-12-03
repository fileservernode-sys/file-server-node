package net.remotenode.fileserver.camera

import android.util.Log
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import org.json.JSONObject
import java.net.URI
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ThreadLocalRandom
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * Validated ICE / STUN / TURN configuration contract (Phase 22.2).
 * Fails closed when TURN infrastructure is unavailable, expired, or misconfigured.
 */
data class IceValidationResult(
    val usable: Boolean,
    val validServers: List<IceServerDescriptor> = emptyList(),
    val errorCode: String? = null,
    val errorMessage: String? = null
)

object FailClosedIceConfigValidator {
    private val PUBLIC_THIRD_PARTY_FALLBACK_HOSTS = setOf(
        "stun.l.google.com",
        "stun1.l.google.com",
        "stun2.l.google.com",
        "stun3.l.google.com",
        "stun4.l.google.com",
        "openrelay.metered.ca",
        "relay.metered.ca",
        "global.stun.twilio.com",
        "numb.viagenie.ca",
        "turn.bistri.com",
        "stun.stunprotocol.org"
    )

    private fun extractHostFromIceUrl(url: String): String {
        val afterColon = url.substringAfter(':', "")
        val beforeQuery = afterColon.substringBefore('?')
        return beforeQuery.substringBeforeLast(':').trim().lowercase()
    }

    fun validate(
        servers: List<IceServerDescriptor>,
        allowHostOnlyForTesting: Boolean = false,
        nowEpochSec: Long = System.currentTimeMillis() / 1000L
    ): IceValidationResult {
        if (servers.isEmpty()) {
            return if (allowHostOnlyForTesting) {
                IceValidationResult(usable = true, validServers = emptyList())
            } else {
                IceValidationResult(
                    usable = false,
                    errorCode = "ICE_CONFIG_UNAVAILABLE",
                    errorMessage = "Usable STUN/TURN ICE server configuration is required before starting WebRTC negotiation."
                )
            }
        }

        val accepted = mutableListOf<IceServerDescriptor>()
        for (server in servers) {
            if (server.urls.isEmpty()) {
                return IceValidationResult(
                    usable = false,
                    errorCode = "ICE_URL_EMPTY",
                    errorMessage = "ICE server entry must define at least one URL."
                )
            }
            for (url in server.urls) {
                val lowerUrl = url.trim().lowercase()
                val validScheme = lowerUrl.startsWith("stun:") ||
                    lowerUrl.startsWith("turn:") ||
                    lowerUrl.startsWith("turns:")
                if (!validScheme) {
                    return IceValidationResult(
                        usable = false,
                        errorCode = "ICE_URL_SCHEME_INVALID",
                        errorMessage = "ICE URL scheme must be stun:, turn:, or turns:."
                    )
                }
                val host = extractHostFromIceUrl(lowerUrl)
                if (!allowHostOnlyForTesting && PUBLIC_THIRD_PARTY_FALLBACK_HOSTS.contains(host)) {
                    return IceValidationResult(
                        usable = false,
                        errorCode = "ICE_THIRD_PARTY_FORBIDDEN",
                        errorMessage = "Public third-party STUN/TURN relays cannot be used."
                    )
                }
            }
            val requiresCredentials = server.urls.any {
                it.startsWith("turn:", ignoreCase = true) || it.startsWith("turns:", ignoreCase = true)
            }
            if (requiresCredentials) {
                if (!server.hasEphemeralCredentials) {
                    return IceValidationResult(
                        usable = false,
                        errorCode = "TURN_CREDENTIALS_MISSING",
                        errorMessage = "TURN servers require ephemeral HMAC credentials."
                    )
                }
                val exp = server.expiresAtEpochSec
                if (exp == null || exp <= nowEpochSec) {
                    return IceValidationResult(
                        usable = false,
                        errorCode = "TURN_CREDENTIALS_EXPIRED",
                        errorMessage = "Expired TURN credentials cannot be used."
                    )
                }
            }
            accepted.add(server)
        }
        return IceValidationResult(usable = true, validServers = accepted)
    }
}

sealed class SignalingInboundEvent {
    data class AuthOk(val cameraId: String, val epoch: Long, val activeViewers: Int) : SignalingInboundEvent()
    data class SessionInitiate(val cameraId: String, val sessionId: String, val expiresAtIso: String, val requestId: String?) : SignalingInboundEvent()
    data class WebRtcOffer(val cameraId: String, val sessionId: String, val sdp: String, val renegotiation: Boolean) : SignalingInboundEvent()
    data class WebRtcAnswer(val cameraId: String, val sessionId: String, val sdp: String) : SignalingInboundEvent()
    data class RemoteIceCandidate(
        val cameraId: String,
        val sessionId: String,
        val candidate: String,
        val sdpMid: String?,
        val sdpMLineIndex: Int?
    ) : SignalingInboundEvent()
    data class SessionRestart(val cameraId: String, val sessionId: String, val reason: String?) : SignalingInboundEvent()
    data class SessionTerminated(val cameraId: String, val sessionId: String, val reason: String?) : SignalingInboundEvent()
    data class PeerDisconnected(val cameraId: String, val sessionId: String, val temporary: Boolean) : SignalingInboundEvent()
    data class SignalingDisconnected(val cameraId: String, val code: String, val reason: String?) : SignalingInboundEvent()
    data class ServerError(val code: String, val message: String) : SignalingInboundEvent()
    data class ProtocolRejected(val code: String, val message: String) : SignalingInboundEvent()
}

interface CameraSignalingEventsListener {
    fun onSignalingConnectionStateChanged(connected: Boolean, reconnecting: Boolean, reason: String?)
    fun onSignalingEvent(event: SignalingInboundEvent)
}

/**
 * Pure protocol serializer & fail-closed parser matching backend
 * `main website/Backend/src/services/camera_signaling_service.ts` (`version = "1.0"`).
 *
 * Security Invariants:
 * - Never embeds credentials, SDP bodies, or ICE candidates in logs or diagnostics.
 * - Rejects forbidden media/file keys (`MEDIA_PAYLOAD_FORBIDDEN`) and binary frames.
 * - Rejects mismatched `cameraId`, wrong `version`, or oversized SDP/ICE payloads.
 */
object CameraSignalingProtocol {
    const val PROTOCOL_VERSION = "1.0"
    const val MAX_SDP_BYTES = 32768
    const val MAX_ICE_BYTES = 4096

    private val FORBIDDEN_MEDIA_KEYS = setOf(
        "dataBase64", "binaryPayload", "chunk", "chunkIndex", "totalChunks",
        "fileData", "filePath", "mediaFrame", "videoFrame", "audioFrame"
    )

    fun buildCameraAuthJson(cameraId: String, deviceId: String, credential: String): String {
        return JSONObject().apply {
            put("version", PROTOCOL_VERSION)
            put("type", "SIGNALING_AUTH")
            put("role", "CAMERA")
            put("cameraId", cameraId)
            put("deviceId", deviceId)
            put("credential", credential)
        }.toString()
    }

    fun buildOfferJson(
        cameraId: String,
        sessionId: String,
        sdp: String,
        renegotiation: Boolean = false
    ): String {
        require(sdp.isNotEmpty() && sdp.length <= MAX_SDP_BYTES) { "SDP size out of protocol bounds" }
        return JSONObject().apply {
            put("version", PROTOCOL_VERSION)
            put("type", "WEBRTC_OFFER")
            put("cameraId", cameraId)
            put("sessionId", sessionId)
            put("sdpType", "offer")
            put("sdp", sdp)
            if (renegotiation) put("renegotiation", true)
        }.toString()
    }

    fun buildAnswerJson(cameraId: String, sessionId: String, sdp: String): String {
        require(sdp.isNotEmpty() && sdp.length <= MAX_SDP_BYTES) { "SDP size out of protocol bounds" }
        return JSONObject().apply {
            put("version", PROTOCOL_VERSION)
            put("type", "WEBRTC_ANSWER")
            put("cameraId", cameraId)
            put("sessionId", sessionId)
            put("sdpType", "answer")
            put("sdp", sdp)
        }.toString()
    }

    fun buildIceCandidateJson(
        cameraId: String,
        sessionId: String,
        candidate: String,
        sdpMid: String?,
        sdpMLineIndex: Int
    ): String {
        require(candidate.length <= MAX_ICE_BYTES) { "ICE candidate size out of protocol bounds" }
        return JSONObject().apply {
            put("version", PROTOCOL_VERSION)
            put("type", "ICE_CANDIDATE")
            put("cameraId", cameraId)
            put("sessionId", sessionId)
            put("candidate", candidate)
            if (sdpMid != null) put("sdpMid", sdpMid)
            put("sdpMLineIndex", sdpMLineIndex)
        }.toString()
    }

    fun buildNegotiationFailedJson(cameraId: String, sessionId: String, errorCode: String, reason: String): String {
        return JSONObject().apply {
            put("version", PROTOCOL_VERSION)
            put("type", "NEGOTIATION_FAILED")
            put("cameraId", cameraId)
            put("sessionId", sessionId)
            put("errorCode", errorCode.take(64))
            put("reason", reason.take(256))
        }.toString()
    }

    fun buildPingJson(cameraId: String): String {
        return JSONObject().apply {
            put("version", PROTOCOL_VERSION)
            put("type", "PING")
            put("cameraId", cameraId)
        }.toString()
    }

    fun parseIncomingMessage(rawText: String, expectedCameraId: String): SignalingInboundEvent? {
        val obj = try {
            JSONObject(rawText)
        } catch (_: Exception) {
            return SignalingInboundEvent.ProtocolRejected("INVALID_JSON", "Malformed JSON frame")
        }

        val keys = obj.keys()
        while (keys.hasNext()) {
            if (FORBIDDEN_MEDIA_KEYS.contains(keys.next())) {
                return SignalingInboundEvent.ProtocolRejected(
                    "MEDIA_PAYLOAD_FORBIDDEN",
                    "Media payloads are prohibited on signaling WebSocket"
                )
            }
        }

        if (obj.optString("version") != PROTOCOL_VERSION) {
            return SignalingInboundEvent.ProtocolRejected(
                "PROTOCOL_VERSION_UNSUPPORTED",
                "Unsupported signaling protocol version"
            )
        }

        val type = obj.optString("type", "")
        if (type.isBlank()) {
            return SignalingInboundEvent.ProtocolRejected("INVALID_SIGNALING_PAYLOAD", "Missing message type")
        }

        if (type == "PONG" || type == "PING") {
            return null
        }

        if (type == "SIGNALING_ERROR") {
            return SignalingInboundEvent.ServerError(
                code = obj.optString("code", "SIGNALING_ERROR"),
                message = obj.optString("message", "Server rejected signaling request")
            )
        }

        val msgCamId = obj.optString("cameraId", "")
        if (msgCamId.isBlank() || msgCamId != expectedCameraId) {
            return SignalingInboundEvent.ProtocolRejected("CAMERA_MISMATCH", "Mismatched cameraId")
        }

        return when (type) {
            "SIGNALING_AUTH_OK" -> SignalingInboundEvent.AuthOk(
                cameraId = msgCamId,
                epoch = obj.optLong("epoch", 0L),
                activeViewers = obj.optInt("activeViewers", 0)
            )
            "SESSION_INITIATE" -> {
                val sid = obj.optString("sessionId", "")
                if (sid.isBlank()) return SignalingInboundEvent.ProtocolRejected("INVALID_SIGNALING_PAYLOAD", "Missing sessionId")
                SignalingInboundEvent.SessionInitiate(
                    cameraId = msgCamId,
                    sessionId = sid,
                    expiresAtIso = obj.optString("expiresAt", ""),
                    requestId = obj.optString("requestId", "").takeIf { it.isNotEmpty() }
                )
            }
            "WEBRTC_OFFER" -> {
                val sid = obj.optString("sessionId", "")
                val sdpType = obj.optString("sdpType", "")
                val sdp = obj.optString("sdp", "")
                if (sid.isBlank() || sdpType != "offer" || sdp.isEmpty() || sdp.length > MAX_SDP_BYTES) {
                    return SignalingInboundEvent.ProtocolRejected("INVALID_SDP_OFFER", "Malformed WEBRTC_OFFER")
                }
                SignalingInboundEvent.WebRtcOffer(
                    cameraId = msgCamId,
                    sessionId = sid,
                    sdp = sdp,
                    renegotiation = obj.optBoolean("renegotiation", false)
                )
            }
            "WEBRTC_ANSWER" -> {
                val sid = obj.optString("sessionId", "")
                val sdpType = obj.optString("sdpType", "")
                val sdp = obj.optString("sdp", "")
                if (sid.isBlank() || sdpType != "answer" || sdp.isEmpty() || sdp.length > MAX_SDP_BYTES) {
                    return SignalingInboundEvent.ProtocolRejected("INVALID_SDP_ANSWER", "Malformed WEBRTC_ANSWER")
                }
                SignalingInboundEvent.WebRtcAnswer(
                    cameraId = msgCamId,
                    sessionId = sid,
                    sdp = sdp
                )
            }
            "ICE_CANDIDATE" -> {
                val sid = obj.optString("sessionId", "")
                val cand = obj.optString("candidate", "")
                if (sid.isBlank() || cand.length > MAX_ICE_BYTES) {
                    return SignalingInboundEvent.ProtocolRejected("INVALID_ICE_CANDIDATE", "Malformed ICE_CANDIDATE")
                }
                SignalingInboundEvent.RemoteIceCandidate(
                    cameraId = msgCamId,
                    sessionId = sid,
                    candidate = cand,
                    sdpMid = obj.optString("sdpMid", "").takeIf { it.isNotEmpty() },
                    sdpMLineIndex = if (obj.has("sdpMLineIndex")) obj.optInt("sdpMLineIndex") else null
                )
            }
            "SESSION_RESTART" -> {
                val sid = obj.optString("sessionId", "")
                if (sid.isBlank()) return SignalingInboundEvent.ProtocolRejected("INVALID_SIGNALING_PAYLOAD", "Missing sessionId")
                SignalingInboundEvent.SessionRestart(msgCamId, sid, obj.optString("reason", "").takeIf { it.isNotEmpty() })
            }
            "SESSION_TERMINATE", "NEGOTIATION_FAILED" -> {
                val sid = obj.optString("sessionId", "")
                if (sid.isBlank()) return SignalingInboundEvent.ProtocolRejected("INVALID_SIGNALING_PAYLOAD", "Missing sessionId")
                SignalingInboundEvent.SessionTerminated(msgCamId, sid, obj.optString("reason", "").takeIf { it.isNotEmpty() })
            }
            "PEER_DISCONNECTED" -> {
                val sid = obj.optString("sessionId", "")
                if (sid.isBlank()) return SignalingInboundEvent.ProtocolRejected("INVALID_SIGNALING_PAYLOAD", "Missing sessionId")
                SignalingInboundEvent.PeerDisconnected(msgCamId, sid, obj.optBoolean("temporary", false))
            }
            "SIGNALING_DISCONNECTED" -> {
                SignalingInboundEvent.SignalingDisconnected(
                    cameraId = msgCamId,
                    code = obj.optString("code", "SIGNALING_DISCONNECTED"),
                    reason = obj.optString("reason", "").takeIf { it.isNotEmpty() }
                )
            }
            else -> SignalingInboundEvent.ProtocolRejected("UNSUPPORTED_MESSAGE_TYPE", "Unsupported message type")
        }
    }
}

/**
 * Isolated OkHttp WebSocket signaling client connecting strictly to `/ws/camera-signaling`
 * (never Storage `/tunnel`), using existing authenticated Android camera device context.
 */
class CameraSignalingClient(
    private val listener: CameraSignalingEventsListener,
    private val okHttpClient: OkHttpClient = OkHttpClient.Builder()
        .pingInterval(HEARTBEAT_INTERVAL_MS, TimeUnit.MILLISECONDS)
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build(),
    private val scheduler: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "ZdexCameraSignalingReconnect").apply { isDaemon = true }
    },
    private val jitterProvider: () -> Long = {
        ThreadLocalRandom.current().nextLong(MAX_JITTER_MS + 1L)
    }
) {
    companion object {
        private const val TAG = "CameraSignalingClient"
        const val MAX_BACKOFF_MS = 30_000L
        const val MAX_RECONNECT_ATTEMPTS = 6
        const val MAX_JITTER_MS = 1000L
        const val HEARTBEAT_INTERVAL_MS = 10_000L
        private val TERMINAL_CLOSE_CODES = setOf(1000, 4401, 4403, 4409, 4500)

        fun computeReconnectDelayMs(attemptZeroIndexed: Int, jitterMs: Long? = null): Long {
            val shift = attemptZeroIndexed.coerceIn(0, 5)
            val baseDelayMs = minOf(MAX_BACKOFF_MS, 1000L shl shift)
            val boundedJitterMs = (jitterMs ?: ThreadLocalRandom.current().nextLong(MAX_JITTER_MS + 1L))
                .coerceIn(0L, MAX_JITTER_MS)
            return baseDelayMs + boundedJitterMs
        }

        fun isSecureSignalingUrl(url: String, allowInsecureDevLocalhost: Boolean = false): Boolean {
            return try {
                val uri = URI(url)
                val scheme = uri.scheme?.lowercase()
                val host = uri.host?.lowercase()
                val path = uri.path ?: ""
                if (!path.endsWith("/ws/camera-signaling")) return false
                if (scheme == "wss") return true
                allowInsecureDevLocalhost &&
                    scheme == "ws" &&
                    (host == "localhost" || host == "127.0.0.1" || host == "10.0.2.2")
            } catch (_: Exception) {
                false
            }
        }
    }

    private val lock = Any()
    private val connectionGeneration = AtomicLong(0L)
    private val isDisposed = AtomicBoolean(false)

    @Volatile
    private var activeWebSocket: WebSocket? = null
    private var reconnectFuture: ScheduledFuture<*>? = null
    private var heartbeatFuture: ScheduledFuture<*>? = null
    private var activeConfig: Triple<String, String, String>? = null // url, cameraId, deviceId
    private var activeCredential: String? = null
    private var allowInsecureLocalhost: Boolean = false
    private var reconnectAttempt = 0

    @Volatile
    var isReconnectExhausted: Boolean = false
        private set

    @Volatile
    var lastScheduledReconnectDelayMs: Long? = null
        private set

    val currentReconnectAttempt: Int
        get() = synchronized(lock) { reconnectAttempt }

    @Volatile
    var isConnectedAndAuthenticated: Boolean = false
        private set

    fun connect(
        signalingUrl: String,
        cameraId: String,
        deviceId: String,
        credential: String,
        allowInsecureDevLocalhost: Boolean = false
    ): Boolean {
        if (isDisposed.get() || cameraId.isBlank() || deviceId.isBlank() || credential.isBlank()) {
            return false
        }
        if (!isSecureSignalingUrl(signalingUrl, allowInsecureDevLocalhost)) {
            Log.w(TAG, "Refusing insecure or invalid camera signaling URL scheme/path")
            return false
        }

        val gen = connectionGeneration.incrementAndGet()
        synchronized(lock) {
            reconnectFuture?.cancel(false)
            reconnectFuture = null
            stopHeartbeatLocked()
            activeWebSocket?.close(1000, "Superseded")
            activeWebSocket = null
            isConnectedAndAuthenticated = false
            isReconnectExhausted = false
            lastScheduledReconnectDelayMs = null
            activeConfig = Triple(signalingUrl, cameraId, deviceId)
            activeCredential = credential
            allowInsecureLocalhost = allowInsecureDevLocalhost
            reconnectAttempt = 0
        }

        openSocketLocked(gen, signalingUrl, cameraId, deviceId, credential)
        return true
    }

    internal fun configureReconnectSessionForTesting(
        signalingUrl: String,
        cameraId: String,
        deviceId: String,
        credential: String,
        allowInsecureDevLocalhost: Boolean = true
    ): Long {
        val gen = connectionGeneration.incrementAndGet()
        synchronized(lock) {
            reconnectFuture?.cancel(false)
            reconnectFuture = null
            stopHeartbeatLocked()
            activeWebSocket = null
            isConnectedAndAuthenticated = false
            isReconnectExhausted = false
            lastScheduledReconnectDelayMs = null
            activeConfig = Triple(signalingUrl, cameraId, deviceId)
            activeCredential = credential
            allowInsecureLocalhost = allowInsecureDevLocalhost
            reconnectAttempt = 0
        }
        return gen
    }

    internal fun simulateTransportDropForTesting(code: Int = 1006, reason: String = "Simulated drop"): Boolean {
        val gen = connectionGeneration.get()
        if (isDisposed.get() || code in TERMINAL_CLOSE_CODES) {
            synchronized(lock) {
                stopHeartbeatLocked()
                isConnectedAndAuthenticated = false
            }
            listener.onSignalingConnectionStateChanged(connected = false, reconnecting = false, reason = reason)
            return false
        }
        synchronized(lock) {
            if (activeConfig == null || activeCredential == null) return false
            stopHeartbeatLocked()
            isConnectedAndAuthenticated = false
        }
        scheduleReconnect(gen, reason)
        return true
    }

    private fun openSocketLocked(
        gen: Long,
        url: String,
        cameraId: String,
        deviceId: String,
        credential: String
    ) {
        var terminalServerRejection = false
        val reconnectTriggeredForSocket = AtomicBoolean(false)
        val request = Request.Builder().url(url).build()
        val ws = okHttpClient.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (connectionGeneration.get() != gen || isDisposed.get()) {
                    webSocket.close(1000, "Stale generation")
                    return
                }
                val authPayload = CameraSignalingProtocol.buildCameraAuthJson(cameraId, deviceId, credential)
                webSocket.send(authPayload)
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (connectionGeneration.get() != gen || isDisposed.get()) return
                val event = CameraSignalingProtocol.parseIncomingMessage(text, cameraId) ?: return
                if (event is SignalingInboundEvent.AuthOk) {
                    synchronized(lock) {
                        if (connectionGeneration.get() != gen || isDisposed.get()) return
                        isConnectedAndAuthenticated = true
                        isReconnectExhausted = false
                        reconnectAttempt = 0
                        startHeartbeatLocked(gen, cameraId)
                    }
                    listener.onSignalingConnectionStateChanged(connected = true, reconnecting = false, reason = null)
                } else if (event is SignalingInboundEvent.SignalingDisconnected &&
                    (event.code == "SESSION_SUPERSEDED" || event.code == "RECONNECT_EXHAUSTED")
                ) {
                    terminalServerRejection = true
                }
                listener.onSignalingEvent(event)
            }

            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                if (connectionGeneration.get() != gen || isDisposed.get()) return
                listener.onSignalingEvent(
                    SignalingInboundEvent.ProtocolRejected(
                        "BINARY_FRAMES_NOT_SUPPORTED",
                        "Signaling socket does not carry binary media payloads"
                    )
                )
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                if (connectionGeneration.get() != gen) return
                synchronized(lock) {
                    stopHeartbeatLocked()
                    isConnectedAndAuthenticated = false
                }
                if (code in TERMINAL_CLOSE_CODES) {
                    terminalServerRejection = true
                    listener.onSignalingConnectionStateChanged(connected = false, reconnecting = false, reason = "Closing ($code)")
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (connectionGeneration.get() != gen || isDisposed.get()) return
                synchronized(lock) {
                    stopHeartbeatLocked()
                    isConnectedAndAuthenticated = false
                }
                if (terminalServerRejection || code in TERMINAL_CLOSE_CODES) {
                    listener.onSignalingConnectionStateChanged(connected = false, reconnecting = false, reason = "Closed ($code)")
                    return
                }
                if (reconnectTriggeredForSocket.compareAndSet(false, true)) {
                    scheduleReconnect(gen, "Closed ($code)")
                }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (connectionGeneration.get() != gen || isDisposed.get()) return
                synchronized(lock) {
                    stopHeartbeatLocked()
                    isConnectedAndAuthenticated = false
                }
                if (terminalServerRejection) {
                    listener.onSignalingConnectionStateChanged(connected = false, reconnecting = false, reason = "Terminated by server")
                    return
                }
                if (reconnectTriggeredForSocket.compareAndSet(false, true)) {
                    scheduleReconnect(gen, t.javaClass.simpleName)
                }
            }
        })

        synchronized(lock) {
            if (connectionGeneration.get() == gen && !isDisposed.get()) {
                activeWebSocket = ws
            } else {
                ws.close(1000, "Cancelled")
            }
        }
    }

    private fun startHeartbeatLocked(expectedGen: Long, cameraId: String) {
        stopHeartbeatLocked()
        if (isDisposed.get() || connectionGeneration.get() != expectedGen) return
        heartbeatFuture = scheduler.scheduleAtFixedRate({
            if (isDisposed.get() || connectionGeneration.get() != expectedGen || !isConnectedAndAuthenticated) {
                return@scheduleAtFixedRate
            }
            sendJson(CameraSignalingProtocol.buildPingJson(cameraId))
        }, HEARTBEAT_INTERVAL_MS, HEARTBEAT_INTERVAL_MS, TimeUnit.MILLISECONDS)
    }

    private fun stopHeartbeatLocked() {
        heartbeatFuture?.cancel(false)
        heartbeatFuture = null
    }

    private fun scheduleReconnect(expectedGen: Long, failureReason: String = "Transport drop") {
        var exhaustedCameraId: String? = null
        var scheduledDelayMs: Long? = null
        var attemptIndex = 0
        var scheduledCameraId: String? = null

        synchronized(lock) {
            if (isDisposed.get() || connectionGeneration.get() != expectedGen) return
            val c = activeConfig ?: return
            val cred = activeCredential ?: return

            if (reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
                reconnectFuture?.cancel(false)
                reconnectFuture = null
                stopHeartbeatLocked()
                isConnectedAndAuthenticated = false
                isReconnectExhausted = true
                activeCredential = null
                activeConfig = null
                exhaustedCameraId = c.second
            } else {
                attemptIndex = reconnectAttempt
                reconnectAttempt++
                val delayMs = computeReconnectDelayMs(attemptIndex, jitterProvider())
                lastScheduledReconnectDelayMs = delayMs
                scheduledDelayMs = delayMs
                scheduledCameraId = c.second
                reconnectFuture?.cancel(false)
                reconnectFuture = scheduler.schedule({
                    if (!isDisposed.get() && connectionGeneration.get() == expectedGen) {
                        openSocketLocked(expectedGen, c.first, c.second, c.third, cred)
                    }
                }, delayMs, TimeUnit.MILLISECONDS)
            }
        }

        if (exhaustedCameraId != null) {
            Log.w(TAG, "Signaling reconnect attempts exhausted ($MAX_RECONNECT_ATTEMPTS) for camera=$exhaustedCameraId")
            listener.onSignalingConnectionStateChanged(
                connected = false,
                reconnecting = false,
                reason = "RECONNECT_EXHAUSTED"
            )
            listener.onSignalingEvent(
                SignalingInboundEvent.SignalingDisconnected(
                    cameraId = exhaustedCameraId!!,
                    code = "RECONNECT_EXHAUSTED",
                    reason = "Exceeded maximum $MAX_RECONNECT_ATTEMPTS consecutive signaling reconnect attempts"
                )
            )
            return
        }

        listener.onSignalingConnectionStateChanged(
            connected = false,
            reconnecting = true,
            reason = failureReason
        )
        Log.d(
            TAG,
            "Scheduled signaling reconnect attempt=${attemptIndex + 1}/$MAX_RECONNECT_ATTEMPTS delayMs=$scheduledDelayMs camera=$scheduledCameraId"
        )
    }

    fun sendJson(payload: String): Boolean {
        val ws = activeWebSocket ?: return false
        if (!isConnectedAndAuthenticated) return false
        return ws.send(payload)
    }

    fun disconnect(reason: String = "Client disconnected") {
        connectionGeneration.incrementAndGet()
        synchronized(lock) {
            reconnectFuture?.cancel(false)
            reconnectFuture = null
            stopHeartbeatLocked()
            activeWebSocket?.close(1000, reason)
            activeWebSocket = null
            activeCredential = null
            activeConfig = null
            isConnectedAndAuthenticated = false
            isReconnectExhausted = false
        }
        listener.onSignalingConnectionStateChanged(connected = false, reconnecting = false, reason = reason)
    }

    fun dispose() {
        isDisposed.set(true)
        disconnect("Disposed")
        scheduler.shutdownNow()
    }
}
