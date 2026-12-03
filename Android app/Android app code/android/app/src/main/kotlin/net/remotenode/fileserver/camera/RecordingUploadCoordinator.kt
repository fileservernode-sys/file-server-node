package net.remotenode.fileserver.camera

import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okio.BufferedSink
import java.io.IOException
import java.net.URI
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * Current authenticated account/camera/device binding required for every upload step.
 * Checked repeatedly across Pass 1, presign, Pass 2 PUT, finalize, and local spool cleanup.
 */
data class RecordingUploadBinding(
    val userId: String,
    val deviceId: String,
    val cameraId: String,
    val apiBaseUrl: String,
    val deviceCredential: String
)

fun interface RecordingUploadBindingProvider {
    fun currentBinding(): RecordingUploadBinding?
}

data class RecordingUploadHttpResponse(
    val statusCode: Int,
    val headers: Map<String, String>,
    val bodyText: String
)

class RecordingUploadCancellationException(message: String) : IOException(message)

/**
 * Transport seam allowing production execution over OkHttp 4.12.0 TLS 1.3 and
 * deterministic pure-JVM testing without external HTTP server dependencies.
 */
interface RecordingUploadHttpTransport {
    fun postJson(
        url: String,
        headers: Map<String, String>,
        jsonBody: String,
        cancelSignal: AtomicBoolean
    ): RecordingUploadHttpResponse

    fun putStream(
        url: String,
        headers: Map<String, String>,
        contentLengthBytes: Long,
        cancelSignal: AtomicBoolean,
        streamWriter: (writeChunk: (ByteArray) -> Unit) -> Unit
    ): RecordingUploadHttpResponse
}

interface RecordingUploadEventListener {
    fun onSegmentFinalizedAndDeleted(
        recordingSessionId: String,
        backendSessionId: String,
        segmentSequence: Int,
        verifiedBytes: Long
    ) {}

    fun onSegmentUploadFailed(
        recordingSessionId: String,
        segmentSequence: Int,
        errorCode: String,
        message: String,
        terminal: Boolean
    ) {}
}

/**
 * Production OkHttp 4.12.0 streaming upload transport:
 * - Strict HTTPS enforcement (cleartext only for explicit loopback dev flag)
 * - Redirects disabled on presigned object PUTs
 * - One-shot streaming [RequestBody] forwarding Pass-2 AEAD-verified chunks directly over TLS
 *   without heap buffering or disk staging.
 */
