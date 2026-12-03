package net.remotenode.fileserver.camera

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.camera2.CameraAccessException
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import net.remotenode.fileserver.PlatformSupervisorService

/**
 * CameraEngineHandler — Native Android Camera Platform Channel Handler (Phase 21.3 / 21.4)
 *
 * Implements:
 * 1. Native camera capability discovery via Camera2 CameraCharacteristics.
 * 2. Granular runtime permission flows for CAMERA and RECORD_AUDIO.
 * 3. Native camera capture engine control (startCapture, stopCapture, switchCamera, getCaptureState).
 * 4. Flutter TextureRegistry integration returning hardware-accelerated textureId.
 * 5. Multi-surface pipeline delivering frames to preview and MediaCodec H.264 surface encoder.
 *
 * ARCHITECTURAL SAFETY GUARANTEES:
 * 1. Hardware capability discovery strictly reads HAL metadata and NEVER opens a camera device.
 * 2. Logical cameras vs physical camera sensors are distinguished (API 28+).
 * 3. Permission callbacks are completed exactly once without concurrency leaks.
 * 4. Camera capture engine manages state transitions: IDLE, OPENING, CONFIGURING, CAPTURING, STOPPING, ERROR.
 * 5. Monotonic session generation discards stale callbacks on stop or switch.
 * 6. Decoupled from network streaming: frames remain local and camera is NOT reported as streaming.
 * 7. Storage engine, channels, and credentials are completely isolated and untouched.
 */
