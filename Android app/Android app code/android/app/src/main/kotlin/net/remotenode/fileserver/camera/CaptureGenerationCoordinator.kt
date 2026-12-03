package net.remotenode.fileserver.camera

import android.graphics.SurfaceTexture
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraDevice
import android.os.Handler
import android.util.Log
import android.view.Surface
import io.flutter.view.TextureRegistry
import java.io.Closeable
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * TimeoutResolution — Explicit outcomes of timeout arbitration (Phase 21.4.4 / 21.4.4.1 / 21.4.4.2).
 */
enum class TimeoutResolution {
    ACTIVELY_TIMED_OUT,
    PREVIEW_ALREADY_VERIFIED,
    STALE_SESSION_IGNORED
}

/**
 * Dedicated exception thrown strictly when coordinator commit-ownership validation fails (Phase 21.6.3.2.9).
 * Inherits from IllegalStateException for compatibility with general state error contracts.
 */
class CommitRejectionException(
    message: String,
    cause: Throwable? = null
) : IllegalStateException(message, cause)

/**
 * Atomic snapshot of coordinator capture/pending state for Camera supervisor shutdown decisions
 * (Phase 21.6.3.2.10).
 *
 * Captured strictly under [CaptureGenerationCoordinator.stateLock] and tied to [coordinatorEpoch]
 * so that any subsequent reservation or generation commit invalidates an in-flight shutdown decision.
 */
data class SupervisorShutdownDecision(
    val shouldStopSupervisor: Boolean,
    val coordinatorEpoch: Long,
    val evaluatedForGeneration: Int?,
    val activeGeneration: Int?,
    val pendingGeneration: Int?,
    val captureState: CaptureState,
    val reason: String
)

/**
 * Generation-scoped resource container ensuring clean resource ownership and
 * complete isolation between consecutive capture sessions (Phase 21.4.4.2).
 *
 * Atomic Resource Registration & Lock-Free Disposal Protocol (Phase 21.4.4.2):
 * 1. Atomic Resource Registration: Every incoming resource (CameraDevice, CameraCaptureSession,
 *    MediaCodecEncoder, Surface, SurfaceTexture, TextureEntry, Closeables, Callbacks) must be
 *    registered via `attachResourceInternal` under `cleanupLock`.
 * 2. Deterministic Single-Owner Outcome:
 *    - If context is live: Resource is attached to context and will be released during teardown.
 *    - If context is stopped or cleaned up: Resource is rejected immediately, and disposed
 *      OUTSIDE of all locks by the registration caller. Zero orphaned native resources.
 * 3. Context-Lock-Free Disposal: `releaseAll()` detaches and nulls all resources under `cleanupLock`,
 *    then releases `cleanupLock` before performing any native hardware teardown.
 * 4. Exception Isolation: Every detached resource is disposed within an isolated `try-catch` block.
 * 5. Encoder-Only Teardown Compatibility: `releaseEncoderOnly()` prevents late encoder initialization
 *    from restoring encoder state after teardown (`isEncoderAllowed = false`).
 */

/**
 * SessionClosureBarrier encapsulates native Camera2 output surfaces and Flutter texture
 * resources bound to a specific CameraCaptureSession configuration (Phase 21.5.1.5).
 *
 * It enforces official Camera2 HAL terminal ownership:
 * 1. Output surfaces (Surface, SurfaceTexture, SurfaceTextureEntry) are associated with the exact
 *    CameraCaptureSession instance (targetSession) and generation that owns them.
 * 2. Normal resource disposal is authorized strictly when the owning session's
 *    CameraCaptureSession.StateCallback.onClosed(session) callback is received from the Camera HAL.
 * 3. Strict Session Identity: A callback for one session will NEVER release resources belonging
 *    to another session (session !== targetSession is rejected).
 * 4. Failed configuration path: onConfigurationFailed() releases surfaces strictly per Camera2 lifecycle contract.
 * 5. Terminal Device Closure: onCameraDeviceClosed() releases surfaces when owning CameraDevice completes terminal closure.
 * 6. Blind force-release semantics are permanently removed. If closure cannot be confirmed, surfaces are retained
 *    and reported truthfully as pending or error to prevent HAL SIGSEGV crashes.
 * 7. Duplicate callbacks are strictly idempotent (guarded by AtomicBoolean).
 */
class SessionClosureBarrier(
    val generation: Int,
    val sessionIndex: Int = 0,
    @Volatile var owningDevice: CameraDevice? = null,
    val deviceGeneration: Int = generation,
    targetSession: CameraCaptureSession? = null,
    val textureEntry: TextureRegistry.SurfaceTextureEntry? = null,
    val surfaceTexture: SurfaceTexture? = null,
    val previewSurface: Surface? = null,
    private val onClosedAction: (() -> Unit)? = null
) {
    private val isClosed = AtomicBoolean(false)
    private val lock = Any()

    @Volatile
    var targetSession: CameraCaptureSession? = targetSession
        private set

    @Volatile
    var failedSession: CameraCaptureSession? = null
        private set

    @Volatile
    var isConfigurationFailed: Boolean = false
        private set

    @Volatile
    var isDeviceTerminalClosed: Boolean = false
        private set

    @Volatile
    var releaseError: Throwable? = null
        private set

    @Volatile
    var isReleaseSuccessful: Boolean = false
        private set

    val isReleased: Boolean
        get() = isClosed.get()

    /**
     * Binds the exact owning CameraDevice and device generation.
     * Device ownership is strictly immutable: re-binding to a different device instance or generation is rejected.
     */
    fun bindOwningDevice(device: CameraDevice, devGen: Int = generation): Boolean {
        synchronized(lock) {
            val current = owningDevice
            if (current != null) {
                if (current !== device || deviceGeneration != devGen) {
                    Log.w(
                        "SessionClosureBarrier",
                        "Ownership error: barrier (gen=$generation) already bound to $current (devGen=$deviceGeneration), rejecting rebinding to $device (devGen=$devGen)"
                    )
                    return false
                }
                return true
            }
            owningDevice = device
            deviceGeneration = devGen
            return true
        }
    }

    /**
     * Binds the barrier to the successfully configured CameraCaptureSession.
     * Re-binding to a different session is strictly rejected.
     */
    fun bindSession(session: CameraCaptureSession): Boolean {
        synchronized(lock) {
            val current = targetSession
            if (current != null) {
                return current === session // Idempotent if same instance, rejected if different
            }
            targetSession = session
            return true
        }
    }

    /**
     * Authorizes surface release strictly when the owning CameraCaptureSession's
     * StateCallback.onClosed(session) callback is received from the Camera HAL.
     *
     * Invariants:
     * 1. Requires non-null session argument.
     * 2. Requires targetSession to be bound (unbound barriers reject all callbacks).
     * 3. Requires exact identity equality: session === targetSession.
     * 4. A null session or mismatched session NEVER authorizes release.
     */
    fun onSessionClosed(session: CameraCaptureSession? = null): Boolean {
        if (session == null) {
            return false // Null session callback NEVER authorizes release
        }
        synchronized(lock) {
            val expected = targetSession ?: return false // Unbound barrier rejects callback
            if (session !== expected) {
                return false // Mismatched or stale session callback; reject
            }
        }
        return executeReleaseOnce()
    }

    /**
     * Camera2 lifecycle contract for failed session configuration:
     * When CameraCaptureSession.StateCallback.onConfigureFailed(session) fires,
     * the HAL did not configure the session and will never push frames or invoke onClosed().
     *
     * Invariants:
     * 1. Requires non-null session argument.
     * 2. Authorizes release only for this barrier and configuration attempt.
     * 3. Rejects mismatched sessions if already bound to another session.
     * 4. Binds failedSession to establish ownership if not yet bound.
     * 5. Rejects stale configuration generations.
     */
    fun onConfigurationFailed(session: CameraCaptureSession? = null, currentGeneration: Int? = null): Boolean {
        if (session == null) {
            return false // Null session callback NEVER authorizes release
        }
        synchronized(lock) {
            if (currentGeneration != null && currentGeneration != generation) {
                return false // Stale configuration generation callback; reject
            }
            if (targetSession != null && targetSession !== session) {
                return false // Rebinding or mismatched session; reject
            }
            if (failedSession != null && failedSession !== session) {
                return false // Mismatched failed session; reject
            }
            if (targetSession == null && failedSession == null) {
                failedSession = session
            }
            isConfigurationFailed = true
        }
        return executeReleaseOnce()
    }

    /**
     * Confirms terminal closure of the owning CameraDevice (e.g. CameraDevice.StateCallback.onClosed).
     *
     * Invariants:
     * 1. Requires non-null device argument.
     * 2. Requires exact identity equality with owningDevice if bound.
     * 3. Requires matching generation.
     */
    fun onCameraDeviceClosed(device: CameraDevice? = null, currentGeneration: Int? = null): Boolean {
        if (device == null) {
            return false // Null CameraDevice callback NEVER authorizes release
        }
        synchronized(lock) {
            val expected = owningDevice ?: return false // Unbound barrier MUST reject device closure!
            if (device !== expected) {
                return false // Mismatched CameraDevice; reject
            }
            if (currentGeneration != null && (currentGeneration != generation || currentGeneration != deviceGeneration)) {
                return false // Mismatched generation; reject
            }
            isDeviceTerminalClosed = true
        }
        return executeReleaseOnce()
    }

    /**
     * Authorizes release for unconfigured standalone preview resources where no CameraCaptureSession was ever attempted.
     */
    fun releaseUnconfigured(): Boolean {
        synchronized(lock) {
            if (targetSession != null || failedSession != null) {
                return false // Bound to a session; must use session callback!
            }
        }
        return executeReleaseOnce()
    }

    private fun executeReleaseOnce(): Boolean {
        if (!isClosed.compareAndSet(false, true)) {
            return false // Already released (strictly idempotent)
        }
        var errorOccurred: Throwable? = null
        try {
            surfaceTexture?.setOnFrameAvailableListener(null)
        } catch (e: Throwable) {
            errorOccurred = e
        }
        try {
            previewSurface?.release()
        } catch (e: Throwable) {
            if (errorOccurred == null) errorOccurred = e
        }
        try {
            textureEntry?.release()
        } catch (e: Throwable) {
            if (errorOccurred == null) errorOccurred = e
        }
        try {
            onClosedAction?.invoke()
        } catch (e: Throwable) {
            if (errorOccurred == null) errorOccurred = e
        }
        if (errorOccurred != null) {
            releaseError = errorOccurred
            isReleaseSuccessful = false
        } else {
            isReleaseSuccessful = true
        }
        return errorOccurred == null
    }
}

