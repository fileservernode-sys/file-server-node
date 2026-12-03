package net.remotenode.fileserver.camera

import android.util.Log
import java.util.concurrent.CopyOnWriteArrayList

/**
 * CompositeEncodedVideoSink — Non-blocking multi-consumer H.264 encoded frame dispatcher (Phase 24.3).
 *
 * Isolates independent downstream consumers (e.g. Live WebRTC [CameraMediaSessionCoordinator]
 * and Local Recording [LocalRecordingPipeline]) fed by the single Camera2/MediaCodec encoder:
 * - Preserves zero duplicate Camera2 capture sessions and zero duplicate MediaCodec instances.
 * - Defensively clones byte arrays (`spsPpsConfig` and `payload`) per consumer so one consumer
 *   cannot mutate or alias arrays observed by another.
 * - Wraps each downstream delivery in an isolated try-catch block so a slow or failing sink
 *   never throws back into MediaCodec callbacks or disrupts sibling consumers.
 */
class CompositeEncodedVideoSink : EncodedVideoSink {

    companion object {
        private const val TAG = "CompositeVideoSink"
    }

    private val lock = Any()
    private val sinks = CopyOnWriteArrayList<EncodedVideoSink>()

    @Volatile
    private var latestGeneration: Int = 0

    @Volatile
    private var latestSpsPpsConfig: ByteArray? = null

    fun addSink(sink: EncodedVideoSink): Boolean {
        val added: Boolean
        val cachedGen: Int
        val cachedConfig: ByteArray?

        synchronized(lock) {
            if (sinks.any { it === sink }) {
                added = false
            } else {
                sinks.add(sink)
                added = true
            }
            cachedGen = latestGeneration
            cachedConfig = latestSpsPpsConfig?.copyOf()
        }

        if (added && cachedGen > 0 && cachedConfig != null && cachedConfig.isNotEmpty()) {
            try {
                sink.onSpsPpsConfig(cachedGen, cachedConfig)
            } catch (e: Throwable) {
                Log.w(TAG, "Non-fatal exception replaying cached SPS/PPS to newly attached sink: ${e.message}")
            }
        }
        return added
    }

    fun removeSink(sink: EncodedVideoSink): Boolean {
        synchronized(lock) {
            return sinks.removeAll { it === sink }
        }
    }

    fun clear() {
        synchronized(lock) {
            sinks.clear()
            latestGeneration = 0
            latestSpsPpsConfig = null
        }
    }

    fun sinkCount(): Int = sinks.size

    fun containsSink(sink: EncodedVideoSink): Boolean = sinks.any { it === sink }

    override fun onSpsPpsConfig(captureGeneration: Int, spsPpsData: ByteArray) {
        if (captureGeneration <= 0 || spsPpsData.isEmpty()) return
        val masterCopy = spsPpsData.copyOf()

        synchronized(lock) {
            if (captureGeneration >= latestGeneration) {
                latestGeneration = captureGeneration
                latestSpsPpsConfig = masterCopy
            }
        }

        for (sink in sinks) {
            try {
                sink.onSpsPpsConfig(captureGeneration, masterCopy.copyOf())
            } catch (e: Throwable) {
                Log.w(TAG, "Non-fatal sink SPS/PPS delivery failure: ${e.message}")
            }
        }
    }

    override fun onEncodedVideoFrame(packet: EncodedVideoFramePacket) {
        if (packet.captureGeneration <= 0 || packet.payload.isEmpty() || packet.presentationTimeUs < 0L) {
            return
        }

        val currentSinks = sinks.toTypedArray()
        if (currentSinks.isEmpty()) return

        for (sink in currentSinks) {
            try {
                val isolatedPacket = EncodedVideoFramePacket(
                    captureGeneration = packet.captureGeneration,
                    spsPpsConfig = packet.spsPpsConfig?.copyOf(),
                    payload = packet.payload.copyOf(),
                    isKeyFrame = packet.isKeyFrame,
                    presentationTimeUs = packet.presentationTimeUs
                )
                sink.onEncodedVideoFrame(isolatedPacket)
            } catch (e: Throwable) {
                Log.w(TAG, "Non-fatal sink frame delivery failure: ${e.message}")
            }
        }
    }

    override fun onCaptureGenerationInvalidated(captureGeneration: Int, reason: String) {
        synchronized(lock) {
            if (latestGeneration == captureGeneration || captureGeneration <= 0) {
                latestGeneration = 0
                latestSpsPpsConfig = null
            }
        }

        for (sink in sinks) {
            try {
                sink.onCaptureGenerationInvalidated(captureGeneration, reason)
            } catch (e: Throwable) {
                Log.w(TAG, "Non-fatal sink invalidation failure: ${e.message}")
            }
        }
    }
}
