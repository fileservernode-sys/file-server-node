package net.remotenode.fileserver.camera

import android.util.Log
import java.util.ArrayDeque
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

enum class LocalRecordingPipelineState {
    IDLE,
    RECORDING,
    STOPPING,
    FAILED
}

data class RecordingSessionSpec(
    val userId: String,
    val cameraId: String,
    val deviceId: String?,
    val recordingSessionId: String,
    val captureGeneration: Int,
    val width: Int,
    val height: Int,
    val fps: Int,
    val audioEnabled: Boolean = false
) {
    init {
        require(userId.isNotBlank()) { "userId must not be blank" }
        require(cameraId.isNotBlank()) { "cameraId must not be blank" }
        require(recordingSessionId.isNotBlank()) { "recordingSessionId must not be blank" }
        require(captureGeneration > 0) { "captureGeneration must be >= 1" }
        require(width > 0 && height > 0) { "Resolution must be positive" }
        require(fps in 1..120) { "FPS must be within 1..120" }
        if (audioEnabled) {
            throw UnsupportedOperationException("Audio recording is unsupported in Phase 24.3 video-only foundation")
        }
    }
}

interface LocalRecordingEventListener {
    fun onSegmentSealed(record: LocalSpoolSegmentRecord) {}
    fun onSegmentDiscontinuity(sessionId: String, segmentSequence: Int, reason: String) {}
    fun onRecordingStopped(sessionId: String, reason: String, sealedSegments: List<LocalSpoolSegmentRecord>) {}
    fun onRecordingFailed(sessionId: String, errorCode: String, errorMessage: String) {}
}

/**
 * Bounded, Non-Blocking Local Recording Consumer Pipeline (Phase 24.3).
 *
 * Architectural Guarantees:
 * - Implements [EncodedVideoSink] for attachment alongside [CameraMediaSessionCoordinator] inside
 *   [CompositeEncodedVideoSink] without touching Camera2 or duplicating MediaCodec.
 * - `onEncodedVideoFrame` runs strictly lock-bounded in memory; slow disk/crypto work runs on a single
 *   dedicated worker thread (`ZdexRecordingMuxer`), never stalling encoder callbacks or WebRTC peers.
 * - Drops overflowed frames cleanly while explicitly marking [hasDiscontinuity] (`PARTIAL_DISCONTINUITY`)
 *   so lost media is NEVER reported as a complete segment.
 * - Aligns segment boundaries strictly on H.264 IDR keyframes + SPS/PPS and guards timestamps, encoder
 *   restarts, missing keyframes, generation invalidation, account switches, and disk/spool limits.
 */
