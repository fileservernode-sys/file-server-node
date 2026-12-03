package net.remotenode.fileserver

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.ComponentCallbacks2
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.content.res.Configuration
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import net.remotenode.fileserver.camera.CameraCaptureEngine
import net.remotenode.fileserver.camera.CameraMediaSessionCoordinator
import net.remotenode.fileserver.camera.CameraNetworkHandoffListener
import net.remotenode.fileserver.camera.CameraNetworkHandoffMonitor
import net.remotenode.fileserver.camera.CameraSignalingClient
import net.remotenode.fileserver.camera.CameraTurnCredentialClient
import net.remotenode.fileserver.camera.CaptureGenerationCoordinator
import net.remotenode.fileserver.camera.CaptureState
import net.remotenode.fileserver.camera.ResourceProtectionMonitor
import net.remotenode.fileserver.camera.ResourceTelemetryListener
import net.remotenode.fileserver.camera.ResourceTelemetrySnapshot
import net.remotenode.fileserver.camera.SignalingUiStateListener
import net.remotenode.fileserver.camera.SupervisorShutdownDecision
import net.remotenode.fileserver.camera.ThermalPressureLevel
import net.remotenode.fileserver.camera.VolatileIceServerConfig
import net.remotenode.fileserver.camera.WebRtcNativePeerAdapter
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * PlatformSupervisorService — Unified Android Foreground-Service Lifecycle Supervisor (Phase 21.5.1).
 *
 * Responsibilities:
 * 1. Owns the single Android foreground-service lifecycle and persistent notification (ID 9001).
 * 2. Coordinates independent Storage and Camera engine lifecycles under unified supervision.
 * 3. Keeps the foreground service alive as long as at least one engine requires background persistence.
 * 4. Ensures stopping one engine NEVER stops the other engine or releases the other's resources.
 * 5. Stops itself only when zero engines require the service.
 * 6. Dynamically updates Android 14+ foregroundServiceType bitmasks (DATA_SYNC | SPECIAL_USE | CAMERA).
 * 7. Presents clear, non-competing persistent notification actions for independent engine control.
 */

/**
 * Immutable snapshot of active supervisor generations and engine instances at teardown trigger (Phase 21.5.1.6).
 */
data class TeardownSnapshot(
    val supervisorGeneration: Long,
    val storageGeneration: Long,
    val cameraGeneration: Long,
    val cameraCaptureGeneration: Int,
    val cameraEngine: CameraCaptureEngine?,
    val wasStorageActive: Boolean,
    val wasCameraActive: Boolean,
    val wasTunnelActive: Boolean
)

/**
 * Explicit Camera supervision lifecycle phases inside PlatformSupervisorService (Phase 21.6.3.2.10).
 */
enum class CameraSupervisionState {
    IDLE,
    PROMOTING,
    ACTIVE,
    SHUTTING_DOWN
}

private enum class PromotionDisposition {
    ALREADY_ACTIVE,
    INITIATE_NOW,
    ALREADY_IN_FLIGHT,
    QUEUED_BEHIND_SHUTDOWN,
    SUPERVISOR_STOPPING
}

/**
 * Ownership token tying a Camera supervisor shutdown execution to the exact supervision
 * generation and coordinator epoch it evaluated (Phase 21.6.3.2.10).
 */
data class CameraShutdownToken(
    val tokenId: Long,
    val supervisionGeneration: Long,
    val coordinatorEpoch: Long?,
    val captureGeneration: Int?
)

/**
 * Coordinates asynchronous foreground-service teardown with generation isolation and state integrity (Phase 21.5.1.6).
 *
 * Guarantees:
 * 1. Separates scheduling (isScheduled) from confirmed completion (isCompleted), with live execution tracking (isExecuting).
 * 2. Uses TeardownSnapshot to isolate worker execution from concurrent or subsequent engine lifecycles.
 * 3. Scoped Camera teardown: worker stops ONLY the exact capture generation encapsulated in the snapshot.
 * 4. Guards singleton Storage and tunnel stops behind lifecycle locks and generation fences.
 * 5. Refuses reset() while a worker thread is actively executing or incomplete.
 * 6. Publishes completion signals and unblocks waiters strictly AFTER destructive operations and state updates have completed.
 * 7. Reports engine and supervisor states truthfully without premature STOPPED fabrication.
 */
class SupervisorTeardownCoordinator {
    private val isScheduled = AtomicBoolean(false)
    private val isCompleted = AtomicBoolean(false)
    val isExecuting = AtomicBoolean(false)
    private var completionLatch = CountDownLatch(1)
    @Volatile var targetGeneration: Long = 0L
        private set

    val isTeardownScheduled: Boolean
        get() = isScheduled.get()

    val isTeardownCompleted: Boolean
        get() = isCompleted.get()

    fun scheduleTeardown(
        snapshot: TeardownSnapshot,
        onComplete: (success: Boolean, error: String?) -> Unit
    ): Boolean {
        if (!isScheduled.compareAndSet(false, true)) {
            return false
        }
        targetGeneration = snapshot.supervisorGeneration

        Thread {
            isExecuting.set(true)
            var error: String? = null
            try {
                // 1. Scoped Camera teardown: stop ONLY the capture generation captured in the snapshot.
                // Never access PlatformSupervisorService.activeCameraEngine directly!
                try {
                    if (snapshot.cameraEngine != null) {
                        if (snapshot.cameraCaptureGeneration > 0) {
                            snapshot.cameraEngine.stopCaptureForGeneration(snapshot.cameraCaptureGeneration)
                        } else {
                            snapshot.cameraEngine.stopCapture()
                        }

                        // Only call release() if engine is still active and no newer camera generation is active
                        val shouldReleaseEngine = synchronized(PlatformSupervisorService.supervisorLock) {
                            PlatformSupervisorService.activeCameraGeneration == snapshot.cameraGeneration &&
                                PlatformSupervisorService.getActiveCameraEngine() === snapshot.cameraEngine &&
                                !PlatformSupervisorService.isCameraActive
                        }
                        if (shouldReleaseEngine) {
                            snapshot.cameraEngine.release()
                        } else {
                            Log.i("PlatformSupervisor", "Skipping cameraEngine.release(): engine reused or newer camera generation active")
                        }
                    }
                } catch (e: Exception) {
                    error = e.message
                    Log.w("PlatformSupervisor", "Error cleaning up snapshot camera engine: ${e.message}")
                }

                // 2. Storage engine generation check under storageLifecycleLock:
                // Stop storage ONLY if activeStorageGeneration matches snapshot AND isStorageActive is false.
                synchronized(PlatformSupervisorService.storageLifecycleLock) {
                    val shouldStopStorage = synchronized(PlatformSupervisorService.supervisorLock) {
                        PlatformSupervisorService.activeStorageGeneration == snapshot.storageGeneration &&
                            !PlatformSupervisorService.isStorageActive
                    }
                    if (shouldStopStorage) {
                        try {
                            RemoteNodeServerService.engine.stop()
                        } catch (e: Exception) {
                            if (error == null) error = e.message
                            Log.w("PlatformSupervisor", "Error stopping server engine: ${e.message}")
                        }
                    } else {
                        Log.i(
                            "PlatformSupervisor",
                            "Skipping engine.stop() in teardown worker: newer generation active or storage restarted (active=${PlatformSupervisorService.activeStorageGeneration}, snapshot=${snapshot.storageGeneration}, isStorageActive=${PlatformSupervisorService.isStorageActive})"
                        )
                    }
                }

                // 3. Tunnel shutdown check under tunnelLifecycleLock:
                // Stop tunnel ONLY if shutdownGeneration matches snapshot AND tunnel is not active for a newer generation.
                synchronized(PlatformSupervisorService.tunnelLifecycleLock) {
                    val shouldStopTunnel = synchronized(PlatformSupervisorService.supervisorLock) {
                        PlatformSupervisorService.shutdownGeneration == snapshot.supervisorGeneration &&
                            !PlatformSupervisorService.isTunnelActive()
                    }
                    if (shouldStopTunnel) {
                        try {
                            RemoteNodeTunnelManager.stopTunnel()
                        } catch (e: Exception) {
                            if (error == null) error = e.message
                            Log.w("PlatformSupervisor", "Error stopping tunnel: ${e.message}")
                        }
                    } else {
                        Log.i(
                            "PlatformSupervisor",
                            "Skipping stopTunnel() in teardown worker: newer generation active (active=${PlatformSupervisorService.shutdownGeneration}, snapshot=${snapshot.supervisorGeneration})"
                        )
                    }
                }
            } finally {
                isExecuting.set(false)
                isCompleted.set(true)
                completionLatch.countDown()
                try {
                    onComplete(error == null, error)
                } catch (e: Throwable) {
                    Log.w("PlatformSupervisor", "Error in onComplete callback: ${e.message}")
                }
            }
        }.apply {
            name = "SupervisorTimeoutTeardown"
            isDaemon = true
            start()
        }
        return true
    }

    /**
     * Backward-compatible overload for legacy or simplified invocations.
     */
    fun scheduleTeardown(
        cameraEngine: CameraCaptureEngine?,
        generation: Long,
        onComplete: (success: Boolean, error: String?) -> Unit
    ): Boolean {
        val snapshot = synchronized(PlatformSupervisorService.supervisorLock) {
            TeardownSnapshot(
                supervisorGeneration = generation,
                storageGeneration = PlatformSupervisorService.activeStorageGeneration,
                cameraGeneration = PlatformSupervisorService.activeCameraGeneration,
                cameraCaptureGeneration = cameraEngine?.currentGeneration ?: 0,
                cameraEngine = cameraEngine,
                wasStorageActive = PlatformSupervisorService.isStorageActive,
                wasCameraActive = PlatformSupervisorService.isCameraActive,
                wasTunnelActive = PlatformSupervisorService.isTunnelActive()
            )
        }
        return scheduleTeardown(snapshot, onComplete)
    }

    fun awaitCompletion(timeoutMs: Long): Boolean {
        return try {
            completionLatch.await(timeoutMs, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            false
        }
    }

    fun reset(): Boolean {
        if (isExecuting.get() || (isScheduled.get() && !isCompleted.get())) {
            Log.w("PlatformSupervisor", "Cannot reset SupervisorTeardownCoordinator while worker is executing or incomplete")
            return false
        }
        isScheduled.set(false)
        isCompleted.set(false)
        completionLatch = CountDownLatch(1)
        targetGeneration = 0L
        return true
    }

    internal fun forceResetForTesting() {
        isExecuting.set(false)
        isScheduled.set(false)
        isCompleted.set(false)
        completionLatch = CountDownLatch(1)
        targetGeneration = 0L
    }
}

class PlatformSupervisorService : Service() {

