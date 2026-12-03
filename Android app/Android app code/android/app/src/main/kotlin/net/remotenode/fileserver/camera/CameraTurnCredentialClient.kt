package net.remotenode.fileserver.camera

import android.util.Log
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.net.URI
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

data class TurnCredentialFetchResult(
    val success: Boolean,
    val rawBody: String? = null,
    val errorCode: String? = null,
    val errorMessage: String? = null
)

/**
 * Isolated control-plane HTTP client for fetching ephemeral Coturn HMAC ICE credentials
 * (`POST /api/v1/cameras/:cameraId/turn-credentials`) on behalf of the authenticated Android
 * Camera device runtime (Phase 22.6).
 *
 * Security & Isolation Invariants:
 * - Uses only Camera `DeviceAuthCredential` (`Authorization: Bearer dst_...` + `X-Device-Id`).
 * - Enforces HTTPS everywhere except explicit development loopback hosts
 *   (`localhost`, `127.0.0.1`, `10.0.2.2`) when `allowInsecureDevLocalhost = true`.
 * - Never falls back to public third-party STUN/TURN servers and never touches Storage routes.
 * - Never logs raw device credentials, HTTP headers, or returned TURN passwords.
 */
object CameraTurnCredentialClient {
    private const val TAG = "CameraTurnCredClient"
    private const val MAX_RESPONSE_BYTES = 65536
    private val DEV_LOOPBACK_HOSTS = setOf("localhost", "127.0.0.1", "10.0.2.2")
    private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()