class OkHttpRecordingUploadTransport(
    private val allowCleartextLocalDev: Boolean = false,
    private val client: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .writeTimeout(90, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .followRedirects(false)
        .followSslRedirects(false)
        .build()
) : RecordingUploadHttpTransport {

    private val lock = Any()
    private val activeCalls = HashSet<Call>()

    override fun postJson(
        url: String,
        headers: Map<String, String>,
        jsonBody: String,
        cancelSignal: AtomicBoolean
    ): RecordingUploadHttpResponse {
        enforceSecureUrl(url, allowCleartextLocalDev)
        if (cancelSignal.get()) {
            throw RecordingUploadCancellationException("Upload cancelled before POST")
        }

        val reqBuilder = Request.Builder()
            .url(url)
            .post(RequestBody.create(JSON_MEDIA_TYPE, jsonBody))
        for ((k, v) in headers) {
            reqBuilder.header(k, v)
        }

        return executeCall(reqBuilder.build(), cancelSignal)
    }

    override fun putStream(
        url: String,
        headers: Map<String, String>,
        contentLengthBytes: Long,
        cancelSignal: AtomicBoolean,
        streamWriter: (writeChunk: (ByteArray) -> Unit) -> Unit
    ): RecordingUploadHttpResponse {
        enforceSecureUrl(url, allowCleartextLocalDev)
        if (cancelSignal.get()) {
            throw RecordingUploadCancellationException("Upload cancelled before presigned PUT")
        }

        val streamingBody = object : RequestBody() {
            override fun isOneShot(): Boolean = true
            override fun contentType() = VIDEO_MP4_MEDIA_TYPE
            override fun contentLength(): Long = contentLengthBytes

            override fun writeTo(sink: BufferedSink) {
                streamWriter { chunk ->
                    if (cancelSignal.get()) {
                        throw RecordingUploadCancellationException("Upload cancelled during Pass-2 stream")
                    }
                    if (chunk.isNotEmpty()) {
                        sink.write(chunk)
                    }
                }
            }
        }

        val reqBuilder = Request.Builder()
            .url(url)
            .put(streamingBody)
        for ((k, v) in headers) {
            if (!k.equals("content-length", ignoreCase = true) && !k.equals("content-type", ignoreCase = true)) {
                reqBuilder.header(k, v)
            }
        }

        return executeCall(reqBuilder.build(), cancelSignal)
    }

    fun cancelAllActiveCalls() {
        val snapshot: List<Call> = synchronized(lock) { activeCalls.toList() }
        for (call in snapshot) {
            try {
                call.cancel()
            } catch (_: Exception) {}
        }
    }

    private fun executeCall(request: Request, cancelSignal: AtomicBoolean): RecordingUploadHttpResponse {
        val call = client.newCall(request)
        synchronized(lock) {
            if (cancelSignal.get()) {
                throw RecordingUploadCancellationException("Upload cancelled before network execution")
            }
            activeCalls.add(call)
        }
        try {
            call.execute().use { response ->
                val respHeaders = LinkedHashMap<String, String>()
                for (name in response.headers.names()) {
                    respHeaders[name.lowercase()] = response.header(name) ?: ""
                }
                val bodyStr = response.body?.string() ?: ""
                return RecordingUploadHttpResponse(
                    statusCode = response.code,
                    headers = respHeaders,
                    bodyText = bodyStr
                )
            }
        } catch (e: IOException) {
            if (cancelSignal.get() || call.isCanceled()) {
                throw RecordingUploadCancellationException("HTTP upload aborted due to cancellation")
            }
            throw e
        } finally {
            synchronized(lock) {
                activeCalls.remove(call)
            }
        }
    }

    companion object {
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
        private val VIDEO_MP4_MEDIA_TYPE = "video/mp4".toMediaType()

        fun enforceSecureUrl(rawUrl: String, allowCleartextLocalDev: Boolean) {
            val uri = URI(rawUrl.trim())
            val scheme = (uri.scheme ?: "").lowercase()
            val host = (uri.host ?: "").lowercase()
            if (!uri.userInfo.isNullOrEmpty()) {
                throw SecurityException("Embedded credentials in upload URL are forbidden")
            }
            if (host.isEmpty()) {
                throw SecurityException("Upload URL host is empty")
            }
            if (scheme == "https") {
                return
            }
            if (scheme == "http" && allowCleartextLocalDev &&
                (host == "127.0.0.1" || host == "localhost" || host == "10.0.2.2")
            ) {
                return
            }
            throw SecurityException("Cleartext non-HTTPS upload endpoint rejected: $scheme://$host")
        }
    }
}

/**
 * Coordinator managing authenticated encrypted-spool cloud uploads on Android (Phase 24.4).
 *
 * Key Guarantees:
 * - Owned by `PlatformSupervisorService` (zero second ForegroundService).
 * - Strictly serialized single worker + deduplication (`inFlightKeys`) preventing duplicate uploads.
 * - Two-pass bounded-memory AEAD decryption (`computeAuthenticatedPass1Digest` + `streamAuthenticatedPass2Plaintext`)
 *   with zero plaintext files written to disk.
 * - Deletes local encrypted segment ONLY after Backend returns confirmed HTTP 200 FINALIZED.
 * - Immediately cancels on sign-out, account change, camera unlink, or supervisor stop.
 */
class RecordingUploadCoordinator(
    private val spoolStore: EncryptedSpoolStore,
    private val bindingProvider: RecordingUploadBindingProvider,
    private val transport: RecordingUploadHttpTransport = OkHttpRecordingUploadTransport(),
    private val listener: RecordingUploadEventListener? = null,
    private val executor: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "ZdexRecordingUploader").apply { isDaemon = true }
    },
    private val allowCleartextLocalDev: Boolean = false,
    private val retryDelayMs: Long = 1500L,
    private val maxTransientRetries: Int = 3
) {
    private data class QueuedSegmentWork(
        val record: LocalSpoolSegmentRecord,
        val attemptCount: Int = 0
    ) {
        fun key(): String =
            "${record.userIdHash}:${record.cameraId}:${record.recordingSessionId}:${record.segmentSequence}"
    }

    private val queueLock = Any()
    private val pendingQueue = ArrayDeque<QueuedSegmentWork>()
    private val trackedKeys = HashSet<String>()
    private val localToBackendSessionMap = ConcurrentHashMap<String, String>()
    private val generationCounter = AtomicLong(1L)
    private val isDrainScheduled = AtomicBoolean(false)
    private val isPausedByPolicy = AtomicBoolean(false)
    private var activeCancelSignal: AtomicBoolean? = null

    fun enqueueSealedSegment(record: LocalSpoolSegmentRecord) {
        if (record.status != LocalSpoolSegmentStatus.COMPLETE_ENCRYPTED &&
            record.status != LocalSpoolSegmentStatus.PARTIAL_DISCONTINUITY
        ) {
            return
        }

        val work = QueuedSegmentWork(record = record)
        val key = work.key()
        synchronized(queueLock) {
            if (isPausedByPolicy.get()) return
            if (!trackedKeys.add(key)) return
            pendingQueue.addLast(work)
        }
        scheduleDrain(0L)
    }

    /**
     * Scans `EncryptedSpoolStore` on startup/reconnect for currently bound account+camera
     * and queues remaining locally-sealed encrypted segments in ascending sequence order.
     */
    fun recoverAndDrainPendingSegments(): Int {
        val binding = bindingProvider.currentBinding() ?: return 0
        isPausedByPolicy.set(false)

        val recoveredByCam = spoolStore.recoverOnStartup(
            activeUserId = binding.userId,
            boundCameraIds = setOf(binding.cameraId)
        )
        val segments = recoveredByCam[binding.cameraId].orEmpty()
            .filter {
                (it.status == LocalSpoolSegmentStatus.COMPLETE_ENCRYPTED ||
                    it.status == LocalSpoolSegmentStatus.PARTIAL_DISCONTINUITY) &&
                    (it.deviceId == null || it.deviceId == binding.deviceId)
            }
            .sortedWith(compareBy<LocalSpoolSegmentRecord>({ it.createdAtMs }, { it.segmentSequence }))

        var enqueued = 0
        for (seg in segments) {
            enqueueSealedSegment(seg)
            enqueued++
        }
        return enqueued
    }

    fun resumeUploads() {
        isPausedByPolicy.set(false)
        recoverAndDrainPendingSegments()
    }

    fun cancelPendingAndActive(reason: String) {
        generationCounter.incrementAndGet()
        synchronized(queueLock) {
            pendingQueue.clear()
            trackedKeys.clear()
            activeCancelSignal?.set(true)
        }
        if (transport is OkHttpRecordingUploadTransport) {
            transport.cancelAllActiveCalls()
        }
        safeLog("RecordingUploadCoordinator cancelled ($reason)")
    }

    fun shutdown() {
        cancelPendingAndActive("SHUTDOWN")
        try {
            executor.shutdownNow()
        } catch (_: Exception) {}
    }

    /**
     * Synchronous drain helper primarily used in deterministic unit tests or after recovery.
     */
    internal fun drainQueueSynchronouslyForTesting(maxItems: Int = 50): Int {
        var processed = 0
        while (processed < maxItems) {
            val next = synchronized(queueLock) { pendingQueue.removeFirstOrNull() } ?: break
            processWorkItem(next, generationCounter.get(), scheduleRetryAsync = false)
            processed++
        }
        return processed
    }

    private fun scheduleDrain(delayMs: Long) {
        if (!isDrainScheduled.compareAndSet(false, true)) {
            return
        }
        try {
            executor.schedule(
                { drainLoop() },
                maxOf(0L, delayMs),
                TimeUnit.MILLISECONDS
            )
        } catch (_: Exception) {
            isDrainScheduled.set(false)
        }
    }

    private fun drainLoop() {
        try {
            while (!isPausedByPolicy.get()) {
                val work = synchronized(queueLock) { pendingQueue.removeFirstOrNull() } ?: break
                val gen = generationCounter.get()
                processWorkItem(work, gen, scheduleRetryAsync = true)
            }
        } finally {
            isDrainScheduled.set(false)
            val hasMore = synchronized(queueLock) { !isPausedByPolicy.get() && pendingQueue.isNotEmpty() }
            if (hasMore) {
                scheduleDrain(50L)
            }
        }
    }

    private fun processWorkItem(
        work: QueuedSegmentWork,
        expectedGeneration: Long,
        scheduleRetryAsync: Boolean
    ) {
        val key = work.key()
        val cancelSignal = AtomicBoolean(false)
        synchronized(queueLock) {
            if (generationCounter.get() != expectedGeneration) {
                trackedKeys.remove(key)
                return
            }
            activeCancelSignal = cancelSignal
        }

        var keepTrackedForRetry = false
        try {
            val binding = verifyActiveBinding(work.record, expectedGeneration, cancelSignal) ?: return

            val segmentFile = try {
                spoolStore.resolveSegmentFile(binding.userId, binding.cameraId, work.record.relativeFileName)
            } catch (secErr: SecurityException) {
                spoolStore.markSegmentTerminalStatus(work.record, LocalSpoolSegmentStatus.FAILED)
                listener?.onSegmentUploadFailed(
                    work.record.recordingSessionId,
                    work.record.segmentSequence,
                    "PATH_VIOLATION",
                    secErr.message ?: "Segment path violation",
                    terminal = true
                )
                return
            }

            if (!segmentFile.exists()) {
                return
            }

            // Pass 1: Bounded-memory chunk AEAD verification + plaintext digest/length
            val pass1Digest = try {
                spoolStore.computeAuthenticatedPass1Digest(
                    activeUserId = binding.userId,
                    cameraId = binding.cameraId,
                    recordingSessionId = work.record.recordingSessionId,
                    segmentSequence = work.record.segmentSequence,
                    segmentFile = segmentFile
                )
            } catch (unrec: UnrecoverableSpoolKeyException) {
                spoolStore.markSegmentTerminalStatus(work.record, LocalSpoolSegmentStatus.KEY_UNAVAILABLE)
                listener?.onSegmentUploadFailed(
                    work.record.recordingSessionId,
                    work.record.segmentSequence,
                    "KEY_UNAVAILABLE",
                    unrec.message ?: "Segment wrapping key unavailable",
                    terminal = true
                )
                return
            } catch (tamper: SpoolTamperOrCorruptionException) {
                spoolStore.markSegmentTerminalStatus(work.record, LocalSpoolSegmentStatus.FAILED)
                listener?.onSegmentUploadFailed(
                    work.record.recordingSessionId,
                    work.record.segmentSequence,
                    "LOCAL_SPOOL_TAMPER",
                    tamper.message ?: "Local AEAD authentication failed",
                    terminal = true
                )
                return
            }

            // Re-check binding before hitting network
            verifyActiveBinding(work.record, expectedGeneration, cancelSignal) ?: return

            val backendSessionId = ensureBackendRecordingSession(binding, work.record, cancelSignal)

            var presignAttempt = 0
            while (true) {
                presignAttempt++
                verifyActiveBinding(work.record, expectedGeneration, cancelSignal) ?: return

                val presign = requestSegmentPresign(
                    binding = binding,
                    backendSessionId = backendSessionId,
                    record = work.record,
                    pass1 = pass1Digest,
                    cancelSignal = cancelSignal
                )

                if (presign.alreadyFinalized) {
                    spoolStore.markSegmentUploadedAndDeleteLocal(
                        activeUserId = binding.userId,
                        cameraId = binding.cameraId,
                        recordingSessionId = work.record.recordingSessionId,
                        segmentSequence = work.record.segmentSequence
                    )
                    listener?.onSegmentFinalizedAndDeleted(
                        work.record.recordingSessionId,
                        backendSessionId,
                        work.record.segmentSequence,
                        pass1Digest.plaintextBytes
                    )
                    return
                }

                // Pass 2: Stream verified AEAD chunks directly over HTTPS PUT (no temp file)
                val putResponse = transport.putStream(
                    url = presign.uploadUrl,
                    headers = presign.requiredHeaders,
                    contentLengthBytes = pass1Digest.plaintextBytes,
                    cancelSignal = cancelSignal
                ) { chunkSink ->
                    verifyActiveBinding(work.record, expectedGeneration, cancelSignal)
                        ?: throw RecordingUploadCancellationException("Binding revoked mid-stream")

                    spoolStore.streamAuthenticatedPass2Plaintext(
                        activeUserId = binding.userId,
                        cameraId = binding.cameraId,
                        recordingSessionId = work.record.recordingSessionId,
                        segmentSequence = work.record.segmentSequence,
                        segmentFile = segmentFile,
                        expectedDigest = pass1Digest,
                        onVerifiedChunk = chunkSink
                    )
                }

                if (putResponse.statusCode == 403 && presignAttempt < 2 &&
                    (putResponse.bodyText.contains("expired", ignoreCase = true) ||
                        putResponse.bodyText.contains("ExpiredToken", ignoreCase = true))
                ) {
                    continue
                }

                if (putResponse.statusCode !in 200..299) {
                    throw BackendUploadHttpException(
                        statusCode = putResponse.statusCode,
                        errorCode = "CLOUD_PUT_FAILED",
                        message = "Object storage PUT returned HTTP ${putResponse.statusCode}"
                    )
                }

                verifyActiveBinding(work.record, expectedGeneration, cancelSignal) ?: return

                // Backend independent verification + FINALIZED commit (never send client size/ETag overrides)
                val verifiedBytes = finalizeSegmentOnBackend(
                    binding = binding,
                    backendSessionId = backendSessionId,
                    sequenceNumber = work.record.segmentSequence,
                    attemptNumber = presign.attemptNumber,
                    cancelSignal = cancelSignal
                )

                // Delete local encrypted segment STRICTLY AFTER Backend confirms 200 FINALIZED
                spoolStore.markSegmentUploadedAndDeleteLocal(
                    activeUserId = binding.userId,
                    cameraId = binding.cameraId,
                    recordingSessionId = work.record.recordingSessionId,
                    segmentSequence = work.record.segmentSequence
                )

                listener?.onSegmentFinalizedAndDeleted(
                    recordingSessionId = work.record.recordingSessionId,
                    backendSessionId = backendSessionId,
                    segmentSequence = work.record.segmentSequence,
                    verifiedBytes = verifiedBytes
                )
                return
            }
        } catch (_: RecordingUploadCancellationException) {
            return
        } catch (tamper: SpoolTamperOrCorruptionException) {
            spoolStore.markSegmentTerminalStatus(work.record, LocalSpoolSegmentStatus.FAILED)
            listener?.onSegmentUploadFailed(
                work.record.recordingSessionId,
                work.record.segmentSequence,
                "LOCAL_SPOOL_PASS2_TAMPER",
                tamper.message ?: "Pass-2 AEAD/digest mismatch",
                terminal = true
            )
        } catch (httpErr: BackendUploadHttpException) {
            val isPermanent = httpErr.statusCode == 401 ||
                httpErr.statusCode == 403 ||
                httpErr.statusCode == 422 ||
                httpErr.errorCode == "RECORDING_STORAGE_DISABLED" ||
                httpErr.errorCode == "RECORDING_NOT_ENTITLED" ||
                httpErr.errorCode == "RECORDING_QUOTA_EXCEEDED" ||
                httpErr.errorCode == "SEGMENT_TERMINAL_CONFLICT"

            if (httpErr.errorCode == "RECORDING_NOT_ENTITLED" ||
                httpErr.errorCode == "RECORDING_QUOTA_EXCEEDED" ||
                httpErr.statusCode == 401
            ) {
                isPausedByPolicy.set(true)
            }

            listener?.onSegmentUploadFailed(
                work.record.recordingSessionId,
                work.record.segmentSequence,
                httpErr.errorCode,
                httpErr.message ?: "Upload failed",
                terminal = isPermanent
            )

            if (!isPermanent && scheduleRetryAsync && work.attemptCount < maxTransientRetries) {
                keepTrackedForRetry = true
                requeueWithDelay(work.copy(attemptCount = work.attemptCount + 1), expectedGeneration)
            }
        } catch (ioErr: IOException) {
            listener?.onSegmentUploadFailed(
                work.record.recordingSessionId,
                work.record.segmentSequence,
                "NETWORK_IO_ERROR",
                ioErr.message ?: "Network failure",
                terminal = false
            )
            if (scheduleRetryAsync && work.attemptCount < maxTransientRetries) {
                keepTrackedForRetry = true
                requeueWithDelay(work.copy(attemptCount = work.attemptCount + 1), expectedGeneration)
            }
        } catch (other: Exception) {
            listener?.onSegmentUploadFailed(
                work.record.recordingSessionId,
                work.record.segmentSequence,
                "UPLOAD_ERROR",
                other.message ?: "Unexpected upload error",
                terminal = false
            )
        } finally {
            synchronized(queueLock) {
                if (activeCancelSignal === cancelSignal) {
                    activeCancelSignal = null
                }
                if (!keepTrackedForRetry) {
                    trackedKeys.remove(key)
                }
            }
        }
    }

    private fun requeueWithDelay(nextWork: QueuedSegmentWork, expectedGeneration: Long) {
        if (generationCounter.get() != expectedGeneration || isPausedByPolicy.get()) {
            synchronized(queueLock) { trackedKeys.remove(nextWork.key()) }
            return
        }
        val backoffMs = retryDelayMs * (1L shl minOf(nextWork.attemptCount, 4))
        try {
            executor.schedule(
                {
                    if (generationCounter.get() == expectedGeneration && !isPausedByPolicy.get()) {
                        synchronized(queueLock) {
                            pendingQueue.addLast(nextWork)
                        }
                        scheduleDrain(0L)
                    } else {
                        synchronized(queueLock) { trackedKeys.remove(nextWork.key()) }
                    }
                },
                backoffMs,
                TimeUnit.MILLISECONDS
            )
        } catch (_: Exception) {
            synchronized(queueLock) { trackedKeys.remove(nextWork.key()) }
        }
    }

    private fun verifyActiveBinding(
        record: LocalSpoolSegmentRecord,
        expectedGeneration: Long,
        cancelSignal: AtomicBoolean
    ): RecordingUploadBinding? {
        if (cancelSignal.get() || generationCounter.get() != expectedGeneration) {
            return null
        }
        val binding = bindingProvider.currentBinding() ?: return null
        if (binding.userId.isBlank() ||
            binding.deviceId.isBlank() ||
            binding.cameraId.isBlank() ||
            binding.deviceCredential.isBlank() ||
            binding.apiBaseUrl.isBlank()
        ) {
            return null
        }
        if (SpoolKeyManager.hashUserId(binding.userId) != record.userIdHash) {
            return null
        }
        if (record.cameraId != binding.cameraId) {
            return null
        }
        if (record.deviceId != null && record.deviceId != binding.deviceId) {
            return null
        }
        return binding
    }

    private fun ensureBackendRecordingSession(
        binding: RecordingUploadBinding,
        record: LocalSpoolSegmentRecord,
        cancelSignal: AtomicBoolean
    ): String {
        val cacheKey = "${binding.userId}:${binding.cameraId}:${record.recordingSessionId}"
        localToBackendSessionMap[cacheKey]?.let { return it }

        val baseUrl = normalizedApiBaseUrl(binding.apiBaseUrl)
        val url = "$baseUrl/api/v1/cameras/${binding.cameraId}/recording-sessions"
        val bodyJson = SimpleJson.encodeObject(
            linkedMapOf(
                "deviceId" to binding.deviceId,
                "idempotencyKey" to "recsess_${record.recordingSessionId}",
                "triggerSource" to "MANUAL",
                "captureGeneration" to record.captureGeneration,
                "codecSnapshot" to "H264",
                "audioIncluded" to false
            )
        )

        val resp = transport.postJson(
            url = url,
            headers = authHeaders(binding.deviceCredential),
            jsonBody = bodyJson,
            cancelSignal = cancelSignal
        )
        val data = unwrapBackendDataOrThrow(resp, "SESSION_CREATE_FAILED")
        val sessionObj = (data["session"] as? Map<*, *>)
            ?: throw BackendUploadHttpException(502, "MALFORMED_RESPONSE", "Missing session object in response")
        val backendId = sessionObj["id"]?.toString()?.trim()
            ?.takeIf { it.isNotEmpty() }
            ?: throw BackendUploadHttpException(502, "MALFORMED_RESPONSE", "Missing recording session id")

        localToBackendSessionMap[cacheKey] = backendId
        return backendId
    }

    private data class PresignResult(
        val alreadyFinalized: Boolean,
        val attemptNumber: Int,
        val uploadUrl: String,
        val requiredHeaders: Map<String, String>
    )

    private fun requestSegmentPresign(
        binding: RecordingUploadBinding,
        backendSessionId: String,
        record: LocalSpoolSegmentRecord,
        pass1: VerifiedSegmentPass1Digest,
        cancelSignal: AtomicBoolean
    ): PresignResult {
        val baseUrl = normalizedApiBaseUrl(binding.apiBaseUrl)
        val url = "$baseUrl/api/v1/cameras/${binding.cameraId}/recording-sessions/$backendSessionId/segments/presign"

        val startedIso = Instant.ofEpochMilli(record.createdAtMs).toString()
        val endedIso = record.finalizedAtMs?.let { Instant.ofEpochMilli(it).toString() }

        val payload = linkedMapOf<String, Any?>(
            "deviceId" to binding.deviceId,
            "sequenceNumber" to record.segmentSequence,
            "idempotencyKey" to "recseg_${record.recordingSessionId}_${record.segmentSequence}",
            "startedAt" to startedIso,
            "durationMs" to maxOf(1L, record.durationMs),
            "keyframeCount" to maxOf(1, record.keyframeCount),
            "expectedBytes" to pass1.plaintextBytes.toString(),
            "sha256Hex" to pass1.sha256Hex,
            "contentMd5Base64" to pass1.md5Base64
        )
        if (endedIso != null) payload["endedAt"] = endedIso
        if (record.startPtsUs != null) payload["startPtsUs"] = record.startPtsUs.toString()
        if (record.endPtsUs != null) payload["endPtsUs"] = record.endPtsUs.toString()

        val resp = transport.postJson(
            url = url,
            headers = authHeaders(binding.deviceCredential),
            jsonBody = SimpleJson.encodeObject(payload),
            cancelSignal = cancelSignal
        )
        val data = unwrapBackendDataOrThrow(resp, "PRESIGN_FAILED")
        val alreadyFinalized = (data["alreadyFinalized"] as? Boolean) == true
        if (alreadyFinalized) {
            return PresignResult(
                alreadyFinalized = true,
                attemptNumber = 0,
                uploadUrl = "",
                requiredHeaders = emptyMap()
            )
        }

        val authObj = (data["uploadAuthorization"] as? Map<*, *>)
            ?: throw BackendUploadHttpException(502, "MALFORMED_RESPONSE", "Missing uploadAuthorization object")
        val uploadUrl = authObj["uploadUrl"]?.toString()?.trim()
            ?.takeIf { it.isNotEmpty() }
            ?: throw BackendUploadHttpException(502, "MALFORMED_RESPONSE", "Missing uploadUrl")

        OkHttpRecordingUploadTransport.enforceSecureUrl(uploadUrl, allowCleartextLocalDev)

        val attemptNum = (authObj["attemptNumber"] as? Number)?.toInt() ?: 1
        val rawHeaders = authObj["requiredHeaders"] as? Map<*, *>
        val requiredHeaders = LinkedHashMap<String, String>()
        if (rawHeaders != null) {
            for ((k, v) in rawHeaders) {
                if (k != null && v != null) {
                    requiredHeaders[k.toString()] = v.toString()
                }
            }
        }

        return PresignResult(
            alreadyFinalized = false,
            attemptNumber = attemptNum,
            uploadUrl = uploadUrl,
            requiredHeaders = requiredHeaders
        )
    }

    private fun finalizeSegmentOnBackend(
        binding: RecordingUploadBinding,
        backendSessionId: String,
        sequenceNumber: Int,
        attemptNumber: Int,
        cancelSignal: AtomicBoolean
    ): Long {
        val baseUrl = normalizedApiBaseUrl(binding.apiBaseUrl)
        val url = "$baseUrl/api/v1/cameras/${binding.cameraId}/recording-sessions/$backendSessionId/segments/$sequenceNumber/finalize"
        val payload = linkedMapOf<String, Any?>(
            "deviceId" to binding.deviceId,
            "attemptNumber" to attemptNumber
        )

        val resp = transport.postJson(
            url = url,
            headers = authHeaders(binding.deviceCredential),
            jsonBody = SimpleJson.encodeObject(payload),
            cancelSignal = cancelSignal
        )
        val data = unwrapBackendDataOrThrow(resp, "FINALIZE_FAILED")
        val status = data["status"]?.toString()
        if (status != "FINALIZED") {
            throw BackendUploadHttpException(502, "FINALIZE_NOT_CONFIRMED", "Unexpected finalize status: $status")
        }
        return data["verifiedBytes"]?.toString()?.toLongOrNull() ?: 0L
    }

    private fun authHeaders(deviceCredential: String): Map<String, String> = mapOf(
        "Authorization" to "Bearer $deviceCredential",
        "X-Device-Credential" to deviceCredential,
        "Content-Type" to "application/json"
    )

    private fun normalizedApiBaseUrl(rawUrl: String): String {
        val trimmed = rawUrl.trim().trimEnd('/')
        OkHttpRecordingUploadTransport.enforceSecureUrl(trimmed, allowCleartextLocalDev)
        return trimmed
    }

    private fun unwrapBackendDataOrThrow(
        resp: RecordingUploadHttpResponse,
        fallbackErrorCode: String
    ): Map<String, Any?> {
        val parsed = try {
            SimpleJson.parseObject(resp.bodyText)
        } catch (_: Exception) {
            emptyMap<String, Any?>()
        }

        if (resp.statusCode in 200..299 && (parsed["success"] as? Boolean) != false) {
            val data = parsed["data"] as? Map<*, *>
            if (data != null) {
                @Suppress("UNCHECKED_CAST")
                return data as Map<String, Any?>
            }
            return parsed
        }

        val errObj = parsed["error"] as? Map<*, *>
        val errCode = errObj?.get("code")?.toString() ?: fallbackErrorCode
        val errMsg = errObj?.get("message")?.toString() ?: "HTTP ${resp.statusCode}"
        throw BackendUploadHttpException(resp.statusCode, errCode, errMsg)
    }

    private fun safeLog(msg: String) {
        try {
            android.util.Log.i(TAG, msg)
        } catch (_: RuntimeException) {
            // Ignored when executing under plain JVM unit tests where android.util.Log is stubbed
        }
    }

    companion object {
        private const val TAG = "ZdexRecUploader"
    }
}