    companion object {
        private const val TAG = "PlatformSupervisor"
        const val CHANNEL_ID = "zdexcloud_supervisor_channel"
        const val NOTIFICATION_ID = 9001

        // Intent Actions
        const val ACTION_START_STORAGE = "net.remotenode.fileserver.ACTION_START_STORAGE"
        const val ACTION_STOP_STORAGE = "net.remotenode.fileserver.ACTION_STOP_STORAGE"
        const val ACTION_RESTART_STORAGE = "net.remotenode.fileserver.ACTION_RESTART_STORAGE"
        const val ACTION_START_TUNNEL = "net.remotenode.fileserver.ACTION_START_TUNNEL"
        const val ACTION_STOP_TUNNEL = "net.remotenode.fileserver.ACTION_STOP_TUNNEL"

        const val ACTION_START_CAMERA = "net.remotenode.fileserver.ACTION_START_CAMERA"
        const val ACTION_STOP_CAMERA = "net.remotenode.fileserver.ACTION_STOP_CAMERA"
        const val ACTION_THERMAL_CRITICAL_PAUSE_CAMERA = "net.remotenode.fileserver.ACTION_THERMAL_CRITICAL_PAUSE_CAMERA"
        const val ACTION_STOP_ALL = "net.remotenode.fileserver.ACTION_STOP_ALL"
        const val ACTION_KEEPALIVE_PULSE = "net.remotenode.fileserver.ACTION_KEEPALIVE_PULSE"

        private const val KEEPALIVE_INTERVAL_MS = 25000L

        // Intent Extras
        const val EXTRA_PORT = "extra_port"
        const val EXTRA_STORAGE_PATH = "extra_storage_path"
        const val EXTRA_USERNAME = "extra_username"
        const val EXTRA_PASSWORD = "extra_password"
        const val EXTRA_DEVICE_ID = "extra_device_id"
        const val EXTRA_SESSION_TOKEN = "extra_session_token"
        const val EXTRA_API_BASE_URL = "extra_api_base_url"
        const val EXTRA_GATEWAY_WS_URL = "extra_gateway_ws_url"
        const val EXTRA_DEVICE_CREDENTIAL = "extra_device_credential"
        const val EXTRA_CAMERA_SHUTDOWN_TOKEN_ID = "extra_camera_shutdown_token_id"
        const val EXTRA_CAMERA_SUPERVISION_GEN = "extra_camera_supervision_gen"
        const val EXTRA_CAMERA_CAPTURE_GEN = "extra_camera_capture_gen"
        const val EXTRA_CAMERA_MONITORING_GEN = "extra_camera_monitoring_gen"
        const val EXTRA_STORAGE_GENERATION = "extra_storage_generation"

        // Authoritative Global Supervisor State
        @Volatile
        var isStorageActive: Boolean = false
            private set

        @Volatile
        var isCameraActive: Boolean = false
            private set

        @Volatile
        var isDataSyncActive: Boolean = false
            private set

        @Volatile
        var cameraSupervisionState: CameraSupervisionState = CameraSupervisionState.IDLE
            internal set

        @Volatile
        var cameraSupervisionGeneration: Long = 0L
            internal set

        private var cameraShutdownTokenCounter: Long = 0L

        @Volatile
        var activeCameraShutdownToken: CameraShutdownToken? = null
            internal set

        @Volatile
        private var cameraShutdownLatch: CountDownLatch? = null

        private var queuedCameraPromotionAfterShutdown: Boolean = false
        private var queuedCameraPromotionContext: Context? = null

        @Volatile
        var storageServerState: String = "STOPPED"
            private set

        @Volatile
        var cameraServerState: String = "STOPPED"
            private set

        @Volatile
        var supervisorState: String = "STOPPED"
            private set

        val teardownCoordinator = SupervisorTeardownCoordinator()

        @Volatile
        var activePort: Int = 8080
            private set

        @Volatile
        var lastSupervisorError: String? = null
            private set

        // Strong reference to active Camera engine while running (Phase 21.5.1.1)
        @Volatile
        private var activeCameraEngine: CameraCaptureEngine? = null

        val supervisorLock = Any()
        val storageLifecycleLock = Any()
        val tunnelLifecycleLock = Any()

        // Shutdown generation counter to prevent delayed stopSelf() races
        @Volatile
        var shutdownGeneration: Long = 0L
            internal set

        @Volatile
        var activeStorageGeneration: Long = 0L
            internal set

        @Volatile
        var activeCameraGeneration: Long = 0L
            internal set

        fun isTunnelActive(): Boolean {
            return RemoteNodeTunnelManager.currentState != RemoteNodeTunnelManager.STATE_STOPPED
        }

        // Flag indicating supervisor is shutting down due to timeout (Phase 21.5.1.3)
        @Volatile
        var isSupervisorStopping: Boolean = false
            internal set

        // Service-owned Camera resource monitoring & critical thermal safety state (Phase 21.7.3)
        @Volatile
        var isCameraPausedByThermalCritical: Boolean = false
            internal set

        @Volatile
        var lastThermalCriticalPauseGeneration: Int? = null
            internal set

        @Volatile
        private var resourceMonitorInstance: ResourceProtectionMonitor? = null

        @Volatile
        private var resourceMonitorAppContext: Context? = null

        @Volatile
        private var cameraNetworkHandoffMonitorInstance: CameraNetworkHandoffMonitor? = null

        @Volatile
        private var cameraNetworkHandoffAppContext: Context? = null

        private val serviceCameraNetworkHandoffListener = CameraNetworkHandoffListener { captureGen, _, transportSummary ->
            handleCameraNetworkHandoff(captureGen, transportSummary)
        }

        @Volatile
        private var uiResourceTelemetryListener: ResourceTelemetryListener? = null

        private val serviceResourceTelemetryListener = object : ResourceTelemetryListener {
            override fun onResourceTelemetryChanged(snapshot: ResourceTelemetrySnapshot) {
                handleThermalCriticalTelemetry(snapshot, resourceMonitorAppContext)
            }
        }

        // Native WebRTC peer engine & media-transport session registry (Phase 22.1 / Phase 22.2)
        val nativeWebRtcPeerAdapter: WebRtcNativePeerAdapter by lazy {
            WebRtcNativePeerAdapter(
                mediaCoordinatorProvider = { mediaSessionCoordinator },
                keyframeRequestCallback = { gen ->
                    getActiveCameraEngine()?.requestKeyFrameForGeneration(gen) ?: false
                }
            )
        }

        val mediaSessionCoordinator: CameraMediaSessionCoordinator by lazy {
            CameraMediaSessionCoordinator(peerAdapter = nativeWebRtcPeerAdapter)
        }

        // Local encrypted spool recording foundation lifecycle ownership (Phase 24.3 / 24.4)
        private val recordingLifecycleLock = Any()

        @Volatile
        var activeLocalRecordingPipeline: net.remotenode.fileserver.camera.LocalRecordingPipeline? = null
            private set

        @Volatile
        var activeRecordingUploadCoordinator: net.remotenode.fileserver.camera.RecordingUploadCoordinator? = null
            private set

        @Volatile
        var authenticatedRecordingUserId: String? = null
            private set

        fun attachActiveLocalRecordingPipeline(
            pipeline: net.remotenode.fileserver.camera.LocalRecordingPipeline
        ) {
            synchronized(recordingLifecycleLock) {
                activeLocalRecordingPipeline = pipeline
            }
        }

        fun detachActiveLocalRecordingPipeline(
            pipeline: net.remotenode.fileserver.camera.LocalRecordingPipeline
        ) {
            synchronized(recordingLifecycleLock) {
                if (activeLocalRecordingPipeline === pipeline) {
                    activeLocalRecordingPipeline = null
                }
            }
        }

        fun attachActiveRecordingUploadCoordinator(
            coordinator: net.remotenode.fileserver.camera.RecordingUploadCoordinator
        ) {
            synchronized(recordingLifecycleLock) {
                if (activeRecordingUploadCoordinator !== coordinator) {
                    activeRecordingUploadCoordinator?.cancelPendingAndActive("COORDINATOR_REPLACED")
                }
                activeRecordingUploadCoordinator = coordinator
            }
        }

        fun detachActiveRecordingUploadCoordinator(
            coordinator: net.remotenode.fileserver.camera.RecordingUploadCoordinator
        ) {
            synchronized(recordingLifecycleLock) {
                if (activeRecordingUploadCoordinator === coordinator) {
                    activeRecordingUploadCoordinator = null
                }
            }
        }

        /**
         * Initializes and attaches a [RecordingUploadCoordinator] owned by the existing supervisor
         * lifecycle, binding uploads strictly to the authenticated account + persisted device credential.
         */
        fun ensureRecordingUploadCoordinator(
            context: Context,
            cameraId: String,
            spoolStore: net.remotenode.fileserver.camera.EncryptedSpoolStore =
                net.remotenode.fileserver.camera.EncryptedSpoolStore.fromContext(context.applicationContext),
            eventListener: net.remotenode.fileserver.camera.RecordingUploadEventListener? = null
        ): net.remotenode.fileserver.camera.RecordingUploadCoordinator {
            val appCtx = context.applicationContext
            val coordinator = net.remotenode.fileserver.camera.RecordingUploadCoordinator(
                spoolStore = spoolStore,
                bindingProvider = net.remotenode.fileserver.camera.RecordingUploadBindingProvider {
                    val userId = authenticatedRecordingUserId ?: return@RecordingUploadBindingProvider null
                    val cfg = RemoteNodeServerService.getPersistedTunnelConfig(appCtx)
                    val deviceId = cfg["deviceId"] ?: return@RecordingUploadBindingProvider null
                    val apiBaseUrl = cfg["apiBaseUrl"] ?: return@RecordingUploadBindingProvider null
                    val credential = cfg["deviceCredential"] ?: return@RecordingUploadBindingProvider null
                    net.remotenode.fileserver.camera.RecordingUploadBinding(
                        userId = userId,
                        deviceId = deviceId,
                        cameraId = cameraId,
                        apiBaseUrl = apiBaseUrl,
                        deviceCredential = credential
                    )
                },
                listener = eventListener
            )
            attachActiveRecordingUploadCoordinator(coordinator)
            return coordinator
        }

        fun onLocalSpoolSegmentSealed(
            record: net.remotenode.fileserver.camera.LocalSpoolSegmentRecord
        ) {
            val coordinator = synchronized(recordingLifecycleLock) { activeRecordingUploadCoordinator }
            coordinator?.enqueueSealedSegment(record)
        }

        fun cancelActiveRecordingUploads(reason: String) {
            val coordinator = synchronized(recordingLifecycleLock) { activeRecordingUploadCoordinator }
            try {
                coordinator?.cancelPendingAndActive(reason)
            } catch (_: Exception) {}
        }

        fun stopActiveLocalRecording(reason: String) {
            val pipeline = synchronized(recordingLifecycleLock) { activeLocalRecordingPipeline }
            try {
                pipeline?.stopRecording(reason = reason, awaitDrainMs = 1500L)
            } catch (_: Exception) {}
        }

        /**
         * Account switch / authentication update hook (Phase 24.3).
         * Stops any active recording belonging to the previous user without destroying their
         * encrypted pending spool (requires original owner re-auth to access) and blocks the
         * new user from accessing prior account data.
         */
        fun onAuthenticatedAccountChanged(newUserId: String?) {
            val trimmed = newUserId?.trim()?.ifEmpty { null }
            val previous: String?
            synchronized(recordingLifecycleLock) {
                previous = authenticatedRecordingUserId
                authenticatedRecordingUserId = trimmed
            }
            if (previous != null && previous != trimmed) {
                cancelActiveRecordingUploads("ACCOUNT_CHANGED")
                stopActiveLocalRecording("ACCOUNT_CHANGED")
            }
        }

        /**
         * Explicit sign-out / session clearance hook (Phase 24.3).
         * Immediately halts any active local recording & pending cloud uploads while preserving ZdexCloud Storage.
         */
        fun onAccountSessionCleared(context: Context? = null) {
            synchronized(recordingLifecycleLock) {
                authenticatedRecordingUserId = null
            }
            cancelActiveRecordingUploads("ACCOUNT_SESSION_CLEARED")
            stopActiveLocalRecording("ACCOUNT_SESSION_CLEARED")
            context?.let {
                try {
                    activeCameraEngine?.let { engine ->
                        synchronized(recordingLifecycleLock) {
                            activeLocalRecordingPipeline?.let { pipe ->
                                engine.detachEncodedVideoSink(pipe)
                            }
                        }
                    }
                } catch (_: Exception) {}
            }
        }

        /**
         * Camera unlinking or explicit deletion hook (Phase 24.3 / 24.4).
         * Stops active recording & upload queue for [cameraId], purges its encrypted spool & manifest cleanly,
         * preserves unrelated sibling cameras' spools, and deletes the Keystore alias only if zero
         * cameras remain under [userId].
         */
        fun onCameraUnlinkedOrDeleted(
            context: Context,
            userId: String,
            cameraId: String,
            spoolStore: net.remotenode.fileserver.camera.EncryptedSpoolStore =
                net.remotenode.fileserver.camera.EncryptedSpoolStore.fromContext(context.applicationContext)
        ) {
            cancelActiveRecordingUploads("CAMERA_UNLINKED_OR_DELETED")
            val activePipeline = synchronized(recordingLifecycleLock) { activeLocalRecordingPipeline }
            if (activePipeline != null &&
                activePipeline.currentUserId == userId &&
                activePipeline.currentCameraId == cameraId
            ) {
                try {
                    activePipeline.stopRecording("CAMERA_UNLINKED_OR_DELETED", awaitDrainMs = 1500L)
                    activeCameraEngine?.detachEncodedVideoSink(activePipeline)
                } catch (_: Exception) {}
            }
            spoolStore.purgeCameraSpool(userId = userId, cameraId = cameraId)
        }

        /**
         * Device unlinking or cross-account re-enrollment hook (Phase 24.3 / 24.4).
         * Halts recording & uploads, purges all pending spool files for [previousUserId], and deletes
         * its `zdex_rec_spool_<userIdHash>` Keystore alias.
         */
        fun onDeviceUnlinkedOrReEnrolled(
            context: Context,
            previousUserId: String,
            spoolStore: net.remotenode.fileserver.camera.EncryptedSpoolStore =
                net.remotenode.fileserver.camera.EncryptedSpoolStore.fromContext(context.applicationContext)
        ) {
            synchronized(recordingLifecycleLock) {
                if (authenticatedRecordingUserId == previousUserId) {
                    authenticatedRecordingUserId = null
                }
            }
            cancelActiveRecordingUploads("DEVICE_UNLINKED_OR_REENROLLED")
            stopActiveLocalRecording("DEVICE_UNLINKED_OR_REENROLLED")
            spoolStore.purgeAccountSpoolAndInvalidateKey(previousUserId)
        }

        @Volatile
        private var cameraSignalingClient: CameraSignalingClient? = null

        @Volatile
        private var uiSignalingStateListener: SignalingUiStateListener? = null

        private val serviceSignalingUiListener = SignalingUiStateListener { connected, reconnecting, exhausted, reason ->
            try {
                uiSignalingStateListener?.onSignalingUiStateChanged(connected, reconnecting, exhausted, reason)
            } catch (_: Exception) {}
        }

        internal fun setSignalingStateUiListener(listener: SignalingUiStateListener?) {
            uiSignalingStateListener = listener
            nativeWebRtcPeerAdapter.setSignalingUiStateListener(serviceSignalingUiListener)
        }

        internal fun clearSignalingStateUiListener(listener: SignalingUiStateListener?) {
            if (uiSignalingStateListener === listener) {
                uiSignalingStateListener = null
            }
        }

        fun ensureNativeWebRtcInitialized(context: Context): Boolean {
            return nativeWebRtcPeerAdapter.initialize(context.applicationContext)
        }

        fun connectCameraSignaling(
            context: Context? = null,
            signalingUrl: String = "",
            cameraId: String,
            deviceId: String,
            credential: String,
            allowInsecureDevLocalhost: Boolean = false,
            apiBaseUrl: String = ""
        ): Boolean {
            if (context != null) {
                ensureNativeWebRtcInitialized(context)
            }
            nativeWebRtcPeerAdapter.setSignalingUiStateListener(serviceSignalingUiListener)

            val resolvedSignalingUrl = signalingUrl.trim().ifEmpty {
                CameraTurnCredentialClient.deriveSignalingWebSocketUrl(
                    apiBaseUrl = apiBaseUrl,
                    signalingPath = "/ws/camera-signaling",
                    allowInsecureDevLocalhost = allowInsecureDevLocalhost
                ) ?: ""
            }
            if (resolvedSignalingUrl.isBlank()) {
                nativeWebRtcPeerAdapter.clearControlPlaneConfig()
                return false
            }

            if (apiBaseUrl.isNotBlank()) {
                val configured = nativeWebRtcPeerAdapter.setControlPlaneConfig(
                    apiBaseUrl = apiBaseUrl,
                    cameraId = cameraId,
                    deviceId = deviceId,
                    credential = credential,
                    allowInsecureDevLocalhost = allowInsecureDevLocalhost
                )
                if (!configured) {
                    return false
                }
            } else {
                nativeWebRtcPeerAdapter.clearControlPlaneConfig()
            }

            val existing = synchronized(supervisorLock) { cameraSignalingClient }
            val client = existing ?: CameraSignalingClient(nativeWebRtcPeerAdapter).also { created ->
                synchronized(supervisorLock) {
                    cameraSignalingClient = created
                }
            }
            nativeWebRtcPeerAdapter.attachSignalingClient(client)
            serviceSignalingUiListener.onSignalingUiStateChanged(
                connected = false,
                reconnecting = false,
                exhausted = false,
                reason = "CONNECTING"
            )
            val initiated = client.connect(
                signalingUrl = resolvedSignalingUrl,
                cameraId = cameraId,
                deviceId = deviceId,
                credential = credential,
                allowInsecureDevLocalhost = allowInsecureDevLocalhost
            )
            if (!initiated) {
                nativeWebRtcPeerAdapter.clearControlPlaneConfig()
                serviceSignalingUiListener.onSignalingUiStateChanged(
                    connected = false,
                    reconnecting = false,
                    exhausted = false,
                    reason = "INVALID_SIGNALING_CONFIG"
                )
            }
            return initiated
        }

        fun disconnectCameraSignaling(reason: String = "Camera stopped") {
            val client = synchronized(supervisorLock) { cameraSignalingClient }
            try {
                client?.disconnect(reason)
            } catch (_: Exception) {}
            nativeWebRtcPeerAdapter.clearControlPlaneConfig()
            nativeWebRtcPeerAdapter.clearVolatileIceServers()
        }

        fun updateCameraIceServers(servers: List<VolatileIceServerConfig>): Boolean {
            return nativeWebRtcPeerAdapter.updateVolatileIceServers(servers).usable
        }

        fun applyCameraTurnCredentialsForSession(
            cameraId: String,
            sessionId: String,
            rawJsonResponse: String
        ): Boolean {
            return nativeWebRtcPeerAdapter.applyTurnCredentialsJsonForSession(
                expectedCameraId = cameraId,
                expectedSessionId = sessionId,
                rawJsonResponse = rawJsonResponse
            ).usable
        }

        fun clearCameraSessionIceServers(sessionId: String) {
            nativeWebRtcPeerAdapter.clearSessionVolatileIceServers(sessionId)
        }

        // Asynchronous Camera FGS Promotion Acknowledgement Queue (Phase 21.5.1.1)
        typealias CameraPromotionCallback = (success: Boolean, errorCode: String?, errorMessage: String?) -> Unit
        private val pendingCameraPromotionCallbacks = mutableListOf<CameraPromotionCallback>()
        private var isCameraPromotionInFlight: Boolean = false
        private var cameraPromotionTimeoutRunnable: Runnable? = null
        private val mainHandler = Handler(Looper.getMainLooper())
        private const val PROMOTION_TIMEOUT_MS = 5000L

        /**
         * Returns true if either engine is currently active in the supervisor.
         */
        val isAnyEngineActive: Boolean
            get() = isStorageActive || isCameraActive

        /**
         * Attaches active CameraCaptureEngine with strong service ownership.
         */
        fun attachActiveCameraEngine(engine: CameraCaptureEngine) {
            synchronized(supervisorLock) {
                activeCameraEngine = engine
            }
        }

        fun getActiveCameraEngine(): CameraCaptureEngine? {
            return synchronized(supervisorLock) { activeCameraEngine }
        }

        fun detachActiveCameraEngine(): CameraCaptureEngine? {
            return synchronized(supervisorLock) {
                val engine = activeCameraEngine
                activeCameraEngine = null
                engine
            }
        }

        /**
         * Registers active CameraCaptureEngine with the supervisor for lifecycle coordination (legacy alias).
         */
        fun registerCameraEngine(engine: CameraCaptureEngine) {
            attachActiveCameraEngine(engine)
        }

        /**
         * Unregisters CameraCaptureEngine from the supervisor (legacy alias).
         */
        fun unregisterCameraEngine(engine: CameraCaptureEngine) {
            synchronized(supervisorLock) {
                if (activeCameraEngine === engine) {
                    activeCameraEngine = null
                }
            }
        }

        /**
         * Returns true if Camera supervision is active, promoting, queued, or has an active/pending
         * capture generation (Phase 21.7.1).
         */
        internal fun isCameraSupervisionActiveOrPromoting(): Boolean {
            return synchronized(supervisorLock) {
                isCameraActive ||
                    isCameraPromotionInFlight ||
                    queuedCameraPromotionAfterShutdown ||
                    cameraSupervisionState == CameraSupervisionState.PROMOTING ||
                    cameraSupervisionState == CameraSupervisionState.ACTIVE ||
                    (activeCameraEngine?.coordinator?.evaluateSupervisorShutdownDecision()?.shouldStopSupervisor == false)
            }
        }

        internal data class SupervisorNotificationSnapshot(
            val storageActive: Boolean,
            val cameraActive: Boolean,
            val dataSyncActive: Boolean,
            val activePort: Int,
            val fgsType: Int,
            val statusText: String,
            val isAnyActive: Boolean,
            val isStopping: Boolean
        )

        /**
         * Captures a single lock-consistent snapshot of engine states, FGS type bitmask,
         * and notification status text so concurrent Storage/Camera transitions never emit
         * mismatched UI actions and FGS types (Phase 21.7.1).
         */
        internal fun snapshotNotificationState(tunnelStateText: String? = null): SupervisorNotificationSnapshot {
            return synchronized(supervisorLock) {
                val storage = isStorageActive
                val camera = isCameraActive
                val dataSync = isDataSyncActive
                val port = activePort
                val fgsType = computeForegroundServiceType(storage, camera, dataSync)
                val statusText = computeStatusText(storage, camera, port, tunnelStateText)
                SupervisorNotificationSnapshot(
                    storageActive = storage,
                    cameraActive = camera,
                    dataSyncActive = dataSync,
                    activePort = port,
                    fgsType = fgsType,
                    statusText = statusText,
                    isAnyActive = storage || camera,
                    isStopping = isSupervisorStopping
                )
            }
        }

        /**
         * Independent, lock-ordered Storage stop (storageLifecycleLock -> supervisorLock, then tunnelLifecycleLock)
         * usable both from PlatformSupervisorService and synchronously from MainActivity.stopServer (Phase 21.7.1).
         * Never touches Camera state, activeCameraEngine, or Camera generations.
         */
        internal fun stopStorageLockedAndStopEngine(
            context: Context? = null,
            stopEngineBlock: () -> Map<String, Any> = { RemoteNodeServerService.engine.stop() },
            stopTunnelBlock: () -> Unit = { RemoteNodeTunnelManager.stopTunnel() }
        ): Pair<Long, Map<String, Any>> {
            var stopResult: Map<String, Any> = mapOf("success" to true)
            val stopGen: Long
            synchronized(storageLifecycleLock) {
                stopGen = synchronized(supervisorLock) {
                    shutdownGeneration++
                    activeStorageGeneration = shutdownGeneration
                    Log.i(
                        TAG,
                        "stopStorageLockedAndStopEngine: stopping storage engine gen=$activeStorageGeneration (cameraActive=$isCameraActive)"
                    )
                    isStorageActive = false
                    storageServerState = "STOPPED"
                    supervisorState = if (isCameraActive) "RUNNING" else "STOPPED"
                    activeStorageGeneration
                }
                if (context != null) {
                    RemoteNodeServerService.setDesiredServerEnabled(context, false)
                }
                stopResult = try {
                    stopEngineBlock()
                } catch (e: Exception) {
                    Log.w(TAG, "Error stopping storage engine: ${e.message}")
                    mapOf("success" to false, "error" to (e.message ?: "Failed to stop local server"))
                }
            }

            synchronized(tunnelLifecycleLock) {
                if (context != null) {
                    RemoteNodeServerService.setDesiredTunnelEnabled(context, false)
                }
                try {
                    stopTunnelBlock()
                } catch (e: Exception) {
                    Log.w(TAG, "Error stopping tunnel: ${e.message}")
                }
            }

            return Pair(stopGen, stopResult)
        }

        /**
         * Atomically reserves a pending Camera capture start in [coordinator] while advancing
         * [cameraSupervisionGeneration] under the strict Level 2 -> Level 3 lock order
         * (`supervisorLock -> stateLock`) (Phase 21.6.3.2.10).
         *
         * Prevents any concurrent shutdown decision from slipping between pending-start creation
         * and supervisor lifecycle tracking. Notifications are dispatched strictly outside all locks.
         */
        fun reserveCameraStart(
            coordinator: CaptureGenerationCoordinator,
            selectedId: String,
            width: Int,
            height: Int,
            fps: Int
        ): Int {
            val (gen, shouldNotify, meta) = synchronized(supervisorLock) {
                cameraSupervisionGeneration++
                isCameraPausedByThermalCritical = false
                lastThermalCriticalPauseGeneration = null
                coordinator.reservePendingStartWithoutNotify(selectedId, width, height, fps)
            }
            if (shouldNotify && meta != null) {
                coordinator.stateListener?.onStateChanged(CaptureState.OPENING, meta)
            }
            return gen
        }

        /**
         * Evaluates and atomically acquires an ownership [CameraShutdownToken] if and only if:
         * 1. [decision] (if supplied) is still valid under [coordinator.stateLock],
         * 2. No active context, pending reservation, or active state exists in [coordinator], and
         * 3. No Camera foreground promotion is currently in-flight or queued in [PlatformSupervisorService].
         *
         * Transitions [cameraSupervisionState] to [CameraSupervisionState.SHUTTING_DOWN] and creates
         * a completion latch so any subsequent start arriving mid-shutdown must coordinate rather than
         * assuming the old supervisor remains running (Phase 21.6.3.2.10).
         */
        fun tryAcquireCameraShutdownToken(
            coordinator: CaptureGenerationCoordinator?,
            decision: SupervisorShutdownDecision? = null,
            expectedCaptureGeneration: Int? = null
        ): CameraShutdownToken? {
            return synchronized(supervisorLock) {
                if (coordinator != null) {
                    if (decision != null && !coordinator.isShutdownDecisionStillValid(decision)) {
                        return null
                    }
                    val fresh = coordinator.evaluateSupervisorShutdownDecision(expectedCaptureGeneration)
                    if (!fresh.shouldStopSupervisor) {
                        return null
                    }
                }

                if (isCameraPromotionInFlight || queuedCameraPromotionAfterShutdown) {
                    return null
                }

                if (cameraSupervisionState == CameraSupervisionState.IDLE &&
                    !isCameraActive &&
                    cameraServerState == "STOPPED" &&
                    activeCameraEngine == null
                ) {
                    return null
                }

                if (cameraSupervisionState == CameraSupervisionState.SHUTTING_DOWN && activeCameraShutdownToken != null) {
                    return null
                }

                cameraSupervisionState = CameraSupervisionState.SHUTTING_DOWN
                isCameraActive = false
                cameraServerState = "STOPPING"
                val token = CameraShutdownToken(
                    tokenId = ++cameraShutdownTokenCounter,
                    supervisionGeneration = cameraSupervisionGeneration,
                    coordinatorEpoch = decision?.coordinatorEpoch,
                    captureGeneration = expectedCaptureGeneration
                )
                activeCameraShutdownToken = token
                cameraShutdownLatch = CountDownLatch(1)
                token
            }
        }

        /**
         * Checks whether a previously issued [CameraShutdownToken] still retains valid shutdown
         * ownership against both [cameraSupervisionGeneration] and [coordinator] state.
         */
        fun isCameraShutdownTokenValid(
            token: CameraShutdownToken,
            coordinator: CaptureGenerationCoordinator? = null
        ): Boolean {
            return synchronized(supervisorLock) {
                val activeMatches = activeCameraShutdownToken?.tokenId == token.tokenId
                val generationMatches = cameraSupervisionGeneration == token.supervisionGeneration
                val coordinatorSafe = if (coordinator != null) {
                    coordinator.evaluateSupervisorShutdownDecision(token.captureGeneration).shouldStopSupervisor
                } else {
                    true
                }
                activeMatches && generationMatches && !isCameraPromotionInFlight && !queuedCameraPromotionAfterShutdown && coordinatorSafe
            }
        }

        /**
         * Completes an active Camera shutdown identified by [token], releasing completion waiters
         * and restarting foreground promotion if a newer Camera start queued during shutdown (Race B).
         */
        fun completeCameraShutdown(token: CameraShutdownToken, context: Context? = null): Boolean {
            var contextToPromote: Context? = null
            var callbacksToFail: List<CameraPromotionCallback> = emptyList()
            val latchToRelease: CountDownLatch?

            synchronized(supervisorLock) {
                val active = activeCameraShutdownToken
                if (active == null || active.tokenId != token.tokenId) {
                    return false
                }

                activeCameraShutdownToken = null
                latchToRelease = cameraShutdownLatch
                cameraShutdownLatch = null

                val shouldRestartQueued = queuedCameraPromotionAfterShutdown && pendingCameraPromotionCallbacks.isNotEmpty()
                if (shouldRestartQueued) {
                    val targetCtx = queuedCameraPromotionContext ?: context?.applicationContext
                    queuedCameraPromotionAfterShutdown = false
                    queuedCameraPromotionContext = null
                    if (isSupervisorStopping || teardownCoordinator.isExecuting.get()) {
                        isCameraPromotionInFlight = false
                        isCameraActive = false
                        cameraSupervisionState = CameraSupervisionState.IDLE
                        cameraServerState = "STOPPED"
                        callbacksToFail = ArrayList(pendingCameraPromotionCallbacks)
                        pendingCameraPromotionCallbacks.clear()
                    } else if (targetCtx != null) {
                        cameraSupervisionState = CameraSupervisionState.PROMOTING
                        cameraServerState = "STARTING"
                        isCameraPromotionInFlight = true
                        contextToPromote = targetCtx
                    } else {
                        isCameraPromotionInFlight = false
                        cameraSupervisionState = CameraSupervisionState.IDLE
                        cameraServerState = "STOPPED"
                    }
                } else {
                    queuedCameraPromotionAfterShutdown = false
                    queuedCameraPromotionContext = null
                    isCameraActive = false
                    cameraSupervisionState = CameraSupervisionState.IDLE
                    cameraServerState = if (isCameraPausedByThermalCritical) "THERMAL_PAUSED" else "STOPPED"
                    supervisorState = if (isStorageActive) "RUNNING" else "STOPPED"
                }
            }

            latchToRelease?.countDown()

            if (callbacksToFail.isNotEmpty()) {
                try {
                    mainHandler.post {
                        callbacksToFail.forEach { cb ->
                            cb(false, "SUPERVISOR_STOPPING", "Platform supervisor is stopping due to timeout")
                        }
                    }
                } catch (_: Throwable) {
                    callbacksToFail.forEach { cb ->
                        cb(false, "SUPERVISOR_STOPPING", "Platform supervisor is stopping due to timeout")
                    }
                }
            } else if (contextToPromote != null) {
                launchCameraForegroundPromotion(contextToPromote!!)
            }

            return true
        }

        private fun completeCameraShutdownById(tokenId: Long, context: Context? = null): Boolean {
            val token = synchronized(supervisorLock) {
                val active = activeCameraShutdownToken
                if (active != null && active.tokenId == tokenId) active else null
            } ?: return false
            return completeCameraShutdown(token, context)
        }

        /**
         * Awaits completion of any in-progress Camera shutdown up to [timeoutMs].
         */
        fun awaitCameraShutdownCompletion(timeoutMs: Long): Boolean {
            val latch = synchronized(supervisorLock) {
                if (cameraSupervisionState == CameraSupervisionState.SHUTTING_DOWN) {
                    cameraShutdownLatch
                } else {
                    null
                }
            } ?: return true
            return try {
                latch.await(timeoutMs, TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
                false
            }
        }

        private fun launchCameraForegroundPromotion(context: Context) {
            val timeoutRunnable = Runnable {
                val callbacksToNotify = synchronized(supervisorLock) {
                    if (isCameraPromotionInFlight) {
                        isCameraPromotionInFlight = false
                        if (!isCameraActive && cameraSupervisionState == CameraSupervisionState.PROMOTING) {
                            cameraSupervisionState = CameraSupervisionState.IDLE
                        }
                        val list = ArrayList(pendingCameraPromotionCallbacks)
                        pendingCameraPromotionCallbacks.clear()
                        list
                    } else emptyList()
                }
                callbacksToNotify.forEach { cb ->
                    cb(false, "PROMOTION_TIMEOUT", "Camera foreground service promotion timed out after 5000ms")
                }
            }

            synchronized(supervisorLock) {
                cameraPromotionTimeoutRunnable = timeoutRunnable
            }
            try {
                mainHandler.postDelayed(timeoutRunnable, PROMOTION_TIMEOUT_MS)
            } catch (_: Throwable) {}

            val intent = Intent(context.applicationContext, PlatformSupervisorService::class.java).apply {
                action = ACTION_START_CAMERA
            }
            try {
                ContextCompat.startForegroundService(context.applicationContext, intent)
            } catch (e: Exception) {
                try {
                    mainHandler.removeCallbacks(timeoutRunnable)
                } catch (_: Throwable) {}
                val callbacksToNotify = synchronized(supervisorLock) {
                    isCameraPromotionInFlight = false
                    isCameraActive = false
                    if (cameraSupervisionState == CameraSupervisionState.PROMOTING) {
                        cameraSupervisionState = CameraSupervisionState.IDLE
                    }
                    cameraPromotionTimeoutRunnable = null
                    val list = ArrayList(pendingCameraPromotionCallbacks)
                    pendingCameraPromotionCallbacks.clear()
                    list
                }
                val errCode = if (e is SecurityException) "CAMERA_FGS_REJECTED" else "START_SERVICE_FAILED"
                callbacksToNotify.forEach { cb ->
                    cb(false, errCode, e.message ?: "Failed to start supervisor service")
                }
            }
        }

        /**
         * Asynchronously requests foreground service promotion with CAMERA type.
         * Guarantees that callback is invoked ONLY after supervisor has successfully
         * promoted itself to foreground with FOREGROUND_SERVICE_TYPE_CAMERA.
         *
         * Coordinates with any in-progress shutdown ([CameraSupervisionState.SHUTTING_DOWN]) so
         * a new start never assumes an exiting supervisor is still active (Phase 21.6.3.2.10).
         * Does NOT open Camera2 hardware.
         */
        fun requestCameraForegroundPromotion(
            context: Context,
            callback: CameraPromotionCallback
        ) {
            requestCameraForegroundPromotionInternal(context.applicationContext, callback)
        }

        internal fun requestCameraForegroundPromotionInternal(
            appContext: Context?,
            callback: CameraPromotionCallback
        ) {
            if (teardownCoordinator.isExecuting.get()) {
                try {
                    mainHandler.post {
                        callback(false, "TEARDOWN_IN_PROGRESS", "Platform supervisor teardown is currently executing")
                    }
                } catch (_: Throwable) {
                    callback(false, "TEARDOWN_IN_PROGRESS", "Platform supervisor teardown is currently executing")
                }
                return
            }

            val disposition = synchronized(supervisorLock) {
                if (isSupervisorStopping) {
                    PromotionDisposition.SUPERVISOR_STOPPING
                } else if (cameraSupervisionState == CameraSupervisionState.SHUTTING_DOWN || activeCameraShutdownToken != null) {
                    // Race B protection: shutdown is actively executing. Never assume the old
                    // supervisor is still active; queue promotion behind shutdown completion.
                    cameraSupervisionGeneration++
                    pendingCameraPromotionCallbacks.add(callback)
                    queuedCameraPromotionAfterShutdown = true
                    queuedCameraPromotionContext = appContext
                    PromotionDisposition.QUEUED_BEHIND_SHUTDOWN
                } else if (isCameraActive && cameraSupervisionState == CameraSupervisionState.ACTIVE) {
                    PromotionDisposition.ALREADY_ACTIVE
                } else {
                    pendingCameraPromotionCallbacks.add(callback)
                    if (!isCameraPromotionInFlight) {
                        cameraSupervisionGeneration++
                        cameraSupervisionState = CameraSupervisionState.PROMOTING
                        isCameraPromotionInFlight = true
                        PromotionDisposition.INITIATE_NOW
                    } else {
                        // Already in flight; request queued to receive same acknowledgement
                        PromotionDisposition.ALREADY_IN_FLIGHT
                    }
                }
            }

            when (disposition) {
                PromotionDisposition.SUPERVISOR_STOPPING -> {
                    try {
                        mainHandler.post { callback(false, "SUPERVISOR_STOPPING", "Platform supervisor is stopping due to timeout") }
                    } catch (_: Throwable) {
                        callback(false, "SUPERVISOR_STOPPING", "Platform supervisor is stopping due to timeout")
                    }
                }
                PromotionDisposition.ALREADY_ACTIVE -> {
                    try {
                        mainHandler.post { callback(true, null, null) }
                    } catch (_: Throwable) {
                        callback(true, null, null)
                    }
                }
                PromotionDisposition.INITIATE_NOW -> {
                    if (appContext != null) {
                        launchCameraForegroundPromotion(appContext)
                    }
                }
                PromotionDisposition.QUEUED_BEHIND_SHUTDOWN,
                PromotionDisposition.ALREADY_IN_FLIGHT -> {
                    // Will be initiated upon shutdown completion or notified with in-flight batch
                }
            }
        }

        /**
         * Signals supervisor that Camera capture has started (synchronous/intent helper).
         */
        fun onCameraStarted(context: Context, engine: CameraCaptureEngine) {
            // If shutdown is currently executing on another thread, await boundedly before starting.
            if (Looper.myLooper() != Looper.getMainLooper()) {
                awaitCameraShutdownCompletion(500L)
            }
            ensureNativeWebRtcInitialized(context)
            attachActiveCameraEngine(engine)
            synchronized(supervisorLock) {
                cameraSupervisionGeneration++
                cameraSupervisionState = CameraSupervisionState.ACTIVE
                isCameraActive = true
                isCameraPausedByThermalCritical = false
                lastThermalCriticalPauseGeneration = null
                lastSupervisorError = null
            }
            val intent = Intent(context.applicationContext, PlatformSupervisorService::class.java).apply {
                action = ACTION_START_CAMERA
            }
            try {
                ContextCompat.startForegroundService(context.applicationContext, intent)
            } catch (e: Exception) {
                synchronized(supervisorLock) {
                    isCameraActive = false
                    cameraSupervisionState = CameraSupervisionState.IDLE
                    cameraServerState = "ERROR"
                    supervisorState = if (isStorageActive) "RUNNING" else "ERROR"
                    lastSupervisorError = e.message
                }
                Log.w(TAG, "Failed to start supervisor foreground service for Camera: ${e.message}")
                throw e
            }
        }

        /**
         * Generation-safe supervisor shutdown entry point tied to an evaluated [SupervisorShutdownDecision]
         * (Phase 21.6.3.2.10). Returns the acquired [CameraShutdownToken] if shutdown started, or null if
         * invalidated by a newer reservation, active capture, or pending start (Race A).
         */
        fun onCameraStopped(
            context: Context,
            coordinator: CaptureGenerationCoordinator,
            decision: SupervisorShutdownDecision
        ): CameraShutdownToken? {
            val token = tryAcquireCameraShutdownToken(
                coordinator = coordinator,
                decision = decision,
                expectedCaptureGeneration = decision.evaluatedForGeneration
            ) ?: return null

            val intent = Intent(context.applicationContext, PlatformSupervisorService::class.java).apply {
                action = ACTION_STOP_CAMERA
                putExtra(EXTRA_CAMERA_SHUTDOWN_TOKEN_ID, token.tokenId)
                putExtra(EXTRA_CAMERA_SUPERVISION_GEN, token.supervisionGeneration)
                putExtra(EXTRA_CAMERA_CAPTURE_GEN, token.captureGeneration ?: -1)
            }
            try {
                context.startService(intent)
            } catch (_: Exception) {
                completeCameraShutdown(token, context)
            }
            return token
        }

        /**
         * Signals supervisor that Camera capture has stopped (legacy compatibility overload).
         */
        fun onCameraStopped(context: Context) {
            val token = tryAcquireCameraShutdownToken(coordinator = null) ?: return
            val intent = Intent(context.applicationContext, PlatformSupervisorService::class.java).apply {
                action = ACTION_STOP_CAMERA
                putExtra(EXTRA_CAMERA_SHUTDOWN_TOKEN_ID, token.tokenId)
                putExtra(EXTRA_CAMERA_SUPERVISION_GEN, token.supervisionGeneration)
                putExtra(EXTRA_CAMERA_CAPTURE_GEN, -1)
            }
            try {
                context.startService(intent)
            } catch (_: Exception) {
                completeCameraShutdown(token, context)
            }
        }

        fun setDataSyncActive(active: Boolean) {
            synchronized(supervisorLock) {
                isDataSyncActive = active
            }
        }

        internal fun getOrCreateResourceMonitor(
            context: Context? = null,
            overrideMonitorForTesting: ResourceProtectionMonitor? = null
        ): ResourceProtectionMonitor {
            val appCtx = context?.applicationContext
            if (appCtx != null) {
                resourceMonitorAppContext = appCtx
            }
            if (overrideMonitorForTesting != null) {
                resourceMonitorInstance = overrideMonitorForTesting
                return overrideMonitorForTesting
            }
            return synchronized(supervisorLock) {
                resourceMonitorInstance ?: ResourceProtectionMonitor(
                    context = resourceMonitorAppContext,
                    listener = serviceResourceTelemetryListener
                ).also { resourceMonitorInstance = it }
            }
        }

        internal fun setResourceTelemetryUiListener(listener: ResourceTelemetryListener?) {
            uiResourceTelemetryListener = listener
        }

        internal fun clearResourceTelemetryUiListener(listener: ResourceTelemetryListener?) {
            if (uiResourceTelemetryListener === listener) {
                uiResourceTelemetryListener = null
            }
        }

        internal fun startCameraResourceMonitoring(
            context: Context? = null,
            captureGeneration: Int? = null
        ): Long {
            val monitor = getOrCreateResourceMonitor(context)
            if (captureGeneration != null) {
                cameraNetworkHandoffMonitorInstance?.updateCaptureGeneration(captureGeneration)
            }
            return monitor.startMonitoring(captureGeneration)
        }

        internal fun updateCameraResourceMonitoringGeneration(captureGeneration: Int?) {
            resourceMonitorInstance?.updateCaptureGeneration(captureGeneration)
            cameraNetworkHandoffMonitorInstance?.updateCaptureGeneration(captureGeneration)
        }

        internal fun stopCameraResourceMonitoringIfCameraIdle(
            coordinator: CaptureGenerationCoordinator? = null,
            expectedMonitoringGeneration: Long? = null
        ): Boolean {
            val shouldStop = synchronized(supervisorLock) {
                val coord = coordinator ?: activeCameraEngine?.coordinator
                val coordIdle = coord?.let { !it.hasPendingStart && it.activeContext == null } ?: true
                !isCameraActive &&
                    !isCameraPromotionInFlight &&
                    !queuedCameraPromotionAfterShutdown &&
                    coordIdle
            }
            if (!shouldStop) {
                return false
            }
            return resourceMonitorInstance?.stopMonitoring(expectedMonitoringGeneration) ?: false
        }

        internal fun getOrCreateCameraNetworkHandoffMonitor(
            context: Context? = null,
            overrideMonitorForTesting: CameraNetworkHandoffMonitor? = null
        ): CameraNetworkHandoffMonitor {
            val appCtx = context?.applicationContext
            if (appCtx != null) {
                cameraNetworkHandoffAppContext = appCtx
            }
            if (overrideMonitorForTesting != null) {
                cameraNetworkHandoffMonitorInstance = overrideMonitorForTesting
                return overrideMonitorForTesting
            }
            return synchronized(supervisorLock) {
                cameraNetworkHandoffMonitorInstance ?: CameraNetworkHandoffMonitor(
                    context = cameraNetworkHandoffAppContext,
                    listener = serviceCameraNetworkHandoffListener
                ).also { cameraNetworkHandoffMonitorInstance = it }
            }
        }

        internal fun startCameraNetworkHandoffMonitoring(
            context: Context? = null,
            captureGeneration: Int? = null
        ): Long {
            val monitor = getOrCreateCameraNetworkHandoffMonitor(context)
            return monitor.startMonitoring(captureGeneration)
        }

        internal fun stopCameraNetworkHandoffMonitoringIfCameraIdle(
            coordinator: CaptureGenerationCoordinator? = null,
            expectedMonitoringGeneration: Long? = null
        ): Boolean {
            val shouldStop = synchronized(supervisorLock) {
                val coord = coordinator ?: activeCameraEngine?.coordinator
                val coordIdle = coord?.let { !it.hasPendingStart && it.activeContext == null } ?: true
                !isCameraActive &&
                    !isCameraPromotionInFlight &&
                    !queuedCameraPromotionAfterShutdown &&
                    coordIdle
            }
            if (!shouldStop) {
                return false
            }
            return cameraNetworkHandoffMonitorInstance?.stopMonitoring(expectedMonitoringGeneration) ?: false
        }

        internal fun handleCameraNetworkHandoff(
            captureGeneration: Int?,
            transportSummary: String
        ): Int {
            val canRestart = synchronized(supervisorLock) {
                !isSupervisorStopping && (isCameraActive || activeCameraEngine?.coordinator?.activeContext != null)
            }
            if (!canRestart) {
                return 0
            }
            val currentEngineGen = getActiveCameraEngine()?.currentGeneration
            if (captureGeneration != null && captureGeneration > 0 &&
                currentEngineGen != null && currentEngineGen > 0 &&
                captureGeneration != currentEngineGen
            ) {
                return 0
            }
            // Trigger in-place WebRTC ICE restart across active viewer sessions strictly isolated from
            // Camera2 sensor/MediaCodecEncoder and Storage (LocalServerEngine / RemoteNodeTunnelManager).
            return nativeWebRtcPeerAdapter.triggerIceRestartForActiveSessions("NETWORK_HANDOFF_$transportSummary")
        }

        internal fun probeResourceTelemetry(context: Context? = null): ResourceTelemetrySnapshot {
            return getOrCreateResourceMonitor(context).probeSnapshot()
        }

        internal fun notifyMemoryTrimEvent(isWarning: Boolean) {
            val monitor = resourceMonitorInstance ?: return
            if (monitor.isMonitoringActive) {
                monitor.onMemoryTrimEvent(isWarning)
            }
        }

        internal fun handleThermalCriticalTelemetry(
            snapshot: ResourceTelemetrySnapshot,
            context: Context? = resourceMonitorAppContext
        ) {
            try {
                uiResourceTelemetryListener?.onResourceTelemetryChanged(snapshot)
            } catch (_: Exception) {}

            if (snapshot.memoryLevel == net.remotenode.fileserver.camera.MemoryPressureLevel.WARNING) {
                // Protect Camera2 and live WebRTC on memory pressure by halting only local recording
                stopActiveLocalRecording("MEMORY_PRESSURE")
            }

            if (snapshot.thermalLevel != ThermalPressureLevel.CRITICAL) {
                return
            }

            val shouldDispatch = synchronized(supervisorLock) {
                if (isSupervisorStopping) {
                    false
                } else {
                    val coord = activeCameraEngine?.coordinator
                    val activeGen = coord?.activeContext?.generation
                    val pendingGen = coord?.let { if (it.hasPendingStart) it.generation else null }
                    val targetGen = snapshot.generation
                    val genMatches = if (targetGen != null && targetGen > 0) {
                        targetGen == activeGen || targetGen == pendingGen ||
                            (activeGen == null && pendingGen == null && (isCameraActive || isCameraPromotionInFlight))
                    } else {
                        isCameraActive || isCameraPromotionInFlight || activeGen != null || pendingGen != null
                    }
                    genMatches && (isCameraActive || isCameraPromotionInFlight || queuedCameraPromotionAfterShutdown || activeGen != null || pendingGen != null)
                }
            }

            if (!shouldDispatch) {
                return
            }

            val appCtx = context?.applicationContext
            if (appCtx != null) {
                val intent = Intent(appCtx, PlatformSupervisorService::class.java).apply {
                    action = ACTION_THERMAL_CRITICAL_PAUSE_CAMERA
                    putExtra(EXTRA_CAMERA_CAPTURE_GEN, snapshot.generation ?: -1)
                    putExtra(EXTRA_CAMERA_MONITORING_GEN, snapshot.monitoringGeneration)
                }
                try {
                    appCtx.startService(intent)
                    return
                } catch (_: Exception) {}
            }

            // Headless / test fallback when startService is unavailable
            pauseCameraForThermalCriticalLockedAndStop(
                context = appCtx,
                targetCaptureGen = snapshot.generation,
                expectedMonitoringGen = snapshot.monitoringGeneration
            )
        }

        /**
         * Service-owned critical thermal Camera suspension (Phase 21.7.3).
         * Stops ONLY the offending Camera capture generation even if MainActivity / Dart UI is absent,
         * while keeping Storage HTTP engine and Gateway tunnel completely untouched.
         */
        internal fun pauseCameraForThermalCriticalLockedAndStop(
            context: Context? = null,
            targetCaptureGen: Int? = null,
            expectedMonitoringGen: Long? = null
        ): Boolean {
            val engineToStop: CameraCaptureEngine?
            val captureGenToStop: Int?
            val pendingGenToAbort: Int?
            val storageStillActive: Boolean
            val cancelledCallbacks: List<CameraPromotionCallback>
            val latchToRelease: CountDownLatch?

            synchronized(supervisorLock) {
                if (isSupervisorStopping) {
                    return false
                }
                val currentMonGen = resourceMonitorInstance?.currentMonitoringGeneration ?: 0L
                if (expectedMonitoringGen != null && expectedMonitoringGen > 0L &&
                    currentMonGen > 0L && expectedMonitoringGen != currentMonGen
                ) {
                    return false
                }

                val coord = activeCameraEngine?.coordinator
                val activeGen = coord?.activeContext?.generation
                val pendingGen = coord?.let { if (it.hasPendingStart) it.generation else null }

                if (targetCaptureGen != null && targetCaptureGen > 0) {
                    val matchesActiveOrPending = (targetCaptureGen == activeGen) ||
                        (targetCaptureGen == pendingGen) ||
                        (activeGen == null && pendingGen == null && (isCameraActive || isCameraPromotionInFlight))
                    if (!matchesActiveOrPending) {
                        return false
                    }
                }

                if (!isCameraActive && !isCameraPromotionInFlight &&
                    !queuedCameraPromotionAfterShutdown && activeGen == null && pendingGen == null
                ) {
                    return false
                }

                engineToStop = activeCameraEngine
                captureGenToStop = activeGen ?: if (targetCaptureGen != null && targetCaptureGen > 0) targetCaptureGen else null
                pendingGenToAbort = pendingGen

                isCameraActive = false
                cameraSupervisionState = CameraSupervisionState.IDLE
                cameraServerState = "THERMAL_PAUSED"
                isCameraPausedByThermalCritical = true
                lastThermalCriticalPauseGeneration = captureGenToStop ?: pendingGenToAbort
                supervisorState = if (isStorageActive) "RUNNING" else "STOPPED"
                lastSupervisorError = "Thermal critical condition detected. Camera capture paused safely."

                activeCameraShutdownToken = null
                latchToRelease = cameraShutdownLatch
                cameraShutdownLatch = null

                try {
                    cameraPromotionTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
                } catch (_: Throwable) {}
                cameraPromotionTimeoutRunnable = null
                queuedCameraPromotionAfterShutdown = false
                queuedCameraPromotionContext = null
                if (isCameraPromotionInFlight || pendingCameraPromotionCallbacks.isNotEmpty()) {
                    isCameraPromotionInFlight = false
                    cancelledCallbacks = ArrayList(pendingCameraPromotionCallbacks)
                    pendingCameraPromotionCallbacks.clear()
                } else {
                    cancelledCallbacks = emptyList()
                }

                storageStillActive = isStorageActive
            }

            latchToRelease?.countDown()

            if (cancelledCallbacks.isNotEmpty()) {
                try {
                    mainHandler.post {
                        cancelledCallbacks.forEach {
                            it(false, "THERMAL_CRITICAL", "Thermal critical condition prevented Camera capture")
                        }
                    }
                } catch (_: Throwable) {
                    cancelledCallbacks.forEach {
                        it(false, "THERMAL_CRITICAL", "Thermal critical condition prevented Camera capture")
                    }
                }
            }

            stopActiveLocalRecording("THERMAL_CRITICAL")

            if (pendingGenToAbort != null && pendingGenToAbort > 0) {
                try {
                    engineToStop?.coordinator?.abortPendingStart(pendingGenToAbort)
                } catch (_: Exception) {}
            }

            if (captureGenToStop != null && captureGenToStop > 0) {
                try {
                    engineToStop?.stopCaptureForGeneration(captureGenToStop)
                } catch (_: Exception) {}
            } else {
                try {
                    engineToStop?.stopCapture()
                } catch (_: Exception) {}
            }

            try {
                resourceMonitorInstance?.stopMonitoring()
            } catch (_: Exception) {}
            try {
                val invGen = captureGenToStop ?: pendingGenToAbort
                if (invGen != null && invGen > 0) {
                    mediaSessionCoordinator.invalidateForCaptureGeneration(invGen, "THERMAL_CRITICAL")
                } else {
                    mediaSessionCoordinator.invalidateAllSessions("THERMAL_CRITICAL")
                }
            } catch (_: Exception) {}

            return true
        }

        /**
         * Computes the Android 14+ (UPSIDE_DOWN_CAKE) foregroundServiceType bitmask
         * based on active engines and data synchronization state (Phase 21.5.1.2).
         *
         * Storage engine foundation:
         * - Ongoing persistent HTTP file server engine uses FOREGROUND_SERVICE_TYPE_SPECIAL_USE.
         * - FOREGROUND_SERVICE_TYPE_DATA_SYNC is attached only when genuine bulk file synchronization
         *   is active (or on API < 35 for backwards compatibility with Android 14 requirements).
         * - Camera engine uses FOREGROUND_SERVICE_TYPE_CAMERA.
         */
        fun computeForegroundServiceType(
            storageActive: Boolean,
            cameraActive: Boolean,
            dataSyncActive: Boolean = isDataSyncActive
        ): Int {
            var type = 0
            if (storageActive) {
                type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
                if (dataSyncActive || Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) {
                    type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                }
            }
            if (cameraActive) {
                type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
            }
            if (type == 0) {
                type = ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
            }
            return type
        }

        /**
         * Computes the user-facing persistent notification text based on active engines.
         */
        fun computeStatusText(
            storageActive: Boolean,
            cameraActive: Boolean,
            port: Int = 8080,
            tunnelStateText: String? = null
        ): String {
            return when {
                storageActive && cameraActive -> {
                    "Storage & Camera active (Port $port)"
                }
                storageActive -> {
                    if (!tunnelStateText.isNullOrBlank()) {
                        "File server on port $port | Gateway: $tunnelStateText"
                    } else {
                        "File server active on port $port"
                    }
                }
                cameraActive -> {
                    "Camera capture engine active"
                }
                else -> {
                    "ZdexCloud background services idle"
                }
            }
        }

        /**
         * State reset helper for write-only tests and testing harnesses.
         */
        internal fun resetStateForTesting() {
            val latchToRelease: CountDownLatch?
            synchronized(supervisorLock) {
                isStorageActive = false
                isCameraActive = false
                isDataSyncActive = false
                isSupervisorStopping = false
                isCameraPausedByThermalCritical = false
                lastThermalCriticalPauseGeneration = null
                uiResourceTelemetryListener = null
                try {
                    resourceMonitorInstance?.stopMonitoring()
                } catch (_: Exception) {}
                resourceMonitorInstance = null
                resourceMonitorAppContext = null
                try {
                    cameraNetworkHandoffMonitorInstance?.stopMonitoring()
                } catch (_: Exception) {}
                cameraNetworkHandoffMonitorInstance = null
                cameraNetworkHandoffAppContext = null
                try {
                    mediaSessionCoordinator.invalidateAllSessions("TEST_RESET")
                } catch (_: Exception) {}
                try {
                    activeRecordingUploadCoordinator?.cancelPendingAndActive("TEST_RESET")
                } catch (_: Exception) {}
                activeRecordingUploadCoordinator = null
                try {
                    activeLocalRecordingPipeline?.stopRecording("TEST_RESET", awaitDrainMs = 500L)
                } catch (_: Exception) {}
                activeLocalRecordingPipeline = null
                authenticatedRecordingUserId = null
                try {
                    cameraSignalingClient?.disconnect("TEST_RESET")
                } catch (_: Exception) {}
                uiSignalingStateListener = null
                nativeWebRtcPeerAdapter.clearControlPlaneConfig()
                nativeWebRtcPeerAdapter.clearVolatileIceServers()
                cameraSupervisionState = CameraSupervisionState.IDLE
                cameraSupervisionGeneration = 0L
                cameraShutdownTokenCounter = 0L
                activeCameraShutdownToken = null
                latchToRelease = cameraShutdownLatch
                cameraShutdownLatch = null
                queuedCameraPromotionAfterShutdown = false
                queuedCameraPromotionContext = null
                storageServerState = "STOPPED"
                cameraServerState = "STOPPED"
                supervisorState = "STOPPED"
                activePort = 8080
                lastSupervisorError = null
                activeCameraEngine = null
                shutdownGeneration = 0L
                activeStorageGeneration = 0L
                activeCameraGeneration = 0L
                isCameraPromotionInFlight = false
                try {
                    cameraPromotionTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
                } catch (_: Throwable) {}
                cameraPromotionTimeoutRunnable = null
                pendingCameraPromotionCallbacks.clear()
                teardownCoordinator.forceResetForTesting()
            }
            latchToRelease?.countDown()
        }

        /**
         * State mutation helper for unit tests simulating engine states.
         */
        internal fun setEngineStateForTesting(
            storage: Boolean,
            camera: Boolean,
            port: Int = 8080,
            dataSync: Boolean = false,
            storageGen: Long = 1L,
            cameraGen: Long = 1L
        ) {
            synchronized(supervisorLock) {
                isStorageActive = storage
                isCameraActive = camera
                isDataSyncActive = dataSync
                activePort = port
                activeStorageGeneration = storageGen
                activeCameraGeneration = cameraGen
                cameraSupervisionState = if (camera) CameraSupervisionState.ACTIVE else CameraSupervisionState.IDLE
                if (camera && cameraSupervisionGeneration == 0L) {
                    cameraSupervisionGeneration = cameraGen
                }
                storageServerState = if (storage) "RUNNING" else "STOPPED"
                cameraServerState = if (camera) "RUNNING" else "STOPPED"
                supervisorState = if (storage || camera) "RUNNING" else "STOPPED"
            }
        }
    }

    inner class SupervisorBinder : android.os.Binder() {
        val service: PlatformSupervisorService
            get() = this@PlatformSupervisorService
    }

    private val binder = SupervisorBinder()
    private val wakeWifiLock = Any()
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var systemEventReceiver: BroadcastReceiver? = null
    private var systemComponentCallbacks: ComponentCallbacks2? = null
    @Volatile
    private var latestStartId: Int = 0

    private val tunnelListener: (Map<String, Any?>) -> Unit = {
        val shouldRefresh = synchronized(supervisorLock) {
            isStorageActive && !isSupervisorStopping
        }
        if (shouldRefresh) {
            updateNotification()
        }
    }

    override fun onBind(intent: Intent?): IBinder = binder

    override fun onCreate() {
        super.onCreate()
        if (teardownCoordinator.isTeardownCompleted && !teardownCoordinator.isExecuting.get()) {
            teardownCoordinator.reset()
        }
        synchronized(supervisorLock) {
            if (!teardownCoordinator.isExecuting.get()) {
                isSupervisorStopping = false
            }
        }
        createNotificationChannel()

        // Immediate foreground promotion in onCreate to satisfy Android 14+ FGS start timeouts
        try {
            val snap = snapshotNotificationState()
            val initialNotif = buildNotification("Initializing ZdexCloud services...", snap)
            promoteToForeground(initialNotif, snap.fgsType, throwOnFailure = false)
        } catch (e: Exception) {
            Log.e(TAG, "onCreate promoteToForeground failed: ${e.message}")
        }

        registerSystemEventReceiver()
        registerSystemComponentCallbacks()
        NetworkWatcher.start(this)
        RemoteNodeTunnelManager.addListener(tunnelListener)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        latestStartId = startId
        if (intent == null) {
            // OS Process Recreation handling
            val storageDesired = RemoteNodeServerService.getDesiredServerEnabled(this)
            val tunnelDesired = RemoteNodeServerService.getDesiredTunnelEnabled(this)

            if (storageDesired || tunnelDesired) {
                acquireWakeLock()
                acquireWifiLock()
                scheduleNextKeepAliveAlarm()
                val port = RemoteNodeServerService.getPersistedPort(this)
                handleStartStorage(port)
                return START_STICKY
            } else if (!isCameraSupervisionActiveOrPromoting()) {
                stopSupervisorIfNoEngines()
                return START_NOT_STICKY
            }
            updateNotification()
            return START_STICKY
        }

        val action = intent.action ?: ACTION_START_STORAGE

        when (action) {
            ACTION_START_STORAGE -> {
                val port = intent.getIntExtra(EXTRA_PORT, RemoteNodeServerService.getPersistedPort(this))
                val customPath = intent.getStringExtra(EXTRA_STORAGE_PATH)
                val user = intent.getStringExtra(EXTRA_USERNAME)
                val pass = intent.getStringExtra(EXTRA_PASSWORD)
                if (user != null && pass != null) {
                    RemoteNodeServerService.engine.setCredentials(user, pass)
                }
                handleStartStorage(port, customPath)
            }

            ACTION_STOP_STORAGE -> {
                val targetStorageGen = intent.getLongExtra(EXTRA_STORAGE_GENERATION, -1L)
                handleStopStorage(if (targetStorageGen > 0L) targetStorageGen else null)
            }

            ACTION_RESTART_STORAGE -> {
                val port = intent.getIntExtra(EXTRA_PORT, activePort)
                val customPath = intent.getStringExtra(EXTRA_STORAGE_PATH)
                handleRestartStorage(port, customPath)
            }

            ACTION_START_TUNNEL -> {
                acquireWakeLock()
                acquireWifiLock()
                scheduleNextKeepAliveAlarm()
                val devId = intent.getStringExtra(EXTRA_DEVICE_ID)
                val token = intent.getStringExtra(EXTRA_SESSION_TOKEN)
                val apiBase = intent.getStringExtra(EXTRA_API_BASE_URL)
                val gatewayWs = intent.getStringExtra(EXTRA_GATEWAY_WS_URL)
                val deviceCredential = intent.getStringExtra(EXTRA_DEVICE_CREDENTIAL)
                    ?: net.remotenode.fileserver.security.AndroidSecureStorage.readKv(this, "device_credential")

                if (!devId.isNullOrEmpty() && !token.isNullOrEmpty() && !apiBase.isNullOrEmpty() && !gatewayWs.isNullOrEmpty()) {
                    RemoteNodeServerService.persistTunnelConfig(this, devId, token, apiBase, gatewayWs, deviceCredential)
                    synchronized(tunnelLifecycleLock) {
                        RemoteNodeTunnelManager.startTunnel(this, devId, token, apiBase, gatewayWs, deviceCredential)
                    }
                }
                updateNotification()
            }

            ACTION_STOP_TUNNEL -> {
                RemoteNodeServerService.setDesiredTunnelEnabled(this, false)
                synchronized(tunnelLifecycleLock) {
                    RemoteNodeTunnelManager.stopTunnel()
                }
                if (!isStorageActive) {
                    cancelKeepAliveAlarm()
                }
                updateNotification()
            }

            ACTION_START_CAMERA -> {
                handleStartCamera()
            }

            ACTION_STOP_CAMERA -> {
                handleStopCamera(intent)
            }

            ACTION_THERMAL_CRITICAL_PAUSE_CAMERA -> {
                val capGen = intent.getIntExtra(EXTRA_CAMERA_CAPTURE_GEN, -1).takeIf { it > 0 }
                val monGen = intent.getLongExtra(EXTRA_CAMERA_MONITORING_GEN, -1L).takeIf { it > 0L }
                handleThermalCriticalPauseCamera(capGen, monGen)
            }

            ACTION_STOP_ALL -> {
                handleStopAll()
            }

            ACTION_KEEPALIVE_PULSE -> {
                if (isStorageActive || RemoteNodeServerService.getDesiredTunnelEnabled(this)) {
                    acquireWakeLock()
                    acquireWifiLock()
                    RemoteNodeTunnelManager.checkAndPulseKeepalive()
                    scheduleNextKeepAliveAlarm()
                } else {
                    cancelKeepAliveAlarm()
                }
            }
        }

        return START_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        super.onTaskRemoved(rootIntent)
        Log.i(TAG, "onTaskRemoved: storageActive=$isStorageActive cameraActive=$isCameraActive")
        if (isAnyEngineActive) {
            acquireWakeLock()
            acquireWifiLock()
            scheduleNextKeepAliveAlarm()
            updateNotification()
        }
    }

    /**
     * Android 15 (API 35+) Foreground Service Timeout Handler (Phase 21.5.1.2).
     *
     * Invoked when the 6-hour execution quota for FOREGROUND_SERVICE_TYPE_DATA_SYNC expires.
     * The platform contract mandates stopping the service via stopSelf() within a short deadline.
     * Guarantees that:
     * 1. Storage server and tunnel connections are stopped immediately.
     * 2. Active CameraCaptureEngine is stopped and released synchronously so Camera NEVER
     *    remains in a false running state.
     * 3. Power/Wifi locks are released.
     * 4. Foreground notification is cleanly demoted and removed.
     * 5. stopSelf() is executed within deadline.
     */
    /**
     * Executes idempotent non-blocking teardown of native resources (Storage, Camera2, MediaCodec, locks) (Phase 21.5.1.4).
     * Guarantees that timeout handling and onDestroy cannot double-release resources.
     */
    internal fun executeIdempotentTeardown(cameraEngine: CameraCaptureEngine? = null) {
        val snapshot = synchronized(supervisorLock) {
            val currentGen = shutdownGeneration
            val targetEngine = cameraEngine ?: activeCameraEngine
            TeardownSnapshot(
                supervisorGeneration = currentGen,
                storageGeneration = activeStorageGeneration,
                cameraGeneration = activeCameraGeneration,
                cameraCaptureGeneration = targetEngine?.currentGeneration ?: 0,
                cameraEngine = targetEngine,
                wasStorageActive = isStorageActive,
                wasCameraActive = isCameraActive,
                wasTunnelActive = isTunnelActive()
            )
        }
        teardownCoordinator.scheduleTeardown(snapshot) { success, _ ->
            synchronized(supervisorLock) {
                if (shutdownGeneration == snapshot.supervisorGeneration) {
                    isStorageActive = false
                    storageServerState = if (success) "STOPPED" else "ERROR"
                    isCameraActive = false
                    cameraServerState = if (success) "STOPPED" else "ERROR"
                    supervisorState = if (success) "STOPPED" else "ERROR"
                    isSupervisorStopping = false
                }
            }
            try {
                cancelKeepAliveAlarm()
                releaseWifiLock()
                releaseWakeLock()
            } catch (_: Exception) {}
        }
    }

    /**
     * Android 15 (API 35+) Foreground Service Timeout Handler (Phase 21.5.1.3).
     *
     * Invoked when the 6-hour execution quota for FOREGROUND_SERVICE_TYPE_DATA_SYNC expires.
     * Android requires the service to stop itself within seconds.
     * Enforces deadline-first stop: stopForeground() + stopSelf() called immediately before
     * background non-blocking cleanup of native engines is dispatched.
     */
    override fun onTimeout(startId: Int, fgsType: Int) {
        Log.w(TAG, "onTimeout: startId=$startId fgsType=$fgsType")
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM &&
            (fgsType and ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC) != 0
        ) {
            handleDataSyncTimeout(startId)
        } else {
            super.onTimeout(startId, fgsType)
        }
    }