class LocalRecordingPipeline(
    private val spoolStore: EncryptedSpoolStore,
    private val policy: RecordingSpoolPolicy = RecordingSpoolPolicy(),
    private val maxQueueFrames: Int = DEFAULT_MAX_QUEUE_FRAMES,
    private val maxQueueBytes: Long = DEFAULT_MAX_QUEUE_BYTES,
    private val maxMissingKeyframeToleranceMs: Long = DEFAULT_MAX_KEYFRAME_WAIT_MS,
    private val listener: LocalRecordingEventListener? = null,
    private val activeAuthenticatedUserProvider: () -> String? = { null }
) : EncodedVideoSink {

    companion object {
        private const val TAG = "LocalRecordingPipeline"
        const val DEFAULT_MAX_QUEUE_FRAMES = 60
        const val DEFAULT_MAX_QUEUE_BYTES = 4L * 1024L * 1024L // 4 MiB hard in-memory frame queue cap
        const val DEFAULT_MAX_KEYFRAME_WAIT_MS = 12_000L // Fails closed if HAL/encoder stalls keyframes
        private const val MAX_PTS_FORWARD_JUMP_US = 10_000_000L
    }

    private val stateLock = Object()
    private val queue = ArrayDeque<EncodedVideoFramePacket>(maxQueueFrames)
    private var queuedBytes: Long = 0L

    @Volatile
    var state: LocalRecordingPipelineState = LocalRecordingPipelineState.IDLE
        private set

    @Volatile
    private var activeSpec: RecordingSessionSpec? = null

    @Volatile
    private var cachedSpsPps: ByteArray? = null

    private var workerThread: Thread? = null
    private var workerFinishedLatch: CountDownLatch? = null
    private val stopRequested = AtomicBoolean(false)
    private var stopReason: String? = null

    private val droppedFrameCounter = AtomicLong(0L)
    private var queueOverflowSinceLastCut = false
    private var awaitingKeyframeResync = false
    private val sealedSegments = ArrayList<LocalSpoolSegmentRecord>()

    @Volatile
    var lastErrorCode: String? = null
        private set

    val droppedFrameCount: Long
        get() = droppedFrameCounter.get()

    val currentSessionId: String?
        get() = activeSpec?.recordingSessionId

    val currentCameraId: String?
        get() = activeSpec?.cameraId

    val currentUserId: String?
        get() = activeSpec?.userId

    val currentGeneration: Int?
        get() = activeSpec?.captureGeneration

    fun startRecording(
        spec: RecordingSessionSpec,
        initialSpsPpsConfig: ByteArray? = null
    ): Boolean {
        val currentOwner = activeAuthenticatedUserProvider()
        if (currentOwner != null && currentOwner != spec.userId) {
            listener?.onRecordingFailed(
                spec.recordingSessionId,
                "ACCOUNT_MISMATCH",
                "Cannot start recording for user '${spec.userId}' while '$currentOwner' is active"
            )
            return false
        }

        val (canAlloc, spaceErr) = spoolStore.canAllocateBytes(65_536L)
        if (!canAlloc) {
            synchronized(stateLock) {
                state = LocalRecordingPipelineState.FAILED
                lastErrorCode = spaceErr ?: "SPOOL_SPACE_EXHAUSTED"
            }
            listener?.onRecordingFailed(
                spec.recordingSessionId,
                spaceErr ?: "SPOOL_SPACE_EXHAUSTED",
                "Insufficient local spool or disk free space to start recording"
            )
            return false
        }

        synchronized(stateLock) {
            if (state == LocalRecordingPipelineState.RECORDING || state == LocalRecordingPipelineState.STOPPING) {
                return false
            }
            queue.clear()
            queuedBytes = 0L
            droppedFrameCounter.set(0L)
            queueOverflowSinceLastCut = false
            awaitingKeyframeResync = false
            sealedSegments.clear()
            lastErrorCode = null
            stopReason = null
            stopRequested.set(false)

            activeSpec = spec
            if (initialSpsPpsConfig != null && initialSpsPpsConfig.isNotEmpty()) {
                cachedSpsPps = mergeSpsPpsAnnexB(null, initialSpsPpsConfig)
            } else {
                cachedSpsPps = null
            }
            state = LocalRecordingPipelineState.RECORDING

            val latch = CountDownLatch(1)
            workerFinishedLatch = latch
            val thread = Thread({ runWorkerLoop(spec, latch) }, "ZdexRecordingMuxer-${spec.captureGeneration}").apply {
                isDaemon = true
            }
            workerThread = thread
            thread.start()
            return true
        }
    }

    override fun onSpsPpsConfig(captureGeneration: Int, spsPpsData: ByteArray) {
        if (spsPpsData.isEmpty()) return
        synchronized(stateLock) {
            val spec = activeSpec ?: return
            if (state != LocalRecordingPipelineState.RECORDING || stopRequested.get()) return
            if (spec.captureGeneration != captureGeneration) return
            cachedSpsPps = mergeSpsPpsAnnexB(cachedSpsPps, spsPpsData)
            stateLock.notifyAll()
        }
    }

    override fun onEncodedVideoFrame(packet: EncodedVideoFramePacket) {
        if (packet.captureGeneration <= 0 || packet.payload.isEmpty() || packet.presentationTimeUs < 0L) {
            return
        }

        var notifyOverflow = false
        var overflowSessionId: String? = null

        synchronized(stateLock) {
            val spec = activeSpec ?: return
            if (state != LocalRecordingPipelineState.RECORDING || stopRequested.get()) return
            if (spec.captureGeneration != packet.captureGeneration) return

            val currentOwner = activeAuthenticatedUserProvider()
            if (currentOwner != null && currentOwner != spec.userId) {
                stopRequested.set(true)
                stopReason = "ACCOUNT_SWITCHED_MID_RECORDING"
                state = LocalRecordingPipelineState.STOPPING
                stateLock.notifyAll()
                return
            }

            if (packet.spsPpsConfig != null && packet.spsPpsConfig.isNotEmpty()) {
                cachedSpsPps = packet.spsPpsConfig.copyOf()
            }

            val incomingBytes = packet.payload.size.toLong()
            if (queue.size >= maxQueueFrames || queuedBytes + incomingBytes > maxQueueBytes) {
                droppedFrameCounter.incrementAndGet()
                if (!queueOverflowSinceLastCut) {
                    queueOverflowSinceLastCut = true
                    notifyOverflow = true
                    overflowSessionId = spec.recordingSessionId
                }
                awaitingKeyframeResync = true
                return
            }

            // Wait for IDR keyframe after a drop so reference frames never corrupt
            if (awaitingKeyframeResync) {
                if (!packet.isKeyFrame) {
                    droppedFrameCounter.incrementAndGet()
                    return
                }
                awaitingKeyframeResync = false
            }

            queue.addLast(
                EncodedVideoFramePacket(
                    captureGeneration = packet.captureGeneration,
                    spsPpsConfig = (packet.spsPpsConfig ?: cachedSpsPps)?.copyOf(),
                    payload = packet.payload.copyOf(),
                    isKeyFrame = packet.isKeyFrame,
                    presentationTimeUs = packet.presentationTimeUs
                )
            )
            queuedBytes += incomingBytes
            stateLock.notifyAll()
        }

        if (notifyOverflow && overflowSessionId != null) {
            try {
                listener?.onSegmentDiscontinuity(overflowSessionId!!, 0, "RECORDING_QUEUE_OVERFLOW")
            } catch (_: Throwable) {}
        }
    }

    override fun onCaptureGenerationInvalidated(captureGeneration: Int, reason: String) {
        val currentGen = activeSpec?.captureGeneration ?: return
        if (captureGeneration == currentGen || captureGeneration <= 0) {
            stopRecording(reason = reason, awaitDrainMs = 1500L)
        }
    }

    fun getSealedSegmentsSnapshot(): List<LocalSpoolSegmentRecord> = synchronized(stateLock) {
        sealedSegments.toList()
    }

    /**
     * Stops active recording safely and idempotently, allowing bounded drain up to [awaitDrainMs].
     */
    fun stopRecording(reason: String = "STOPPED", awaitDrainMs: Long = 1500L): List<LocalSpoolSegmentRecord> {
        val latchToAwait: CountDownLatch?
        val threadToInterrupt: Thread?

        synchronized(stateLock) {
            if (state == LocalRecordingPipelineState.IDLE || state == LocalRecordingPipelineState.FAILED) {
                return sealedSegments.toList()
            }
            if (stopReason == null) {
                stopReason = reason
            }
            stopRequested.set(true)
            state = LocalRecordingPipelineState.STOPPING
            latchToAwait = workerFinishedLatch
            threadToInterrupt = workerThread
            stateLock.notifyAll()
        }

        if (latchToAwait != null && awaitDrainMs > 0L) {
            val completed = try {
                latchToAwait.await(awaitDrainMs, TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
                false
            }
            if (!completed) {
                try {
                    threadToInterrupt?.interrupt()
                } catch (_: Throwable) {}
            }
        }

        return synchronized(stateLock) {
            sealedSegments.toList()
        }
    }

    private fun runWorkerLoop(spec: RecordingSessionSpec, finishedLatch: CountDownLatch) {
        var nextSegmentSequence = 1
        var activeMuxer: FragmentedMp4Muxer? = null
        var activeWriter: EncryptedSpoolStore.EncryptedSegmentWriter? = null
        var segmentHasDiscontinuity = false
        var segmentFrameCount = 0
        var lastMuxedPtsUs: Long = -1L
        var lastKeyframePtsUs: Long = -1L
        var initialKeyframeWaitStartPtsUs: Long = -1L
        var segmentConfigFingerprint = ""
        var failureErrorCode: String? = null
        var failureErrorMessage: String? = null
        var mergedCodecConfig: ByteArray? = cachedSpsPps?.copyOf()

        fun abortActiveSegment(status: LocalSpoolSegmentStatus, deletePartialFile: Boolean) {
            val muxer = activeMuxer
            val writer = activeWriter
            activeMuxer = null
            activeWriter = null

            val startPts = muxer?.startPtsUs
            val endPts = muxer?.endPtsUs
            val durationMs = if (startPts != null && endPts != null && endPts >= startPts) {
                (endPts - startPts) / 1000L
            } else {
                0L
            }
            val frames = muxer?.totalFrameCount ?: 0
            val keyframes = muxer?.totalKeyframeCount ?: 0

            try { muxer?.close() } catch (_: Throwable) {}
            try {
                writer?.abortAndMark(
                    terminalStatus = status,
                    startPtsUs = startPts,
                    endPtsUs = endPts,
                    durationMs = durationMs,
                    frameCount = frames,
                    keyframeCount = keyframes,
                    droppedFrameCount = droppedFrameCounter.get(),
                    deletePartialFile = deletePartialFile
                )
            } catch (_: Throwable) {
                try { writer?.close() } catch (_: Throwable) {}
            }
        }

        fun sealActiveSegment(): LocalSpoolSegmentRecord? {
            val muxer = activeMuxer ?: return null
            val writer = activeWriter ?: return null
            activeMuxer = null
            activeWriter = null

            val finishedOk = try {
                muxer.finish()
            } catch (e: Exception) {
                Log.w(TAG, "Muxer finish error during segment seal: ${e.message}")
                false
            }

            if (!finishedOk || muxer.totalFrameCount == 0 || muxer.totalKeyframeCount == 0) {
                try { muxer.close() } catch (_: Throwable) {}
                try {
                    writer.abortAndMark(
                        terminalStatus = LocalSpoolSegmentStatus.FAILED,
                        startPtsUs = muxer.startPtsUs,
                        endPtsUs = muxer.endPtsUs,
                        durationMs = 0L,
                        frameCount = muxer.totalFrameCount,
                        keyframeCount = muxer.totalKeyframeCount,
                        droppedFrameCount = droppedFrameCounter.get(),
                        deletePartialFile = true
                    )
                } catch (_: Throwable) {
                    try { writer.close() } catch (_: Throwable) {}
                }
                return null
            }

            val startPts = muxer.startPtsUs
            val endPts = muxer.endPtsUs
            val durationMs = if (startPts != null && endPts != null && endPts >= startPts) {
                (endPts - startPts) / 1000L
            } else {
                0L
            }

            return try {
                val sealed = writer.seal(
                    startPtsUs = startPts,
                    endPtsUs = endPts,
                    durationMs = durationMs,
                    frameCount = muxer.totalFrameCount,
                    keyframeCount = muxer.totalKeyframeCount,
                    droppedFrameCount = droppedFrameCounter.get(),
                    hasDiscontinuity = segmentHasDiscontinuity
                )
                try { muxer.close() } catch (_: Throwable) {}
                synchronized(stateLock) {
                    sealedSegments.add(sealed)
                }
                try {
                    listener?.onSegmentSealed(sealed)
                } catch (_: Throwable) {}
                sealed
            } catch (e: SpoolStorageExhaustedException) {
                try { muxer.close() } catch (_: Throwable) {}
                try {
                    writer.abortAndMark(
                        terminalStatus = LocalSpoolSegmentStatus.FAILED,
                        startPtsUs = startPts,
                        endPtsUs = endPts,
                        durationMs = durationMs,
                        frameCount = muxer.totalFrameCount,
                        keyframeCount = muxer.totalKeyframeCount,
                        droppedFrameCount = droppedFrameCounter.get(),
                        deletePartialFile = true
                    )
                } catch (_: Throwable) {
                    try { writer.close() } catch (_: Throwable) {}
                }
                throw e
            }
        }

        fun openNextSegment(seq: Int): Pair<FragmentedMp4Muxer, EncryptedSpoolStore.EncryptedSegmentWriter> {
            val writer = spoolStore.openSegmentWriter(
                userId = spec.userId,
                cameraId = spec.cameraId,
                deviceId = spec.deviceId,
                recordingSessionId = spec.recordingSessionId,
                segmentSequence = seq,
                captureGeneration = spec.captureGeneration
            )
            val muxer = FragmentedMp4Muxer(
                width = spec.width,
                height = spec.height,
                defaultFps = spec.fps,
                byteSink = FragmentedMp4Muxer.ChunkedByteSink { bytes, isFinal ->
                    writer.writePlaintextBytes(bytes, isFinalOfSegment = isFinal)
                }
            )
            cachedSpsPps?.let { muxer.updateCodecConfig(it) }
            activeWriter = writer
            activeMuxer = muxer
            return muxer to writer
        }

        try {
            while (true) {
                var packet: EncodedVideoFramePacket? = null
                var overflowObservedNow = false
                var shouldExit = false

                synchronized(stateLock) {
                    while (queue.isEmpty() && !stopRequested.get()) {
                        stateLock.wait(250L)
                    }
                    if (queue.isNotEmpty()) {
                        packet = queue.removeFirst()
                        queuedBytes = (queuedBytes - packet!!.payload.size.toLong()).coerceAtLeast(0L)
                    } else if (stopRequested.get()) {
                        shouldExit = true
                    }

                    if (queueOverflowSinceLastCut) {
                        overflowObservedNow = true
                        queueOverflowSinceLastCut = false
                    }
                }

                if (overflowObservedNow) {
                    segmentHasDiscontinuity = true
                }

                if (shouldExit) {
                    break
                }

                val pkt = packet ?: continue
                if (pkt.captureGeneration != spec.captureGeneration) {
                    continue
                }

                val activeOwner = activeAuthenticatedUserProvider()
                if (activeOwner != null && activeOwner != spec.userId) {
                    failureErrorCode = "ACCOUNT_SWITCHED"
                    failureErrorMessage = "Account changed while recording"
                    break
                }

                // Detect timestamp backward regression or huge jump (>10s)
                var timestampDiscontinuity = false
                if (lastMuxedPtsUs >= 0L) {
                    if (pkt.presentationTimeUs <= lastMuxedPtsUs ||
                        (pkt.presentationTimeUs - lastMuxedPtsUs) > MAX_PTS_FORWARD_JUMP_US
                    ) {
                        timestampDiscontinuity = true
                        segmentHasDiscontinuity = true
                        try {
                            listener?.onSegmentDiscontinuity(
                                spec.recordingSessionId,
                                nextSegmentSequence,
                                "TIMESTAMP_DISCONTINUITY"
                            )
                        } catch (_: Throwable) {}
                    }
                }

                // Merge incoming SPS/PPS updates cleanly so split CSD-0 / CSD-1 emissions remain complete
                val lockedCfg = synchronized(stateLock) { cachedSpsPps }
                mergedCodecConfig = mergeSpsPpsAnnexB(mergedCodecConfig, lockedCfg)
                pkt.spsPpsConfig?.let { cfg ->
                    mergedCodecConfig = mergeSpsPpsAnnexB(mergedCodecConfig, cfg)
                }

                // Cut current segment cleanly before new IDR keyframe when target duration reached,
                // timestamp discontinuity requires clean resync, or SPS/PPS changed.
                val existingMuxer = activeMuxer
                if (existingMuxer != null) {
                    val startUs = existingMuxer.startPtsUs
                    val segDurationMs = if (startUs != null && pkt.presentationTimeUs >= startUs) {
                        (pkt.presentationTimeUs - startUs) / 1000L
                    } else {
                        0L
                    }
                    val sinceLastIdrMs = if (lastKeyframePtsUs >= 0L && pkt.presentationTimeUs >= lastKeyframePtsUs) {
                        (pkt.presentationTimeUs - lastKeyframePtsUs) / 1000L
                    } else {
                        segDurationMs
                    }

                    val incomingCfg = mergedCodecConfig
                    val cfgChanged = incomingCfg != null && incomingCfg.isNotEmpty() &&
                        segmentConfigFingerprint.isNotEmpty() &&
                        computeConfigFingerprint(incomingCfg) != segmentConfigFingerprint

                    if (pkt.isKeyFrame && (segDurationMs >= policy.targetSegmentDurationMs || cfgChanged || timestampDiscontinuity)) {
                        sealActiveSegment()
                        nextSegmentSequence++
                        segmentHasDiscontinuity = false
                        segmentFrameCount = 0
                        segmentConfigFingerprint = ""
                    } else if (!pkt.isKeyFrame && sinceLastIdrMs >= maxMissingKeyframeToleranceMs) {
                        // Missing keyframe deadlock guard: fail closed instead of growing unbounded unkeyframed segment
                        segmentHasDiscontinuity = true
                        abortActiveSegment(LocalSpoolSegmentStatus.FAILED, deletePartialFile = true)
                        failureErrorCode = "MISSING_KEYFRAME_TIMEOUT"
                        failureErrorMessage = "No H.264 IDR keyframe arrived within ${maxMissingKeyframeToleranceMs}ms"
                        break
                    }
                }

                // Wait until a valid IDR keyframe + SPS/PPS is available before starting a fresh segment
                if (activeMuxer == null) {
                    if (initialKeyframeWaitStartPtsUs < 0L) {
                        initialKeyframeWaitStartPtsUs = pkt.presentationTimeUs
                    }
                    val cfg = mergedCodecConfig ?: cachedSpsPps
                    if (!pkt.isKeyFrame || cfg == null || cfg.isEmpty()) {
                        val waitMs = (pkt.presentationTimeUs - initialKeyframeWaitStartPtsUs).coerceAtLeast(0L) / 1000L
                        if (!pkt.isKeyFrame && waitMs >= maxMissingKeyframeToleranceMs) {
                            failureErrorCode = "MISSING_INITIAL_KEYFRAME_TIMEOUT"
                            failureErrorMessage = "No initial H.264 IDR keyframe arrived within ${maxMissingKeyframeToleranceMs}ms"
                            break
                        }
                        continue
                    }
                    initialKeyframeWaitStartPtsUs = -1L
                    val (muxer, _) = openNextSegment(nextSegmentSequence)
                    muxer.updateCodecConfig(cfg)
                    if (!muxer.hasCodecConfig()) {
                        abortActiveSegment(LocalSpoolSegmentStatus.FAILED, deletePartialFile = true)
                        continue
                    }
                    segmentConfigFingerprint = muxer.currentSpsPpsFingerprint()
                    segmentHasDiscontinuity = overflowObservedNow || timestampDiscontinuity
                    segmentFrameCount = 0
                }

                val currentMuxer = activeMuxer!!
                val wrote = currentMuxer.writeSample(pkt)
                if (wrote) {
                    segmentFrameCount++
                    lastMuxedPtsUs = pkt.presentationTimeUs
                    if (pkt.isKeyFrame) {
                        lastKeyframePtsUs = pkt.presentationTimeUs
                    }
                } else {
                    segmentHasDiscontinuity = true
                }
            }

            if (failureErrorCode == null) {
                // Clean flush / seal trailing segment if interrupted mid-window cleanly on stop
                if (activeMuxer != null) {
                    if (stopReason == "THERMAL_CRITICAL" || stopReason == "MEMORY_PRESSURE" || stopReason == "DATA_SYNC_TIMEOUT") {
                        segmentHasDiscontinuity = true
                    }
                    sealActiveSegment()
                }
            } else {
                abortActiveSegment(LocalSpoolSegmentStatus.FAILED, deletePartialFile = true)
            }
        } catch (e: SpoolStorageExhaustedException) {
            failureErrorCode = e.message ?: "SPOOL_STORAGE_EXHAUSTED"
            failureErrorMessage = "Local spool quota or device free-space floor reached"
            abortActiveSegment(LocalSpoolSegmentStatus.FAILED, deletePartialFile = true)
        } catch (e: InterruptedException) {
            abortActiveSegment(LocalSpoolSegmentStatus.INTERRUPTED, deletePartialFile = false)
        } catch (e: Throwable) {
            failureErrorCode = "RECORDING_MUX_OR_SPOOL_ERROR"
            failureErrorMessage = e.message ?: e.javaClass.simpleName
            abortActiveSegment(LocalSpoolSegmentStatus.FAILED, deletePartialFile = true)
        } finally {
            if (activeMuxer != null || activeWriter != null) {
                abortActiveSegment(LocalSpoolSegmentStatus.INTERRUPTED, deletePartialFile = false)
            }
            val finalSealed = synchronized(stateLock) {
                queue.clear()
                queuedBytes = 0L
                lastErrorCode = failureErrorCode
                state = if (failureErrorCode != null) {
                    LocalRecordingPipelineState.FAILED
                } else {
                    LocalRecordingPipelineState.IDLE
                }
                activeSpec = null
                workerThread = null
                sealedSegments.toList()
            }
            finishedLatch.countDown()

            try {
                if (failureErrorCode != null) {
                    listener?.onRecordingFailed(
                        spec.recordingSessionId,
                        failureErrorCode!!,
                        failureErrorMessage ?: "Recording failure"
                    )
                } else {
                    listener?.onRecordingStopped(
                        spec.recordingSessionId,
                        stopReason ?: "STOPPED",
                        finalSealed
                    )
                }
            } catch (_: Throwable) {}
        }
    }

    private fun computeConfigFingerprint(configBytes: ByteArray): String {
        val temp = FragmentedMp4Muxer(
            width = 1,
            height = 1,
            byteSink = FragmentedMp4Muxer.ChunkedByteSink { _, _ -> }
        )
        temp.updateCodecConfig(configBytes)
        val fp = temp.currentSpsPpsFingerprint()
        temp.close()
        return fp
    }

    /**
     * Merges latest SPS (NAL 7) and PPS (NAL 8) units into a combined Annex-B config blob
     * so separate `csd-0` / `csd-1` emissions never overwrite each other.
     */
    private fun mergeSpsPpsAnnexB(existing: ByteArray?, incoming: ByteArray?): ByteArray? {
        if (incoming == null || incoming.isEmpty()) return existing
        if (existing == null || existing.isEmpty()) return H264NalUtils.convertAvccToAnnexBIfNeeded(incoming).copyOf()

        var sps: ByteArray? = null
        var pps: ByteArray? = null

        fun ingest(bytes: ByteArray) {
            val annexB = H264NalUtils.convertAvccToAnnexBIfNeeded(bytes)
            var i = 0
            var nalStart = -1
            while (i < annexB.size) {
                val scLen = when {
                    i + 3 < annexB.size && annexB[i] == 0.toByte() && annexB[i + 1] == 0.toByte() &&
                        annexB[i + 2] == 0.toByte() && annexB[i + 3] == 1.toByte() -> 4
                    i + 2 < annexB.size && annexB[i] == 0.toByte() && annexB[i + 1] == 0.toByte() &&
                        annexB[i + 2] == 1.toByte() -> 3
                    else -> 0
                }
                if (scLen > 0) {
                    if (nalStart in 0 until i) {
                        val nal = annexB.copyOfRange(nalStart, i)
                        if (nal.isNotEmpty()) {
                            when (nal[0].toInt() and 0x1F) {
                                7 -> sps = nal
                                8 -> pps = nal
                            }
                        }
                    }
                    i += scLen
                    nalStart = i
                } else {
                    i++
                }
            }
            if (nalStart in 0 until annexB.size) {
                val nal = annexB.copyOfRange(nalStart, annexB.size)
                if (nal.isNotEmpty()) {
                    when (nal[0].toInt() and 0x1F) {
                        7 -> sps = nal
                        8 -> pps = nal
                    }
                }
            }
        }

        ingest(existing)
        ingest(incoming)

        val s = sps
        val p = pps
        if (s == null && p == null) return existing
        val sc = byteArrayOf(0x00, 0x00, 0x00, 0x01)
        val out = java.io.ByteArrayOutputStream()
        if (s != null) {
            out.write(sc)
            out.write(s)
        }
        if (p != null) {
            out.write(sc)
            out.write(p)
        }
        return out.toByteArray()
    }
}
