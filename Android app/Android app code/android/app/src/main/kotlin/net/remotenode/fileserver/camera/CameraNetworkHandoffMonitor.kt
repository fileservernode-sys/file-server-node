package net.remotenode.fileserver.camera

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.util.Log
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

fun interface CameraNetworkHandoffListener {
    fun onCameraNetworkHandoff(
        captureGeneration: Int?,
        monitoringGeneration: Long,
        transportSummary: String
    )
}

/**
 * Isolated Android ConnectivityManager observer for active ZdexCloud Camera sessions (Phase 22.5).
 *
 * Isolation & Safety Invariants:
 * - Reacts strictly to Camera WebRTC transport switches (e.g. Wi-Fi <-> Cellular).
 * - NEVER notifies, restarts, pauses, or touches `LocalServerEngine` or `RemoteNodeTunnelManager`.
 * - Ignores initial network registration so normal startup never issues redundant ICE restarts.
 * - Debounces noisy OS callback bursts and fences every dispatch against [monitoringGeneration].
 */
class CameraNetworkHandoffMonitor(
    context: Context? = null,
    private val listener: CameraNetworkHandoffListener,
    private val debounceMs: Long = DEFAULT_DEBOUNCE_MS,
    private val scheduler: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "ZdexCamNetHandoff").apply { isDaemon = true }
    }
) {
    companion object {
        private const val TAG = "CameraNetHandoff"
        const val DEFAULT_DEBOUNCE_MS = 250L
    }

    private val appContext: Context? = context?.applicationContext
    private val lock = Any()
    private val monitoringGenerationCounter = AtomicLong(0L)

    @Volatile
    var isMonitoringActive: Boolean = false
        private set

    @Volatile
    var activeCaptureGeneration: Int? = null
        private set

    @Volatile
    var activeMonitoringGeneration: Long = 0L
        private set

    @Volatile
    var lastObservedTransportSummary: String? = null
        private set

    private var baselineNetworkKey: String? = null
    private var lastDispatchedNetworkKey: String? = null
    private var pendingDebounceFuture: ScheduledFuture<*>? = null
    private var registeredCallback: ConnectivityManager.NetworkCallback? = null
    private var connectivityManagerRef: ConnectivityManager? = null

    fun startMonitoring(captureGeneration: Int? = null): Long {
        val gen = monitoringGenerationCounter.incrementAndGet()
        synchronized(lock) {
            pendingDebounceFuture?.cancel(false)
            pendingDebounceFuture = null
            activeMonitoringGeneration = gen
            activeCaptureGeneration = captureGeneration
            isMonitoringActive = true
            baselineNetworkKey = null
            lastDispatchedNetworkKey = null
            unregisterPlatformCallbackLocked()
            registerPlatformCallbackLocked(gen)
        }
        return gen
    }

    fun updateCaptureGeneration(captureGeneration: Int?) {
        synchronized(lock) {
            if (isMonitoringActive) {
                activeCaptureGeneration = captureGeneration
            }
        }
    }

    fun stopMonitoring(expectedMonitoringGeneration: Long? = null): Boolean {
        synchronized(lock) {
            if (!isMonitoringActive) return false
            if (expectedMonitoringGeneration != null && expectedMonitoringGeneration != activeMonitoringGeneration) {
                return false
            }
            monitoringGenerationCounter.incrementAndGet()
            isMonitoringActive = false
            activeCaptureGeneration = null
            baselineNetworkKey = null
            lastDispatchedNetworkKey = null
            pendingDebounceFuture?.cancel(false)
            pendingDebounceFuture = null
            unregisterPlatformCallbackLocked()
            return true
        }
    }

    internal fun simulateNetworkChangeForTesting(
        networkKey: String,
        transportSummary: String,
        immediateDispatch: Boolean = false
    ) {
        val gen = synchronized(lock) { activeMonitoringGeneration }
        handleNetworkObservation(
            expectedGen = gen,
            networkKey = networkKey,
            transportSummary = transportSummary,
            immediateDispatch = immediateDispatch
        )
    }

    private fun registerPlatformCallbackLocked(expectedGen: Long) {
        val ctx = appContext ?: return
        val cm = try {
            ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        } catch (_: Throwable) {
            null
        } ?: return

        try {
            val initialActive = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                cm.activeNetwork
            } else {
                null
            }
            if (initialActive != null) {
                val summary = classifyTransport(cm.getNetworkCapabilities(initialActive))
                baselineNetworkKey = "${initialActive}:$summary"
                lastObservedTransportSummary = summary
            }
        } catch (_: Throwable) {
            // Safe fallback when JVM test stubs throw or lack ConnectivityManager backing
        }

        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                val summary = try {
                    classifyTransport(cm.getNetworkCapabilities(network))
                } catch (_: Throwable) {
                    "AVAILABLE"
                }
                handleNetworkObservation(
                    expectedGen = expectedGen,
                    networkKey = "${network}:$summary",
                    transportSummary = summary
                )
            }

            override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
                val summary = classifyTransport(networkCapabilities)
                handleNetworkObservation(
                    expectedGen = expectedGen,
                    networkKey = "${network}:$summary",
                    transportSummary = summary
                )
            }

            override fun onLost(network: Network) {
                // onLost alone awaits the replacement network callback; if none existed yet,
                // keep baseline unchanged so spurious disconnect noise doesn't restart ICE twice.
                Log.d(TAG, "Camera observed network lost handle=$network")
            }
        }

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                cm.registerDefaultNetworkCallback(callback)
            } else {
                val request = NetworkRequest.Builder()
                    .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    .build()
                cm.registerNetworkCallback(request, callback)
            }
            registeredCallback = callback
            connectivityManagerRef = cm
        } catch (t: Throwable) {
            Log.w(TAG, "Could not register Camera ConnectivityManager callback: ${t.message}")
            registeredCallback = null
            connectivityManagerRef = null
        }
    }

    private fun unregisterPlatformCallbackLocked() {
        val cb = registeredCallback
        val cm = connectivityManagerRef
        registeredCallback = null
        connectivityManagerRef = null
        if (cb != null && cm != null) {
            try {
                cm.unregisterNetworkCallback(cb)
            } catch (_: Throwable) {}
        }
    }

    private fun handleNetworkObservation(
        expectedGen: Long,
        networkKey: String,
        transportSummary: String,
        immediateDispatch: Boolean = false
    ) {
        var dispatchImmediatelyCaptureGen: Int? = null
        synchronized(lock) {
            if (!isMonitoringActive || expectedGen != activeMonitoringGeneration || expectedGen != monitoringGenerationCounter.get()) {
                return
            }
            lastObservedTransportSummary = transportSummary
            val baseline = baselineNetworkKey
            if (baseline == null) {
                // Establish initial network baseline cleanly without triggering a spurious startup ICE restart
                baselineNetworkKey = networkKey
                return
            }
            val effectiveCurrent = lastDispatchedNetworkKey ?: baseline
            if (networkKey == effectiveCurrent) {
                return
            }
            lastDispatchedNetworkKey = networkKey
            baselineNetworkKey = networkKey
            pendingDebounceFuture?.cancel(false)
            pendingDebounceFuture = null

            val captureGenSnapshot = activeCaptureGeneration
            if (immediateDispatch || debounceMs <= 0L) {
                dispatchImmediatelyCaptureGen = captureGenSnapshot
            } else {
                pendingDebounceFuture = scheduler.schedule({
                    dispatchHandoffIfCurrent(expectedGen, transportSummary)
                }, debounceMs, TimeUnit.MILLISECONDS)
            }
        }
        if (dispatchImmediatelyCaptureGen != null) {
            dispatchHandoffIfCurrent(expectedGen, transportSummary)
        }
    }

    private fun dispatchHandoffIfCurrent(expectedGen: Long, transportSummary: String) {
        val captureGen: Int?
        synchronized(lock) {
            if (!isMonitoringActive ||
                expectedGen != activeMonitoringGeneration ||
                expectedGen != monitoringGenerationCounter.get()
            ) {
                return
            }
            captureGen = activeCaptureGeneration
            pendingDebounceFuture = null
        }
        try {
            listener.onCameraNetworkHandoff(
                captureGeneration = captureGen,
                monitoringGeneration = expectedGen,
                transportSummary = transportSummary
            )
        } catch (t: Throwable) {
            Log.w(TAG, "Camera network handoff listener error: ${t.message}")
        }
    }

    private fun classifyTransport(caps: NetworkCapabilities?): String {
        if (caps == null) return "UNKNOWN"
        return try {
            when {
                caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> "VPN"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "WIFI"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "CELLULAR"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ETHERNET"
                else -> "OTHER"
            }
        } catch (_: Throwable) {
            "UNKNOWN"
        }
    }

    fun dispose() {
        stopMonitoring()
        scheduler.shutdownNow()
    }
}