    /**
     * Internal deadline-first timeout handling logic (Phase 21.5.1.4).
     *
     * 1. Rejects/stops DATA_SYNC immediately so no new transfer begins.
     * 2. Flags supervisor as stopping and increments shutdownGeneration so no new start races.
     * 3. Sets storageServerState, cameraServerState, and supervisorState to STOPPING (state integrity).
     * 4. Satisfies platform deadline immediately: stopForeground() + stopSelf().
     * 5. Dispatches non-blocking idempotent background cleanup for native engines via teardownCoordinator.
     * 6. Confirmed completion callback transitions states to STOPPED.
     */
    internal fun handleDataSyncTimeout(startId: Int = 0) {
        Log.w(TAG, "handleDataSyncTimeout: DATA_SYNC quota expired on Android 15. Executing deadline-first supervisor shutdown.")
        val snapshot: TeardownSnapshot
        val cancelledCallbacks: List<CameraPromotionCallback>
        val latchToRelease: CountDownLatch?

        synchronized(supervisorLock) {
            // 1. Immediately reject/stop DATA_SYNC operations
            isDataSyncActive = false

            // 2. Prevent new start or promotion requests from racing with teardown
            shutdownGeneration++
            val currentGen = shutdownGeneration
            isSupervisorStopping = true

            // Cancel any pending camera foreground promotions cleanly
            cameraPromotionTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
            cameraPromotionTimeoutRunnable = null
            isCameraPromotionInFlight = false
            queuedCameraPromotionAfterShutdown = false
            queuedCameraPromotionContext = null
            cancelledCallbacks = ArrayList(pendingCameraPromotionCallbacks)
            pendingCameraPromotionCallbacks.clear()

            activeCameraShutdownToken = null
            latchToRelease = cameraShutdownLatch
            cameraShutdownLatch = null
            cameraSupervisionState = CameraSupervisionState.SHUTTING_DOWN

            // 3. Update states to reflect teardown in progress (STOPPING rather than false STOPPED)
            RemoteNodeServerService.setDesiredTunnelEnabled(this, false)
            RemoteNodeServerService.setDesiredServerEnabled(this, false)
            storageServerState = "STOPPING"
            cameraServerState = "STOPPING"
            supervisorState = "STOPPING"
            lastSupervisorError = "DATA_SYNC timeout (Android 15 6-hour quota reached). Shared supervisor stopping."

            val cameraToStop = activeCameraEngine
            activeCameraEngine = null

            snapshot = TeardownSnapshot(
                supervisorGeneration = currentGen,
                storageGeneration = activeStorageGeneration,
                cameraGeneration = activeCameraGeneration,
                cameraCaptureGeneration = cameraToStop?.currentGeneration ?: 0,
                cameraEngine = cameraToStop,
                wasStorageActive = isStorageActive,
                wasCameraActive = isCameraActive,
                wasTunnelActive = isTunnelActive()
            )

            isStorageActive = false
            isCameraActive = false
        }

        latchToRelease?.countDown()
        if (cancelledCallbacks.isNotEmpty()) {
            try {
                mainHandler.post {
                    cancelledCallbacks.forEach { cb ->
                        cb(false, "SUPERVISOR_STOPPING", "Platform supervisor is stopping due to timeout")
                    }
                }
            } catch (_: Throwable) {
                cancelledCallbacks.forEach { cb ->
                    cb(false, "SUPERVISOR_STOPPING", "Platform supervisor is stopping due to timeout")
                }
            }
        }

        // 4. DEADLINE-FIRST: Promptly execute platform stop actions without waiting for native teardown
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } else {
            @Suppress("DEPRECATION")
            stopForeground(true)
        }

