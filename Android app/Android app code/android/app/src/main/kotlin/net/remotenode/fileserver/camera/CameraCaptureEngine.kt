package net.remotenode.fileserver.camera

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.SurfaceTexture
import android.hardware.camera2.*
import android.hardware.camera2.params.OutputConfiguration
import android.hardware.camera2.params.SessionConfiguration
import android.hardware.camera2.params.StreamConfigurationMap
import android.media.MediaFormat
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import android.util.Range
import android.util.Size
import android.view.Surface
import androidx.core.content.ContextCompat
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.view.TextureRegistry

/**
 * CaptureState — Explicit Camera2 Capture Lifecycle State Machine (Phase 21.4 / 21.4.1 / 21.4.2 / 21.4.3 / 21.4.4).
 */
enum class CaptureState {
    IDLE,
    OPENING,
    CONFIGURING,
    CAPTURING,
    DEGRADED_NO_PREVIEW,
    STOPPING,
    ERROR;

    val isCapturing: Boolean
        get() = this == CAPTURING

    val isDegraded: Boolean
        get() = this == DEGRADED_NO_PREVIEW
}

/**
 * CaptureStateListener — Callback interface for notifying Flutter and handlers
 * of native camera lifecycle changes, errors, and encoded frame events.
 */
interface CaptureStateListener {
    fun onStateChanged(state: CaptureState, metadata: Map<String, Any?>)
    fun onError(errorCode: String, errorMessage: String)
}

/**
 * CameraCaptureEngine — Native Android Camera2 Hardware Capture Engine (Phase 21.4.4.2 / 21.5.1.2).
 *
 * Concurrency & Ownership Architecture (Phase 21.5.1.2):
 * 1. Independent Service Ownership: CameraCaptureEngine does NOT retain Activity, FlutterView,
 *    or FlutterEngine references. It can run in PlatformSupervisorService across Activity detachment.
 * 2. Explicit Preview Lifecycle: TextureRegistry entries are Flutter-owned and can attach/detach
 *    via attachPreview(textureRegistry) and detachPreview() without stopping native capture.
 * 3. Background Encoder Continuation: If MediaCodec encoder is active, detaching Flutter preview
 *    updates repeating request to target only encoderSurface. Capture continues uninterrupted.
 * 4. Fallback Degradation: If preview is detached and no encoder is available, transitions to
 *    DEGRADED_NO_PREVIEW rather than claiming active capture or holding dead surfaces.
 * 5. Atomic Generation & Ownership: All generation advancement, active-context replacement,
 *    and state transitions are serialized via `CaptureGenerationCoordinator` under `stateLock`.
 */
