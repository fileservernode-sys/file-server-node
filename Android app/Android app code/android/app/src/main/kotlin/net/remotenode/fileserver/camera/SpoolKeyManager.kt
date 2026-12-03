package net.remotenode.fileserver.camera

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.nio.charset.StandardCharsets
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Thrown when an expected account-scoped spool key is missing or permanently invalidated.
 * Callers MUST fail closed and NEVER silently recreate missing keys to fake recoverability.
 */
class UnrecoverableSpoolKeyException(
    message: String,
    cause: Throwable? = null
) : IllegalStateException(message, cause)

data class WrappedKeyEnvelope(
    val alias: String,
    val iv: ByteArray,
    val ciphertextAndTag: ByteArray
) {
    fun encodeBinary(): ByteArray {
        val aliasBytes = alias.toByteArray(StandardCharsets.UTF_8)
        val out = ByteArray(4 + aliasBytes.size + 4 + iv.size + 4 + ciphertextAndTag.size)
        var pos = 0
        pos = writeInt(out, pos, aliasBytes.size)
        System.arraycopy(aliasBytes, 0, out, pos, aliasBytes.size); pos += aliasBytes.size
        pos = writeInt(out, pos, iv.size)
        System.arraycopy(iv, 0, out, pos, iv.size); pos += iv.size
        pos = writeInt(out, pos, ciphertextAndTag.size)
        System.arraycopy(ciphertextAndTag, 0, out, pos, ciphertextAndTag.size)
        return out
    }

    companion object {
        fun decodeBinary(raw: ByteArray): WrappedKeyEnvelope {
            var pos = 0
            fun readInt(): Int {
                if (pos + 4 > raw.size) throw IllegalArgumentException("Truncated wrapped DEK envelope")
                val v = ((raw[pos].toInt() and 0xFF) shl 24) or
                    ((raw[pos + 1].toInt() and 0xFF) shl 16) or
                    ((raw[pos + 2].toInt() and 0xFF) shl 8) or
                    (raw[pos + 3].toInt() and 0xFF)
                pos += 4
                return v
            }
            val aliasLen = readInt()
            if (aliasLen <= 0 || aliasLen > 512 || pos + aliasLen > raw.size) {
                throw IllegalArgumentException("Invalid key alias length in wrapped DEK envelope")
            }
            val alias = String(raw, pos, aliasLen, StandardCharsets.UTF_8)
            pos += aliasLen

            val ivLen = readInt()
            if (ivLen != 12 || pos + ivLen > raw.size) {
                throw IllegalArgumentException("Invalid IV length in wrapped DEK envelope")
            }
            val iv = raw.copyOfRange(pos, pos + ivLen)
            pos += ivLen

            val ctLen = readInt()
            if (ctLen <= 16 || pos + ctLen != raw.size) {
                throw IllegalArgumentException("Invalid ciphertext length in wrapped DEK envelope")
            }
            val ct = raw.copyOfRange(pos, pos + ctLen)
            return WrappedKeyEnvelope(alias = alias, iv = iv, ciphertextAndTag = ct)
        }

        private fun writeInt(buf: ByteArray, offset: Int, value: Int): Int {
            buf[offset] = ((value ushr 24) and 0xFF).toByte()
            buf[offset + 1] = ((value ushr 16) and 0xFF).toByte()
            buf[offset + 2] = ((value ushr 8) and 0xFF).toByte()
            buf[offset + 3] = (value and 0xFF).toByte()
            return offset + 4
        }
    }
}

/**
 * Seam for wrapping and unwrapping per-segment ephemeral DEKs via AndroidKeyStore
 * (or an in-memory software AES-256-GCM implementation in pure-JVM tests).
 */
interface SpoolMasterKeyProvider {
    fun wrapWithOrCreateAlias(alias: String, plaintext: ByteArray, aad: ByteArray): WrappedKeyEnvelope
    fun unwrapWithExistingAlias(envelope: WrappedKeyEnvelope, expectedAlias: String, aad: ByteArray): ByteArray
    fun hasAlias(alias: String): Boolean
    fun deleteAlias(alias: String): Boolean
}

/**
 * Production AndroidKeyStore provider using AES-256-GCM with randomized encryption enforced.
 *
 * Security Invariants:
 * - `wrapWithOrCreateAlias` is called ONLY when writing new spool artifacts for an authenticated user.
 * - `unwrapWithExistingAlias` strictly checks existing alias presence and NEVER recreates missing keys.
 */