        if (startId > 0) {
            stopSelf(startId)
        } else {
            stopSelf()
        }

        try {
            resourceMonitorInstance?.stopMonitoring()
        } catch (_: Exception) {}
        try {
            cameraNetworkHandoffMonitorInstance?.stopMonitoring()
        } catch (_: Exception) {}
        try {
            stopActiveLocalRecording("DATA_SYNC_TIMEOUT")
        } catch (_: Exception) {}
        try {
            mediaSessionCoordinator.invalidateAllSessions("DATA_SYNC_TIMEOUT")
        } catch (_: Exception) {}
        try {
            disconnectCameraSignaling("DATA_SYNC_TIMEOUT")
        } catch (_: Exception) {}

        // 5. Asynchronous non-blocking native teardown coordinated with state integrity
        teardownCoordinator.scheduleTeardown(snapshot) { success, err ->
            synchronized(supervisorLock) {
                if (shutdownGeneration == snapshot.supervisorGeneration) {
                    isStorageActive = false
                    storageServerState = if (success) "STOPPED" else "ERROR"
                    isCameraActive = false
                    cameraServerState = if (success) "STOPPED" else "ERROR"
                    cameraSupervisionState = CameraSupervisionState.IDLE
                    supervisorState = if (success) "STOPPED" else "ERROR"
                    isSupervisorStopping = false
                    if (err != null) {
                        lastSupervisorError = "Teardown error: $err"
                    }
                }
            }
            try {
                cancelKeepAliveAlarm()
                releaseWifiLock()
                releaseWakeLock()
            } catch (_: Exception) {}
        }
    }