class CameraEngineHandler(
    private val activity: Activity,
    private val flutterEngine: FlutterEngine
) : MethodChannel.MethodCallHandler {

    companion object {
        const val CHANNEL_NAME = "camera_engine"
        const val LEGACY_CHANNEL_NAME = "net.remotenode.fileserver/camera_engine"

        const val REQUEST_CAMERA_PERMISSION = 201
        const val REQUEST_RECORD_AUDIO_PERMISSION = 202

        private const val PREFS_CAMERA_PERMS = "net.remotenode.camera_permissions"
        private const val KEY_CAMERA_REQUEST_COUNT = "camera_request_count"
        private const val KEY_MIC_REQUEST_COUNT = "mic_request_count"
        private const val KEY_CAMERA_REQUESTED_BEFORE = "camera_requested_before"
        private const val KEY_MIC_REQUESTED_BEFORE = "mic_requested_before"

        @Volatile
        private var instance: CameraEngineHandler? = null

        fun register(activity: Activity, flutterEngine: FlutterEngine): CameraEngineHandler {
            val handler = CameraEngineHandler(activity, flutterEngine)
            instance = handler

            // Register primary channel as specified in Phase 21.3 / 21.4
            val primaryChannel = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, CHANNEL_NAME)
            primaryChannel.setMethodCallHandler(handler)
            handler.primaryChannel = primaryChannel

            // Register namespaced alias for symmetry with server_engine and secure_storage
            val legacyChannel = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, LEGACY_CHANNEL_NAME)
            legacyChannel.setMethodCallHandler(handler)
            handler.legacyChannel = legacyChannel

            return handler
        }

        fun handleRequestPermissionsResult(
            requestCode: Int,
            permissions: Array<out String>,
            grantResults: IntArray
        ): Boolean {
            return instance?.onRequestPermissionsResult(requestCode, permissions, grantResults) ?: false
        }

        fun cleanUp() {
            instance?.cleanUp()
            instance = null
        }
    }

    private var primaryChannel: MethodChannel? = null
    private var legacyChannel: MethodChannel? = null
    private var pendingCameraResult: MethodChannel.Result? = null
    private var pendingMicResult: MethodChannel.Result? = null
    @Volatile
    private var isCleanedUp: Boolean = false

    private fun ensureEngineStateListener() {
        if (!isCleanedUp && captureEngine.stateListener !== captureStateListener) {
            captureEngine.stateListener = captureStateListener
        }
    }

    val captureStateListener: CaptureStateListener = object : CaptureStateListener {
        override fun onStateChanged(state: CaptureState, metadata: Map<String, Any?>) {
            val eventGen = (metadata["generation"] as? Number)?.toInt()
            if (state == CaptureState.IDLE || state == CaptureState.ERROR) {
                stopSupervisorIfNoActiveOrPendingCapture(expectedGeneration = eventGen)
                PlatformSupervisorService.stopCameraResourceMonitoringIfCameraIdle(captureEngine.coordinator)
            } else {
                PlatformSupervisorService.updateCameraResourceMonitoringGeneration(eventGen)
            }
            activity.runOnUiThread {
                try {
                    primaryChannel?.invokeMethod("onCaptureStateChanged", metadata)
                    legacyChannel?.invokeMethod("onCaptureStateChanged", metadata)
                } catch (_: Exception) {}
            }
        }

        override fun onError(errorCode: String, errorMessage: String) {
            stopSupervisorIfNoActiveOrPendingCapture(expectedGeneration = null)
            PlatformSupervisorService.stopCameraResourceMonitoringIfCameraIdle(captureEngine.coordinator)
            activity.runOnUiThread {
                try {
                    val payload = mapOf(
                        "code" to errorCode,
                        "message" to errorMessage
                    )
                    primaryChannel?.invokeMethod("onCaptureError", payload)
                    legacyChannel?.invokeMethod("onCaptureError", payload)
                } catch (_: Exception) {}
            }
        }
    }

    private val resourceTelemetryListener: ResourceTelemetryListener = object : ResourceTelemetryListener {
        override fun onResourceTelemetryChanged(snapshot: ResourceTelemetrySnapshot) {
            if (isCleanedUp) return
            val map = snapshot.toMap()
            activity.runOnUiThread {
                if (isCleanedUp) return@runOnUiThread
                try {
                    primaryChannel?.invokeMethod("onResourcePressureChanged", map)
                    legacyChannel?.invokeMethod("onResourcePressureChanged", map)
                } catch (_: Exception) {}
            }
        }
    }

    private val signalingUiListener: SignalingUiStateListener = SignalingUiStateListener { connected, reconnecting, exhausted, reason ->
        if (isCleanedUp) return@SignalingUiStateListener
        val stateName = when {
            connected -> "CONNECTED"
            reconnecting -> "RECONNECTING"
            exhausted -> "ERROR"
            reason == "CONNECTING" -> "CONNECTING"
            else -> "DISCONNECTED"
        }
        val payload = mapOf(
            "state" to stateName,
            "connected" to connected,
            "reconnecting" to reconnecting,
            "exhausted" to exhausted,
            "reason" to reason
        )
        activity.runOnUiThread {
            if (isCleanedUp) return@runOnUiThread
            try {
                primaryChannel?.invokeMethod("onSignalingStateChanged", payload)
                legacyChannel?.invokeMethod("onSignalingStateChanged", payload)
            } catch (_: Exception) {}
        }
    }

    // Native Camera2 Capture Engine (Phase 21.4 / 21.5.1.1 / 21.5.1.2)
    // Strong service ownership managed via PlatformSupervisorService.
    // If an engine is already running in the background supervisor, reuse it.
    private val captureEngine: CameraCaptureEngine =
        PlatformSupervisorService.getActiveCameraEngine() ?: CameraCaptureEngine(
            context = activity.applicationContext,
            stateListener = captureStateListener
        ).also {
            PlatformSupervisorService.attachActiveCameraEngine(it)
        }

    init {
        captureEngine.stateListener = captureStateListener
        PlatformSupervisorService.ensureNativeWebRtcInitialized(activity.applicationContext)
        captureEngine.attachEncodedVideoSink(PlatformSupervisorService.mediaSessionCoordinator)
        PlatformSupervisorService.setResourceTelemetryUiListener(resourceTelemetryListener)
        PlatformSupervisorService.setSignalingStateUiListener(signalingUiListener)
        // If supervisor already has camera running, reattach preview to this new Flutter engine (Phase 21.5.1.2)
        if (PlatformSupervisorService.isCameraActive) {
            PlatformSupervisorService.startCameraResourceMonitoring(
                context = activity.applicationContext,
                captureGeneration = captureEngine.currentGeneration
            )
            try {
                captureEngine.attachPreview(flutterEngine.renderer)
            } catch (_: Exception) {}
        }
    }

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "checkCameraPermission" -> checkCameraPermission(result)
            "requestCameraPermission" -> requestCameraPermission(result)
            "checkMicrophonePermission" -> checkMicrophonePermission(result)
            "requestMicrophonePermission" -> requestMicrophonePermission(result)
            "openAppSettings" -> openAppSettings(result)
            "discoverCameras", "getCameraCapabilities" -> discoverCameras(result)
            "startCapture" -> handleStartCapture(call, result)
            "stopCapture" -> handleStopCapture(call, result)
            "switchCamera" -> handleSwitchCamera(call, result)
            "getCaptureState" -> handleGetCaptureState(result)
            "attachPreview" -> handleAttachPreview(result)
            "detachPreview" -> handleDetachPreview(result)
            "getResourceTelemetry" -> handleGetResourceTelemetry(result)
            "getMediaTransportFoundationState" -> handleGetMediaTransportFoundationState(result)
            "connectSignaling" -> handleConnectSignaling(call, result)
            "disconnectSignaling" -> handleDisconnectSignaling(call, result)
            else -> result.notImplemented()
        }
    }

    private fun handleStartCapture(call: MethodCall, result: MethodChannel.Result) {
        ensureEngineStateListener()
        // Step 1: Validate runtime camera permission
        val isGranted = ContextCompat.checkSelfPermission(
            activity,
            Manifest.permission.CAMERA
        ) == PackageManager.PERMISSION_GRANTED
        if (!isGranted) {
            result.error("PERMISSION_DENIED", "Camera permission is required to start camera capture", null)
            return
        }

        val cameraId = call.argument<String>("cameraId")
        val width = call.argument<Int>("width") ?: 1280
        val height = call.argument<Int>("height") ?: 720
        val fps = call.argument<Int>("fps") ?: 30
        val enableEncoder = call.argument<Boolean>("enableEncoder") ?: true

        // Reserve pending start generation atomically with supervisor generation BEFORE asynchronous FGS promotion
        // (Phase 21.6.3.2.2 / Phase 21.6.3.2.10)
        val reservedGen = PlatformSupervisorService.reserveCameraStart(
            coordinator = captureEngine.coordinator,
            selectedId = cameraId ?: "0",
            width = width,
            height = height,
            fps = fps
        )
        val monitoringGen = PlatformSupervisorService.startCameraResourceMonitoring(
            context = activity.applicationContext,
            captureGeneration = reservedGen
        )

        // Step 2: Request foreground promotion with CAMERA service type.
        // Camera2 is NOT opened until PlatformSupervisorService confirms successful FGS promotion!
        PlatformSupervisorService.requestCameraForegroundPromotion(activity) { success, errorCode, errorMessage ->
            activity.runOnUiThread {
                if (!success) {
                    cleanupFailedStart(reservedGen, monitoringGen)
                    val code = errorCode ?: "CAMERA_FGS_REJECTED"
                    val msg = errorMessage ?: "Foreground service promotion failed for camera"
                    result.error(code, msg, null)
                    return@runOnUiThread
                }

                // Check if reserved generation is still valid (not cancelled/stopped during promotion)
                if (!captureEngine.coordinator.isPendingStartValid(reservedGen)) {
                    stopResourceMonitoringIfIdle(monitoringGen)
                    stopSupervisorIfNoActiveOrPendingCapture(expectedGeneration = reservedGen)
                    result.error("CAPTURE_CANCELLED", "Capture start was cancelled or superseded during foreground promotion", null)
                    return@runOnUiThread
                }

                // Step 3: ONLY AFTER SUCCESSFUL PROMOTION, open Camera2 hardware and start capture
                try {
                    val metadata = captureEngine.startCapture(
                        targetCameraId = cameraId,
                        width = width,
                        height = height,
                        fps = fps,
                        enableEncoder = enableEncoder,
                        textureRegistry = flutterEngine.renderer,
                        reservedGeneration = reservedGen
                    )
                    PlatformSupervisorService.attachActiveCameraEngine(captureEngine)
                    val codecName = metadata["codecName"] as? String
                    val isHw = (metadata["isHardwareAccelerated"] as? Boolean) ?: false
                    PlatformSupervisorService.nativeWebRtcPeerAdapter.updateCaptureGenerationContext(
                        cameraId = (metadata["cameraId"] as? String) ?: cameraId ?: "",
                        generation = (metadata["captureGeneration"] as? Int) ?: captureEngine.currentGeneration,
                        isHardwareEncoder = isHw
                    )
                    PlatformSupervisorService.mediaSessionCoordinator.updateEncoderMetadata(
                        isHardwareEncoderAvailable = isHw || (!codecName.isNullOrBlank() && codecName != "NONE" && codecName != "UNKNOWN"),
                        selectedCodecName = codecName,
                        isBrowserCodecCompatibilityVerified = false
                    )
                    result.success(metadata)
                } catch (e: CommitRejectionException) {
                    cleanupFailedStart(reservedGen, monitoringGen)
                    result.error("COMMIT_REJECTED", e.message, mapOf("cause" to "CommitRejectionException"))
                } catch (e: SecurityException) {
                    cleanupFailedStart(reservedGen, monitoringGen)
                    result.error("PERMISSION_DENIED", e.message, null)
                } catch (e: IllegalArgumentException) {
                    cleanupFailedStart(reservedGen, monitoringGen)
                    result.error("INVALID_CONFIGURATION", e.message, null)
                } catch (e: Exception) {
                    cleanupFailedStart(reservedGen, monitoringGen)
                    result.error("CAPTURE_ERROR", e.localizedMessage, mapOf("cause" to e.javaClass.simpleName))
                }
            }
        }
    }

    private fun stopResourceMonitoringIfIdle(monitoringGen: Long? = null) {
        PlatformSupervisorService.stopCameraResourceMonitoringIfCameraIdle(
            coordinator = captureEngine.coordinator,
            expectedMonitoringGeneration = monitoringGen
        )
    }

    private fun cleanupFailedStart(reservedGen: Int, monitoringGen: Long) {
        captureEngine.coordinator.abortPendingStart(reservedGen)
        stopResourceMonitoringIfIdle(monitoringGen)
        stopSupervisorIfNoActiveOrPendingCapture(expectedGeneration = reservedGen)
    }

    private fun stopSupervisorIfNoActiveOrPendingCapture(expectedGeneration: Int? = null) {
        val coordinator = captureEngine.coordinator
        val decision = coordinator.evaluateSupervisorShutdownDecision(expectedGeneration)
        if (!decision.shouldStopSupervisor) {
            return
        }
        PlatformSupervisorService.onCameraStopped(
            context = activity.applicationContext,
            coordinator = coordinator,
            decision = decision
        )
    }

    private fun handleStopCapture(call: MethodCall, result: MethodChannel.Result) {
        ensureEngineStateListener()
        try {
            val targetGeneration = call.argument<Int>("generation")
            val stopped = captureEngine.stopCapture(targetGeneration = targetGeneration)
            // Supervisor shutdown is authorized ONLY if stop actually succeeded
            // AND there is no active or pending capture remaining (Phase 21.6.3.2.2 / Phase 21.6.3.2.9 / Phase 21.6.3.2.10)
            if (stopped) {
                stopResourceMonitoringIfIdle()
                stopSupervisorIfNoActiveOrPendingCapture(expectedGeneration = targetGeneration)
            }
            result.success(stopped)
        } catch (e: Exception) {
            result.error("STOP_CAPTURE_FAILED", e.localizedMessage, null)
        }
    }

    private fun handleSwitchCamera(call: MethodCall, result: MethodChannel.Result) {
        ensureEngineStateListener()
        val cameraId = call.argument<String>("cameraId")
        if (cameraId == null) {
            result.error("INVALID_ARGUMENTS", "cameraId is required to switch camera", null)
            return
        }
        val width = call.argument<Int>("width") ?: 1280
        val height = call.argument<Int>("height") ?: 720
        val fps = call.argument<Int>("fps") ?: 30

        try {
            val metadata = captureEngine.switchCamera(cameraId, width, height, fps)
            val codecName = metadata["codecName"] as? String
            val isHw = (metadata["isHardwareAccelerated"] as? Boolean) ?: false
            PlatformSupervisorService.nativeWebRtcPeerAdapter.updateCaptureGenerationContext(
                cameraId = (metadata["cameraId"] as? String) ?: cameraId,
                generation = (metadata["captureGeneration"] as? Int) ?: captureEngine.currentGeneration,
                isHardwareEncoder = isHw
            )
            PlatformSupervisorService.mediaSessionCoordinator.updateEncoderMetadata(
                isHardwareEncoderAvailable = isHw || (!codecName.isNullOrBlank() && codecName != "NONE" && codecName != "UNKNOWN"),
                selectedCodecName = codecName,
                isBrowserCodecCompatibilityVerified = false
            )
            result.success(metadata)
        } catch (e: Exception) {
            result.error("SWITCH_CAMERA_FAILED", e.localizedMessage, null)
        }
    }

    private fun handleGetCaptureState(result: MethodChannel.Result) {
        ensureEngineStateListener()
        try {
            val metadata = HashMap(captureEngine.getCaptureMetadata()).apply {
                put("isPausedByThermalCritical", PlatformSupervisorService.isCameraPausedByThermalCritical)
                put("thermalCriticalPauseGeneration", PlatformSupervisorService.lastThermalCriticalPauseGeneration)
            }
            result.success(metadata)
        } catch (e: Exception) {
            result.error("GET_CAPTURE_STATE_FAILED", e.localizedMessage, null)
        }
    }

    private fun handleAttachPreview(result: MethodChannel.Result) {
        ensureEngineStateListener()
        try {
            val metadata = captureEngine.attachPreview(flutterEngine.renderer)
            result.success(metadata)
        } catch (e: Exception) {
            result.error("ATTACH_PREVIEW_FAILED", e.localizedMessage, null)
        }
    }

    private fun handleDetachPreview(result: MethodChannel.Result) {
        ensureEngineStateListener()
        try {
            val detached = captureEngine.detachPreview()
            result.success(detached)
        } catch (e: Exception) {
            result.error("DETACH_PREVIEW_FAILED", e.localizedMessage, null)
        }
    }

    private fun handleGetResourceTelemetry(result: MethodChannel.Result) {
        try {
            result.success(PlatformSupervisorService.probeResourceTelemetry(activity.applicationContext).toMap())
        } catch (e: Exception) {
            result.error("RESOURCE_TELEMETRY_FAILED", e.localizedMessage, null)
        }
    }

    private fun handleGetMediaTransportFoundationState(result: MethodChannel.Result) {
        try {
            val capMeta = captureEngine.getCaptureMetadata()
            val codecName = capMeta["codecName"] as? String
            val isHw = (capMeta["isHardwareAccelerated"] as? Boolean) ?: false
            PlatformSupervisorService.mediaSessionCoordinator.updateEncoderMetadata(
                isHardwareEncoderAvailable = isHw || (!codecName.isNullOrBlank() && codecName != "NONE" && codecName != "UNKNOWN"),
                selectedCodecName = codecName,
                isBrowserCodecCompatibilityVerified = false // Explicit Phase 22.1/22.2 invariant: verified on real devices in Phase 28
            )
            val combined = HashMap(PlatformSupervisorService.mediaSessionCoordinator.getFoundationDiagnosticState())
            combined["nativeEngine"] = PlatformSupervisorService.nativeWebRtcPeerAdapter.getNativeDiagnosticSnapshot()
            result.success(combined)
        } catch (e: Exception) {
            result.error("MEDIA_FOUNDATION_STATE_FAILED", e.localizedMessage, null)
        }
    }

    private fun handleConnectSignaling(call: MethodCall, result: MethodChannel.Result) {
        val cameraId = call.argument<String>("cameraId")?.trim() ?: ""
        val deviceId = call.argument<String>("deviceId")?.trim() ?: ""
        val deviceCredential = call.argument<String>("deviceCredential")?.trim() ?: ""
        val apiBaseUrl = call.argument<String>("apiBaseUrl")?.trim() ?: ""
        val signalingUrl = call.argument<String>("signalingUrl")?.trim() ?: ""
        val allowInsecureDevLocalhost = call.argument<Boolean>("allowInsecureDevLocalhost") ?: false

        if (cameraId.isEmpty() || deviceId.isEmpty() || deviceCredential.isEmpty()) {
            result.success(false)
            return
        }
        val cameraActive = PlatformSupervisorService.isCameraActive ||
            captureEngine.coordinator.state.isCapturing ||
            captureEngine.coordinator.activeContext != null
        if (!cameraActive) {
            result.success(false)
            return
        }

        try {
            val started = PlatformSupervisorService.connectCameraSignaling(
                context = activity.applicationContext,
                signalingUrl = signalingUrl,
                cameraId = cameraId,
                deviceId = deviceId,
                credential = deviceCredential,
                allowInsecureDevLocalhost = allowInsecureDevLocalhost,
                apiBaseUrl = apiBaseUrl
            )
            result.success(started)
        } catch (e: Exception) {
            result.success(false)
        }
    }

    private fun handleDisconnectSignaling(call: MethodCall, result: MethodChannel.Result) {
        val reason = call.argument<String>("reason")?.trim()?.takeIf { it.isNotEmpty() }
            ?: "Client requested disconnect"
        try {
            PlatformSupervisorService.disconnectCameraSignaling(reason)
            result.success(true)
        } catch (_: Exception) {
            result.success(false)
        }
    }

    fun cleanUp() {
        isCleanedUp = true
        PlatformSupervisorService.clearResourceTelemetryUiListener(resourceTelemetryListener)
        PlatformSupervisorService.clearSignalingStateUiListener(signalingUiListener)
        // If Camera capture is active under PlatformSupervisorService, preserve running engine
        // AND keep service-owned ResourceProtectionMonitor running in background (Phase 21.7.3)!
        if (!PlatformSupervisorService.isCameraActive && !PlatformSupervisorService.isCameraSupervisionActiveOrPromoting()) {
            PlatformSupervisorService.stopCameraResourceMonitoringIfCameraIdle(captureEngine.coordinator)
            PlatformSupervisorService.detachActiveCameraEngine()
            captureEngine.release()
        } else {
            // Safely detach Flutter preview texture so no dead texture or FlutterEngine is leaked
            try {
                captureEngine.detachPreview()
            } catch (_: Exception) {}
            // Decouple Activity-bound state listener while service-owned monitor & capture remain active
            captureEngine.stateListener = null
        }
        primaryChannel?.setMethodCallHandler(null)
        legacyChannel?.setMethodCallHandler(null)
        primaryChannel = null
        legacyChannel = null
    }

    private fun checkCameraPermission(result: MethodChannel.Result) {
        val isGranted = ContextCompat.checkSelfPermission(
            activity,
            Manifest.permission.CAMERA
        ) == PackageManager.PERMISSION_GRANTED

        if (isGranted) {
            result.success("granted")
            return
        }

        val prefs = activity.getSharedPreferences(PREFS_CAMERA_PERMS, Context.MODE_PRIVATE)
        val requestCount = prefs.getInt(KEY_CAMERA_REQUEST_COUNT, if (prefs.getBoolean(KEY_CAMERA_REQUESTED_BEFORE, false)) 1 else 0)
        val shouldShowRationale = ActivityCompat.shouldShowRequestPermissionRationale(
            activity,
            Manifest.permission.CAMERA
        )

        if (requestCount > 0 && !shouldShowRationale) {
            result.success("permanently_denied")
        } else {
            result.success("denied")
        }
    }

    private fun requestCameraPermission(result: MethodChannel.Result) {
        val isGranted = ContextCompat.checkSelfPermission(
            activity,
            Manifest.permission.CAMERA
        ) == PackageManager.PERMISSION_GRANTED

        if (isGranted) {
            result.success("granted")
            return
        }

        if (pendingCameraResult != null) {
            result.error("CONCURRENT_REQUEST", "A camera permission request is already in progress", null)
            return
        }

        pendingCameraResult = result
        ActivityCompat.requestPermissions(
            activity,
            arrayOf(Manifest.permission.CAMERA),
            REQUEST_CAMERA_PERMISSION
        )
    }

    private fun checkMicrophonePermission(result: MethodChannel.Result) {
        val isGranted = ContextCompat.checkSelfPermission(
            activity,
            Manifest.permission.RECORD_AUDIO
        ) == PackageManager.PERMISSION_GRANTED

        if (isGranted) {
            result.success("granted")
            return
        }

        val prefs = activity.getSharedPreferences(PREFS_CAMERA_PERMS, Context.MODE_PRIVATE)
        val requestCount = prefs.getInt(KEY_MIC_REQUEST_COUNT, if (prefs.getBoolean(KEY_MIC_REQUESTED_BEFORE, false)) 1 else 0)
        val shouldShowRationale = ActivityCompat.shouldShowRequestPermissionRationale(
            activity,
            Manifest.permission.RECORD_AUDIO
        )

        if (requestCount > 0 && !shouldShowRationale) {
            result.success("permanently_denied")
        } else {
            result.success("denied")
        }
    }

    private fun requestMicrophonePermission(result: MethodChannel.Result) {
        val isGranted = ContextCompat.checkSelfPermission(
            activity,
            Manifest.permission.RECORD_AUDIO
        ) == PackageManager.PERMISSION_GRANTED

        if (isGranted) {
            result.success("granted")
            return
        }

        if (pendingMicResult != null) {
            result.error("CONCURRENT_REQUEST", "A microphone permission request is already in progress", null)
            return
        }

        pendingMicResult = result
        ActivityCompat.requestPermissions(
            activity,
            arrayOf(Manifest.permission.RECORD_AUDIO),
            REQUEST_RECORD_AUDIO_PERMISSION
        )
    }

    private fun openAppSettings(result: MethodChannel.Result) {
        try {
            val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                data = Uri.fromParts("package", activity.packageName, null)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            activity.startActivity(intent)
            result.success(true)
        } catch (e: Exception) {
            result.error("OPEN_SETTINGS_FAILED", e.localizedMessage, null)
        }
    }

    private fun discoverCameras(result: MethodChannel.Result) {
        val cameraManager = activity.getSystemService(Context.CAMERA_SERVICE) as? CameraManager
        if (cameraManager == null) {
            result.success(emptyList<Map<String, Any?>>())
            return
        }

        try {
            val cameraIds = cameraManager.cameraIdList
            if (cameraIds.isEmpty()) {
                result.success(emptyList<Map<String, Any?>>())
                return
            }

            val discoveredList = mutableListOf<Map<String, Any?>>()

            for (id in cameraIds) {
                try {
                    val characteristics = cameraManager.getCameraCharacteristics(id)

                    val facing = characteristics.get(CameraCharacteristics.LENS_FACING)
                    val lensFacing = when (facing) {
                        CameraCharacteristics.LENS_FACING_FRONT -> "FRONT"
                        CameraCharacteristics.LENS_FACING_BACK -> "BACK"
                        CameraCharacteristics.LENS_FACING_EXTERNAL -> "EXTERNAL"
                        else -> "UNKNOWN"
                    }

                    val sensorOrientation = characteristics.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 0
                    val flashAvailable = characteristics.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) ?: false

                    val hardwareLevelInt = characteristics.get(CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL)
                    val hardwareLevel = when (hardwareLevelInt) {
                        CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL_LEGACY -> "LEGACY"
                        CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL_LIMITED -> "LIMITED"
                        CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL_FULL -> "FULL"
                        CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL_3 -> "LEVEL_3"
                        else -> "UNKNOWN"
                    }

                    var isLogical = false
                    val physicalCameraIds = mutableListOf<String>()

                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                        val capabilities = characteristics.get(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES)
                        val hasLogicalMultiCamera = capabilities?.contains(
                            CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_LOGICAL_MULTI_CAMERA
                        ) ?: false

                        val physSet = characteristics.physicalCameraIds
                        if (hasLogicalMultiCamera || physSet.isNotEmpty()) {
                            isLogical = true
                            physicalCameraIds.addAll(physSet)
                        }
                    }

                    val streamConfigMap = characteristics.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
                    val resolutionList = mutableListOf<Map<String, Any?>>()

                    if (streamConfigMap != null) {
                        val surfaceTextureSizes = streamConfigMap.getOutputSizes(android.graphics.SurfaceTexture::class.java)

                        if (surfaceTextureSizes != null) {
                            val sortedSizes = surfaceTextureSizes.sortedWith(
                                compareByDescending<android.util.Size> { it.width * it.height }
                                    .thenByDescending { it.width }
                            )

                            for (size in sortedSizes) {
                                val minDurationNs = streamConfigMap.getOutputMinFrameDuration(
                                    android.graphics.SurfaceTexture::class.java,
                                    size
                                )
                                val maxFps = if (minDurationNs > 0L) {
                                    (1_000_000_000.0 / minDurationNs).toInt()
                                } else {
                                    null
                                }

                                resolutionList.add(mapOf(
                                    "width" to size.width,
                                    "height" to size.height,
                                    "format" to "SurfaceTexture",
                                    "maxFps" to maxFps,
                                    "isVerified" to (maxFps != null)
                                ))
                            }
                        }
                    }

                    val fpsRanges = characteristics.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES)
                    val fpsList = mutableListOf<Map<String, Int>>()

                    if (fpsRanges != null) {
                        for (range in fpsRanges) {
                            fpsList.add(mapOf(
                                "min" to range.lower,
                                "max" to range.upper
                            ))
                        }
                    }

                    discoveredList.add(mapOf(
                        "cameraId" to id,
                        "lensFacing" to lensFacing,
                        "sensorOrientation" to sensorOrientation,
                        "isLogical" to isLogical,
                        "physicalCameraIds" to physicalCameraIds,
                        "resolutions" to resolutionList,
                        "fpsRanges" to fpsList,
                        "hasFlash" to flashAvailable,
                        "hardwareLevel" to hardwareLevel
                    ))
                } catch (e: Exception) {
                    // Gracefully skip any camera ID that fails characteristic retrieval
                }
            }

            result.success(discoveredList)
        } catch (e: Exception) {
            result.error("CAMERA_DISCOVERY_ERROR", e.localizedMessage, mapOf("cause" to e.javaClass.simpleName))
        }
    }

    fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ): Boolean {
        when (requestCode) {
            REQUEST_CAMERA_PERMISSION -> {
                val callback = pendingCameraResult
                pendingCameraResult = null
                if (callback == null) return true

                val prefs = activity.getSharedPreferences(PREFS_CAMERA_PERMS, Context.MODE_PRIVATE)
                val previousRequestCount = prefs.getInt(KEY_CAMERA_REQUEST_COUNT, if (prefs.getBoolean(KEY_CAMERA_REQUESTED_BEFORE, false)) 1 else 0)
                prefs.edit().putInt(KEY_CAMERA_REQUEST_COUNT, previousRequestCount + 1).apply()

                val granted = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
                if (granted) {
                    callback.success("granted")
                } else {
                    val shouldShow = ActivityCompat.shouldShowRequestPermissionRationale(
                        activity,
                        Manifest.permission.CAMERA
                    )
                    if (previousRequestCount > 0 && !shouldShow) {
                        callback.success("permanently_denied")
                    } else {
                        callback.success("denied")
                    }
                }
                return true
            }
            REQUEST_RECORD_AUDIO_PERMISSION -> {
                val callback = pendingMicResult
                pendingMicResult = null
                if (callback == null) return true

                val prefs = activity.getSharedPreferences(PREFS_CAMERA_PERMS, Context.MODE_PRIVATE)
                val previousRequestCount = prefs.getInt(KEY_MIC_REQUEST_COUNT, if (prefs.getBoolean(KEY_MIC_REQUESTED_BEFORE, false)) 1 else 0)
                prefs.edit().putInt(KEY_MIC_REQUEST_COUNT, previousRequestCount + 1).apply()

                val granted = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
                if (granted) {
                    callback.success("granted")
                } else {
                    val shouldShow = ActivityCompat.shouldShowRequestPermissionRationale(
                        activity,
                        Manifest.permission.RECORD_AUDIO
                    )
                    if (previousRequestCount > 0 && !shouldShow) {
                        callback.success("permanently_denied")
                    } else {
                        callback.success("denied")
                    }
                }
                return true
            }
        }
        return false
    }
}