    private val defaultHttpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(10, TimeUnit.SECONDS)
            .writeTimeout(10, TimeUnit.SECONDS)
            .build()
    }

    internal fun isLoopbackDevHost(host: String?): Boolean {
        val normalized = host?.trim()?.lowercase() ?: return false
        return normalized in DEV_LOOPBACK_HOSTS
    }

    /**
     * Derives the WebSocket URL for `/ws/camera-signaling` from control-plane `apiBaseUrl`.
     * Example: `https://api.zdexcloud.com/api/v1` -> `wss://api.zdexcloud.com/ws/camera-signaling`.
     */
    fun deriveSignalingWebSocketUrl(
        apiBaseUrl: String,
        signalingPath: String = "/ws/camera-signaling",
        allowInsecureDevLocalhost: Boolean = false
    ): String? {
        val trimmedBase = apiBaseUrl.trim()
        val trimmedPath = signalingPath.trim().ifEmpty { "/ws/camera-signaling" }
        if (trimmedBase.isEmpty() || !trimmedPath.startsWith("/") || !trimmedPath.endsWith("/ws/camera-signaling")) {
            return null
        }

        val uri = try {
            URI(trimmedBase)
        } catch (_: Exception) {
            return null
        }
        val scheme = uri.scheme?.lowercase() ?: return null
        val host = uri.host?.lowercase()?.takeIf { it.isNotBlank() } ?: return null
        val isSecure = scheme == "https" || scheme == "wss"
        val isAllowedDevHttp = allowInsecureDevLocalhost && (scheme == "http" || scheme == "ws") && isLoopbackDevHost(host)
        if (!isSecure && !isAllowedDevHttp) {
            return null
        }

        val wsScheme = if (isSecure) "wss" else "ws"
        val portSuffix = if (uri.port > 0) ":${uri.port}" else ""
        return "$wsScheme://$host$portSuffix$trimmedPath"
    }

    /**
     * Builds the HTTPS (or explicit dev loopback HTTP) `POST /api/v1/cameras/:cameraId/turn-credentials` URL.
     */
    fun buildTurnCredentialsEndpointUrl(
        apiBaseUrl: String,
        cameraId: String,
        allowInsecureDevLocalhost: Boolean = false
    ): String? {
        val trimmedBase = apiBaseUrl.trim()
        val trimmedCamId = cameraId.trim()
        if (trimmedBase.isEmpty() || trimmedCamId.isEmpty()) return null

        val uri = try {
            URI(trimmedBase)
        } catch (_: Exception) {
            return null
        }
        val scheme = uri.scheme?.lowercase() ?: return null
        val host = uri.host?.lowercase()?.takeIf { it.isNotBlank() } ?: return null
        val isHttps = scheme == "https"
        val isAllowedDevHttp = allowInsecureDevLocalhost && scheme == "http" && isLoopbackDevHost(host)
        if (!isHttps && !isAllowedDevHttp) {
            return null
        }

        val encodedCamId = URLEncoder.encode(trimmedCamId, "UTF-8").replace("+", "%20")
        val cleanBasePath = (uri.rawPath ?: "").trimEnd('/')
        val portSuffix = if (uri.port > 0) ":${uri.port}" else ""
        return "$scheme://$host$portSuffix$cleanBasePath/cameras/$encodedCamId/turn-credentials"
    }

    fun fetchSessionTurnCredentials(
        apiBaseUrl: String,
        cameraId: String,
        deviceId: String,
        credential: String,
        sessionId: String,
        allowInsecureDevLocalhost: Boolean = false,
        httpClient: OkHttpClient = defaultHttpClient
    ): TurnCredentialFetchResult {
        if (cameraId.isBlank() || deviceId.isBlank() || credential.isBlank() || sessionId.isBlank()) {
            return TurnCredentialFetchResult(
                success = false,
                errorCode = "TURN_AUTH_CONTEXT_MISSING",
                errorMessage = "Camera identity, device credential, and sessionId are required."
            )
        }

        val endpointUrl = buildTurnCredentialsEndpointUrl(
            apiBaseUrl = apiBaseUrl,
            cameraId = cameraId,
            allowInsecureDevLocalhost = allowInsecureDevLocalhost
        ) ?: return TurnCredentialFetchResult(
            success = false,
            errorCode = "INSECURE_CONTROL_PLANE_URL",
            errorMessage = "HTTPS control-plane URL is required for TURN credential exchange."
        )

        val requestJson = JSONObject().put("sessionId", sessionId.trim()).toString()
        val request = Request.Builder()
            .url(endpointUrl)
            .post(requestJson.toRequestBody(JSON_MEDIA_TYPE))
            .header("Authorization", "Bearer ${credential.trim()}")
            .header("X-Device-Id", deviceId.trim())
            .header("Accept", "application/json")
            .header("Cache-Control", "no-store")
            .build()

        return try {
            httpClient.newCall(request).execute().use { response ->
                val rawBody = response.body?.string() ?: ""
                if (rawBody.length > MAX_RESPONSE_BYTES) {
                    return TurnCredentialFetchResult(
                        success = false,
                        errorCode = "TURN_RESPONSE_TOO_LARGE",
                        errorMessage = "TURN credential payload exceeded bounded size limit."
                    )
                }

                if (!response.isSuccessful) {
                    val parsedErr = try {
                        JSONObject(rawBody).optJSONObject("error")
                    } catch (_: Exception) {
                        null
                    }
                    val code = parsedErr?.optString("code", "")?.trim()?.takeIf { it.isNotEmpty() }
                        ?: if (response.code == 503) "TURN_UNAVAILABLE" else "TURN_FETCH_HTTP_${response.code}"
                    val msg = parsedErr?.optString("message", "")?.trim()?.takeIf { it.isNotEmpty() }
                        ?: "Control plane rejected TURN credential request (HTTP ${response.code})."
                    return TurnCredentialFetchResult(
                        success = false,
                        errorCode = code,
                        errorMessage = msg
                    )
                }

                TurnCredentialFetchResult(
                    success = true,
                    rawBody = rawBody
                )
            }
        } catch (t: Throwable) {
            Log.w(TAG, "TURN credential fetch failed for camera=${cameraId.take(32)} error=${t.javaClass.simpleName}")
            TurnCredentialFetchResult(
                success = false,
                errorCode = "TURN_FETCH_NETWORK_ERROR",
                errorMessage = "Network error while requesting session TURN credentials."
            )
        }
    }
}