    // -------------------------------------------------------------------------
    // Storage Engine Lifecycle Operations
    // -------------------------------------------------------------------------

    private fun handleStartStorage(port: Int, customStoragePath: String? = null) {
        if (teardownCoordinator.isExecuting.get()) {
            val completed = teardownCoordinator.awaitCompletion(300L)
            if (!completed && teardownCoordinator.isExecuting.get()) {
                Log.w(TAG, "Storage start rejected: Teardown still executing after 300ms wait")
                synchronized(supervisorLock) {
                    storageServerState = "BUSY_TEARDOWN_IN_PROGRESS"
                    lastSupervisorError = "Cannot start Storage: Teardown still in progress after 300ms timeout"
                }
                updateNotification()
                return
            }
        }

        var shouldStartTunnel = false
        var startSucceeded = false
        var shouldStopSupervisorOnFailure = false
        synchronized(storageLifecycleLock) {
            val (shouldProceed, validatedPort, storageDir) = synchronized(supervisorLock) {
                if (isSupervisorStopping) {
                    Log.w(TAG, "Storage start rejected: PlatformSupervisorService is stopping due to timeout")
                    return@synchronized Triple(false, 0, null)
                }
                shutdownGeneration++
                activeStorageGeneration = shutdownGeneration

                val p = if (port in 1024..65535) port else 8080
                // Idempotent start protection
                if (isStorageActive && activePort == p) {
                    return@synchronized Triple(false, p, null)
                }

                storageServerState = "STARTING"
                activePort = p
                RemoteNodeServerService.persistPort(this@PlatformSupervisorService, p)
                RemoteNodeServerService.setDesiredServerEnabled(this@PlatformSupervisorService, true)

                val storagePath = if (!customStoragePath.isNullOrBlank()) {
                    RemoteNodeServerService.persistStoragePath(this@PlatformSupervisorService, customStoragePath)
                    customStoragePath
                } else {
                    RemoteNodeServerService.getPersistedStoragePath(this@PlatformSupervisorService)
                }
                val dir = File(storagePath).apply { if (!exists()) mkdirs() }
                Triple(true, p, dir)
            }

            if (!shouldProceed || storageDir == null) {
                if (synchronized(supervisorLock) { isAnyEngineActive || isCameraSupervisionActiveOrPromoting() }) {
                    updateNotification()
                }
                return
            }

            val targetStorageGen = synchronized(supervisorLock) { activeStorageGeneration }
            acquireWakeLock()
            acquireWifiLock()
            scheduleNextKeepAliveAlarm()

            // Execute engine.start outside of supervisorLock; serialized by storageLifecycleLock
            val startResult = try {
                RemoteNodeServerService.engine.start(validatedPort, storageDir, applicationContext)
            } catch (e: Exception) {
                Log.e(TAG, "Storage startup exception", e)
                mapOf("success" to false, "error" to e.message)
            }

            val isSuccess = startResult["success"] == true
            var staleOrStopping = false
            synchronized(supervisorLock) {
                if (isSupervisorStopping || activeStorageGeneration != targetStorageGen) {
                    staleOrStopping = true
                    isStorageActive = false
                    Log.w(TAG, "Storage start result ignored: superseded or supervisor stopping (targetGen=$targetStorageGen, activeGen=$activeStorageGeneration, stopping=$isSupervisorStopping)")
                } else if (isSuccess) {
                    isStorageActive = true
                    storageServerState = "RUNNING"
                    supervisorState = "RUNNING"
                    startSucceeded = true
                    Log.i(TAG, "Storage engine started successfully on port $validatedPort")
                    shouldStartTunnel = RemoteNodeServerService.getDesiredTunnelEnabled(this@PlatformSupervisorService)
                } else {
                    isStorageActive = false
                    storageServerState = "START_FAILED"
                    supervisorState = if (isCameraActive) "RUNNING" else "START_FAILED"
                    lastSupervisorError = "Storage startup error: ${startResult["error"]}"
                    shouldStopSupervisorOnFailure = !isCameraActive &&
                        !isCameraPromotionInFlight &&
                        !queuedCameraPromotionAfterShutdown &&
                        (activeCameraEngine?.coordinator?.evaluateSupervisorShutdownDecision()?.shouldStopSupervisor != false)
                    Log.e(TAG, "Storage engine failed to start on port $validatedPort (cameraActive=$isCameraActive)")
                }
            }
            if (staleOrStopping && isSuccess) {
                try {
                    RemoteNodeServerService.engine.stop()
                } catch (_: Exception) {}
                return
            }
        }

        if (!startSucceeded && shouldStopSupervisorOnFailure) {
            cancelKeepAliveAlarm()
            releaseWifiLock()
            releaseWakeLock()
            stopSupervisorIfNoEngines()
            return
        }

        // Auto-restore tunnel if enabled, acquiring tunnelLifecycleLock independently
        if (startSucceeded && shouldStartTunnel) {
            val cfg = RemoteNodeServerService.getPersistedTunnelConfig(this)
            val devId = cfg["deviceId"]
            val token = cfg["sessionToken"]
            val apiBase = cfg["apiBaseUrl"]
            val gatewayWs = cfg["gatewayWsUrl"]
            val cred = cfg["deviceCredential"]
            if (!devId.isNullOrEmpty() && !apiBase.isNullOrEmpty() && !gatewayWs.isNullOrEmpty()) {
                synchronized(tunnelLifecycleLock) {
                    RemoteNodeTunnelManager.startTunnel(this, devId, token ?: "", apiBase, gatewayWs, cred)
                }
            }
        }

        updateNotification()
    }