class AndroidKeystoreSpoolMasterKeyProvider : SpoolMasterKeyProvider {

    companion object {
        private const val ANDROID_KEY_STORE = "AndroidKeyStore"
        private const val AES_GCM = "AES/GCM/NoPadding"
        private const val GCM_TAG_BITS = 128
    }

    private val lock = Any()

    override fun hasAlias(alias: String): Boolean {
        synchronized(lock) {
            return try {
                val ks = KeyStore.getInstance(ANDROID_KEY_STORE).apply { load(null) }
                ks.containsAlias(alias)
            } catch (_: Exception) {
                false
            }
        }
    }

    override fun deleteAlias(alias: String): Boolean {
        synchronized(lock) {
            return try {
                val ks = KeyStore.getInstance(ANDROID_KEY_STORE).apply { load(null) }
                if (ks.containsAlias(alias)) {
                    ks.deleteEntry(alias)
                }
                true
            } catch (_: Exception) {
                false
            }
        }
    }

    override fun wrapWithOrCreateAlias(alias: String, plaintext: ByteArray, aad: ByteArray): WrappedKeyEnvelope {
        synchronized(lock) {
            val secretKey = getOrCreateKey(alias)
            val cipher = Cipher.getInstance(AES_GCM)
            cipher.init(Cipher.ENCRYPT_MODE, secretKey)
            if (aad.isNotEmpty()) {
                cipher.updateAAD(aad)
            }
            val ciphertext = cipher.doFinal(plaintext)
            return WrappedKeyEnvelope(
                alias = alias,
                iv = cipher.iv.copyOf(),
                ciphertextAndTag = ciphertext
            )
        }
    }

    override fun unwrapWithExistingAlias(
        envelope: WrappedKeyEnvelope,
        expectedAlias: String,
        aad: ByteArray
    ): ByteArray {
        synchronized(lock) {
            if (envelope.alias != expectedAlias) {
                throw UnrecoverableSpoolKeyException(
                    "Wrapped spool DEK alias mismatch: expected '$expectedAlias' but got '${envelope.alias}'"
                )
            }
            val ks = KeyStore.getInstance(ANDROID_KEY_STORE).apply { load(null) }
            if (!ks.containsAlias(expectedAlias)) {
                throw UnrecoverableSpoolKeyException(
                    "Account spool key alias '$expectedAlias' is missing; cannot decrypt historical spool"
                )
            }
            val entry = try {
                ks.getEntry(expectedAlias, null) as? KeyStore.SecretKeyEntry
            } catch (e: Exception) {
                throw UnrecoverableSpoolKeyException("Failed reading spool key '$expectedAlias': ${e.message}", e)
            } ?: throw UnrecoverableSpoolKeyException("Spool key '$expectedAlias' entry is unavailable")

            return try {
                val cipher = Cipher.getInstance(AES_GCM)
                cipher.init(Cipher.DECRYPT_MODE, entry.secretKey, GCMParameterSpec(GCM_TAG_BITS, envelope.iv))
                if (aad.isNotEmpty()) {
                    cipher.updateAAD(aad)
                }
                cipher.doFinal(envelope.ciphertextAndTag)
            } catch (e: Exception) {
                throw UnrecoverableSpoolKeyException(
                    "Spool DEK authentication/decryption failed for '$expectedAlias': ${e.javaClass.simpleName}",
                    e
                )
            }
        }
    }

    private fun getOrCreateKey(alias: String): SecretKey {
        val ks = KeyStore.getInstance(ANDROID_KEY_STORE).apply { load(null) }
        if (!ks.containsAlias(alias)) {
            val kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEY_STORE)
            val spec = KeyGenParameterSpec.Builder(
                alias,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build()
            kg.init(spec)
            kg.generateKey()
        }
        val entry = ks.getEntry(alias, null) as? KeyStore.SecretKeyEntry
            ?: throw IllegalStateException("Keystore returned null secret key for '$alias'")
        return entry.secretKey
    }
}

/**
 * Manages account-scoped spool key aliases (`zdex_rec_spool_<userIdHash>`), ephemeral 256-bit segment DEKs,
 * and authenticated key wrapping/unwrapping for [EncryptedSpoolStore].
 */