class CameraCaptureEngine(
    private val context: Context,
    stateListener: CaptureStateListener? = null
) {
    // Secondary constructor for backwards compatibility with legacy callers
    constructor(
        context: Context,
        @Suppress("UNUSED_PARAMETER") flutterEngine: FlutterEngine?,
        stateListener: CaptureStateListener? = null
    ) : this(context, stateListener)

    companion object {
        private const val TAG = "CameraCaptureEngine"
        private const val FRAME_START_TIMEOUT_MS = 5000L
    }

    val captureLifecycleLock = Any()

    private val cameraManager = context.applicationContext.getSystemService(Context.CAMERA_SERVICE) as CameraManager
    internal val coordinator = CaptureGenerationCoordinator(stateListener)

    var stateListener: CaptureStateListener? = stateListener
        set(value) {
            field = value
            coordinator.stateListener = value
        }

    // Background Threading
    private var backgroundThread: HandlerThread? = null
    private var backgroundHandler: Handler? = null

    // Multi-consumer fan-out sink preserving single Camera2/MediaCodec pipeline (Phase 24.3)
    private val compositeVideoSink = CompositeEncodedVideoSink()

    @Volatile
    private var latestSpsPpsConfig: ByteArray? = null

    fun attachEncodedVideoSink(sink: EncodedVideoSink) {
        val added = compositeVideoSink.addSink(sink)
        if (added) {
            latestSpsPpsConfig?.let { cfg ->
                val gen = coordinator.activeContext?.generation ?: 0
                if (gen > 0) {
                    try {
                        sink.onSpsPpsConfig(gen, cfg.copyOf())
                    } catch (_: Exception) {}
                }
            }
        }
    }

    fun detachEncodedVideoSink(sink: EncodedVideoSink) {
        compositeVideoSink.removeSink(sink)
    }

    fun attachedVideoSinkCount(): Int = compositeVideoSink.sinkCount()

    fun requestKeyFrameForGeneration(expectedGeneration: Int? = null): Boolean {
        val ctx = coordinator.activeContext ?: return false
        if (expectedGeneration != null && ctx.generation != expectedGeneration) {
            return false
        }
        return ctx.mediaCodecEncoder?.requestKeyFrame() ?: false
    }

    val state: CaptureState
        get() = coordinator.state

    val activeTextureId: Long?
        get() = coordinator.activeTextureId

    fun getCaptureMetadata(): Map<String, Any?> = coordinator.getCaptureMetadata()

    private fun startBackgroundThread() {
        if (backgroundThread == null) {
            val thread = HandlerThread("ZdexCameraBackground").apply { start() }
            backgroundThread = thread
            backgroundHandler = Handler(thread.looper)
        }
    }

    private fun stopBackgroundThread() {
        backgroundThread?.quitSafely()
        try {
            backgroundThread?.join(300)
        } catch (_: InterruptedException) {}
        backgroundThread = null
        backgroundHandler = null
    }

    /**
     * Validates HAL capabilities and evaluates stream configuration map.
     */
    private fun validateConfiguration(
        cameraId: String,
        width: Int,
        height: Int,
        fps: Int
    ): Pair<CameraCharacteristics, Range<Int>> {
        val characteristics = cameraManager.getCameraCharacteristics(cameraId)

        val streamConfigMap = characteristics.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
            ?: throw IllegalArgumentException("Camera $cameraId has no stream configuration map")

        val supportedSizes = streamConfigMap.getOutputSizes(SurfaceTexture::class.java)
            ?: throw IllegalArgumentException("Camera $cameraId does not support SurfaceTexture output")

        val sizeMatches = supportedSizes.any {
            (it.width == width && it.height == height) || (it.width == height && it.height == width)
        }
        if (!sizeMatches) {
            throw IllegalArgumentException("Unsupported resolution ${width}x${height} for camera $cameraId")
        }

        val fpsRanges = characteristics.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES)
            ?: emptyArray()

        var bestRange: Range<Int>? = null
        for (range in fpsRanges) {
            if (range.upper == fps) {
                bestRange = range
                break
            }
        }
        if (bestRange == null) {
            for (range in fpsRanges) {
                if (fps >= range.lower && fps <= range.upper) {
                    bestRange = range
                    break
                }
            }
        }
        if (bestRange == null && fpsRanges.isNotEmpty()) {
            bestRange = fpsRanges.maxByOrNull { it.upper }
        }
        if (bestRange == null) {
            bestRange = Range(fps, fps)
        }

        return Pair(characteristics, bestRange)
    }

    /**
     * Verifies whether dual-surface session configuration is supported on Android P+ (API 28+).
     */
    private fun isDualSurfaceSessionSupported(
        camera: CameraDevice,
        previewSurface: Surface,
        encoderSurface: Surface
    ): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            try {
                val outputConfigs = listOf(
                    OutputConfiguration(previewSurface),
                    OutputConfiguration(encoderSurface)
                )
                val sessionConfig = SessionConfiguration(
                    SessionConfiguration.SESSION_REGULAR,
                    outputConfigs,
                    context.mainExecutor,
                    object : CameraCaptureSession.StateCallback() {
                        override fun onConfigured(session: CameraCaptureSession) {}
                        override fun onConfigureFailed(session: CameraCaptureSession) {}
                    }
                )
                val supported = camera.isSessionConfigurationSupported(sessionConfig)
                Log.i(TAG, "isSessionConfigurationSupported for dual-surface returned: $supported")
                return supported
            } catch (e: Exception) {
                Log.w(TAG, "isSessionConfigurationSupported query failed: ${e.message}")
            }
        }
        return true
    }

    /**
     * Starts native camera capture with generation atomicity, decoupled resource teardown,
     * atomic resource attachment, and bounded availability timeout.
     */
    @SuppressLint("MissingPermission")
    fun startCapture(
        targetCameraId: String? = null,
        width: Int = 1280,
        height: Int = 720,
        fps: Int = 30,
        enableEncoder: Boolean = true,
        textureRegistry: TextureRegistry? = null,
        reservedGeneration: Int? = null
    ): Map<String, Any?> = synchronized(captureLifecycleLock) {
        val hasPermission = ContextCompat.checkSelfPermission(
            context.applicationContext,
            Manifest.permission.CAMERA
        ) == PackageManager.PERMISSION_GRANTED

        if (!hasPermission) {
            val err = "Camera permission not granted"
            coordinator.transitionState(CaptureState.ERROR, err)
            stateListener?.onError("PERMISSION_DENIED", err)
            throw SecurityException(err)
        }

        val selectedId = targetCameraId ?: coordinator.currentCameraId ?: run {
            val list = cameraManager.cameraIdList
            if (list.isEmpty()) throw IllegalStateException("No cameras available on device")
            list[0]
        }

        // 1. Advance generation and replace active context atomically under coordinator lock (Phase 21.6.3.2.2)
        val (sessionCtx, oldCtxToRelease) = coordinator.advanceGeneration(
            selectedId = selectedId,
            width = width,
            height = height,
            fps = fps,
            reservedGeneration = reservedGeneration
        )

        // 2. Perform native teardown of superseded generation OUTSIDE of lock to prevent HandlerThread deadlocks
        oldCtxToRelease?.releaseAll()

        // 3. If already capturing with matching configuration, return existing state immediately
        if (sessionCtx === coordinator.activeContext && coordinator.state == CaptureState.CAPTURING) {
            Log.i(TAG, "startCapture called while already CAPTURING with same configuration. Returning existing state.")
            return coordinator.getCaptureMetadata()
        }

        try {
            val (characteristics, aeFpsRange) = validateConfiguration(selectedId, width, height, fps)

            val facing = characteristics.get(CameraCharacteristics.LENS_FACING)
            val lens = when (facing) {
                CameraCharacteristics.LENS_FACING_FRONT -> "FRONT"
                CameraCharacteristics.LENS_FACING_BACK -> "BACK"
                CameraCharacteristics.LENS_FACING_EXTERNAL -> "EXTERNAL"
                else -> "UNKNOWN"
            }
            val orientation = characteristics.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 0
            coordinator.updateHardwareInfo(lens, orientation)

            startBackgroundThread()
            val handler = backgroundHandler ?: throw IllegalStateException("Background handler failed to start")

            // Bounded frame availability timeout runnable with strict generation isolation & deterministic arbitration (Phase 21.4.4)
            val timeoutRunnable = Runnable {
                val (errCode, msg) = if (sessionCtx.hasStartedCaptureRequest) {
                    Pair("PREVIEW_FRAME_TIMEOUT", "Camera preview frame timed out after capture request started")
                } else {
                    Pair("FRAME_START_TIMEOUT", "Camera hardware timed out waiting for initial frame start")
                }

                val resolution = coordinator.handleTimeout(sessionCtx, errCode, msg)
                when (resolution) {
                    TimeoutResolution.ACTIVELY_TIMED_OUT -> {
                        Log.e(TAG, "Timeout: $msg (gen=${sessionCtx.generation}, camera=$selectedId)")
                        sessionCtx.releaseAll()
                        stateListener?.onError(errCode, msg)
                    }
                    TimeoutResolution.PREVIEW_ALREADY_VERIFIED -> {
                        Log.i(TAG, "Timeout callback for gen ${sessionCtx.generation} ignored: preview frame already verified")
                    }
                    TimeoutResolution.STALE_SESSION_IGNORED -> {
                        Log.i(TAG, "Stale timeout callback for gen ${sessionCtx.generation} ignored; active generation is ${coordinator.generation}")
                        sessionCtx.releaseAll()
                    }
                }
            }

            // Atomically attach timeout to context
            val timeoutAttached = sessionCtx.attachTimeout(timeoutRunnable, handler)
            if (timeoutAttached) {
                coordinator.setActiveTimeout(timeoutRunnable)
                handler.postDelayed(timeoutRunnable, FRAME_START_TIMEOUT_MS)
            }

            // Allocate Flutter zero-copy surface texture if TextureRegistry is supplied
            if (textureRegistry != null) {
                val entry = textureRegistry.createSurfaceTexture()
                val surfaceTexture = entry.surfaceTexture()
                surfaceTexture.setDefaultBufferSize(width, height)
                val previewSrf = Surface(surfaceTexture)

                // Atomically attach preview resources; if context was stopped/cleaned up, they are immediately disposed
                val previewAttached = sessionCtx.attachPreviewResources(entry, surfaceTexture, previewSrf)
                if (!previewAttached) {
                    Log.w(TAG, "Preview resources rejected for generation ${sessionCtx.generation}: context already stopped or cleaned up")
                    return coordinator.getCaptureMetadata()
                }

                // Register OnFrameAvailableListener on SurfaceTexture tied strictly to this generation
                surfaceTexture.setOnFrameAvailableListener(object : SurfaceTexture.OnFrameAvailableListener {
                    override fun onFrameAvailable(st: SurfaceTexture) {
                        val isReady = coordinator.onPreviewFrameAvailable(sessionCtx)
                        if (isReady) {
                            sessionCtx.timeoutRunnable?.let { handler.removeCallbacks(it) }
                        }
                    }
                }, handler)
            } else if (!enableEncoder) {
                val err = "Cannot start capture without a preview texture or an active encoder"
                val applied = coordinator.handleHalError(sessionCtx, "INVALID_CONFIGURATION", err)
                sessionCtx.releaseAll()
                if (applied) {
                    stateListener?.onError("INVALID_CONFIGURATION", err)
                }
                throw IllegalArgumentException(err)
            }

            // Attempt MediaCodec H.264 Encoder preparation
            if (enableEncoder && coordinator.isGenerationActive(sessionCtx)) {
                try {
                    val encoder = MediaCodecEncoder(
                        width = width,
                        height = height,
                        fps = fps,
                        listener = object : EncodedFrameListener {
                            override fun onCodecConfig(spsPpsData: ByteArray) {
                                Log.d(TAG, "MediaCodec SPS/PPS config received (${spsPpsData.size} bytes)")
                                if (!coordinator.isGenerationActive(sessionCtx)) return
                                val copy = spsPpsData.copyOf()
                                latestSpsPpsConfig = copy
                                try {
                                    compositeVideoSink.onSpsPpsConfig(sessionCtx.generation, copy)
                                } catch (e: Exception) {
                                    Log.w(TAG, "Non-fatal sink SPS/PPS forwarding error: ${e.message}")
                                }
                            }

                            override fun onEncodedFrame(data: ByteArray, isKeyFrame: Boolean, timestampUs: Long) {
                                if (!coordinator.isGenerationActive(sessionCtx)) return
                                try {
                                    compositeVideoSink.onEncodedVideoFrame(
                                        EncodedVideoFramePacket(
                                            captureGeneration = sessionCtx.generation,
                                            spsPpsConfig = latestSpsPpsConfig,
                                            payload = data,
                                            isKeyFrame = isKeyFrame,
                                            presentationTimeUs = timestampUs
                                        )
                                    )
                                } catch (e: Exception) {
                                    Log.w(TAG, "Non-fatal sink frame forwarding error: ${e.message}")
                                }
                            }

                            override fun onFormatChanged(format: MediaFormat) {
                                Log.i(TAG, "MediaCodec output format changed: $format")
                            }

                            override fun onEncoderError(error: Exception) {
                                if (!coordinator.isGenerationActive(sessionCtx)) return
                                Log.w(TAG, "MediaCodec encoder runtime error: ${error.message}. Falling back to preview-only.")
                                sessionCtx.releaseEncoderOnly()
                            }
                        }
                    )
                    val inputSurface = encoder.prepare()
                    // Atomically attach encoder; if rejected, encoder and its surface are immediately disposed
                    val encAttached = sessionCtx.attachEncoder(encoder, inputSurface)
                    if (encAttached && coordinator.isGenerationActive(sessionCtx)) {
                        encoder.start()
                        Log.i(TAG, "MediaCodec surface-based H.264 encoder prepared (${width}x${height} @ ${fps}fps)")
                    } else if (encAttached) {
                        sessionCtx.releaseEncoderOnly()
                    } else {
                        Log.w(TAG, "MediaCodec encoder rejected: context already stopped, cleaned up, duplicate, or encoder disabled")
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "Failed to initialize MediaCodec encoder: ${e.message}. Reverting to preview-only fallback.")
                    sessionCtx.releaseEncoderOnly()
                }
            }

            // Open native Camera2 device
            cameraManager.openCamera(selectedId, object : CameraDevice.StateCallback() {
                override fun onOpened(camera: CameraDevice) {
                    val openedId = camera.id
                    val openedFacing = try {
                        val chars = cameraManager.getCameraCharacteristics(openedId)
                        when (chars.get(CameraCharacteristics.LENS_FACING)) {
                            CameraCharacteristics.LENS_FACING_FRONT -> "FRONT"
                            CameraCharacteristics.LENS_FACING_BACK -> "BACK"
                            CameraCharacteristics.LENS_FACING_EXTERNAL -> "EXTERNAL"
                            else -> "UNKNOWN"
                        }
                    } catch (_: Throwable) {
                        "UNKNOWN"
                    }
                    val openedOrientation = try {
                        val chars = cameraManager.getCameraCharacteristics(openedId)
                        chars.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 0
                    } catch (_: Throwable) {
                        0
                    }

                    // Validate generation authority before attaching CameraDevice (Phase 21.6.3.2.2)
                    if (!coordinator.isGenerationActive(sessionCtx)) {
                        Log.i(TAG, "Camera onOpened discarded before attach: generation ${sessionCtx.generation} is no longer active")
                        try { camera.close() } catch (_: Throwable) {}
                        sessionCtx.releaseAll()
                        return
                    }

                    // 1. Atomically attach CameraDevice under cleanupLock with duplicate protection
                    val cameraAttached = sessionCtx.attachCameraDevice(camera, openedFacing)
                    if (!cameraAttached) {
                        Log.w(TAG, "Camera device rejected on onOpened: context stopped, cleaned up, or duplicate attachment (gen=${sessionCtx.generation})")
                        return
                    }

                    coordinator.updateHardwareInfo(openedFacing, openedOrientation)

                    // 2. Authorize onOpened with coordinator under stateLock
                    val authorized = coordinator.authorizeOnOpened(sessionCtx)
                    if (!authorized) {
                        Log.i(TAG, "Camera onOpened discarded: generation ${sessionCtx.generation} is no longer active")
                        sessionCtx.releaseAll()
                        return
                    }

                    // 3. Re-validate authorization before entering session configuration
                    if (!coordinator.isGenerationActive(sessionCtx)) {
                        Log.i(TAG, "Generation invalidated prior to configureCaptureSession (gen=${sessionCtx.generation})")
                        sessionCtx.releaseAll()
                        return
                    }

                    configureCaptureSession(sessionCtx, camera, aeFpsRange, handler)
                }

                override fun onDisconnected(camera: CameraDevice) {
                    try { camera.close() } catch (_: Throwable) {}
                    val msg = "Camera $selectedId disconnected by OS"
                    val applied = coordinator.handleHalError(
                        sessionCtx,
                        "CAMERA_DISCONNECTED",
                        msg
                    )
                    if (applied) {
                        Log.w(TAG, msg)
                        sessionCtx.timeoutRunnable?.let { handler.removeCallbacks(it) }
                        sessionCtx.releaseAll()
                        stateListener?.onError("CAMERA_DISCONNECTED", msg)
                    } else {
                        Log.i(TAG, "Stale onDisconnected ignored for generation ${sessionCtx.generation}")
                        sessionCtx.releaseAll()
                    }
                }

                override fun onError(camera: CameraDevice, error: Int) {
                    try { camera.close() } catch (_: Throwable) {}
                    val errorName = when (error) {
                        ERROR_CAMERA_IN_USE -> "ERROR_CAMERA_IN_USE"
                        ERROR_MAX_CAMERAS_IN_USE -> "ERROR_MAX_CAMERAS_IN_USE"
                        ERROR_CAMERA_DISABLED -> "ERROR_CAMERA_DISABLED"
                        ERROR_CAMERA_DEVICE -> "ERROR_CAMERA_DEVICE"
                        ERROR_CAMERA_SERVICE -> "ERROR_CAMERA_SERVICE"
                        else -> "ERROR_UNKNOWN ($error)"
                    }
                    val msg = "Camera device error: $errorName"
                    val applied = coordinator.handleHalError(sessionCtx, "CAMERA_DEVICE_ERROR", msg)
                    if (applied) {
                        Log.e(TAG, msg)
                        sessionCtx.timeoutRunnable?.let { handler.removeCallbacks(it) }
                        sessionCtx.releaseAll()
                        stateListener?.onError("CAMERA_DEVICE_ERROR", msg)
                    } else {
                        Log.i(TAG, "Stale onError ignored for generation ${sessionCtx.generation}")
                        sessionCtx.releaseAll()
                    }
                }

                override fun onClosed(camera: CameraDevice) {
                    super.onClosed(camera)
                    Log.d(TAG, "Camera device closed terminally: ${camera.id} (gen=${sessionCtx.generation})")
                    sessionCtx.onCameraDeviceClosed(camera)
                }
            }, handler)

            return coordinator.getCaptureMetadata()
        } catch (e: Exception) {
            val msg = "startCapture failed: ${e.message}"
            Log.e(TAG, msg, e)
            val applied = coordinator.handleHalError(sessionCtx, "START_CAPTURE_FAILED", msg)
            sessionCtx.releaseAll()
            if (applied) {
                stateListener?.onError("START_CAPTURE_FAILED", msg)
            }
            throw e
        }
    }

    /**
     * Configures the Camera2 capture session with automatic fallback from dual-surface to preview-only
     * or encoder-only background persistence (Phase 21.5.1.2).
     */
    private fun configureCaptureSession(
        sessionCtx: CaptureSessionContext,
        camera: CameraDevice,
        aeFpsRange: Range<Int>,
        handler: Handler
    ) {
        val previewSrf = sessionCtx.previewSurface
        val encSrf = sessionCtx.encoderSurface

        if (previewSrf == null && encSrf == null) {
            val msg = "No capture surfaces available"
            val applied = coordinator.handleHalError(sessionCtx, "NO_SURFACES", msg)
            sessionCtx.timeoutRunnable?.let { handler.removeCallbacks(it) }
            sessionCtx.releaseAll()
            if (applied) {
                stateListener?.onError("NO_SURFACES", msg)
            }
            return
        }

        if (!coordinator.isGenerationActive(sessionCtx)) {
            Log.i(TAG, "configureCaptureSession discarded: generation ${sessionCtx.generation} is no longer active")
            sessionCtx.releaseAll()
            return
        }

        // Dual-surface eligibility check
        val canAttemptDualSurface = sessionCtx.isDualSurfaceActive &&
                previewSrf != null &&
                encSrf != null &&
                isDualSurfaceSessionSupported(camera, previewSrf, encSrf)

        if (sessionCtx.isDualSurfaceActive && previewSrf != null && !canAttemptDualSurface) {
            Log.w(TAG, "Dual-surface not supported by device HAL. Reverting to preview-only.")
            sessionCtx.releaseEncoderOnly()
        }

        val surfaces = mutableListOf<Surface>()
        if (previewSrf != null) {
            surfaces.add(previewSrf)
        }
        if (sessionCtx.isDualSurfaceActive && encSrf != null) {
            surfaces.add(encSrf)
        }

        val closureBarrier = SessionClosureBarrier(
            generation = sessionCtx.generation,
            sessionIndex = 0,
            owningDevice = camera,
            deviceGeneration = sessionCtx.generation,
            textureEntry = sessionCtx.textureEntry,
            surfaceTexture = sessionCtx.surfaceTexture,
            previewSurface = previewSrf
        )
        closureBarrier.bindOwningDevice(camera, sessionCtx.generation)

        try {
            camera.createCaptureSession(
                surfaces,
                object : CameraCaptureSession.StateCallback() {
                    override fun onConfigured(session: CameraCaptureSession) {
                        closureBarrier.bindSession(session)
                        // 1. Atomically attach CameraCaptureSession with SessionClosureBarrier under cleanupLock
                        val sessionAttached = sessionCtx.attachCaptureSession(session, closureBarrier)
                        if (!sessionAttached) {
                            Log.w(TAG, "Capture session rejected on onConfigured: context stopped, cleaned up, or duplicate attachment (gen=${sessionCtx.generation})")
                            return
                        }

                        // 2. Authorize onConfigured with coordinator under stateLock
                        val authorized = coordinator.authorizeOnConfigured(sessionCtx)
                        if (!authorized) {
                            Log.i(TAG, "Capture session onConfigured discarded: generation ${sessionCtx.generation} is no longer active")
                            sessionCtx.releaseAll()
                            return
                        }

                        // 3. Re-validate authorization before submitting repeating request
                        if (!coordinator.isGenerationActive(sessionCtx)) {
                            Log.i(TAG, "Generation invalidated prior to submitting repeating capture request (gen=${sessionCtx.generation})")
                            sessionCtx.releaseAll()
                            return
                        }

                        try {
                            val template = if (encSrf != null) {
                                CameraDevice.TEMPLATE_RECORD
                            } else {
                                CameraDevice.TEMPLATE_PREVIEW
                            }

                            val requestBuilder = camera.createCaptureRequest(template).apply {
                                if (previewSrf != null) {
                                    addTarget(previewSrf)
                                }
                                if (sessionCtx.isDualSurfaceActive && encSrf != null) {
                                    addTarget(encSrf)
                                }
                                set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, aeFpsRange)
                                set(CaptureRequest.CONTROL_MODE, CameraMetadata.CONTROL_MODE_AUTO)
                                set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO)
                                set(CaptureRequest.CONTROL_AE_MODE, CameraMetadata.CONTROL_AE_MODE_ON)
                            }

                            if (!coordinator.isGenerationActive(sessionCtx)) {
                                sessionCtx.releaseAll()
                                return
                            }

                            // Tracking request start via onCaptureStarted
                            session.setRepeatingRequest(
                                requestBuilder.build(),
                                object : CameraCaptureSession.CaptureCallback() {
                                    override fun onCaptureStarted(
                                        session: CameraCaptureSession,
                                        request: CaptureRequest,
                                        timestamp: Long,
                                        frameNumber: Long
                                    ) {
                                        val isReady = coordinator.onCaptureRequestStarted(sessionCtx, timestamp, frameNumber)
                                        if (isReady) {
                                            sessionCtx.timeoutRunnable?.let { handler.removeCallbacks(it) }
                                        } else if (previewSrf == null && encSrf != null) {
                                            // In encoder-only background capture, no preview frames arrive
                                            coordinator.transitionSessionState(sessionCtx, CaptureState.CAPTURING)
                                            sessionCtx.timeoutRunnable?.let { handler.removeCallbacks(it) }
                                        }
                                    }

                                    override fun onCaptureFailed(
                                        session: CameraCaptureSession,
                                        request: CaptureRequest,
                                        failure: CaptureFailure
                                    ) {
                                        if (!coordinator.isGenerationActive(sessionCtx)) return
                                        Log.w(TAG, "Repeating capture request failed: reason=${failure.reason}")
                                    }
                                },
                                handler
                            )
                        } catch (e: Exception) {
                            val msg = "Failed to start repeating capture request: ${e.message}"
                            Log.e(TAG, msg, e)
                            val applied = coordinator.handleHalError(sessionCtx, "CAPTURE_REQUEST_FAILED", msg)
                            sessionCtx.timeoutRunnable?.let { handler.removeCallbacks(it) }
                            sessionCtx.releaseAll()
                            if (applied) {
                                stateListener?.onError("CAPTURE_REQUEST_FAILED", msg)
                            }
                        }
                    }

                    override fun onConfigureFailed(session: CameraCaptureSession) {
                        closureBarrier.onConfigurationFailed(session, sessionCtx.generation)

                        if (!coordinator.isGenerationActive(sessionCtx)) {
                            Log.i(TAG, "Stale onConfigureFailed discarded for generation ${sessionCtx.generation}")
                            sessionCtx.releaseAll()
                            return
                        }

                        // If dual-surface failed, attempt fallback to preview-only
                        if (sessionCtx.isDualSurfaceActive) {
                            Log.w(TAG, "Dual-surface session configuration failed. Attempting preview-only fallback.")
                            sessionCtx.releaseEncoderOnly()
                            if (coordinator.isGenerationActive(sessionCtx)) {
                                try {
                                    configureCaptureSession(sessionCtx, camera, aeFpsRange, handler)
                                    return
                                } catch (e: Exception) {
                                    Log.e(TAG, "Preview-only fallback configuration failed: ${e.message}")
                                }
                            } else {
                                sessionCtx.releaseAll()
                                return
                            }
                        }

                        // Preview-only also failed or initial configuration failed
                        val msg = "Camera capture session configuration failed"
                        val applied = coordinator.handleHalError(sessionCtx, "SESSION_CONFIGURE_FAILED", msg)
                        if (applied) {
                            Log.e(TAG, msg)
                            sessionCtx.timeoutRunnable?.let { handler.removeCallbacks(it) }
                            sessionCtx.releaseAll()
                            stateListener?.onError("SESSION_CONFIGURE_FAILED", msg)
                        } else {
                            sessionCtx.releaseAll()
                        }
                    }

                    override fun onClosed(session: CameraCaptureSession) {
                        super.onClosed(session)
                        Log.d(TAG, "Camera capture session closed (gen=${sessionCtx.generation})")
                        closureBarrier.onSessionClosed(session)
                    }
                },
                handler
            )
        } catch (e: Exception) {
            val msg = "Failed to create capture session: ${e.message}"
            Log.e(TAG, msg, e)
            val applied = coordinator.handleHalError(sessionCtx, "SESSION_CREATION_FAILED", msg)
            sessionCtx.timeoutRunnable?.let { handler.removeCallbacks(it) }
            sessionCtx.releaseAll()
            if (applied) {
                stateListener?.onError("SESSION_CREATION_FAILED", msg)
            }
        }
    }

    val currentGeneration: Int
        get() = coordinator.activeContext?.generation ?: coordinator.generation

    /**
     * Stops native camera capture safely and releases all generation resources outside of stateLock. Idempotent.
     * If targetGeneration is provided and does not match the active session context, the stop operation is skipped (Phase 21.5.1.6).
     */
    fun stopCapture(targetGeneration: Int? = null): Boolean = synchronized(captureLifecycleLock) {
        val (ctxToRelease, didStop) = coordinator.stopSession(targetGeneration)
        if (!didStop) {
            Log.d(TAG, "stopCapture: targetGeneration=$targetGeneration skipped (already stopped or generation moved)")
            return false
        }

        ctxToRelease?.let { ctx ->
            backgroundHandler?.let { handler ->
                ctx.timeoutRunnable?.let { handler.removeCallbacks(it) }
            }
            // Perform native resource teardown OUTSIDE of stateLock to prevent HandlerThread deadlocks
            ctx.releaseAll()
            latestSpsPpsConfig = null
            try {
                compositeVideoSink.onCaptureGenerationInvalidated(ctx.generation, "CAPTURE_STOPPED")
            } catch (_: Exception) {}
        }

        if (coordinator.evaluateSupervisorShutdownDecision().shouldStopSupervisor) {
            stopBackgroundThread()
        }
        return true
    }

    /**
     * Scoped teardown for a specific capture generation (Phase 21.5.1.6).
     * Prevents an old teardown worker from stopping a newer capture generation on the same engine.
     */
    fun stopCaptureForGeneration(targetGeneration: Int): Boolean {
        return stopCapture(targetGeneration)
    }

    /**
     * Switches camera lens / ID safely during active capture or standby.
     */
    fun switchCamera(
        newCameraId: String,
        width: Int = coordinator.currentWidth,
        height: Int = coordinator.currentHeight,
        fps: Int = coordinator.currentFps
    ): Map<String, Any?> {
        val wasCapturing = (coordinator.state == CaptureState.CAPTURING ||
                coordinator.state == CaptureState.OPENING ||
                coordinator.state == CaptureState.CONFIGURING)
        stopCapture()
        if (wasCapturing) {
            startCapture(
                targetCameraId = newCameraId,
                width = width,
                height = height,
                fps = fps
            )
        }
        return coordinator.getCaptureMetadata()
    }

    /**
     * Attaches a new Flutter preview surface texture from the given TextureRegistry (Phase 21.5.1.4).
     * Reconfigures a replacement CameraCaptureSession configured with the new preview surface
     * (+ active encoder surface if present).
     * Binds the new preview surfaces to a SessionClosureBarrier.
     * Keeps the existing session and surfaces valid until replacement is configured and old session
     * has completed asynchronous closure via onClosed().
     */
    fun attachPreview(textureRegistry: TextureRegistry): Map<String, Any?> {
        val sessionCtx = coordinator.activeContext
        if (sessionCtx == null || sessionCtx.isStopped || sessionCtx.isReleased) {
            Log.w(TAG, "attachPreview called but no active session context exists")
            return coordinator.getCaptureMetadata()
        }

        startBackgroundThread()
        val handler = backgroundHandler ?: run {
            Log.e(TAG, "attachPreview: backgroundHandler is null")
            return coordinator.getCaptureMetadata()
        }

        try {
            val entry = textureRegistry.createSurfaceTexture()
            val surfaceTexture = entry.surfaceTexture()
            surfaceTexture.setDefaultBufferSize(sessionCtx.width, sessionCtx.height)
            val newPreviewSrf = Surface(surfaceTexture)

            val camera = sessionCtx.cameraDevice
            val newBarrier = SessionClosureBarrier(
                generation = sessionCtx.generation,
                sessionIndex = 1,
                owningDevice = camera,
                deviceGeneration = sessionCtx.generation,
                textureEntry = entry,
                surfaceTexture = surfaceTexture,
                previewSurface = newPreviewSrf
            )
            camera?.let { newBarrier.bindOwningDevice(it, sessionCtx.generation) }

            if (camera != null && coordinator.isGenerationActive(sessionCtx)) {
                // CameraDevice is opened: configure a replacement session with the new preview surface (+ encoder if active)
                val newSurfaces = mutableListOf<Surface>(newPreviewSrf)
                if (sessionCtx.isDualSurfaceActive && sessionCtx.encoderSurface != null) {
                    newSurfaces.add(sessionCtx.encoderSurface!!)
                }

                camera.createCaptureSession(
                    newSurfaces,
                    object : CameraCaptureSession.StateCallback() {
                        override fun onConfigured(newSession: CameraCaptureSession) {
                            newBarrier.bindSession(newSession)
                            if (!coordinator.isGenerationActive(sessionCtx)) {
                                try { newSession.close() } catch (_: Throwable) {}
                                newBarrier.onConfigurationFailed(newSession, sessionCtx.generation)
                                return
                            }

                            // 1. Atomically replace capture session and register new barrier on context
                            // The old barrier moves into pendingClosureBarriers!
                            val oldSession = sessionCtx.replaceCaptureSession(newSession, newBarrier)

                            // 2. Clear old preview pointers and assign new ones under lock
                            val oldResources = sessionCtx.replacePreviewResources(entry, surfaceTexture, newPreviewSrf)

                            // 3. Close old session outside locks
                            // CRITICAL HAL INVARIANT: The old surfaces (oldResources) MUST NOT be released here!
                            // They are encapsulated in oldSession's SessionClosureBarrier and will be released
                            // strictly when oldSession's onClosed() callback fires!
                            try { oldSession?.close() } catch (_: Throwable) {}

                            // If oldSession was already null, ensure oldResources are safely released
                            if (oldSession == null) {
                                try { oldResources?.second?.setOnFrameAvailableListener(null) } catch (_: Throwable) {}
                                try { oldResources?.third?.release() } catch (_: Throwable) {}
                                try { oldResources?.first?.release() } catch (_: Throwable) {}
                            }

                            // 4. Register frame listener on the new surface texture
                            surfaceTexture.setOnFrameAvailableListener(object : SurfaceTexture.OnFrameAvailableListener {
                                override fun onFrameAvailable(st: SurfaceTexture) {
                                    val isReady = coordinator.onPreviewFrameAvailable(sessionCtx)
                                    if (isReady) {
                                        sessionCtx.timeoutRunnable?.let { handler.removeCallbacks(it) }
                                    }
                                }
                            }, handler)

                            // 5. Submit repeating capture request targeting new preview surface (+ encoder surface)
                            try {
                                val template = if (sessionCtx.encoderSurface != null) {
                                    CameraDevice.TEMPLATE_RECORD
                                } else {
                                    CameraDevice.TEMPLATE_PREVIEW
                                }
                                val requestBuilder = camera.createCaptureRequest(template).apply {
                                    addTarget(newPreviewSrf)
                                    if (sessionCtx.isDualSurfaceActive && sessionCtx.encoderSurface != null) {
                                        addTarget(sessionCtx.encoderSurface!!)
                                    }
                                    set(CaptureRequest.CONTROL_MODE, CameraMetadata.CONTROL_MODE_AUTO)
                                    set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO)
                                    set(CaptureRequest.CONTROL_AE_MODE, CameraMetadata.CONTROL_AE_MODE_ON)
                                }
                                newSession.setRepeatingRequest(
                                    requestBuilder.build(),
                                    object : CameraCaptureSession.CaptureCallback() {
                                        override fun onCaptureStarted(
                                            session: CameraCaptureSession,
                                            request: CaptureRequest,
                                            timestamp: Long,
                                            frameNumber: Long
                                        ) {
                                            coordinator.onCaptureRequestStarted(sessionCtx, timestamp, frameNumber)
                                        }
                                    },
                                    handler
                                )
                                coordinator.transitionSessionState(sessionCtx, CaptureState.CAPTURING)
                            } catch (e: Exception) {
                                Log.e(TAG, "attachPreview: failed submitting repeating request: ${e.message}", e)
                                coordinator.transitionSessionState(sessionCtx, CaptureState.ERROR, e.message)
                            }
                        }

                        override fun onConfigureFailed(failedSession: CameraCaptureSession) {
                            try { failedSession.close() } catch (_: Throwable) {}
                            newBarrier.onConfigurationFailed(failedSession, sessionCtx.generation)

                            if (!coordinator.isGenerationActive(sessionCtx)) return
                            Log.w(TAG, "attachPreview: replacement session configuration failed for gen ${sessionCtx.generation}")
                            if (sessionCtx.captureSession == null) {
                                coordinator.transitionSessionState(
                                    sessionCtx,
                                    CaptureState.DEGRADED_NO_PREVIEW,
                                    "Failed to configure camera session for preview attachment"
                                )
                            }
                        }

                        override fun onClosed(session: CameraCaptureSession) {
                            super.onClosed(session)
                            newBarrier.onSessionClosed(session)
                        }
                    },
                    handler
                )
            } else {
                // CameraDevice not yet opened: attach resources directly to context
                val attached = sessionCtx.attachPreviewResources(entry, surfaceTexture, newPreviewSrf)
                if (!attached) {
                    Log.w(TAG, "attachPreview: preview resources rejected for gen ${sessionCtx.generation}")
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "attachPreview failed: ${e.message}", e)
        }

        return coordinator.getCaptureMetadata()
    }

    /**
     * Detaches the Flutter preview surface texture safely (Phase 21.5.1.4).
     *
     * A. If MediaCodec encoder is active:
     *    1. Creates a replacement CameraCaptureSession configured ONLY with encoderSurface.
     *    2. Waits for new session configuration before closing old session.
     *    3. Defers old preview surface release strictly to oldSession's onClosed() callback.
     *    4. Encoder streaming continues uninterrupted.
     *
     * B. If no encoder is active:
     *    1. Closes existing session and defers preview surface release to onClosed().
     *    2. Transitions to DEGRADED_NO_PREVIEW while keeping CameraDevice open.
     */
    fun detachPreview(): Boolean {
        val sessionCtx = coordinator.activeContext ?: return true
        if (!coordinator.isGenerationActive(sessionCtx)) return true

        val hasEncoder = sessionCtx.isDualSurfaceActive && sessionCtx.encoderSurface != null
        val camera = sessionCtx.cameraDevice
        val handler = backgroundHandler

        if (hasEncoder && camera != null && handler != null) {
            // Case A: Encoder active: reconfigure Camera2 session with encoderSurface alone
            try {
                // Invalidate or stop old repeating request
                try { sessionCtx.captureSession?.stopRepeating() } catch (_: Throwable) {}

                val encoderOnlyBarrier = SessionClosureBarrier(
                    generation = sessionCtx.generation,
                    sessionIndex = 2,
                    owningDevice = camera,
                    deviceGeneration = sessionCtx.generation
                )
                encoderOnlyBarrier.bindOwningDevice(camera, sessionCtx.generation)

                camera.createCaptureSession(
                    listOf(sessionCtx.encoderSurface!!),
                    object : CameraCaptureSession.StateCallback() {
                        override fun onConfigured(newSession: CameraCaptureSession) {
                            encoderOnlyBarrier.bindSession(newSession)
                            if (!coordinator.isGenerationActive(sessionCtx)) {
                                try { newSession.close() } catch (_: Throwable) {}
                                encoderOnlyBarrier.onConfigurationFailed(newSession, sessionCtx.generation)
                                return
                            }

                            // 1. Atomically replace capture session
                            // Old barrier moves into pendingClosureBarriers
                            val oldSession = sessionCtx.replaceCaptureSession(newSession, encoderOnlyBarrier)

                            // 2. Clear active preview pointers from context without destroying surfaces
                            sessionCtx.clearActivePreviewPointers()

                            // 3. Initiate closure of old session
                            // CRITICAL HAL INVARIANT: Preview surfaces are NOT released here!
                            // They are held by oldSession's SessionClosureBarrier and will be released
                            // strictly when oldSession's onClosed() callback fires!
                            try { oldSession?.close() } catch (_: Throwable) {}

                            // If oldSession was already null, ensure previous preview is detached
                            if (oldSession == null) {
                                sessionCtx.detachPreviewOnly()
                            }

                            // 4. Start repeating request targeting ONLY encoderSurface
                            try {
                                val requestBuilder = camera.createCaptureRequest(CameraDevice.TEMPLATE_RECORD).apply {
                                    addTarget(sessionCtx.encoderSurface!!)
                                    set(CaptureRequest.CONTROL_MODE, CameraMetadata.CONTROL_MODE_AUTO)
                                    set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO)
                                    set(CaptureRequest.CONTROL_AE_MODE, CameraMetadata.CONTROL_AE_MODE_ON)
                                }
                                newSession.setRepeatingRequest(
                                    requestBuilder.build(),
                                    object : CameraCaptureSession.CaptureCallback() {
                                        override fun onCaptureStarted(
                                            session: CameraCaptureSession,
                                            request: CaptureRequest,
                                            timestamp: Long,
                                            frameNumber: Long
                                        ) {
                                            // Encoder background streaming confirmed
                                        }
                                    },
                                    handler
                                )
                                coordinator.transitionSessionState(sessionCtx, CaptureState.CAPTURING)
                                Log.i(TAG, "Encoder-only replacement session operational; preview released via onClosed barrier")
                            } catch (e: Exception) {
                                Log.e(TAG, "Failed submitting repeating request to encoder-only session: ${e.message}", e)
                                coordinator.transitionSessionState(sessionCtx, CaptureState.ERROR, e.message)
                            }
                        }

                        override fun onConfigureFailed(failedSession: CameraCaptureSession) {
                            try { failedSession.close() } catch (_: Throwable) {}
                            encoderOnlyBarrier.onConfigurationFailed(failedSession, sessionCtx.generation)

                            if (!coordinator.isGenerationActive(sessionCtx)) return
                            Log.w(TAG, "detachPreview: encoder-only session configuration failed")
                            sessionCtx.closeSessionAndDetachPreviewWithBarrier {
                                coordinator.transitionSessionState(
                                    sessionCtx,
                                    CaptureState.DEGRADED_NO_PREVIEW,
                                    "Failed to configure encoder-only session after preview detach"
                                )
                            }
                        }

                        override fun onClosed(session: CameraCaptureSession) {
                            super.onClosed(session)
                            encoderOnlyBarrier.onSessionClosed(session)
                        }
                    },
                    handler
                )
            } catch (e: Exception) {
                Log.e(TAG, "detachPreview: error creating encoder-only session: ${e.message}", e)
                sessionCtx.closeSessionAndDetachPreviewWithBarrier {
                    coordinator.transitionSessionState(
                        sessionCtx,
                        CaptureState.DEGRADED_NO_PREVIEW,
                        "Error reconfiguring encoder-only session: ${e.message}"
                    )
                }
            }
        } else {
            // Case B: No encoder active: close session with barrier, releasing preview surfaces strictly upon onClosed()
            sessionCtx.closeSessionAndDetachPreviewWithBarrier {
                coordinator.transitionSessionState(
                    sessionCtx,
                    CaptureState.DEGRADED_NO_PREVIEW,
                    "Flutter preview detached and no active encoder available for background capture"
                )
            }
            coordinator.transitionSessionState(
                sessionCtx,
                CaptureState.DEGRADED_NO_PREVIEW,
                "Flutter preview detached and no active encoder available for background capture"
            )
            Log.i(TAG, "Preview detached without active encoder; session closure initiated with onClosed barrier")
        }

        return true
    }

    /**
     * Full engine disposal on Activity teardown.
     */
    fun release() {
        stopCapture()
        stateListener = null
        coordinator.stateListener = null
    }
}
