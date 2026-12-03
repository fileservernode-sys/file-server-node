// Execution Policy: WRITE-ONLY. ZERO TESTS EXECUTED.
// Test Execution Status: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.

package net.remotenode.fileserver.camera

import android.os.PowerManager
import net.remotenode.fileserver.PlatformSupervisorService
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList

/**
 * ResourceProtectionMonitorTest — Write-only unit verification of Phase 21.7.2
 * native thermal and memory telemetry, API compatibility, generation fencing,
 * and Storage isolation.
 */
class ResourceProtectionMonitorTest {

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test01_thermal_status_listener_registration_and_cleanup() {
        val events = CopyOnWriteArrayList<ResourceTelemetrySnapshot>()
        val listener = object : ResourceTelemetryListener {
            override fun onResourceTelemetryChanged(snapshot: ResourceTelemetrySnapshot) {
                events.add(snapshot)
            }
        }

        val monitor = ResourceProtectionMonitor(
            context = null,
            listener = listener,
            sdkIntProvider = { 34 },
            thermalStatusProvider = { PowerManager.THERMAL_STATUS_NONE },
            memoryInfoProvider = {
                ResourceProtectionMonitor.SystemMemorySample(
                    availMem = 2_000_000_000L,
                    totalMem = 4_000_000_000L,
                    threshold = 200_000_000L,
                    lowMemory = false
                )
            },
            processHeapProvider = {
                ResourceProtectionMonitor.ProcessHeapSample(
                    usedBytes = 50_000_000L,
                    maxBytes = 256_000_000L
                )
            }
        )

        val gen1 = monitor.startMonitoring(captureGeneration = 10)
        assertTrue(gen1 > 0L)
        assertTrue(monitor.isMonitoringActive)
        assertEquals(gen1, monitor.currentMonitoringGeneration)
        assertEquals(1, events.size)
        assertEquals(10, events[0].generation)

        // Stale monitoring generation stop is rejected
        assertFalse(monitor.stopMonitoring(expectedMonitoringGeneration = gen1 + 99L))
        assertTrue(monitor.isMonitoringActive)

        // Matching monitoring generation stop cleans up cleanly
        assertTrue(monitor.stopMonitoring(expectedMonitoringGeneration = gen1))
        assertFalse(monitor.isMonitoringActive)
        assertEquals(0L, monitor.currentMonitoringGeneration)
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test02_unsupported_thermal_api_reports_unavailable_without_battery_fallback() {
        val monitor = ResourceProtectionMonitor(
            context = null,
            sdkIntProvider = { 28 }, // Below Android 10 (API 29) PowerManager thermal API
            memoryInfoProvider = {
                ResourceProtectionMonitor.SystemMemorySample(
                    availMem = 2_000_000_000L,
                    totalMem = 4_000_000_000L,
                    threshold = 200_000_000L,
                    lowMemory = false
                )
            },
            processHeapProvider = {
                ResourceProtectionMonitor.ProcessHeapSample(
                    usedBytes = 32_000_000L,
                    maxBytes = 256_000_000L
                )
            }
        )

        val snap = monitor.probeSnapshot()
        assertEquals(ThermalPressureLevel.UNAVAILABLE, snap.thermalLevel)
        assertFalse(snap.isThermalAvailable)
        assertNull(snap.thermalStatusCode)
        assertEquals("UNSUPPORTED_API_LEVEL", snap.thermalReason)
        assertEquals(MemoryPressureLevel.NORMAL, snap.memoryLevel)
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test03_stale_thermal_callbacks_after_generation_change_are_discarded() {
        val events = CopyOnWriteArrayList<ResourceTelemetrySnapshot>()
        val monitor = ResourceProtectionMonitor(
            context = null,
            listener = object : ResourceTelemetryListener {
                override fun onResourceTelemetryChanged(snapshot: ResourceTelemetrySnapshot) {
                    events.add(snapshot)
                }
            },
            sdkIntProvider = { 34 },
            thermalStatusProvider = { PowerManager.THERMAL_STATUS_NONE }
        )

        val gen1 = monitor.startMonitoring(captureGeneration = 1)
        val gen2 = monitor.startMonitoring(captureGeneration = 2)
        events.clear()

        // Delayed CRITICAL event stamped for old monitoring generation gen1 must be ignored
        val acceptedStale = monitor.onThermalStatusEvent(
            monitoringGeneration = gen1,
            thermalStatusCode = PowerManager.THERMAL_STATUS_CRITICAL
        )
        assertFalse("Stale thermal callback for gen1 must be rejected", acceptedStale)
        assertTrue(events.isEmpty())

        // Event for current generation gen2 is accepted with captureGeneration=2
        val acceptedCurrent = monitor.onThermalStatusEvent(
            monitoringGeneration = gen2,
            thermalStatusCode = PowerManager.THERMAL_STATUS_MODERATE
        )
        assertTrue(acceptedCurrent)
        assertEquals(1, events.size)
        assertEquals(ThermalPressureLevel.WARNING, events[0].thermalLevel)
        assertEquals(2, events[0].generation)

        // After stopMonitoring, delayed callbacks are rejected
        monitor.stopMonitoring(gen2)
        assertFalse(monitor.onThermalStatusEvent(gen2, PowerManager.THERMAL_STATUS_CRITICAL))
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test04_memory_telemetry_unavailable_and_invalid_samples_handled_cleanly() {
        val invalidZeroTotal = ResourceProtectionMonitor.evaluateMemorySamples(
            sysSample = ResourceProtectionMonitor.SystemMemorySample(
                availMem = 100L,
                totalMem = 0L,
                threshold = 50L,
                lowMemory = false
            ),
            heapSample = ResourceProtectionMonitor.ProcessHeapSample(usedBytes = 50L, maxBytes = 200L)
        )
        assertEquals(MemoryPressureLevel.UNAVAILABLE, invalidZeroTotal.level)
        assertFalse(invalidZeroTotal.isAvailable)

        val invalidAvailExceedsTotal = ResourceProtectionMonitor.evaluateMemorySamples(
            sysSample = ResourceProtectionMonitor.SystemMemorySample(
                availMem = 5000L,
                totalMem = 1000L,
                threshold = 100L,
                lowMemory = false
            ),
            heapSample = null
        )
        assertEquals(MemoryPressureLevel.UNAVAILABLE, invalidAvailExceedsTotal.level)

        // Distinguish low system RAM from normal process heap
        val systemLowOnly = ResourceProtectionMonitor.evaluateMemorySamples(
            sysSample = ResourceProtectionMonitor.SystemMemorySample(
                availMem = 100_000_000L,
                totalMem = 4_000_000_000L,
                threshold = 150_000_000L,
                lowMemory = true
            ),
            heapSample = ResourceProtectionMonitor.ProcessHeapSample(usedBytes = 40_000_000L, maxBytes = 256_000_000L)
        )
        assertEquals(MemoryPressureLevel.WARNING, systemLowOnly.level)
        assertTrue(systemLowOnly.isSystemMemoryLow)
        assertFalse(systemLowOnly.isProcessHeapHigh)

        // Distinguish high process heap from healthy system RAM
        val heapHighOnly = ResourceProtectionMonitor.evaluateMemorySamples(
            sysSample = ResourceProtectionMonitor.SystemMemorySample(
                availMem = 2_000_000_000L,
                totalMem = 4_000_000_000L,
                threshold = 150_000_000L,
                lowMemory = false
            ),
            heapSample = ResourceProtectionMonitor.ProcessHeapSample(usedBytes = 230_000_000L, maxBytes = 256_000_000L)
        )
        assertEquals(MemoryPressureLevel.WARNING, heapHighOnly.level)
        assertFalse(heapHighOnly.isSystemMemoryLow)
        assertTrue(heapHighOnly.isProcessHeapHigh)
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test05_thermal_classification_tiers_are_conservative_and_honest() {
        assertEquals(
            ThermalPressureLevel.NORMAL,
            ResourceProtectionMonitor.classifyThermalStatus(PowerManager.THERMAL_STATUS_NONE).first
        )
        assertEquals(
            ThermalPressureLevel.NORMAL,
            ResourceProtectionMonitor.classifyThermalStatus(PowerManager.THERMAL_STATUS_LIGHT).first
        )
        assertEquals(
            ThermalPressureLevel.WARNING,
            ResourceProtectionMonitor.classifyThermalStatus(PowerManager.THERMAL_STATUS_MODERATE).first
        )
        assertEquals(
            ThermalPressureLevel.WARNING,
            ResourceProtectionMonitor.classifyThermalStatus(PowerManager.THERMAL_STATUS_SEVERE).first
        )
        assertEquals(
            ThermalPressureLevel.CRITICAL,
            ResourceProtectionMonitor.classifyThermalStatus(PowerManager.THERMAL_STATUS_CRITICAL).first
        )
        assertEquals(
            ThermalPressureLevel.CRITICAL,
            ResourceProtectionMonitor.classifyThermalStatus(PowerManager.THERMAL_STATUS_EMERGENCY).first
        )
        assertEquals(
            ThermalPressureLevel.CRITICAL,
            ResourceProtectionMonitor.classifyThermalStatus(PowerManager.THERMAL_STATUS_SHUTDOWN).first
        )
    }

    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    @Test
    fun test06_storage_shutdown_does_not_destroy_active_camera_monitoring() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.setEngineStateForTesting(
            storage = true,
            camera = true,
            port = 8080,
            storageGen = 2L,
            cameraGen = 3L
        )

        val monitor = ResourceProtectionMonitor(
            context = null,
            sdkIntProvider = { 34 },
            thermalStatusProvider = { PowerManager.THERMAL_STATUS_NONE }
        )
        val monGen = monitor.startMonitoring(captureGeneration = 3)
        assertTrue(monitor.isMonitoringActive)

        // Independent Storage stop
        PlatformSupervisorService.stopStorageLockedAndStopEngine(
            context = null,
            stopEngineBlock = { mapOf("success" to true) },
            stopTunnelBlock = {}
        )

        assertFalse(PlatformSupervisorService.isStorageActive)
        assertTrue(PlatformSupervisorService.isCameraActive)
        assertTrue("Active Camera resource monitoring must survive Storage shutdown", monitor.isMonitoringActive)
        assertEquals(monGen, monitor.currentMonitoringGeneration)
    }
}
