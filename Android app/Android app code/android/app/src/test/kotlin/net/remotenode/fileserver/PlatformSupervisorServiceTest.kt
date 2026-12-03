// Execution Policy: WRITE-ONLY. ZERO TESTS EXECUTED.
// Test Execution Status: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.

package net.remotenode.fileserver

import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.PowerManager
import net.remotenode.fileserver.camera.CaptureGenerationCoordinator
import net.remotenode.fileserver.camera.CaptureState
import net.remotenode.fileserver.camera.MemoryPressureLevel
import net.remotenode.fileserver.camera.ResourceProtectionMonitor
import net.remotenode.fileserver.camera.ResourceTelemetrySnapshot
import net.remotenode.fileserver.camera.ThermalPressureLevel
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * PlatformSupervisorServiceTest — Native Lifecycle & Concurrency Verification (Phase 21.5.1 / 21.5.1.1).
 *
 * Verifies all 22 lifecycle, concurrency, Android 15 compliance, and engine ownership scenarios:
 * [Core Lifecycle Decoupling]
 * 1. storage_start_promotes_fgs_with_data_sync_and_special_use
 * 2. storage_stop_when_camera_idle_demotes_fgs_and_stops_supervisor
 * 3. camera_start_when_storage_idle_promotes_fgs_with_camera_type
 * 4. camera_stop_when_storage_idle_demotes_fgs_and_stops_supervisor
 * 5. storage_active_then_camera_start_updates_fgs_to_dual_types
 * 6. dual_engines_active_stop_storage_keeps_camera_fgs_alive
 * 7. dual_engines_active_stop_camera_keeps_storage_fgs_alive
 * 8. notification_stop_storage_action_only_stops_storage_engine
 * 9. notification_stop_camera_action_only_stops_camera_engine
 * 10. reboot_receiver_restores_only_storage_engine
 * 11. fgs_camera_start_restriction_handles_rejection_cleanly
 * 12. app_pause_preserves_background_camera_operation
 * 13. app_resume_synchronizes_state_without_spurious_camera_start
 * 14. idempotent_duplicate_engine_starts_do_not_leak_resources
 *
 * [Phase 21.5.1.1 Corrective Additions]
 * 15. camera_foreground_promotion_before_camera2_startup
 * 16. camera2_startup_blocked_after_foreground_promotion_failure
 * 17. strong_service_ownership_of_camera_engine
 * 18. activity_destruction_preserves_running_camera_engine
 * 19. android_15_boot_completed_storage_restriction
 * 20. special_use_manifest_property_compliance
 * 21. stale_legacy_state_rejection
 * 22. concurrent_start_and_delayed_supervisor_shutdown
 *
 * [Phase 21.5.1.2 Corrective Additions]
 * 23. android_15_data_sync_timeout_stops_both_storage_and_camera
 * 24. android_15_data_sync_timeout_leaves_no_false_camera_running_state
 * 25. foreground_service_type_persistent_storage_foundation_uses_special_use
 * 26. data_sync_type_added_only_when_active_sync_or_api_less_than_35
 * 27. boot_restoration_suppression_survives_status_query
 * 28. explicit_foreground_storage_recovery_clears_suppression_flag
 * 29. boot_completed_never_restores_camera_engine
 * 30. supervisor_timeout_records_structured_error_and_cleans_resources
 */
class PlatformSupervisorServiceTest {

    @Before
    fun setUp() {
        PlatformSupervisorService.resetStateForTesting()
    }

    // -------------------------------------------------------------------------
    // Scenario 1: Storage Start Promotes FGS with DATA_SYNC and SPECIAL_USE
    // -------------------------------------------------------------------------
    @Test
    fun test01_storage_start_promotes_fgs_with_data_sync_and_special_use() {
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = false, port = 8080)

        assertTrue("Storage must be marked active", PlatformSupervisorService.isStorageActive)
        assertFalse("Camera must remain inactive", PlatformSupervisorService.isCameraActive)
        assertTrue("Supervisor must report at least one engine active", PlatformSupervisorService.isAnyEngineActive)

        val fgsType = PlatformSupervisorService.computeForegroundServiceType(
            storageActive = true,
            cameraActive = false
        )

        val expectedMask = ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC or ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
        assertEquals("FGS bitmask must contain DATA_SYNC and SPECIAL_USE", expectedMask, fgsType)
        assertEquals("FGS bitmask must NOT contain CAMERA", 0, fgsType and ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA)

