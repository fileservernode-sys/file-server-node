// Execution Policy: WRITE-ONLY. ZERO TESTS EXECUTED.
// Test Execution Status: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.

package net.remotenode.fileserver.camera

import net.remotenode.fileserver.PlatformSupervisorService
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

private class TestSpoolMasterKeyProvider : SpoolMasterKeyProvider {
    private val keys = ConcurrentHashMap<String, SecretKey>()
    private val random = SecureRandom()

    override fun wrapWithOrCreateAlias(alias: String, plaintext: ByteArray, aad: ByteArray): WrappedKeyEnvelope {
        val secretKey = keys.computeIfAbsent(alias) {
            KeyGenerator.getInstance("AES").apply { init(256, random) }.generateKey()
        }
        val iv = ByteArray(12).also { random.nextBytes(it) }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, secretKey, GCMParameterSpec(128, iv))
        if (aad.isNotEmpty()) cipher.updateAAD(aad)
        val ciphertext = cipher.doFinal(plaintext)
        return WrappedKeyEnvelope(alias = alias, iv = iv, ciphertextAndTag = ciphertext)
    }

    override fun unwrapWithExistingAlias(
        envelope: WrappedKeyEnvelope,
        expectedAlias: String,
        aad: ByteArray
    ): ByteArray {
        if (envelope.alias != expectedAlias) {
            throw UnrecoverableSpoolKeyException("Alias mismatch: expected $expectedAlias got ${envelope.alias}")
        }
        val secretKey = keys[expectedAlias]
            ?: throw UnrecoverableSpoolKeyException("Key alias '$expectedAlias' does not exist")
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, secretKey, GCMParameterSpec(128, envelope.iv))
        if (aad.isNotEmpty()) cipher.updateAAD(aad)
        return try {
            cipher.doFinal(envelope.ciphertextAndTag)
        } catch (e: Exception) {
            throw UnrecoverableSpoolKeyException("DEK unwrap failed: ${e.message}", e)
        }
    }

    override fun hasAlias(alias: String): Boolean = keys.containsKey(alias)

    override fun deleteAlias(alias: String): Boolean = keys.remove(alias) != null
}

private class MockRecordingUploadTransport : RecordingUploadHttpTransport {
    val postUrls = CopyOnWriteArrayList<String>()
    val postPayloads = CopyOnWriteArrayList<String>()
    val putUrls = CopyOnWriteArrayList<String>()
    val uploadedPutPayloads = ConcurrentHashMap<String, ByteArray>()
    val presignCounter = AtomicInteger(0)
    val finalizeCounter = AtomicInteger(0)
    val putCounter = AtomicInteger(0)

    var alreadyFinalizedOnPresign = false
    var presignStatusOverride: Int? = null
    var presignBodyOverride: String? = null
    var firstPutExpired403 = false
    var failPutWithIOException = false
    var failFinalizeStatusCode: Int? = null
    var onBeforePutStream: (() -> Unit)? = null
    var onDuringPutChunk: (() -> Unit)? = null

    override fun postJson(
        url: String,
        headers: Map<String, String>,
        jsonBody: String,
        cancelSignal: AtomicBoolean
    ): RecordingUploadHttpResponse {
        if (cancelSignal.get()) throw RecordingUploadCancellationException("Cancelled in mock postJson")
        postUrls.add(url)
        postPayloads.add(jsonBody)

        return when {
            url.endsWith("/recording-sessions") -> {
                RecordingUploadHttpResponse(
                    statusCode = 201,
                    headers = emptyMap(),
                    bodyText = """{"success":true,"data":{"session":{"id":"backend_sess_1","status":"RECORDING"}}}"""
                )
            }
            url.endsWith("/segments/presign") -> {
                if (presignStatusOverride != null) {
                    return RecordingUploadHttpResponse(
                        statusCode = presignStatusOverride!!,
                        headers = emptyMap(),
                        bodyText = presignBodyOverride ?: """{"success":false,"error":{"code":"RECORDING_QUOTA_EXCEEDED","message":"Quota exceeded"}}"""
                    )
                }
                val attempt = presignCounter.incrementAndGet()
                if (alreadyFinalizedOnPresign) {
                    return RecordingUploadHttpResponse(
                        statusCode = 200,
                        headers = emptyMap(),
                        bodyText = """{"success":true,"data":{"alreadyFinalized":true,"recordingSessionId":"backend_sess_1"}}"""
                    )
                }
                RecordingUploadHttpResponse(
                    statusCode = 200,
                    headers = emptyMap(),
                    bodyText = """{"success":true,"data":{"alreadyFinalized":false,"uploadAuthorization":{"attemptNumber":$attempt,"method":"PUT","uploadUrl":"https://storage.zdex.example/tenants/t1/seg_$attempt.mp4?X-Amz-Signature=sig$attempt","requiredHeaders":{"content-type":"video/mp4","x-amz-checksum-sha256":"stub"}}}}"""
                )
            }
            url.endsWith("/finalize") -> {
                finalizeCounter.incrementAndGet()
                if (failFinalizeStatusCode != null) {
                    return RecordingUploadHttpResponse(
                        statusCode = failFinalizeStatusCode!!,
                        headers = emptyMap(),
                        bodyText = """{"success":false,"error":{"code":"BACKEND_TEMP_ERROR","message":"Temporary error"}}"""
                    )
                }
                RecordingUploadHttpResponse(
                    statusCode = 200,
                    headers = emptyMap(),
                    bodyText = """{"success":true,"data":{"status":"FINALIZED","verifiedBytes":"650000"}}"""
                )
            }
            else -> RecordingUploadHttpResponse(404, emptyMap(), """{"success":false}""")
        }
    }