    private fun handleStopStorage(
        targetStorageGeneration: Long? = null,
        skipSupervisorDecision: Boolean = false
    ) {
        if (targetStorageGeneration == null) {
            // Stop under strict lock hierarchy (storageLifecycleLock -> supervisorLock, then tunnelLifecycleLock)
            stopStorageLockedAndStopEngine(this)
        } else {
            // Synchronous MainActivity.stopServer already stopped the engine under lock and stamped activeStorageGeneration.
            // Verify a newer Storage start has not superseded targetStorageGeneration.
            val newerStartActive = synchronized(storageLifecycleLock) {
                synchronized(supervisorLock) {
                    if (activeStorageGeneration != targetStorageGeneration || isStorageActive) {
                        true
                    } else {
                        isStorageActive = false
                        storageServerState = "STOPPED"
                        supervisorState = if (isCameraActive) "RUNNING" else "STOPPED"
                        false
                    }
                }
            }
            if (newerStartActive) {
                Log.i(TAG, "handleStopStorage: Skipping stale targetStorageGeneration=$targetStorageGeneration because newer Storage generation is active")
                updateNotification()
                return
            }
        }

        // Clean up keepalive and locks ONLY if Camera is not active or promoting
        val keepAliveForCamera = synchronized(supervisorLock) {
            val cameraKeepingAlive = isCameraActive ||
                isCameraPromotionInFlight ||
                queuedCameraPromotionAfterShutdown ||
                cameraSupervisionState == CameraSupervisionState.PROMOTING ||
                cameraSupervisionState == CameraSupervisionState.ACTIVE ||
                (activeCameraEngine?.coordinator?.evaluateSupervisorShutdownDecision()?.shouldStopSupervisor == false)
            if (!cameraKeepingAlive) {
                cancelKeepAliveAlarm()
                releaseWifiLock()
                releaseWakeLock()
            } else {
                cancelKeepAliveAlarm()
            }
            cameraKeepingAlive
        }

        if (!skipSupervisorDecision) {
            if (keepAliveForCamera) {
                Log.i(TAG, "Storage stopped, but Camera remains active/promoting. Maintaining foreground service.")
                updateNotification()
            } else {
                stopSupervisorIfNoEngines()
            }
        }
    }