class BackendUploadHttpException(
    val statusCode: Int,
    val errorCode: String,
    message: String
) : IOException(message)

/**
 * Self-contained pure-Kotlin JSON encoder and parser avoiding dependencies on
 * external JSON packages or stubbed `org.json` methods in plain JVM tests.
 */
internal object SimpleJson {
    fun encodeObject(map: Map<String, Any?>): String {
        val sb = StringBuilder()
        writeValue(map, sb)
        return sb.toString()
    }

    private fun writeValue(value: Any?, sb: StringBuilder) {
        when (value) {
            null -> sb.append("null")
            is Boolean -> sb.append(value.toString())
            is Number -> sb.append(value.toString())
            is String -> writeString(value, sb)
            is Map<*, *> -> {
                sb.append('{')
                var first = true
                for ((k, v) in value) {
                    if (k == null) continue
                    if (!first) sb.append(',')
                    first = false
                    writeString(k.toString(), sb)
                    sb.append(':')
                    writeValue(v, sb)
                }
                sb.append('}')
            }
            is Iterable<*> -> {
                sb.append('[')
                var first = true
                for (item in value) {
                    if (!first) sb.append(',')
                    first = false
                    writeValue(item, sb)
                }
                sb.append(']')
            }
            else -> writeString(value.toString(), sb)
        }
    }

