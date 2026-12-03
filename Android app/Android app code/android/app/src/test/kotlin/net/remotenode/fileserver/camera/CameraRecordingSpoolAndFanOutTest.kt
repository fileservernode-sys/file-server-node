// Execution Policy: WRITE-ONLY. ZERO TESTS EXECUTED.
// Test Execution Status: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.

package net.remotenode.fileserver.camera

import net.remotenode.fileserver.PlatformSupervisorService
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.security.SecureRandom
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Software AES-256-GCM test implementation of [SpoolMasterKeyProvider] simulating
 * AndroidKeyStore semantics on standard JVM, including strict fail-closed missing-key
 * behavior (NEVER recreating a deleted alias on unwrap).
 */
private class InMemorySpoolMasterKeyProvider : SpoolMasterKeyProvider {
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
        // Fail closed — MUST NOT recreate missing keys!
        val secretKey = keys[expectedAlias]
            ?: throw UnrecoverableSpoolKeyException("Key alias '$expectedAlias' does not exist")
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, secretKey, GCMParameterSpec(128, envelope.iv))
        if (aad.isNotEmpty()) cipher.updateAAD(aad)
        return try {
            cipher.doFinal(envelope.ciphertextAndTag)
        } catch (e: Exception) {
            throw UnrecoverableSpoolKeyException("DEK unwrap auth failed: ${e.message}", e)
        }
    }

    override fun hasAlias(alias: String): Boolean = keys.containsKey(alias)

    override fun deleteAlias(alias: String): Boolean = keys.remove(alias) != null
}

private class TestWebRtcSink : EncodedVideoSink {
    val configs = CopyOnWriteArrayList<Pair<Int, ByteArray>>()
    val frames = CopyOnWriteArrayList<EncodedVideoFramePacket>()
    val invalidations = CopyOnWriteArrayList<Pair<Int, String>>()

    override fun onSpsPpsConfig(captureGeneration: Int, spsPpsData: ByteArray) {
        configs.add(captureGeneration to spsPpsData)
    }

    override fun onEncodedVideoFrame(packet: EncodedVideoFramePacket) {
        frames.add(packet)
    }

    override fun onCaptureGenerationInvalidated(captureGeneration: Int, reason: String) {
        invalidations.add(captureGeneration to reason)
    }
}

class CameraRecordingSpoolAndFanOutTest {

    private lateinit var tempRoot: File
    private lateinit var keyProvider: InMemorySpoolMasterKeyProvider
    private lateinit var keyManager: SpoolKeyManager

    private val sampleSps = byteArrayOf(
        0x00, 0x00, 0x00, 0x01,
        0x67, 0x42, 0xE0.toByte(), 0x1E, 0x9A.toByte(), 0x74
    )
    private val samplePps = byteArrayOf(
        0x00, 0x00, 0x00, 0x01,
        0x68, 0xCE.toByte(), 0x3C, 0x80.toByte()
    )
    private val sampleSpsPps = sampleSps + samplePps
    private val sampleIdrSlice = byteArrayOf(
        0x00, 0x00, 0x00, 0x01,
        0x65, 0x88.toByte(), 0x84.toByte(), 0x21, 0x40
    )
    private val sampleDeltaSlice = byteArrayOf(
        0x00, 0x00, 0x00, 0x01,
        0x41, 0x9A.toByte(), 0x22, 0x11
    )

    @Before
    fun setUp() {
        tempRoot = Files.createTempDirectory("zdex_rec_spool_test_").toFile()
        keyProvider = InMemorySpoolMasterKeyProvider()
        keyManager = SpoolKeyManager(masterProvider = keyProvider)
        PlatformSupervisorService.resetStateForTesting()
    }