    private fun handleRestartStorage(port: Int, customStoragePath: String? = null) {
        handleStopStorage()
        handleStartStorage(port, customStoragePath)
    }

    // -------------------------------------------------------------------------
    // Camera Engine Lifecycle Operations
    // -------------------------------------------------------------------------

    private fun handleStartCamera() {
        if (teardownCoordinator.isExecuting.get()) {
            val completed = teardownCoordinator.awaitCompletion(300L)
            if (!completed && teardownCoordinator.isExecuting.get()) {
                Log.w(TAG, "Camera start rejected: Teardown still executing after 300ms wait")
                val callbacksToNotify = synchronized(supervisorLock) {
                    cameraServerState = "BUSY_TEARDOWN_IN_PROGRESS"
                    cameraSupervisionState = CameraSupervisionState.IDLE
                    lastSupervisorError = "Cannot start Camera: Teardown still in progress after 300ms timeout"
                    cameraPromotionTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
                    cameraPromotionTimeoutRunnable = null
                    isCameraPromotionInFlight = false
                    val list = ArrayList(pendingCameraPromotionCallbacks)
                    pendingCameraPromotionCallbacks.clear()
                    list
                }
                mainHandler.post {
                    callbacksToNotify.forEach { cb ->
                        cb(false, "TEARDOWN_IN_PROGRESS", "Cannot start Camera: Teardown still in progress after 300ms timeout")
                    }
                }
                return
            }
        }

        var promotionSuccess = false
        var promotionException: Exception? = null
        var myCameraGen = 0L
        var mySupervisionGen = 0L

        val isStopping = synchronized(supervisorLock) {
            if (isSupervisorStopping) {
                cameraSupervisionState = CameraSupervisionState.IDLE
                true
            } else {
                shutdownGeneration++
                cameraSupervisionGeneration++
                myCameraGen = shutdownGeneration
                mySupervisionGen = cameraSupervisionGeneration
                activeCameraGeneration = myCameraGen
                isCameraActive = true
                cameraSupervisionState = CameraSupervisionState.ACTIVE
                cameraServerState = "STARTING"
                acquireWakeLock()
                Log.i(TAG, "handleStartCamera: Camera marked active (storageActive=$isStorageActive)")
                false
            }
        }

        if (isStopping) {
            Log.w(TAG, "Camera start rejected: PlatformSupervisorService is stopping due to timeout")
            val callbacksToNotify = synchronized(supervisorLock) {
                cameraPromotionTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
                cameraPromotionTimeoutRunnable = null
                isCameraPromotionInFlight = false
                val list = ArrayList(pendingCameraPromotionCallbacks)
                pendingCameraPromotionCallbacks.clear()
                list
            }
            mainHandler.post {
                callbacksToNotify.forEach { cb ->
                    cb(false, "SUPERVISOR_STOPPING", "Platform supervisor is stopping due to timeout")
                }
            }
            return
        }

        try {
            updateNotification(allowIdle = true, throwOnPromotionFailure = true)
            var supersededOrStopping = false
            synchronized(supervisorLock) {
                if (isSupervisorStopping ||
                    cameraSupervisionGeneration != mySupervisionGen ||
                    activeCameraGeneration != myCameraGen ||
                    !isCameraActive
                ) {
                    supersededOrStopping = true
                } else {
                    cameraServerState = "RUNNING"
                    supervisorState = "RUNNING"
                    cameraSupervisionState = CameraSupervisionState.ACTIVE
                    promotionSuccess = true
                }
            }
            if (supersededOrStopping) {
                promotionException = IllegalStateException("Camera foreground promotion superseded or supervisor stopping")
            }
        } catch (e: Exception) {
            promotionException = e
            val hasStorageAfterRollback = synchronized(supervisorLock) {
                if (cameraSupervisionGeneration == mySupervisionGen) {
                    isCameraActive = false
                    cameraSupervisionState = CameraSupervisionState.IDLE
                    cameraServerState = "ERROR"
                    supervisorState = if (isStorageActive) "RUNNING" else "ERROR"
                    lastSupervisorError = e.message
                }
                cameraPromotionTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
                cameraPromotionTimeoutRunnable = null
                isCameraPromotionInFlight = false
                isStorageActive
            }
            Log.e(TAG, "handleStartCamera: Failed promoting to foreground with camera type: ${e.message}")
            if (hasStorageAfterRollback) {
                // Demote FGS type and notification cleanly back to Storage-only; never kill Storage.
                updateNotification(allowIdle = false, throwOnPromotionFailure = false)
            } else {
                releaseWakeLock()
                stopSupervisorIfNoEngines()
            }
        }

        // Cancel timeout and dispatch to pending promotion callbacks outside lock
        val callbacksToNotify = synchronized(supervisorLock) {
            cameraPromotionTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
            cameraPromotionTimeoutRunnable = null
            isCameraPromotionInFlight = false
            val list = ArrayList(pendingCameraPromotionCallbacks)
            pendingCameraPromotionCallbacks.clear()
            list
        }

        val errCode = if (promotionException is SecurityException) {
            "CAMERA_FGS_REJECTED"
        } else if (isSupervisorStopping) {
            "SUPERVISOR_STOPPING"
        } else {
            "PROMOTION_FAILED"
        }
        val errMsg = promotionException?.message

        if (promotionSuccess) {
            try {
                startCameraNetworkHandoffMonitoring(applicationContext, getActiveCameraEngine()?.currentGeneration)
            } catch (_: Exception) {}
        }

        mainHandler.post {
            callbacksToNotify.forEach { cb ->
                cb(promotionSuccess, if (promotionSuccess) null else errCode, errMsg)
            }
        }
    }

    private fun handleStopCamera(
        intent: Intent? = null,
        skipSupervisorDecision: Boolean = false
    ) {
        val tokenId = intent?.getLongExtra(EXTRA_CAMERA_SHUTDOWN_TOKEN_ID, -1L) ?: -1L
        val expectedSupervisionGen = intent?.getLongExtra(EXTRA_CAMERA_SUPERVISION_GEN, -1L) ?: -1L
        val captureGen = intent?.getIntExtra(EXTRA_CAMERA_CAPTURE_GEN, -1) ?: -1

        try {
            var engineToStop: CameraCaptureEngine? = null
            var shouldReleaseEngine = false
            var abortedByNewerStart = false
            var cancelledCallbacks: List<CameraPromotionCallback> = emptyList()
            var latchToRelease: CountDownLatch? = null

            synchronized(supervisorLock) {
                if (tokenId > 0L) {
                    if (activeCameraShutdownToken?.tokenId != tokenId) {
                        Log.i(TAG, "handleStopCamera: Ignoring stale/unowned shutdown tokenId=$tokenId")
                        return
                    }
                    val engineCoordinator = activeCameraEngine?.coordinator
                    val coordinatorSafeToStop = engineCoordinator?.evaluateSupervisorShutdownDecision(
                        if (captureGen > 0) captureGen else null
                    )?.shouldStopSupervisor ?: true

                    val newerStartArrived = queuedCameraPromotionAfterShutdown ||
                            pendingCameraPromotionCallbacks.isNotEmpty() ||
                            isCameraPromotionInFlight ||
                            (expectedSupervisionGen > 0L && cameraSupervisionGeneration != expectedSupervisionGen) ||
                            !coordinatorSafeToStop

                    if (newerStartArrived) {
                        // A newer start/reservation arrived while shutdown was queued or executing!
                        // Scope engine stop strictly to the old failed generation (never unscoped stop or release)
                        // and preserve supervisor for the queued/active newer generation.
                        abortedByNewerStart = true
                        engineToStop = activeCameraEngine
                        shouldReleaseEngine = false
                        Log.i(TAG, "handleStopCamera: Aborting full supervisor stop for tokenId=$tokenId because newer Camera start is active or queued")
                    } else {
                        isCameraActive = false
                        cameraServerState = "STOPPED"
                        supervisorState = if (isStorageActive) "RUNNING" else "STOPPED"
                        engineToStop = activeCameraEngine
                        shouldReleaseEngine = false
                        if (!isStorageActive) {
                            releaseWakeLock()
                            releaseWifiLock()
                        }
                    }
                } else {
                    // Explicit user/notification ACTION_STOP_CAMERA or ACTION_STOP_ALL
                    isCameraActive = false
                    cameraSupervisionState = CameraSupervisionState.IDLE
                    cameraServerState = "STOPPED"
                    supervisorState = if (isStorageActive) "RUNNING" else "STOPPED"
                    Log.i(TAG, "handleStopCamera: Explicit Camera stop (storageActive=$isStorageActive)")

                    activeCameraShutdownToken = null
                    latchToRelease = cameraShutdownLatch
                    cameraShutdownLatch = null

                    cameraPromotionTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
                    cameraPromotionTimeoutRunnable = null
                    queuedCameraPromotionAfterShutdown = false
                    queuedCameraPromotionContext = null
                    if (isCameraPromotionInFlight || pendingCameraPromotionCallbacks.isNotEmpty()) {
                        isCameraPromotionInFlight = false
                        cancelledCallbacks = ArrayList(pendingCameraPromotionCallbacks)
                        pendingCameraPromotionCallbacks.clear()
                    }

                    engineToStop = activeCameraEngine
                    activeCameraEngine = null
                    shouldReleaseEngine = true

                    if (!isStorageActive) {
                        releaseWakeLock()
                        releaseWifiLock()
                    }
                }
            }

            latchToRelease?.countDown()

            if (cancelledCallbacks.isNotEmpty()) {
                mainHandler.post {
                    cancelledCallbacks.forEach {
                        it(false, "OPERATION_CANCELLED", "Camera stop requested while promotion was pending")
                    }
                }
            }

            try {
                if (tokenId > 0L) {
                    if (captureGen > 0) {
                        engineToStop?.stopCaptureForGeneration(captureGen)
                    }
                } else {
                    engineToStop?.stopCapture()
                    if (shouldReleaseEngine) {
                        engineToStop?.release()
                    }
                }
            } catch (_: Exception) {}

            stopCameraResourceMonitoringIfCameraIdle(engineToStop?.coordinator)
            stopCameraNetworkHandoffMonitoringIfCameraIdle(engineToStop?.coordinator)
            try {
                if (tokenId > 0L && captureGen > 0) {
                    activeLocalRecordingPipeline?.onCaptureGenerationInvalidated(captureGen, "CAMERA_STOPPED")
                } else if (tokenId <= 0L) {
                    stopActiveLocalRecording("CAMERA_STOPPED")
                }
            } catch (_: Exception) {}
            try {
                if (tokenId > 0L && captureGen > 0) {
                    mediaSessionCoordinator.invalidateForCaptureGeneration(captureGen, "CAMERA_STOPPED")
                } else if (tokenId <= 0L) {
                    mediaSessionCoordinator.invalidateAllSessions("CAMERA_STOPPED")
                }
                if (!abortedByNewerStart) {
                    disconnectCameraSignaling("CAMERA_STOPPED")
                }
            } catch (_: Exception) {}

            if (!abortedByNewerStart && !skipSupervisorDecision) {
                val hasStorage = synchronized(supervisorLock) { isStorageActive }
                if (hasStorage) {
                    Log.i(TAG, "Camera stopped, but Storage remains active. Maintaining foreground service.")
                    updateNotification()
                } else {
                    stopSupervisorIfNoEngines()
                }
            }
        } finally {
            if (tokenId > 0L) {
                completeCameraShutdownById(tokenId, applicationContext)
            }
        }
    }

    private fun handleThermalCriticalPauseCamera(
        targetCaptureGen: Int?,
        monitoringGen: Long?
    ) {
        val paused = pauseCameraForThermalCriticalLockedAndStop(
            context = applicationContext,
            targetCaptureGen = targetCaptureGen,
            expectedMonitoringGen = monitoringGen
        )
        if (!paused) {
            return
        }
        val hasStorage = synchronized(supervisorLock) { isStorageActive }
        if (hasStorage) {
            Log.w(TAG, "Thermal Critical: Camera paused safely, Storage remains active. Demoting FGS to Storage-only.")
            updateNotification()
        } else {
            releaseWakeLock()
            stopSupervisorIfNoEngines()
        }
    }

    private fun handleStopAll() {
        handleStopStorage(skipSupervisorDecision = true)
        handleStopCamera(intent = null, skipSupervisorDecision = true)
        stopSupervisorIfNoEngines()
    }

    // -------------------------------------------------------------------------
    // Supervisor Shutdown Arbitration
    // -------------------------------------------------------------------------