    private fun writeString(text: String, sb: StringBuilder) {
        sb.append('"')
        for (ch in text) {
            when (ch) {
                '"' -> sb.append("\\\"")
                '\\' -> sb.append("\\\\")
                '\b' -> sb.append("\\b")
                '\u000C' -> sb.append("\\f")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> {
                    if (ch.code < 0x20) {
                        sb.append("\\u%04x".format(ch.code))
                    } else {
                        sb.append(ch)
                    }
                }
            }
        }
        sb.append('"')
    }

    @Suppress("UNCHECKED_CAST")
    fun parseObject(json: String): Map<String, Any?> {
        if (json.isBlank()) return emptyMap()
        val parser = Parser(json)
        val parsed = parser.parseValue()
        return (parsed as? Map<String, Any?>) ?: emptyMap()
    }

    private class Parser(private val src: String) {
        private var pos = 0

        private fun skipWs() {
            while (pos < src.length && src[pos].isWhitespace()) pos++
        }

        fun parseValue(): Any? {
            skipWs()
            if (pos >= src.length) throw IllegalArgumentException("Unexpected end of JSON")
            return when (val ch = src[pos]) {
                '{' -> parseObj()
                '[' -> parseArr()
                '"' -> parseStr()
                't' -> expectLiteral("true", true)
                'f' -> expectLiteral("false", false)
                'n' -> expectLiteral("null", null)
                '-', in '0'..'9' -> parseNum()
                else -> throw IllegalArgumentException("Unexpected char '$ch' at $pos")
            }
        }

