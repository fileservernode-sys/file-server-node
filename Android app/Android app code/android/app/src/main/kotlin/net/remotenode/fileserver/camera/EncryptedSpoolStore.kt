package net.remotenode.fileserver.camera

import android.content.Context
import android.os.StatFs
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.EOFException
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

class SpoolStorageExhaustedException(message: String) : IllegalStateException(message)
class SpoolTamperOrCorruptionException(message: String, cause: Throwable? = null) : SecurityException(message, cause)

data class VerifiedSegmentPass1Digest(
    val plaintextBytes: Long,
    val sha256Hex: String,
    val sha256Base64: String,
    val md5Hex: String,
    val md5Base64: String
)

enum class LocalSpoolSegmentStatus {
    WRITING,
    COMPLETE_ENCRYPTED,
    PARTIAL_DISCONTINUITY,
    INTERRUPTED,
    FAILED,
    KEY_UNAVAILABLE
}

data class RecordingSpoolPolicy(
    val maxSpoolBytes: Long = DEFAULT_MAX_SPOOL_BYTES,
    val minFreeDiskFloorBytes: Long = DEFAULT_MIN_FREE_DISK_FLOOR_BYTES,
    val targetSegmentDurationMs: Long = DEFAULT_TARGET_SEGMENT_DURATION_MS,
    val maxChunkPlaintextBytes: Int = DEFAULT_MAX_CHUNK_PLAINTEXT_BYTES
) {
    companion object {
        const val DEFAULT_MAX_SPOOL_BYTES = 512L * 1024L * 1024L // 512 MiB hard spool budget
        const val DEFAULT_MIN_FREE_DISK_FLOOR_BYTES = 1024L * 1024L * 1024L // 1.0 GiB device free-space safety floor
        const val DEFAULT_TARGET_SEGMENT_DURATION_MS = 10_000L // Provisional configurable default (6s vs 10s open decision)
        const val DEFAULT_MAX_CHUNK_PLAINTEXT_BYTES = 262_144 // 256 KiB bounded AES-GCM chunk ceiling
    }

    init {
        require(maxSpoolBytes > 0L)
        require(minFreeDiskFloorBytes >= 0L)
        require(targetSegmentDurationMs in 2_000L..60_000L)
        require(maxChunkPlaintextBytes in 4_096..1_048_576)
    }
}

data class LocalSpoolSegmentRecord(
    val userIdHash: String,
    val cameraId: String,
    val deviceId: String?,
    val recordingSessionId: String,
    val segmentSequence: Int,
    val captureGeneration: Int,
    val relativeFileName: String,
    val status: LocalSpoolSegmentStatus,
    val startPtsUs: Long?,
    val endPtsUs: Long?,
    val durationMs: Long,
    val frameCount: Int,
    val keyframeCount: Int,
    val droppedFrameCount: Long,
    val plaintextByteCount: Long,
    val encryptedFileBytes: Long,
    val plaintextSha256Hex: String?,
    val hasDiscontinuity: Boolean,
    val createdAtMs: Long,
    val finalizedAtMs: Long?
)

/**
 * App-private AES-256-GCM Chunked Local Spool Engine (Phase 24.3).
 *
 * Root Path Contract:
 *   `<noBackupFilesDir>/camera_rec_spool/<userIdHash>/<cameraId>/`
 *
 * Cryptographic & Integrity Invariants:
 * - Zero plaintext media temp files: every write enters `ZRX1` AES-256-GCM chunks directly in RAM.
 * - Independent chunk authentication: each chunk carries a unique monotonic 64-bit counter + 32-bit random
 *   file salt nonce (96-bit IV), strict AAD (`ZRX1|userIdHash|cameraId|sessionId|segmentSeq|chunkSeq|flags`),
 *   and a 128-bit GCM authentication tag verified in full before any plaintext chunk is returned.
 * - Ephemeral 256-bit segment DEKs wrapped via account-scoped `AndroidKeyStore` (`zdex_rec_spool_<userIdHash>`).
 *   Crash/interruption never resumes writing with an old DEK, eliminating cross-restart nonce reuse.
 * - Enforces spool byte caps and available free-space floor via [availableBytesProvider].
 */