class CaptureSessionContext(
    val generation: Int,
    val cameraId: String = "0",
    val width: Int = 1280,
    val height: Int = 720,
    val fps: Int = 30,
    @Volatile var textureEntry: TextureRegistry.SurfaceTextureEntry? = null,
    @Volatile var surfaceTexture: SurfaceTexture? = null,
    @Volatile var previewSurface: Surface? = null,
    @Volatile var mediaCodecEncoder: MediaCodecEncoder? = null,
    @Volatile var encoderSurface: Surface? = null,
    @Volatile var cameraDevice: CameraDevice? = null,
    @Volatile var captureSession: CameraCaptureSession? = null,
    @Volatile var timeoutRunnable: Runnable? = null,
    @Volatile var timeoutHandler: Handler? = null,
    @Volatile var isStopped: Boolean = false,
    @Volatile var hasStartedCaptureRequest: Boolean = false,
    @Volatile var hasReceivedPreviewFrame: Boolean = false,
    @Volatile var isDualSurfaceActive: Boolean = false,
    @Volatile var isEncoderAllowed: Boolean = true,
    val closeables: MutableList<AutoCloseable> = mutableListOf(),
    val testResources: MutableMap<String, AutoCloseable> = mutableMapOf(),
    @Volatile var onReleaseCallback: (() -> Unit)? = null,
    @Volatile var token: GenerationAuthorizationToken? = null,
    @Volatile var activeClosureBarrier: SessionClosureBarrier? = null,
    val pendingClosureBarriers: MutableList<SessionClosureBarrier> = mutableListOf(),
    val unresolvedClosureBarriers: MutableList<SessionClosureBarrier> = mutableListOf(),
    val failedClosureBarriers: MutableList<SessionClosureBarrier> = mutableListOf(),
    @Volatile var isSessionClosing: Boolean = false,
    @Volatile var hasUnresolvedResources: Boolean = false,
    @Volatile var terminalCleanupState: String = "NOT_STARTED",
    @Volatile var lastReleaseError: String? = null,
    @Volatile var openedCameraId: String? = null,
    @Volatile var openedLensFacing: String? = null,
    @Volatile var isDeviceOpenedVerified: Boolean = false
) {
    val isPreviewReady: Boolean
        get() = hasStartedCaptureRequest && hasReceivedPreviewFrame

    val isPreviewAttached: Boolean
        get() = synchronized(cleanupLock) { textureEntry != null && previewSurface != null }

    val isCameraDeviceOpened: Boolean
        get() = synchronized(cleanupLock) { cameraDevice != null }

    val isSessionConfigured: Boolean
        get() = synchronized(cleanupLock) { captureSession != null && !isSessionClosing }

    val isEncoderActive: Boolean
        get() = synchronized(cleanupLock) { isDualSurfaceActive && encoderSurface != null }

    private val cleanupLock = Any()
    private val isCleanedUp = AtomicBoolean(false)

    val isReleased: Boolean
        get() = isCleanedUp.get()

    /**
     * Core atomic resource attachment protocol with duplicate protection (Phase 21.4.4.3).
     *
     * 1. Under `cleanupLock`: Atomically inspects context lifecycle state (`isCleanedUp || isStopped`)
     *    and slot availability (`isSlotAvailable()`).
     * 2. If live and slot available: executes `assign()` under lock and returns `true`.
     * 3. If stopped, cleaned up, or slot occupied: returns `false`.
     * 4. Outside `cleanupLock`: If rejected, invokes `disposeOnReject(resource)` with exception isolation.
     */
    private fun <T> attachResourceInternal(
        resource: T,
        isSlotAvailable: () -> Boolean = { true },
        assign: () -> Unit,
        disposeOnReject: (T) -> Unit
    ): Boolean {
        val accepted = synchronized(cleanupLock) {
            if (isCleanedUp.get() || isStopped || !isSlotAvailable()) {
                false
            } else {
                assign()
                true
            }
        }
        if (!accepted) {
            try {
                disposeOnReject(resource)
            } catch (_: Throwable) {}
        }
        return accepted
    }

    /**
     * Atomically attaches CameraDevice with duplicate protection.
     * If context is stopped, cleaned up, or device slot is already occupied,
     * immediately closes the rejected device outside locks and returns false.
     * Preserves any existing attached device.
     */
    fun attachCameraDevice(device: CameraDevice, lensFacing: String? = null): Boolean {
        return attachResourceInternal(
            resource = device,
            isSlotAvailable = { cameraDevice == null },
            assign = {
                cameraDevice = device
                openedCameraId = device.id
                openedLensFacing = lensFacing
                isDeviceOpenedVerified = true
                if (activeClosureBarrier?.owningDevice == null && activeClosureBarrier?.generation == generation) {
                    activeClosureBarrier?.bindOwningDevice(device, generation)
                }
            },
            disposeOnReject = { d -> d.close() }
        )
    }

    /**
     * Atomically attaches CameraCaptureSession and its closure barrier with duplicate protection (Phase 21.5.1.5).
     * If context is stopped, cleaned up, or session slot is already occupied,
     * immediately stops and closes the rejected session outside locks, handles configuration failure on barrier,
     * and returns false.
     * Preserves any existing attached session.
     */
    fun attachCaptureSession(
        session: CameraCaptureSession,
        barrier: SessionClosureBarrier? = null
    ): Boolean {
        val accepted = synchronized(cleanupLock) {
            if (isCleanedUp.get() || isStopped || captureSession != null) {
                false
            } else {
                cameraDevice?.let { barrier?.bindOwningDevice(it, generation) }
                barrier?.bindSession(session)
                captureSession = session
                activeClosureBarrier = barrier
                isSessionClosing = false
                true
            }
        }
        if (!accepted) {
            try { session.stopRepeating() } catch (_: Throwable) {}
            try { session.close() } catch (_: Throwable) {}
            barrier?.onConfigurationFailed(session, generation)
        }
        return accepted
    }

    /**
     * Atomically replaces the active CameraCaptureSession with a newly configured replacement session (Phase 21.5.1.5).
     * If context is stopped or cleaned up, rejects and immediately stops/closes newSession outside locks,
     * authorizes release on newBarrier as failed configuration, and returns null.
     * Moves any existing active barrier into pendingClosureBarriers so it remains protected until onClosed() fires.
     * Returns the previous CameraCaptureSession so the caller can close it outside locks.
     */
    fun replaceCaptureSession(
        newSession: CameraCaptureSession,
        newBarrier: SessionClosureBarrier? = null
    ): CameraCaptureSession? {
        var oldSession: CameraCaptureSession? = null
        val accepted = synchronized(cleanupLock) {
            if (isCleanedUp.get() || isStopped) {
                false
            } else {
                cameraDevice?.let { newBarrier?.bindOwningDevice(it, generation) }
                newBarrier?.bindSession(newSession)
                oldSession = captureSession
                captureSession = newSession
                activeClosureBarrier?.let { oldBarrier ->
                    if (!oldBarrier.isReleased) {
                        pendingClosureBarriers.add(oldBarrier)
                    }
                }
                activeClosureBarrier = newBarrier
                isSessionClosing = false
                true
            }
        }
        if (!accepted) {
            try { newSession.stopRepeating() } catch (_: Throwable) {}
            try { newSession.close() } catch (_: Throwable) {}
            newBarrier?.onConfigurationFailed(newSession, generation)
            return null
        }
        return oldSession
    }

    /**
     * Confirms terminal closure of the owning CameraDevice (Phase 21.5.1.6 / 21.5.1.7).
     * Authorizes release of all pending and unresolved barriers strictly associated with this device.
     */
    fun onCameraDeviceClosed(device: CameraDevice? = null): Boolean {
        if (device == null) {
            return false // Null CameraDevice callback NEVER authorizes release
        }
        val barriersToResolve: List<SessionClosureBarrier>
        synchronized(cleanupLock) {
            // Require exact device identity
            val bound = cameraDevice
            if (bound != null && device !== bound) {
                Log.w(TAG, "onCameraDeviceClosed rejected: callback device does not match owning device (gen=$generation)")
                return false
            }
            val all = ArrayList<SessionClosureBarrier>()
            activeClosureBarrier?.let { all.add(it) }
            all.addAll(pendingClosureBarriers)
            all.addAll(unresolvedClosureBarriers)
            // Resolve ONLY barriers demonstrably and immutably owned by THIS exact device instance and generation!
            barriersToResolve = all.filter { it.owningDevice === device && it.deviceGeneration == generation }
        }

        var anyReleased = false
        for (b in barriersToResolve) {
            if (!b.isReleased) {
                val released = b.onCameraDeviceClosed(device, generation)
                if (released) anyReleased = true
            }
        }

        synchronized(cleanupLock) {
            val stillPending = mutableListOf<SessionClosureBarrier>()
            val unresolved = mutableListOf<SessionClosureBarrier>()
            val failed = mutableListOf<SessionClosureBarrier>()

            if (activeClosureBarrier?.isReleased == true) {
                if (!activeClosureBarrier!!.isReleaseSuccessful || activeClosureBarrier!!.releaseError != null) {
                    failed.add(activeClosureBarrier!!)
                }
                activeClosureBarrier = null
            }

            for (p in pendingClosureBarriers) {
                if (!p.isReleased) {
                    stillPending.add(p)
                } else if (!p.isReleaseSuccessful || p.releaseError != null) {
                    failed.add(p)
                }
            }
            pendingClosureBarriers.clear()
            pendingClosureBarriers.addAll(stillPending)

            for (u in unresolvedClosureBarriers) {
                if (!u.isReleased) {
                    unresolved.add(u)
                } else if (!u.isReleaseSuccessful || u.releaseError != null) {
                    failed.add(u)
                }
            }
            unresolvedClosureBarriers.clear()
            unresolvedClosureBarriers.addAll(unresolved)
            if (activeClosureBarrier?.isReleased == true) {
                activeClosureBarrier = null
            }

            if (stillUnreleased.isNotEmpty()) {
                unresolvedClosureBarriers.addAll(stillUnreleased)
                hasUnresolvedResources = true
                terminalCleanupState = "PENDING_HAL_CLOSURE"
            } else if (failed.isNotEmpty()) {
                failedClosureBarriers.addAll(failed)
                hasUnresolvedResources = true
                terminalCleanupState = "RELEASE_FAILED"
                lastReleaseError = failed.firstOrNull()?.releaseError?.message ?: "One or more release actions failed"
            } else {
                hasUnresolvedResources = false
                terminalCleanupState = "CLEANLY_RELEASED"
            }
        }
        return anyReleased
    }

    /**
     * Atomically extracts and clears the active CameraCaptureSession without releasing preview surfaces (Phase 21.5.1.3).
     * Extraction occurs under cleanupLock, caller is responsible for stopping/closing the returned session outside locks.
     */
    fun closeAndClearSession(): CameraCaptureSession? {
        return synchronized(cleanupLock) {
            val old = captureSession
            captureSession = null
            old
        }
    }

    /**
     * Atomically attaches MediaCodec encoder and its surface as a single group.
     * Rejects if context is stopped, cleaned up, encoder torn down, or either slot is already occupied.
     * If rejected, both incoming encoder and surface are disposed immediately outside locks.
     * Preserves existing encoder and surface.
     */
    fun attachEncoder(encoder: MediaCodecEncoder, surface: Surface): Boolean {
        val accepted = synchronized(cleanupLock) {
            if (isCleanedUp.get() || isStopped || !isEncoderAllowed ||
                mediaCodecEncoder != null || encoderSurface != null
            ) {
                false
            } else {
                mediaCodecEncoder = encoder
                encoderSurface = surface
                isDualSurfaceActive = true
                true
            }
        }
        if (!accepted) {
            try { encoder.stop() } catch (_: Throwable) {}
            try { encoder.release() } catch (_: Throwable) {}
            try { surface.release() } catch (_: Throwable) {}
        }
        return accepted
    }

    /**
     * Atomically attaches Flutter zero-copy preview surface texture resources as a single group.
     * Rejects if context is stopped, cleaned up, or any preview slot is already occupied.
     * If rejected, all three incoming preview resources are released immediately outside locks.
     * Preserves existing preview resources.
     */
    fun attachPreviewResources(
        entry: TextureRegistry.SurfaceTextureEntry,
        texture: SurfaceTexture,
        surface: Surface
    ): Boolean {
        val accepted = synchronized(cleanupLock) {
            if (isCleanedUp.get() || isStopped ||
                textureEntry != null || surfaceTexture != null || previewSurface != null
            ) {
                false
            } else {
                textureEntry = entry
                surfaceTexture = texture
                previewSurface = surface
                true
            }
        }
        if (!accepted) {
            try { texture.setOnFrameAvailableListener(null) } catch (_: Throwable) {}
            try { surface.release() } catch (_: Throwable) {}
            try { entry.release() } catch (_: Throwable) {}
        }
        return accepted
    }

    /**
     * Atomically attaches the timeout runnable and handler with duplicate protection.
     * Rejects if timeout slot is already occupied, stopped, or cleaned up.
     * If rejected, cancels the incoming runnable on handler outside locks.
     * Preserves existing timeout runnable.
     */
    fun attachTimeout(runnable: Runnable, handler: Handler): Boolean {
        return attachResourceInternal(
            resource = runnable,
            isSlotAvailable = { timeoutRunnable == null },
            assign = {
                timeoutRunnable = runnable
                timeoutHandler = handler
            },
            disposeOnReject = { r -> handler.removeCallbacks(r) }
        )
    }

    /**
     * Atomically attaches a tracked closeable with duplicate reference protection.
     * If context is stopped or cleaned up, immediately closes the closeable outside locks and returns false.
     * If the exact instance is already tracked, rejects addition without closing the active instance.
     */
    fun addCloseable(closeable: AutoCloseable): Boolean {
        val (accepted, shouldDispose) = synchronized(cleanupLock) {
            if (isCleanedUp.get() || isStopped) {
                Pair(false, true)
            } else if (closeables.any { it === closeable }) {
                Pair(false, false)
            } else {
                closeables.add(closeable)
                Pair(true, false)
            }
        }
        if (shouldDispose) {
            try { closeable.close() } catch (_: Throwable) {}
        }
        return accepted
    }

    /**
     * Atomically attaches a testable resource with duplicate slot protection.
     * If key is already occupied, stopped, or cleaned up, rejects and closes the new resource outside locks.
     * Preserves existing resource under key.
     */
    fun attachTestResource(key: String, resource: AutoCloseable): Boolean {
        val accepted = synchronized(cleanupLock) {
            if (isCleanedUp.get() || isStopped || testResources.containsKey(key)) {
                false
            } else {
                testResources[key] = resource
                true
            }
        }
        if (!accepted) {
            try { resource.close() } catch (_: Throwable) {}
        }
        return accepted
    }

    /**
     * Registers a release callback with documented exactly-once policy (Phase 21.4.4.3).
     *
     * Policy:
     * - Live context & empty slot: accepted (`returns true`), executes exactly once during `releaseAll()`.
     * - Duplicate registration: slot already occupied; rejected (`returns false`), executed immediately outside locks.
     * - Stopped or cleaned-up context: rejected (`returns false`), executed immediately outside locks.
     * - Every callback executes strictly once without exception propagation or lock deadlock.
     */
    fun registerReleaseCallback(callback: () -> Unit): Boolean {
        val (accepted, shouldInvokeImmediately) = synchronized(cleanupLock) {
            if (isCleanedUp.get() || isStopped) {
                Pair(false, true)
            } else if (onReleaseCallback != null) {
                Pair(false, true)
            } else {
                onReleaseCallback = callback
                Pair(true, false)
            }
        }
        if (shouldInvokeImmediately) {
            try { callback.invoke() } catch (_: Throwable) {}
        }
        return accepted
    }

    /**
     * Releases all native resources belonging strictly to this generation.
     *
     * Execution Protocol:
     * 1. Under `cleanupLock`: Atomically claims cleanup ownership (`compareAndSet(false, true)`),
     *    marks `isStopped = true`, extracts all resources into local variables, and nulls all fields.
     * 2. Release `cleanupLock`.
     * 3. Outside `cleanupLock`: Perform native disposal on extracted local variables with
     *    isolated exception handling per resource.
     */
    fun releaseAll() {
        isStopped = true

        val currentTimeout: Runnable?
        val currentHandler: Handler?
        val session: CameraCaptureSession?
        val device: CameraDevice?
        val encoder: MediaCodecEncoder?
        val encSurface: Surface?
        val st: SurfaceTexture?
        val srf: Surface?
        val entry: TextureRegistry.SurfaceTextureEntry?
        val extractedCloseables: List<AutoCloseable>
        val extractedTestResources: Map<String, AutoCloseable>
        val callback: (() -> Unit)?
        val activeBarrier: SessionClosureBarrier?
        val pendingBarriers: List<SessionClosureBarrier>

        synchronized(cleanupLock) {
            // Atomically claim cleanup ownership
            if (!isCleanedUp.compareAndSet(false, true)) {
                return
            }
            isEncoderAllowed = false
            terminalCleanupState = "RELEASING"

            // Extract references into local variables under lock
            currentTimeout = timeoutRunnable
            currentHandler = timeoutHandler
            timeoutRunnable = null
            timeoutHandler = null

            session = captureSession
            captureSession = null

            device = cameraDevice
            cameraDevice = null

            encoder = mediaCodecEncoder
            mediaCodecEncoder = null

            encSurface = encoderSurface
            encoderSurface = null
            isDualSurfaceActive = false

            st = surfaceTexture
            surfaceTexture = null

            srf = previewSurface
            previewSurface = null

            entry = textureEntry
            textureEntry = null

            activeBarrier = activeClosureBarrier
            activeClosureBarrier = null

            pendingBarriers = if (pendingClosureBarriers.isNotEmpty()) {
                val copy = ArrayList(pendingClosureBarriers)
                pendingClosureBarriers.clear()
                copy
            } else {
                emptyList()
            }

            extractedCloseables = if (closeables.isNotEmpty()) {
                val copy = ArrayList(closeables)
                closeables.clear()
                copy
            } else {
                emptyList()
            }

            extractedTestResources = if (testResources.isNotEmpty()) {
                val copy = HashMap(testResources)
                testResources.clear()
                copy
            } else {
                emptyMap()
            }

            callback = onReleaseCallback
            onReleaseCallback = null
        }
        // cleanupLock is now released! All native calls below execute outside cleanupLock and stateLock.

        // 1. Remove scheduled timeout runnable from handler
        try {
            if (currentTimeout != null) {
                currentHandler?.removeCallbacks(currentTimeout)
            }
        } catch (_: Throwable) {}

        // 2. Stop repeating capture requests and close CameraCaptureSession
        try { session?.stopRepeating() } catch (_: Throwable) {}
        try { session?.close() } catch (_: Throwable) {}

        // 3. Close CameraDevice
        try { device?.close() } catch (_: Throwable) {}

        // 4. Stop and release MediaCodec encoder
        try { encoder?.stop() } catch (_: Throwable) {}
        try { encoder?.release() } catch (_: Throwable) {}

        // 5. Release encoder input Surface
        try { encSurface?.release() } catch (_: Throwable) {}

        // 6. Camera2 Terminal Resource Ownership & Barrier Inspection (Phase 21.5.1.5)
        // CRITICAL INVARIANT: Blind force-release semantics are permanently eliminated.
        // If a barrier has NOT yet received StateCallback.onClosed(session) or terminal CameraDevice closure,
        // we DO NOT destroy the native surfaces while in-flight HAL buffers may still be in transit.
        // Instead, unconfirmed barriers are retained and reported truthfully.
        val allBarriers = ArrayList<SessionClosureBarrier>()
        activeBarrier?.let { allBarriers.add(it) }
        allBarriers.addAll(pendingBarriers)

        val unconfirmed = mutableListOf<SessionClosureBarrier>()
        val failed = mutableListOf<SessionClosureBarrier>()
        for (b in allBarriers) {
            if (!b.isReleased) {
                unconfirmed.add(b)
            } else if (!b.isReleaseSuccessful || b.releaseError != null) {
                failed.add(b)
            }
        }

        synchronized(cleanupLock) {
            if (unconfirmed.isNotEmpty()) {
                unresolvedClosureBarriers.addAll(unconfirmed)
                hasUnresolvedResources = true
                terminalCleanupState = "PENDING_HAL_CLOSURE"
                Log.w(TAG, "releaseAll: ${unconfirmed.size} barrier(s) awaiting Camera2 HAL onClosed confirmation (gen=$generation). Surfaces retained.")
            } else if (failed.isNotEmpty()) {
                failedClosureBarriers.addAll(failed)
                hasUnresolvedResources = true
                terminalCleanupState = "RELEASE_FAILED"
                lastReleaseError = failed.firstOrNull()?.releaseError?.message ?: "One or more release actions failed"
            } else {
                hasUnresolvedResources = false
                terminalCleanupState = "CLEANLY_RELEASED"
            }
        }

        // 7. Release standalone preview surface / entry ONLY IF they were NEVER bound to any barrier
        val isBoundToAnyBarrier = allBarriers.any { it.previewSurface === srf || it.textureEntry === entry }
        if (!isBoundToAnyBarrier) {
            try { st?.setOnFrameAvailableListener(null) } catch (_: Throwable) {}
            try { srf?.release() } catch (_: Throwable) {}
            try { entry?.release() } catch (_: Throwable) {}
        }

        // 9. Close all extracted closeables with independent exception isolation
        for (c in extractedCloseables) {
            try {
                c.close()
            } catch (_: Throwable) {}
        }

        // 10. Close all extracted test resources
        for ((_, r) in extractedTestResources) {
            try {
                r.close()
            } catch (_: Throwable) {}
        }

        // 11. Invoke release callback independently outside any lock
        try {
            callback?.invoke()
        } catch (_: Throwable) {}
    }

    /**
     * Releases encoder and its surface while preserving preview resources.
     * Extraction occurs under `cleanupLock`, disposal occurs outside `cleanupLock`.
     */
    fun releaseEncoderOnly() {
        val encoderToRelease: MediaCodecEncoder?
        val surfaceToRelease: Surface?
        val testEncoderToRelease: AutoCloseable?

        synchronized(cleanupLock) {
            if (isCleanedUp.get()) return
            isDualSurfaceActive = false
            isEncoderAllowed = false

            encoderToRelease = mediaCodecEncoder
            mediaCodecEncoder = null

            surfaceToRelease = encoderSurface
            encoderSurface = null

            testEncoderToRelease = testResources.remove("encoder")
        }

        try { encoderToRelease?.stop() } catch (_: Throwable) {}
        try { encoderToRelease?.release() } catch (_: Throwable) {}
        try { surfaceToRelease?.release() } catch (_: Throwable) {}
        try { testEncoderToRelease?.close() } catch (_: Throwable) {}
    }

    /**
     * Atomically replaces Flutter preview resources with newly allocated ones (Phase 21.5.1.3).
     * Rejects and disposes incoming resources outside locks if context is stopped or cleaned up.
     * Returns previous resources (entry, texture, surface) to be disposed outside locks by caller.
     */
    fun replacePreviewResources(
        entry: TextureRegistry.SurfaceTextureEntry,
        texture: SurfaceTexture,
        surface: Surface
    ): Triple<TextureRegistry.SurfaceTextureEntry?, SurfaceTexture?, Surface?>? {
        var oldEntry: TextureRegistry.SurfaceTextureEntry? = null
        var oldTexture: SurfaceTexture? = null
        var oldSurface: Surface? = null

        val accepted = synchronized(cleanupLock) {
            if (isCleanedUp.get() || isStopped) {
                false
            } else {
                oldEntry = textureEntry
                oldTexture = surfaceTexture
                oldSurface = previewSurface

                textureEntry = entry
                surfaceTexture = texture
                previewSurface = surface
                true
            }
        }
        if (!accepted) {
            try { texture.setOnFrameAvailableListener(null) } catch (_: Throwable) {}
            try { surface.release() } catch (_: Throwable) {}
            try { entry.release() } catch (_: Throwable) {}
            return null
        }
        return Triple(oldEntry, oldTexture, oldSurface)
    }

    /**
     * Atomically closes the active CameraCaptureSession and THEN detaches and releases preview resources (Phase 21.5.1.3).
     * Guarantees that the session is stopped and closed before its configured preview surface is released.
     */
    fun closeSessionAndDetachPreview(): Boolean {
        val sessionToClose: CameraCaptureSession?
        val entryToRelease: TextureRegistry.SurfaceTextureEntry?
        val textureToRelease: SurfaceTexture?
        val surfaceToRelease: Surface?

        synchronized(cleanupLock) {
            if (isCleanedUp.get() || isStopped) return false

            sessionToClose = captureSession
            captureSession = null

            entryToRelease = textureEntry
            textureEntry = null

            textureToRelease = surfaceTexture
            surfaceTexture = null

            surfaceToRelease = previewSurface
            previewSurface = null

            hasReceivedPreviewFrame = false
        }

        // 1. First: stop and close CameraCaptureSession so HAL no longer accesses surfaces
        try { sessionToClose?.stopRepeating() } catch (_: Throwable) {}
        try { sessionToClose?.close() } catch (_: Throwable) {}

        // 2. Second: release preview surface and texture entry outside locks
        try { textureToRelease?.setOnFrameAvailableListener(null) } catch (_: Throwable) {}
        try { surfaceToRelease?.release() } catch (_: Throwable) {}
        try { entryToRelease?.release() } catch (_: Throwable) {}

        return (sessionToClose != null || entryToRelease != null || surfaceToRelease != null)
    }

    /**
     * Atomically initiates session closure and defers Flutter preview resource disposal to
     * the owning CameraCaptureSession's onClosed() release barrier (Phase 21.5.1.4).
     *
     * In Android Camera2, CameraCaptureSession.close() is strictly asynchronous.
     * Surfaces must NOT be released synchronously when close() is called.
     * This method:
     * 1. Marks isSessionClosing = true and clears active preview pointers from context under cleanupLock.
     * 2. Moves the active barrier to pendingClosureBarriers.
     * 3. Calls session.stopRepeating() and session.close() outside locks.
     * 4. When HAL dispatches onClosed(), the barrier releases the preview surfaces.
     */
    fun closeSessionAndDetachPreviewWithBarrier(
        onSessionClosedCallback: (() -> Unit)? = null
    ): Boolean {
        val sessionToClose: CameraCaptureSession?
        val barrier: SessionClosureBarrier?

        synchronized(cleanupLock) {
            if (isCleanedUp.get() || isStopped) return false

            isSessionClosing = true
            sessionToClose = captureSession
            captureSession = null

            barrier = activeClosureBarrier
            activeClosureBarrier = null
            if (barrier != null && !barrier.isReleased) {
                pendingClosureBarriers.add(barrier)
            }

            textureEntry = null
            surfaceTexture = null
            previewSurface = null
            hasReceivedPreviewFrame = false
        }

        try { sessionToClose?.stopRepeating() } catch (_: Throwable) {}
        try { sessionToClose?.close() } catch (_: Throwable) {}

        // If no session existed to dispatch onClosed(), release the barrier as unconfigured
        if (sessionToClose == null) {
            barrier?.releaseUnconfigured()
            onSessionClosedCallback?.invoke()
        }

        return (sessionToClose != null || barrier != null)
    }

    /**
     * Atomically clears active preview pointers on the context without releasing their native surfaces (Phase 21.5.1.4).
     * Used during session replacement when surfaces are preserved across session configuration
     * or handed off to a SessionClosureBarrier.
     */
    fun clearActivePreviewPointers(): Triple<TextureRegistry.SurfaceTextureEntry?, SurfaceTexture?, Surface?> {
        return synchronized(cleanupLock) {
            val oldEntry = textureEntry
            val oldTexture = surfaceTexture
            val oldSurface = previewSurface

            textureEntry = null
            surfaceTexture = null
            previewSurface = null
            hasReceivedPreviewFrame = false

            Triple(oldEntry, oldTexture, oldSurface)
        }
    }

    /**
     * Safely extracts and releases Flutter preview surface and texture entry without
     * affecting native CameraDevice, CameraCaptureSession, or MediaCodec encoder resources (Phase 21.5.1.2).
     * Extraction occurs under cleanupLock, disposal occurs outside cleanupLock.
     */
    fun detachPreviewOnly(): Boolean {
        val entryToRelease: TextureRegistry.SurfaceTextureEntry?
        val textureToRelease: SurfaceTexture?
        val surfaceToRelease: Surface?

        synchronized(cleanupLock) {
            if (isCleanedUp.get() || isStopped) return false

            entryToRelease = textureEntry
            textureEntry = null

            textureToRelease = surfaceTexture
            surfaceTexture = null

            surfaceToRelease = previewSurface
            previewSurface = null

            hasReceivedPreviewFrame = false
        }

        try { textureToRelease?.setOnFrameAvailableListener(null) } catch (_: Throwable) {}
        try { surfaceToRelease?.release() } catch (_: Throwable) {}
        try { entryToRelease?.release() } catch (_: Throwable) {}

        return (entryToRelease != null || surfaceToRelease != null)
    }
}

