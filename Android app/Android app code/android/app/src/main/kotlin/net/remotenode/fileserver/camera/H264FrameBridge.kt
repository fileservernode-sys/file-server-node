package net.remotenode.fileserver.camera

import java.nio.ByteBuffer
import java.util.ArrayDeque

/**
 * Pure Kotlin H.264 Annex-B / AVCC & SPS Profile Utilities (Phase 22.2).
 *
 * Designed for deterministic execution in both Android runtime and JVM unit tests.
 */
object H264NalUtils {
    private val START_CODE_4 = byteArrayOf(0x00, 0x00, 0x00, 0x01)

    fun startsWithAnnexBStartCode(data: ByteArray): Boolean {
        if (data.size >= 4 && data[0] == 0.toByte() && data[1] == 0.toByte() &&
            data[2] == 0.toByte() && data[3] == 1.toByte()
        ) {
            return true
        }
        return data.size >= 3 && data[0] == 0.toByte() && data[1] == 0.toByte() && data[2] == 1.toByte()
    }

    /**
     * Converts 4-byte length-prefixed AVCC access units into Annex-B (`00 00 00 01`) if needed.
     * Leaves data unchanged if already Annex-B formatted.
     */
    fun convertAvccToAnnexBIfNeeded(data: ByteArray): ByteArray {
        if (data.isEmpty() || startsWithAnnexBStartCode(data)) {
            return data
        }
        val out = ArrayList<Byte>(data.size + 16)
        var offset = 0
        while (offset + 4 <= data.size) {
            val len = ((data[offset].toInt() and 0xFF) shl 24) or
                ((data[offset + 1].toInt() and 0xFF) shl 16) or
                ((data[offset + 2].toInt() and 0xFF) shl 8) or
                (data[offset + 3].toInt() and 0xFF)
            offset += 4
            if (len <= 0 || offset + len > data.size) {
                // Not valid 4-byte AVCC; return original bytes defensively without corrupting
                return data
            }
            for (b in START_CODE_4) out.add(b)
            for (i in 0 until len) out.add(data[offset + i])
            offset += len
        }
        return if (offset == data.size && out.isNotEmpty()) out.toByteArray() else data
    }

    /**
     * Extracts 5-bit H.264 NAL unit types (`nal_unit_type = header & 0x1F`) from an Annex-B stream.
     */
    fun extractNalUnitTypes(annexBData: ByteArray): List<Int> {
        val types = mutableListOf<Int>()
        var i = 0
        while (i + 3 < annexBData.size) {
            val scLen = when {
                i + 3 < annexBData.size &&
                    annexBData[i] == 0.toByte() && annexBData[i + 1] == 0.toByte() &&
                    annexBData[i + 2] == 0.toByte() && annexBData[i + 3] == 1.toByte() -> 4
                annexBData[i] == 0.toByte() && annexBData[i + 1] == 0.toByte() &&
                    annexBData[i + 2] == 1.toByte() -> 3
                else -> 0
            }
            if (scLen > 0) {
                val nalIdx = i + scLen
                if (nalIdx < annexBData.size) {
                    types.add(annexBData[nalIdx].toInt() and 0x1F)
                }
                i += scLen + 1
            } else {
                i++
            }
        }
        return types
    }

    /**
     * Parses the 3-byte SPS profile/constraints/level (`profile-level-id`) from Annex-B SPS (NAL type 7).
     * Returns lowercase 6-char hex string (e.g. "42e01f") or null if no valid SPS NAL is present.
     */
    fun extractSpsProfileLevelIdHex(configBytes: ByteArray): String? {
        val annexB = convertAvccToAnnexBIfNeeded(configBytes)
        var i = 0
        while (i + 3 < annexB.size) {
            val scLen = when {
                i + 3 < annexB.size &&
                    annexB[i] == 0.toByte() && annexB[i + 1] == 0.toByte() &&
                    annexB[i + 2] == 0.toByte() && annexB[i + 3] == 1.toByte() -> 4
                annexB[i] == 0.toByte() && annexB[i + 1] == 0.toByte() &&
                    annexB[i + 2] == 1.toByte() -> 3
                else -> 0
            }
            if (scLen > 0) {
                val nalHeaderIdx = i + scLen
                if (nalHeaderIdx + 3 < annexB.size && (annexB[nalHeaderIdx].toInt() and 0x1F) == 7) {
                    val profileIdc = annexB[nalHeaderIdx + 1].toInt() and 0xFF
                    val constraintFlags = annexB[nalHeaderIdx + 2].toInt() and 0xFF
                    val levelIdc = annexB[nalHeaderIdx + 3].toInt() and 0xFF
                    return String.format("%02x%02x%02x", profileIdc, constraintFlags, levelIdc)
                }
                i += scLen + 1
            } else {
                i++
            }
        }
        return null
    }