class EncryptedSpoolStore(
    private val noBackupRootDir: File,
    private val keyManager: SpoolKeyManager = SpoolKeyManager(),
    private val policy: RecordingSpoolPolicy = RecordingSpoolPolicy(),
    private val availableBytesProvider: (File) -> Long = { dir ->
        val stat = StatFs(dir.absolutePath)
        stat.availableBytes
    },
    private val random: SecureRandom = SecureRandom(),
    private val clockMs: () -> Long = { System.currentTimeMillis() }
) {
    companion object {
        const val SPOOL_ROOT_DIR_NAME = "camera_rec_spool"
        const val MANIFEST_FILE_NAME = "spool_manifest.enc"
        val MAGIC_ZRX1 = byteArrayOf(0x5A, 0x52, 0x58, 0x31) // "ZRX1"
        const val FORMAT_VERSION: Int = 1

        const val CHUNK_FLAG_DATA: Byte = 0x00
        const val CHUNK_FLAG_FINAL_EOS: Byte = 0x01

        private const val AES_GCM_TRANSFORMATION = "AES/GCM/NoPadding"
        private const val GCM_TAG_BITS = 128
        private const val NONCE_SALT_BYTES = 4
        private const val GCM_IV_BYTES = 12

        private val SAFE_CAMERA_ID_REGEX = Regex("^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$")
        private val SAFE_SESSION_ID_REGEX = Regex("^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$")

        fun fromContext(
            context: Context,
            policy: RecordingSpoolPolicy = RecordingSpoolPolicy(),
            keyManager: SpoolKeyManager = SpoolKeyManager()
        ): EncryptedSpoolStore {
            return EncryptedSpoolStore(
                noBackupRootDir = context.noBackupFilesDir,
                keyManager = keyManager,
                policy = policy
            )
        }

        fun buildChunkAad(
            userIdHash: String,
            cameraId: String,
            recordingSessionId: String,
            segmentSequence: Int,
            chunkSequence: Long,
            chunkFlags: Byte
        ): ByteArray =
            "ZRX1|$userIdHash|$cameraId|$recordingSessionId|$segmentSequence|$chunkSequence|${chunkFlags.toInt() and 0xFF}"
                .toByteArray(StandardCharsets.UTF_8)

        /**
         * Pure-Kotlin RFC 4648 Base64 encoder safe on Android API 21+ and plain JVM unit tests
         * without relying on API-26 `java.util.Base64` or stubbed `android.util.Base64`.
         */
        fun encodeRfc4648Base64(data: ByteArray): String {
            if (data.isEmpty()) return ""
            val alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
            val out = StringBuilder(((data.size + 2) / 3) * 4)
            var i = 0
            while (i < data.size) {
                val b0 = data[i].toInt() and 0xFF
                val hasB1 = i + 1 < data.size
                val hasB2 = i + 2 < data.size
                val b1 = if (hasB1) data[i + 1].toInt() and 0xFF else 0
                val b2 = if (hasB2) data[i + 2].toInt() and 0xFF else 0

                val triplet = (b0 shl 16) or (b1 shl 8) or b2
                out.append(alphabet[(triplet ushr 18) and 0x3F])
                out.append(alphabet[(triplet ushr 12) and 0x3F])
                out.append(if (hasB1) alphabet[(triplet ushr 6) and 0x3F] else '=')
                out.append(if (hasB2) alphabet[triplet and 0x3F] else '=')
                i += 3
            }
            return out.toString()
        }
    }

    private val lock = Any()

    private fun spoolRootDir(): File = File(noBackupRootDir, SPOOL_ROOT_DIR_NAME)

    fun userDirectory(userId: String): File {
        val userHash = SpoolKeyManager.hashUserId(userId)
        return File(spoolRootDir(), userHash)
    }

    fun cameraDirectory(userId: String, cameraId: String): File {
        require(SAFE_CAMERA_ID_REGEX.matches(cameraId)) { "Invalid cameraId for spool path" }
        return File(userDirectory(userId), cameraId)
    }

    private fun cameraDirectoryByHash(userIdHash: String, cameraId: String): File {
        require(SAFE_CAMERA_ID_REGEX.matches(cameraId)) { "Invalid cameraId for spool path" }
        require(userIdHash.matches(Regex("^[a-f0-9]{32,64}$"))) { "Invalid userIdHash" }
        return File(File(spoolRootDir(), userIdHash), cameraId)
    }

    fun totalSpoolBytesUsed(): Long {
        val root = spoolRootDir()
        if (!root.exists()) return 0L
        return root.walkTopDown().filter { it.isFile }.sumOf { it.length() }
    }

    fun canAllocateBytes(bytesNeeded: Long): Pair<Boolean, String?> {
        val root = noBackupRootDir
        if (!root.exists()) root.mkdirs()

        val used = totalSpoolBytesUsed()
        if (used + bytesNeeded > policy.maxSpoolBytes) {
            return false to "LOCAL_SPOOL_QUOTA_EXCEEDED"
        }

        val avail = try {
            availableBytesProvider(root)
        } catch (_: Exception) {
            return false to "DISK_SPACE_UNAVAILABLE"
        }
        if (avail - bytesNeeded < policy.minFreeDiskFloorBytes) {
            return false to "DISK_FREE_SPACE_FLOOR_REACHED"
        }
        return true to null
    }

    /**
     * Opens a write-once encrypted segment writer under `<noBackupFilesDir>/camera_rec_spool/<userIdHash>/<cameraId>/`.
     */
    fun openSegmentWriter(
        userId: String,
        cameraId: String,
        deviceId: String?,
        recordingSessionId: String,
        segmentSequence: Int,
        captureGeneration: Int
    ): EncryptedSegmentWriter {
        require(SAFE_CAMERA_ID_REGEX.matches(cameraId)) { "Invalid cameraId" }
        require(SAFE_SESSION_ID_REGEX.matches(recordingSessionId)) { "Invalid recordingSessionId" }
        require(segmentSequence > 0) { "segmentSequence must be >= 1" }
        require(captureGeneration > 0) { "captureGeneration must be >= 1" }

        val (ok, reason) = canAllocateBytes(4096L)
        if (!ok) {
            throw SpoolStorageExhaustedException(reason ?: "INSUFFICIENT_SPOOL_SPACE")
        }

        val userHash = SpoolKeyManager.hashUserId(userId)
        val camDir = cameraDirectoryByHash(userHash, cameraId).apply { mkdirs() }
        val sessionShort = recordingSessionId.takeLast(12)
        val seqFormatted = "%06d".format(segmentSequence)
        val partName = "seg_${seqFormatted}_${sessionShort}.part.enc"
        val finalName = "seg_${seqFormatted}_${sessionShort}.seg.enc"

        val generatedKey = keyManager.generateAndWrapSegmentDek(
            userIdHash = userHash,
            cameraId = cameraId,
            recordingSessionId = recordingSessionId,
            segmentSequence = segmentSequence
        )

        return try {
            EncryptedSegmentWriter(
                userIdHash = userHash,
                cameraId = cameraId,
                deviceId = deviceId,
                recordingSessionId = recordingSessionId,
                segmentSequence = segmentSequence,
                captureGeneration = captureGeneration,
                cameraDir = camDir,
                partFile = File(camDir, partName),
                finalFile = File(camDir, finalName),
                generatedKey = generatedKey
            )
        } catch (e: Exception) {
            generatedKey.zeroizePlaintext()
            throw e
        }
    }

    /**
     * Resolves a manifest-relative segment filename inside the authenticated owner's camera directory,
     * rejecting directory traversal or cross-camera file references.
     */
    fun resolveSegmentFile(
        activeUserId: String,
        cameraId: String,
        relativeFileName: String
    ): File {
        val userHash = SpoolKeyManager.hashUserId(activeUserId)
        val expectedCameraDir = cameraDirectoryByHash(userHash, cameraId).canonicalFile
        val candidate = File(expectedCameraDir, relativeFileName).canonicalFile
        val expectedPrefix = expectedCameraDir.path + File.separator
        if (!candidate.path.startsWith(expectedPrefix)) {
            throw SpoolTamperOrCorruptionException("Resolved segment path escapes camera spool boundary")
        }
        return candidate
    }

    /**
     * Core bounded-memory ZRX1 chunk verifier.
     * Decrypts and verifies each <=256 KiB AES-256-GCM chunk tag via `doFinal()` BEFORE emitting
     * plaintext bytes to [onVerifiedChunk], enforces strict `chunkSeq` & `fileSalt` nonce binding,
     * requires `FINAL_EOS`, and rejects trailing unauthenticated bytes after `FINAL_EOS`.
     */
    private fun streamVerifiedPlaintextChunks(
        activeUserId: String,
        cameraId: String,
        recordingSessionId: String,
        segmentSequence: Int,
        segmentFile: File,
        onVerifiedChunk: (ByteArray) -> Unit
    ): Long {
        val userHash = SpoolKeyManager.hashUserId(activeUserId)
        val expectedDir = cameraDirectoryByHash(userHash, cameraId).canonicalFile
        val actualFile = segmentFile.canonicalFile
        val expectedPrefix = expectedDir.path + File.separator
        if (!actualFile.path.startsWith(expectedPrefix) || !actualFile.exists()) {
            throw SpoolTamperOrCorruptionException("Segment does not belong to authenticated account/camera directory")
        }

        var totalPlaintextBytes = 0L
        DataInputStream(FileInputStream(actualFile)).use { dis ->
            val magic = ByteArray(4)
            dis.readFully(magic)
            if (!magic.contentEquals(MAGIC_ZRX1)) {
                throw SpoolTamperOrCorruptionException("Invalid ZRX1 spool magic header")
            }

            val version = dis.readUnsignedShort()
            if (version != FORMAT_VERSION) {
                throw SpoolTamperOrCorruptionException("Unsupported ZRX1 format version: $version")
            }
            dis.readUnsignedShort() // headerFlags

            val fileSalt = ByteArray(NONCE_SALT_BYTES)
            dis.readFully(fileSalt)

            val wrappedDekLen = dis.readInt()
            if (wrappedDekLen <= 0 || wrappedDekLen > 4096) {
                throw SpoolTamperOrCorruptionException("Invalid wrapped DEK length: $wrappedDekLen")
            }
            val wrappedDekRaw = ByteArray(wrappedDekLen)
            dis.readFully(wrappedDekRaw)
            val envelope = WrappedKeyEnvelope.decodeBinary(wrappedDekRaw)

            val dek = keyManager.unwrapExistingSegmentDek(
                userIdHash = userHash,
                cameraId = cameraId,
                recordingSessionId = recordingSessionId,
                segmentSequence = segmentSequence,
                wrappedEnvelope = envelope
            )

            try {
                val keySpec = SecretKeySpec(dek, "AES")
                var expectedChunkSeq = 0L
                var sawFinalChunk = false

                while (!sawFinalChunk) {
                    val chunkSeq = try {
                        dis.readLong()
                    } catch (_: EOFException) {
                        throw SpoolTamperOrCorruptionException("Truncated spool file missing FINAL_END_OF_SEGMENT chunk")
                    }

                    if (chunkSeq != expectedChunkSeq) {
                        throw SpoolTamperOrCorruptionException(
                            "Chunk sequence discontinuity: expected $expectedChunkSeq got $chunkSeq"
                        )
                    }

                    val chunkFlags = dis.readByte()
                    if (chunkFlags != CHUNK_FLAG_DATA && chunkFlags != CHUNK_FLAG_FINAL_EOS) {
                        throw SpoolTamperOrCorruptionException("Unknown chunk flag: $chunkFlags")
                    }

                    val nonce = ByteArray(GCM_IV_BYTES)
                    dis.readFully(nonce)
                    // Verify deterministic file salt prefix & chunk counter inside nonce
                    for (i in 0 until NONCE_SALT_BYTES) {
                        if (nonce[i] != fileSalt[i]) {
                            throw SpoolTamperOrCorruptionException("Chunk nonce salt mismatch")
                        }
                    }
                    val expectedCounterNonce = buildChunkNonce(fileSalt, chunkSeq)
                    if (!nonce.contentEquals(expectedCounterNonce)) {
                        throw SpoolTamperOrCorruptionException("Chunk nonce sequence mismatch")
                    }

                    val plaintextLen = dis.readInt()
                    val cipherLen = dis.readInt()
                    if (plaintextLen < 0 || plaintextLen > policy.maxChunkPlaintextBytes || cipherLen != plaintextLen + 16) {
                        throw SpoolTamperOrCorruptionException("Invalid chunk length header")
                    }

                    val ciphertextAndTag = ByteArray(cipherLen)
                    dis.readFully(ciphertextAndTag)

                    val aad = buildChunkAad(
                        userIdHash = userHash,
                        cameraId = cameraId,
                        recordingSessionId = recordingSessionId,
                        segmentSequence = segmentSequence,
                        chunkSequence = chunkSeq,
                        chunkFlags = chunkFlags
                    )

                    val verifiedPlaintext = try {
                        val cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION)
                        cipher.init(Cipher.DECRYPT_MODE, keySpec, GCMParameterSpec(GCM_TAG_BITS, nonce))
                        cipher.updateAAD(aad)
                        // Full tag verification via doFinal BEFORE releasing any plaintext bytes
                        cipher.doFinal(ciphertextAndTag)
                    } catch (e: AEADBadTagException) {
                        throw SpoolTamperOrCorruptionException("GCM authentication tag mismatch on chunk $chunkSeq", e)
                    }

                    try {
                        totalPlaintextBytes += verifiedPlaintext.size.toLong()
                        if (verifiedPlaintext.isNotEmpty()) {
                            onVerifiedChunk(verifiedPlaintext)
                        }
                    } finally {
                        verifiedPlaintext.fill(0)
                    }

                    expectedChunkSeq++
                    if (chunkFlags == CHUNK_FLAG_FINAL_EOS) {
                        sawFinalChunk = true
                    }
                }

                // Ensure zero trailing unauthenticated bytes remain after FINAL_EOS
                if (dis.read() != -1) {
                    throw SpoolTamperOrCorruptionException("Unexpected trailing unauthenticated bytes after FINAL_EOS")
                }
            } finally {
                dek.fill(0)
            }
        }
        return totalPlaintextBytes
    }

    /**
     * Verifies GCM tags chunk-by-chunk and returns authenticated decrypted plaintext ONLY after
     * every chunk tag AND the terminal `CHUNK_FLAG_FINAL_EOS` sentinel validate cleanly.
     */
    fun verifyAndDecryptSegment(
        activeUserId: String,
        cameraId: String,
        recordingSessionId: String,
        segmentSequence: Int,
        segmentFile: File
    ): ByteArray {
        val result = ByteArrayOutputStream()
        streamVerifiedPlaintextChunks(
            activeUserId = activeUserId,
            cameraId = cameraId,
            recordingSessionId = recordingSessionId,
            segmentSequence = segmentSequence,
            segmentFile = segmentFile
        ) { chunk ->
            result.write(chunk)
        }
        return result.toByteArray()
    }

    /**
     * Pass 1 of Two-Pass Bounded-Memory Streaming Decryption (Phase 24.4):
     * Verifies every chunk AEAD tag and `FINAL_EOS` while incrementally hashing plaintext
     * (SHA-256 + MD5) and counting exact plaintext bytes without buffering the segment in heap
     * or writing plaintext to disk.
     */
    fun computeAuthenticatedPass1Digest(
        activeUserId: String,
        cameraId: String,
        recordingSessionId: String,
        segmentSequence: Int,
        segmentFile: File
    ): VerifiedSegmentPass1Digest {
        val sha256 = MessageDigest.getInstance("SHA-256")
        val md5 = MessageDigest.getInstance("MD5")
        val totalBytes = streamVerifiedPlaintextChunks(
            activeUserId = activeUserId,
            cameraId = cameraId,
            recordingSessionId = recordingSessionId,
            segmentSequence = segmentSequence,
            segmentFile = segmentFile
        ) { chunk ->
            sha256.update(chunk)
            md5.update(chunk)
        }
        if (totalBytes <= 0L) {
            throw SpoolTamperOrCorruptionException("Authenticated segment plaintext cannot be empty")
        }
        val shaBytes = sha256.digest()
        val md5Bytes = md5.digest()
        return VerifiedSegmentPass1Digest(
            plaintextBytes = totalBytes,
            sha256Hex = shaBytes.joinToString("") { "%02x".format(it) },
            sha256Base64 = encodeRfc4648Base64(shaBytes),
            md5Hex = md5Bytes.joinToString("") { "%02x".format(it) },
            md5Base64 = encodeRfc4648Base64(md5Bytes)
        )
    }

    /**
     * Pass 2 of Two-Pass Bounded-Memory Streaming Decryption (Phase 24.4):
     * Re-authenticates every ZRX1 chunk from [segmentFile], forwards verified plaintext slices
     * directly to [onVerifiedChunk] (TLS socket stream), and aborts immediately if Pass 2 byte count
     * or SHA-256 digest diverges from [expectedDigest]. Never writes plaintext to disk.
     */
    fun streamAuthenticatedPass2Plaintext(
        activeUserId: String,
        cameraId: String,
        recordingSessionId: String,
        segmentSequence: Int,
        segmentFile: File,
        expectedDigest: VerifiedSegmentPass1Digest,
        onVerifiedChunk: (ByteArray) -> Unit
    ): Long {
        val pass2Sha256 = MessageDigest.getInstance("SHA-256")
        var streamedBytes = 0L
        streamVerifiedPlaintextChunks(
            activeUserId = activeUserId,
            cameraId = cameraId,
            recordingSessionId = recordingSessionId,
            segmentSequence = segmentSequence,
            segmentFile = segmentFile
        ) { chunk ->
            streamedBytes += chunk.size.toLong()
            if (streamedBytes > expectedDigest.plaintextBytes) {
                throw SpoolTamperOrCorruptionException(
                    "Pass 2 decrypted length exceeded Pass 1 digest length (${expectedDigest.plaintextBytes})"
                )
            }
            pass2Sha256.update(chunk)
            onVerifiedChunk(chunk)
        }
        if (streamedBytes != expectedDigest.plaintextBytes) {
            throw SpoolTamperOrCorruptionException(
                "Pass 2 decrypted byte count ($streamedBytes) mismatched Pass 1 (${expectedDigest.plaintextBytes})"
            )
        }
        val pass2ShaHex = pass2Sha256.digest().joinToString("") { "%02x".format(it) }
        if (!pass2ShaHex.equals(expectedDigest.sha256Hex, ignoreCase = true)) {
            throw SpoolTamperOrCorruptionException("Pass 2 SHA-256 digest diverged from Pass 1 digest")
        }
        return streamedBytes
    }

    /**
     * Deletes local encrypted segment file and removes its manifest entry strictly AFTER
     * authoritative Backend FINALIZED confirmation.
     */
    fun markSegmentUploadedAndDeleteLocal(
        activeUserId: String,
        cameraId: String,
        recordingSessionId: String,
        segmentSequence: Int
    ): Boolean {
        synchronized(lock) {
            val userHash = SpoolKeyManager.hashUserId(activeUserId)
            val camDir = cameraDirectoryByHash(userHash, cameraId)
            val manifestFile = File(camDir, MANIFEST_FILE_NAME)
            val records = if (manifestFile.exists()) {
                val raw = keyManager.decryptManifestJson(userHash, cameraId, manifestFile.readBytes())
                parseManifestArray(JSONArray(String(raw, StandardCharsets.UTF_8))).toMutableList()
            } else {
                mutableListOf()
            }

            val removed = records.firstOrNull {
                it.recordingSessionId == recordingSessionId && it.segmentSequence == segmentSequence
            }
            if (removed != null) {
                try {
                    val segFile = resolveSegmentFile(activeUserId, cameraId, removed.relativeFileName)
                    if (segFile.exists()) {
                        segFile.delete()
                    }
                    val parent = segFile.parentFile
                    if (parent != null && parent.isDirectory && (parent.listFiles()?.isEmpty() == true)) {
                        parent.delete()
                    }
                } catch (_: Exception) {
                    // Best-effort file cleanup; manifest update proceeds so finalized segment is not re-uploaded
                }
                records.removeAll {
                    it.recordingSessionId == recordingSessionId && it.segmentSequence == segmentSequence
                }
                saveCameraManifestLocked(userHash, cameraId, records)
                return true
            }
            return false
        }
    }

    /**
     * Marks a locally sealed segment as terminal (e.g. FAILED / KEY_UNAVAILABLE on AEAD tamper)
     * so tampered or permanently unreadable files do not enter an infinite upload retry loop.
     */
    fun markSegmentTerminalStatus(
        record: LocalSpoolSegmentRecord,
        newStatus: LocalSpoolSegmentStatus
    ) {
        upsertSegmentRecord(record.copy(status = newStatus))
    }

    /**
     * Reads authenticated segment metadata strictly for the currently signed-in owner and camera.
     * Fails closed (returns empty list / marks KEY_UNAVAILABLE) if the account key is missing.
     */
    fun listCameraSegments(activeUserId: String, cameraId: String): List<LocalSpoolSegmentRecord> {
        synchronized(lock) {
            val userHash = SpoolKeyManager.hashUserId(activeUserId)
            val camDir = cameraDirectoryByHash(userHash, cameraId)
            val manifestFile = File(camDir, MANIFEST_FILE_NAME)
            if (!manifestFile.exists()) return emptyList()

            val encryptedBlob = manifestFile.readBytes()
            val decrypted = keyManager.decryptManifestJson(userHash, cameraId, encryptedBlob)
            val arr = JSONArray(String(decrypted, StandardCharsets.UTF_8))
            return parseManifestArray(arr)
        }
    }

    /**
     * Recovers pending local spool state for the currently authenticated user after process restart/reboot.
     * Interrupted `.part.enc` files without authenticated EOF are NEVER promoted to COMPLETE_ENCRYPTED;
     * they are cleaned up or marked INTERRUPTED safely. Other users' directories are NEVER exposed.
     */
    fun recoverOnStartup(activeUserId: String, boundCameraIds: Set<String>): Map<String, List<LocalSpoolSegmentRecord>> {
        synchronized(lock) {
            val userHash = SpoolKeyManager.hashUserId(activeUserId)
            val userDir = File(spoolRootDir(), userHash)
            if (!userDir.exists()) return emptyMap()

            val recoveredByCamera = LinkedHashMap<String, List<LocalSpoolSegmentRecord>>()
            for (cameraId in boundCameraIds) {
                if (!SAFE_CAMERA_ID_REGEX.matches(cameraId)) continue
                val camDir = File(userDir, cameraId)
                if (!camDir.exists() || !camDir.isDirectory) continue

                val existingRecords = try {
                    listCameraSegments(activeUserId, cameraId).toMutableList()
                } catch (_: UnrecoverableSpoolKeyException) {
                    emptyList<LocalSpoolSegmentRecord>().toMutableList()
                } catch (_: Exception) {
                    emptyList<LocalSpoolSegmentRecord>().toMutableList()
                }

                // Clean or mark any dangling `.part.enc` or `.tmp` files from an ungraceful process termination
                val files = camDir.listFiles() ?: emptyArray()
                var manifestModified = false
                for (f in files) {
                    if (f.name.endsWith(".tmp")) {
                        f.delete()
                    } else if (f.name.endsWith(".part.enc")) {
                        // Interrupted partial write: NEVER rename to .seg.enc (complete); record or prune safely
                        val matchingIdx = existingRecords.indexOfFirst { it.relativeFileName == f.name }
                        if (matchingIdx >= 0) {
                            val existing = existingRecords[matchingIdx]
                            if (existing.status == LocalSpoolSegmentStatus.WRITING) {
                                existingRecords[matchingIdx] = existing.copy(
                                    status = LocalSpoolSegmentStatus.INTERRUPTED,
                                    encryptedFileBytes = f.length()
                                )
                                manifestModified = true
                            }
                        } else {
                            // Unregistered crash temp fragment with no manifest record -> safe cleanup
                            f.delete()
                        }
                    }
                }

                if (manifestModified) {
                    saveCameraManifestLocked(userHash, cameraId, existingRecords)
                }
                recoveredByCamera[cameraId] = existingRecords
            }
            return recoveredByCamera
        }
    }

    /**
     * Deletes all encrypted spool files and manifest for [cameraId] owned by [userId],
     * leaving sibling cameras on the same account completely intact.
     * Deletes the account AndroidKeyStore alias ONLY when zero camera spool directories remain under [userId].
     */
    fun purgeCameraSpool(userId: String, cameraId: String) {
        synchronized(lock) {
            val userHash = SpoolKeyManager.hashUserId(userId)
            val userDir = File(spoolRootDir(), userHash)
            val camDir = cameraDirectoryByHash(userHash, cameraId)
            if (camDir.exists()) {
                camDir.deleteRecursively()
            }

            val remainingCameras = userDir.listFiles()?.any {
                it.isDirectory && (it.listFiles()?.isNotEmpty() == true)
            } ?: false

            if (!remainingCameras) {
                if (userDir.exists()) {
                    userDir.deleteRecursively()
                }
                keyManager.invalidateAccountSpoolKeyByHash(userHash)
            }
        }
    }

    /**
     * Unconditionally purges ALL spool data for [userId] across all cameras and invalidates the
     * AndroidKeyStore alias (used on device unlinking or cross-account re-enrollment).
     */
    fun purgeAccountSpoolAndInvalidateKey(userId: String) {
        synchronized(lock) {
            val userHash = SpoolKeyManager.hashUserId(userId)
            val userDir = File(spoolRootDir(), userHash)
            if (userDir.exists()) {
                userDir.deleteRecursively()
            }
            keyManager.invalidateAccountSpoolKeyByHash(userHash)
        }
    }

    private fun upsertSegmentRecord(record: LocalSpoolSegmentRecord) {
        synchronized(lock) {
            val camDir = cameraDirectoryByHash(record.userIdHash, record.cameraId).apply { mkdirs() }
            val manifestFile = File(camDir, MANIFEST_FILE_NAME)
            val list = if (manifestFile.exists()) {
                try {
                    val raw = keyManager.decryptManifestJson(
                        record.userIdHash,
                        record.cameraId,
                        manifestFile.readBytes()
                    )
                    parseManifestArray(JSONArray(String(raw, StandardCharsets.UTF_8))).toMutableList()
                } catch (_: Exception) {
                    mutableListOf()
                }
            } else {
                mutableListOf()
            }

            val idx = list.indexOfFirst {
                it.recordingSessionId == record.recordingSessionId &&
                    it.segmentSequence == record.segmentSequence
            }
            if (idx >= 0) {
                list[idx] = record
            } else {
                list.add(record)
            }
            saveCameraManifestLocked(record.userIdHash, record.cameraId, list)
        }
    }

    private fun saveCameraManifestLocked(
        userIdHash: String,
        cameraId: String,
        records: List<LocalSpoolSegmentRecord>
    ) {
        val camDir = cameraDirectoryByHash(userIdHash, cameraId).apply { mkdirs() }
        val targetFile = File(camDir, MANIFEST_FILE_NAME)
        val tmpFile = File(camDir, "$MANIFEST_FILE_NAME.tmp")

        val arr = JSONArray()
        for (rec in records) {
            arr.put(
                JSONObject().apply {
                    put("userIdHash", rec.userIdHash)
                    put("cameraId", rec.cameraId)
                    put("deviceId", rec.deviceId)
                    put("recordingSessionId", rec.recordingSessionId)
                    put("segmentSequence", rec.segmentSequence)
                    put("captureGeneration", rec.captureGeneration)
                    put("relativeFileName", rec.relativeFileName)
                    put("status", rec.status.name)
                    put("startPtsUs", rec.startPtsUs)
                    put("endPtsUs", rec.endPtsUs)
                    put("durationMs", rec.durationMs)
                    put("frameCount", rec.frameCount)
                    put("keyframeCount", rec.keyframeCount)
                    put("droppedFrameCount", rec.droppedFrameCount)
                    put("plaintextByteCount", rec.plaintextByteCount)
                    put("encryptedFileBytes", rec.encryptedFileBytes)
                    put("plaintextSha256Hex", rec.plaintextSha256Hex)
                    put("hasDiscontinuity", rec.hasDiscontinuity)
                    put("createdAtMs", rec.createdAtMs)
                    put("finalizedAtMs", rec.finalizedAtMs)
                }
            )
        }

        val encryptedBytes = keyManager.encryptManifestJson(
            userIdHash = userIdHash,
            cameraId = cameraId,
            jsonBytes = arr.toString().toByteArray(StandardCharsets.UTF_8)
        )

        try {
            FileOutputStream(tmpFile).use { fos ->
                fos.write(encryptedBytes)
                fos.fd.sync()
            }
            if (targetFile.exists()) {
                targetFile.delete()
            }
            if (!tmpFile.renameTo(targetFile)) {
                tmpFile.copyTo(targetFile, overwrite = true)
                tmpFile.delete()
            }
        } catch (e: Exception) {
            tmpFile.delete()
            throw e
        }
    }

    private fun parseManifestArray(arr: JSONArray): List<LocalSpoolSegmentRecord> {
        val out = ArrayList<LocalSpoolSegmentRecord>(arr.length())
        for (i in 0 until arr.length()) {
            val o = arr.getJSONObject(i)
            out.add(
                LocalSpoolSegmentRecord(
                    userIdHash = o.getString("userIdHash"),
                    cameraId = o.getString("cameraId"),
                    deviceId = if (o.isNull("deviceId")) null else o.optString("deviceId"),
                    recordingSessionId = o.getString("recordingSessionId"),
                    segmentSequence = o.getInt("segmentSequence"),
                    captureGeneration = o.getInt("captureGeneration"),
                    relativeFileName = o.getString("relativeFileName"),
                    status = LocalSpoolSegmentStatus.valueOf(o.getString("status")),
                    startPtsUs = if (o.isNull("startPtsUs")) null else o.getLong("startPtsUs"),
                    endPtsUs = if (o.isNull("endPtsUs")) null else o.getLong("endPtsUs"),
                    durationMs = o.getLong("durationMs"),
                    frameCount = o.getInt("frameCount"),
                    keyframeCount = o.getInt("keyframeCount"),
                    droppedFrameCount = o.getLong("droppedFrameCount"),
                    plaintextByteCount = o.getLong("plaintextByteCount"),
                    encryptedFileBytes = o.getLong("encryptedFileBytes"),
                    plaintextSha256Hex = if (o.isNull("plaintextSha256Hex")) null else o.optString("plaintextSha256Hex"),
                    hasDiscontinuity = o.optBoolean("hasDiscontinuity", false),
                    createdAtMs = o.getLong("createdAtMs"),
                    finalizedAtMs = if (o.isNull("finalizedAtMs")) null else o.getLong("finalizedAtMs")
                )
            )
        }
        return out
    }

    private fun buildChunkNonce(fileSalt: ByteArray, chunkSeq: Long): ByteArray {
        val iv = ByteArray(GCM_IV_BYTES)
        System.arraycopy(fileSalt, 0, iv, 0, NONCE_SALT_BYTES)
        var v = chunkSeq
        for (idx in GCM_IV_BYTES - 1 downTo NONCE_SALT_BYTES) {
            iv[idx] = (v and 0xFFL).toByte()
            v = v ushr 8
        }
        return iv
    }

    inner class EncryptedSegmentWriter internal constructor(
        private val userIdHash: String,
        private val cameraId: String,
        private val deviceId: String?,
        private val recordingSessionId: String,
        private val segmentSequence: Int,
        private val captureGeneration: Int,
        private val cameraDir: File,
        private val partFile: File,
        private val finalFile: File,
        private val generatedKey: SpoolKeyManager.GeneratedSegmentKey
    ) : Closeable {

        private val fileSalt = ByteArray(NONCE_SALT_BYTES).also { random.nextBytes(it) }
        private val secretKeySpec = SecretKeySpec(generatedKey.plaintextDek, "AES")
        private val sha256 = MessageDigest.getInstance("SHA-256")
        private val createdAtMs = clockMs()
        private var fos: FileOutputStream? = null
        private var dos: DataOutputStream? = null
        private var chunkSequence = 0L
        private var plaintextByteCount = 0L
        private var closed = false
        private var finalizedEosWritten = false

        init {
            val wrappedBytes = generatedKey.wrappedEnvelope.encodeBinary()
            val stream = FileOutputStream(partFile)
            val dataOut = DataOutputStream(stream)
            dataOut.write(MAGIC_ZRX1)
            dataOut.writeShort(FORMAT_VERSION)
            dataOut.writeShort(0) // reserved flags
            dataOut.write(fileSalt)
            dataOut.writeInt(wrappedBytes.size)
            dataOut.write(wrappedBytes)
            dataOut.flush()
            fos = stream
            dos = dataOut

            upsertSegmentRecord(
                LocalSpoolSegmentRecord(
                    userIdHash = userIdHash,
                    cameraId = cameraId,
                    deviceId = deviceId,
                    recordingSessionId = recordingSessionId,
                    segmentSequence = segmentSequence,
                    captureGeneration = captureGeneration,
                    relativeFileName = partFile.name,
                    status = LocalSpoolSegmentStatus.WRITING,
                    startPtsUs = null,
                    endPtsUs = null,
                    durationMs = 0L,
                    frameCount = 0,
                    keyframeCount = 0,
                    droppedFrameCount = 0L,
                    plaintextByteCount = 0L,
                    encryptedFileBytes = partFile.length(),
                    plaintextSha256Hex = null,
                    hasDiscontinuity = false,
                    createdAtMs = createdAtMs,
                    finalizedAtMs = null
                )
            )
        }

        fun writePlaintextBytes(plaintext: ByteArray, isFinalOfSegment: Boolean) {
            if (closed || finalizedEosWritten) {
                throw IllegalStateException("EncryptedSegmentWriter already closed or finalized")
            }

            if (plaintext.isEmpty() && !isFinalOfSegment) return

            val maxChunk = policy.maxChunkPlaintextBytes
            val (ok, reason) = canAllocateBytes(plaintext.size.toLong() + 64L)
            if (!ok) {
                throw SpoolStorageExhaustedException(reason ?: "SPOOL_SPACE_EXHAUSTED")
            }

            if (plaintext.isEmpty() && isFinalOfSegment) {
                writeAuthenticatedSubChunk(ByteArray(0), CHUNK_FLAG_FINAL_EOS)
                finalizedEosWritten = true
                return
            }

            var offset = 0
            while (offset < plaintext.size) {
                val end = minOf(plaintext.size, offset + maxChunk)
                val slice = plaintext.copyOfRange(offset, end)
                val isLastSlice = (end == plaintext.size)
                val flags = if (isFinalOfSegment && isLastSlice) CHUNK_FLAG_FINAL_EOS else CHUNK_FLAG_DATA
                writeAuthenticatedSubChunk(slice, flags)
                offset = end
            }
            if (isFinalOfSegment) {
                finalizedEosWritten = true
            }
        }

        private fun writeAuthenticatedSubChunk(subPlaintext: ByteArray, flags: Byte) {
            val out = dos ?: throw IllegalStateException("Spool stream is closed")
            val seq = chunkSequence++
            val nonce = buildChunkNonce(fileSalt, seq)
            val aad = buildChunkAad(
                userIdHash = userIdHash,
                cameraId = cameraId,
                recordingSessionId = recordingSessionId,
                segmentSequence = segmentSequence,
                chunkSequence = seq,
                chunkFlags = flags
            )

            val cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION)
            cipher.init(Cipher.ENCRYPT_MODE, secretKeySpec, GCMParameterSpec(GCM_TAG_BITS, nonce))
            cipher.updateAAD(aad)
            val ciphertextAndTag = cipher.doFinal(subPlaintext)

            out.writeLong(seq)
            out.writeByte(flags.toInt())
            out.write(nonce)
            out.writeInt(subPlaintext.size)
            out.writeInt(ciphertextAndTag.size)
            out.write(ciphertextAndTag)
            out.flush()

            sha256.update(subPlaintext)
            plaintextByteCount += subPlaintext.size
        }

        fun seal(
            startPtsUs: Long?,
            endPtsUs: Long?,
            durationMs: Long,
            frameCount: Int,
            keyframeCount: Int,
            droppedFrameCount: Long,
            hasDiscontinuity: Boolean
        ): LocalSpoolSegmentRecord {
            if (closed) throw IllegalStateException("Writer already closed")
            if (!finalizedEosWritten) {
                writePlaintextBytes(ByteArray(0), isFinalOfSegment = true)
            }

            closeStreamsOnly(syncDisk = true)

            val status = if (hasDiscontinuity) {
                LocalSpoolSegmentStatus.PARTIAL_DISCONTINUITY
            } else {
                LocalSpoolSegmentStatus.COMPLETE_ENCRYPTED
            }

            if (finalFile.exists()) {
                finalFile.delete()
            }
            if (!partFile.renameTo(finalFile)) {
                partFile.copyTo(finalFile, overwrite = true)
                partFile.delete()
            }

            val shaHex = sha256.digest().joinToString("") { "%02x".format(it) }
            val record = LocalSpoolSegmentRecord(
                userIdHash = userIdHash,
                cameraId = cameraId,
                deviceId = deviceId,
                recordingSessionId = recordingSessionId,
                segmentSequence = segmentSequence,
                captureGeneration = captureGeneration,
                relativeFileName = finalFile.name,
                status = status,
                startPtsUs = startPtsUs,
                endPtsUs = endPtsUs,
                durationMs = durationMs,
                frameCount = frameCount,
                keyframeCount = keyframeCount,
                droppedFrameCount = droppedFrameCount,
                plaintextByteCount = plaintextByteCount,
                encryptedFileBytes = finalFile.length(),
                plaintextSha256Hex = shaHex,
                hasDiscontinuity = hasDiscontinuity,
                createdAtMs = createdAtMs,
                finalizedAtMs = clockMs()
            )
            upsertSegmentRecord(record)
            return record
        }

        fun abortAndMark(
            terminalStatus: LocalSpoolSegmentStatus,
            startPtsUs: Long?,
            endPtsUs: Long?,
            durationMs: Long,
            frameCount: Int,
            keyframeCount: Int,
            droppedFrameCount: Long,
            deletePartialFile: Boolean
        ): LocalSpoolSegmentRecord {
            closeStreamsOnly(syncDisk = false)
            if (deletePartialFile && partFile.exists()) {
                partFile.delete()
            }
            val record = LocalSpoolSegmentRecord(
                userIdHash = userIdHash,
                cameraId = cameraId,
                deviceId = deviceId,
                recordingSessionId = recordingSessionId,
                segmentSequence = segmentSequence,
                captureGeneration = captureGeneration,
                relativeFileName = partFile.name,
                status = terminalStatus,
                startPtsUs = startPtsUs,
                endPtsUs = endPtsUs,
                durationMs = durationMs,
                frameCount = frameCount,
                keyframeCount = keyframeCount,
                droppedFrameCount = droppedFrameCount,
                plaintextByteCount = plaintextByteCount,
                encryptedFileBytes = if (partFile.exists()) partFile.length() else 0L,
                plaintextSha256Hex = null,
                hasDiscontinuity = true,
                createdAtMs = createdAtMs,
                finalizedAtMs = null
            )
            upsertSegmentRecord(record)
            return record
        }

        private fun closeStreamsOnly(syncDisk: Boolean) {
            if (closed) return
            closed = true
            try {
                dos?.flush()
                if (syncDisk) {
                    try { fos?.fd?.sync() } catch (_: Exception) {}
                }
            } catch (_: Exception) {}
            try { dos?.close() } catch (_: Exception) {}
            try { fos?.close() } catch (_: Exception) {}
            dos = null
            fos = null
            generatedKey.zeroizePlaintext()
        }

        override fun close() {
            closeStreamsOnly(syncDisk = false)
        }
    }
}