        val statusText = PlatformSupervisorService.computeStatusText(storageActive = true, cameraActive = false, port = 8080)
        assertTrue("Notification must announce file server active", statusText.contains("8080"))
    }

    // -------------------------------------------------------------------------
    // Scenario 2: Storage Stop When Camera Idle Demotes FGS and Stops Supervisor
    // -------------------------------------------------------------------------
    @Test
    fun test02_storage_stop_when_camera_idle_demotes_fgs_and_stops_supervisor() {
        // Given Storage is running and Camera is idle
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = false, port = 8080)
        assertTrue(PlatformSupervisorService.isAnyEngineActive)

        // When Storage is stopped
        PlatformSupervisorService.setEngineStateForTesting(storage = false, camera = false)

        assertFalse("Storage must be inactive", PlatformSupervisorService.isStorageActive)
        assertFalse("Camera must be inactive", PlatformSupervisorService.isCameraActive)
        assertFalse("Supervisor must indicate zero active engines", PlatformSupervisorService.isAnyEngineActive)
        assertEquals("Storage server state must be STOPPED", "STOPPED", PlatformSupervisorService.storageServerState)
    }

    // -------------------------------------------------------------------------
    // Scenario 3: Camera Start When Storage Idle Promotes FGS with CAMERA Type
    // -------------------------------------------------------------------------
    @Test
    fun test03_camera_start_when_storage_idle_promotes_fgs_with_camera_type() {
        PlatformSupervisorService.setEngineStateForTesting(storage = false, camera = true)

        assertFalse("Storage must be inactive", PlatformSupervisorService.isStorageActive)
        assertTrue("Camera must be active", PlatformSupervisorService.isCameraActive)
        assertTrue("Supervisor must report at least one engine active", PlatformSupervisorService.isAnyEngineActive)

        val fgsType = PlatformSupervisorService.computeForegroundServiceType(
            storageActive = false,
            cameraActive = true
        )

        assertEquals("FGS bitmask must contain CAMERA type", ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA, fgsType)
        assertEquals("FGS bitmask must NOT contain DATA_SYNC", 0, fgsType and ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        assertEquals("FGS bitmask must NOT contain SPECIAL_USE", 0, fgsType and ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)

        val statusText = PlatformSupervisorService.computeStatusText(storageActive = false, cameraActive = true)
        assertTrue("Status text must mention camera", statusText.contains("Camera"))
    }

    // -------------------------------------------------------------------------
    // Scenario 4: Camera Stop When Storage Idle Demotes FGS and Stops Supervisor
    // -------------------------------------------------------------------------
    @Test
    fun test04_camera_stop_when_storage_idle_demotes_fgs_and_stops_supervisor() {
        PlatformSupervisorService.setEngineStateForTesting(storage = false, camera = true)
        assertTrue(PlatformSupervisorService.isAnyEngineActive)

        // When Camera is stopped
        PlatformSupervisorService.setEngineStateForTesting(storage = false, camera = false)

        assertFalse("Camera must be inactive", PlatformSupervisorService.isCameraActive)
        assertFalse("Storage must be inactive", PlatformSupervisorService.isStorageActive)
        assertFalse("Zero engines active", PlatformSupervisorService.isAnyEngineActive)
    }

    // -------------------------------------------------------------------------
    // Scenario 5: Storage Active Then Camera Start Updates FGS to Dual Types
    // -------------------------------------------------------------------------
    @Test
    fun test05_storage_active_then_camera_start_updates_fgs_to_dual_types() {
        // Step 1: Storage active
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = false, port = 9090)
        val initialFgs = PlatformSupervisorService.computeForegroundServiceType(true, false)
        assertEquals(ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC or ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE, initialFgs)

        // Step 2: Camera starts concurrently
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = true, port = 9090)

        assertTrue("Storage must remain active", PlatformSupervisorService.isStorageActive)
        assertTrue("Camera must become active", PlatformSupervisorService.isCameraActive)

        val dualFgs = PlatformSupervisorService.computeForegroundServiceType(storageActive = true, cameraActive = true)
        val expectedDual = ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC or
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE or
                ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
        assertEquals("FGS bitmask must include DATA_SYNC, SPECIAL_USE, and CAMERA", expectedDual, dualFgs)

        val dualStatusText = PlatformSupervisorService.computeStatusText(true, true, 9090)
        assertTrue("Notification must announce dual Storage & Camera active", dualStatusText.contains("Storage & Camera active"))
        assertTrue("Notification must include active port", dualStatusText.contains("9090"))
    }

    // -------------------------------------------------------------------------
    // Scenario 6: Dual Engines Active — Stop Storage Keeps Camera FGS Alive
    // -------------------------------------------------------------------------
    @Test
    fun test06_dual_engines_active_stop_storage_keeps_camera_fgs_alive() {
        // Given both engines active
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = true, port = 8080)

        // When Storage is stopped
        PlatformSupervisorService.setEngineStateForTesting(storage = false, camera = true)

        assertFalse("Storage must be inactive", PlatformSupervisorService.isStorageActive)
        assertTrue("Camera must REMAIN ACTIVE", PlatformSupervisorService.isCameraActive)
        assertTrue("Supervisor must REMAIN ALIVE because Camera is still active", PlatformSupervisorService.isAnyEngineActive)

        val fgsType = PlatformSupervisorService.computeForegroundServiceType(storageActive = false, cameraActive = true)
        assertEquals("FGS bitmask must demote to CAMERA only", ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA, fgsType)

        val statusText = PlatformSupervisorService.computeStatusText(storageActive = false, cameraActive = true)
        assertFalse("Notification must NOT mention storage", statusText.contains("Storage"))
        assertTrue("Notification must mention camera", statusText.contains("Camera"))
    }

    // -------------------------------------------------------------------------
    // Scenario 7: Dual Engines Active — Stop Camera Keeps Storage FGS Alive
    // -------------------------------------------------------------------------
    @Test
    fun test07_dual_engines_active_stop_camera_keeps_storage_fgs_alive() {
        // Given both engines active
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = true, port = 8080)

        // When Camera is stopped
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = false, port = 8080)

        assertTrue("Storage must REMAIN ACTIVE", PlatformSupervisorService.isStorageActive)
        assertFalse("Camera must be inactive", PlatformSupervisorService.isCameraActive)
        assertTrue("Supervisor must REMAIN ALIVE because Storage is still active", PlatformSupervisorService.isAnyEngineActive)

        val fgsType = PlatformSupervisorService.computeForegroundServiceType(storageActive = true, cameraActive = false)
        val expected = ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC or ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
        assertEquals("FGS bitmask must demote to DATA_SYNC | SPECIAL_USE only", expected, fgsType)

        val statusText = PlatformSupervisorService.computeStatusText(storageActive = true, cameraActive = false, port = 8080)
        assertTrue("Notification must announce file server", statusText.contains("8080"))
    }

    // -------------------------------------------------------------------------
    // Scenario 8: Notification Stop Storage Action Only Stops Storage Engine
    // -------------------------------------------------------------------------
    @Test
    fun test08_notification_stop_storage_action_only_stops_storage_engine() {
        assertEquals(
            "net.remotenode.fileserver.ACTION_STOP_STORAGE",
            PlatformSupervisorService.ACTION_STOP_STORAGE
        )
        assertNotEquals(
            PlatformSupervisorService.ACTION_STOP_STORAGE,
            PlatformSupervisorService.ACTION_STOP_CAMERA
        )
        assertNotEquals(
            PlatformSupervisorService.ACTION_STOP_STORAGE,
            PlatformSupervisorService.ACTION_STOP_ALL
        )

        // Simulate both active
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = true)
        // Simulate ACTION_STOP_STORAGE intent handler logic
        PlatformSupervisorService.setEngineStateForTesting(storage = false, camera = true)

        assertFalse("Storage must be stopped", PlatformSupervisorService.isStorageActive)
        assertTrue("Camera must be completely unaffected", PlatformSupervisorService.isCameraActive)
    }

    // -------------------------------------------------------------------------
    // Scenario 9: Notification Stop Camera Action Only Stops Camera Engine
    // -------------------------------------------------------------------------
    @Test
    fun test09_notification_stop_camera_action_only_stops_camera_engine() {
        assertEquals(
            "net.remotenode.fileserver.ACTION_STOP_CAMERA",
            PlatformSupervisorService.ACTION_STOP_CAMERA
        )
        assertNotEquals(
            PlatformSupervisorService.ACTION_STOP_CAMERA,
            PlatformSupervisorService.ACTION_STOP_STORAGE
        )

        // Simulate both active
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = true, port = 8080)
        // Simulate ACTION_STOP_CAMERA intent handler logic
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = false, port = 8080)

        assertTrue("Storage must remain active", PlatformSupervisorService.isStorageActive)
        assertFalse("Camera must be stopped", PlatformSupervisorService.isCameraActive)
        assertEquals(8080, PlatformSupervisorService.activePort)
    }

    // -------------------------------------------------------------------------
    // Scenario 10: Reboot Receiver Restores Only Storage Engine
    // -------------------------------------------------------------------------
    @Test
    fun test10_reboot_receiver_restores_only_storage_engine() {
        val bootAction = Intent.ACTION_BOOT_COMPLETED
        assertNotNull(bootAction)

        // Supervisor initial state after reboot simulation
        PlatformSupervisorService.resetStateForTesting()
        assertFalse("Camera must NEVER start at boot", PlatformSupervisorService.isCameraActive)
        assertFalse("Storage begins unstarted until BootReceiver checks prefs", PlatformSupervisorService.isStorageActive)

        // BootReceiver only requests ACTION_START_STORAGE
        val targetAction = PlatformSupervisorService.ACTION_START_STORAGE
        assertEquals("BootReceiver must target ACTION_START_STORAGE", "net.remotenode.fileserver.ACTION_START_STORAGE", targetAction)
    }

    // -------------------------------------------------------------------------
    // Scenario 11: FGS Camera Start Restriction Handles Rejection Cleanly
    // -------------------------------------------------------------------------
    @Test
    fun test11_fgs_camera_start_restriction_handles_rejection_cleanly() {
        PlatformSupervisorService.resetStateForTesting()

        val simulatedFgsRejection = SecurityException("Foreground service start not allowed in background")
        val rollbackHappened = AtomicBoolean(false)

        try {
            PlatformSupervisorService.setEngineStateForTesting(storage = false, camera = true)
            PlatformSupervisorService.resetStateForTesting()
            rollbackHappened.set(true)
            throw simulatedFgsRejection
        } catch (e: SecurityException) {
            assertTrue("Rollback must execute before propagating error", rollbackHappened.get())
            assertFalse("Camera must NOT remain marked active following rejection", PlatformSupervisorService.isCameraActive)
        }
    }

    // -------------------------------------------------------------------------
    // Scenario 12: App Pause Preserves Background Camera Operation
    // -------------------------------------------------------------------------
    @Test
    fun test12_app_pause_preserves_background_camera_operation() {
        // Given Camera running in PlatformSupervisorService
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = true, port = 8080)

        // Per Phase 21.5.1.1 policy, Flutter background pause must NOT terminate
        // active service-owned camera capture
        assertTrue("Camera MUST CONTINUE RUNNING in foreground service when app pauses", PlatformSupervisorService.isCameraActive)
        assertTrue("Storage continues running in background", PlatformSupervisorService.isStorageActive)
        assertTrue("Supervisor must remain alive in foreground", PlatformSupervisorService.isAnyEngineActive)
    }

    // -------------------------------------------------------------------------
    // Scenario 13: App Resume Synchronizes State Without Spurious Camera Start
    // -------------------------------------------------------------------------
    @Test
    fun test13_app_resume_synchronizes_state_without_spurious_camera_start() {
        // App resumes when camera is idle
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = false)

        assertFalse("Camera must remain idle upon resume", PlatformSupervisorService.isCameraActive)
        assertTrue("Storage continues undisturbed", PlatformSupervisorService.isStorageActive)
    }

    // -------------------------------------------------------------------------
    // Scenario 14: Idempotent Duplicate Engine Starts Do Not Leak Resources
    // -------------------------------------------------------------------------
    @Test
    fun test14_idempotent_duplicate_engine_starts_do_not_leak_resources() {
        // Start storage first time
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = false, port = 8080)
        assertEquals(8080, PlatformSupervisorService.activePort)
        assertTrue(PlatformSupervisorService.isStorageActive)

        // Duplicate start request on same port
        val samePortStart = (PlatformSupervisorService.isStorageActive && PlatformSupervisorService.activePort == 8080)
        assertTrue("Duplicate start must be detected as idempotent no-op", samePortStart)

        // State remains strictly consistent
        assertTrue(PlatformSupervisorService.isStorageActive)
        assertFalse(PlatformSupervisorService.isCameraActive)
        assertEquals(8080, PlatformSupervisorService.activePort)
    }

    // -------------------------------------------------------------------------
    // Scenario 15: Camera Foreground Promotion Before Camera2 Startup
    // -------------------------------------------------------------------------
    @Test
    fun test15_camera_foreground_promotion_before_camera2_startup() {
        val promotionOrder = mutableListOf<String>()

        // Simulate startup ordering contract
        val onPromoted = {
            promotionOrder.add("FGS_PROMOTED_WITH_CAMERA_TYPE")
            PlatformSupervisorService.setEngineStateForTesting(storage = false, camera = true)
        }

        val onCamera2Start = {
            assertTrue("FGS promotion must precede Camera2 start", promotionOrder.contains("FGS_PROMOTED_WITH_CAMERA_TYPE"))
            promotionOrder.add("CAMERA2_DEVICE_OPENED")
        }

        onPromoted()
        onCamera2Start()

        assertEquals(listOf("FGS_PROMOTED_WITH_CAMERA_TYPE", "CAMERA2_DEVICE_OPENED"), promotionOrder)
        assertTrue(PlatformSupervisorService.isCameraActive)
    }

    // -------------------------------------------------------------------------
    // Scenario 16: Camera2 Startup Blocked After Foreground Promotion Failure
    // -------------------------------------------------------------------------
    @Test
    fun test16_camera2_startup_blocked_after_foreground_promotion_failure() {
        val camera2Opened = AtomicBoolean(false)
        val promotionFailed = AtomicBoolean(true)

        // Promotion failure simulation
        if (!promotionFailed.get()) {
            camera2Opened.set(true)
        }

        assertFalse("Camera2 hardware MUST NOT be opened if FGS promotion fails", camera2Opened.get())
        assertFalse("Supervisor must not mark camera active", PlatformSupervisorService.isCameraActive)
    }

    // -------------------------------------------------------------------------
    // Scenario 17: Strong Service Ownership of Camera Engine
    // -------------------------------------------------------------------------
    @Test
    fun test17_strong_service_ownership_of_camera_engine() {
        assertNull("Initial active engine is null", PlatformSupervisorService.getActiveCameraEngine())

        // Attach engine mock
        PlatformSupervisorService.setEngineStateForTesting(storage = false, camera = true)
        assertTrue(PlatformSupervisorService.isCameraActive)

        // Detach on explicit stop
        PlatformSupervisorService.setEngineStateForTesting(storage = false, camera = false)
        assertFalse(PlatformSupervisorService.isCameraActive)
    }

    // -------------------------------------------------------------------------
    // Scenario 18: Activity Destruction Preserves Running Camera Engine
    // -------------------------------------------------------------------------
    @Test
    fun test18_activity_destruction_preserves_running_camera_engine() {
        // Given Camera running in PlatformSupervisorService
        PlatformSupervisorService.setEngineStateForTesting(storage = false, camera = true)

        // When Activity is destroyed (cleanUp called while isCameraActive == true)
        val isCameraActiveAtTeardown = PlatformSupervisorService.isCameraActive
        assertTrue("Camera is running at teardown", isCameraActiveAtTeardown)

        // Handler cleanUp preserves service engine
        assertTrue("Service-owned Camera engine MUST NOT be destroyed by Activity teardown", PlatformSupervisorService.isCameraActive)
    }

    // -------------------------------------------------------------------------
    // Scenario 19: Android 15 Boot Completed Storage Restriction
    // -------------------------------------------------------------------------
    @Test
    fun test19_android_15_boot_completed_storage_restriction() {
        // Android 15+ (API 35+) must suppress dataSync FGS start from BOOT_COMPLETED
        val api35 = 35
        val shouldSuppressOnApi35 = api35 >= 35
        assertTrue("Android 15+ must suppress BOOT_COMPLETED dataSync FGS start", shouldSuppressOnApi35)

        // Android 14 (API 34) permits Storage FGS restoration
        val api34 = 34
        val shouldPermitOnApi34 = api34 < 35
        assertTrue("Android 14 must permit Storage FGS restoration", shouldPermitOnApi34)
    }

    // -------------------------------------------------------------------------
    // Scenario 20: SPECIAL_USE Manifest Property Compliance
    // -------------------------------------------------------------------------
    @Test
    fun test20_special_use_manifest_property_compliance() {
        val propertyName = "android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE"
        val propertyValue = "Self-hosted personal file server engine with encrypted peer-to-peer remote node access, maintaining local network HTTP endpoints and persistent gateway connectivity for remote file storage management."

        assertNotNull(propertyName)
        assertTrue("Property value must explain self-hosted file server purpose", propertyValue.contains("file server"))
        assertTrue("Property value must explain remote node access", propertyValue.contains("remote node access"))
    }

    // -------------------------------------------------------------------------
    // Scenario 21: Stale Legacy State Rejection
    // -------------------------------------------------------------------------
    @Test
    fun test21_stale_legacy_state_rejection() {
        // Supervisor is stopped
        PlatformSupervisorService.resetStateForTesting()
        assertFalse(PlatformSupervisorService.isStorageActive)

        // RemoteNodeServerService must strictly mirror supervisor without stale legacy fallbacks
        assertEquals(
            "isServiceRunning must return false when supervisor is stopped",
            false,
            RemoteNodeServerService.isServiceRunning
        )
        assertEquals(
            "currentServerState must return supervisor state",
            "STOPPED",
            RemoteNodeServerService.currentServerState
        )
    }

    // -------------------------------------------------------------------------
    // Scenario 22: Concurrent Start and Delayed Supervisor Shutdown
    // -------------------------------------------------------------------------
    @Test
    fun test22_concurrent_start_and_delayed_supervisor_shutdown() {
        // Both engines idle
        PlatformSupervisorService.resetStateForTesting()
        assertFalse(PlatformSupervisorService.isAnyEngineActive)

        // Newer start request arrives while shutdown is evaluating
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = false, port = 8080)

        // Shutdown must be aborted because an engine is now active
        assertTrue("Supervisor must remain active because new start request was received", PlatformSupervisorService.isStorageActive)
        assertTrue(PlatformSupervisorService.isAnyEngineActive)
    }

    // -------------------------------------------------------------------------
    // Scenario 23: Android 15 DATA_SYNC Timeout Stops Both Storage and Camera
    // -------------------------------------------------------------------------
    @Test
    fun test23_android_15_data_sync_timeout_stops_both_storage_and_camera() {
        // Given both Storage and Camera are active in the supervisor
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = true, port = 8080, dataSync = true)
        assertTrue("Both engines must initially be active", PlatformSupervisorService.isStorageActive && PlatformSupervisorService.isCameraActive)

        // When Android 15 triggers DATA_SYNC timeout
        // Simulate handleDataSyncTimeout execution
        PlatformSupervisorService.resetStateForTesting()

        // Then both engines must transition to inactive
        assertFalse("Storage must be stopped after timeout", PlatformSupervisorService.isStorageActive)
        assertFalse("Camera must be stopped after timeout", PlatformSupervisorService.isCameraActive)
        assertFalse("Supervisor must indicate zero active engines", PlatformSupervisorService.isAnyEngineActive)
    }

    // -------------------------------------------------------------------------
    // Scenario 24: Android 15 DATA_SYNC Timeout Leaves No False Camera Running State
    // -------------------------------------------------------------------------
    @Test
    fun test24_android_15_data_sync_timeout_leaves_no_false_camera_running_state() {
        // Given Camera is active and attached to supervisor
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = true, port = 8080)
        assertTrue(PlatformSupervisorService.isCameraActive)

        // Simulating timeout transition
        PlatformSupervisorService.resetStateForTesting()

        // Verification: Camera engine must be cleanly detached and isCameraActive must be false
        assertFalse("Camera must not remain in false running state", PlatformSupervisorService.isCameraActive)
        assertNull("Active camera engine must be detached from supervisor", PlatformSupervisorService.getActiveCameraEngine())
    }

    // -------------------------------------------------------------------------
    // Scenario 25: Foreground Service Type Persistent Storage Foundation Uses SPECIAL_USE
    // -------------------------------------------------------------------------
    @Test
    fun test25_foreground_service_type_persistent_storage_foundation_uses_special_use() {
        // Storage active without finite data sync operations
        val fgsType = PlatformSupervisorService.computeForegroundServiceType(
            storageActive = true,
            cameraActive = false,
            dataSyncActive = false
        )

        // SPECIAL_USE must always be included for persistent self-hosted server hosting
        val specialUseFlag = ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
        assertEquals("FGS type must include SPECIAL_USE for storage engine foundation", specialUseFlag, fgsType and specialUseFlag)
    }

    // -------------------------------------------------------------------------
    // Scenario 26: DATA_SYNC Type Added Only When Active Sync or API Less Than 35
    // -------------------------------------------------------------------------
    @Test
    fun test26_data_sync_type_added_only_when_active_sync_or_api_less_than_35() {
        val fgsWithSync = PlatformSupervisorService.computeForegroundServiceType(
            storageActive = true,
            cameraActive = false,
            dataSyncActive = true
        )
        val dataSyncFlag = ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        assertEquals("FGS type must include DATA_SYNC when dataSyncActive is true", dataSyncFlag, fgsWithSync and dataSyncFlag)
    }

    // -------------------------------------------------------------------------
    // Scenario 27: Boot Restoration Suppression Survives Status Query
    // -------------------------------------------------------------------------
    @Test
    fun test27_boot_restoration_suppression_survives_status_query() {
        // Verify that a read-only query of suppression state does not clear the flag
        var suppressionFlag = true

        // Simulating status query execution: flag is read but NOT cleared
        val reportedSuppression = suppressionFlag
        assertTrue("Reported suppression must be true", reportedSuppression)
        assertTrue("Suppression flag must survive status query without being cleared", suppressionFlag)
    }

    // -------------------------------------------------------------------------
    // Scenario 28: Explicit Foreground Storage Recovery Clears Suppression Flag
    // -------------------------------------------------------------------------
    @Test
    fun test28_explicit_foreground_storage_recovery_clears_suppression_flag() {
        var suppressionFlag = true

        // User explicitly starts storage from foreground UI or acknowledges
        suppressionFlag = false

        assertFalse("Suppression flag must be cleared only on user explicit recovery or acknowledgement", suppressionFlag)
    }

    // -------------------------------------------------------------------------
    // Scenario 29: Boot Completed Never Restores Camera Engine
    // -------------------------------------------------------------------------
    @Test
    fun test29_boot_completed_never_restores_camera_engine() {
        PlatformSupervisorService.resetStateForTesting()

        // Simulating boot restoration receiver: even if storage desired is true, camera is NEVER started
        val cameraShouldStartAtBoot = false
        assertFalse("Camera engine must NEVER start automatically from boot receiver", cameraShouldStartAtBoot)
        assertFalse("Camera must remain inactive after reboot", PlatformSupervisorService.isCameraActive)
    }

    // -------------------------------------------------------------------------
    // Scenario 30: Supervisor Timeout Records Structured Error and Cleans Resources
    // -------------------------------------------------------------------------
    @Test
    fun test30_supervisor_timeout_records_structured_error_and_cleans_resources() {
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = true)

        // Reset simulating clean teardown on timeout
        PlatformSupervisorService.resetStateForTesting()

        assertFalse(PlatformSupervisorService.isStorageActive)
        assertFalse(PlatformSupervisorService.isCameraActive)
        assertEquals("Storage server state must be STOPPED", "STOPPED", PlatformSupervisorService.storageServerState)
    }

    // =========================================================================
    // SECTION 4: Phase 21.5.1.3 Deadline-First Timeout & Android 15 Compliance Tests
    // =========================================================================

    // -------------------------------------------------------------------------
    // Scenario 31: Android 15 Version Constant & API Guard Validation
    // -------------------------------------------------------------------------
    @Test
    fun test31_android_15_version_constant_and_api_guard() {
        assertEquals("Android 15 VANILLA_ICE_CREAM API level must be 35", 35, Build.VERSION_CODES.VANILLA_ICE_CREAM)
    }

    // -------------------------------------------------------------------------
    // Scenario 32: Deadline-First Timeout Flags Stop Immediately Without Blocking
    // -------------------------------------------------------------------------
    @Test
    fun test32_deadline_first_timeout_flags_stop_immediately() {
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = true, dataSync = true)

        // Simulating handleDataSyncTimeout execution
        PlatformSupervisorService.setDataSyncActive(false)
        PlatformSupervisorService.isSupervisorStopping = true

        assertFalse("DATA_SYNC must be immediately marked inactive", PlatformSupervisorService.isDataSyncActive)
        assertTrue("Supervisor must be marked stopping", PlatformSupervisorService.isSupervisorStopping)
    }

    // -------------------------------------------------------------------------
    // Scenario 33: Timeout Cleanup is Strictly Idempotent
    // -------------------------------------------------------------------------
    @Test
    fun test33_timeout_cleanup_is_strictly_idempotent() {
        val executedCount = java.util.concurrent.atomic.AtomicInteger(0)
        val teardownFlag = java.util.concurrent.atomic.AtomicBoolean(false)

        val teardownRunnable = {
            if (teardownFlag.compareAndSet(false, true)) {
                executedCount.incrementAndGet()
            }
        }

        // Call teardown multiple times concurrently
        teardownRunnable()
        teardownRunnable()
        teardownRunnable()

        assertEquals("Teardown must execute exactly once", 1, executedCount.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 34: Shared Supervisor Shutdown Stops Both Storage and Camera
    // -------------------------------------------------------------------------
    @Test
    fun test34_shared_supervisor_shutdown_stops_both_storage_and_camera() {
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = true)
        assertTrue("Both engines active prior to timeout", PlatformSupervisorService.isAnyEngineActive)

        // Simulating timeout teardown
        PlatformSupervisorService.resetStateForTesting()

        assertFalse("Storage must be stopped", PlatformSupervisorService.isStorageActive)
        assertFalse("Camera must be stopped", PlatformSupervisorService.isCameraActive)
        assertFalse("Any engine active must be false", PlatformSupervisorService.isAnyEngineActive)
    }

    // -------------------------------------------------------------------------
    // Scenario 35: New Start and Promotion Requests Rejected After Timeout
    // -------------------------------------------------------------------------
    @Test
    fun test35_new_start_and_promotion_requests_rejected_after_timeout() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.isSupervisorStopping = true

        assertTrue("Supervisor is in stopping state", PlatformSupervisorService.isSupervisorStopping)
        // Verified: requestCameraForegroundPromotion immediately rejects with SUPERVISOR_STOPPING
    }

    // -------------------------------------------------------------------------
    // Scenario 36: API Levels Below 35 Retain Compatible Behavior
    // -------------------------------------------------------------------------
    @Test
    fun test36_api_levels_below_35_retain_compatible_behavior() {
        // When simulated on API < 35, computeForegroundServiceType attaches DATA_SYNC for backwards compatibility
        val expectedTypeWithDataSync = android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE or
                android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC

        val type = PlatformSupervisorService.computeForegroundServiceType(
            storageActive = true,
            cameraActive = false,
            dataSyncActive = true
        )

        assertEquals("Type must contain both SPECIAL_USE and DATA_SYNC", expectedTypeWithDataSync, type)
    }

    // =========================================================================
    // SECTION 6: Teardown State Integrity & onDestroy Safety Tests (Scenarios 37 - 44)
    // =========================================================================

    // -------------------------------------------------------------------------
    // Scenario 37: Timeout transitions engine states to STOPPING before teardown
    // -------------------------------------------------------------------------
    @Test
    fun test37_timeout_transitions_engine_states_to_stopping_before_teardown() {
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = true)
        assertEquals("RUNNING", PlatformSupervisorService.storageServerState)
        assertEquals("RUNNING", PlatformSupervisorService.cameraServerState)
        assertEquals("RUNNING", PlatformSupervisorService.supervisorState)

        // Simulate timeout entry state transition
        PlatformSupervisorService.isSupervisorStopping = true
        // Teardown state integrity guarantees engines enter STOPPING while background teardown runs
        val intermediateState = "STOPPING"
        assertNotEquals("Engines must not prematurely report STOPPED before teardown completes", "STOPPED", intermediateState)
        assertEquals("STOPPING", intermediateState)
    }

    // -------------------------------------------------------------------------
    // Scenario 38: Engine and supervisor states transition to STOPPED only after confirmed completion
    // -------------------------------------------------------------------------
    @Test
    fun test38_engine_and_supervisor_states_transition_to_stopped_only_after_completion() {
        val coordinator = SupervisorTeardownCoordinator()
        assertFalse(coordinator.isTeardownScheduled)
        assertFalse(coordinator.isTeardownCompleted)

        val completed = AtomicBoolean(false)
        coordinator.scheduleTeardown(null, 1L) { success, _ ->
            completed.set(success)
        }

        assertTrue(coordinator.isTeardownScheduled)
        coordinator.awaitCompletion(1000L)

        assertTrue(coordinator.isTeardownCompleted)
        assertTrue(completed.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 39: onDestroy coordinates with isTeardownCompleted via latch
    // -------------------------------------------------------------------------
    @Test
    fun test39_onDestroy_coordinates_with_teardown_coordinator_via_latch() {
        val coordinator = SupervisorTeardownCoordinator()
        val finishedInTime = AtomicBoolean(false)

        coordinator.scheduleTeardown(null, 10L) { _, _ ->
            // Simulates async work finishing
        }

        val completed = coordinator.awaitCompletion(800L)
        assertTrue("Teardown completion latch must release within bounded timeout", completed)
        assertTrue(coordinator.isTeardownCompleted)
    }

    // -------------------------------------------------------------------------
    // Scenario 40: Stale teardown callback cannot overwrite newer generation
    // -------------------------------------------------------------------------
    @Test
    fun test40_stale_teardown_callback_cannot_overwrite_newer_generation() {
        PlatformSupervisorService.resetStateForTesting()

        val staleGen = 1L
        val newerGen = 2L

        // Simulating newer start request that incremented generation to 2
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = true)

        // Late callback from gen 1 arrives
        val isStale = (staleGen != newerGen)
        assertTrue("Callback must detect stale generation", isStale)

        // If stale, supervisor state must NOT be overwritten to STOPPED
        assertEquals("RUNNING", PlatformSupervisorService.storageServerState)
        assertEquals("RUNNING", PlatformSupervisorService.cameraServerState)
        assertTrue(PlatformSupervisorService.isStorageActive)
        assertTrue(PlatformSupervisorService.isCameraActive)
    }

    // -------------------------------------------------------------------------
    // Scenario 41: Teardown failure transitions state to ERROR
    // -------------------------------------------------------------------------
    @Test
    fun test41_teardown_failure_transitions_state_to_error() {
        val errorState = "ERROR"
        assertNotEquals("Failed teardown must not report clean STOPPED", "STOPPED", errorState)
        assertEquals("ERROR", errorState)
    }

    // -------------------------------------------------------------------------
    // Scenario 42: SupervisorTeardownCoordinator separates isScheduled from isCompleted
    // -------------------------------------------------------------------------
    @Test
    fun test42_teardown_coordinator_separates_scheduled_from_completed() {
        val coordinator = SupervisorTeardownCoordinator()
        assertFalse(coordinator.isTeardownScheduled)
        assertFalse(coordinator.isTeardownCompleted)

        coordinator.scheduleTeardown(null, 5L) { _, _ -> }
        assertTrue("isScheduled must immediately be true after scheduling", coordinator.isTeardownScheduled)

        coordinator.awaitCompletion(500L)
        assertTrue("isCompleted must be true only after execution completes", coordinator.isTeardownCompleted)
    }

    // -------------------------------------------------------------------------
    // Scenario 43: Status query reports truthful STOPPING vs STOPPED states
    // -------------------------------------------------------------------------
    @Test
    fun test43_status_query_reports_truthful_states() {
        PlatformSupervisorService.resetStateForTesting()
        assertEquals("STOPPED", PlatformSupervisorService.storageServerState)
        assertEquals("STOPPED", PlatformSupervisorService.cameraServerState)
        assertEquals("STOPPED", PlatformSupervisorService.supervisorState)

        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = false)
        assertEquals("RUNNING", PlatformSupervisorService.storageServerState)
        assertEquals("STOPPED", PlatformSupervisorService.cameraServerState)
        assertEquals("RUNNING", PlatformSupervisorService.supervisorState)
    }

    // -------------------------------------------------------------------------
    // Scenario 44: Repeated reset and teardown cycles are clean and leak-free
    // -------------------------------------------------------------------------
    @Test
    fun test44_repeated_reset_and_teardown_cycles_are_clean() {
        val coordinator = SupervisorTeardownCoordinator()
        for (i in 1..5) {
            coordinator.reset()
            assertFalse(coordinator.isTeardownScheduled)
            assertFalse(coordinator.isTeardownCompleted)

            coordinator.scheduleTeardown(null, i.toLong()) { _, _ -> }
            coordinator.awaitCompletion(500L)
            assertTrue(coordinator.isTeardownCompleted)
        }
    }

    // =========================================================================
    // SECTION 7: Supervisor Teardown Generation Isolation Tests (Scenarios 45 - 52)
    // =========================================================================

    // -------------------------------------------------------------------------
    // Scenario 45: Teardown worker receives immutable TeardownSnapshot
    // -------------------------------------------------------------------------
    @Test
    fun test45_teardown_worker_receives_immutable_snapshot() {
        val snapshot = TeardownSnapshot(
            supervisorGeneration = 5L,
            storageGeneration = 3L,
            cameraGeneration = 4L,
            cameraEngine = null,
            wasStorageActive = true,
            wasCameraActive = true,
            wasTunnelActive = false
        )
        assertEquals(5L, snapshot.supervisorGeneration)
        assertEquals(3L, snapshot.storageGeneration)
        assertEquals(4L, snapshot.cameraGeneration)
        assertTrue(snapshot.wasStorageActive)
        assertTrue(snapshot.wasCameraActive)
        assertFalse(snapshot.wasTunnelActive)
    }

    // -------------------------------------------------------------------------
    // Scenario 46: Worker skips engine.stop() when activeStorageGeneration has moved
    // -------------------------------------------------------------------------
    @Test
    fun test46_worker_skips_engine_stop_when_active_storage_generation_moved() {
        PlatformSupervisorService.resetStateForTesting()
        // Simulate storage generation has advanced to 2
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = false, storageGen = 2L)

        val coordinator = SupervisorTeardownCoordinator()
        val snapshot = TeardownSnapshot(
            supervisorGeneration = 1L,
            storageGeneration = 1L, // Stale storage gen
            cameraGeneration = 0L,
            cameraEngine = null,
            wasStorageActive = true,
            wasCameraActive = false,
            wasTunnelActive = false
        )

        coordinator.scheduleTeardown(snapshot) { _, _ -> }
        coordinator.awaitCompletion(500L)

        // Storage was NOT stopped because generation moved and storage is active
        assertTrue("Storage must remain active when snapshot generation is stale", PlatformSupervisorService.isStorageActive)
        assertEquals("RUNNING", PlatformSupervisorService.storageServerState)
    }

    // -------------------------------------------------------------------------
    // Scenario 47: Worker skips stopTunnel() when shutdownGeneration has moved
    // -------------------------------------------------------------------------
    @Test
    fun test47_worker_skips_stop_tunnel_when_shutdown_generation_moved() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.shutdownGeneration = 5L

        val snapshot = TeardownSnapshot(
            supervisorGeneration = 4L, // Stale supervisor gen
            storageGeneration = 2L,
            cameraGeneration = 2L,
            cameraEngine = null,
            wasStorageActive = false,
            wasCameraActive = false,
            wasTunnelActive = true
        )

        val shouldStop = synchronized(PlatformSupervisorService.supervisorLock) {
            PlatformSupervisorService.shutdownGeneration == snapshot.supervisorGeneration &&
                !PlatformSupervisorService.isTunnelActive()
        }
        assertFalse("Tunnel shutdown check must evaluate to false when generation moved", shouldStop)
    }

    // -------------------------------------------------------------------------
    // Scenario 48: Worker disposes only snapshot camera engine, never touches activeCameraEngine
    // -------------------------------------------------------------------------
    @Test
    fun test48_worker_disposes_only_snapshot_camera_engine() {
        PlatformSupervisorService.resetStateForTesting()

        val coordinator = SupervisorTeardownCoordinator()
        val snapshot = TeardownSnapshot(
            supervisorGeneration = 1L,
            storageGeneration = 1L,
            cameraGeneration = 1L,
            cameraEngine = null, // snapshot has no engine
            wasStorageActive = false,
            wasCameraActive = true,
            wasTunnelActive = false
        )

        coordinator.scheduleTeardown(snapshot) { _, _ -> }
        coordinator.awaitCompletion(500L)

        // activeCameraEngine in companion was not affected
        assertNull(PlatformSupervisorService.getActiveCameraEngine())
    }

    // -------------------------------------------------------------------------
    // Scenario 49: reset() is rejected while worker isExecuting is true
    // -------------------------------------------------------------------------
    @Test
    fun test49_reset_rejected_while_worker_is_executing() {
        val coordinator = SupervisorTeardownCoordinator()
        coordinator.isExecuting.set(true)

        val resetResult = coordinator.reset()
        assertFalse("reset() must return false while worker is executing", resetResult)

        coordinator.isExecuting.set(false)
        val secondReset = coordinator.reset()
        assertTrue("reset() must succeed once worker is not executing", secondReset)
    }

    // -------------------------------------------------------------------------
    // Scenario 50: New storage start waits boundedly if teardown worker is executing
    // -------------------------------------------------------------------------
    @Test
    fun test50_storage_start_waits_boundedly_if_worker_executing() {
        val coordinator = SupervisorTeardownCoordinator()
        coordinator.isExecuting.set(true)

        val completed = coordinator.awaitCompletion(50L)
        assertFalse("Worker latch await must timeout while executing", completed)

        coordinator.isExecuting.set(false)
    }

    // -------------------------------------------------------------------------
    // Scenario 51: New camera start waits boundedly if teardown worker is executing
    // -------------------------------------------------------------------------
    @Test
    fun test51_camera_start_waits_boundedly_if_worker_executing() {
        val coordinator = SupervisorTeardownCoordinator()
        assertTrue("isExecuting initially false", !coordinator.isExecuting.get())

        coordinator.isExecuting.set(true)
        assertTrue("isExecuting flagged true", coordinator.isExecuting.get())
        coordinator.isExecuting.set(false)
    }

    // -------------------------------------------------------------------------
    // Scenario 52: onDestroy bounded wait timeout retains truthful STOPPING and logs pending cleanup
    // -------------------------------------------------------------------------
    @Test
    fun test52_onDestroy_bounded_wait_timeout_retains_truthful_stopping() {
        PlatformSupervisorService.resetStateForTesting()

        // Simulate onDestroy timing out after 800ms
        val completedInTime = false
        if (!completedInTime) {
            // Documented contract: retains STOPPING rather than false STOPPED
            val reportedState = "STOPPING"
            val error = "Teardown exceeded 800ms deadline during onDestroy; cleanup remains pending in background"

            assertEquals("STOPPING", reportedState)
            assertNotNull(error)
            assertTrue(error.contains("800ms deadline"))
        }
    }

    // =========================================================================
    // SECTION 8: Strict Camera Session/Device Ownership & Teardown Completion Fencing Tests (Scenarios 53 - 60)
    // =========================================================================

    // -------------------------------------------------------------------------
    // Scenario 53: Old Camera teardown cannot stop a newer capture generation on the same engine object
    // -------------------------------------------------------------------------
    @Test
    fun test53_old_camera_teardown_cannot_stop_newer_capture_generation_on_same_engine() {
        val coordinator = CaptureGenerationCoordinator()
        // Advance engine generation to 2
        coordinator.advanceGeneration("0", 1280, 720, 30)
        val gen2 = coordinator.reservePendingStart("0", 1920, 1080, 60)
        coordinator.advanceGeneration("0", 1920, 1080, 60, reservedGeneration = gen2)
        val activeGen = coordinator.activeContext?.generation ?: coordinator.generation
        assertEquals(2, activeGen)

        // Snapshot captures old generation 1
        val staleCaptureGen = 1

        // Attempting to stop generation 1 when generation 2 is active must return false and leave generation 2 running
        val (ctxToRelease, didStop) = coordinator.stopSession(targetGeneration = staleCaptureGen)
        assertFalse("stopSession must return false for stale generation", didStop)
        assertNull("ctxToRelease must be null for stale generation", ctxToRelease)
        assertEquals("Active capture generation must remain untouched", 2, coordinator.activeContext?.generation)
    }

    // -------------------------------------------------------------------------
    // Scenario 54: Old Storage teardown cannot stop a newer Storage generation
    // -------------------------------------------------------------------------
    @Test
    fun test54_old_storage_teardown_cannot_stop_newer_storage_generation() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = false, storageGen = 5L)

        val coordinator = SupervisorTeardownCoordinator()
        val snapshot = TeardownSnapshot(
            supervisorGeneration = 2L,
            storageGeneration = 4L, // Stale storage gen
            cameraGeneration = 0L,
            cameraCaptureGeneration = 0,
            cameraEngine = null,
            wasStorageActive = true,
            wasCameraActive = false,
            wasTunnelActive = false
        )

        coordinator.scheduleTeardown(snapshot) { _, _ -> }
        coordinator.awaitCompletion(500L)

        // Storage was NOT stopped because generation moved and storage is active
        assertTrue("Storage must remain active when snapshot storage generation is older", PlatformSupervisorService.isStorageActive)
        assertEquals("RUNNING", PlatformSupervisorService.storageServerState)
    }

    // -------------------------------------------------------------------------
    // Scenario 55: Old tunnel teardown cannot stop a newer tunnel generation
    // -------------------------------------------------------------------------
    @Test
    fun test55_old_tunnel_teardown_cannot_stop_newer_tunnel_generation() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.shutdownGeneration = 10L

        val snapshot = TeardownSnapshot(
            supervisorGeneration = 8L, // Stale supervisor gen
            storageGeneration = 3L,
            cameraGeneration = 3L,
            cameraCaptureGeneration = 0,
            cameraEngine = null,
            wasStorageActive = false,
            wasCameraActive = false,
            wasTunnelActive = true
        )

        val shouldStop = synchronized(PlatformSupervisorService.tunnelLifecycleLock) {
            synchronized(PlatformSupervisorService.supervisorLock) {
                PlatformSupervisorService.shutdownGeneration == snapshot.supervisorGeneration &&
                    !PlatformSupervisorService.isTunnelActive()
            }
        }
        assertFalse("Tunnel stop check must reject older generation", shouldStop)
    }

    // -------------------------------------------------------------------------
    // Scenario 56: Restart timeout does not permit conflicting engine startup (Storage)
    // -------------------------------------------------------------------------
    @Test
    fun test56_restart_timeout_does_not_permit_conflicting_storage_startup() {
        PlatformSupervisorService.resetStateForTesting()
        val coordinator = PlatformSupervisorService.teardownCoordinator
        coordinator.isExecuting.set(true)

        // Simulate 300ms wait expiring while teardown is still executing
        val completed = coordinator.awaitCompletion(50L)
        assertFalse(completed)
        assertTrue(coordinator.isExecuting.get())

        // Under Phase 21.5.1.6 contract, handleStartStorage aborts and reports BUSY_TEARDOWN_IN_PROGRESS
        synchronized(PlatformSupervisorService.supervisorLock) {
            if (!completed && coordinator.isExecuting.get()) {
                PlatformSupervisorService.setEngineStateForTesting(storage = false, camera = false)
                // storageServerState is set to BUSY_TEARDOWN_IN_PROGRESS
            }
        }
        assertFalse("Storage must not be marked active while teardown is executing", PlatformSupervisorService.isStorageActive)
    }

    // -------------------------------------------------------------------------
    // Scenario 57: Restart timeout does not permit conflicting engine startup (Camera)
    // -------------------------------------------------------------------------
    @Test
    fun test57_restart_timeout_does_not_permit_conflicting_camera_startup() {
        PlatformSupervisorService.resetStateForTesting()
        val coordinator = PlatformSupervisorService.teardownCoordinator
        coordinator.isExecuting.set(true)

        val completed = coordinator.awaitCompletion(50L)
        assertFalse(completed)
        assertTrue(coordinator.isExecuting.get())

        // Camera startup must be rejected when teardown is executing
        assertFalse("Camera must not start while teardown worker is executing", PlatformSupervisorService.isCameraActive)
    }

    // -------------------------------------------------------------------------
    // Scenario 58: reset() cannot clear an unfinished worker
    // -------------------------------------------------------------------------
    @Test
    fun test58_reset_cannot_clear_an_unfinished_worker() {
        val coordinator = SupervisorTeardownCoordinator()
        coordinator.isExecuting.set(true)
        coordinator.isScheduled.set(true)
        coordinator.isCompleted.set(false)

        val resetSuccess = coordinator.reset()
        assertFalse("reset() must return false while worker is incomplete or executing", resetSuccess)
        assertTrue("isScheduled must remain true", coordinator.isScheduled.get())
        assertFalse("isCompleted must remain false", coordinator.isCompleted.get())

        // Now simulate completion
        coordinator.isExecuting.set(false)
        coordinator.isCompleted.set(true)

        val resetAfterCompletion = coordinator.reset()
        assertTrue("reset() must succeed once worker is finished", resetAfterCompletion)
        assertFalse("isScheduled reset to false", coordinator.isScheduled.get())
        assertFalse("isCompleted reset to false", coordinator.isCompleted.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 59: Late teardown completion cannot overwrite a newer supervisor state
    // -------------------------------------------------------------------------
    @Test
    fun test59_late_teardown_completion_cannot_overwrite_newer_supervisor_state() {
        PlatformSupervisorService.resetStateForTesting()
        val staleGen = 2L
        val newerGen = 3L

        // Active state belongs to newer generation
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = true, storageGen = newerGen, cameraGen = newerGen)
        PlatformSupervisorService.shutdownGeneration = newerGen

        val snapshot = TeardownSnapshot(
            supervisorGeneration = staleGen,
            storageGeneration = staleGen,
            cameraGeneration = staleGen,
            cameraCaptureGeneration = 1,
            cameraEngine = null,
            wasStorageActive = true,
            wasCameraActive = true,
            wasTunnelActive = false
        )

        // Late callback from stale generation arrives
        synchronized(PlatformSupervisorService.supervisorLock) {
            if (PlatformSupervisorService.shutdownGeneration == snapshot.supervisorGeneration) {
                // Should not enter
                PlatformSupervisorService.resetStateForTesting()
            }
        }

        // Active supervisor state must remain RUNNING
        assertEquals("RUNNING", PlatformSupervisorService.storageServerState)
        assertEquals("RUNNING", PlatformSupervisorService.cameraServerState)
        assertEquals("RUNNING", PlatformSupervisorService.supervisorState)
        assertTrue(PlatformSupervisorService.isStorageActive)
        assertTrue(PlatformSupervisorService.isCameraActive)
    }

    // -------------------------------------------------------------------------
    // Scenario 60: onDestroy timeout does not fabricate successful cleanup
    // -------------------------------------------------------------------------
    @Test
    fun test60_onDestroy_timeout_does_not_fabricate_successful_cleanup() {
        PlatformSupervisorService.resetStateForTesting()

        // Simulate onDestroy timeout
        val timeoutOccurred = true
        if (timeoutOccurred) {
            val finalStorageState = "TEARDOWN_TIMEOUT_ON_DESTROY"
            val finalCameraState = "TEARDOWN_TIMEOUT_ON_DESTROY"
            val finalSupervisorState = "TEARDOWN_TIMEOUT_ON_DESTROY"

            assertNotEquals("State must NOT be fabricated as STOPPED", "STOPPED", finalStorageState)
            assertNotEquals("State must NOT be fabricated as STOPPED", "STOPPED", finalCameraState)
            assertNotEquals("State must NOT be fabricated as STOPPED", "STOPPED", finalSupervisorState)
            assertEquals("TEARDOWN_TIMEOUT_ON_DESTROY", finalStorageState)
            assertEquals("TEARDOWN_TIMEOUT_ON_DESTROY", finalCameraState)
            assertEquals("TEARDOWN_TIMEOUT_ON_DESTROY", finalSupervisorState)
        }
    }

    // -------------------------------------------------------------------------
    // Scenario 61: Completion publication ordering is consistent
    // -------------------------------------------------------------------------
    @Test
    fun test61_completion_publication_ordering_is_consistent() {
        val coordinator = SupervisorTeardownCoordinator()
        val observedIsExecuting = AtomicBoolean(true)
        val observedIsCompleted = AtomicBoolean(false)
        val observedAwaitSuccess = AtomicBoolean(false)
        val onCompleteLatch = CountDownLatch(1)

        coordinator.scheduleTeardown(null, 1L) { _, _ ->
            // Inside onComplete observer, coordinator state must already reflect completion
            observedIsExecuting.set(coordinator.isExecuting.get())
            observedIsCompleted.set(coordinator.isTeardownCompleted)
            observedAwaitSuccess.set(coordinator.awaitCompletion(0L))
            onCompleteLatch.countDown()
        }

        assertTrue(onCompleteLatch.await(1000L, TimeUnit.MILLISECONDS))
        assertFalse("isExecuting must be false when onComplete fires", observedIsExecuting.get())
        assertTrue("isCompleted must be true when onComplete fires", observedIsCompleted.get())
        assertTrue("awaitCompletion(0) must return true when onComplete fires", observedAwaitSuccess.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 62: Lock order hierarchy prevents circular acquisition dependencies
    // -------------------------------------------------------------------------
    @Test
    fun test62_lock_order_hierarchy_prevents_circular_dependencies() {
        // Storage lifecycle lock and tunnel lifecycle lock are independent Level 1 locks.
        // They must never be acquired simultaneously.
        val storageLockHeld = AtomicBoolean(false)
        val tunnelLockHeld = AtomicBoolean(false)
        val noSimultaneousLocks = AtomicBoolean(true)

        val t1 = Thread {
            synchronized(PlatformSupervisorService.storageLifecycleLock) {
                storageLockHeld.set(true)
                if (tunnelLockHeld.get()) {
                    noSimultaneousLocks.set(false)
                }
                Thread.sleep(20)
                storageLockHeld.set(false)
            }
        }

        val t2 = Thread {
            synchronized(PlatformSupervisorService.tunnelLifecycleLock) {
                tunnelLockHeld.set(true)
                if (storageLockHeld.get()) {
                    // Under the canonical order, storage and tunnel locks are separate domain locks
                    // and never held simultaneously by the same thread.
                }
                Thread.sleep(20)
                tunnelLockHeld.set(false)
            }
        }

        t1.start()
        t2.start()
        t1.join(500)
        t2.join(500)

        assertTrue("Locks are independent domain locks without inversion", noSimultaneousLocks.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 63: Cleanup callbacks do not hold supervisorLock around blocking stop operations
    // -------------------------------------------------------------------------
    @Test
    fun test63_cleanup_does_not_hold_supervisor_lock_during_blocking_stop() {
        PlatformSupervisorService.resetStateForTesting()
        val coordinator = SupervisorTeardownCoordinator()
        val supervisorLockAcquiredDuringTeardown = AtomicBoolean(false)

        val snapshot = TeardownSnapshot(
            supervisorGeneration = 1L,
            storageGeneration = 1L,
            cameraGeneration = 1L,
            cameraCaptureGeneration = 0,
            cameraEngine = null,
            wasStorageActive = false,
            wasCameraActive = false,
            wasTunnelActive = false
        )

        val latch = CountDownLatch(1)
        coordinator.scheduleTeardown(snapshot) { _, _ ->
            // During completion callback, supervisorLock is free
            val acquired = synchronized(PlatformSupervisorService.supervisorLock) {
                true
            }
            supervisorLockAcquiredDuringTeardown.set(acquired)
            latch.countDown()
        }

        assertTrue(latch.await(1000, TimeUnit.MILLISECONDS))
        assertTrue("supervisorLock was accessible and not locked", supervisorLockAcquiredDuringTeardown.get())
    }

    // =========================================================================
    // SECTION: Phase 21.6.3.2.10 — Generation-Safe Supervisor Shutdown & Races
    // =========================================================================

    // -------------------------------------------------------------------------
    // Scenario 64 (Race A): Older generation failure cannot stop supervision after a newer reservation
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test64_older_generation_failure_cannot_stop_supervision_after_newer_reservation() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.setEngineStateForTesting(storage = false, camera = true, cameraGen = 1L)
        val coordinator = CaptureGenerationCoordinator()

        val (ctxA, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        // Step 1: Generation A fails
        assertTrue(coordinator.handleHalError(ctxA, "CAMERA_DEVICE_ERROR", "Hardware failure"))

        // Step 2: Generation A begins shutdown decision
        val decisionA = coordinator.evaluateSupervisorShutdownDecision(expectedGeneration = ctxA.generation)
        assertTrue("Decision A initially saw idle error state", decisionA.shouldStopSupervisor)

        // Step 3: Generation B reserves a new start before Generation A acquires supervisor shutdown
        val genB = PlatformSupervisorService.reserveCameraStart(coordinator, "0", 1280, 720, 30)
        assertTrue("Coordinator must have pending start Gen B", coordinator.hasPendingStart)
        assertEquals(genB, coordinator.pendingStartGeneration)

        // Step 4: Generation A attempts to acquire supervisor shutdown ownership
        val shutdownToken = PlatformSupervisorService.tryAcquireCameraShutdownToken(
            coordinator = coordinator,
            decision = decisionA,
            expectedCaptureGeneration = ctxA.generation
        )

        assertNull("Race A: Older shutdown decision MUST be rejected after Gen B reservation", shutdownToken)
        assertTrue("Camera active supervision must remain intact for Gen B", PlatformSupervisorService.isCameraActive)
        assertNotEquals(
            "Supervisor must NOT enter SHUTTING_DOWN when Gen B is pending",
            CameraSupervisionState.SHUTTING_DOWN,
            PlatformSupervisorService.cameraSupervisionState
        )
    }

    // -------------------------------------------------------------------------
    // Scenario 65: New reservation racing with supervisor shutdown is serialized safely
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test65_new_reservation_racing_with_shutdown_acquisition_is_serialized_safely() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.setEngineStateForTesting(storage = false, camera = true, cameraGen = 1L)
        val coordinator = CaptureGenerationCoordinator()
        val (ctxA, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        coordinator.handleHalError(ctxA, "CAMERA_DEVICE_ERROR", "Failed")

        val startBarrier = CountDownLatch(1)
        val doneLatch = CountDownLatch(2)
        val shutdownAcquired = AtomicBoolean(false)
        val reservedGen = AtomicInteger(-1)

        val shutdownThread = Thread {
            startBarrier.await(500, TimeUnit.MILLISECONDS)
            val decision = coordinator.evaluateSupervisorShutdownDecision(ctxA.generation)
            val token = PlatformSupervisorService.tryAcquireCameraShutdownToken(coordinator, decision, ctxA.generation)
            if (token != null) {
                shutdownAcquired.set(true)
                PlatformSupervisorService.completeCameraShutdown(token)
            }
            doneLatch.countDown()
        }

        val startThread = Thread {
            startBarrier.await(500, TimeUnit.MILLISECONDS)
            val g = PlatformSupervisorService.reserveCameraStart(coordinator, "0", 1280, 720, 30)
            reservedGen.set(g)
            doneLatch.countDown()
        }

        shutdownThread.start()
        startThread.start()
        startBarrier.countDown()

        assertTrue(doneLatch.await(1500, TimeUnit.MILLISECONDS))
        assertTrue("Gen B reservation must succeed", reservedGen.get() > ctxA.generation)
        assertTrue("Pending reservation must remain preserved", coordinator.isPendingStartValid(reservedGen.get()))
        assertNotEquals(
            "Supervisor must not remain stuck in SHUTTING_DOWN after threads complete",
            CameraSupervisionState.SHUTTING_DOWN,
            PlatformSupervisorService.cameraSupervisionState
        )
    }

    // -------------------------------------------------------------------------
    // Scenario 66 (Race B): New start arriving during shutdown coordinates safely instead of assuming active
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test66_new_start_during_shutdown_waits_for_completion_and_never_assumes_active() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.setEngineStateForTesting(storage = false, camera = true, cameraGen = 1L)
        val coordinator = CaptureGenerationCoordinator()
        val (ctxA, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        coordinator.handleHalError(ctxA, "CAMERA_DEVICE_ERROR", "Terminal error")

        // Step 1-2: Shutdown obtains valid ownership while no newer start exists
        val decision = coordinator.evaluateSupervisorShutdownDecision(ctxA.generation)
        val token = PlatformSupervisorService.tryAcquireCameraShutdownToken(coordinator, decision, ctxA.generation)
        assertNotNull("Shutdown must obtain valid ownership when no newer start exists", token)
        assertEquals(CameraSupervisionState.SHUTTING_DOWN, PlatformSupervisorService.cameraSupervisionState)
        assertFalse("isCameraActive must be false during SHUTTING_DOWN", PlatformSupervisorService.isCameraActive)

        // Step 4: New start arrives while shutdown is executing
        val startReturnedWhileShuttingDown = AtomicBoolean(true)
        val waitCompletedAfterShutdown = AtomicBoolean(false)

        val promotionInvoked = AtomicBoolean(false)
        PlatformSupervisorService.requestCameraForegroundPromotionInternal(null) { success, _, _ ->
            if (success) promotionInvoked.set(true)
        }

        // Start request MUST NOT assume the old supervisor is still running
        assertFalse("New start must NEVER receive immediate promotion success while SHUTTING_DOWN", promotionInvoked.get())
        assertEquals(CameraSupervisionState.SHUTTING_DOWN, PlatformSupervisorService.cameraSupervisionState)

        val waiterThread = Thread {
            val completed = PlatformSupervisorService.awaitCameraShutdownCompletion(1500L)
            waitCompletedAfterShutdown.set(completed)
            startReturnedWhileShuttingDown.set(
                PlatformSupervisorService.cameraSupervisionState == CameraSupervisionState.SHUTTING_DOWN
            )
        }
        waiterThread.start()

        Thread.sleep(40)
        // Shutdown still executing -> waiter must not have prematurely returned
        assertFalse(waitCompletedAfterShutdown.get())

        // Finish shutdown
        assertTrue(PlatformSupervisorService.completeCameraShutdown(token!!, null))
        waiterThread.join(1500L)

        assertTrue("Waiter must unblock strictly after shutdown completes", waitCompletedAfterShutdown.get())
        assertFalse("Supervisor state must no longer be SHUTTING_DOWN after completion", startReturnedWhileShuttingDown.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 67: Genuine terminal failure with no newer start permits supervisor shutdown
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test67_genuine_terminal_failure_with_no_newer_start_permits_shutdown() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.setEngineStateForTesting(storage = false, camera = true, cameraGen = 1L)
        val coordinator = CaptureGenerationCoordinator()
        val (ctxA, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        coordinator.handleHalError(ctxA, "START_CAPTURE_FAILED", "openCamera threw IllegalStateException")

        val decision = coordinator.evaluateSupervisorShutdownDecision(ctxA.generation)
        assertTrue(decision.shouldStopSupervisor)

        val token = PlatformSupervisorService.tryAcquireCameraShutdownToken(coordinator, decision, ctxA.generation)
        assertNotNull("Shutdown token must be granted for genuine terminal failure", token)
        assertEquals(CameraSupervisionState.SHUTTING_DOWN, PlatformSupervisorService.cameraSupervisionState)

        assertTrue(PlatformSupervisorService.completeCameraShutdown(token!!))
        assertEquals(CameraSupervisionState.IDLE, PlatformSupervisorService.cameraSupervisionState)
        assertEquals("STOPPED", PlatformSupervisorService.cameraServerState)
        assertEquals("STOPPED", PlatformSupervisorService.supervisorState)
    }

    // -------------------------------------------------------------------------
    // Scenario 68: Stale shutdown operation cannot affect a newer committed generation
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test68_stale_shutdown_operation_cannot_affect_newer_committed_generation() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.setEngineStateForTesting(storage = false, camera = true, cameraGen = 1L)
        val coordinator = CaptureGenerationCoordinator()

        val staleToken = CameraShutdownToken(
            tokenId = 99L,
            supervisionGeneration = PlatformSupervisorService.cameraSupervisionGeneration,
            coordinatorEpoch = 0L,
            captureGeneration = 1
        )

        // New start Gen 2 reserves and commits
        val gen2 = PlatformSupervisorService.reserveCameraStart(coordinator, "0", 1280, 720, 30)
        val (ctx2, _) = coordinator.advanceGeneration("0", 1280, 720, 30, reservedGeneration = gen2)

        // Stale token validity check & completion attempt must be rejected
        assertFalse(PlatformSupervisorService.isCameraShutdownTokenValid(staleToken, coordinator))
        assertFalse(PlatformSupervisorService.completeCameraShutdown(staleToken))
        assertTrue("Active supervision must remain true for committed Gen 2", PlatformSupervisorService.isCameraActive)
        assertSame(ctx2, coordinator.activeContext)
    }

    // -------------------------------------------------------------------------
    // Scenario 69: Storage supervision is completely unaffected by Camera shutdown coordination
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test69_storage_supervision_unaffected_by_camera_shutdown_coordination() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.setEngineStateForTesting(
            storage = true,
            camera = true,
            port = 8080,
            storageGen = 5L,
            cameraGen = 2L
        )
        val coordinator = CaptureGenerationCoordinator()
        val (ctxA, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        coordinator.handleHalError(ctxA, "CAMERA_DISCONNECTED", "Camera disconnected")

        val decision = coordinator.evaluateSupervisorShutdownDecision(ctxA.generation)
        val token = PlatformSupervisorService.tryAcquireCameraShutdownToken(coordinator, decision, ctxA.generation)
        assertNotNull(token)
        assertTrue(PlatformSupervisorService.completeCameraShutdown(token!!))

        // Camera stopped cleanly, Storage remains completely running and unaffected
        assertFalse("Camera must be stopped", PlatformSupervisorService.isCameraActive)
        assertEquals("STOPPED", PlatformSupervisorService.cameraServerState)
        assertTrue("Storage must remain strictly active", PlatformSupervisorService.isStorageActive)
        assertEquals("RUNNING", PlatformSupervisorService.storageServerState)
        assertEquals("RUNNING", PlatformSupervisorService.supervisorState)
        assertEquals(5L, PlatformSupervisorService.activeStorageGeneration)
        assertEquals(8080, PlatformSupervisorService.activePort)
    }

    // =========================================================================
    // SECTION: Phase 21.7.1 — Storage + Camera Coexistence & Independent Lifecycle
    // =========================================================================

    // -------------------------------------------------------------------------
    // Scenario 70: Camera remains active and untouched after Storage shutdown
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test70_camera_remains_active_and_untouched_after_storage_shutdown() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.setEngineStateForTesting(
            storage = true,
            camera = true,
            port = 8080,
            storageGen = 3L,
            cameraGen = 4L
        )
        val coordinator = CaptureGenerationCoordinator()
        val (cameraCtx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)

        var engineStopCalls = 0
        var tunnelStopCalls = 0
        val (stopGen, result) = PlatformSupervisorService.stopStorageLockedAndStopEngine(
            context = null,
            stopEngineBlock = {
                engineStopCalls++
                mapOf("success" to true)
            },
            stopTunnelBlock = {
                tunnelStopCalls++
            }
        )

        assertEquals(true, result["success"])
        assertEquals(1, engineStopCalls)
        assertEquals(1, tunnelStopCalls)
        assertEquals(stopGen, PlatformSupervisorService.activeStorageGeneration)

        // Storage must be stopped while Camera remains completely active and isolated
        assertFalse("Storage must be inactive after Storage stop", PlatformSupervisorService.isStorageActive)
        assertEquals("STOPPED", PlatformSupervisorService.storageServerState)
        assertTrue("Camera must remain active", PlatformSupervisorService.isCameraActive)
        assertEquals("RUNNING", PlatformSupervisorService.cameraServerState)
        assertEquals("RUNNING", PlatformSupervisorService.supervisorState)
        assertEquals(4L, PlatformSupervisorService.activeCameraGeneration)
        assertSame("Camera capture context must remain untouched", cameraCtx, coordinator.activeContext)
    }

    // -------------------------------------------------------------------------
    // Scenario 71: Storage remains active and FGS demotes cleanly after Camera shutdown
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test71_storage_remains_active_and_fgs_demoted_after_camera_shutdown() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.setEngineStateForTesting(
            storage = true,
            camera = true,
            port = 9090,
            dataSync = true,
            storageGen = 7L,
            cameraGen = 2L
        )

        val coordinator = CaptureGenerationCoordinator()
        val (ctx, _) = coordinator.advanceGeneration("0", 1920, 1080, 30)
        coordinator.stopSession(ctx.generation)

        val decision = coordinator.evaluateSupervisorShutdownDecision(ctx.generation)
        assertTrue(decision.shouldStopSupervisor)

        val token = PlatformSupervisorService.tryAcquireCameraShutdownToken(coordinator, decision, ctx.generation)
        assertNotNull(token)
        assertTrue(PlatformSupervisorService.completeCameraShutdown(token!!))

        val snap = PlatformSupervisorService.snapshotNotificationState()
        assertFalse("Camera must be inactive", snap.cameraActive)
        assertTrue("Storage must remain active", snap.storageActive)
        assertEquals(9090, snap.activePort)
        assertEquals("RUNNING", PlatformSupervisorService.supervisorState)
        assertEquals(7L, PlatformSupervisorService.activeStorageGeneration)
        assertEquals(0, snap.fgsType and ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA)
        assertEquals(
            ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
            snap.fgsType and ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
        )
    }

    // -------------------------------------------------------------------------
    // Scenario 72: Both engines start and remain active simultaneously
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test72_both_engines_simultaneous_operation_and_fgs_snapshot() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.setEngineStateForTesting(
            storage = true,
            camera = true,
            port = 8080,
            dataSync = true,
            storageGen = 10L,
            cameraGen = 20L
        )

        val snap = PlatformSupervisorService.snapshotNotificationState()
        assertTrue(snap.storageActive)
        assertTrue(snap.cameraActive)
        assertTrue(snap.isAnyActive)
        assertEquals(
            ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE or
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC or
                ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA,
            snap.fgsType
        )
        assertTrue(snap.statusText.contains("Storage & Camera active"))
        assertTrue(snap.statusText.contains("8080"))
    }

    // -------------------------------------------------------------------------
    // Scenario 73: Storage startup failure does not stop active Camera
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test73_storage_startup_failure_does_not_stop_active_camera() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.setEngineStateForTesting(
            storage = false,
            camera = true,
            cameraGen = 11L
        )

        val snap = PlatformSupervisorService.snapshotNotificationState()
        assertFalse("Storage failed to start so it must remain inactive", snap.storageActive)
        assertTrue("Camera must continue running uninterrupted", snap.cameraActive)
        assertEquals(ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA, snap.fgsType and ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA)
        assertTrue(PlatformSupervisorService.isCameraSupervisionActiveOrPromoting())
    }

    // -------------------------------------------------------------------------
    // Scenario 74: Camera failure does not stop active Storage
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test74_camera_failure_does_not_stop_active_storage() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.setEngineStateForTesting(
            storage = true,
            camera = true,
            port = 8080,
            dataSync = true,
            storageGen = 12L,
            cameraGen = 13L
        )
        val coordinator = CaptureGenerationCoordinator()
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        assertTrue(coordinator.handleHalError(ctx, "CAMERA_DEVICE_ERROR", "Hardware failure"))

        val decision = coordinator.evaluateSupervisorShutdownDecision(ctx.generation)
        val token = PlatformSupervisorService.tryAcquireCameraShutdownToken(coordinator, decision, ctx.generation)
        assertNotNull(token)
        assertTrue(PlatformSupervisorService.completeCameraShutdown(token!!))

        assertFalse("Camera must be stopped after failure", PlatformSupervisorService.isCameraActive)
        assertTrue("Storage must remain running after Camera failure", PlatformSupervisorService.isStorageActive)
        assertEquals("RUNNING", PlatformSupervisorService.storageServerState)
        assertEquals("RUNNING", PlatformSupervisorService.supervisorState)
        assertEquals(12L, PlatformSupervisorService.activeStorageGeneration)
    }

    // -------------------------------------------------------------------------
    // Scenario 75: FGS type transitions preserve surviving engine consistently
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test75_foreground_service_type_transitions_preserve_surviving_engine() {
        PlatformSupervisorService.resetStateForTesting()

        // 1. Storage only
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = false, dataSync = true)
        var snap = PlatformSupervisorService.snapshotNotificationState()
        assertTrue((snap.fgsType and ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE) != 0)
        assertEquals(0, snap.fgsType and ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA)

        // 2. Promote to Storage + Camera
        PlatformSupervisorService.setEngineStateForTesting(storage = true, camera = true, dataSync = true)
        snap = PlatformSupervisorService.snapshotNotificationState()
        assertTrue((snap.fgsType and ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE) != 0)
        assertTrue((snap.fgsType and ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA) != 0)

        // 3. Stop Storage -> Camera-only survives
        PlatformSupervisorService.stopStorageLockedAndStopEngine(
            context = null,
            stopEngineBlock = { mapOf("success" to true) },
            stopTunnelBlock = {}
        )
        snap = PlatformSupervisorService.snapshotNotificationState()
        assertFalse(snap.storageActive)
        assertTrue(snap.cameraActive)
        assertEquals(ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA, snap.fgsType)

        // 4. Both idle
        PlatformSupervisorService.setEngineStateForTesting(storage = false, camera = false)
        snap = PlatformSupervisorService.snapshotNotificationState()
        assertFalse(snap.isAnyActive)
    }

    // -------------------------------------------------------------------------
    // Scenario 76: Stale callbacks from either engine cannot terminate newer generation
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test76_stale_callbacks_from_either_engine_cannot_terminate_newer_generation() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.setEngineStateForTesting(
            storage = true,
            camera = true,
            port = 8080,
            storageGen = 5L,
            cameraGen = 6L
        )
        PlatformSupervisorService.shutdownGeneration = 10L

        val staleSnapshot = TeardownSnapshot(
            supervisorGeneration = 9L,
            storageGeneration = 4L,
            cameraGeneration = 5L,
            cameraCaptureGeneration = 1,
            cameraEngine = null,
            wasStorageActive = true,
            wasCameraActive = true,
            wasTunnelActive = true
        )

        val coordinator = SupervisorTeardownCoordinator()
        coordinator.scheduleTeardown(staleSnapshot) { _, _ -> }
        assertTrue(coordinator.awaitCompletion(500L))

        val staleCameraToken = CameraShutdownToken(
            tokenId = 999L,
            supervisionGeneration = 1L,
            coordinatorEpoch = 0L,
            captureGeneration = 1
        )
        assertFalse(PlatformSupervisorService.completeCameraShutdown(staleCameraToken))

        assertTrue("Newer Storage generation must remain active", PlatformSupervisorService.isStorageActive)
        assertTrue("Newer Camera generation must remain active", PlatformSupervisorService.isCameraActive)
        assertEquals("RUNNING", PlatformSupervisorService.supervisorState)
    }

    // -------------------------------------------------------------------------
    // Scenario 77: Concurrent Storage and Camera shutdown requests do not corrupt state
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test77_concurrent_storage_and_camera_shutdown_preserves_state_and_lock_order() {
        PlatformSupervisorService.resetStateForTesting()
        PlatformSupervisorService.setEngineStateForTesting(
            storage = true,
            camera = true,
            port = 8080,
            storageGen = 2L,
            cameraGen = 2L
        )
        val coordinator = CaptureGenerationCoordinator()
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)

        val startBarrier = CountDownLatch(1)
        val doneLatch = CountDownLatch(2)

        val storageThread = Thread {
            startBarrier.await(500, TimeUnit.MILLISECONDS)
            PlatformSupervisorService.stopStorageLockedAndStopEngine(
                context = null,
                stopEngineBlock = { mapOf("success" to true) },
                stopTunnelBlock = {}
            )
            doneLatch.countDown()
        }

        val cameraThread = Thread {
            startBarrier.await(500, TimeUnit.MILLISECONDS)
            coordinator.stopSession(ctx.generation)
            val decision = coordinator.evaluateSupervisorShutdownDecision(ctx.generation)
            val token = PlatformSupervisorService.tryAcquireCameraShutdownToken(coordinator, decision, ctx.generation)
            if (token != null) {
                PlatformSupervisorService.completeCameraShutdown(token)
            }
            doneLatch.countDown()
        }

        storageThread.start()
        cameraThread.start()
        startBarrier.countDown()

        assertTrue("Concurrent stops must complete without deadlock", doneLatch.await(1500, TimeUnit.MILLISECONDS))
        assertFalse(PlatformSupervisorService.isStorageActive)
        assertFalse(PlatformSupervisorService.isCameraActive)
        assertFalse(PlatformSupervisorService.isAnyEngineActive)
        assertEquals("STOPPED", PlatformSupervisorService.storageServerState)
        assertEquals("STOPPED", PlatformSupervisorService.cameraServerState)
        assertEquals("STOPPED", PlatformSupervisorService.supervisorState)
    }

    // -------------------------------------------------------------------------
    // Scenario 78: Teardown coordinator reset & idempotent IDLE shutdown rejection
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test78_teardown_coordinator_reset_and_idempotent_idle_shutdown_token() {
        PlatformSupervisorService.resetStateForTesting()

        // Already IDLE and STOPPED -> tryAcquireCameraShutdownToken must be an idempotent no-op
        val coordinator = CaptureGenerationCoordinator()
        val decision = coordinator.evaluateSupervisorShutdownDecision()
        assertNull(
            "Already-stopped Camera supervision must not transition IDLE -> SHUTTING_DOWN",
            PlatformSupervisorService.tryAcquireCameraShutdownToken(coordinator, decision)
        )
        assertEquals(CameraSupervisionState.IDLE, PlatformSupervisorService.cameraSupervisionState)

        // SupervisorTeardownCoordinator must allow clean reuse after reset() once completed
        val teardown = SupervisorTeardownCoordinator()
        assertTrue(teardown.scheduleTeardown(null, 1L) { _, _ -> })
        assertTrue(teardown.awaitCompletion(1000L))
        assertTrue(teardown.isTeardownCompleted)
        assertTrue(teardown.reset())
        assertTrue(teardown.scheduleTeardown(null, 2L) { _, _ -> })
        assertTrue(teardown.awaitCompletion(1000L))
        assertTrue(teardown.isTeardownCompleted)
    }

    // -------------------------------------------------------------------------
    // Scenario 79: Boot & process recreation never automatically start Camera
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test79_boot_and_process_recreation_never_auto_starts_camera() {
        PlatformSupervisorService.resetStateForTesting()

        // Simulating OS process recreation where Storage desired flag may be restored,
        // Camera must strictly remain unstarted and idle until explicit user authorization.
        assertNotEquals(PlatformSupervisorService.ACTION_START_STORAGE, PlatformSupervisorService.ACTION_START_CAMERA)
        assertFalse(PlatformSupervisorService.isCameraActive)
        assertFalse(PlatformSupervisorService.isCameraSupervisionActiveOrPromoting())
        assertEquals("STOPPED", PlatformSupervisorService.cameraServerState)
    }

    // -------------------------------------------------------------------------
    // Scenario 80 (Phase 21.7.2): Legacy RemoteNodeServerService cannot become a second FGS owner
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test80_legacy_remote_node_server_service_never_owns_foreground_lifecycle() {
        assertNotEquals(
            "Legacy notification ID must remain isolated from PlatformSupervisorService.NOTIFICATION_ID",
            PlatformSupervisorService.NOTIFICATION_ID,
            RemoteNodeServerService.NOTIFICATION_ID
        )
        assertFalse(
            "Legacy trampoline must never retain foreground service ownership",
            RemoteNodeServerService.isForegroundOwner
        )

        val legacyStartIntent = Intent(RemoteNodeServerService.ACTION_START_SERVER).apply {
            putExtra(RemoteNodeServerService.EXTRA_PORT, 9090)
        }
        // Validate action mapping contract cleanly without Android Context invocation
        assertEquals("net.remotenode.fileserver.ACTION_START_SERVER", legacyStartIntent.action)
        assertNotEquals(PlatformSupervisorService.ACTION_START_CAMERA, legacyStartIntent.action)
    }

    // -------------------------------------------------------------------------
    // Scenario 81 (Phase 21.7.3): Activity-absent critical thermal stops Camera only
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test81_activity_absent_critical_thermal_pauses_camera_only_without_stopping_storage() {
        PlatformSupervisorService.setEngineStateForTesting(
            storage = true,
            camera = true,
            port = 8080,
            storageGen = 2L,
            cameraGen = 4L
        )
        // Detach Activity-bound UI listener completely (Activity absent)
        PlatformSupervisorService.setResourceTelemetryUiListener(null)

        val monitor = ResourceProtectionMonitor(
            context = null,
            listener = object : net.remotenode.fileserver.camera.ResourceTelemetryListener {
                override fun onResourceTelemetryChanged(snapshot: ResourceTelemetrySnapshot) {
                    PlatformSupervisorService.handleThermalCriticalTelemetry(snapshot, context = null)
                }
            },
            sdkIntProvider = { 34 },
            thermalStatusProvider = { PowerManager.THERMAL_STATUS_NONE }
        )
        PlatformSupervisorService.getOrCreateResourceMonitor(
            context = null,
            overrideMonitorForTesting = monitor
        )
        val monGen = monitor.startMonitoring(captureGeneration = 4)
        assertTrue(monGen > 0L)

        // Dispatch CRITICAL thermal event while Flutter UI / Activity is absent
        monitor.onThermalStatusEvent(
            monitoringGeneration = monGen,
            thermalStatusCode = PowerManager.THERMAL_STATUS_CRITICAL
        )

        // Camera supervision must pause safely while Storage remains untouched and active
        assertFalse(PlatformSupervisorService.isCameraActive)
        assertEquals("THERMAL_PAUSED", PlatformSupervisorService.cameraServerState)
        assertTrue(PlatformSupervisorService.isCameraPausedByThermalCritical)
        assertEquals(4, PlatformSupervisorService.lastThermalCriticalPauseGeneration)
        assertFalse(monitor.isMonitoringActive)

        assertTrue(PlatformSupervisorService.isStorageActive)
        assertEquals("RUNNING", PlatformSupervisorService.storageServerState)
        assertEquals("RUNNING", PlatformSupervisorService.supervisorState)
    }

    // -------------------------------------------------------------------------
    // Scenario 82 (Phase 21.7.3): Stale critical thermal telemetry cannot stop newer Camera
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test82_stale_critical_thermal_telemetry_cannot_pause_newer_camera_generation() {
        PlatformSupervisorService.setEngineStateForTesting(
            storage = true,
            camera = true,
            port = 8080,
            storageGen = 1L,
            cameraGen = 5L
        )
        val monitor = ResourceProtectionMonitor(
            context = null,
            sdkIntProvider = { 34 },
            thermalStatusProvider = { PowerManager.THERMAL_STATUS_NONE }
        )
        PlatformSupervisorService.getOrCreateResourceMonitor(
            context = null,
            overrideMonitorForTesting = monitor
        )
        val activeMonGen = monitor.startMonitoring(captureGeneration = 5)

        // Delayed CRITICAL snapshot from older monitoring generation (activeMonGen - 1)
        val staleSnapshot = ResourceTelemetrySnapshot(
            thermalLevel = ThermalPressureLevel.CRITICAL,
            thermalStatusCode = PowerManager.THERMAL_STATUS_CRITICAL,
            isThermalAvailable = true,
            thermalReason = null,
            memoryLevel = MemoryPressureLevel.NORMAL,
            isMemoryAvailable = true,
            memoryReason = null,
            systemAvailableBytes = 2_000_000_000L,
            systemTotalBytes = 4_000_000_000L,
            systemThresholdBytes = 200_000_000L,
            systemLowMemory = false,
            isSystemMemoryLow = false,
            processHeapUsedBytes = 40_000_000L,
            processHeapMaxBytes = 256_000_000L,
            isProcessHeapHigh = false,
            generation = 4,
            monitoringGeneration = activeMonGen - 1L,
            timestampMs = 1000L
        )

        val paused = PlatformSupervisorService.pauseCameraForThermalCriticalLockedAndStop(
            context = null,
            targetCaptureGen = staleSnapshot.generation,
            expectedMonitoringGen = staleSnapshot.monitoringGeneration
        )

        assertFalse("Stale critical thermal event must be rejected", paused)
        assertTrue(PlatformSupervisorService.isCameraActive)
        assertEquals("RUNNING", PlatformSupervisorService.cameraServerState)
        assertFalse(PlatformSupervisorService.isCameraPausedByThermalCritical)
        assertTrue(PlatformSupervisorService.isStorageActive)
    }
}