    override fun putStream(
        url: String,
        headers: Map<String, String>,
        contentLengthBytes: Long,
        cancelSignal: AtomicBoolean,
        streamWriter: (writeChunk: (ByteArray) -> Unit) -> Unit
    ): RecordingUploadHttpResponse {
        onBeforePutStream?.invoke()
        if (cancelSignal.get()) throw RecordingUploadCancellationException("Cancelled before mock putStream")
        val attempt = putCounter.incrementAndGet()
        putUrls.add(url)

        if (failPutWithIOException) {
            throw IOException("Simulated network drop during PUT")
        }

        val captured = ByteArrayOutputStream()
        var chunkIndex = 0
        streamWriter { chunk ->
            chunkIndex++
            if (chunkIndex == 1) {
                onDuringPutChunk?.invoke()
            }
            if (cancelSignal.get()) throw RecordingUploadCancellationException("Cancelled mid-stream")
            captured.write(chunk)
        }
        uploadedPutPayloads[url] = captured.toByteArray()

        if (firstPutExpired403 && attempt == 1) {
            return RecordingUploadHttpResponse(403, emptyMap(), "<Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>")
        }
        return RecordingUploadHttpResponse(200, mapOf("etag" to "\"abc\""), "")
    }
}

class RecordingUploadCoordinatorTest {

    private lateinit var tempRoot: File
    private lateinit var spoolStore: EncryptedSpoolStore
    private lateinit var keyManager: SpoolKeyManager

    @Before
    fun setUp() {
        PlatformSupervisorService.resetStateForTesting()
        tempRoot = Files.createTempDirectory("zdex_phase24_4_android_test").toFile()
        keyManager = SpoolKeyManager(masterKeyProvider = TestSpoolMasterKeyProvider())
        spoolStore = EncryptedSpoolStore(
            noBackupRootDir = tempRoot,
            keyManager = keyManager,
            policy = RecordingSpoolPolicy(maxChunkPlaintextBytes = 16_384),
            availableBytesProvider = { 4L * 1024L * 1024L * 1024L }
        )
    }

    @After
    fun tearDown() {
        PlatformSupervisorService.resetStateForTesting()
        tempRoot.deleteRecursively()
    }

