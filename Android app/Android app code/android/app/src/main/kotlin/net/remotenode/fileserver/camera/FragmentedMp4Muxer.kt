package net.remotenode.fileserver.camera

import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.DataOutputStream

/**
 * Pure-Kotlin Video-Only Fragmented MP4 (ISO BMFF `ftyp` + `moov` + `moof` + `mdat`) Streaming Muxer
 * (Phase 24.3).
 *
 * Design & Compatibility Decision (Audited Against API 21+ Minimum SDK):
 * - Android's platform `MediaMuxer` only supports filesystem paths on API 21–25 and requires a seekable
 *   `FileDescriptor` on API 26+, which prevents writing directly through chunked authenticated encryption
 *   sinks without temporary plaintext files.
 * - This muxer streams standards-compliant ISO 14496-12 / 14496-15 fragmented MP4 directly to an injected
 *   [ChunkedByteSink] (typically encrypted chunk-by-chunk in memory before writing disk), leaving zero
 *   plaintext temporary files on flash and keeping in-memory fragment buffering bounded per GOP (~2s).
 * - Strictly video-only (`vide` / `avc1` H.264). Audio tracks are intentionally absent in Phase 24.3.
 */
class FragmentedMp4Muxer(
    private val width: Int,
    private val height: Int,
    private val defaultFps: Int = 20,
    private val maxFramesPerFragment: Int = DEFAULT_MAX_FRAMES_PER_FRAGMENT,
    private val maxFragmentPayloadBytes: Int = DEFAULT_MAX_FRAGMENT_PAYLOAD_BYTES,
    private val byteSink: ChunkedByteSink
) : Closeable {

    companion object {
        const val TIMESCALE_90KHZ = 90_000L
        const val DEFAULT_MAX_FRAMES_PER_FRAGMENT = 60
        const val DEFAULT_MAX_FRAGMENT_PAYLOAD_BYTES = 1_572_864 // 1.5 MiB hard RAM cap per GOP fragment

        private const val SYNC_SAMPLE_FLAGS = 0x02000000
        private const val NON_SYNC_SAMPLE_FLAGS = 0x01010000
    }

    fun interface ChunkedByteSink {
        fun writeBytes(bytes: ByteArray, isFinalChunk: Boolean)
    }

    private data class QueuedMuxSample(
        val avccPayload: ByteArray,
        val decodeTimeTicks: Long,
        val isKeyFrame: Boolean
    )

    private var spsNal: ByteArray? = null
    private var ppsNal: ByteArray? = null
    private var headerWritten = false
    private var closed = false

    private var fragmentSequenceNumber = 1
    private var baseTimestampUs: Long = -1L
    private var lastSampleTicks: Long = -1L
    private val defaultSampleDurationTicks: Int =
        (TIMESCALE_90KHZ / defaultFps.coerceIn(1, 120)).toInt().coerceAtLeast(1)

    private val pendingSamples = ArrayList<QueuedMuxSample>(32)
    private var pendingPayloadBytes = 0

    var totalBytesEmitted: Long = 0L
        private set
    var totalFrameCount: Int = 0
        private set
    var totalKeyframeCount: Int = 0
        private set
    var startPtsUs: Long? = null
        private set
    var endPtsUs: Long? = null
        private set

    fun hasCodecConfig(): Boolean = spsNal != null && ppsNal != null

    fun hasStartedSegment(): Boolean = headerWritten && totalFrameCount > 0

    fun currentSpsPpsFingerprint(): String {
        val s = spsNal
        val p = ppsNal
        if (s == null || p == null) return ""
        return "${s.contentHashCode()}:${p.contentHashCode()}"
    }

    /**
     * Updates cached SPS and PPS NAL units extracted from Annex-B or AVCC codec config buffers.
     */
    fun updateCodecConfig(configBytes: ByteArray) {
        if (closed || configBytes.isEmpty()) return
        val nals = splitNalsToRawWithoutStartCode(configBytes)
        for (nal in nals) {
            if (nal.isEmpty()) continue
            when (nal[0].toInt() and 0x1F) {
                7 -> spsNal = nal
                8 -> ppsNal = nal
            }
        }
    }

    /**
     * Appends one encoded H.264 frame to the active fMP4 segment.
     * Flushes incremental GOP fragments (`moof` + `mdat`) to [byteSink] before buffered bytes
     * exceed [maxFramesPerFragment] or [maxFragmentPayloadBytes].
     */
    fun writeSample(packet: EncodedVideoFramePacket): Boolean {
        if (closed || packet.payload.isEmpty() || packet.presentationTimeUs < 0L) {
            return false
        }

        // Extract inline SPS/PPS if present on codec config or IDR packet
        packet.spsPpsConfig?.let { updateCodecConfig(it) }
        val inputNals = splitNalsToRawWithoutStartCode(packet.payload)
        val mediaNals = ArrayList<ByteArray>(inputNals.size)

        var containsIdrSlice = packet.isKeyFrame
        for (nal in inputNals) {
            if (nal.isEmpty()) continue
            val nalType = nal[0].toInt() and 0x1F
            when (nalType) {
                7 -> spsNal = nal
                8 -> ppsNal = nal
                9 -> { /* Access unit delimiter not required in AVCC mdat */ }
                5 -> {
                    containsIdrSlice = true
                    mediaNals.add(nal)
                }
                else -> mediaNals.add(nal)
            }
        }

        if (mediaNals.isEmpty()) {
            return false
        }

        val sps = spsNal
        val pps = ppsNal
        if (sps == null || pps == null) {
            return false
        }

        // Reject non-IDR initial frames; every playable segment must start on an IDR keyframe
        if (!headerWritten && !containsIdrSlice) {
            return false
        }

        val sampleTicks: Long
        if (!headerWritten) {
            baseTimestampUs = packet.presentationTimeUs
            startPtsUs = packet.presentationTimeUs
            sampleTicks = 0L

            val initBytes = buildFtypAndMoov(width, height, sps, pps)
            emit(initBytes, isFinal = false)
            headerWritten = true
        } else {
            val rawTicks = ((packet.presentationTimeUs - baseTimestampUs) * TIMESCALE_90KHZ) / 1_000_000L
            sampleTicks = if (lastSampleTicks >= 0L && rawTicks <= lastSampleTicks) {
                lastSampleTicks + 1L
            } else {
                rawTicks
            }
        }

        val avccPayload = encodeAvccNals(mediaNals)
        val wouldOverflow = pendingSamples.isNotEmpty() && (
            pendingSamples.size >= maxFramesPerFragment ||
                pendingPayloadBytes + avccPayload.size > maxFragmentPayloadBytes ||
                (containsIdrSlice && pendingSamples.size > 0 && lastSampleTicks >= 0L)
        )

        if (wouldOverflow) {
            flushPendingFragment(nextDecodeTimeTicks = sampleTicks, isFinal = false)
        }

        pendingSamples.add(
            QueuedMuxSample(
                avccPayload = avccPayload,
                decodeTimeTicks = sampleTicks,
                isKeyFrame = containsIdrSlice
            )
        )
        pendingPayloadBytes += avccPayload.size
        lastSampleTicks = sampleTicks
        endPtsUs = packet.presentationTimeUs
        totalFrameCount += 1
        if (containsIdrSlice) {
            totalKeyframeCount += 1
        }
        return true
    }

    /**
     * Finalizes the fMP4 segment, flushing trailing samples with an authenticated terminal chunk marker.
     * Returns true strictly when valid `ftyp + moov` and at least one media sample were written.
     */
    fun finish(): Boolean {
        if (closed) return headerWritten && totalFrameCount > 0
        closed = true
        if (!headerWritten || totalFrameCount == 0) {
            pendingSamples.clear()
            pendingPayloadBytes = 0
            return false
        }
        flushPendingFragment(nextDecodeTimeTicks = null, isFinal = true)
        return true
    }

    override fun close() {
        closed = true
        pendingSamples.clear()
        pendingPayloadBytes = 0
    }

    private fun flushPendingFragment(nextDecodeTimeTicks: Long?, isFinal: Boolean) {
        if (pendingSamples.isEmpty()) {
            if (isFinal) {
                emit(ByteArray(0), isFinal = true)
            }
            return
        }

        val sampleCount = pendingSamples.size
        val baseDecodeTime = pendingSamples[0].decodeTimeTicks
        val durations = IntArray(sampleCount)
        for (i in 0 until sampleCount - 1) {
            val delta = (pendingSamples[i + 1].decodeTimeTicks - pendingSamples[i].decodeTimeTicks).toInt()
            durations[i] = delta.coerceAtLeast(1)
        }
        durations[sampleCount - 1] = if (nextDecodeTimeTicks != null) {
            (nextDecodeTimeTicks - pendingSamples[sampleCount - 1].decodeTimeTicks)
                .toInt()
                .coerceAtLeast(1)
        } else if (sampleCount > 1) {
            durations[sampleCount - 2]
        } else {
            defaultSampleDurationTicks
        }

        val moofBytes = buildMoof(
            seqNumber = fragmentSequenceNumber++,
            baseDecodeTimeTicks = baseDecodeTime,
            samples = pendingSamples,
            durations = durations
        )

        val totalMdatSize = 8 + pendingPayloadBytes
        val combined = ByteArrayOutputStream(moofBytes.size + totalMdatSize)
        val dos = DataOutputStream(combined)
        dos.write(moofBytes)
        dos.writeInt(totalMdatSize)
        dos.writeBytes("mdat")
        for (sample in pendingSamples) {
            dos.write(sample.avccPayload)
        }
        dos.flush()

        pendingSamples.clear()
        pendingPayloadBytes = 0
        emit(combined.toByteArray(), isFinal = isFinal)
    }

    private fun emit(bytes: ByteArray, isFinal: Boolean) {
        totalBytesEmitted += bytes.size
        byteSink.writeBytes(bytes, isFinal)
    }

    private fun buildFtypAndMoov(
        w: Int,
        h: Int,
        sps: ByteArray,
        pps: ByteArray
    ): ByteArray {
        val ftyp = box("ftyp") { dos ->
            dos.writeBytes("iso5")
            dos.writeInt(512)
            dos.writeBytes("iso5")
            dos.writeBytes("iso6")
            dos.writeBytes("mp41")
            dos.writeBytes("avc1")
        }

        val mvhd = fullBox("mvhd", version = 0, flags = 0) { dos ->
            dos.writeInt(0) // creation_time
            dos.writeInt(0) // modification_time
            dos.writeInt(TIMESCALE_90KHZ.toInt())
            dos.writeInt(0) // duration = 0 for fragmented MP4
            dos.writeInt(0x00010000) // rate 1.0
            dos.writeShort(0x0100) // volume 1.0
            dos.writeShort(0) // reserved
            dos.writeLong(0L) // reserved
            writeIdentityMatrix(dos)
            repeat(6) { dos.writeInt(0) } // pre_defined
            dos.writeInt(2) // next_track_ID
        }

        val tkhd = fullBox("tkhd", version = 0, flags = 0x000003) { dos ->
            dos.writeInt(0) // creation_time
            dos.writeInt(0) // modification_time
            dos.writeInt(1) // track_ID
            dos.writeInt(0) // reserved
            dos.writeInt(0) // duration
            dos.writeLong(0L) // reserved
            dos.writeShort(0) // layer
            dos.writeShort(0) // alternate_group
            dos.writeShort(0) // volume (video = 0)
            dos.writeShort(0) // reserved
            writeIdentityMatrix(dos)
            dos.writeInt(w shl 16)
            dos.writeInt(h shl 16)
        }

        val mdhd = fullBox("mdhd", version = 0, flags = 0) { dos ->
            dos.writeInt(0)
            dos.writeInt(0)
            dos.writeInt(TIMESCALE_90KHZ.toInt())
            dos.writeInt(0)
            dos.writeShort(0x55C4) // "und" ISO-639-2 packed language
            dos.writeShort(0)
        }

        val hdlr = fullBox("hdlr", version = 0, flags = 0) { dos ->
            dos.writeInt(0)
            dos.writeBytes("vide")
            dos.writeInt(0)
            dos.writeInt(0)
            dos.writeInt(0)
            dos.write("VideoHandler\u0000".toByteArray(Charsets.US_ASCII))
        }

        val vmhd = fullBox("vmhd", version = 0, flags = 1) { dos ->
            dos.writeShort(0)
            dos.writeShort(0)
            dos.writeShort(0)
            dos.writeShort(0)
        }

        val dref = fullBox("dref", version = 0, flags = 0) { dos ->
            dos.writeInt(1)
            dos.write(fullBox("url ", version = 0, flags = 1) {})
        }
        val dinf = box("dinf") { dos -> dos.write(dref) }

        val avcC = box("avcC") { dos ->
            val profileIdc = if (sps.size > 1) sps[1].toInt() and 0xFF else 0x42
            val constraint = if (sps.size > 2) sps[2].toInt() and 0xFF else 0xE0
            val levelIdc = if (sps.size > 3) sps[3].toInt() and 0xFF else 0x1F
            dos.writeByte(1) // configurationVersion
            dos.writeByte(profileIdc)
            dos.writeByte(constraint)
            dos.writeByte(levelIdc)
            dos.writeByte(0xFF) // 4-byte NAL length prefix (lengthSizeMinusOne = 3)
            dos.writeByte(0xE1) // 1 SPS
            dos.writeShort(sps.size)
            dos.write(sps)
            dos.writeByte(1) // 1 PPS
            dos.writeShort(pps.size)
            dos.write(pps)
        }

        val avc1 = box("avc1") { dos ->
            repeat(6) { dos.writeByte(0) } // reserved
            dos.writeShort(1) // data_reference_index
            dos.writeShort(0) // pre_defined
            dos.writeShort(0) // reserved
            repeat(3) { dos.writeInt(0) } // pre_defined
            dos.writeShort(w)
            dos.writeShort(h)
            dos.writeInt(0x00480000) // horizresolution 72 dpi
            dos.writeInt(0x00480000) // vertresolution 72 dpi
            dos.writeInt(0) // reserved
            dos.writeShort(1) // frame_count
            repeat(32) { dos.writeByte(0) } // compressorname
            dos.writeShort(0x0018) // depth
            dos.writeShort(-1) // pre_defined
            dos.write(avcC)
        }

        val stsd = fullBox("stsd", version = 0, flags = 0) { dos ->
            dos.writeInt(1)
            dos.write(avc1)
        }
        val stts = fullBox("stts", version = 0, flags = 0) { dos -> dos.writeInt(0) }
        val stsc = fullBox("stsc", version = 0, flags = 0) { dos -> dos.writeInt(0) }
        val stsz = fullBox("stsz", version = 0, flags = 0) { dos ->
            dos.writeInt(0)
            dos.writeInt(0)
        }
        val stco = fullBox("stco", version = 0, flags = 0) { dos -> dos.writeInt(0) }

        val stbl = box("stbl") { dos ->
            dos.write(stsd)
            dos.write(stts)
            dos.write(stsc)
            dos.write(stsz)
            dos.write(stco)
        }

        val minf = box("minf") { dos ->
            dos.write(vmhd)
            dos.write(dinf)
            dos.write(stbl)
        }

        val mdia = box("mdia") { dos ->
            dos.write(mdhd)
            dos.write(hdlr)
            dos.write(minf)
        }

        val trak = box("trak") { dos ->
            dos.write(tkhd)
            dos.write(mdia)
        }

        val trex = fullBox("trex", version = 0, flags = 0) { dos ->
            dos.writeInt(1) // track_ID
            dos.writeInt(1) // default_sample_description_index
            dos.writeInt(0)
            dos.writeInt(0)
            dos.writeInt(0)
        }
        val mvex = box("mvex") { dos -> dos.write(trex) }

        val moov = box("moov") { dos ->
            dos.write(mvhd)
            dos.write(trak)
            dos.write(mvex)
        }

        return ByteArray(ftyp.size + moov.size).also { out ->
            System.arraycopy(ftyp, 0, out, 0, ftyp.size)
            System.arraycopy(moov, 0, out, ftyp.size, moov.size)
        }
    }

    private fun buildMoof(
        seqNumber: Int,
        baseDecodeTimeTicks: Long,
        samples: List<QueuedMuxSample>,
        durations: IntArray
    ): ByteArray {
        val mfhd = fullBox("mfhd", version = 0, flags = 0) { dos ->
            dos.writeInt(seqNumber)
        }

        // tfhd flags: 0x020000 = default-base-is-moof
        val tfhd = fullBox("tfhd", version = 0, flags = 0x020000) { dos ->
            dos.writeInt(1)
        }

        val tfdt = fullBox("tfdt", version = 1, flags = 0) { dos ->
            dos.writeLong(baseDecodeTimeTicks)
        }

        // trunSize = 12 (FullBox) + 4 (count) + 4 (data_offset) + 12 * sampleCount
        val trunSize = 20 + (12 * samples.size)
        val trafSize = 8 + tfhd.size + tfdt.size + trunSize
        val moofSize = 8 + mfhd.size + trafSize
        val mdatDataOffset = moofSize + 8

        // trun flags: 0x000701 = data-offset-present | sample-duration | sample-size | sample-flags
        val trun = fullBox("trun", version = 0, flags = 0x000701) { dos ->
            dos.writeInt(samples.size)
            dos.writeInt(mdatDataOffset)
            for (i in samples.indices) {
                dos.writeInt(durations[i])
                dos.writeInt(samples[i].avccPayload.size)
                dos.writeInt(if (samples[i].isKeyFrame) SYNC_SAMPLE_FLAGS else NON_SYNC_SAMPLE_FLAGS)
            }
        }

        val traf = box("traf") { dos ->
            dos.write(tfhd)
            dos.write(tfdt)
            dos.write(trun)
        }

        return box("moof") { dos ->
            dos.write(mfhd)
            dos.write(traf)
        }
    }

    private fun writeIdentityMatrix(dos: DataOutputStream) {
        dos.writeInt(0x00010000)
        dos.writeInt(0)
        dos.writeInt(0)
        dos.writeInt(0)
        dos.writeInt(0x00010000)
        dos.writeInt(0)
        dos.writeInt(0)
        dos.writeInt(0)
        dos.writeInt(0x40000000)
    }

    private inline fun box(type: String, writer: (DataOutputStream) -> Unit): ByteArray {
        val body = ByteArrayOutputStream()
        val dos = DataOutputStream(body)
        writer(dos)
        dos.flush()
        val payload = body.toByteArray()
        val full = ByteArrayOutputStream(8 + payload.size)
        val hdr = DataOutputStream(full)
        hdr.writeInt(8 + payload.size)
        hdr.writeBytes(type)
        hdr.write(payload)
        hdr.flush()
        return full.toByteArray()
    }

    private inline fun fullBox(
        type: String,
        version: Int,
        flags: Int,
        writer: (DataOutputStream) -> Unit
    ): ByteArray {
        return box(type) { dos ->
            val vAndFlags = ((version and 0xFF) shl 24) or (flags and 0x00FFFFFF)
            dos.writeInt(vAndFlags)
            writer(dos)
        }
    }

    private fun splitNalsToRawWithoutStartCode(input: ByteArray): List<ByteArray> {
        val annexB = H264NalUtils.convertAvccToAnnexBIfNeeded(input)
        val nals = ArrayList<ByteArray>(4)
        var i = 0
        var nalStart = -1

        while (i < annexB.size) {
            val scLen = when {
                i + 3 < annexB.size &&
                    annexB[i] == 0.toByte() && annexB[i + 1] == 0.toByte() &&
                    annexB[i + 2] == 0.toByte() && annexB[i + 3] == 1.toByte() -> 4
                i + 2 < annexB.size &&
                    annexB[i] == 0.toByte() && annexB[i + 1] == 0.toByte() &&
                    annexB[i + 2] == 1.toByte() -> 3
                else -> 0
            }

            if (scLen > 0) {
                if (nalStart in 0 until i) {
                    nals.add(annexB.copyOfRange(nalStart, i))
                }
                i += scLen
                nalStart = i
            } else {
                i++
            }
        }

        if (nalStart in 0 until annexB.size) {
            nals.add(annexB.copyOfRange(nalStart, annexB.size))
        }
        return nals
    }

    private fun encodeAvccNals(nals: List<ByteArray>): ByteArray {
        var total = 0
        for (nal in nals) {
            total += 4 + nal.size
        }
        val out = ByteArray(total)
        var pos = 0
        for (nal in nals) {
            val len = nal.size
            out[pos++] = ((len ushr 24) and 0xFF).toByte()
            out[pos++] = ((len ushr 16) and 0xFF).toByte()
            out[pos++] = ((len ushr 8) and 0xFF).toByte()
            out[pos++] = (len and 0xFF).toByte()
            System.arraycopy(nal, 0, out, pos, len)
            pos += len
        }
        return out
    }
}