        private fun parseObj(): Map<String, Any?> {
            pos++ // '{'
            val map = LinkedHashMap<String, Any?>()
            skipWs()
            if (pos < src.length && src[pos] == '}') {
                pos++
                return map
            }
            while (pos < src.length) {
                skipWs()
                val key = parseStr()
                skipWs()
                if (pos >= src.length || src[pos] != ':') {
                    throw IllegalArgumentException("Expected ':' at $pos")
                }
                pos++
                val value = parseValue()
                map[key] = value
                skipWs()
                if (pos >= src.length) break
                if (src[pos] == '}') {
                    pos++
                    return map
                }
                if (src[pos] != ',') {
                    throw IllegalArgumentException("Expected ',' or '}' at $pos")
                }
                pos++
            }
            throw IllegalArgumentException("Unterminated JSON object")
        }

        private fun parseArr(): List<Any?> {
            pos++ // '['
            val list = ArrayList<Any?>()
            skipWs()
            if (pos < src.length && src[pos] == ']') {
                pos++
                return list
            }
            while (pos < src.length) {
                list.add(parseValue())
                skipWs()
                if (pos >= src.length) break
                if (src[pos] == ']') {
                    pos++
                    return list
                }
                if (src[pos] != ',') {
                    throw IllegalArgumentException("Expected ',' or ']' at $pos")
                }
                pos++
            }
            throw IllegalArgumentException("Unterminated JSON array")
        }