class SpoolKeyManager(
    private val masterProvider: SpoolMasterKeyProvider = AndroidKeystoreSpoolMasterKeyProvider(),
    private val secureRandom: SecureRandom = SecureRandom()
) {
    companion object {
        const val DEK_SIZE_BYTES = 32
        const val KEY_ALIAS_PREFIX = "zdex_rec_spool_"

        fun hashUserId(userId: String): String {
            val clean = userId.trim()
            require(clean.isNotEmpty()) { "userId must not be blank for spool isolation" }
            val digest = MessageDigest.getInstance("SHA-256")
                .digest(clean.toByteArray(StandardCharsets.UTF_8))
            // 16 bytes (32 lowercase hex chars = 128-bit collision domain, safe for Keystore alias & Android FS limits)
            return digest.take(16).joinToString("") { "%02x".format(it) }
        }

        fun keyAliasForUserHash(userIdHash: String): String {
            require(userIdHash.matches(Regex("^[a-f0-9]{32,64}$"))) { "Invalid userIdHash format" }
            return "$KEY_ALIAS_PREFIX$userIdHash"
        }

        fun keyAliasForUser(userId: String): String = keyAliasForUserHash(hashUserId(userId))

        fun buildDekAad(
            userIdHash: String,
            cameraId: String,
            recordingSessionId: String,
            segmentSequence: Int
        ): ByteArray =
            "ZRX1_DEK|$userIdHash|$cameraId|$recordingSessionId|$segmentSequence"
                .toByteArray(StandardCharsets.UTF_8)

        fun buildManifestAad(userIdHash: String, cameraId: String): ByteArray =
            "ZRX1_MANIFEST|$userIdHash|$cameraId".toByteArray(StandardCharsets.UTF_8)
    }

    data class GeneratedSegmentKey(
        val plaintextDek: ByteArray,
        val wrappedEnvelope: WrappedKeyEnvelope
    ) {
        fun zeroizePlaintext() {
            plaintextDek.fill(0)
        }
    }

    fun generateAndWrapSegmentDek(
        userIdHash: String,
        cameraId: String,
        recordingSessionId: String,
        segmentSequence: Int
    ): GeneratedSegmentKey {
        val dek = ByteArray(DEK_SIZE_BYTES)
        secureRandom.nextBytes(dek)
        val alias = keyAliasForUserHash(userIdHash)
        val aad = buildDekAad(userIdHash, cameraId, recordingSessionId, segmentSequence)
        val wrapped = masterProvider.wrapWithOrCreateAlias(alias, dek, aad)
        return GeneratedSegmentKey(plaintextDek = dek, wrappedEnvelope = wrapped)
    }

    fun unwrapExistingSegmentDek(
        userIdHash: String,
        cameraId: String,
        recordingSessionId: String,
        segmentSequence: Int,
        wrappedEnvelope: WrappedKeyEnvelope
    ): ByteArray {
        val expectedAlias = keyAliasForUserHash(userIdHash)
        val aad = buildDekAad(userIdHash, cameraId, recordingSessionId, segmentSequence)
        return masterProvider.unwrapWithExistingAlias(wrappedEnvelope, expectedAlias, aad)
    }

    fun encryptManifestJson(userIdHash: String, cameraId: String, jsonBytes: ByteArray): ByteArray {
        val alias = keyAliasForUserHash(userIdHash)
        val aad = buildManifestAad(userIdHash, cameraId)
        return masterProvider.wrapWithOrCreateAlias(alias, jsonBytes, aad).encodeBinary()
    }

    fun decryptManifestJson(userIdHash: String, cameraId: String, encodedBlob: ByteArray): ByteArray {
        val expectedAlias = keyAliasForUserHash(userIdHash)
        val aad = buildManifestAad(userIdHash, cameraId)
        val envelope = WrappedKeyEnvelope.decodeBinary(encodedBlob)
        return masterProvider.unwrapWithExistingAlias(envelope, expectedAlias, aad)
    }

    fun hasAccountSpoolKey(userId: String): Boolean =
        masterProvider.hasAlias(keyAliasForUser(userId))

    fun hasAccountSpoolKeyByHash(userIdHash: String): Boolean =
        masterProvider.hasAlias(keyAliasForUserHash(userIdHash))

    fun invalidateAccountSpoolKey(userId: String): Boolean =
        masterProvider.deleteAlias(keyAliasForUser(userId))

    fun invalidateAccountSpoolKeyByHash(userIdHash: String): Boolean =
        masterProvider.deleteAlias(keyAliasForUserHash(userIdHash))
}