/**
 * GenerationAuthorizationToken — Focused coordinator-mediated authorization token (Phase 21.4.4.3).
 *
 * Encapsulates generation identity and allows callbacks to atomically authorize consequential
 * actions (state transitions, Camera2 configuration, repeating requests, frame confirmations).
 */
class GenerationAuthorizationToken internal constructor(
    val generation: Int,
    private val coordinator: CaptureGenerationCoordinator,
    private val context: CaptureSessionContext
) {
    val isAuthorized: Boolean
        get() = coordinator.isGenerationActive(context)

    fun authorizeOnOpened(): Boolean = coordinator.authorizeOnOpened(context)

    fun authorizeOnConfigured(): Boolean = coordinator.authorizeOnConfigured(context)

    fun isGenerationActive(): Boolean = coordinator.isGenerationActive(context)

    fun transitionSessionState(newState: CaptureState, error: String? = null): Boolean =
        coordinator.transitionSessionState(context, newState, error)

    fun onCaptureRequestStarted(timestamp: Long, frameNumber: Long): Boolean =
        coordinator.onCaptureRequestStarted(context, timestamp, frameNumber)

    fun onPreviewFrameAvailable(): Boolean =
        coordinator.onPreviewFrameAvailable(context)

    fun handleHalError(errorCode: String, errorMessage: String): Boolean =
        coordinator.handleHalError(context, errorCode, errorMessage)
}