        private fun parseStr(): String {
            if (src[pos] != '"') throw IllegalArgumentException("Expected '\"' at $pos")
            pos++
            val sb = StringBuilder()
            while (pos < src.length) {
                val ch = src[pos++]
                if (ch == '"') return sb.toString()
                if (ch == '\\') {
                    if (pos >= src.length) throw IllegalArgumentException("Trailing escape")
                    when (val esc = src[pos++]) {
                        '"', '\\', '/' -> sb.append(esc)
                        'b' -> sb.append('\b')
                        'f' -> sb.append('\u000C')
                        'n' -> sb.append('\n')
                        'r' -> sb.append('\r')
                        't' -> sb.append('\t')
                        'u' -> {
                            val hex = src.substring(pos, minOf(pos + 4, src.length))
                            sb.append(hex.toInt(16).toChar())
                            pos += 4
                        }
                        else -> sb.append(esc)
                    }
                } else {
                    sb.append(ch)
                }
            }
            throw IllegalArgumentException("Unterminated JSON string")
        }

        private fun expectLiteral(literal: String, value: Any?): Any? {
            if (!src.startsWith(literal, pos)) {
                throw IllegalArgumentException("Expected '$literal' at $pos")
            }
            pos += literal.length
            return value
        }

        private fun parseNum(): Number {
            val start = pos
            while (pos < src.length && src[pos] in "-+0123456789.eE") pos++
            val raw = src.substring(start, pos)
            return if (raw.contains('.') || raw.contains('e') || raw.contains('E')) {
                raw.toDouble()
            } else {
                raw.toLong()
            }
        }
    }
}