    /**
     * Verifies whether a parsed `profile-level-id` matches Constrained Baseline (42e0xx) or Baseline (4200xx).
     */
    fun isBrowserCompatibleBaselineProfile(profileLevelIdHex: String?): Boolean {
        val norm = profileLevelIdHex?.trim()?.lowercase() ?: return false
        if (norm.length != 6) return false
        return norm.startsWith("42e0") || norm.startsWith("4200")
    }

    /**
     * Prepends Annex-B SPS/PPS to IDR keyframes cleanly unless SPS/PPS NALs are already present.
     */
    fun composeAccessUnitWithSpsPps(
        spsPpsConfig: ByteArray?,
        payload: ByteArray,
        isKeyFrame: Boolean
    ): ByteArray {
        val normalizedPayload = convertAvccToAnnexBIfNeeded(payload)
        if (!isKeyFrame || spsPpsConfig == null || spsPpsConfig.isEmpty()) {
            return normalizedPayload
        }
        val payloadTypes = extractNalUnitTypes(normalizedPayload)
        if (payloadTypes.contains(7) && payloadTypes.contains(8)) {
            return normalizedPayload
        }
        val normalizedConfig = convertAvccToAnnexBIfNeeded(spsPpsConfig)
        val combined = ByteArray(normalizedConfig.size + normalizedPayload.size)
        System.arraycopy(normalizedConfig, 0, combined, 0, normalizedConfig.size)
        System.arraycopy(normalizedPayload, 0, combined, normalizedConfig.size, normalizedPayload.size)
        return combined
    }
}

/**
 * Immutable H.264 access unit normalized to Annex-B direct memory ownership for WebRTC transport.
 */
data class BufferedH264AccessUnit(
    val captureGeneration: Int,
    val annexBBytes: ByteArray,
    val isKeyFrame: Boolean,
    val presentationTimeNs: Long,
    val containsSpsPps: Boolean
) {
    fun toDirectByteBuffer(): ByteBuffer {
        val buf = ByteBuffer.allocateDirect(annexBBytes.size)
        buf.put(annexBBytes)
        buf.flip()
        return buf
    }
}

/**
 * Bounded single-producer/single-consumer ring buffer for H.264 access units with deterministic
 * backpressure: drops oldest delta frames before dropping keyframes and resets cleanly on generation change.
 */
class BoundedH264FrameQueue(
    private val maxCapacity: Int = DEFAULT_CAPACITY
) {
    companion object {
        const val DEFAULT_CAPACITY = 30
    }

    private val lock = Any()
    private val queue = ArrayDeque<BufferedH264AccessUnit>(maxCapacity)
    private var lastPresentationNs: Long = -1L

    var droppedFrameCount: Long = 0L
        private set

    fun enqueue(packet: EncodedVideoFramePacket): Boolean {
        if (packet.captureGeneration <= 0 || packet.payload.isEmpty() || packet.presentationTimeUs < 0L) {
            return false
        }
        val tsNs = packet.presentationTimeUs * 1000L
        val composed = H264NalUtils.composeAccessUnitWithSpsPps(
            spsPpsConfig = packet.spsPpsConfig,
            payload = packet.payload,
            isKeyFrame = packet.isKeyFrame
        )
        val nalTypes = H264NalUtils.extractNalUnitTypes(composed)
        val unit = BufferedH264AccessUnit(
            captureGeneration = packet.captureGeneration,
            annexBBytes = composed,
            isKeyFrame = packet.isKeyFrame,
            presentationTimeNs = tsNs,
            containsSpsPps = nalTypes.contains(7) && nalTypes.contains(8)
        )

        synchronized(lock) {
            // Ensure monotonic presentation timestamps within the same capture generation
            if (lastPresentationNs >= 0L && unit.presentationTimeNs < lastPresentationNs) {
                droppedFrameCount++
                return false
            }
            lastPresentationNs = unit.presentationTimeNs

            if (queue.size >= maxCapacity) {
                // Prefer evicting the oldest non-keyframe (delta) frame under backpressure
                val firstDelta = queue.firstOrNull { !it.isKeyFrame }
                if (firstDelta != null) {
                    queue.remove(firstDelta)
                } else {
                    queue.removeFirst()
                }
                droppedFrameCount++
            }
            queue.addLast(unit)
            return true
        }
    }

    fun pollNext(expectedGeneration: Int): BufferedH264AccessUnit? {
        synchronized(lock) {
            while (queue.isNotEmpty()) {
                val head = queue.removeFirst()
                if (head.captureGeneration == expectedGeneration) {
                    return head
                }
                droppedFrameCount++
            }
            return null
        }
    }

    fun size(): Int = synchronized(lock) { queue.size }

    fun clear() {
        synchronized(lock) {
            queue.clear()
            lastPresentationNs = -1L
        }
    }
}
