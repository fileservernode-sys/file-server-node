package net.remotenode.fileserver.camera

import android.app.ActivityManager
import android.content.Context
import android.os.Build
import android.os.PowerManager
import android.util.Log
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong

/**
 * ThermalPressureLevel — Truthful platform thermal classification derived strictly from
 * Android PowerManager thermal status APIs (API 29+). Never uses battery temperature as a proxy.
 */
enum class ThermalPressureLevel {
    NORMAL,
    WARNING,
    CRITICAL,
    UNAVAILABLE
}

/**
 * MemoryPressureLevel — Lightweight process + system memory classification derived from
 * Android ActivityManager.MemoryInfo and JVM Runtime heap metrics.
 */
enum class MemoryPressureLevel {
    NORMAL,
    WARNING,
    UNAVAILABLE
}

/**
 * Immutable resource telemetry snapshot bound to the exact monitoring/capture generation.
 */
data class ResourceTelemetrySnapshot(
    val thermalLevel: ThermalPressureLevel,
    val thermalStatusCode: Int?,
    val isThermalAvailable: Boolean,
    val thermalReason: String?,
    val memoryLevel: MemoryPressureLevel,
    val isMemoryAvailable: Boolean,
    val memoryReason: String?,
    val systemAvailableBytes: Long?,
    val systemTotalBytes: Long?,
    val systemThresholdBytes: Long?,
    val systemLowMemory: Boolean?,
    val isSystemMemoryLow: Boolean,
    val processHeapUsedBytes: Long?,
    val processHeapMaxBytes: Long?,
    val isProcessHeapHigh: Boolean,
    val generation: Int?,
    val monitoringGeneration: Long,
    val timestampMs: Long
) {
    fun toMap(): Map<String, Any?> = mapOf(
        "thermalLevel" to thermalLevel.name,
        "thermalStatusCode" to thermalStatusCode,
        "isThermalAvailable" to isThermalAvailable,
        "thermalReason" to thermalReason,
        "memoryLevel" to memoryLevel.name,
        "isMemoryAvailable" to isMemoryAvailable,
        "memoryReason" to memoryReason,
        "systemAvailableBytes" to systemAvailableBytes,
        "systemTotalBytes" to systemTotalBytes,
        "systemThresholdBytes" to systemThresholdBytes,
        "systemLowMemory" to systemLowMemory,
        "isSystemMemoryLow" to isSystemMemoryLow,
        "processHeapUsedBytes" to processHeapUsedBytes,
        "processHeapMaxBytes" to processHeapMaxBytes,
        "isProcessHeapHigh" to isProcessHeapHigh,
        "generation" to generation,
        "monitoringGeneration" to monitoringGeneration,
        "timestampMs" to timestampMs
    )
}

interface ResourceTelemetryListener {
    fun onResourceTelemetryChanged(snapshot: ResourceTelemetrySnapshot)
}

/**
 * ResourceProtectionMonitor — Lightweight, generation-fenced Android thermal & memory observer
 * for Camera Mode (Phase 21.7.2).
 *
 * Guarantees:
 * 1. Thermal telemetry uses ONLY PowerManager.getCurrentThermalStatus / OnThermalStatusChangedListener (API 29+).
 *    Never confuses battery temperature with OS thermal status.
 * 2. Unsupported API levels (< 29) or missing PowerManager explicitly report ThermalPressureLevel.UNAVAILABLE.
 * 3. Memory telemetry separates process heap metrics from system-wide ActivityManager.MemoryInfo and handles
 *    invalid/unavailable readings without dividing by zero or fabricating percentages.
 * 4. Event-driven thermal listener with zero polling wakeup timers and zero blocking calls on the main thread.
 * 5. Monotonic monitoringGeneration + active capture generation fencing ensures delayed callbacks cannot
 *    mutate a newer or stopped Camera generation.
 * 6. Strictly isolated from Storage (LocalServerEngine, RemoteNodeTunnelManager, and user files are never touched).
 */