    private fun writeSealedMultiChunkSegment(
        userId: String = "user_alpha",
        cameraId: String = "cam_1",
        deviceId: String = "dev_1",
        sessionId: String = "sess_1",
        sequence: Int = 1,
        plaintext: ByteArray
    ): Pair<LocalSpoolSegmentRecord, File> {
        val writer = spoolStore.openSegmentWriter(
            userId = userId,
            cameraId = cameraId,
            deviceId = deviceId,
            recordingSessionId = sessionId,
            segmentSequence = sequence,
            captureGeneration = 1
        )
        writer.writePlaintextBytes(plaintext, isFinalOfSegment = true)
        val record = writer.seal(
            startPtsUs = 0L,
            endPtsUs = 10_000_000L,
            durationMs = 10_000L,
            frameCount = 200,
            keyframeCount = 5,
            droppedFrameCount = 0L,
            hasDiscontinuity = false
        )
        val segFile = spoolStore.resolveSegmentFile(userId, cameraId, record.relativeFileName)
        return record to segFile
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test01_two_pass_streaming_verifies_chunks_without_temp_plaintext_files() {
        val plaintext = ByteArray(70_000) { idx -> ((idx * 31) and 0xFF).toByte() }
        val (record, segFile) = writeSealedMultiChunkSegment(plaintext = plaintext)

        val pass1 = spoolStore.computeAuthenticatedPass1Digest(
            activeUserId = "user_alpha",
            cameraId = "cam_1",
            recordingSessionId = record.recordingSessionId,
            segmentSequence = record.segmentSequence,
            segmentFile = segFile
        )

        val expectedShaHex = MessageDigest.getInstance("SHA-256")
            .digest(plaintext)
            .joinToString("") { "%02x".format(it) }
        assertEquals(plaintext.size.toLong(), pass1.plaintextBytes)
        assertEquals(expectedShaHex, pass1.sha256Hex)

        val streamedOut = ByteArrayOutputStream()
        var chunkCalls = 0
        val pass2Bytes = spoolStore.streamAuthenticatedPass2Plaintext(
            activeUserId = "user_alpha",
            cameraId = "cam_1",
            recordingSessionId = record.recordingSessionId,
            segmentSequence = record.segmentSequence,
            segmentFile = segFile,
            expectedDigest = pass1
        ) { chunk ->
            chunkCalls++
            assertTrue(chunk.size <= 16_384)
            streamedOut.write(chunk)
        }

        assertEquals(plaintext.size.toLong(), pass2Bytes)
        assertTrue(chunkCalls >= 5)
        assertArrayEquals(plaintext, streamedOut.toByteArray())

        // Zero plaintext temp files created anywhere inside tempRoot
        val allFiles = tempRoot.walkTopDown().filter { it.isFile }.toList()
        assertFalse(allFiles.any { it.name.endsWith(".mp4") || it.name.endsWith(".tmp") })
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test02_happy_path_deletes_local_spool_strictly_after_finalize_200() {
        val plaintext = ByteArray(40_000) { (it % 127).toByte() }
        val (record, segFile) = writeSealedMultiChunkSegment(plaintext = plaintext)
        val transport = MockRecordingUploadTransport()
        val finalizedCount = AtomicInteger(0)

        val binding = AtomicReference(
            RecordingUploadBinding(
                userId = "user_alpha",
                deviceId = "dev_1",
                cameraId = "cam_1",
                apiBaseUrl = "https://api.zdex.example",
                deviceCredential = "dst_cred_alpha"
            )
        )

        val coordinator = RecordingUploadCoordinator(
            spoolStore = spoolStore,
            bindingProvider = { binding.get() },
            transport = transport,
            listener = object : RecordingUploadEventListener {
                override fun onSegmentFinalizedAndDeleted(
                    recordingSessionId: String,
                    backendSessionId: String,
                    segmentSequence: Int,
                    verifiedBytes: Long
                ) {
                    assertTrue(segFile.exists().not())
                    finalizedCount.incrementAndGet()
                }
            }
        )

        coordinator.enqueueSealedSegment(record)
        assertEquals(1, coordinator.drainQueueSynchronouslyForTesting())

        assertEquals(1, finalizedCount.get())
        assertEquals(1, transport.presignCounter.get())
        assertEquals(1, transport.putCounter.get())
        assertEquals(1, transport.finalizeCounter.get())
        assertFalse(segFile.exists())
        assertTrue(spoolStore.listCameraSegments("user_alpha", "cam_1").isEmpty())

        val uploadedBytes = transport.uploadedPutPayloads.values.first()
        assertArrayEquals(plaintext, uploadedBytes)
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test03_pass2_tamper_after_presign_aborts_before_finalize_and_keeps_clean_state() {
        val plaintext = ByteArray(25_000) { 0x42 }
        val (record, segFile) = writeSealedMultiChunkSegment(plaintext = plaintext)
        val transport = MockRecordingUploadTransport()
        val failureCode = AtomicReference<String?>(null)

        // Flip a ciphertext byte near the end of .seg.enc right BEFORE Pass 2 starts
        transport.onBeforePutStream = {
            RandomAccessFile(segFile, "rw").use { raf ->
                val pos = maxOf(0L, raf.length() - 20L)
                raf.seek(pos)
                val b = raf.read()
                raf.seek(pos)
                raf.write(b xor 0xFF)
            }
        }

        val coordinator = RecordingUploadCoordinator(
            spoolStore = spoolStore,
            bindingProvider = {
                RecordingUploadBinding("user_alpha", "dev_1", "cam_1", "https://api.zdex.example", "dst_cred")
            },
            transport = transport,
            listener = object : RecordingUploadEventListener {
                override fun onSegmentUploadFailed(
                    recordingSessionId: String,
                    segmentSequence: Int,
                    errorCode: String,
                    message: String,
                    terminal: Boolean
                ) {
                    failureCode.set(errorCode)
                }
            }
        )

        coordinator.enqueueSealedSegment(record)
        coordinator.drainQueueSynchronouslyForTesting()

        assertEquals("LOCAL_SPOOL_PASS2_TAMPER", failureCode.get())
        assertEquals(0, transport.finalizeCounter.get())
        val updated = spoolStore.listCameraSegments("user_alpha", "cam_1").first()
        assertEquals(LocalSpoolSegmentStatus.FAILED, updated.status)
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test04_preserves_local_encrypted_spool_on_put_or_finalize_failure() {
        val (record1, segFile1) = writeSealedMultiChunkSegment(
            sequence = 1,
            plaintext = "segment-1-network-fail".toByteArray()
        )
        val transportFailPut = MockRecordingUploadTransport().apply { failPutWithIOException = true }
        val coord1 = RecordingUploadCoordinator(
            spoolStore = spoolStore,
            bindingProvider = {
                RecordingUploadBinding("user_alpha", "dev_1", "cam_1", "https://api.zdex.example", "dst_cred")
            },
            transport = transportFailPut
        )
        coord1.enqueueSealedSegment(record1)
        coord1.drainQueueSynchronouslyForTesting()
        assertTrue(segFile1.exists())
        assertEquals(0, transportFailPut.finalizeCounter.get())

        val (record2, segFile2) = writeSealedMultiChunkSegment(
            sequence = 2,
            plaintext = "segment-2-finalize-500".toByteArray()
        )
        val transportFailFinalize = MockRecordingUploadTransport().apply { failFinalizeStatusCode = 500 }
        val coord2 = RecordingUploadCoordinator(
            spoolStore = spoolStore,
            bindingProvider = {
                RecordingUploadBinding("user_alpha", "dev_1", "cam_1", "https://api.zdex.example", "dst_cred")
            },
            transport = transportFailFinalize
        )
        coord2.enqueueSealedSegment(record2)
        coord2.drainQueueSynchronouslyForTesting()
        assertTrue(segFile2.exists())
        assertEquals(1, transportFailFinalize.finalizeCounter.get())
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test05_retries_presign_on_expired_put_403_and_cleans_already_finalized_crash_recovery() {
        val (recExpired, segExpired) = writeSealedMultiChunkSegment(
            sequence = 1,
            plaintext = "retry-expired-presign".toByteArray()
        )
        val transportRetry = MockRecordingUploadTransport().apply { firstPutExpired403 = true }
        val coord = RecordingUploadCoordinator(
            spoolStore = spoolStore,
            bindingProvider = {
                RecordingUploadBinding("user_alpha", "dev_1", "cam_1", "https://api.zdex.example", "dst_cred")
            },
            transport = transportRetry
        )
        coord.enqueueSealedSegment(recExpired)
        coord.drainQueueSynchronouslyForTesting()
        assertEquals(2, transportRetry.presignCounter.get())
        assertEquals(2, transportRetry.putCounter.get())
        assertEquals(1, transportRetry.finalizeCounter.get())
        assertFalse(segExpired.exists())

        // Simulate crash after backend finalize before local delete: presign returns alreadyFinalized=true
        val (recReplay, segReplay) = writeSealedMultiChunkSegment(
            sequence = 2,
            plaintext = "already-finalized-replay".toByteArray()
        )
        val transportReplay = MockRecordingUploadTransport().apply { alreadyFinalizedOnPresign = true }
        val coordReplay = RecordingUploadCoordinator(
            spoolStore = spoolStore,
            bindingProvider = {
                RecordingUploadBinding("user_alpha", "dev_1", "cam_1", "https://api.zdex.example", "dst_cred")
            },
            transport = transportReplay
        )
        assertEquals(1, coordReplay.recoverAndDrainPendingSegments())
        coordReplay.drainQueueSynchronouslyForTesting()
        assertEquals(0, transportReplay.putCounter.get())
        assertEquals(0, transportReplay.finalizeCounter.get())
        assertFalse(segReplay.exists())
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test06_deduplicates_enqueue_and_blocks_cross_account_or_signout_mid_stream() {
        val (record, segFile) = writeSealedMultiChunkSegment(
            plaintext = ByteArray(35_000) { 0x1A }
        )
        val transport = MockRecordingUploadTransport()
        val cancelledEvent = AtomicBoolean(false)

        val coord = RecordingUploadCoordinator(
            spoolStore = spoolStore,
            bindingProvider = {
                RecordingUploadBinding("user_alpha", "dev_1", "cam_1", "https://api.zdex.example", "dst_cred")
            },
            transport = transport
        )

        // Enqueue same segment multiple times -> deduplicated to single queue entry
        coord.enqueueSealedSegment(record)
        coord.enqueueSealedSegment(record)
        assertEquals(1, coord.drainQueueSynchronouslyForTesting())
        assertEquals(1, transport.finalizeCounter.get())
        assertFalse(segFile.exists())

        // Mid-stream cancellation on account sign-out aborts upload before finalize
        val (recCancel, segCancel) = writeSealedMultiChunkSegment(
            sequence = 2,
            plaintext = ByteArray(45_000) { 0x2B }
        )
        val transportCancel = MockRecordingUploadTransport()
        val coordCancel = RecordingUploadCoordinator(
            spoolStore = spoolStore,
            bindingProvider = {
                val activeUser = PlatformSupervisorService.authenticatedRecordingUserId ?: return@RecordingUploadBinding null
                RecordingUploadBinding(activeUser, "dev_1", "cam_1", "https://api.zdex.example", "dst_cred")
            },
            transport = transportCancel,
            listener = object : RecordingUploadEventListener {
                override fun onSegmentUploadFailed(
                    recordingSessionId: String,
                    segmentSequence: Int,
                    errorCode: String,
                    message: String,
                    terminal: Boolean
                ) {
                    cancelledEvent.set(true)
                }
            }
        )
        PlatformSupervisorService.onAuthenticatedAccountChanged("user_alpha")
        PlatformSupervisorService.attachActiveRecordingUploadCoordinator(coordCancel)

        transportCancel.onDuringPutChunk = {
            PlatformSupervisorService.onAccountSessionCleared()
        }

        coordCancel.enqueueSealedSegment(recCancel)
        coordCancel.drainQueueSynchronouslyForTesting()
        assertEquals(0, transportCancel.finalizeCounter.get())
        assertTrue(segCancel.exists())
        assertFalse(cancelledEvent.get())
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test07_rejects_cleartext_non_loopback_and_embedded_credentials() {
        val cleartextRejected = try {
            OkHttpRecordingUploadTransport.enforceSecureUrl("http://storage.example.com/seg.mp4", false)
            false
        } catch (_: SecurityException) {
            true
        }
        assertTrue(cleartextRejected)

        val userInfoRejected = try {
            OkHttpRecordingUploadTransport.enforceSecureUrl("https://user:secret@storage.example.com/seg.mp4", true)
            false
        } catch (_: SecurityException) {
            true
        }
        assertTrue(userInfoRejected)

        // Explicit loopback allowed ONLY when allowCleartextLocalDev == true
        OkHttpRecordingUploadTransport.enforceSecureUrl("http://127.0.0.1:9000/bucket/obj", true)
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test08_real_okhttp_streaming_body_delivers_exact_verified_plaintext_over_socket() {
        val plaintext = ByteArray(50_000) { idx -> ((idx * 17) and 0xFF).toByte() }
        val (_, segFile) = writeSealedMultiChunkSegment(plaintext = plaintext)
        val pass1 = spoolStore.computeAuthenticatedPass1Digest(
            "user_alpha",
            "cam_1",
            "sess_1",
            1,
            segFile
        )

        val serverSocket = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val receivedBody = AtomicReference<ByteArray>()
        val serverLatch = CountDownLatch(1)
        val executor = Executors.newSingleThreadExecutor()

        executor.submit {
            try {
                serverSocket.accept().use { client ->
                    val input = BufferedInputStream(client.getInputStream())
                    val headerBuf = ByteArrayOutputStream()
                    var cur: Int
                    var matchState = 0
                    while (input.read().also { cur = it } != -1) {
                        headerBuf.write(cur)
                        val ch = cur.toChar()
                        matchState = when {
                            matchState == 0 && ch == '\r' -> 1
                            matchState == 1 && ch == '\n' -> 2
                            matchState == 2 && ch == '\r' -> 3
                            matchState == 3 && ch == '\n' -> 4
                            else -> 0
                        }
                        if (matchState == 4) break
                    }
                    val headersStr = String(headerBuf.toByteArray(), StandardCharsets.US_ASCII)
                    val lenLine = headersStr.lines()
                        .firstOrNull { it.startsWith("Content-Length:", ignoreCase = true) }
                    val contentLen = lenLine?.substringAfter(':')?.trim()?.toInt() ?: 0
                    val bodyBytes = ByteArray(contentLen)
                    var readTotal = 0
                    while (readTotal < contentLen) {
                        val n = input.read(bodyBytes, readTotal, contentLen - readTotal)
                        if (n < 0) break
                        readTotal += n
                    }
                    receivedBody.set(bodyBytes.copyOf(readTotal))
                    val okResp = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    client.getOutputStream().write(okResp.toByteArray(StandardCharsets.US_ASCII))
                    client.getOutputStream().flush()
                }
            } finally {
                serverLatch.countDown()
            }
        }

        try {
            val transport = OkHttpRecordingUploadTransport(allowCleartextLocalDev = true)
            val resp = transport.putStream(
                url = "http://127.0.0.1:${serverSocket.localPort}/presigned.mp4",
                headers = mapOf("x-amz-checksum-sha256" to pass1.sha256Base64),
                contentLengthBytes = pass1.plaintextBytes,
                cancelSignal = AtomicBoolean(false)
            ) { writeChunk ->
                spoolStore.streamAuthenticatedPass2Plaintext(
                    activeUserId = "user_alpha",
                    cameraId = "cam_1",
                    recordingSessionId = "sess_1",
                    segmentSequence = 1,
                    segmentFile = segFile,
                    expectedDigest = pass1,
                    onVerifiedChunk = writeChunk
                )
            }

            assertEquals(200, resp.statusCode)
            assertTrue(serverLatch.await(5, TimeUnit.SECONDS))
            assertArrayEquals(plaintext, receivedBody.get())
        } finally {
            serverSocket.close()
            executor.shutdownNow()
        }
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test09_permanent_quota_or_entitlement_rejection_preserves_local_spool_and_pauses() {
        val (recQuota, segQuota) = writeSealedMultiChunkSegment(
            sequence = 1,
            plaintext = "quota-exceeded-keep-local".toByteArray()
        )
        val transport = MockRecordingUploadTransport().apply {
            presignStatusOverride = 403
            presignBodyOverride = """{"success":false,"error":{"code":"RECORDING_QUOTA_EXCEEDED","message":"Quota full"}}"""
        }

        val terminalRef = AtomicBoolean(false)
        val codeRef = AtomicReference<String?>(null)
        val coord = RecordingUploadCoordinator(
            spoolStore = spoolStore,
            bindingProvider = {
                RecordingUploadBinding("user_alpha", "dev_1", "cam_1", "https://api.zdex.example", "dst_cred")
            },
            transport = transport,
            listener = object : RecordingUploadEventListener {
                override fun onSegmentUploadFailed(
                    recordingSessionId: String,
                    segmentSequence: Int,
                    errorCode: String,
                    message: String,
                    terminal: Boolean
                ) {
                    codeRef.set(errorCode)
                    terminalRef.set(terminal)
                }
            }
        )

        coord.enqueueSealedSegment(recQuota)
        coord.drainQueueSynchronouslyForTesting()

        assertEquals("RECORDING_QUOTA_EXCEEDED", codeRef.get())
        assertTrue(terminalRef.get())
        assertTrue(segQuota.exists())
        assertEquals(0, transport.putCounter.get())

        // Subsequent enqueue while paused by policy is safely skipped until explicit resumeUploads()
        val (recSkipped, _) = writeSealedMultiChunkSegment(
            sequence = 2,
            plaintext = "skipped-while-paused".toByteArray()
        )
        coord.enqueueSealedSegment(recSkipped)
        assertEquals(0, coord.drainQueueSynchronouslyForTesting())
    }
}