/**
 * CaptureGenerationCoordinator — Native Capture Generation Atomicity & Concurrency Manager (Phase 21.4.4 / 21.4.4.1 / 21.4.4.2 / 21.4.4.3).
 */
class CaptureGenerationCoordinator(
    var stateListener: CaptureStateListener? = null
) {
    private val stateLock = Any()
    private val sessionGeneration = AtomicInteger(0)

    @Volatile
    private var currentState: CaptureState = CaptureState.IDLE

    // Active session context
    @Volatile
    private var currentContext: CaptureSessionContext? = null

    // Pending generation tracking for capture operations currently opening or awaiting promotion (Phase 21.6.3.2.2)
    @Volatile private var pendingGeneration: Int? = null

    // Pending configuration metadata (isolated from active capture during replacement) (Phase 21.6.3.2.5)
    @Volatile private var pendingCameraId: String? = null
    @Volatile private var pendingWidth: Int? = null
    @Volatile private var pendingHeight: Int? = null
    @Volatile private var pendingFps: Int? = null

    val hasPendingStart: Boolean
        get() = synchronized(stateLock) { pendingGeneration != null }

    val pendingStartGeneration: Int?
        get() = synchronized(stateLock) { pendingGeneration }

    // Active configuration metadata
    @Volatile private var activeCameraId: String? = null
    @Volatile private var activeWidth: Int = 1280
    @Volatile private var activeHeight: Int = 720
    @Volatile private var activeFps: Int = 30
    @Volatile private var sensorOrientation: Int = 0
    @Volatile private var lensFacing: String = "BACK"
    @Volatile private var lastErrorMessage: String? = null
    @Volatile private var lastErrorCode: String? = null

    // Monotonic lifecycle epoch incremented under stateLock on every start reservation, commit, stop, or error.
    private var lifecycleEpoch: Long = 0L

    // Active timeout runnable reference
    @Volatile private var activeTimeoutRunnable: Runnable? = null

    val state: CaptureState
        get() = currentState

    val generation: Int
        get() = synchronized(stateLock) { currentContext?.generation ?: pendingGeneration ?: sessionGeneration.get() }

    val activeContext: CaptureSessionContext?
        get() = synchronized(stateLock) { currentContext }

    val activeTextureId: Long?
        get() = synchronized(stateLock) { currentContext?.textureEntry?.id() }

    val currentCameraId: String?
        get() = synchronized(stateLock) { activeCameraId }

    val currentWidth: Int
        get() = synchronized(stateLock) { activeWidth }

    val currentHeight: Int
        get() = synchronized(stateLock) { activeHeight }

    val currentFps: Int
        get() = synchronized(stateLock) { activeFps }

    /**
     * Atomically evaluates whether the Camera supervisor can safely be shut down (Phase 21.6.3.2.10).
     * Captures active context, pending reservation, capture state, and coordinator lifecycle epoch
     * under a single [stateLock] critical section so callers never rely on sequential property reads.
     */
    fun evaluateSupervisorShutdownDecision(expectedGeneration: Int? = null): SupervisorShutdownDecision {
        return synchronized(stateLock) {
            val ctx = currentContext
            val hasActive = (ctx != null && !ctx.isStopped)
            val pendingGen = pendingGeneration
            val isRunningState = (currentState == CaptureState.CAPTURING ||
                    currentState == CaptureState.OPENING ||
                    currentState == CaptureState.CONFIGURING ||
                    currentState == CaptureState.DEGRADED_NO_PREVIEW)

            val generationStillOwned = if (expectedGeneration != null) {
                val latestGen = ctx?.generation ?: pendingGen
                latestGen == null || latestGen == expectedGeneration
            } else {
                true
            }

            val shouldStop = !hasActive &&
                    pendingGen == null &&
                    !isRunningState &&
                    generationStillOwned

            val reason = when {
                pendingGen != null -> "Pending reservation gen=$pendingGen exists"
                hasActive -> "Active context gen=${ctx?.generation} exists"
                isRunningState -> "Coordinator in active state $currentState"
                !generationStillOwned -> "Superseded by newer generation"
                else -> "No active or pending capture (state=$currentState)"
            }

            SupervisorShutdownDecision(
                shouldStopSupervisor = shouldStop,
                coordinatorEpoch = lifecycleEpoch,
                evaluatedForGeneration = expectedGeneration,
                activeGeneration = if (hasActive) ctx?.generation else null,
                pendingGeneration = pendingGen,
                captureState = currentState,
                reason = reason
            )
        }
    }

    /**
     * Verifies under [stateLock] that a previously evaluated [SupervisorShutdownDecision]
     * has not been invalidated by a newer reservation, start, or state change (Phase 21.6.3.2.10).
     */
    internal fun isShutdownDecisionStillValid(decision: SupervisorShutdownDecision): Boolean {
        return synchronized(stateLock) {
            if (!decision.shouldStopSupervisor) return false
            if (lifecycleEpoch != decision.coordinatorEpoch) return false
            val ctx = currentContext
            val hasActive = (ctx != null && !ctx.isStopped)
            val isRunningState = (currentState == CaptureState.CAPTURING ||
                    currentState == CaptureState.OPENING ||
                    currentState == CaptureState.CONFIGURING ||
                    currentState == CaptureState.DEGRADED_NO_PREVIEW)
            !hasActive && pendingGeneration == null && !isRunningState
        }
    }

    internal fun reservePendingStartWithoutNotify(
        selectedId: String,
        width: Int,
        height: Int,
        fps: Int
    ): Triple<Int, Boolean, Map<String, Any?>?> {
        return synchronized(stateLock) {
            val prevPending = pendingGeneration
            if (prevPending != null) {
                // Explicitly invalidate and retire previous pending reservation (Phase 21.6.3.2.3)
                Log.w(
                    TAG,
                    "Superseding existing pending reservation gen=$prevPending with new start request"
                )
            }

            val gen = sessionGeneration.incrementAndGet()
            lifecycleEpoch++
            pendingGeneration = gen

            pendingCameraId = selectedId
            pendingWidth = width
            pendingHeight = height
            pendingFps = fps

            var shouldNotify = false
            // If no active context is currently running, transition coordinator to OPENING.
            // If an active context is already running, it continues capturing seamlessly (Phase 21.6.3.2.5).
            if (currentContext == null) {
                activeCameraId = selectedId
                activeWidth = width
                activeHeight = height
                activeFps = fps
                lastErrorMessage = null
                lastErrorCode = null
                activeTimeoutRunnable = null

                currentState = CaptureState.OPENING
                shouldNotify = true
            }
            val meta = if (shouldNotify) getCaptureMetadataLocked() else null
            Triple(gen, shouldNotify, meta)
        }
    }

    /**
     * Atomically reserves a pending capture generation before asynchronous operations (such as FGS promotion).
     * Protects the upcoming capture generation from being cancelled by stale stops (Phase 21.6.3.2.2 / Phase 21.6.3.2.3).
     * Explicitly invalidates any existing pending reservation before establishing a new one.
     * Preserves active capture operational authority until replacement actually opens (Phase 21.6.3.2.5).
     */
    fun reservePendingStart(
        selectedId: String,
        width: Int,
        height: Int,
        fps: Int
    ): Int {
        val (gen, shouldNotify, meta) = reservePendingStartWithoutNotify(selectedId, width, height, fps)
        if (shouldNotify && meta != null) {
            stateListener?.onStateChanged(CaptureState.OPENING, meta)
        }
        return gen
    }

    /**
     * Aborts a reserved pending generation if an asynchronous prerequisite fails.
     * Transitions state to IDLE ONLY if no active context is currently held (Phase 21.6.3.2.3 / Phase 21.6.3.2.5).
     */
    fun abortPendingStart(generationToAbort: Int): Boolean {
        val (didAbort, stateToPublish, meta) = synchronized(stateLock) {
            if (pendingGeneration == generationToAbort) {
                lifecycleEpoch++
                pendingGeneration = null
                pendingCameraId = null
                pendingWidth = null
                pendingHeight = null
                pendingFps = null
                if (currentContext == null) {
                    currentState = CaptureState.IDLE
                    Triple(true, CaptureState.IDLE, getCaptureMetadataLocked())
                } else {
                    // Active context continues uninterrupted; retain current active state
                    Triple(true, null, null)
                }
            } else {
                Triple(false, null, null)
            }
        }
        if (didAbort && stateToPublish != null && meta != null) {
            stateListener?.onStateChanged(stateToPublish, meta)
        }
        return didAbort
    }

    /**
     * Verifies that a reserved pending generation is still active and has not been cancelled.
     */
    fun isPendingStartValid(generationToCheck: Int): Boolean {
        return synchronized(stateLock) {
            pendingGeneration != null && pendingGeneration == generationToCheck
        }
    }

    /**
     * Atomically advances capture generation and replaces the active context.
     * If a [reservedGeneration] was previously reserved, binds to that exact generation.
     */
    fun advanceGeneration(
        selectedId: String,
        width: Int,
        height: Int,
        fps: Int,
        reservedGeneration: Int? = null
    ): Pair<CaptureSessionContext, CaptureSessionContext?> {
        val (sessionCtx, existing) = synchronized(stateLock) {
            val existing = currentContext
            val hasActiveContext = (existing != null && !existing.isStopped)
            val hasPendingReservation = (pendingGeneration != null)

            // 1. Same-configuration check: if already CAPTURING with matching parameters, this is an idempotent no-op.
            val isSameConfig = hasActiveContext &&
                    existing!!.cameraId == selectedId &&
                    existing.width == width &&
                    existing.height == height &&
                    existing.fps == fps &&
                    currentState == CaptureState.CAPTURING

            if (isSameConfig) {
                if (reservedGeneration != null) {
                    if (reservedGeneration != pendingGeneration) {
                        val err = "advanceGeneration rejected: reservedGeneration $reservedGeneration does not match pendingGeneration $pendingGeneration"
                        Log.w(TAG, err)
                        throw CommitRejectionException(err)
                    }
                    // Matching reservation consumed on same-config no-op
                    lifecycleEpoch++
                    pendingGeneration = null
                    pendingCameraId = null
                    pendingWidth = null
                    pendingHeight = null
                    pendingFps = null
                } else if (hasPendingReservation) {
                    val err = "advanceGeneration rejected: unreserved call cannot bypass active pending reservation $pendingGeneration"
                    Log.w(TAG, err)
                    throw CommitRejectionException(err)
                }
                return Pair(existing, null)
            }

            // 2. Commit Decision Matrix Enforcement (Phase 21.6.3.2.8 / Phase 21.6.3.2.9):
            if (hasPendingReservation) {
                // When a pending reservation exists, any commit MUST supply the matching reservedGeneration.
                if (reservedGeneration == null) {
                    // Row 3 (Active, Gen A, None) & Row 7 (None, Gen A, None):
                    // An unreserved commit cannot consume, bypass, or invalidate an active pending reservation.
                    val err = "advanceGeneration rejected: unreserved commit cannot bypass active pending reservation $pendingGeneration"
                    Log.w(TAG, err)
                    throw CommitRejectionException(err)
                }
                if (reservedGeneration != pendingGeneration) {
                    // Row 5 (Active, Gen A, Gen B) & Row 6 (Active, Gen B, Gen A):
                    // Stale, superseded, or mismatched reservation cannot commit.
                    val err = "advanceGeneration rejected: reservedGeneration $reservedGeneration does not match pendingGeneration $pendingGeneration"
                    Log.w(TAG, err)
                    throw CommitRejectionException(err)
                }
                // Row 4 (Active, Gen A, Gen A) & Row 8 (None, Gen A, Gen A):
                // Exact matching reservation is authorized to commit!
            } else {
                // When NO pending reservation exists:
                if (reservedGeneration != null) {
                    // Row 9 (None, None, Stale Gen A):
                    // Stale reserved generation supplied when no reservation exists.
                    val err = "advanceGeneration rejected: stale reservedGeneration $reservedGeneration supplied when no pending reservation exists"
                    Log.w(TAG, err)
                    throw CommitRejectionException(err)
                }
                // reservedGeneration == null:
                if (hasActiveContext) {
                    // Row 2 (Active, None, None):
                    // An unreserved commit cannot retire or replace an active capture context!
                    val err = "advanceGeneration rejected: cannot silently replace active capture context without a matching pending reservation"
                    Log.w(TAG, err)
                    throw CommitRejectionException(err)
                }
                // Row 1 (None, None, None):
                // Legitimate initial/recovery start when no active context and no pending reservation exist.
            }

            // Mark old context stopped immediately under lock to prevent any in-flight callbacks from taking effect
            existing?.isStopped = true

            val gen = if (reservedGeneration != null) {
                reservedGeneration
            } else {
                sessionGeneration.incrementAndGet()
            }
            lifecycleEpoch++
            pendingGeneration = null
            pendingCameraId = null
            pendingWidth = null
            pendingHeight = null
            pendingFps = null

            val sessionCtx = CaptureSessionContext(
                generation = gen,
                cameraId = selectedId,
                width = width,
                height = height,
                fps = fps
            )
            sessionCtx.token = GenerationAuthorizationToken(gen, this, sessionCtx)
            currentContext = sessionCtx

            activeCameraId = selectedId
            activeWidth = width
            activeHeight = height
            activeFps = fps
            lastErrorMessage = null
            lastErrorCode = null
            activeTimeoutRunnable = null

            currentState = CaptureState.OPENING
            Pair(sessionCtx, existing)
        }

        val meta = getCaptureMetadata()
        stateListener?.onStateChanged(CaptureState.OPENING, meta)

        return Pair(sessionCtx, existing)
    }

    /**
     * Checks if the given session context is strictly active, matching current generation and context reference.
     */
    fun isGenerationActive(sessionCtx: CaptureSessionContext): Boolean {
        return synchronized(stateLock) {
            !sessionCtx.isStopped &&
            currentContext === sessionCtx &&
            sessionCtx.generation == currentContext?.generation
        }
    }

    /**
     * Authorizes onOpened Camera2 callback. If active, transitions state to CONFIGURING atomically.
     * If session is stale, returns false without mutating coordinator state.
     */
    fun authorizeOnOpened(sessionCtx: CaptureSessionContext): Boolean {
        val (shouldNotify, meta) = synchronized(stateLock) {
            if (sessionCtx.isStopped ||
                currentContext !== sessionCtx ||
                sessionCtx.generation != currentContext?.generation
            ) {
                return false
            }
            if (currentState == CaptureState.OPENING) {
                currentState = CaptureState.CONFIGURING
                Pair(true, getCaptureMetadataLocked())
            } else {
                Pair(false, null)
            }
        }
        if (shouldNotify && meta != null) {
            stateListener?.onStateChanged(CaptureState.CONFIGURING, meta)
        }
        return synchronized(stateLock) {
            !sessionCtx.isStopped &&
            currentContext === sessionCtx &&
            sessionCtx.generation == currentContext?.generation
        }
    }

    /**
     * Authorizes onConfigured Camera2 callback. Returns true only if session is strictly active.
     */
    fun authorizeOnConfigured(sessionCtx: CaptureSessionContext): Boolean {
        return synchronized(stateLock) {
            !sessionCtx.isStopped &&
            currentContext === sessionCtx &&
            sessionCtx.generation == currentContext?.generation
        }
    }

    /**
     * Transitions session state only if the session context is strictly active in the coordinator.
     * Stale sessions cannot modify currentState or lastErrorMessage.
     */
    fun transitionSessionState(
        sessionCtx: CaptureSessionContext,
        newState: CaptureState,
        error: String? = null
    ): Boolean {
        val (shouldNotify, meta) = synchronized(stateLock) {
            if (sessionCtx.isStopped ||
                currentContext !== sessionCtx ||
                sessionCtx.generation != currentContext?.generation
            ) {
                return false
            }
            lifecycleEpoch++
            currentState = newState
            if (error != null) {
                lastErrorMessage = error
            } else if (newState == CaptureState.IDLE || newState == CaptureState.CAPTURING) {
                lastErrorMessage = null
                lastErrorCode = null
            }
            Pair(true, getCaptureMetadataLocked())
        }
        if (shouldNotify && meta != null) {
            stateListener?.onStateChanged(newState, meta)
        }
        return shouldNotify
    }

    /**
     * Records capture request started for active session and transitions to CAPTURING if frame ready.
     */
    fun onCaptureRequestStarted(
        sessionCtx: CaptureSessionContext,
        timestamp: Long,
        frameNumber: Long
    ): Boolean {
        val (shouldNotify, meta) = synchronized(stateLock) {
            if (sessionCtx.isStopped ||
                currentContext !== sessionCtx ||
                sessionCtx.generation != currentContext?.generation
            ) {
                return false
            }
            if (!sessionCtx.hasStartedCaptureRequest) {
                sessionCtx.hasStartedCaptureRequest = true
                if (sessionCtx.hasReceivedPreviewFrame && currentState != CaptureState.CAPTURING) {
                    lifecycleEpoch++
                    currentState = CaptureState.CAPTURING
                    lastErrorMessage = null
                    lastErrorCode = null
                    activeTimeoutRunnable = null
                    Pair(true, getCaptureMetadataLocked())
                } else {
                    Pair(false, null)
                }
            } else {
                Pair(false, null)
            }
        }
        if (shouldNotify && meta != null) {
            stateListener?.onStateChanged(CaptureState.CAPTURING, meta)
            return true
        }
        return synchronized(stateLock) {
            currentState == CaptureState.CAPTURING && currentContext === sessionCtx
        }
    }

    /**
     * Records preview frame arrival for active session and transitions to CAPTURING if capture started.
     */
    fun onPreviewFrameAvailable(sessionCtx: CaptureSessionContext): Boolean {
        val (shouldNotify, meta) = synchronized(stateLock) {
            if (sessionCtx.isStopped ||
                currentContext !== sessionCtx ||
                sessionCtx.generation != currentContext?.generation
            ) {
                return false
            }
            if (!sessionCtx.hasReceivedPreviewFrame) {
                sessionCtx.hasReceivedPreviewFrame = true
                if (sessionCtx.hasStartedCaptureRequest && currentState != CaptureState.CAPTURING) {
                    lifecycleEpoch++
                    currentState = CaptureState.CAPTURING
                    lastErrorMessage = null
                    lastErrorCode = null
                    activeTimeoutRunnable = null
                    Pair(true, getCaptureMetadataLocked())
                } else {
                    Pair(false, null)
                }
            } else {
                Pair(false, null)
            }
        }
        if (shouldNotify && meta != null) {
            stateListener?.onStateChanged(CaptureState.CAPTURING, meta)
            return true
        }
        return synchronized(stateLock) {
            currentState == CaptureState.CAPTURING && currentContext === sessionCtx
        }
    }

    /**
     * Checks if both capture request and preview frame are verified to transition to CAPTURING.
     */
    fun checkCaptureReady(sessionCtx: CaptureSessionContext): Boolean {
        val (shouldNotify, meta) = synchronized(stateLock) {
            if (sessionCtx.isStopped ||
                currentContext !== sessionCtx ||
                sessionCtx.generation != currentContext?.generation
            ) {
                return false
            }

            if (sessionCtx.hasStartedCaptureRequest && sessionCtx.hasReceivedPreviewFrame) {
                activeTimeoutRunnable = null
                if (currentState != CaptureState.CAPTURING) {
                    lifecycleEpoch++
                    currentState = CaptureState.CAPTURING
                    lastErrorMessage = null
                    lastErrorCode = null
                    Pair(true, getCaptureMetadataLocked())
                } else {
                    Pair(false, null)
                }
            } else {
                Pair(false, null)
            }
        }

        if (shouldNotify && meta != null) {
            stateListener?.onStateChanged(CaptureState.CAPTURING, meta)
            return true
        }
        return synchronized(stateLock) { currentState == CaptureState.CAPTURING && currentContext === sessionCtx }
    }

    /**
     * Handles timeout callback with strict atomic ownership and deterministic race arbitration.
     */
    fun handleTimeout(
        sessionCtx: CaptureSessionContext,
        errorCode: String,
        errorMessage: String
    ): TimeoutResolution {
        val (resolution, meta) = synchronized(stateLock) {
            // 1. If capture was already verified, timeout was cancelled or raced with success
            if (sessionCtx.hasReceivedPreviewFrame) {
                return TimeoutResolution.PREVIEW_ALREADY_VERIFIED
            }

            // 2. Check strict multi-field ownership atomically under stateLock
            val isCurrentActiveContext = (currentContext === sessionCtx) &&
                    (currentContext?.generation == sessionCtx.generation) &&
                    !sessionCtx.isStopped

            if (isCurrentActiveContext) {
                lifecycleEpoch++
                sessionCtx.isStopped = true
                if (currentContext === sessionCtx) {
                    currentContext = null
                }
                activeTimeoutRunnable = null
                currentState = CaptureState.ERROR
                lastErrorCode = errorCode
                lastErrorMessage = errorMessage
                Pair(TimeoutResolution.ACTIVELY_TIMED_OUT, getCaptureMetadataLocked())
            } else {
                Pair(TimeoutResolution.STALE_SESSION_IGNORED, null)
            }
        }

        if (resolution == TimeoutResolution.ACTIVELY_TIMED_OUT && meta != null) {
            stateListener?.onStateChanged(CaptureState.ERROR, meta)
        }
        return resolution
    }

    /**
     * Stops the capture session atomically under stateLock with generation-specific ownership (Phase 21.5.1.6 / Phase 21.6.3.2.2).
     * If targetGeneration is provided and does not match the active session context or pending start, the stop operation is skipped.
     */
    fun stopSession(targetGeneration: Int? = null): Pair<CaptureSessionContext?, Boolean> {
        val (ctx, didStop, meta) = synchronized(stateLock) {
            val ctx = currentContext
            val pendingGen = pendingGeneration

            if (targetGeneration != null) {
                val matchesActive = (ctx != null && ctx.generation == targetGeneration)
                val matchesPending = (pendingGen != null && pendingGen == targetGeneration)

                if (!matchesActive && !matchesPending) {
                    // Stale stop: target generation does not match active context or pending start!
                    // Do NOT stop newer or mismatched generation!
                    return Pair(null, false)
                }
            } else {
                // Unscoped stop: if already idle with no active context and no pending start, idempotent no-op
                if (currentState == CaptureState.IDLE && ctx == null && pendingGen == null) {
                    return Pair(null, false)
                }
            }

            sessionGeneration.incrementAndGet()
            lifecycleEpoch++
            pendingGeneration = null
            pendingCameraId = null
            pendingWidth = null
            pendingHeight = null
            pendingFps = null
            activeTimeoutRunnable = null
            lastErrorMessage = null
            lastErrorCode = null
            ctx?.isStopped = true
            if (currentContext === ctx) {
                currentContext = null
            }

            currentState = CaptureState.IDLE
            Triple(ctx, true, getCaptureMetadataLocked())
        }

        if (didStop && meta != null) {
            stateListener?.onStateChanged(CaptureState.IDLE, meta)
        }
        return Pair(ctx, didStop)
    }

    /**
     * Handles error transition from CameraDevice or HAL callbacks.
     */
    fun handleHalError(
        sessionCtx: CaptureSessionContext,
        errorCode: String,
        errorMessage: String
    ): Boolean {
        val (shouldNotify, meta) = synchronized(stateLock) {
            if (currentContext !== sessionCtx ||
                sessionCtx.generation != currentContext?.generation ||
                sessionCtx.isStopped
            ) {
                return false
            }

            lifecycleEpoch++
            sessionCtx.isStopped = true
            if (currentContext === sessionCtx) {
                currentContext = null
            }
            activeTimeoutRunnable = null
            currentState = CaptureState.ERROR
            lastErrorCode = errorCode
            lastErrorMessage = errorMessage
            Pair(true, getCaptureMetadataLocked())
        }

        if (shouldNotify && meta != null) {
            stateListener?.onStateChanged(CaptureState.ERROR, meta)
        }
        return shouldNotify
    }

    fun setActiveTimeout(runnable: Runnable?) {
        synchronized(stateLock) {
            activeTimeoutRunnable = runnable
        }
    }

    fun updateHardwareInfo(lens: String, orientation: Int) {
        synchronized(stateLock) {
            lensFacing = lens
            sensorOrientation = orientation
        }
    }

    fun transitionState(newState: CaptureState, error: String? = null) {
        val meta = synchronized(stateLock) {
            lifecycleEpoch++
            currentState = newState
            if (error != null) {
                lastErrorMessage = error
            } else if (newState == CaptureState.IDLE || newState == CaptureState.CAPTURING) {
                lastErrorMessage = null
                lastErrorCode = null
            }
            getCaptureMetadataLocked()
        }
        stateListener?.onStateChanged(newState, meta)
    }

    private fun getCaptureMetadataLocked(): Map<String, Any?> {
        val ctx = currentContext
        val encoderInfo = ctx?.mediaCodecEncoder?.getDiagnosticInfo() ?: emptyMap()
        val isDevOpened = ctx?.cameraDevice != null
        val isSessConfigured = ctx?.captureSession != null
        val isCapturingNow = (currentState == CaptureState.CAPTURING)
        val isPreviewAtt = ctx?.textureEntry != null && ctx?.previewSurface != null
        val hasPreview = ctx?.hasReceivedPreviewFrame ?: false
        val isEncActive = (ctx?.isDualSurfaceActive == true && ctx?.encoderSurface != null)

        return mapOf(
            "status" to currentState.name,
            "isCapturing" to isCapturingNow,
            "isCameraDeviceOpened" to isDevOpened,
            "isSessionConfigured" to isSessConfigured,
            "isCaptureRequestStarted" to (ctx?.hasStartedCaptureRequest ?: false),
            "isPreviewAttached" to isPreviewAtt,
            "hasPreviewFrame" to hasPreview,
            "isEncoderActive" to isEncActive,
            "isRemoteStreamingActive" to false, // Independent concept: network transport layer
            "generation" to (ctx?.generation ?: pendingGeneration), // Exact active/pending generation; null if idle (Phase 21.6.3.2.3)
            "cameraId" to (ctx?.openedCameraId ?: activeCameraId ?: pendingCameraId),
            "openedCameraId" to ctx?.openedCameraId,
            "openedLensFacing" to ctx?.openedLensFacing,
            "isDeviceOpenedVerified" to (ctx?.isDeviceOpenedVerified ?: false),
            "width" to (if (ctx != null) activeWidth else (pendingWidth ?: activeWidth)),
            "height" to (if (ctx != null) activeHeight else (pendingHeight ?: activeHeight)),
            "fps" to (if (ctx != null) activeFps else (pendingFps ?: activeFps)),
            "textureId" to (ctx?.textureEntry?.id()),
            "sensorOrientation" to sensorOrientation,
            "lensFacing" to (ctx?.openedLensFacing ?: lensFacing),
            "codecName" to (encoderInfo["codecName"] ?: "NONE"),
            "codecAcceleration" to (encoderInfo["acceleration"] ?: "UNVERIFIED"),
            "isHardwareAccelerated" to (encoderInfo["isHardwareAccelerated"] ?: false),
            "isDegraded" to (currentState == CaptureState.DEGRADED_NO_PREVIEW),
            "degradedReason" to (if (currentState == CaptureState.DEGRADED_NO_PREVIEW) lastErrorMessage else null),
            "errorCode" to lastErrorCode,
            "errorMessage" to lastErrorMessage
        )
    }

    fun getCaptureMetadata(): Map<String, Any?> {
        return synchronized(stateLock) {
            getCaptureMetadataLocked()
        }
    }
}