class ResourceProtectionMonitor(
    private val context: Context? = null,
    private val listener: ResourceTelemetryListener? = null,
    private val sdkIntProvider: () -> Int = { Build.VERSION.SDK_INT },
    private val clockMs: () -> Long = { System.currentTimeMillis() },
    private val thermalStatusProvider: (() -> Int?)? = null,
    private val memoryInfoProvider: (() -> SystemMemorySample?)? = null,
    private val processHeapProvider: (() -> ProcessHeapSample?)? = null
) {
    data class SystemMemorySample(
        val availMem: Long,
        val totalMem: Long,
        val threshold: Long,
        val lowMemory: Boolean
    )

    data class ProcessHeapSample(
        val usedBytes: Long,
        val maxBytes: Long
    )

    companion object {
        private const val TAG = "ResourceProtectionMon"

        /**
         * Conservative process JVM heap utilization warning threshold (85% of Runtime maxMemory).
         * Used strictly as a process-local warning signal; never equated with system-wide RAM.
         */
        const val PROCESS_HEAP_WARNING_RATIO = 0.85

        /**
         * Fallback system-available memory ratio warning threshold (12%) when OS threshold <= 0.
         */
        const val SYSTEM_LOW_AVAIL_RATIO_FALLBACK = 0.12

        fun classifyThermalStatus(statusCode: Int?): Pair<ThermalPressureLevel, String?> {
            if (statusCode == null) {
                return Pair(ThermalPressureLevel.UNAVAILABLE, "THERMAL_STATUS_NULL")
            }
            return when (statusCode) {
                PowerManager.THERMAL_STATUS_NONE,
                PowerManager.THERMAL_STATUS_LIGHT -> Pair(ThermalPressureLevel.NORMAL, null)
                PowerManager.THERMAL_STATUS_MODERATE,
                PowerManager.THERMAL_STATUS_SEVERE -> Pair(ThermalPressureLevel.WARNING, null)
                PowerManager.THERMAL_STATUS_CRITICAL,
                PowerManager.THERMAL_STATUS_EMERGENCY,
                PowerManager.THERMAL_STATUS_SHUTDOWN -> Pair(ThermalPressureLevel.CRITICAL, null)
                else -> Pair(ThermalPressureLevel.UNAVAILABLE, "UNRECOGNIZED_THERMAL_STATUS_$statusCode")
            }
        }

        fun evaluateMemorySamples(
            sysSample: SystemMemorySample?,
            heapSample: ProcessHeapSample?
        ): MemoryEvaluation {
            var sysValid = false
            var sysLow = false
            var memReason: String? = null

            if (sysSample != null && sysSample.totalMem > 0L && sysSample.availMem >= 0L && sysSample.availMem <= sysSample.totalMem) {
                sysValid = true
                val thresholdTriggered = sysSample.threshold > 0L && sysSample.availMem <= sysSample.threshold
                val ratioTriggered = sysSample.threshold <= 0L &&
                    (sysSample.availMem.toDouble() / sysSample.totalMem.toDouble()) <= SYSTEM_LOW_AVAIL_RATIO_FALLBACK
                sysLow = sysSample.lowMemory || thresholdTriggered || ratioTriggered
            } else {
                memReason = "SYSTEM_MEMORY_UNAVAILABLE"
            }

            var heapValid = false
            var heapHigh = false
            if (heapSample != null && heapSample.maxBytes > 0L && heapSample.maxBytes < Long.MAX_VALUE && heapSample.usedBytes >= 0L) {
                heapValid = true
                val ratio = heapSample.usedBytes.toDouble() / heapSample.maxBytes.toDouble()
                heapHigh = ratio >= PROCESS_HEAP_WARNING_RATIO
            } else if (memReason == null) {
                memReason = "PROCESS_HEAP_UNAVAILABLE"
            }

            val level = when {
                !sysValid && !heapValid -> MemoryPressureLevel.UNAVAILABLE
                sysLow || heapHigh -> MemoryPressureLevel.WARNING
                !sysValid -> MemoryPressureLevel.UNAVAILABLE
                else -> MemoryPressureLevel.NORMAL
            }

            return MemoryEvaluation(
                level = level,
                isAvailable = sysValid,
                reason = if (level == MemoryPressureLevel.UNAVAILABLE) memReason else null,
                isSystemMemoryLow = sysLow,
                isProcessHeapHigh = heapHigh
            )
        }
    }

    data class MemoryEvaluation(
        val level: MemoryPressureLevel,
        val isAvailable: Boolean,
        val reason: String?,
        val isSystemMemoryLow: Boolean,
        val isProcessHeapHigh: Boolean
    )

    private val lock = Any()
    private val monitoringGenCounter = AtomicLong(0L)
    private var activeMonitoringGeneration: Long = 0L
    private var boundCaptureGeneration: Int? = null
    private var isRegistered: Boolean = false

    private var registeredPowerManager: PowerManager? = null
    private var thermalListenerRef: Any? = null // PowerManager.OnThermalStatusChangedListener (API 29+)
    private var listenerExecutor: Executor? = null
    private val reusableMemoryInfo = ActivityManager.MemoryInfo()

    private var lastThermalStatusOverride: Int? = null
    private var trimMemoryWarningActive: Boolean = false

    val isMonitoringActive: Boolean
        get() = synchronized(lock) { isRegistered }

    val currentMonitoringGeneration: Long
        get() = synchronized(lock) { activeMonitoringGeneration }

    /**
     * Starts thermal status monitoring bound to [captureGeneration]. Idempotent if already active
     * for the same generation; rebinds generation cleanly otherwise without polling timers.
     */
    fun startMonitoring(captureGeneration: Int?): Long {
        val gen: Long
        var initialSnapshot: ResourceTelemetrySnapshot? = null

        synchronized(lock) {
            gen = monitoringGenCounter.incrementAndGet()
            activeMonitoringGeneration = gen
            boundCaptureGeneration = captureGeneration
            lastThermalStatusOverride = null
            trimMemoryWarningActive = false

            if (!isRegistered) {
                registerThermalListenerLocked(gen)
            }
            initialSnapshot = collectSnapshotLocked(gen, captureGeneration)
        }

        initialSnapshot?.let { snap ->
            listener?.onResourceTelemetryChanged(snap)
        }
        return gen
    }

    /**
     * Updates the bound Camera capture generation while monitoring continues.
     */
    fun updateCaptureGeneration(captureGeneration: Int?) {
        synchronized(lock) {
            boundCaptureGeneration = captureGeneration
        }
    }

    /**
     * Stops monitoring and unregisters OS thermal listeners cleanly.
     * If [expectedMonitoringGeneration] is provided and does not match the current active
     * generation, the stop request is ignored as stale.
     */
    fun stopMonitoring(expectedMonitoringGeneration: Long? = null): Boolean {
        val pmToUnregister: PowerManager?
        val listenerToUnregister: Any?

        synchronized(lock) {
            if (expectedMonitoringGeneration != null && expectedMonitoringGeneration != activeMonitoringGeneration) {
                return false
            }
            monitoringGenCounter.incrementAndGet()
            activeMonitoringGeneration = 0L
            boundCaptureGeneration = null
            lastThermalStatusOverride = null
            trimMemoryWarningActive = false

            pmToUnregister = registeredPowerManager
            listenerToUnregister = thermalListenerRef
            registeredPowerManager = null
            thermalListenerRef = null
            isRegistered = false
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q &&
            pmToUnregister != null &&
            listenerToUnregister is PowerManager.OnThermalStatusChangedListener
        ) {
            try {
                pmToUnregister.removeThermalStatusListener(listenerToUnregister)
            } catch (e: Exception) {
                Log.w(TAG, "Failed removing thermal status listener: ${e.message}")
            }
        }
        return true
    }

    /**
     * Collects a point-in-time snapshot without mutating any Camera or Storage state.
     */
    fun probeSnapshot(): ResourceTelemetrySnapshot {
        return synchronized(lock) {
            collectSnapshotLocked(activeMonitoringGeneration, boundCaptureGeneration)
        }
    }

    /**
     * Dispatches an incoming platform thermal status event with strict generation fencing.
     * Returns true if accepted by the active generation, false if stale or stopped.
     */
    internal fun onThermalStatusEvent(
        monitoringGeneration: Long,
        thermalStatusCode: Int
    ): Boolean {
        val snapshot = synchronized(lock) {
            if (activeMonitoringGeneration == 0L || monitoringGeneration != activeMonitoringGeneration) {
                Log.d(TAG, "Ignoring stale thermal callback (eventGen=$monitoringGeneration, activeGen=$activeMonitoringGeneration)")
                return false
            }
            lastThermalStatusOverride = thermalStatusCode
            collectSnapshotLocked(monitoringGeneration, boundCaptureGeneration)
        }

        listener?.onResourceTelemetryChanged(snapshot)
        return true
    }

    /**
     * Signals OS memory-trim pressure (e.g. ComponentCallbacks2) for the current active generation.
     */
    internal fun onMemoryTrimEvent(isWarning: Boolean) {
        val snapshot = synchronized(lock) {
            if (activeMonitoringGeneration == 0L) {
                return
            }
            trimMemoryWarningActive = isWarning
            collectSnapshotLocked(activeMonitoringGeneration, boundCaptureGeneration)
        }
        listener?.onResourceTelemetryChanged(snapshot)
    }

    private fun registerThermalListenerLocked(monitoringGen: Long) {
        if (sdkIntProvider() < Build.VERSION_CODES.Q) {
            isRegistered = true // Monitoring active for memory & unsupported-thermal reporting
            return
        }
        val appCtx = context?.applicationContext ?: run {
            isRegistered = true
            return
        }
        val pm = try {
            appCtx.getSystemService(Context.POWER_SERVICE) as? PowerManager
        } catch (_: Exception) {
            null
        }
        if (pm == null) {
            isRegistered = true
            return
        }

        val exec = listenerExecutor ?: Executors.newSingleThreadExecutor { r ->
            Thread(r, "ZdexThermalMonitor").apply { isDaemon = true }
        }.also { listenerExecutor = it }

        val thermalListener = PowerManager.OnThermalStatusChangedListener { status ->
            onThermalStatusEvent(monitoringGen, status)
        }

        try {
            pm.addThermalStatusListener(exec, thermalListener)
            registeredPowerManager = pm
            thermalListenerRef = thermalListener
            isRegistered = true
        } catch (e: Exception) {
            Log.w(TAG, "addThermalStatusListener failed: ${e.message}")
            registeredPowerManager = null
            thermalListenerRef = null
            isRegistered = true
        }
    }

    private fun collectSnapshotLocked(
        monGen: Long,
        captureGen: Int?
    ): ResourceTelemetrySnapshot {
        val sdk = sdkIntProvider()
        val thermalCode: Int?
        val thermalLevel: ThermalPressureLevel
        val thermalAvailable: Boolean
        val thermalReason: String?

        if (sdk < Build.VERSION_CODES.Q) {
            thermalCode = null
            thermalLevel = ThermalPressureLevel.UNAVAILABLE
            thermalAvailable = false
            thermalReason = "UNSUPPORTED_API_LEVEL"
        } else {
            thermalCode = lastThermalStatusOverride ?: readCurrentThermalStatus()
            val classified = classifyThermalStatus(thermalCode)
            thermalLevel = classified.first
            thermalReason = classified.second
            thermalAvailable = thermalLevel != ThermalPressureLevel.UNAVAILABLE
        }

        val sysSample = readSystemMemorySample()
        val heapSample = readProcessHeapSample()
        val baseMemEval = evaluateMemorySamples(sysSample, heapSample)

        val effectiveMemLevel = when {
            baseMemEval.level == MemoryPressureLevel.WARNING -> MemoryPressureLevel.WARNING
            trimMemoryWarningActive && baseMemEval.isAvailable -> MemoryPressureLevel.WARNING
            else -> baseMemEval.level
        }

        return ResourceTelemetrySnapshot(
            thermalLevel = thermalLevel,
            thermalStatusCode = thermalCode,
            isThermalAvailable = thermalAvailable,
            thermalReason = thermalReason,
            memoryLevel = effectiveMemLevel,
            isMemoryAvailable = baseMemEval.isAvailable,
            memoryReason = baseMemEval.reason,
            systemAvailableBytes = sysSample?.availMem,
            systemTotalBytes = sysSample?.totalMem,
            systemThresholdBytes = sysSample?.threshold,
            systemLowMemory = sysSample?.lowMemory,
            isSystemMemoryLow = baseMemEval.isSystemMemoryLow || trimMemoryWarningActive,
            processHeapUsedBytes = heapSample?.usedBytes,
            processHeapMaxBytes = heapSample?.maxBytes,
            isProcessHeapHigh = baseMemEval.isProcessHeapHigh,
            generation = captureGen,
            monitoringGeneration = monGen,
            timestampMs = clockMs()
        )
    }

    private fun readCurrentThermalStatus(): Int? {
        thermalStatusProvider?.let {
            return try {
                it.invoke()
            } catch (_: Exception) {
                null
            }
        }
        if (sdkIntProvider() < Build.VERSION_CODES.Q) return null
        val appCtx = context?.applicationContext ?: return null
        return try {
            val pm = appCtx.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return null
            pm.currentThermalStatus
        } catch (_: Exception) {
            null
        }
    }

    private fun readSystemMemorySample(): SystemMemorySample? {
        memoryInfoProvider?.let {
            return try {
                it.invoke()
            } catch (_: Exception) {
                null
            }
        }
        val appCtx = context?.applicationContext ?: return null
        return try {
            val am = appCtx.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager ?: return null
            am.getMemoryInfo(reusableMemoryInfo)
            if (reusableMemoryInfo.totalMem <= 0L || reusableMemoryInfo.availMem < 0L ||
                reusableMemoryInfo.availMem > reusableMemoryInfo.totalMem
            ) {
                null
            } else {
                SystemMemorySample(
                    availMem = reusableMemoryInfo.availMem,
                    totalMem = reusableMemoryInfo.totalMem,
                    threshold = reusableMemoryInfo.threshold,
                    lowMemory = reusableMemoryInfo.lowMemory
                )
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun readProcessHeapSample(): ProcessHeapSample? {
        processHeapProvider?.let {
            return try {
                it.invoke()
            } catch (_: Exception) {
                null
            }
        }
        return try {
            val rt = Runtime.getRuntime()
            val maxMem = rt.maxMemory()
            val usedMem = (rt.totalMemory() - rt.freeMemory()).coerceAtLeast(0L)
            if (maxMem <= 0L) null else ProcessHeapSample(usedBytes = usedMem, maxBytes = maxMem)
        } catch (_: Exception) {
            null
        }
    }
}