    private fun stopSupervisorIfNoEngines() {
        val (shouldStop, currentGen) = synchronized(supervisorLock) {
            val enginePendingOrActive = activeCameraEngine?.coordinator?.let {
                !it.evaluateSupervisorShutdownDecision().shouldStopSupervisor
            } ?: false
            if (!isStorageActive &&
                !isCameraActive &&
                !isCameraPromotionInFlight &&
                !queuedCameraPromotionAfterShutdown &&
                !enginePendingOrActive
            ) {
                Pair(true, ++shutdownGeneration)
            } else {
                Pair(false, shutdownGeneration)
            }
        }

        if (shouldStop) {
            synchronized(supervisorLock) {
                val enginePendingOrActive = activeCameraEngine?.coordinator?.let {
                    !it.evaluateSupervisorShutdownDecision().shouldStopSupervisor
                } ?: false
                if (isStorageActive ||
                    isCameraActive ||
                    isCameraPromotionInFlight ||
                    queuedCameraPromotionAfterShutdown ||
                    enginePendingOrActive ||
                    shutdownGeneration != currentGen
                ) {
                    Log.i(TAG, "stopSupervisorIfNoEngines: Aborted because a newer start request or pending reservation was received")
                    return
                }
            }
            Log.i(TAG, "Zero active engines remaining. Demoting foreground and stopping supervisor.")
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } else {
                @Suppress("DEPRECATION")
                stopForeground(true)
            }
            if (latestStartId > 0) {
                stopSelfResult(latestStartId)
            } else {
                stopSelf()
            }
        }
    }

    // -------------------------------------------------------------------------
    // Foreground Service & Notification Management
    // -------------------------------------------------------------------------

    private fun promoteToForeground(
        notification: Notification,
        fgsTypeOverride: Int? = null,
        throwOnFailure: Boolean = false
    ) {
        try {
            val fgsType = fgsTypeOverride ?: calculateForegroundServiceType()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, fgsType)
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val legacyType = if ((fgsType and ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA) != 0) {
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
                } else {
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                }
                ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, legacyType)
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
        } catch (e: Exception) {
            lastSupervisorError = "Failed to promote to foreground: ${e.message}"
            Log.e(TAG, "promoteToForeground error: ${e.message}")
            if (throwOnFailure) {
                throw e
            }
        }
    }

    private fun calculateForegroundServiceType(): Int {
        val snap = snapshotNotificationState()
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                if (snap.cameraActive) ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA else ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            } else 0
        }

        return snap.fgsType
    }

    private fun updateNotification(
        allowIdle: Boolean = false,
        throwOnPromotionFailure: Boolean = false
    ) {
        val snap = snapshotNotificationState()
        if (snap.isStopping) {
            return
        }
        if (!snap.isAnyActive && !allowIdle) {
            return
        }
        val statusText = buildStatusText(snap)
        val notif = buildNotification(statusText, snap)
        val resolvedFgsType = if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                if (snap.cameraActive) ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA else ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            } else 0
        } else {
            snap.fgsType
        }
        promoteToForeground(notif, resolvedFgsType, throwOnFailure = throwOnPromotionFailure)
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        nm?.notify(NOTIFICATION_ID, notif)
    }

    private fun buildStatusText(snap: SupervisorNotificationSnapshot = snapshotNotificationState()): String {
        return when {
            snap.storageActive && snap.cameraActive -> {
                "Storage & Camera active (Port ${snap.activePort})"
            }
            snap.storageActive -> {
                val tunnelState = RemoteNodeTunnelManager.currentState
                when (tunnelState) {
                    RemoteNodeTunnelManager.STATE_CONNECTED -> "Personal file server on port ${snap.activePort} | Gateway: Connected"
                    RemoteNodeTunnelManager.STATE_CONNECTING -> "Personal file server on port ${snap.activePort} | Gateway: Connecting..."
                    RemoteNodeTunnelManager.STATE_AUTHENTICATING -> "Personal file server on port ${snap.activePort} | Gateway: Authenticating..."
                    RemoteNodeTunnelManager.STATE_RECONNECTING -> "Personal file server on port ${snap.activePort} | Gateway: Reconnecting..."
                    RemoteNodeTunnelManager.STATE_NETWORK_UNAVAILABLE -> "Personal file server on port ${snap.activePort} | Waiting for network..."
                    RemoteNodeTunnelManager.STATE_AUTH_FAILED -> "ZdexCloud: Device Authorization Required"
                    else -> "Personal file server is running on port ${snap.activePort}"
                }
            }
            snap.cameraActive -> {
                "Camera active (Local preview standby)"
            }
            else -> {
                "ZdexCloud background services idle"
            }
        }
    }

    private fun buildNotification(
        statusText: String,
        snap: SupervisorNotificationSnapshot = snapshotNotificationState()
    ): Notification {
        val openAppIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openAppPendingIntent = PendingIntent.getActivity(
            this,
            0,
            openAppIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("ZdexCloud")
            .setContentText(statusText)
            .setSmallIcon(android.R.drawable.stat_sys_upload)
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setContentIntent(openAppPendingIntent)
            .addAction(0, "Open App", openAppPendingIntent)

        // Engine-Specific Non-Destructive Actions
        if (snap.storageActive) {
            val stopStorageIntent = Intent(this, PlatformSupervisorService::class.java).apply {
                action = ACTION_STOP_STORAGE
            }
            val stopStoragePending = PendingIntent.getService(
                this,
                11,
                stopStorageIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            builder.addAction(0, "Stop Storage", stopStoragePending)
        }

        if (snap.cameraActive) {
            val stopCameraIntent = Intent(this, PlatformSupervisorService::class.java).apply {
                action = ACTION_STOP_CAMERA
            }
            val stopCameraPending = PendingIntent.getService(
                this,
                12,
                stopCameraIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            builder.addAction(0, "Stop Camera", stopCameraPending)
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
        }

        return builder.build()
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "ZdexCloud Background Services",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Shows ongoing status and controls for ZdexCloud Storage and Camera services"
                setShowBadge(false)
            }
            val notificationManager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            notificationManager.createNotificationChannel(channel)
        }
    }

    // -------------------------------------------------------------------------
    // Power & Connectivity Locks
    // -------------------------------------------------------------------------

    private fun acquireWakeLock() {
        synchronized(wakeWifiLock) {
            if (wakeLock == null) {
                val powerManager = getSystemService(Context.POWER_SERVICE) as? PowerManager
                wakeLock = powerManager?.newWakeLock(
                    PowerManager.PARTIAL_WAKE_LOCK,
                    "net.remotenode:supervisor_wakelock"
                )?.apply {
                    setReferenceCounted(false)
                }
            }
            try {
                wakeLock?.acquire(24 * 60 * 60 * 1000L)
            } catch (_: Exception) {}
        }
    }

    private fun releaseWakeLock() {
        synchronized(wakeWifiLock) {
            try {
                if (wakeLock?.isHeld == true) {
                    wakeLock?.release()
                }
            } catch (_: Exception) {}
            wakeLock = null
        }
    }

    private fun acquireWifiLock() {
        synchronized(wakeWifiLock) {
            if (wifiLock == null) {
                val wifiManager = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
                val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    WifiManager.WIFI_MODE_FULL_HIGH_PERF
                } else {
                    @Suppress("DEPRECATION")
                    WifiManager.WIFI_MODE_FULL
                }
                wifiLock = wifiManager?.createWifiLock(mode, "net.remotenode:supervisor_wifi_lock")?.apply {
                    setReferenceCounted(false)
                }
            }
            try {
                if (wifiLock?.isHeld != true) {
                    wifiLock?.acquire()
                }
            } catch (_: Exception) {}
        }
    }

    private fun releaseWifiLock() {
        synchronized(wakeWifiLock) {
            try {
                if (wifiLock?.isHeld == true) {
                    wifiLock?.release()
                }
            } catch (_: Exception) {}
            wifiLock = null
        }
    }

    private fun scheduleNextKeepAliveAlarm() {
        if (!isStorageActive && !RemoteNodeServerService.getDesiredTunnelEnabled(this)) return
        try {
            val alarmManager = getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
            val intent = Intent(this, PlatformSupervisorService::class.java).apply {
                action = ACTION_KEEPALIVE_PULSE
            }
            val pendingIntent = PendingIntent.getService(
                this,
                9002,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            val triggerAt = SystemClock.elapsedRealtime() + KEEPALIVE_INTERVAL_MS
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                alarmManager.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pendingIntent)
            } else {
                alarmManager.setExact(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pendingIntent)
            }
        } catch (e: Exception) {
            Log.w(TAG, "Failed to schedule keepalive alarm: ${e.message}")
        }
    }

    private fun cancelKeepAliveAlarm() {
        try {
            val alarmManager = getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
            val intent = Intent(this, PlatformSupervisorService::class.java).apply {
                action = ACTION_KEEPALIVE_PULSE
            }
            val pendingIntent = PendingIntent.getService(
                this,
                9002,
                intent,
                PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE
            )
            if (pendingIntent != null) {
                alarmManager.cancel(pendingIntent)
                pendingIntent.cancel()
            }
        } catch (_: Exception) {}
    }

    private fun registerSystemEventReceiver() {
        if (systemEventReceiver != null) return
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                val action = intent?.action ?: return
                when (action) {
                    Intent.ACTION_SCREEN_ON,
                    Intent.ACTION_USER_PRESENT,
                    Intent.ACTION_POWER_CONNECTED -> {
                        if (isStorageActive || isCameraActive) {
                            acquireWakeLock()
                            acquireWifiLock()
                            if (isStorageActive) {
                                RemoteNodeTunnelManager.triggerImmediateRecovery()
                                scheduleNextKeepAliveAlarm()
                            }
                        }
                    }
                    Intent.ACTION_SCREEN_OFF -> {
                        if (isStorageActive || isCameraActive) {
                            acquireWakeLock()
                            acquireWifiLock()
                            if (isStorageActive) {
                                RemoteNodeTunnelManager.checkAndPulseKeepalive()
                                scheduleNextKeepAliveAlarm()
                            }
                        }
                    }
                }
            }
        }
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_USER_PRESENT)
            addAction(Intent.ACTION_POWER_CONNECTED)
        }
        try {
            registerReceiver(receiver, filter)
            systemEventReceiver = receiver
        } catch (e: Exception) {
            Log.w(TAG, "Failed to register system event receiver: ${e.message}")
        }
    }

    private fun unregisterSystemEventReceiver() {
        try {
            if (systemEventReceiver != null) {
                unregisterReceiver(systemEventReceiver)
                systemEventReceiver = null
            }
        } catch (_: Exception) {}
    }

    private fun registerSystemComponentCallbacks() {
        if (systemComponentCallbacks != null) return
        val callbacks = object : ComponentCallbacks2 {
            override fun onTrimMemory(level: Int) {
                @Suppress("DEPRECATION")
                val isWarning = level == ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW ||
                    level == ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL ||
                    level == ComponentCallbacks2.TRIM_MEMORY_COMPLETE
                notifyMemoryTrimEvent(isWarning)
            }

            override fun onConfigurationChanged(newConfig: Configuration) {}

            override fun onLowMemory() {
                notifyMemoryTrimEvent(true)
            }
        }
        systemComponentCallbacks = callbacks
        try {
            applicationContext.registerComponentCallbacks(callbacks)
        } catch (e: Exception) {
            Log.w(TAG, "Failed to register system component callbacks: ${e.message}")
        }
    }

    private fun unregisterSystemComponentCallbacks() {
        systemComponentCallbacks?.let { cb ->
            try {
                applicationContext.unregisterComponentCallbacks(cb)
            } catch (_: Exception) {}
        }
        systemComponentCallbacks = null
    }

    override fun onDestroy() {
        super.onDestroy()
        RemoteNodeTunnelManager.removeListener(tunnelListener)
        unregisterSystemEventReceiver()
        unregisterSystemComponentCallbacks()
        try {
            resourceMonitorInstance?.stopMonitoring()
        } catch (_: Exception) {}
        try {
            cameraNetworkHandoffMonitorInstance?.stopMonitoring()
        } catch (_: Exception) {}
        try {
            activeRecordingUploadCoordinator?.shutdown()
            activeRecordingUploadCoordinator = null
        } catch (_: Exception) {}
        try {
            activeLocalRecordingPipeline?.stopRecording("SUPERVISOR_DESTROYED", awaitDrainMs = 250L)
        } catch (_: Exception) {}
        try {
            mediaSessionCoordinator.invalidateAllSessions("SUPERVISOR_DESTROYED")
        } catch (_: Exception) {}
        try {
            nativeWebRtcPeerAdapter.shutdownRuntimeResources("SUPERVISOR_DESTROYED")
        } catch (_: Exception) {}

        val engineToClean: CameraCaptureEngine?
        val currentGen: Long
        val snapshot: TeardownSnapshot
        synchronized(supervisorLock) {
            engineToClean = activeCameraEngine
            activeCameraEngine = null
            currentGen = ++shutdownGeneration
            if (!isSupervisorStopping) {
                if (isStorageActive || storageServerState == "STARTING" || storageServerState == "RUNNING") {
                    storageServerState = "STOPPING"
                }
                if (isCameraActive || cameraServerState == "STARTING" || cameraServerState == "RUNNING") {
                    cameraServerState = "STOPPING"
                }
                supervisorState = "STOPPING"
            }
            snapshot = TeardownSnapshot(
                supervisorGeneration = currentGen,
                storageGeneration = activeStorageGeneration,
                cameraGeneration = activeCameraGeneration,
                cameraCaptureGeneration = engineToClean?.currentGeneration ?: 0,
                cameraEngine = engineToClean,
                wasStorageActive = isStorageActive,
                wasCameraActive = isCameraActive,
                wasTunnelActive = isTunnelActive()
            )
            isStorageActive = false
            isCameraActive = false
        }

        if (teardownCoordinator.isTeardownScheduled && !teardownCoordinator.isTeardownCompleted) {
            // Teardown was already scheduled and still in-flight (e.g. via timeout); await completion with bounded deadline
            val completed = teardownCoordinator.awaitCompletion(800L)
            synchronized(supervisorLock) {
                if (shutdownGeneration == teardownCoordinator.targetGeneration) {
                    if (completed) {
                        if (snapshot.wasStorageActive || storageServerState == "STOPPING") {
                            storageServerState = "STOPPED"
                        }
                        if (snapshot.wasCameraActive || cameraServerState == "STOPPING") {
                            cameraServerState = "STOPPED"
                        }
                        cameraSupervisionState = CameraSupervisionState.IDLE
                        supervisorState = "STOPPED"
                        isSupervisorStopping = false
                    } else {
                        storageServerState = "TEARDOWN_TIMEOUT_ON_DESTROY"
                        cameraServerState = "TEARDOWN_TIMEOUT_ON_DESTROY"
                        supervisorState = "TEARDOWN_TIMEOUT_ON_DESTROY"
                        lastSupervisorError = "Teardown exceeded 800ms deadline during onDestroy; background daemon thread is unmanaged and not guaranteed to complete"
                    }
                }
            }
            if (completed && !teardownCoordinator.isExecuting.get()) {
                teardownCoordinator.reset()
            }
        } else {
            if (teardownCoordinator.isTeardownCompleted && !teardownCoordinator.isExecuting.get()) {
                teardownCoordinator.reset()
            }
            // Schedule teardown directly and wait bounded
            teardownCoordinator.scheduleTeardown(snapshot) { success, _ ->
                synchronized(supervisorLock) {
                    if (shutdownGeneration == currentGen) {
                        if (snapshot.wasStorageActive || storageServerState == "STOPPING") {
                            storageServerState = if (success) "STOPPED" else "ERROR"
                        }
                        if (snapshot.wasCameraActive || cameraServerState == "STOPPING") {
                            cameraServerState = if (success) "STOPPED" else "ERROR"
                        }
                        cameraSupervisionState = CameraSupervisionState.IDLE
                        supervisorState = if (success) "STOPPED" else "ERROR"
                        isSupervisorStopping = false
                    }
                }
            }
            val completed = teardownCoordinator.awaitCompletion(800L)
            synchronized(supervisorLock) {
                if (!completed && shutdownGeneration == currentGen) {
                    storageServerState = "TEARDOWN_TIMEOUT_ON_DESTROY"
                    cameraServerState = "TEARDOWN_TIMEOUT_ON_DESTROY"
                    supervisorState = "TEARDOWN_TIMEOUT_ON_DESTROY"
                    lastSupervisorError = "Teardown exceeded 800ms deadline during onDestroy; background daemon thread is unmanaged and not guaranteed to complete"
                }
            }
            if (completed && !teardownCoordinator.isExecuting.get()) {
                teardownCoordinator.reset()
            }
        }

        try {
            cancelKeepAliveAlarm()
            releaseWifiLock()
            releaseWakeLock()
        } catch (_: Exception) {}

        Log.i(TAG, "PlatformSupervisorService destroyed. Cleaned up all managed engines.")
    }
}