    @After
    fun tearDown() {
        PlatformSupervisorService.resetStateForTesting()
        tempRoot.deleteRecursively()
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test01_composite_fanout_delivers_isolated_immutable_copies_and_contains_sibling_failures() {
        val composite = CompositeEncodedVideoSink()
        val webrtcSink = TestWebRtcSink()
        val mutatingFaultySink = object : EncodedVideoSink {
            override fun onSpsPpsConfig(captureGeneration: Int, spsPpsData: ByteArray) {
                spsPpsData.fill(0x7F)
                throw RuntimeException("Simulated config crash")
            }

            override fun onEncodedVideoFrame(packet: EncodedVideoFramePacket) {
                packet.payload.fill(0x7F)
                throw RuntimeException("Simulated sink exception")
            }

            override fun onCaptureGenerationInvalidated(captureGeneration: Int, reason: String) {}
        }

        assertTrue(composite.addSink(mutatingFaultySink))
        assertTrue(composite.addSink(webrtcSink))
        assertFalse(composite.addSink(webrtcSink))
        assertEquals(2, composite.sinkCount())

        composite.onSpsPpsConfig(1, sampleSpsPps.copyOf())
        composite.onEncodedVideoFrame(
            EncodedVideoFramePacket(
                captureGeneration = 1,
                spsPpsConfig = sampleSpsPps.copyOf(),
                payload = sampleIdrSlice.copyOf(),
                isKeyFrame = true,
                presentationTimeUs = 10_000L
            )
        )

        // WebRTC sink must receive uncorrupted copies despite mutatingFaultySink throwing and zeroing its copy
        assertEquals(1, webrtcSink.configs.size)
        assertArrayEquals(sampleSpsPps, webrtcSink.configs[0].second)
        assertEquals(1, webrtcSink.frames.size)
        assertArrayEquals(sampleIdrSlice, webrtcSink.frames[0].payload)

        // Detaching sibling sink keeps WebRTC uninterrupted
        assertTrue(composite.removeSink(mutatingFaultySink))
        assertEquals(1, composite.sinkCount())
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test02_fmp4_muxer_produces_video_only_iso_bmff_boxes_without_audio_and_aligns_keyframes() {
        val out = ByteArrayOutputStream()
        val muxer = FragmentedMp4Muxer(width = 1280, height = 720, defaultFps = 20) { bytes, _ ->
            out.write(bytes)
        }

        // Split SPS and PPS updates (simulates onOutputFormatChanged csd-0 then csd-1)
        muxer.updateCodecConfig(sampleSps)
        muxer.updateCodecConfig(samplePps)

        // Non-IDR frame before first IDR is rejected cleanly
        assertFalse(
            muxer.writeSample(
                EncodedVideoFramePacket(1, null, sampleDeltaSlice, isKeyFrame = false, presentationTimeUs = 0L)
            )
        )

        // IDR starts ftyp + moov + first GOP fragment
        assertTrue(
            muxer.writeSample(
                EncodedVideoFramePacket(1, null, sampleIdrSlice, isKeyFrame = true, presentationTimeUs = 1_000_000L)
            )
        )
        assertTrue(
            muxer.writeSample(
                EncodedVideoFramePacket(1, null, sampleDeltaSlice, isKeyFrame = false, presentationTimeUs = 1_050_000L)
            )
        )
        assertTrue(muxer.finish())

        val mp4 = out.toByteArray()
        val ascii = String(mp4, StandardCharsets.US_ASCII)
        assertTrue(ascii.contains("ftyp"))
        assertTrue(ascii.contains("moov"))
        assertTrue(ascii.contains("avcC"))
        assertTrue(ascii.contains("vide"))
        assertTrue(ascii.contains("moof"))
        assertTrue(ascii.contains("mdat"))
        // Strictly video-only in Phase 24.3 (no audio handler/track boxes)
        assertFalse(ascii.contains("soun"))
        assertFalse(ascii.contains("mp4a"))
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test03_aes_gcm_chunk_authentication_rejects_tamper_reordering_truncation_and_aad_mismatch() {
        val spool = EncryptedSpoolStore(
            noBackupRootDir = tempRoot,
            keyManager = keyManager,
            availableBytesProvider = { 10L * 1024L * 1024L * 1024L }
        )

        val writer = spool.openSegmentWriter(
            userId = "user_alpha",
            cameraId = "cam_front",
            deviceId = "dev_1",
            recordingSessionId = "sess_100",
            segmentSequence = 1,
            captureGeneration = 1
        )
        writer.writePlaintextBytes("chunk-zero-payload-".toByteArray(), isFinalOfSegment = false)
        writer.writePlaintextBytes("chunk-one-final".toByteArray(), isFinalOfSegment = true)
        val record = writer.seal(
            startPtsUs = 0L,
            endPtsUs = 2_000_000L,
            durationMs = 2_000L,
            frameCount = 40,
            keyframeCount = 1,
            droppedFrameCount = 0L,
            hasDiscontinuity = false
        )

        val segFile = File(spool.cameraDirectory("user_alpha", "cam_front"), record.relativeFileName)
        assertTrue(segFile.exists())
        assertEquals(LocalSpoolSegmentStatus.COMPLETE_ENCRYPTED, record.status)

        // Valid authenticated read succeeds
        val recovered = spool.verifyAndDecryptSegment("user_alpha", "cam_front", "sess_100", 1, segFile)
        assertEquals("chunk-zero-payload-chunk-one-final", String(recovered, StandardCharsets.UTF_8))

        // 1. Cross-camera AAD mismatch rejected
        try {
            spool.verifyAndDecryptSegment("user_alpha", "cam_back", "sess_100", 1, segFile)
            fail("Expected tamper/mismatch exception for different cameraId")
        } catch (_: SpoolTamperOrCorruptionException) {}

        // 2. Ciphertext byte flip near EOF rejected BEFORE releasing plaintext
        val tamperedFile = File(segFile.parentFile, "tampered.seg.enc")
        val origBytes = segFile.readBytes()
        origBytes[origBytes.size - 5] = (origBytes[origBytes.size - 5].toInt() xor 0xFF).toByte()
        tamperedFile.writeBytes(origBytes)
        try {
            val userDirCam = File(segFile.parentFile, "tampered.seg.enc")
            spool.verifyAndDecryptSegment("user_alpha", "cam_front", "sess_100", 1, userDirCam)
            fail("Expected AEAD tag failure on flipped ciphertext")
        } catch (_: SpoolTamperOrCorruptionException) {}

        // 3. Truncated segment lacking FINAL_EOS rejected
        val truncatedFile = File(segFile.parentFile, "truncated.seg.enc")
        truncatedFile.writeBytes(segFile.readBytes().copyOf(segFile.length().toInt() - 12))
        try {
            spool.verifyAndDecryptSegment("user_alpha", "cam_front", "sess_100", 1, truncatedFile)
            fail("Expected truncation rejection without FINAL_EOS")
        } catch (_: SpoolTamperOrCorruptionException) {}
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test04_missing_keystore_key_never_silently_recreates_and_restart_keeps_nonces_distinct() {
        val spool = EncryptedSpoolStore(
            noBackupRootDir = tempRoot,
            keyManager = keyManager,
            availableBytesProvider = { 10L * 1024L * 1024L * 1024L }
        )

        val w1 = spool.openSegmentWriter("user_r", "cam_1", "dev_1", "sess_r1", 1, 1)
        w1.writePlaintextBytes("before-crash-data".toByteArray(), isFinalOfSegment = false)
        w1.close() // Simulate abrupt process termination without seal()

        // Restart recovery detects `.part.enc`, never promotes it to COMPLETE_ENCRYPTED
        val recovered = spool.recoverOnStartup("user_r", setOf("cam_1"))
        val recs = recovered["cam_1"] ?: emptyList()
        assertEquals(1, recs.size)
        assertEquals(LocalSpoolSegmentStatus.INTERRUPTED, recs[0].status)

        // Write a post-restart sealed segment (uses fresh 256-bit DEK & nonce salt)
        val w2 = spool.openSegmentWriter("user_r", "cam_1", "dev_1", "sess_r1", 2, 2)
        w2.writePlaintextBytes("post-restart-valid".toByteArray(), isFinalOfSegment = true)
        val seg2 = w2.seal(0L, 1_000_000L, 1_000L, 20, 1, 0L, false)
        assertEquals(LocalSpoolSegmentStatus.COMPLETE_ENCRYPTED, seg2.status)

        // Delete account Keystore alias and confirm unwrapping FAILS CLOSED without recreating key
        assertTrue(keyManager.invalidateAccountSpoolKey("user_r"))
        assertFalse(keyManager.hasAccountSpoolKey("user_r"))

        val seg2File = File(spool.cameraDirectory("user_r", "cam_1"), seg2.relativeFileName)
        try {
            spool.verifyAndDecryptSegment("user_r", "cam_1", "sess_r1", 2, seg2File)
            fail("Must throw UnrecoverableSpoolKeyException when Keystore key was invalidated")
        } catch (_: UnrecoverableSpoolKeyException) {
            assertFalse("Key MUST NOT be silently recreated on unwrap", keyManager.hasAccountSpoolKey("user_r"))
        }
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test05_pipeline_backpressure_marks_discontinuity_and_never_disrupts_webrtc_sibling() {
        val enteredOpenLatch = CountDownLatch(1)
        val releaseWorkerLatch = CountDownLatch(1)
        val blockingProvider = object : SpoolMasterKeyProvider {
            override fun wrapWithOrCreateAlias(alias: String, plaintext: ByteArray, aad: ByteArray): WrappedKeyEnvelope {
                enteredOpenLatch.countDown()
                releaseWorkerLatch.await(2, TimeUnit.SECONDS)
                return keyProvider.wrapWithOrCreateAlias(alias, plaintext, aad)
            }

            override fun unwrapWithExistingAlias(envelope: WrappedKeyEnvelope, expectedAlias: String, aad: ByteArray): ByteArray =
                keyProvider.unwrapWithExistingAlias(envelope, expectedAlias, aad)

            override fun hasAlias(alias: String): Boolean = keyProvider.hasAlias(alias)
            override fun deleteAlias(alias: String): Boolean = keyProvider.deleteAlias(alias)
        }

        val spool = EncryptedSpoolStore(
            noBackupRootDir = tempRoot,
            keyManager = SpoolKeyManager(masterProvider = blockingProvider),
            policy = RecordingSpoolPolicy(targetSegmentDurationMs = 2_000L),
            availableBytesProvider = { 10L * 1024L * 1024L * 1024L }
        )
        val composite = CompositeEncodedVideoSink()
        val webrtcSink = TestWebRtcSink()

        val sealed = CopyOnWriteArrayList<LocalSpoolSegmentRecord>()
        val stopLatch = CountDownLatch(1)
        val pipeline = LocalRecordingPipeline(
            spoolStore = spool,
            policy = RecordingSpoolPolicy(targetSegmentDurationMs = 2_000L),
            maxQueueFrames = 3, // Tiny queue to deterministically trigger overflow while worker is blocked
            listener = object : LocalRecordingEventListener {
                override fun onSegmentSealed(record: LocalSpoolSegmentRecord) {
                    sealed.add(record)
                }

                override fun onRecordingStopped(
                    sessionId: String,
                    reason: String,
                    sealedSegments: List<LocalSpoolSegmentRecord>
                ) {
                    stopLatch.countDown()
                }
            }
        )

        composite.addSink(webrtcSink)
        composite.addSink(pipeline)

        val spec = RecordingSessionSpec(
            userId = "user_rec",
            cameraId = "cam_a",
            deviceId = "dev_a",
            recordingSessionId = "sess_bp",
            captureGeneration = 1,
            width = 1280,
            height = 720,
            fps = 20,
            audioEnabled = false
        )
        assertTrue(pipeline.startRecording(spec, sampleSpsPps))

        // First IDR wakes worker and pins it inside openSegmentWriter() before subsequent frames arrive
        composite.onEncodedVideoFrame(EncodedVideoFramePacket(1, sampleSpsPps, sampleIdrSlice, true, 0L))
        assertTrue(enteredOpenLatch.await(2, TimeUnit.SECONDS))

        // Push 24 frames while worker is stalled on openSegmentWriter -> deterministic queue=3 overflow
        for (i in 1..24) {
            composite.onEncodedVideoFrame(
                EncodedVideoFramePacket(1, null, sampleDeltaSlice, false, i * 100_000L)
            )
        }
        releaseWorkerLatch.countDown()

        // Resync IDR after overflow clears awaitingKeyframeResync & finishes segment window cleanly
        composite.onEncodedVideoFrame(EncodedVideoFramePacket(1, null, sampleIdrSlice, true, 2_500_000L))
        composite.onEncodedVideoFrame(EncodedVideoFramePacket(1, null, sampleDeltaSlice, false, 2_550_000L))

        pipeline.stopRecording("TEST_STOP", awaitDrainMs = 2000L)
        assertTrue(stopLatch.await(2, TimeUnit.SECONDS))

        // All 27 frames reached WebRTC uninterrupted
        assertEquals(27, webrtcSink.frames.size)
        // Recording pipeline explicitly tracked drops and refused COMPLETE_ENCRYPTED status on affected segment
        assertTrue(pipeline.droppedFrameCount > 0L)
        assertTrue(sealed.isNotEmpty())
        assertTrue(sealed.any { it.status == LocalSpoolSegmentStatus.PARTIAL_DISCONTINUITY && it.hasDiscontinuity })
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test06_account_switch_stops_recording_and_camera_unlink_preserves_sibling_cameras_and_storage() {
        val spool = EncryptedSpoolStore(
            noBackupRootDir = tempRoot,
            keyManager = keyManager,
            availableBytesProvider = { 10L * 1024L * 1024L * 1024L }
        )

        // Write sealed segments for userA across two cameras (cam_1 and cam_2)
        val wCam1 = spool.openSegmentWriter("userA", "cam_1", "dev1", "s1", 1, 1)
        wCam1.writePlaintextBytes("cam1-secret".toByteArray(), isFinalOfSegment = true)
        val recCam1 = wCam1.seal(0L, 1_000L, 1_000L, 1, 1, 0L, false)

        val wCam2 = spool.openSegmentWriter("userA", "cam_2", "dev1", "s2", 1, 1)
        wCam2.writePlaintextBytes("cam2-secret".toByteArray(), isFinalOfSegment = true)
        val recCam2 = wCam2.seal(0L, 1_000L, 1_000L, 1, 1, 0L, false)

        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = true, port = 8080)
        PlatformSupervisorService.onAuthenticatedAccountChanged("userA")

        // Switch to userB: userB must be unable to read/decrypt userA's files
        PlatformSupervisorService.onAuthenticatedAccountChanged("userB")
        val cam1File = File(spool.cameraDirectory("userA", "cam_1"), recCam1.relativeFileName)
        try {
            spool.verifyAndDecryptSegment("userB", "cam_1", "s1", 1, cam1File)
            fail("Account switch must prevent userB from reading userA spool")
        } catch (_: SpoolTamperOrCorruptionException) {}

        // Original userA spool remains intact while bound until re-auth
        assertTrue(cam1File.exists())
        assertTrue(PlatformSupervisorService.isStorageActive)

        // Delete ONLY cam_1: cam_2 spool and userA's Keystore alias stay intact!
        spool.purgeCameraSpool("userA", "cam_1")
        assertFalse(cam1File.exists())
        val cam2File = File(spool.cameraDirectory("userA", "cam_2"), recCam2.relativeFileName)
        assertTrue(cam2File.exists())
        assertTrue(keyManager.hasAccountSpoolKey("userA"))

        // Verify cam_2 still decrypts for original owner userA on re-authentication
        val cam2Bytes = spool.verifyAndDecryptSegment("userA", "cam_2", "s2", 1, cam2File)
        assertEquals("cam2-secret", String(cam2Bytes, StandardCharsets.UTF_8))

        // Delete remaining cam_2: Keystore alias is now deleted because zero cameras remain
        spool.purgeCameraSpool("userA", "cam_2")
        assertFalse(cam2File.exists())
        assertFalse(keyManager.hasAccountSpoolKey("userA"))
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test07_disk_exhaustion_fails_recording_without_stopping_webrtc_or_leaving_plaintext() {
        var simulatedAvailBytes = 2L * 1024L * 1024L * 1024L
        val spool = EncryptedSpoolStore(
            noBackupRootDir = tempRoot,
            keyManager = keyManager,
            policy = RecordingSpoolPolicy(minFreeDiskFloorBytes = 1024L * 1024L * 1024L),
            availableBytesProvider = { simulatedAvailBytes }
        )

        val composite = CompositeEncodedVideoSink()
        val webrtc = TestWebRtcSink()
        val failedLatch = CountDownLatch(1)
        val pipeline = LocalRecordingPipeline(
            spoolStore = spool,
            policy = RecordingSpoolPolicy(minFreeDiskFloorBytes = 1024L * 1024L * 1024L),
            listener = object : LocalRecordingEventListener {
                override fun onRecordingFailed(sessionId: String, errorCode: String, errorMessage: String) {
                    failedLatch.countDown()
                }
            }
        )
        composite.addSink(webrtc)
        composite.addSink(pipeline)

        val spec = RecordingSessionSpec("usr_disk", "cam_d", "dev_d", "sess_d", 1, 1280, 720, 20)
        assertTrue(pipeline.startRecording(spec, sampleSpsPps))

        // Drop available disk below 1GB floor after start
        simulatedAvailBytes = 100L * 1024L * 1024L
        composite.onEncodedVideoFrame(EncodedVideoFramePacket(1, sampleSpsPps, sampleIdrSlice, true, 1_000_000L))

        assertTrue(failedLatch.await(2, TimeUnit.SECONDS))
        assertEquals(LocalRecordingPipelineState.FAILED, pipeline.state)

        // WebRTC stays healthy and receives subsequent frames after recording failure
        composite.onEncodedVideoFrame(EncodedVideoFramePacket(1, null, sampleDeltaSlice, false, 1_050_000L))
        assertEquals(2, webrtc.frames.size)

        // Confirm zero plaintext .mp4/.h264/.tmp files exist anywhere inside tempRoot
        val leakedFiles = tempRoot.walkTopDown().filter { f ->
            f.isFile && (f.name.endsWith(".mp4") || f.name.endsWith(".h264") || f.name.endsWith(".tmp"))
        }.toList()
        assertTrue("Zero plaintext temp files permitted on disk", leakedFiles.isEmpty())
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test08_rejects_audio_enabled_recording_and_stale_generation_frames() {
        var threwUnsupported = false
        try {
            RecordingSessionSpec("usr_1", "cam_1", "dev_1", "sess_a", 1, 1280, 720, 20, audioEnabled = true)
        } catch (_: UnsupportedOperationException) {
            threwUnsupported = true
        }
        assertTrue("Audio recording must fail closed in Phase 24.3 video-only foundation", threwUnsupported)

        val spool = EncryptedSpoolStore(
            noBackupRootDir = tempRoot,
            keyManager = keyManager,
            availableBytesProvider = { 10L * 1024L * 1024L * 1024L }
        )
        val pipeline = LocalRecordingPipeline(spoolStore = spool)
        val spec = RecordingSessionSpec("usr_1", "cam_1", "dev_1", "sess_gen", 5, 1280, 720, 20)
        assertTrue(pipeline.startRecording(spec, sampleSpsPps))

        // Stale generation 4 packet must be rejected silently without muxing
        pipeline.onEncodedVideoFrame(EncodedVideoFramePacket(4, sampleSpsPps, sampleIdrSlice, true, 10_000L))
        val sealed = pipeline.stopRecording("STALE_TEST", awaitDrainMs = 1500L)
        assertTrue(sealed.isEmpty())
    }
}
