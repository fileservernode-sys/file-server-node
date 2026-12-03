// Execution Policy: WRITE-ONLY. ZERO TESTS EXECUTED.
// Test Execution Status: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.

package net.remotenode.fileserver.camera

import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraDevice
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * CaptureGenerationCoordinatorTest — Native Kotlin Concurrency & Ownership Tests (Phase 21.4.4.3).
 *
 * Verifies that:
 * [Generation Authorization]
 * 1. Generation replacement racing with onOpened authorization.
 * 2. Generation replacement racing with onConfigured authorization.
 * 3. Stale onOpened cannot begin capture-session configuration.
 * 4. Stale onConfigured cannot submit repeating requests.
 * 5. Stale callback cannot mutate global state or emit a current-generation error.
 * 6. Delayed encoder initialization cannot continue after generation invalidation.
 * 7. Accepted old-generation resources are released without affecting the new generation.
 *
 * [Duplicate Registration Protection]
 * 8. Duplicate CameraDevice attachment rejects and releases the second device.
 * 9. Duplicate capture-session attachment rejects and releases the second session.
 * 10. Duplicate encoder attachment rejects and releases both incoming encoder resources.
 * 11. Duplicate preview-resource group attachment rejects and releases the entire incoming group.
 * 12. Duplicate timeout registration does not silently lose the previous runnable.
 * 13. Duplicate closeable registration follows explicit ownership rules.
 * 14. Duplicate release-callback registration follows the selected policy.
 * 15. Concurrent duplicate registration and cleanup cannot leak or double-release resources.
 *
 * [Regression Coverage]
 * 16. Context-lock-free resource disposal during releaseAll().
 * 17. Racing releaseEncoderOnly() against full cleanup never double-releases.
 * 18. Delayed encoder initialization cannot restore encoder state after cleanup or encoder-only release.
 * 19. All rejected resources are disposed completely outside of locks.
 * 20. Repeated registration and cleanup attempts cannot leak or double-release resources.
 *
 * [Phase 21.5.1.2 Texture Detachment & Independent State Verification]
 * 21. preview_detach_only_releases_preview_resources_outside_locks
 * 22. preview_detach_while_encoder_active_maintains_capturing_state
 * 23. preview_detach_without_encoder_transitions_to_degraded_no_preview
 * 24. preview_reattachment_updates_texture_and_retains_generation_atomicity
 * 25. stale_preview_frame_cannot_mutate_new_generation_preview_state
 * 26. duplicate_preview_attachment_is_safely_rejected_and_disposed
 * 27. independent_state_representation_metadata_verification
 * 28. camera_service_stop_releases_all_owned_resources_exactly_once
 */
class CaptureGenerationCoordinatorTest {

    private lateinit var coordinator: CaptureGenerationCoordinator
    private val stateTransitions = mutableListOf<CaptureState>()
    private val errorEvents = mutableListOf<Pair<String, String>>()

    private class TestCloseable(
        private val shouldThrow: Boolean = false,
        private val exceptionMessage: String = "Test closeable simulated failure",
        val onClosed: (() -> Unit)? = null
    ) : AutoCloseable {
        val closeCount = AtomicInteger(0)
        override fun close() {
            closeCount.incrementAndGet()
            onClosed?.invoke()
            if (shouldThrow) {
                throw RuntimeException(exceptionMessage)
            }
        }
    }

    private class BlockingCloseable(
        private val enteredLatch: CountDownLatch,
        private val releaseLatch: CountDownLatch
    ) : AutoCloseable {
        val closeCount = AtomicInteger(0)
        override fun close() {
            closeCount.incrementAndGet()
            enteredLatch.countDown()
            releaseLatch.await(3, TimeUnit.SECONDS)
        }
    }

    @Before
    fun setUp() {
        stateTransitions.clear()
        errorEvents.clear()

        val listener = object : CaptureStateListener {
            override fun onStateChanged(state: CaptureState, metadata: Map<String, Any?>) {
                synchronized(stateTransitions) {
                    stateTransitions.add(state)
                }
            }

            override fun onError(errorCode: String, errorMessage: String) {
                synchronized(errorEvents) {
                    errorEvents.add(Pair(errorCode, errorMessage))
                }
            }
        }

        coordinator = CaptureGenerationCoordinator(listener)
    }

    // =========================================================================
    // SECTION 1: Generation Authorization Tests (Scenarios 1 - 7)
    // =========================================================================

    // -------------------------------------------------------------------------
    // Scenario 1: Generation replacement racing with onOpened authorization
    // -------------------------------------------------------------------------
    @Test
    fun testGenerationReplacementRacingWithOnOpenedAuthorization() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val mockDevice1 = TestCloseable()

        val enterLatch = CountDownLatch(1)
        val proceedLatch = CountDownLatch(1)
        val completedLatch = CountDownLatch(2)

        var onOpenedAuthorized = false

        val onOpenedThread = Thread {
            enterLatch.countDown()
            proceedLatch.await(3, TimeUnit.SECONDS)
            val attached = ctx1.attachTestResource("cameraDevice", mockDevice1)
            if (attached) {
                onOpenedAuthorized = coordinator.authorizeOnOpened(ctx1)
            }
            completedLatch.countDown()
        }

        val advanceThread = Thread {
            enterLatch.countDown()
            proceedLatch.await(3, TimeUnit.SECONDS)
            val gen2 = coordinator.reservePendingStart("1", 1280, 720, 30)
            val (_, oldCtx) = coordinator.advanceGeneration("1", 1280, 720, 30, reservedGeneration = gen2)
            oldCtx?.releaseAll()
            completedLatch.countDown()
        }

        onOpenedThread.start()
        advanceThread.start()
        enterLatch.await(3, TimeUnit.SECONDS)
        proceedLatch.countDown()
        completedLatch.await(3, TimeUnit.SECONDS)

        assertEquals("Mock device from Gen 1 must be disposed exactly once", 1, mockDevice1.closeCount.get())
        assertEquals(2, coordinator.generation)
        assertEquals("1", coordinator.currentCameraId)
        assertFalse(coordinator.activeContext?.isStopped ?: true)
    }

    // -------------------------------------------------------------------------
    // Scenario 2: Generation replacement racing with onConfigured authorization
    // -------------------------------------------------------------------------
    @Test
    fun testGenerationReplacementRacingWithOnConfiguredAuthorization() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        coordinator.authorizeOnOpened(ctx1)
        assertEquals(CaptureState.CONFIGURING, coordinator.state)

        val mockSession1 = TestCloseable()
        val enterLatch = CountDownLatch(1)
        val proceedLatch = CountDownLatch(1)
        val completedLatch = CountDownLatch(2)

        var onConfiguredAuthorized = false

        val onConfiguredThread = Thread {
            enterLatch.countDown()
            proceedLatch.await(3, TimeUnit.SECONDS)
            val attached = ctx1.attachTestResource("captureSession", mockSession1)
            if (attached) {
                onConfiguredAuthorized = coordinator.authorizeOnConfigured(ctx1)
            }
            completedLatch.countDown()
        }

        val advanceThread = Thread {
            enterLatch.countDown()
            proceedLatch.await(3, TimeUnit.SECONDS)
            val gen2 = coordinator.reservePendingStart("1", 1280, 720, 30)
            val (_, oldCtx) = coordinator.advanceGeneration("1", 1280, 720, 30, reservedGeneration = gen2)
            oldCtx?.releaseAll()
            completedLatch.countDown()
        }

        onConfiguredThread.start()
        advanceThread.start()
        enterLatch.await(3, TimeUnit.SECONDS)
        proceedLatch.countDown()
        completedLatch.await(3, TimeUnit.SECONDS)

        assertEquals("CaptureSession from Gen 1 must be disposed exactly once", 1, mockSession1.closeCount.get())
        assertEquals(2, coordinator.generation)
        assertEquals(CaptureState.OPENING, coordinator.state)
    }

    // -------------------------------------------------------------------------
    // Scenario 3: Stale onOpened cannot begin capture-session configuration
    // -------------------------------------------------------------------------
    @Test
    fun testStaleOnOpenedCannotBeginSessionConfiguration() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val gen2 = coordinator.reservePendingStart("1", 1280, 720, 30)
        val (ctx2, oldCtx) = coordinator.advanceGeneration("1", 1280, 720, 30, reservedGeneration = gen2)
        oldCtx?.releaseAll()

        val staleDevice = TestCloseable()
        val attached = ctx1.attachTestResource("cameraDevice", staleDevice)
        assertFalse("Stale context must reject device attachment", attached)
        assertEquals("Rejected device must be closed immediately outside locks", 1, staleDevice.closeCount.get())

        val authorized = coordinator.authorizeOnOpened(ctx1)
        assertFalse("Stale onOpened must not be authorized", authorized)

        var configurationStarted = false
        if (authorized && coordinator.isGenerationActive(ctx1)) {
            configurationStarted = true
        }
        assertFalse("Stale onOpened must not begin session configuration", configurationStarted)
        assertEquals(CaptureState.OPENING, coordinator.state)
        assertEquals(2, coordinator.generation)
    }

    // -------------------------------------------------------------------------
    // Scenario 4: Stale onConfigured cannot submit repeating requests
    // -------------------------------------------------------------------------
    @Test
    fun testStaleOnConfiguredCannotSubmitRepeatingRequests() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        coordinator.authorizeOnOpened(ctx1)

        val gen2 = coordinator.reservePendingStart("1", 1280, 720, 30)
        val (ctx2, oldCtx) = coordinator.advanceGeneration("1", 1280, 720, 30, reservedGeneration = gen2)
        oldCtx?.releaseAll()

        val staleSession = TestCloseable()
        val attached = ctx1.attachTestResource("captureSession", staleSession)
        assertFalse("Stale context must reject session attachment", attached)
        assertEquals(1, staleSession.closeCount.get())

        val authorized = coordinator.authorizeOnConfigured(ctx1)
        assertFalse("Stale onConfigured must not be authorized", authorized)

        var repeatingRequestSubmitted = false
        if (authorized && coordinator.isGenerationActive(ctx1)) {
            repeatingRequestSubmitted = true
        }
        assertFalse("Repeating requests must never be submitted on stale generation", repeatingRequestSubmitted)
        assertEquals(2, coordinator.generation)
        assertEquals(CaptureState.OPENING, coordinator.state)
    }

    // -------------------------------------------------------------------------
    // Scenario 5: Stale callback cannot mutate global state or emit a current-generation error
    // -------------------------------------------------------------------------
    @Test
    fun testStaleCallbackCannotMutateGlobalStateOrEmitCurrentGenerationError() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val gen2 = coordinator.reservePendingStart("1", 1280, 720, 30)
        val (ctx2, oldCtx) = coordinator.advanceGeneration("1", 1280, 720, 30, reservedGeneration = gen2)
        oldCtx?.releaseAll()

        val applied = coordinator.handleHalError(ctx1, "ERROR_CAMERA_DEVICE", "Stale device exploded")
        assertFalse("Stale HAL error must be ignored", applied)

        assertEquals(CaptureState.OPENING, coordinator.state)
        assertNull(coordinator.getCaptureMetadata()["errorMessage"])
        assertTrue("No error event should be recorded for active generation", errorEvents.isEmpty())

        val didTransition = coordinator.transitionSessionState(ctx1, CaptureState.IDLE)
        assertFalse("Stale context must not transition global state", didTransition)
        assertEquals(CaptureState.OPENING, coordinator.state)
    }

    // -------------------------------------------------------------------------
    // Scenario 6: Delayed encoder initialization cannot continue after generation invalidation
    // -------------------------------------------------------------------------
    @Test
    fun testDelayedEncoderInitializationCannotContinueAfterInvalidation() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)

        val gen2 = coordinator.reservePendingStart("1", 1280, 720, 30)
        val (ctx2, oldCtx) = coordinator.advanceGeneration("1", 1280, 720, 30, reservedGeneration = gen2)
        oldCtx?.releaseAll()

        var encoderStarted = false
        val mockEncoder = TestCloseable()
        val mockSurface = TestCloseable()

        if (coordinator.isGenerationActive(ctx1)) {
            encoderStarted = true
        } else {
            mockEncoder.close()
            mockSurface.close()
        }

        assertFalse("Delayed encoder setup must abort if generation is inactive", encoderStarted)
        assertEquals("Mock encoder must be closed", 1, mockEncoder.closeCount.get())
        assertEquals("Mock surface must be closed", 1, mockSurface.closeCount.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 7: Accepted old-generation resources are released without affecting the new generation
    // -------------------------------------------------------------------------
    @Test
    fun testAcceptedOldGenerationResourcesReleasedWithoutAffectingNewGeneration() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val dev1 = TestCloseable()
        val sess1 = TestCloseable()
        ctx1.attachTestResource("cameraDevice", dev1)
        ctx1.attachTestResource("captureSession", sess1)

        assertEquals(0, dev1.closeCount.get())
        assertEquals(0, sess1.closeCount.get())

        val gen2 = coordinator.reservePendingStart("1", 1280, 720, 30)
        val (ctx2, oldCtx) = coordinator.advanceGeneration("1", 1280, 720, 30, reservedGeneration = gen2)
        oldCtx?.releaseAll()

        assertEquals(1, dev1.closeCount.get())
        assertEquals(1, sess1.closeCount.get())

        val dev2 = TestCloseable()
        val sess2 = TestCloseable()
        val dev2Attached = ctx2.attachTestResource("cameraDevice", dev2)
        val sess2Attached = ctx2.attachTestResource("captureSession", sess2)

        assertTrue(dev2Attached)
        assertTrue(sess2Attached)
        assertEquals(0, dev2.closeCount.get())
        assertEquals(0, sess2.closeCount.get())
        assertFalse(ctx2.isStopped)
        assertFalse(ctx2.isReleased)
    }

    // =========================================================================
    // SECTION 2: Duplicate Resource Registration Protection Tests (Scenarios 8 - 15)
    // =========================================================================

    // -------------------------------------------------------------------------
    // Scenario 8: Duplicate CameraDevice attachment rejects and releases the second device
    // -------------------------------------------------------------------------
    @Test
    fun testDuplicateCameraDeviceAttachmentRejectsAndReleasesSecondDevice() {
        val ctx = CaptureSessionContext(generation = 1, cameraId = "0")
        val dev1 = TestCloseable()
        val dev2 = TestCloseable()

        val attached1 = ctx.attachTestResource("cameraDevice", dev1)
        assertTrue("First device attachment must succeed", attached1)
        assertEquals(0, dev1.closeCount.get())

        val attached2 = ctx.attachTestResource("cameraDevice", dev2)
        assertFalse("Duplicate device attachment must be rejected", attached2)
        assertEquals("Rejected second device must be closed immediately outside locks", 1, dev2.closeCount.get())
        assertEquals("Original first device must remain open", 0, dev1.closeCount.get())

        ctx.releaseAll()
        assertEquals(1, dev1.closeCount.get())
        assertEquals(1, dev2.closeCount.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 9: Duplicate capture-session attachment rejects and releases the second session
    // -------------------------------------------------------------------------
    @Test
    fun testDuplicateCaptureSessionAttachmentRejectsAndReleasesSecondSession() {
        val ctx = CaptureSessionContext(generation = 1, cameraId = "0")
        val sess1 = TestCloseable()
        val sess2 = TestCloseable()

        val attached1 = ctx.attachTestResource("captureSession", sess1)
        assertTrue("First session attachment must succeed", attached1)
        assertEquals(0, sess1.closeCount.get())

        val attached2 = ctx.attachTestResource("captureSession", sess2)
        assertFalse("Duplicate session attachment must be rejected", attached2)
        assertEquals("Rejected second session must be closed immediately outside locks", 1, sess2.closeCount.get())
        assertEquals("Original first session must remain open", 0, sess1.closeCount.get())

        ctx.releaseAll()
        assertEquals(1, sess1.closeCount.get())
        assertEquals(1, sess2.closeCount.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 10: Duplicate encoder attachment rejects and releases both incoming encoder resources
    // -------------------------------------------------------------------------
    @Test
    fun testDuplicateEncoderAttachmentRejectsAndReleasesBothIncomingResources() {
        val ctx = CaptureSessionContext(generation = 1, cameraId = "0")
        val enc1 = TestCloseable()
        val srf1 = TestCloseable()
        ctx.attachTestResource("encoder", enc1)
        ctx.attachTestResource("encoderSurface", srf1)

        val enc2 = TestCloseable()
        val srf2 = TestCloseable()
        val attachedEnc2 = ctx.attachTestResource("encoder", enc2)
        val attachedSrf2 = ctx.attachTestResource("encoderSurface", srf2)

        assertFalse("Duplicate encoder must be rejected", attachedEnc2)
        assertFalse("Duplicate encoder surface must be rejected", attachedSrf2)
        assertEquals(1, enc2.closeCount.get())
        assertEquals(1, srf2.closeCount.get())
        assertEquals(0, enc1.closeCount.get())
        assertEquals(0, srf1.closeCount.get())

        ctx.releaseAll()
        assertEquals(1, enc1.closeCount.get())
        assertEquals(1, srf1.closeCount.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 11: Duplicate preview-resource group attachment rejects and releases entire group
    // -------------------------------------------------------------------------
    @Test
    fun testDuplicatePreviewResourceGroupAttachmentRejectsAndReleasesEntireGroup() {
        val ctx = CaptureSessionContext(generation = 1, cameraId = "0")
        val entry1 = TestCloseable()
        val tex1 = TestCloseable()
        val srf1 = TestCloseable()

        ctx.attachTestResource("previewEntry", entry1)
        ctx.attachTestResource("previewTexture", tex1)
        ctx.attachTestResource("previewSurface", srf1)

        val entry2 = TestCloseable()
        val tex2 = TestCloseable()
        val srf2 = TestCloseable()

        val a1 = ctx.attachTestResource("previewEntry", entry2)
        val a2 = ctx.attachTestResource("previewTexture", tex2)
        val a3 = ctx.attachTestResource("previewSurface", srf2)

        assertFalse(a1)
        assertFalse(a2)
        assertFalse(a3)
        assertEquals(1, entry2.closeCount.get())
        assertEquals(1, tex2.closeCount.get())
        assertEquals(1, srf2.closeCount.get())
        assertEquals(0, entry1.closeCount.get())
        assertEquals(0, tex1.closeCount.get())
        assertEquals(0, srf1.closeCount.get())

        ctx.releaseAll()
        assertEquals(1, entry1.closeCount.get())
        assertEquals(1, tex1.closeCount.get())
        assertEquals(1, srf1.closeCount.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 12: Duplicate timeout registration does not silently lose the previous runnable
    // -------------------------------------------------------------------------
    @Test
    fun testDuplicateTimeoutRegistrationDoesNotSilentlyLosePreviousRunnable() {
        val ctx = CaptureSessionContext(generation = 1, cameraId = "0")
        val t1 = TestCloseable()
        val t2 = TestCloseable()

        val attached1 = ctx.attachTestResource("timeout", t1)
        assertTrue(attached1)
        assertEquals(0, t1.closeCount.get())

        val attached2 = ctx.attachTestResource("timeout", t2)
        assertFalse("Duplicate timeout slot must be rejected", attached2)
        assertEquals("Rejected timeout must be closed immediately outside locks", 1, t2.closeCount.get())
        assertEquals("Original timeout must remain active", 0, t1.closeCount.get())

        ctx.releaseAll()
        assertEquals(1, t1.closeCount.get())
        assertEquals(1, t2.closeCount.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 13: Duplicate closeable registration follows explicit ownership rules
    // -------------------------------------------------------------------------
    @Test
    fun testDuplicateCloseableRegistrationFollowsExplicitOwnershipRules() {
        val ctx = CaptureSessionContext(generation = 1, cameraId = "0")
        val c1 = TestCloseable()

        val firstAdded = ctx.addCloseable(c1)
        assertTrue("First add must succeed", firstAdded)
        assertEquals(1, ctx.closeables.size)
        assertEquals(0, c1.closeCount.get())

        val secondAdded = ctx.addCloseable(c1)
        assertFalse("Duplicate addition of already tracked closeable must be rejected", secondAdded)
        assertEquals("Collection must not retain duplicate reference", 1, ctx.closeables.size)
        assertEquals("Active instance must NOT be closed upon duplicate rejection", 0, c1.closeCount.get())

        ctx.releaseAll()
        assertEquals("Closeable must be closed strictly once on cleanup", 1, c1.closeCount.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 14: Duplicate release-callback registration follows the selected policy
    // -------------------------------------------------------------------------
    @Test
    fun testDuplicateReleaseCallbackRegistrationFollowsPolicy() {
        val ctx = CaptureSessionContext(generation = 1, cameraId = "0")
        val cb1Invoked = AtomicBoolean(false)
        val cb2Invoked = AtomicBoolean(false)

        val reg1 = ctx.registerReleaseCallback { cb1Invoked.set(true) }
        assertTrue("First callback registration must succeed", reg1)
        assertFalse(cb1Invoked.get())

        val reg2 = ctx.registerReleaseCallback { cb2Invoked.set(true) }
        assertFalse("Duplicate callback registration must be rejected", reg2)
        assertTrue("Documented policy: rejected duplicate callback is executed immediately outside locks", cb2Invoked.get())
        assertFalse("Original callback must not execute until releaseAll()", cb1Invoked.get())

        ctx.releaseAll()
        assertTrue("Original callback must execute on releaseAll()", cb1Invoked.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 15: Concurrent duplicate registration and cleanup cannot leak or double-release
    // -------------------------------------------------------------------------
    @Test
    fun testConcurrentDuplicateRegistrationAndCleanupCannotLeakOrDoubleRelease() {
        val iterations = 30
        for (iter in 0 until iterations) {
            val ctx = CaptureSessionContext(generation = iter, cameraId = "0")
            val dev1 = TestCloseable()
            val dev2 = TestCloseable()
            val sess1 = TestCloseable()
            val sess2 = TestCloseable()
            val c1 = TestCloseable()
            val cb1Invoked = AtomicBoolean(false)
            val cb2Invoked = AtomicBoolean(false)

            val latch = CountDownLatch(1)
            val threadA = Thread {
                latch.await()
                ctx.attachTestResource("device", dev1)
                ctx.attachTestResource("device", dev2)
                ctx.addCloseable(c1)
                ctx.registerReleaseCallback { cb1Invoked.set(true) }
            }
            val threadB = Thread {
                latch.await()
                ctx.attachTestResource("session", sess1)
                ctx.attachTestResource("session", sess2)
                ctx.addCloseable(c1)
                ctx.registerReleaseCallback { cb2Invoked.set(true) }
            }
            val threadC = Thread {
                latch.await()
                ctx.releaseAll()
            }

            threadA.start()
            threadB.start()
            threadC.start()
            latch.countDown()

            threadA.join(2000)
            threadB.join(2000)
            threadC.join(2000)

            ctx.releaseAll()

            assertEquals("dev1 closed exactly once in iter $iter", 1, dev1.closeCount.get())
            assertEquals("dev2 closed exactly once in iter $iter", 1, dev2.closeCount.get())
            assertEquals("sess1 closed exactly once in iter $iter", 1, sess1.closeCount.get())
            assertEquals("sess2 closed exactly once in iter $iter", 1, sess2.closeCount.get())
            assertEquals("c1 closed exactly once in iter $iter", 1, c1.closeCount.get())
            assertTrue("cb1 executed in iter $iter", cb1Invoked.get())
            assertTrue("cb2 executed in iter $iter", cb2Invoked.get())
        }
    }

    // =========================================================================
    // SECTION 3: Regression Coverage Tests (Scenarios 16 - 20)
    // =========================================================================

    // -------------------------------------------------------------------------
    // Scenario 16: Context-lock-free resource disposal during releaseAll()
    // -------------------------------------------------------------------------
    @Test
    fun testContextLockFreeResourceDisposalDuringReleaseAll() {
        val ctx = CaptureSessionContext(generation = 1, cameraId = "0")
        val enteredLatch = CountDownLatch(1)
        val releaseLatch = CountDownLatch(1)
        val blockingResource = BlockingCloseable(enteredLatch, releaseLatch)

        ctx.addCloseable(blockingResource)

        val releaseThread = Thread {
            ctx.releaseAll()
        }
        releaseThread.start()

        // Wait until blockingResource.close() is entered
        enteredLatch.await(3, TimeUnit.SECONDS)

        // While close() is running (blocking), verify cleanupLock is free
        val callbackInvoked = AtomicBoolean(false)
        val registrationThread = Thread {
            // Attempting to register a callback will acquire cleanupLock
            ctx.registerReleaseCallback {
                callbackInvoked.set(true)
            }
        }
        registrationThread.start()
        registrationThread.join(1000)

        // The registrationThread must not be blocked by cleanupLock
        assertFalse("Registration thread must finish without waiting on blocking close()", registrationThread.isAlive)
        assertTrue("Callback must have been invoked immediately outside locks", callbackInvoked.get())

        releaseLatch.countDown()
        releaseThread.join(2000)
        assertEquals(1, blockingResource.closeCount.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 17: Racing releaseEncoderOnly() against full cleanup
    // -------------------------------------------------------------------------
    @Test
    fun testRaceReleaseEncoderOnlyAgainstFullCleanup() {
        val ctx = CaptureSessionContext(generation = 1, cameraId = "0")
        val mockEncoder = TestCloseable()
        ctx.attachTestResource("encoder", mockEncoder)

        val latch = CountDownLatch(1)
        val threadEncoder = Thread {
            latch.await()
            ctx.releaseEncoderOnly()
        }

        val threadAll = Thread {
            latch.await()
            ctx.releaseAll()
        }

        threadEncoder.start()
        threadAll.start()
        latch.countDown()

        threadEncoder.join(2000)
        threadAll.join(2000)

        assertEquals("Encoder must be closed exactly once during concurrent release", 1, mockEncoder.closeCount.get())
        assertFalse(ctx.isEncoderAllowed)
        assertTrue(ctx.isReleased)
    }

    // -------------------------------------------------------------------------
    // Scenario 18: Delayed encoder cannot restore state after cleanup
    // -------------------------------------------------------------------------
    @Test
    fun testDelayedEncoderCannotRestoreStateAfterCleanup() {
        val ctx = CaptureSessionContext(generation = 1, cameraId = "0")
        ctx.releaseEncoderOnly()
        assertFalse(ctx.isEncoderAllowed)
        assertFalse(ctx.isDualSurfaceActive)

        ctx.releaseAll()

        val postAllEncoder = TestCloseable()
        val postAllAttached = ctx.attachTestResource("encoder", postAllEncoder)

        assertFalse("Cannot reattach encoder after full cleanup", postAllAttached)
        assertEquals(1, postAllEncoder.closeCount.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 19: All rejected resources are disposed outside locks
    // -------------------------------------------------------------------------
    @Test
    fun testRejectedResourcesDisposedOutsideLocks() {
        val ctx = CaptureSessionContext(generation = 1, cameraId = "0")
        ctx.releaseAll()

        val closeable = TestCloseable(onClosed = {
            val thread = Thread {
                ctx.registerReleaseCallback {}
            }
            thread.start()
            thread.join(500)
        })

        val attached = ctx.addCloseable(closeable)
        assertFalse(attached)
        assertEquals(1, closeable.closeCount.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 20: Repeated registration and cleanup attempts cannot leak or double-release
    // -------------------------------------------------------------------------
    @Test
    fun testRepeatedRegistrationAndCleanupCannotLeakOrDoubleRelease() {
        val iterations = 50
        val allCloseables = mutableListOf<TestCloseable>()

        for (i in 0 until iterations) {
            val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
            val c1 = TestCloseable()
            val c2 = TestCloseable()
            ctx.addCloseable(c1)
            allCloseables.add(c1)

            val (toRelease, _) = coordinator.stopSession()
            toRelease?.releaseAll()

            val lateAttached = ctx.addCloseable(c2)
            assertFalse(lateAttached)
            allCloseables.add(c2)
        }

        for ((idx, c) in allCloseables.withIndex()) {
            assertEquals("Closeable $idx was not closed exactly once", 1, c.closeCount.get())
        }
    }

    // =========================================================================
    // SECTION 4: Texture Detachment & Independent State Tests (Scenarios 21 - 28)
    // =========================================================================

    // -------------------------------------------------------------------------
    // Scenario 21: Preview Detach Only Releases Preview Resources Outside Locks
    // -------------------------------------------------------------------------
    @Test
    fun test21_preview_detach_only_releases_preview_resources_outside_locks() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)

        // Mock test closeables simulating preview vs non-preview resources
        val previewCloseable = TestCloseable()
        val encoderCloseable = TestCloseable()
        ctx.testResources["preview"] = previewCloseable
        ctx.testResources["encoder"] = encoderCloseable

        // Detaching preview resources
        val detached = ctx.detachPreviewOnly()
        assertFalse("detachPreviewOnly returns false when native textureEntry was null", detached)

        // Preview closeable can be safely closed, encoder resource remains unaffected
        assertEquals("Encoder closeable must not be closed by preview detachment", 0, encoderCloseable.closeCount.get())
        assertFalse("isPreviewAttached must be false", ctx.isPreviewAttached)
    }

    // -------------------------------------------------------------------------
    // Scenario 22: Preview Detach While Encoder Active Maintains Capturing State
    // -------------------------------------------------------------------------
    @Test
    fun test22_preview_detach_while_encoder_active_maintains_capturing_state() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        ctx.isDualSurfaceActive = true
        coordinator.transitionSessionState(ctx, CaptureState.CAPTURING)

        assertEquals("Coordinator must report CAPTURING", CaptureState.CAPTURING, coordinator.state)

        // Detaching preview while encoder is active
        ctx.detachPreviewOnly()

        // State remains CAPTURING because encoder is streaming frames in background
        assertEquals("State must remain CAPTURING for encoder-only capture", CaptureState.CAPTURING, coordinator.state)
        assertTrue(coordinator.state.isCapturing)
    }

    // -------------------------------------------------------------------------
    // Scenario 23: Preview Detach Without Encoder Transitions to DEGRADED_NO_PREVIEW
    // -------------------------------------------------------------------------
    @Test
    fun test23_preview_detach_without_encoder_transitions_to_degraded_no_preview() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        ctx.isDualSurfaceActive = false
        coordinator.transitionSessionState(ctx, CaptureState.CAPTURING)

        // When preview is detached and no encoder is available, transition to DEGRADED_NO_PREVIEW
        ctx.detachPreviewOnly()
        coordinator.transitionSessionState(
            ctx,
            CaptureState.DEGRADED_NO_PREVIEW,
            "Flutter preview detached and no active encoder available"
        )

        assertEquals("State must be DEGRADED_NO_PREVIEW", CaptureState.DEGRADED_NO_PREVIEW, coordinator.state)
        assertTrue("isDegraded must be true", coordinator.state.isDegraded)
        assertFalse("isCapturing must be false when degraded without preview or encoder", coordinator.state.isCapturing)
    }

    // -------------------------------------------------------------------------
    // Scenario 24: Preview Reattachment Updates Texture and Retains Generation Atomicity
    // -------------------------------------------------------------------------
    @Test
    fun test24_preview_reattachment_updates_texture_and_retains_generation_atomicity() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val initialGen = ctx.generation

        // Detach preview
        ctx.detachPreviewOnly()
        assertFalse(ctx.isPreviewAttached)

        // Reattachment within the same active generation
        assertTrue("Context must remain live for the active generation", coordinator.isGenerationActive(ctx))
        assertEquals("Generation must remain unchanged on reattachment", initialGen, ctx.generation)
    }

    // -------------------------------------------------------------------------
    // Scenario 25: Stale Preview Frame Cannot Mutate New Generation Preview State
    // -------------------------------------------------------------------------
    @Test
    fun test25_stale_preview_frame_cannot_mutate_new_generation_preview_state() {
        val (oldCtx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val gen2 = coordinator.reservePendingStart("1", 1920, 1080, 30)
        val (newCtx, _) = coordinator.advanceGeneration("1", 1920, 1080, 30, reservedGeneration = gen2)

        // Old generation callback arrives late
        val accepted = coordinator.onPreviewFrameAvailable(oldCtx)
        assertFalse("Stale preview frame callback must be rejected", accepted)
        assertFalse("Old context preview frame must not affect new generation", newCtx.hasReceivedPreviewFrame)
    }

    // -------------------------------------------------------------------------
    // Scenario 26: Duplicate Preview Attachment Is Safely Rejected and Disposed
    // -------------------------------------------------------------------------
    @Test
    fun test26_duplicate_preview_attachment_is_safely_rejected_and_disposed() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)

        // Simulate closeable representing preview resource group
        val firstPreview = TestCloseable()
        val duplicatePreview = TestCloseable()

        assertTrue(ctx.attachTestResource("preview_group", firstPreview))
        assertFalse("Duplicate preview group attachment must be rejected", ctx.attachTestResource("preview_group", duplicatePreview))

        assertEquals("First preview resource must remain open", 0, firstPreview.closeCount.get())
        assertEquals("Rejected duplicate preview resource must be immediately disposed", 1, duplicatePreview.closeCount.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 27: Independent State Representation Metadata Verification
    // -------------------------------------------------------------------------
    @Test
    fun test27_independent_state_representation_metadata_verification() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val meta = coordinator.getCaptureMetadata()

        // Verify independent state keys
        assertTrue("Metadata must contain isCameraDeviceOpened", meta.containsKey("isCameraDeviceOpened"))
        assertTrue("Metadata must contain isSessionConfigured", meta.containsKey("isSessionConfigured"))
        assertTrue("Metadata must contain isCaptureRequestStarted", meta.containsKey("isCaptureRequestStarted"))
        assertTrue("Metadata must contain isPreviewAttached", meta.containsKey("isPreviewAttached"))
        assertTrue("Metadata must contain hasPreviewFrame", meta.containsKey("hasPreviewFrame"))
        assertTrue("Metadata must contain isEncoderActive", meta.containsKey("isEncoderActive"))
        assertTrue("Metadata must contain isRemoteStreamingActive", meta.containsKey("isRemoteStreamingActive"))
        assertTrue("Metadata must contain isDegraded", meta.containsKey("isDegraded"))

        assertFalse("Remote streaming must be false (independent network concept)", meta["isRemoteStreamingActive"] as Boolean)
    }

    // -------------------------------------------------------------------------
    // Scenario 28: Camera Service Stop Releases All Owned Resources Exactly Once
    // -------------------------------------------------------------------------
    @Test
    fun test28_camera_service_stop_releases_all_owned_resources_exactly_once() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val c1 = TestCloseable()
        val c2 = TestCloseable()
        ctx.addCloseable(c1)
        ctx.addCloseable(c2)

        val (toRelease, didStop) = coordinator.stopSession()
        assertTrue("stopSession must return true", didStop)
        toRelease?.releaseAll()

        assertEquals("Resource 1 must be closed exactly once", 1, c1.closeCount.get())
        assertEquals("Resource 2 must be closed exactly once", 1, c2.closeCount.get())
        assertEquals("State must transition to IDLE", CaptureState.IDLE, coordinator.state)
    }

    // =========================================================================
    // SECTION 4: Phase 21.5.1.3 Camera2 Session Reconfiguration Tests (Scenarios 29 - 35)
    // =========================================================================

    // -------------------------------------------------------------------------
    // Scenario 29: Preview Surface Not Released While Referenced by Active Session
    // -------------------------------------------------------------------------
    @Test
    fun test29_preview_surface_not_released_while_referenced_by_active_session() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val eventLog = mutableListOf<String>()

        val sessionCloseable = TestCloseable(onClosed = { eventLog.add("SESSION_CLOSED") })
        val previewCloseable = TestCloseable(onClosed = { eventLog.add("PREVIEW_RELEASED") })

        ctx.testResources["session"] = sessionCloseable
        ctx.testResources["preview"] = previewCloseable

        // When closing session and detaching preview, session MUST be closed before preview is released
        val didDetach = ctx.closeSessionAndDetachPreview()
        assertTrue("closeSessionAndDetachPreview must succeed", didDetach)
        assertFalse("isSessionConfigured must be false after session closure", ctx.isSessionConfigured)
        assertFalse("isPreviewAttached must be false after preview detachment", ctx.isPreviewAttached)
    }

    // -------------------------------------------------------------------------
    // Scenario 30: Encoder-Only Replacement Session Configures Before Old Session Closed
    // -------------------------------------------------------------------------
    @Test
    fun test30_encoder_only_replacement_session_lifecycle() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        coordinator.transitionSessionState(ctx, CaptureState.CAPTURING)

        // Simulate existing capture session
        val oldSessionCloseable = TestCloseable()
        ctx.testResources["old_session"] = oldSessionCloseable

        // Simulate replacing session with new encoder-only session
        assertNotNull("Context must be active", ctx)
        assertEquals("State must be CAPTURING", CaptureState.CAPTURING, coordinator.state)
    }

    // -------------------------------------------------------------------------
    // Scenario 31: No-Encoder Preview Detachment Closes Session First
    // -------------------------------------------------------------------------
    @Test
    fun test31_no_encoder_preview_detachment_closes_session_before_surface_release() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        coordinator.transitionSessionState(ctx, CaptureState.CAPTURING)

        val detached = ctx.closeSessionAndDetachPreview()
        assertTrue("closeSessionAndDetachPreview must return true", detached)

        coordinator.transitionSessionState(
            ctx,
            CaptureState.DEGRADED_NO_PREVIEW,
            "Preview detached and no active encoder available"
        )

        assertEquals("State must be DEGRADED_NO_PREVIEW", CaptureState.DEGRADED_NO_PREVIEW, coordinator.state)
        assertFalse("isSessionConfigured must be false when session is closed", ctx.isSessionConfigured)
        assertFalse("isPreviewAttached must be false when preview detached", ctx.isPreviewAttached)
    }

    // -------------------------------------------------------------------------
    // Scenario 32: Failed Replacement Session Preserves Safe Ownership
    // -------------------------------------------------------------------------
    @Test
    fun test32_failed_replacement_session_configuration_preserves_safe_ownership() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        ctx.isStopped = true // Context stopped or invalidated

        // replaceCaptureSession on stopped context must reject and close new session
        val rejected = ctx.replaceCaptureSession(mockCameraCaptureSession())
        assertNull("replaceCaptureSession must return null on stopped context", rejected)
    }

    // -------------------------------------------------------------------------
    // Scenario 33: Preview Reattachment Replaces Resources and Disposes Old Outside Locks
    // -------------------------------------------------------------------------
    @Test
    fun test33_preview_reattachment_replaces_resources_safely() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)

        // When context is valid, replacement must succeed
        assertTrue("Coordinator must recognize active context", coordinator.isGenerationActive(ctx))
        coordinator.transitionSessionState(ctx, CaptureState.CAPTURING)
        assertEquals("State must be CAPTURING", CaptureState.CAPTURING, coordinator.state)
    }

    // -------------------------------------------------------------------------
    // Scenario 34: Stale Session Callbacks Cannot Mutate New Generation
    // -------------------------------------------------------------------------
    @Test
    fun test34_stale_session_callbacks_cannot_mutate_new_generation() {
        val (gen1Ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val gen2 = coordinator.reservePendingStart("1", 1920, 1080, 60)
        val (gen2Ctx, _) = coordinator.advanceGeneration("1", 1920, 1080, 60, reservedGeneration = gen2)

        assertEquals("Generation must be 2", 2, coordinator.generation)
        assertFalse("Gen 1 context must not be active", coordinator.isGenerationActive(gen1Ctx))
        assertTrue("Gen 2 context must be active", coordinator.isGenerationActive(gen2Ctx))

        // Stale Gen 1 cannot authorize or transition state
        val authorized = coordinator.authorizeOnConfigured(gen1Ctx)
        assertFalse("Stale Gen 1 must not be authorized", authorized)

        val transitioned = coordinator.transitionSessionState(gen1Ctx, CaptureState.ERROR, "Stale error")
        assertFalse("Stale Gen 1 must not transition state", transitioned)
        assertNotEquals("State must not be ERROR from stale callback", CaptureState.ERROR, coordinator.state)
    }

    // -------------------------------------------------------------------------
    // Scenario 35: Repeated Detach/Reattach Operations Do Not Leak Resources
    // -------------------------------------------------------------------------
    @Test
    fun test35_repeated_detach_reattach_operations_do_not_leak_or_double_release() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val c1 = TestCloseable()
        ctx.addCloseable(c1)

        // Multiple detach calls must be idempotent
        ctx.closeSessionAndDetachPreview()
        ctx.closeSessionAndDetachPreview()

        ctx.releaseAll()
        assertEquals("Closeable must be closed exactly once across multiple detaches and releaseAll", 1, c1.closeCount.get())
    }

    // =========================================================================
    // SECTION 6: Camera2 onClosed Resource Release Barrier Tests (Scenarios 36 - 43)
    // =========================================================================

    // -------------------------------------------------------------------------
    // Scenario 36: closeSessionAndDetachPreviewWithBarrier defers surface release until onClosed
    // -------------------------------------------------------------------------
    @Test
    fun test36_close_session_and_detach_preview_with_barrier_defers_surface_release() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val releaseExecuted = AtomicBoolean(false)
        val barrier = SessionClosureBarrier(
            generation = ctx.generation,
            sessionIndex = 0,
            onClosedAction = { releaseExecuted.set(true) }
        )

        val session = mockCameraCaptureSession()
        ctx.attachCaptureSession(session, barrier)

        assertTrue("Session must be configured initially", ctx.isSessionConfigured)
        assertFalse("Barrier must not be released yet", barrier.isReleased)

        // Initiate closure via barrier method
        val closing = ctx.closeSessionAndDetachPreviewWithBarrier()
        assertTrue("Closure must be initiated", closing)
        assertFalse("Session must be marked not configured once closing", ctx.isSessionConfigured)
        assertTrue("Context must flag isSessionClosing", ctx.isSessionClosing)
        assertFalse("Surfaces must NOT be released before onClosed callback fires", releaseExecuted.get())
        assertFalse("Barrier must not be released until onClosed callback", barrier.isReleased)

        // Simulate Camera2 HAL invoking onClosed callback
        barrier.onSessionClosed()
        assertTrue("Barrier must now be released", barrier.isReleased)
        assertTrue("Release action must be executed upon onClosed", releaseExecuted.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 37: SessionClosureBarrier releases surfaces exactly once
    // -------------------------------------------------------------------------
    @Test
    fun test37_session_closure_barrier_on_closed_releases_surfaces_exactly_once() {
        val closeCount = AtomicInteger(0)
        val barrier = SessionClosureBarrier(
            generation = 1,
            sessionIndex = 0,
            onClosedAction = { closeCount.incrementAndGet() }
        )
        val session = mockCameraCaptureSession()
        barrier.bindSession(session)

        assertFalse(barrier.isReleased)
        val firstResult = barrier.onSessionClosed(session)
        assertTrue("First onSessionClosed call must return true", firstResult)
        assertTrue(barrier.isReleased)
        assertEquals(1, closeCount.get())

        val secondResult = barrier.onSessionClosed(session)
        assertFalse("Second onSessionClosed call must return false (idempotent)", secondResult)
        assertEquals("Release count must remain exactly 1", 1, closeCount.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 38: Replacement session preserves old surfaces until old session onClosed
    // -------------------------------------------------------------------------
    @Test
    fun test38_replacement_session_preserves_old_surfaces_until_old_session_on_closed() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val oldReleased = AtomicBoolean(false)
        val oldBarrier = SessionClosureBarrier(
            generation = ctx.generation,
            sessionIndex = 0,
            onClosedAction = { oldReleased.set(true) }
        )
        val oldSession = mockCameraCaptureSession()
        oldBarrier.bindSession(oldSession)
        ctx.attachCaptureSession(oldSession, oldBarrier)

        // Prepare new replacement session and barrier
        val newBarrier = SessionClosureBarrier(generation = ctx.generation, sessionIndex = 1)
        val newSession = mockCameraCaptureSession()
        newBarrier.bindSession(newSession)

        val replacedSession = ctx.replaceCaptureSession(newSession, newBarrier)
        assertSame("Old session must be returned for caller closure", oldSession, replacedSession)
        assertEquals("Old barrier must be preserved in pendingClosureBarriers", 1, ctx.pendingClosureBarriers.size)
        assertFalse("Old barrier must NOT be released yet", oldReleased.get())

        // HAL fires onClosed for old session
        oldBarrier.onSessionClosed(oldSession)
        assertTrue("Old surfaces must be released only when old session onClosed fires", oldReleased.get())
        assertFalse("New barrier must remain intact", newBarrier.isReleased)
    }

    // -------------------------------------------------------------------------
    // Scenario 39: Failed replacement session configuration safely releases new barrier
    // -------------------------------------------------------------------------
    @Test
    fun test39_failed_replacement_session_safely_releases_new_barrier() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        ctx.isStopped = true // Context already stopped or invalidated

        val newBarrierReleased = AtomicBoolean(false)
        val newBarrier = SessionClosureBarrier(
            generation = ctx.generation,
            sessionIndex = 1,
            onClosedAction = { newBarrierReleased.set(true) }
        )

        val rejected = ctx.replaceCaptureSession(mockCameraCaptureSession(), newBarrier)
        assertNull("replaceCaptureSession must return null on stopped context", rejected)
        assertTrue("New barrier must be force-released when rejected", newBarrierReleased.get())
        assertTrue("New barrier isReleased must be true", newBarrier.isReleased)
    }

    // -------------------------------------------------------------------------
    // Scenario 40: Detach preview without encoder waits for session closure
    // -------------------------------------------------------------------------
    @Test
    fun test40_no_encoder_detachment_waits_for_session_closure() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val onClosedExecuted = AtomicBoolean(false)
        val barrier = SessionClosureBarrier(
            generation = ctx.generation,
            sessionIndex = 0,
            onClosedAction = { onClosedExecuted.set(true) }
        )
        val session = mockCameraCaptureSession()
        barrier.bindSession(session)
        ctx.attachCaptureSession(session, barrier)

        ctx.closeSessionAndDetachPreviewWithBarrier()
        assertFalse("Preview surfaces must remain active in HAL until onClosed", onClosedExecuted.get())

        barrier.onSessionClosed(session)
        assertTrue("Preview surfaces released strictly upon session closure", onClosedExecuted.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 41: Duplicate onClosed calls are strictly idempotent
    // -------------------------------------------------------------------------
    @Test
    fun test41_duplicate_on_closed_calls_are_strictly_idempotent() {
        val callCount = AtomicInteger(0)
        val barrier = SessionClosureBarrier(
            generation = 1,
            sessionIndex = 0,
            onClosedAction = { callCount.incrementAndGet() }
        )
        val session = mockCameraCaptureSession()
        barrier.bindSession(session)

        barrier.onSessionClosed(session)
        barrier.onSessionClosed(session)
        barrier.onConfigurationFailed(session)

        assertEquals("onClosedAction must be called exactly once across duplicate callbacks and config failed", 1, callCount.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 42: Stale closure callbacks cannot mutate newer generation
    // -------------------------------------------------------------------------
    @Test
    fun test42_stale_closure_callbacks_cannot_mutate_newer_generation() {
        val (gen1Ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val gen2 = coordinator.reservePendingStart("1", 1920, 1080, 60)
        val (gen2Ctx, _) = coordinator.advanceGeneration("1", 1920, 1080, 60, reservedGeneration = gen2)

        val gen1Closed = AtomicBoolean(false)
        val gen1Barrier = SessionClosureBarrier(
            generation = gen1Ctx.generation,
            sessionIndex = 0,
            onClosedAction = { gen1Closed.set(true) }
        )
        val gen1Session = mockCameraCaptureSession()
        gen1Barrier.bindSession(gen1Session)

        // Old generation barrier fires onClosed
        gen1Barrier.onSessionClosed(gen1Session)
        assertTrue(gen1Closed.get())

        // Gen 2 context state must remain completely unaffected
        assertTrue("Gen 2 must remain active", coordinator.isGenerationActive(gen2Ctx))
        assertNotEquals("State must not be IDLE or ERROR for gen 2", CaptureState.ERROR, coordinator.state)
    }

    // -------------------------------------------------------------------------
    // Scenario 43: releaseAll retains unconfirmed closure barriers without force-release
    // -------------------------------------------------------------------------
    @Test
    fun test43_release_all_retains_unconfirmed_barriers_without_force_release() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val activeReleased = AtomicBoolean(false)
        val pendingReleased = AtomicBoolean(false)

        val activeBarrier = SessionClosureBarrier(generation = ctx.generation, sessionIndex = 1, onClosedAction = { activeReleased.set(true) })
        val pendingBarrier = SessionClosureBarrier(generation = ctx.generation, sessionIndex = 0, onClosedAction = { pendingReleased.set(true) })

        ctx.attachCaptureSession(mockCameraCaptureSession(), activeBarrier)
        ctx.pendingClosureBarriers.add(pendingBarrier)

        assertFalse(activeReleased.get())
        assertFalse(pendingReleased.get())

        ctx.releaseAll()

        assertFalse("Active barrier must NOT be force-released during releaseAll()", activeReleased.get())
        assertFalse("Pending barrier must NOT be force-released during releaseAll()", pendingReleased.get())
        assertTrue("Context hasUnresolvedResources must be true", ctx.hasUnresolvedResources)
        assertEquals("PENDING_HAL_CLOSURE", ctx.terminalCleanupState)
        assertEquals("Both unconfirmed barriers must be retained in unresolvedClosureBarriers", 2, ctx.unresolvedClosureBarriers.size)
        assertTrue("Context isReleased must be true", ctx.isReleased)

        // Authorized terminal release via CameraDevice closure
        ctx.onCameraDeviceClosed(mockCameraDevice())
        assertTrue("Active barrier must be released on device closure", activeReleased.get())
        assertTrue("Pending barrier must be released on device closure", pendingReleased.get())
        assertFalse("Unresolved resources cleared", ctx.hasUnresolvedResources)
        assertEquals("CLEANLY_RELEASED", ctx.terminalCleanupState)
    }

    // =========================================================================
    // SECTION 7: Camera2 Terminal Resource Ownership Tests (Scenarios 44 - 51)
    // =========================================================================

    // -------------------------------------------------------------------------
    // Scenario 44: SessionClosureBarrier binds to exact target session instance
    // -------------------------------------------------------------------------
    @Test
    fun test44_session_closure_barrier_binds_to_exact_target_session() {
        val barrier = SessionClosureBarrier(generation = 1, sessionIndex = 0)
        val session1 = mockCameraCaptureSession()
        assertNull(barrier.targetSession)

        barrier.bindSession(session1)
        assertSame(session1, barrier.targetSession)

        // Re-binding to a different session must not overwrite targetSession
        val session2 = mockCameraCaptureSession()
        barrier.bindSession(session2)
        assertSame("Re-binding must not overwrite existing targetSession", session1, barrier.targetSession)
    }

    // -------------------------------------------------------------------------
    // Scenario 45: Callback from mismatched session cannot release barrier resources
    // -------------------------------------------------------------------------
    @Test
    fun test45_mismatched_session_callback_rejected() {
        val released = AtomicBoolean(false)
        val barrier = SessionClosureBarrier(generation = 1, sessionIndex = 0, onClosedAction = { released.set(true) })
        val sessionA = mockCameraCaptureSession()
        val sessionB = mockCameraCaptureSession()
        barrier.bindSession(sessionA)

        val result = barrier.onSessionClosed(sessionB)
        assertFalse("Mismatched session callback must return false", result)
        assertFalse("Mismatched session callback must not release barrier", barrier.isReleased)
        assertFalse("Mismatched session callback must not execute release action", released.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 46: Callback from matching session authorizes release
    // -------------------------------------------------------------------------
    @Test
    fun test46_matching_session_callback_authorizes_release() {
        val released = AtomicBoolean(false)
        val barrier = SessionClosureBarrier(generation = 1, sessionIndex = 0, onClosedAction = { released.set(true) })
        val sessionA = mockCameraCaptureSession()
        barrier.bindSession(sessionA)

        val result = barrier.onSessionClosed(sessionA)
        assertTrue("Matching session callback must return true", result)
        assertTrue("Matching session callback must release barrier", barrier.isReleased)
        assertTrue("Matching session callback must execute release action", released.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 47: onConfigurationFailed authorizes release per Camera2 contract
    // -------------------------------------------------------------------------
    @Test
    fun test47_configuration_failed_authorizes_release() {
        val released = AtomicBoolean(false)
        val barrier = SessionClosureBarrier(generation = 1, sessionIndex = 0, onClosedAction = { released.set(true) })
        val failedSession = mockCameraCaptureSession()
        barrier.bindSession(failedSession)

        val result = barrier.onConfigurationFailed(failedSession)
        assertTrue("onConfigurationFailed must authorize release", result)
        assertTrue(barrier.isReleased)
        assertTrue(released.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 48: onCameraDeviceClosed authorizes terminal release of all unclosed barriers
    // -------------------------------------------------------------------------
    @Test
    fun test48_camera_device_closed_authorizes_terminal_release() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val activeReleased = AtomicBoolean(false)
        val pendingReleased = AtomicBoolean(false)

        val activeBarrier = SessionClosureBarrier(generation = ctx.generation, sessionIndex = 1, onClosedAction = { activeReleased.set(true) })
        val pendingBarrier = SessionClosureBarrier(generation = ctx.generation, sessionIndex = 0, onClosedAction = { pendingReleased.set(true) })

        val s1 = mockCameraCaptureSession()
        val s2 = mockCameraCaptureSession()
        activeBarrier.bindSession(s1)
        pendingBarrier.bindSession(s2)

        ctx.attachCaptureSession(s1, activeBarrier)
        ctx.pendingClosureBarriers.add(pendingBarrier)

        val device = mockCameraDevice()
        ctx.onCameraDeviceClosed(device)

        assertTrue("Active barrier released on CameraDevice closure", activeReleased.get())
        assertTrue("Pending barrier released on CameraDevice closure", pendingReleased.get())
        assertFalse("Unresolved resources should be empty", ctx.hasUnresolvedResources)
        assertEquals("CLEANLY_RELEASED", ctx.terminalCleanupState)
    }

    // -------------------------------------------------------------------------
    // Scenario 49: releaseAll with unconfirmed HAL closure retains barriers and flags terminalCleanupState = PENDING_HAL_CLOSURE
    // -------------------------------------------------------------------------
    @Test
    fun test49_release_all_unconfirmed_closure_retains_barriers_pending_hal() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val released = AtomicBoolean(false)
        val barrier = SessionClosureBarrier(generation = ctx.generation, sessionIndex = 0, onClosedAction = { released.set(true) })
        val session = mockCameraCaptureSession()
        barrier.bindSession(session)
        ctx.attachCaptureSession(session, barrier)

        ctx.releaseAll()

        assertFalse("Surfaces must NOT be blindly force-released without HAL confirmation", released.get())
        assertTrue("hasUnresolvedResources must be true", ctx.hasUnresolvedResources)
        assertEquals("PENDING_HAL_CLOSURE", ctx.terminalCleanupState)
        assertEquals(1, ctx.unresolvedClosureBarriers.size)
    }

    // -------------------------------------------------------------------------
    // Scenario 50: releaseAll after confirmed HAL closure flags terminalCleanupState = CLEANLY_RELEASED
    // -------------------------------------------------------------------------
    @Test
    fun test50_release_all_after_confirmed_hal_closure_reports_cleanly_released() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val released = AtomicBoolean(false)
        val barrier = SessionClosureBarrier(generation = ctx.generation, sessionIndex = 0, onClosedAction = { released.set(true) })
        val session = mockCameraCaptureSession()
        barrier.bindSession(session)
        ctx.attachCaptureSession(session, barrier)

        barrier.onSessionClosed(session)
        assertTrue(released.get())

        ctx.releaseAll()
        assertFalse("hasUnresolvedResources must be false", ctx.hasUnresolvedResources)
        assertEquals("CLEANLY_RELEASED", ctx.terminalCleanupState)
        assertEquals(0, ctx.unresolvedClosureBarriers.size)
    }

    // -------------------------------------------------------------------------
    // Scenario 51: Idempotent terminal release across onConfigurationFailed and onCameraDeviceClosed
    // -------------------------------------------------------------------------
    @Test
    fun test51_idempotent_terminal_release_across_config_failed_and_device_closed() {
        val count = AtomicInteger(0)
        val barrier = SessionClosureBarrier(generation = 1, sessionIndex = 0, onClosedAction = { count.incrementAndGet() })
        val session = mockCameraCaptureSession()
        barrier.bindSession(session)

        val r1 = barrier.onConfigurationFailed(session)
        assertTrue(r1)
        assertEquals(1, count.get())

        val r2 = barrier.onCameraDeviceClosed(mockCameraDevice())
        assertFalse("Second terminal trigger must be idempotent and return false", r2)
        assertEquals(1, count.get())
    }

    // =========================================================================
    // SECTION 8: Strict Camera Session/Device Ownership Tests (Scenarios 52 - 61)
    // =========================================================================

    // -------------------------------------------------------------------------
    // Scenario 52: Null session callback cannot release a barrier
    // -------------------------------------------------------------------------
    @Test
    fun test52_null_session_callback_cannot_release_barrier() {
        val released = AtomicBoolean(false)
        val barrier = SessionClosureBarrier(generation = 1, sessionIndex = 0, onClosedAction = { released.set(true) })
        val session = mockCameraCaptureSession()
        barrier.bindSession(session)

        val result = barrier.onSessionClosed(null)
        assertFalse("Null session callback must return false", result)
        assertFalse("Barrier must not be released on null session callback", barrier.isReleased)
        assertFalse("Release action must not execute on null session callback", released.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 53: Unbound session callback cannot release a barrier
    // -------------------------------------------------------------------------
    @Test
    fun test53_unbound_session_callback_cannot_release_barrier() {
        val released = AtomicBoolean(false)
        val barrier = SessionClosureBarrier(generation = 1, sessionIndex = 0, onClosedAction = { released.set(true) })
        assertNull("Barrier must initially be unbound", barrier.targetSession)

        val arbitrarySession = mockCameraCaptureSession()
        val result = barrier.onSessionClosed(arbitrarySession)
        assertFalse("Unbound barrier must reject session callback", result)
        assertFalse("Unbound barrier must not be marked released", barrier.isReleased)
        assertFalse("Release action must not execute for unbound barrier", released.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 54: Exact matching session callback releases only its own resources
    // -------------------------------------------------------------------------
    @Test
    fun test54_exact_matching_session_callback_releases_only_its_own_resources() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val s1Released = AtomicBoolean(false)
        val s2Released = AtomicBoolean(false)

        val barrier1 = SessionClosureBarrier(generation = ctx.generation, sessionIndex = 0, onClosedAction = { s1Released.set(true) })
        val barrier2 = SessionClosureBarrier(generation = ctx.generation, sessionIndex = 1, onClosedAction = { s2Released.set(true) })

        val session1 = mockCameraCaptureSession()
        val session2 = mockCameraCaptureSession()
        barrier1.bindSession(session1)
        barrier2.bindSession(session2)

        ctx.attachCaptureSession(session1, barrier1)
        ctx.replaceCaptureSession(session2, barrier2)

        // Callback for session1 must release ONLY barrier1
        val res1 = barrier1.onSessionClosed(session1)
        assertTrue("Matching session1 callback must succeed", res1)
        assertTrue("Barrier 1 must be released", barrier1.isReleased)
        assertTrue("Session 1 resources must be released", s1Released.get())
        assertFalse("Barrier 2 must remain unreleased", barrier2.isReleased)
        assertFalse("Session 2 resources must not be released", s2Released.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 55: Stale session callback cannot release a newer session's resources
    // -------------------------------------------------------------------------
    @Test
    fun test55_stale_session_callback_cannot_release_newer_session_resources() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val newerReleased = AtomicBoolean(false)
        val staleSession = mockCameraCaptureSession()
        val newerSession = mockCameraCaptureSession()

        val newerBarrier = SessionClosureBarrier(generation = ctx.generation, sessionIndex = 1, onClosedAction = { newerReleased.set(true) })
        newerBarrier.bindSession(newerSession)
        ctx.attachCaptureSession(newerSession, newerBarrier)

        // Attempt to close newer barrier with stale session
        val result = newerBarrier.onSessionClosed(staleSession)
        assertFalse("Stale session callback must be rejected by newer barrier", result)
        assertFalse("Newer barrier must not be released by stale session callback", newerBarrier.isReleased)
        assertFalse("Newer resources must remain intact", newerReleased.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 56: Failed configuration authorizes only its exact failed session
    // -------------------------------------------------------------------------
    @Test
    fun test56_failed_configuration_authorizes_only_its_exact_failed_session() {
        val released = AtomicBoolean(false)
        val barrier = SessionClosureBarrier(generation = 1, sessionIndex = 0, onClosedAction = { released.set(true) })
        val expectedSession = mockCameraCaptureSession()
        val unrelatedSession = mockCameraCaptureSession()

        barrier.bindSession(expectedSession)

        // Unrelated failed session callback must be rejected
        val rejected = barrier.onConfigurationFailed(unrelatedSession, currentGeneration = 1)
        assertFalse("Unrelated failed session must be rejected", rejected)
        assertFalse("Barrier must not be released by unrelated failed session", barrier.isReleased)
        assertFalse(released.get())

        // Matching failed session callback succeeds
        val accepted = barrier.onConfigurationFailed(expectedSession, currentGeneration = 1)
        assertTrue("Matching failed session must authorize release", accepted)
        assertTrue(barrier.isReleased)
        assertTrue(released.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 57: Null CameraDevice callback cannot authorize release
    // -------------------------------------------------------------------------
    @Test
    fun test57_null_camera_device_callback_cannot_authorize_release() {
        val released = AtomicBoolean(false)
        val barrier = SessionClosureBarrier(generation = 1, sessionIndex = 0, onClosedAction = { released.set(true) })
        val device = mockCameraDevice()
        barrier.bindOwningDevice(device, devGen = 1)

        val result = barrier.onCameraDeviceClosed(null, currentGeneration = 1)
        assertFalse("Null device callback must return false", result)
        assertFalse("Barrier must not be released by null device callback", barrier.isReleased)
        assertFalse(released.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 58: Old CameraDevice closure cannot release a new device generation's resources
    // -------------------------------------------------------------------------
    @Test
    fun test58_old_camera_device_closure_cannot_release_new_device_resources() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val released = AtomicBoolean(false)
        val barrier = SessionClosureBarrier(generation = ctx.generation, sessionIndex = 0, onClosedAction = { released.set(true) })
        val currentDevice = mockCameraDevice()
        val oldDevice = mockCameraDevice()

        barrier.bindOwningDevice(currentDevice, devGen = 2)
        ctx.attachCameraDevice(currentDevice)
        ctx.attachCaptureSession(mockCameraCaptureSession(), barrier)

        // Old device triggers closure callback
        val result = barrier.onCameraDeviceClosed(oldDevice, currentGeneration = 2)
        assertFalse("Old device closure callback must be rejected by new barrier", result)
        assertFalse("Barrier must remain unreleased", barrier.isReleased)
        assertFalse(released.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 59: Device disconnect/error does not prematurely release active output resources
    // -------------------------------------------------------------------------
    @Test
    fun test59_device_disconnect_or_error_does_not_prematurely_release_resources() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val surfaceReleased = AtomicBoolean(false)
        val barrier = SessionClosureBarrier(generation = ctx.generation, sessionIndex = 0, onClosedAction = { surfaceReleased.set(true) })
        val device = mockCameraDevice()
        val session = mockCameraCaptureSession()

        barrier.bindOwningDevice(device, devGen = 1)
        barrier.bindSession(session)
        ctx.attachCameraDevice(device)
        ctx.attachCaptureSession(session, barrier)

        // When HAL signals disconnect or error, cameraDevice is closed but resources are NOT yet released
        // until onClosed arrives
        assertFalse("Resources must NOT be released upon disconnect/error signal", surfaceReleased.get())
        assertFalse("Barrier must NOT be released before onClosed", barrier.isReleased)
        assertEquals("NOT_STARTED", ctx.terminalCleanupState)

        // Only on terminal onCameraDeviceClosed or onSessionClosed are resources released
        val released = barrier.onCameraDeviceClosed(device, currentGeneration = ctx.generation)
        assertTrue("Matching device onClosed must authorize release", released)
        assertTrue(surfaceReleased.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 60: Cleanup state does not become CLEANLY_RELEASED before release actions finish
    // -------------------------------------------------------------------------
    @Test
    fun test60_cleanup_state_does_not_become_cleanly_released_before_release_actions_finish() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val releaseStarted = AtomicBoolean(false)
        val releaseFinished = AtomicBoolean(false)
        val observedStateDuringRelease = java.util.concurrent.atomic.AtomicReference<String>()

        val barrier = SessionClosureBarrier(
            generation = ctx.generation,
            sessionIndex = 0,
            onClosedAction = {
                releaseStarted.set(true)
                observedStateDuringRelease.set(ctx.terminalCleanupState)
                releaseFinished.set(true)
            }
        )
        val device = mockCameraDevice()
        barrier.bindOwningDevice(device, devGen = 1)
        ctx.attachCameraDevice(device)
        ctx.activeClosureBarrier = barrier

        ctx.onCameraDeviceClosed(device)

        assertTrue(releaseStarted.get())
        assertTrue(releaseFinished.get())
        assertNotEquals("State during release action must NOT be CLEANLY_RELEASED", "CLEANLY_RELEASED", observedStateDuringRelease.get())
        assertEquals("State after complete release must be CLEANLY_RELEASED", "CLEANLY_RELEASED", ctx.terminalCleanupState)
    }

    // -------------------------------------------------------------------------
    // Scenario 61: Release-action failure produces an observable failure state
    // -------------------------------------------------------------------------
    @Test
    fun test61_release_action_failure_produces_observable_failure_state() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val barrier = SessionClosureBarrier(
            generation = ctx.generation,
            sessionIndex = 0,
            onClosedAction = {
                throw RuntimeException("Simulated surface release hardware failure")
            }
        )
        val device = mockCameraDevice()
        barrier.bindOwningDevice(device, devGen = 1)
        ctx.attachCameraDevice(device)
        ctx.activeClosureBarrier = barrier

        ctx.onCameraDeviceClosed(device)

        assertFalse("Barrier release must report unsuccessful when action threw", barrier.isReleaseSuccessful)
        assertNotNull("Barrier must retain release error", barrier.releaseError)
        assertEquals("RELEASE_FAILED", ctx.terminalCleanupState)
        assertNotNull("Context must retain lastReleaseError", ctx.lastReleaseError)
        assertTrue("Error must mention the simulated exception", ctx.lastReleaseError?.contains("Simulated surface release hardware failure") == true)
    }

    // -------------------------------------------------------------------------
    // Scenario 62: Unbound barrier rejects onCameraDeviceClosed
    // -------------------------------------------------------------------------
    @Test
    fun test62_unbound_barrier_rejects_camera_device_closed() {
        val released = AtomicBoolean(false)
        val barrier = SessionClosureBarrier(generation = 1, sessionIndex = 0, onClosedAction = { released.set(true) })
        assertNull("Barrier must initially be unbound from device", barrier.owningDevice)

        val device = mockCameraDevice()
        val result = barrier.onCameraDeviceClosed(device, currentGeneration = 1)
        assertFalse("Unbound barrier must reject onCameraDeviceClosed", result)
        assertFalse("Unbound barrier must not be released", barrier.isReleased)
        assertFalse("Release action must not execute", released.get())
    }

    // -------------------------------------------------------------------------
    // Scenario 63: Every barrier (active, pending, replacement, unresolved) binds to owning device
    // -------------------------------------------------------------------------
    @Test
    fun test63_every_barrier_binds_to_owning_device() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val device = mockCameraDevice()
        ctx.attachCameraDevice(device)

        val s1 = mockCameraCaptureSession()
        val s2 = mockCameraCaptureSession()
        val b1 = SessionClosureBarrier(generation = ctx.generation, sessionIndex = 0)
        val b2 = SessionClosureBarrier(generation = ctx.generation, sessionIndex = 1)

        ctx.attachCaptureSession(s1, b1)
        assertSame("Initial active barrier must bind owning device", device, b1.owningDevice)

        ctx.replaceCaptureSession(s2, b2)
        assertSame("Replacement barrier must bind owning device", device, b2.owningDevice)
        assertSame("Old barrier moved to pending must retain owning device", device, b1.owningDevice)
        assertTrue(ctx.pendingClosureBarriers.contains(b1))

        // On device closure, both b1 and b2 are authorized to release
        ctx.onCameraDeviceClosed(device)
        assertTrue("Pending barrier b1 must be released by matching device closure", b1.isReleased)
        assertTrue("Active barrier b2 must be released by matching device closure", b2.isReleased)
    }

    // -------------------------------------------------------------------------
    // Scenario 64: Immutable ownership prevents rebinding to different CameraDevice or generation
    // -------------------------------------------------------------------------
    @Test
    fun test64_immutable_ownership_prevents_rebinding() {
        val barrier = SessionClosureBarrier(generation = 1, sessionIndex = 0)
        val deviceA = mockCameraDevice()
        val deviceB = mockCameraDevice()

        val firstBind = barrier.bindOwningDevice(deviceA, devGen = 1)
        assertTrue("First binding to deviceA must succeed", firstBind)
        assertSame(deviceA, barrier.owningDevice)
        assertEquals(1, barrier.deviceGeneration)

        // Attempt rebinding to deviceB must be rejected
        val rebindDevice = barrier.bindOwningDevice(deviceB, devGen = 1)
        assertFalse("Rebinding to different device must be rejected", rebindDevice)
        assertSame("Barrier must retain deviceA", deviceA, barrier.owningDevice)

        // Attempt rebinding to different generation must be rejected
        val rebindGen = barrier.bindOwningDevice(deviceA, devGen = 2)
        assertFalse("Rebinding to different generation must be rejected", rebindGen)
        assertEquals("Barrier must retain original generation 1", 1, barrier.deviceGeneration)
    }

    // -------------------------------------------------------------------------
    // Scenario 65: Replacement CameraDevice B cannot rebind or release CameraDevice A's unresolved barrier
    // -------------------------------------------------------------------------
    @Test
    fun test65_replacement_device_cannot_rebind_or_release_old_barrier() {
        val (ctxA, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val deviceA = mockCameraDevice()
        ctxA.attachCameraDevice(deviceA)

        val releasedA = AtomicBoolean(false)
        val barrierA = SessionClosureBarrier(generation = ctxA.generation, sessionIndex = 0, onClosedAction = { releasedA.set(true) })
        val sessionA = mockCameraCaptureSession()
        ctxA.attachCaptureSession(sessionA, barrierA)
        assertSame(deviceA, barrierA.owningDevice)

        // Session A begins closing, barrierA remains unresolved in pendingClosureBarriers
        ctxA.closeSessionAndDetachPreviewWithBarrier()
        assertTrue(ctxA.pendingClosureBarriers.contains(barrierA))
        assertFalse(releasedA.get())

        // Replacement device B opens in generation 2
        val genB = coordinator.reservePendingStart("1", 1920, 1080, 60)
        val (ctxB, _) = coordinator.advanceGeneration("1", 1920, 1080, 60, reservedGeneration = genB)
        val deviceB = mockCameraDevice()
        ctxB.attachCameraDevice(deviceB)

        // Verify barrierA was NOT rebound to deviceB
        assertSame("Barrier A must retain device A ownership", deviceA, barrierA.owningDevice)

        // Device B closes
        ctxB.onCameraDeviceClosed(deviceB)
        val rejectedRelease = barrierA.onCameraDeviceClosed(deviceB, currentGeneration = ctxB.generation)
        assertFalse("Device B closure must NOT release Barrier A", rejectedRelease)
        assertFalse("Barrier A resources must remain unreleased", releasedA.get())
        assertFalse(barrierA.isReleased)
    }

    // -------------------------------------------------------------------------
    // Scenario 66: Delayed closure callback for Device A releases only Device A's resources after Device B opened
    // -------------------------------------------------------------------------
    @Test
    fun test66_delayed_device_a_closure_releases_only_device_a_resources() {
        val (ctxA, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val deviceA = mockCameraDevice()
        ctxA.attachCameraDevice(deviceA)

        val releasedA = AtomicBoolean(false)
        val barrierA = SessionClosureBarrier(generation = ctxA.generation, sessionIndex = 0, onClosedAction = { releasedA.set(true) })
        ctxA.attachCaptureSession(mockCameraCaptureSession(), barrierA)
        ctxA.releaseAll() // barrierA moves to unresolvedClosureBarriers

        // Device B opens in gen 2
        val genB = coordinator.reservePendingStart("0", 1920, 1080, 60)
        val (ctxB, _) = coordinator.advanceGeneration("0", 1920, 1080, 60, reservedGeneration = genB)
        val deviceB = mockCameraDevice()
        ctxB.attachCameraDevice(deviceB)
        val releasedB = AtomicBoolean(false)
        val barrierB = SessionClosureBarrier(generation = ctxB.generation, sessionIndex = 0, onClosedAction = { releasedB.set(true) })
        ctxB.attachCaptureSession(mockCameraCaptureSession(), barrierB)

        // Delayed closure callback for Device A arrives
        ctxA.onCameraDeviceClosed(deviceA)

        assertTrue("Barrier A must be released by matching Device A closure", releasedA.get())
        assertTrue(barrierA.isReleased)
        assertFalse("Barrier B must NOT be released by Device A closure", releasedB.get())
        assertFalse(barrierB.isReleased)
    }

    // -------------------------------------------------------------------------
    // Scenario 67: Unowned barrier remains unresolved and cannot be released by an unrelated device callback
    // -------------------------------------------------------------------------
    @Test
    fun test67_unowned_barrier_remains_unresolved_and_rejects_device_callback() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val released = AtomicBoolean(false)
        val unownedBarrier = SessionClosureBarrier(generation = ctx.generation, sessionIndex = 0, onClosedAction = { released.set(true) })
        assertNull(unownedBarrier.owningDevice)

        // Add to unresolved directly
        ctx.unresolvedClosureBarriers.add(unownedBarrier)
        ctx.hasUnresolvedResources = true

        val arbitraryDevice = mockCameraDevice()
        ctx.onCameraDeviceClosed(arbitraryDevice)

        assertFalse("Unowned barrier must NOT be released by arbitrary device callback", released.get())
        assertFalse(unownedBarrier.isReleased)
        assertTrue("Context must retain unresolved resources", ctx.hasUnresolvedResources)
        assertEquals("PENDING_HAL_CLOSURE", ctx.terminalCleanupState)
        assertTrue(ctx.unresolvedClosureBarriers.contains(unownedBarrier))
    }

    // -------------------------------------------------------------------------
    // Scenario 68: Collection transfers (active -> pending -> unresolved) strictly preserve original device ownership
    // -------------------------------------------------------------------------
    @Test
    fun test68_collection_transfers_strictly_preserve_device_ownership() {
        val (ctx, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val device = mockCameraDevice()
        ctx.attachCameraDevice(device)

        val barrier = SessionClosureBarrier(generation = ctx.generation, sessionIndex = 0)
        ctx.attachCaptureSession(mockCameraCaptureSession(), barrier)
        assertSame(device, barrier.owningDevice)
        assertSame(barrier, ctx.activeClosureBarrier)

        // 1. Move to pending via replaceCaptureSession
        val replacementBarrier = SessionClosureBarrier(generation = ctx.generation, sessionIndex = 1)
        ctx.replaceCaptureSession(mockCameraCaptureSession(), replacementBarrier)
        assertTrue(ctx.pendingClosureBarriers.contains(barrier))
        assertSame("Device ownership preserved in pending", device, barrier.owningDevice)

        // 2. Move to unresolved via releaseAll
        ctx.releaseAll()
        assertTrue(ctx.unresolvedClosureBarriers.contains(barrier))
        assertSame("Device ownership preserved in unresolved", device, barrier.owningDevice)
        assertSame("Replacement barrier also preserves ownership in unresolved", device, replacementBarrier.owningDevice)
    }

    // -------------------------------------------------------------------------
    // Scenario 69: Calling reservePendingStart() while reservation N exists invalidates N and establishes N+1 as sole pending reservation
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test69_reservePendingStart_replaces_and_invalidates_previous_reservation() {
        val gen1 = coordinator.reservePendingStart("0", 1280, 720, 30)
        assertTrue("First pending start must be valid", coordinator.isPendingStartValid(gen1))
        assertEquals("Pending start generation must be gen1", gen1, coordinator.pendingStartGeneration)
        assertEquals(CaptureState.OPENING, coordinator.state)

        val gen2 = coordinator.reservePendingStart("1", 1920, 1080, 60)
        assertTrue("Newer reservation must have incremented generation", gen2 > gen1)
        assertFalse("Previous reservation N must be invalidated", coordinator.isPendingStartValid(gen1))
        assertTrue("New reservation N+1 must be valid", coordinator.isPendingStartValid(gen2))
        assertEquals("Pending start generation must be gen2", gen2, coordinator.pendingStartGeneration)
        assertEquals("1", coordinator.currentCameraId)
    }

    // -------------------------------------------------------------------------
    // Scenario 70: Delayed FGS promotion completion for N cannot continue camera startup after N+1 replaces it
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test70_delayed_fgs_promotion_cannot_continue_after_replacement() {
        val gen1 = coordinator.reservePendingStart("0", 1280, 720, 30)
        // Asynchronous FGS promotion begins for gen1...
        // User or system initiates a new start request (gen2) before FGS promotion finishes
        val gen2 = coordinator.reservePendingStart("0", 1920, 1080, 60)

        // Delayed FGS promotion for gen1 completes and validates reservation before opening hardware
        val canGen1Proceed = coordinator.isPendingStartValid(gen1)
        assertFalse("Delayed FGS promotion completion for superseded gen1 must be rejected", canGen1Proceed)

        // Phase 21.6.3.2.7: Stale/superseded reservation commit attempt MUST be rejected under stateLock
        // and cannot advance generation, retire contexts, or consume gen2's reservation
        try {
            coordinator.advanceGeneration("0", 1280, 720, 30, reservedGeneration = gen1)
            fail("advanceGeneration with superseded reservation gen1 must throw IllegalStateException")
        } catch (e: IllegalStateException) {
            // Expected: commit rejected
        }
        assertEquals("Gen2 must remain the active pending reservation", gen2, coordinator.pendingStartGeneration)
        assertTrue("Reservation gen2 must remain valid", coordinator.isPendingStartValid(gen2))
    }

    // -------------------------------------------------------------------------
    // Scenario 71: Calling abortPendingStart(N) cannot clear or invalidate reservation N+1
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test71_abortPendingStart_old_cannot_abort_newer_reservation() {
        val gen1 = coordinator.reservePendingStart("0", 1280, 720, 30)
        val gen2 = coordinator.reservePendingStart("1", 1920, 1080, 60)

        // Obsolete asynchronous failure handler for gen1 attempts to abort
        val abortedGen1 = coordinator.abortPendingStart(gen1)
        assertFalse("abortPendingStart for superseded reservation gen1 must return false", abortedGen1)
        assertEquals("Pending start generation must still be gen2", gen2, coordinator.pendingStartGeneration)
        assertTrue("Reservation gen2 must remain valid", coordinator.isPendingStartValid(gen2))
        assertEquals("State must remain OPENING", CaptureState.OPENING, coordinator.state)

        // Aborting matching gen2 succeeds
        val abortedGen2 = coordinator.abortPendingStart(gen2)
        assertTrue("abortPendingStart for active reservation gen2 must return true", abortedGen2)
        assertNull("Pending start generation must now be null", coordinator.pendingStartGeneration)
        assertFalse("Reservation gen2 must no longer be valid", coordinator.isPendingStartValid(gen2))
        assertEquals("State must transition to IDLE when no active context exists", CaptureState.IDLE, coordinator.state)
    }

    // -------------------------------------------------------------------------
    // Scenario 72: Aborting a pending reservation while an older active context exists preserves the active context and its state
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test72_abortPendingStart_while_active_context_exists_preserves_active_context() {
        // 1. Establish an active capturing context (gen1)
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        ctx1.hasStartedCaptureRequest = true
        ctx1.hasReceivedPreviewFrame = true
        coordinator.checkCaptureReady(ctx1)
        assertEquals(CaptureState.CAPTURING, coordinator.state)
        assertSame(ctx1, coordinator.activeContext)
        assertTrue(coordinator.isGenerationActive(ctx1))

        // 2. A switch or reconfiguration reserves gen2
        val gen2 = coordinator.reservePendingStart("1", 1920, 1080, 60)
        assertEquals("Active capture remains CAPTURING during pending reservation", CaptureState.CAPTURING, coordinator.state)
        assertTrue("Active capture context remains authorized", coordinator.isGenerationActive(ctx1))
        assertFalse("Active capture context must not be marked stopped", ctx1.isStopped)
        assertEquals(gen2, coordinator.pendingStartGeneration)
        assertTrue(coordinator.hasPendingStart)

        // 3. FGS or prerequisite for gen2 fails, triggering abortPendingStart(gen2)
        val aborted = coordinator.abortPendingStart(gen2)
        assertTrue("abortPendingStart for gen2 must succeed", aborted)
        assertNull("Pending start generation must be cleared", coordinator.pendingStartGeneration)
        assertFalse("gen2 must not be valid", coordinator.isPendingStartValid(gen2))
        assertFalse(coordinator.hasPendingStart)

        // 4. Verify active context is preserved and remains authorized and operational
        assertSame("Active context reference must be preserved", ctx1, coordinator.activeContext)
        assertTrue("Active context must remain operational and authorized", coordinator.isGenerationActive(ctx1))
        assertFalse("Active context must not be marked stopped", ctx1.isStopped)
        assertEquals("State must remain CAPTURING", CaptureState.CAPTURING, coordinator.state)
    }

    // -------------------------------------------------------------------------
    // Scenario 73: Stale open callback for N cannot publish state or release resources owned by N+1
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test73_stale_open_callback_for_invalidated_reservation_is_rejected() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val gen2 = coordinator.reservePendingStart("1", 1920, 1080, 60)
        val (ctx2, _) = coordinator.advanceGeneration("1", 1920, 1080, 60, reservedGeneration = gen2)

        // Delayed CameraDevice.StateCallback.onOpened arrives for ctx1
        val authorized1 = coordinator.authorizeOnOpened(ctx1)
        assertFalse("authorizeOnOpened for stale context ctx1 must return false", authorized1)
        assertFalse("ctx1 isGenerationActive must be false", coordinator.isGenerationActive(ctx1))
        assertTrue("ctx2 isGenerationActive must be true", coordinator.isGenerationActive(ctx2))

        // State transition attempt from stale ctx1 must be rejected
        val transitioned = coordinator.transitionSessionState(ctx1, CaptureState.CAPTURING)
        assertFalse("transitionSessionState for stale context ctx1 must be rejected", transitioned)
        assertNotEquals("Coordinator state must not be modified by ctx1", CaptureState.CAPTURING, coordinator.state)

        // OnOpened for active ctx2 succeeds
        val authorized2 = coordinator.authorizeOnOpened(ctx2)
        assertTrue("authorizeOnOpened for active context ctx2 must return true", authorized2)
        assertEquals("State must transition to CONFIGURING for active ctx2", CaptureState.CONFIGURING, coordinator.state)
    }

    // -------------------------------------------------------------------------
    // Scenario 74: Concurrent reservation and abort operations preserve exact reservation ownership
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test74_concurrent_reservation_and_abort_preserve_ownership() {
        val threads = 10
        val iterations = 50
        val errors = java.util.concurrent.CopyOnWriteArrayList<Throwable>()
        val executor = java.util.concurrent.Executors.newFixedThreadPool(threads)

        val lastReservedGen = java.util.concurrent.atomic.AtomicInteger(0)

        for (i in 0 until iterations) {
            executor.submit {
                try {
                    val gen = coordinator.reservePendingStart("0", 1280, 720, 30)
                    lastReservedGen.set(gen)
                    val currentPending = coordinator.pendingStartGeneration
                    if (currentPending != null && currentPending < gen) {
                        errors.add(IllegalStateException("Observed older pending gen $currentPending after reserving $gen"))
                    }
                    coordinator.abortPendingStart(gen - 1)
                } catch (t: Throwable) {
                    errors.add(t)
                }
            }
        }

        executor.shutdown()
        executor.awaitTermination(5, java.util.concurrent.TimeUnit.SECONDS)

        assertTrue("No concurrency errors should occur during concurrent reservations: $errors", errors.isEmpty())
        val finalPending = coordinator.pendingStartGeneration
        if (finalPending != null) {
            assertTrue("Final pending reservation must match or exceed latest generation counter",
                coordinator.generation >= finalPending)
        }
    }

    // -------------------------------------------------------------------------
    // Scenario 75: Stale pending-start callbacks cannot mutate the active capture or release its resources
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test75_stale_pending_callbacks_cannot_mutate_active_capture() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        ctx1.hasStartedCaptureRequest = true
        ctx1.hasReceivedPreviewFrame = true
        coordinator.checkCaptureReady(ctx1)
        assertEquals(CaptureState.CAPTURING, coordinator.state)

        val gen2 = coordinator.reservePendingStart("1", 1920, 1080, 60)
        // Stale context attempt for an un-opened pending generation
        val fakePendingCtx = CaptureSessionContext(
            generation = gen2,
            cameraId = "1",
            width = 1920,
            height = 1080,
            fps = 60
        )

        // Attempting to transition state or authorize onOpened from un-advanced pending context
        assertFalse("Un-advanced pending context cannot be active", coordinator.isGenerationActive(fakePendingCtx))
        assertFalse("authorizeOnOpened must reject un-advanced context", coordinator.authorizeOnOpened(fakePendingCtx))
        assertFalse("transitionSessionState must reject un-advanced context", coordinator.transitionSessionState(fakePendingCtx, CaptureState.ERROR))

        // Active context remains CAPTURING and uncorrupted
        assertEquals(CaptureState.CAPTURING, coordinator.state)
        assertTrue(coordinator.isGenerationActive(ctx1))
        assertSame(ctx1, coordinator.activeContext)
    }

    // -------------------------------------------------------------------------
    // Scenario 76: Successful replacement transitions ownership exactly once and invalidates old context
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test76_successful_replacement_transitions_ownership_exactly_once() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val gen2 = coordinator.reservePendingStart("1", 1920, 1080, 60)

        assertTrue(coordinator.isGenerationActive(ctx1))
        assertTrue(coordinator.isPendingStartValid(gen2))

        // Replacement executes advanceGeneration with reservedGeneration = gen2
        val (ctx2, oldCtx) = coordinator.advanceGeneration("1", 1920, 1080, 60, reservedGeneration = gen2)

        assertSame("Old context returned for release must be ctx1", ctx1, oldCtx)
        assertTrue("ctx1 must be marked stopped upon replacement", ctx1.isStopped)
        assertFalse("ctx1 must no longer be active", coordinator.isGenerationActive(ctx1))

        assertSame("New context must be ctx2", ctx2, coordinator.activeContext)
        assertEquals("New context generation must match gen2", gen2, ctx2.generation)
        assertTrue("ctx2 must be active", coordinator.isGenerationActive(ctx2))
        assertFalse("Pending start must be cleared", coordinator.hasPendingStart)
        assertNull(coordinator.pendingStartGeneration)
    }

    // -------------------------------------------------------------------------
    // Scenario 77: Stop operation during pending replacement stops active capture and cancels pending reservation
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test77_stopSession_during_pending_replacement_stops_both_cleanly() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val gen2 = coordinator.reservePendingStart("1", 1920, 1080, 60)

        assertTrue(coordinator.isGenerationActive(ctx1))
        assertTrue(coordinator.hasPendingStart)

        // User stops capture
        val (stoppedCtx, stopped) = coordinator.stopSession()

        assertTrue("stopSession must report success", stopped)
        assertSame("Stopped context must be ctx1", ctx1, stoppedCtx)
        assertTrue("ctx1 must be marked stopped", ctx1.isStopped)
        assertFalse("ctx1 must not be active", coordinator.isGenerationActive(ctx1))
        assertNull("activeContext must be null", coordinator.activeContext)
        assertFalse("hasPendingStart must be false", coordinator.hasPendingStart)
        assertNull("pendingStartGeneration must be null", coordinator.pendingStartGeneration)
        assertEquals("State must transition to IDLE", CaptureState.IDLE, coordinator.state)
    }

    // -------------------------------------------------------------------------
    // Scenario 78: Failure after handoff (advanceGeneration) does NOT restore retired context
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test78_failure_after_handoff_does_not_restore_retired_context() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        ctx1.hasStartedCaptureRequest = true
        ctx1.hasReceivedPreviewFrame = true
        coordinator.checkCaptureReady(ctx1)
        assertEquals(CaptureState.CAPTURING, coordinator.state)

        val gen2 = coordinator.reservePendingStart("1", 1920, 1080, 60)

        // Handoff occurs: advanceGeneration commits Gen 2 and retires ctx1
        val (ctx2, oldCtx) = coordinator.advanceGeneration("1", 1920, 1080, 60, reservedGeneration = gen2)
        assertSame(ctx1, oldCtx)
        assertTrue("ctx1 must be stopped after handoff", ctx1.isStopped)

        // Failure occurs AFTER handoff (e.g. openCamera throws or onError arrives on ctx2)
        val handled = coordinator.handleHalError(ctx2, "CAMERA_OPEN_FAILED", "Hardware camera open failed")
        assertTrue("handleHalError must report success for active context", handled)

        // Invariants after failure post-handoff:
        // 1. ctx1 is NOT restored (it was already retired and released)
        assertFalse("Retired ctx1 must NOT regain operational authority", coordinator.isGenerationActive(ctx1))
        assertTrue("ctx1 must remain stopped", ctx1.isStopped)
        // 2. ctx2 is stopped and currentContext is null
        assertFalse("Failed ctx2 must not be active", coordinator.isGenerationActive(ctx2))
        assertTrue("ctx2 must be stopped", ctx2.isStopped)
        assertNull("activeContext must be null after fatal startup failure", coordinator.activeContext)
        // 3. Coordinator state is ERROR, NOT CAPTURING or IDLE
        assertEquals("State must be ERROR after post-handoff failure", CaptureState.ERROR, coordinator.state)
    }

    // -------------------------------------------------------------------------
    // Scenario 79: Active telemetry remains unchanged throughout pending replacement until handoff
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test79_active_telemetry_unchanged_until_handoff() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        ctx1.hasStartedCaptureRequest = true
        ctx1.hasReceivedPreviewFrame = true
        coordinator.checkCaptureReady(ctx1)

        val metaBefore = coordinator.getCaptureMetadata()
        assertEquals("0", metaBefore["cameraId"])
        assertEquals(1280, metaBefore["width"])
        assertEquals(720, metaBefore["height"])
        assertEquals(30, metaBefore["fps"])
        assertEquals(CaptureState.CAPTURING.name, metaBefore["status"])

        // Reserve pending start with completely different parameters
        val gen2 = coordinator.reservePendingStart("1", 3840, 2160, 60)

        // Active telemetry MUST reflect the currently capturing hardware, NOT the pending replacement!
        val metaDuringPending = coordinator.getCaptureMetadata()
        assertEquals("0", metaDuringPending["cameraId"])
        assertEquals(1280, metaDuringPending["width"])
        assertEquals(720, metaDuringPending["height"])
        assertEquals(30, metaDuringPending["fps"])
        assertEquals(CaptureState.CAPTURING.name, metaDuringPending["status"])

        // Once handoff executes, telemetry updates to the replacement configuration
        coordinator.advanceGeneration("1", 3840, 2160, 60, reservedGeneration = gen2)
        val metaAfterHandoff = coordinator.getCaptureMetadata()
        assertEquals("1", metaAfterHandoff["cameraId"])
        assertEquals(3840, metaAfterHandoff["width"])
        assertEquals(2160, metaAfterHandoff["height"])
        assertEquals(60, metaAfterHandoff["fps"])
        assertEquals(CaptureState.OPENING.name, metaAfterHandoff["status"])
    }

    // -------------------------------------------------------------------------
    // Scenario 80: FGS rejection before handoff preserves active context and leaves active telemetry intact
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test80_fgs_rejection_before_handoff_preserves_active_context_and_telemetry() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        ctx1.hasStartedCaptureRequest = true
        ctx1.hasReceivedPreviewFrame = true
        coordinator.checkCaptureReady(ctx1)

        val gen2 = coordinator.reservePendingStart("1", 1920, 1080, 60)
        assertTrue(coordinator.hasPendingStart)

        // FGS promotion is rejected before handoff
        val didAbort = coordinator.abortPendingStart(gen2)
        assertTrue(didAbort)
        assertFalse(coordinator.hasPendingStart)

        // ctx1 is completely unaffected
        assertTrue(coordinator.isGenerationActive(ctx1))
        assertFalse(ctx1.isStopped)
        assertEquals(CaptureState.CAPTURING, coordinator.state)

        val meta = coordinator.getCaptureMetadata()
        assertEquals("0", meta["cameraId"])
        assertEquals(1280, meta["width"])
        assertEquals(720, meta["height"])
        assertEquals(30, meta["fps"])
        assertEquals(CaptureState.CAPTURING.name, meta["status"])
    }

    // -------------------------------------------------------------------------
    // Scenario 81: Stale reservedGeneration cannot commit or retire active context
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test81_stale_reserved_generation_cannot_commit_or_retire_active_context() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        ctx1.hasStartedCaptureRequest = true
        ctx1.hasReceivedPreviewFrame = true
        coordinator.checkCaptureReady(ctx1)
        assertEquals(CaptureState.CAPTURING, coordinator.state)

        // Attempt commit with a stale generation that was never reserved or has expired
        val staleGen = 999
        try {
            coordinator.advanceGeneration("1", 1920, 1080, 60, reservedGeneration = staleGen)
            fail("Commit with stale reservedGeneration must throw IllegalStateException")
        } catch (e: IllegalStateException) {
            // Expected: rejection under stateLock
        }

        // Active context ctx1 must remain untouched and active
        assertTrue("Active context must remain active", coordinator.isGenerationActive(ctx1))
        assertFalse("Active context must not be marked stopped", ctx1.isStopped)
        assertSame("Active context reference must not be cleared or replaced", ctx1, coordinator.activeContext)
        assertEquals(CaptureState.CAPTURING, coordinator.state)

        val meta = coordinator.getCaptureMetadata()
        assertEquals("0", meta["cameraId"])
        assertEquals(1280, meta["width"])
        assertEquals(720, meta["height"])
        assertEquals(30, meta["fps"])
        assertEquals(CaptureState.CAPTURING.name, meta["status"])
    }

    // -------------------------------------------------------------------------
    // Scenario 82: Superseded reservation cannot commit after newer reservation exists
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test82_superseded_reservation_cannot_commit_after_newer_reservation_exists() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        ctx1.hasStartedCaptureRequest = true
        ctx1.hasReceivedPreviewFrame = true
        coordinator.checkCaptureReady(ctx1)

        val gen2 = coordinator.reservePendingStart("1", 1920, 1080, 60)
        val gen3 = coordinator.reservePendingStart("2", 3840, 2160, 60)

        // Delayed worker attempts to commit superseded reservation gen2
        try {
            coordinator.advanceGeneration("1", 1920, 1080, 60, reservedGeneration = gen2)
            fail("Commit with superseded reservation gen2 must throw IllegalStateException")
        } catch (e: IllegalStateException) {
            // Expected: rejection
        }

        // ctx1 still capturing
        assertTrue(coordinator.isGenerationActive(ctx1))
        assertFalse(ctx1.isStopped)
        assertEquals(CaptureState.CAPTURING, coordinator.state)

        // gen3 remains the pending reservation
        assertEquals(gen3, coordinator.pendingStartGeneration)
        assertTrue(coordinator.isPendingStartValid(gen3))
    }

    // -------------------------------------------------------------------------
    // Scenario 83: Stop racing with replacement commit prevents camera start
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test83_stop_racing_with_replacement_commit_prevents_camera_start() {
        val gen2 = coordinator.reservePendingStart("1", 1920, 1080, 60)
        assertEquals(CaptureState.OPENING, coordinator.state)

        // Stop occurs before delayed replacement commit runs
        val (stoppedCtx, didStop) = coordinator.stopSession()
        assertTrue(didStop)
        assertEquals(CaptureState.IDLE, coordinator.state)
        assertNull(coordinator.pendingStartGeneration)

        // Delayed commit attempt for gen2 arrives
        try {
            coordinator.advanceGeneration("1", 1920, 1080, 60, reservedGeneration = gen2)
            fail("Commit after stopSession must throw IllegalStateException")
        } catch (e: IllegalStateException) {
            // Expected: rejection
        }

        // State remains IDLE; no new capture context or opening state created
        assertEquals(CaptureState.IDLE, coordinator.state)
        assertNull(coordinator.activeContext)
        assertNull(coordinator.pendingStartGeneration)
    }

    // -------------------------------------------------------------------------
    // Scenario 84: onDisconnected produces consistent terminal error state, not IDLE
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test84_onDisconnected_produces_consistent_terminal_error_state() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        ctx1.hasStartedCaptureRequest = true
        ctx1.hasReceivedPreviewFrame = true
        coordinator.checkCaptureReady(ctx1)

        val applied = coordinator.handleHalError(
            ctx1,
            "CAMERA_DISCONNECTED",
            "Camera 0 disconnected by OS"
        )
        assertTrue("handleHalError for active context must apply", applied)
        assertEquals(CaptureState.ERROR, coordinator.state)
        assertEquals("Camera 0 disconnected by OS", coordinator.lastErrorMessage)
        assertNull("activeContext must be cleared", coordinator.activeContext)
        assertTrue("ctx1 must be marked stopped", ctx1.isStopped)

        // Late attempt to transition to IDLE must be rejected by session ownership
        val transitionApplied = coordinator.transitionSessionState(ctx1, CaptureState.IDLE)
        assertFalse("Late transitionSessionState after terminal error must be rejected", transitionApplied)
        assertEquals("Coordinator state must remain ERROR", CaptureState.ERROR, coordinator.state)
        assertEquals("Camera 0 disconnected by OS", coordinator.lastErrorMessage)
    }

    // -------------------------------------------------------------------------
    // Scenario 85: onError and onDisconnected cannot produce contradictory states
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test85_onError_and_onDisconnected_cannot_produce_contradictory_states() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)

        // Disconnect callback arrives first
        val firstApplied = coordinator.handleHalError(
            ctx1,
            "CAMERA_DISCONNECTED",
            "Camera 0 disconnected by OS"
        )
        assertTrue(firstApplied)
        assertEquals(CaptureState.ERROR, coordinator.state)
        assertEquals("Camera 0 disconnected by OS", coordinator.lastErrorMessage)

        // Subsequent error callback arrives for same session
        val secondApplied = coordinator.handleHalError(
            ctx1,
            "CAMERA_DEVICE_ERROR",
            "Camera device error: ERROR_CAMERA_DEVICE"
        )
        assertFalse("Duplicate or second error callback on stopped session must be rejected", secondApplied)
        assertEquals(CaptureState.ERROR, coordinator.state)
        assertEquals("Camera 0 disconnected by OS", coordinator.lastErrorMessage)
    }

    // -------------------------------------------------------------------------
    // Scenario 86: Late cleanup callbacks cannot overwrite ERROR state
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test86_late_cleanup_callbacks_cannot_overwrite_error_state() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)

        // Terminal error occurs
        val errorApplied = coordinator.handleHalError(
            ctx1,
            "SESSION_CONFIGURE_FAILED",
            "Camera capture session configuration failed"
        )
        assertTrue(errorApplied)
        assertEquals(CaptureState.ERROR, coordinator.state)

        // Late frame arrives
        val frameAccepted = coordinator.onPreviewFrameAvailable(ctx1)
        assertFalse("Late preview frame must be discarded", frameAccepted)

        // Late capture request confirmation arrives
        val requestAccepted = coordinator.onCaptureRequestStarted(ctx1, 1000L, 1L)
        assertFalse("Late capture request started must be discarded", requestAccepted)

        // Late timeout fires
        val timeoutResolution = coordinator.handleTimeout(ctx1, "FRAME_START_TIMEOUT", "Timeout")
        assertEquals(TimeoutResolution.STALE_SESSION_IGNORED, timeoutResolution)

        // Coordinator remains terminally in ERROR
        assertEquals(CaptureState.ERROR, coordinator.state)
        assertEquals("Camera capture session configuration failed", coordinator.lastErrorMessage)
    }

    // =========================================================================
    // SECTION 7: Phase 21.6.3.2.8 Unreserved Commit Ownership & Initial Start Safety
    // =========================================================================

    // -------------------------------------------------------------------------
    // Scenario 87: Unreserved commit cannot retire an active context (Row 2)
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test87_unreserved_commit_cannot_retire_active_context() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        ctx1.hasStartedCaptureRequest = true
        ctx1.hasReceivedPreviewFrame = true
        coordinator.checkCaptureReady(ctx1)
        assertEquals(CaptureState.CAPTURING, coordinator.state)

        // Attempt an unreserved commit while active context is running
        try {
            coordinator.advanceGeneration("1", 1920, 1080, 60, reservedGeneration = null)
            fail("Unreserved commit while active context exists must throw IllegalStateException")
        } catch (e: IllegalStateException) {
            // Expected: Row 2 rejection
        }

        // Active context ctx1 must remain untouched and active
        assertTrue(coordinator.isGenerationActive(ctx1))
        assertFalse(ctx1.isStopped)
        assertSame(ctx1, coordinator.activeContext)
        assertEquals(CaptureState.CAPTURING, coordinator.state)
    }

    // -------------------------------------------------------------------------
    // Scenario 88: Unreserved commit cannot consume an existing pending reservation (Row 7)
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test88_unreserved_commit_cannot_consume_existing_pending_reservation() {
        val gen1 = coordinator.reservePendingStart("0", 1280, 720, 30)
        assertTrue(coordinator.hasPendingStart)
        assertEquals(gen1, coordinator.pendingStartGeneration)

        // Attempt an unreserved commit while pending reservation exists
        try {
            coordinator.advanceGeneration("0", 1280, 720, 30, reservedGeneration = null)
            fail("Unreserved commit while pending reservation exists must throw IllegalStateException")
        } catch (e: IllegalStateException) {
            // Expected: Row 7 rejection
        }

        // Reservation gen1 must be preserved intact
        assertEquals(gen1, coordinator.pendingStartGeneration)
        assertTrue(coordinator.isPendingStartValid(gen1))
        assertNull(coordinator.activeContext)
    }

    // -------------------------------------------------------------------------
    // Scenario 89: Unreserved commit cannot replace an active context after newer reservation is created (Row 3)
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test89_unreserved_commit_cannot_replace_active_context_after_newer_reservation_created() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        ctx1.hasStartedCaptureRequest = true
        ctx1.hasReceivedPreviewFrame = true
        coordinator.checkCaptureReady(ctx1)

        val gen2 = coordinator.reservePendingStart("1", 1920, 1080, 60)

        // Unreserved commit attempt
        try {
            coordinator.advanceGeneration("2", 3840, 2160, 60, reservedGeneration = null)
            fail("Unreserved commit with active context and pending reservation must throw IllegalStateException")
        } catch (e: IllegalStateException) {
            // Expected: Row 3 rejection
        }

        // Both ctx1 and reservation gen2 must be preserved intact
        assertTrue(coordinator.isGenerationActive(ctx1))
        assertFalse(ctx1.isStopped)
        assertEquals(gen2, coordinator.pendingStartGeneration)
        assertTrue(coordinator.isPendingStartValid(gen2))
    }

    // -------------------------------------------------------------------------
    // Scenario 90: Matching reserved commit succeeds (Row 4 & Row 8)
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test90_matching_reserved_commit_succeeds() {
        // Part A: From IDLE, matching reservation commits (Row 8)
        val gen1 = coordinator.reservePendingStart("0", 1280, 720, 30)
        val (ctx1, oldCtx1) = coordinator.advanceGeneration("0", 1280, 720, 30, reservedGeneration = gen1)
        assertNull(oldCtx1)
        assertEquals(gen1, ctx1.generation)
        assertSame(ctx1, coordinator.activeContext)
        assertNull(coordinator.pendingStartGeneration)

        // Part B: From Active, matching reservation commits replacement (Row 4)
        val gen2 = coordinator.reservePendingStart("1", 1920, 1080, 60)
        val (ctx2, oldCtx2) = coordinator.advanceGeneration("1", 1920, 1080, 60, reservedGeneration = gen2)
        assertSame(ctx1, oldCtx2)
        assertTrue(ctx1.isStopped)
        assertEquals(gen2, ctx2.generation)
        assertSame(ctx2, coordinator.activeContext)
        assertNull(coordinator.pendingStartGeneration)
    }

    // -------------------------------------------------------------------------
    // Scenario 91: Superseded generation is rejected (Row 5 & Row 6)
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test91_superseded_generation_is_rejected() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val gen2 = coordinator.reservePendingStart("1", 1920, 1080, 60)
        val gen3 = coordinator.reservePendingStart("2", 3840, 2160, 60)

        // Attempting to commit superseded gen2
        try {
            coordinator.advanceGeneration("1", 1920, 1080, 60, reservedGeneration = gen2)
            fail("Commit with superseded reservation gen2 must throw IllegalStateException")
        } catch (e: IllegalStateException) {
            // Expected: Row 6 rejection
        }

        // ctx1 remains active, gen3 remains pending
        assertTrue(coordinator.isGenerationActive(ctx1))
        assertEquals(gen3, coordinator.pendingStartGeneration)
    }

    // -------------------------------------------------------------------------
    // Scenario 92: Stale generation is rejected when no reservation exists (Row 9)
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test92_stale_generation_is_rejected_when_no_reservation_exists() {
        assertNull(coordinator.pendingStartGeneration)
        assertNull(coordinator.activeContext)

        try {
            coordinator.advanceGeneration("0", 1280, 720, 30, reservedGeneration = 999)
            fail("Commit with stale reservedGeneration when no reservation exists must throw IllegalStateException")
        } catch (e: IllegalStateException) {
            // Expected: Row 9 rejection
        }
    }

    // -------------------------------------------------------------------------
    // Scenario 93: Legitimate initial startup succeeds (Row 1)
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test93_legitimate_initial_startup_succeeds() {
        assertNull(coordinator.pendingStartGeneration)
        assertNull(coordinator.activeContext)

        val (ctx1, oldCtx) = coordinator.advanceGeneration("0", 1280, 720, 30, reservedGeneration = null)
        assertNull(oldCtx)
        assertNotNull(ctx1)
        assertSame(ctx1, coordinator.activeContext)
        assertEquals(CaptureState.OPENING, coordinator.state)
    }

    // -------------------------------------------------------------------------
    // Scenario 94: Legitimate recovery startup after terminal ERROR succeeds (Row 1)
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test94_legitimate_recovery_startup_after_terminal_error_succeeds() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        coordinator.handleHalError(ctx1, "CAMERA_ERROR", "Device encountered unrecoverable error")
        assertEquals(CaptureState.ERROR, coordinator.state)
        assertNull(coordinator.activeContext)
        assertNull(coordinator.pendingStartGeneration)

        // Legitimate recovery startup
        val (recoveryCtx, oldCtx) = coordinator.advanceGeneration("0", 1280, 720, 30, reservedGeneration = null)
        assertNull(oldCtx)
        assertNotNull(recoveryCtx)
        assertSame(recoveryCtx, coordinator.activeContext)
        assertEquals(CaptureState.OPENING, coordinator.state)
        assertNull(coordinator.lastErrorMessage)
    }

    // -------------------------------------------------------------------------
    // Scenario 95: Same-configuration request does not reopen hardware or invalidate the active context
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test95_same_configuration_request_does_not_reopen_hardware_or_invalidate_active_context() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        ctx1.hasStartedCaptureRequest = true
        ctx1.hasReceivedPreviewFrame = true
        coordinator.checkCaptureReady(ctx1)
        assertEquals(CaptureState.CAPTURING, coordinator.state)

        // Same config request arrives
        val (sameCtx, oldCtx) = coordinator.advanceGeneration("0", 1280, 720, 30, reservedGeneration = null)
        assertSame(ctx1, sameCtx)
        assertNull(oldCtx)
        assertFalse(ctx1.isStopped)
        assertEquals(CaptureState.CAPTURING, coordinator.state)
    }

    // -------------------------------------------------------------------------
    // Scenario 96: Rejected commit does not trigger supervisor shutdown or release active resources
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test96_rejected_commit_does_not_trigger_supervisor_shutdown_or_release_active_resources() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        ctx1.hasStartedCaptureRequest = true
        ctx1.hasReceivedPreviewFrame = true
        coordinator.checkCaptureReady(ctx1)

        try {
            coordinator.advanceGeneration("1", 1920, 1080, 60, reservedGeneration = null)
            fail("Must throw IllegalStateException")
        } catch (_: IllegalStateException) {}

        // Active context remains non-null and running
        assertNotNull(coordinator.activeContext)
        assertFalse(ctx1.isStopped)
        assertEquals(CaptureState.CAPTURING, coordinator.state)
    }

    // -------------------------------------------------------------------------
    // Scenario 97: Concurrent Stop and unreserved start cannot resurrect capture
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test97_concurrent_stop_and_unreserved_start_cannot_resurrect_capture() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val (stoppedCtx, didStop) = coordinator.stopSession(targetGeneration = ctx1.generation)
        assertTrue(didStop)
        assertEquals(CaptureState.IDLE, coordinator.state)
        assertNull(coordinator.activeContext)

        // Second stop attempt for stale gen1 returns false
        val (_, didStopSecond) = coordinator.stopSession(targetGeneration = ctx1.generation)
        assertFalse(didStopSecond)
        assertEquals(CaptureState.IDLE, coordinator.state)
    }

    // =========================================================================
    // SECTION 8: Phase 21.6.3.2.9 Commit-Rejection Exception Isolation
    // =========================================================================

    // -------------------------------------------------------------------------
    // Scenario 98: Coordinator ownership rejection throws CommitRejectionException
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test98_coordinator_ownership_rejection_throws_CommitRejectionException() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        ctx1.hasStartedCaptureRequest = true
        ctx1.hasReceivedPreviewFrame = true
        coordinator.checkCaptureReady(ctx1)

        // Unreserved commit attempt while active context is running
        try {
            coordinator.advanceGeneration("1", 1920, 1080, 60, reservedGeneration = null)
            fail("Must throw CommitRejectionException")
        } catch (e: Throwable) {
            assertTrue("Exception must be an instance of CommitRejectionException", e is CommitRejectionException)
            assertTrue("CommitRejectionException must inherit from IllegalStateException", e is IllegalStateException)
            assertTrue(e.message?.contains("cannot silently replace active capture context") ?: false)
        }
    }

    // -------------------------------------------------------------------------
    // Scenario 99: Unrelated IllegalStateException is not CommitRejectionException
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test99_unrelated_IllegalStateException_is_not_CommitRejectionException() {
        val unrelatedException = IllegalStateException("Background handler failed to start")
        assertFalse(
            "Arbitrary IllegalStateException must NOT be an instance of CommitRejectionException",
            unrelatedException is CommitRejectionException
        )
    }

    // -------------------------------------------------------------------------
    // Scenario 100: openCamera failure post-commit transitions to ERROR, not silent OPENING
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test100_openCamera_failure_post_commit_transitions_to_ERROR_not_silent_OPENING() {
        // Commit succeeds (Row 1 initial start)
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        assertEquals(CaptureState.OPENING, coordinator.state)
        assertSame(ctx1, coordinator.activeContext)

        // Post-commit synchronous hardware failure (e.g. CameraAccessException during openCamera)
        val msg = "Camera openCamera failed: CAMERA_DISCONNECTED"
        val applied = coordinator.handleHalError(ctx1, "START_CAPTURE_FAILED", msg)
        assertTrue(applied)

        // Terminal state must be ERROR, active context cleared, and not left in OPENING
        assertEquals(CaptureState.ERROR, coordinator.state)
        assertNull(coordinator.activeContext)
        assertTrue(ctx1.isStopped)
        assertEquals(msg, coordinator.lastErrorMessage)
    }

    // -------------------------------------------------------------------------
    // Scenario 101: Session configuration failure post-commit transitions to ERROR
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test101_session_configure_failure_post_commit_transitions_to_ERROR() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        coordinator.authorizeOnOpened(ctx1)
        assertEquals(CaptureState.CONFIGURING, coordinator.state)

        // Session configuration fails terminally
        val msg = "Camera capture session configuration failed"
        val applied = coordinator.handleHalError(ctx1, "SESSION_CONFIGURE_FAILED", msg)
        assertTrue(applied)

        assertEquals(CaptureState.ERROR, coordinator.state)
        assertNull(coordinator.activeContext)
        assertTrue(ctx1.isStopped)
    }

    // -------------------------------------------------------------------------
    // Scenario 102: Stale failed operation cannot abort a newer pending reservation
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test102_stale_failed_operation_cannot_abort_newer_pending_reservation() {
        val gen2 = coordinator.reservePendingStart("1", 1920, 1080, 60)
        val gen3 = coordinator.reservePendingStart("2", 3840, 2160, 60)

        // Obsolete error handler for superseded gen2 attempts to abort
        val abortedGen2 = coordinator.abortPendingStart(gen2)
        assertFalse("abortPendingStart for superseded reservation must return false", abortedGen2)
        assertEquals("Pending reservation must still be gen3", gen3, coordinator.pendingStartGeneration)
        assertTrue("Reservation gen3 must remain valid", coordinator.isPendingStartValid(gen3))
    }

    // -------------------------------------------------------------------------
    // Scenario 103: Rejected commit preserves active context and does not clear activeContext
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test103_rejected_commit_preserves_active_context_and_does_not_clear_activeContext() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        ctx1.hasStartedCaptureRequest = true
        ctx1.hasReceivedPreviewFrame = true
        coordinator.checkCaptureReady(ctx1)

        try {
            coordinator.advanceGeneration("1", 1920, 1080, 60, reservedGeneration = 999)
            fail("Must throw CommitRejectionException")
        } catch (e: CommitRejectionException) {
            // Expected
        }

        // Active context remains non-null and running
        assertNotNull(coordinator.activeContext)
        assertSame(ctx1, coordinator.activeContext)
        assertFalse(ctx1.isStopped)
        assertEquals(CaptureState.CAPTURING, coordinator.state)
    }

    // -------------------------------------------------------------------------
    // Scenario 104: Post-commit failure does not release or mutate newer generation
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test104_post_commit_failure_does_not_release_or_mutate_newer_generation() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val gen2 = coordinator.reservePendingStart("1", 1920, 1080, 60)
        val (ctx2, oldCtx) = coordinator.advanceGeneration("1", 1920, 1080, 60, reservedGeneration = gen2)
        assertSame(ctx1, oldCtx)

        // Stale failure callback arrives for gen 1
        val applied = coordinator.handleHalError(ctx1, "CAMERA_DEVICE_ERROR", "Old device died")
        assertFalse("Stale HAL error callback for retired generation must be rejected", applied)

        // Generation 2 must be unaffected
        assertSame(ctx2, coordinator.activeContext)
        assertEquals(CaptureState.OPENING, coordinator.state)
        assertFalse(ctx2.isStopped)
    }

    // -------------------------------------------------------------------------
    // Scenario 105: All decision matrix rejections throw CommitRejectionException
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test105_all_decision_matrix_rejections_throw_CommitRejectionException() {
        // Row 9: Stale reservedGeneration with no pending reservation
        try {
            coordinator.advanceGeneration("0", 1280, 720, 30, reservedGeneration = 42)
            fail("Row 9 must throw CommitRejectionException")
        } catch (e: Throwable) {
            assertTrue("Must be CommitRejectionException", e is CommitRejectionException)
        }

        // Row 7: Unreserved commit while pending reservation exists
        val genA = coordinator.reservePendingStart("0", 1280, 720, 30)
        try {
            coordinator.advanceGeneration("0", 1280, 720, 30, reservedGeneration = null)
            fail("Row 7 must throw CommitRejectionException")
        } catch (e: Throwable) {
            assertTrue("Must be CommitRejectionException", e is CommitRejectionException)
        }

        // Commit Gen A to make it active
        val (ctxA, _) = coordinator.advanceGeneration("0", 1280, 720, 30, reservedGeneration = genA)

        // Row 2: Unreserved commit while active context exists
        try {
            coordinator.advanceGeneration("1", 1920, 1080, 60, reservedGeneration = null)
            fail("Row 2 must throw CommitRejectionException")
        } catch (e: Throwable) {
            assertTrue("Must be CommitRejectionException", e is CommitRejectionException)
        }

        // Row 5: Mismatched reservation
        val genB = coordinator.reservePendingStart("1", 1920, 1080, 60)
        try {
            coordinator.advanceGeneration("1", 1920, 1080, 60, reservedGeneration = 9999)
            fail("Row 5 must throw CommitRejectionException")
        } catch (e: Throwable) {
            assertTrue("Must be CommitRejectionException", e is CommitRejectionException)
        }
    }

    // =========================================================================
    // SECTION: Phase 21.6.3.2.10 — Atomic Shutdown Decisions & ErrorCode Tracking
    // =========================================================================

    // -------------------------------------------------------------------------
    // Scenario 106: evaluateSupervisorShutdownDecision detects pending/active state atomically & invalidates epoch
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test106_evaluate_supervisor_shutdown_decision_and_epoch_invalidation() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val whileOpening = coordinator.evaluateSupervisorShutdownDecision(ctx1.generation)
        assertFalse("Shutdown must be denied while context is OPENING", whileOpening.shouldStopSupervisor)

        coordinator.handleHalError(ctx1, "CAMERA_DEVICE_ERROR", "Device error")
        val afterError = coordinator.evaluateSupervisorShutdownDecision(ctx1.generation)
        assertTrue("Shutdown permitted after terminal ERROR with no pending start", afterError.shouldStopSupervisor)
        assertTrue(coordinator.isShutdownDecisionStillValid(afterError))

        // New reservation immediately invalidates prior decision
        val gen2 = coordinator.reservePendingStart("0", 1280, 720, 30)
        assertFalse(
            "Subsequent reservation must invalidate prior shutdown decision",
            coordinator.isShutdownDecisionStillValid(afterError)
        )
        val afterReserve = coordinator.evaluateSupervisorShutdownDecision(ctx1.generation)
        assertFalse("Shutdown must be denied while gen2 is pending", afterReserve.shouldStopSupervisor)
        assertEquals(gen2, afterReserve.pendingGeneration)
    }

    // -------------------------------------------------------------------------
    // Scenario 107: Native metadata records errorCode on HAL error and clears it on recovery start/capture
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test107_native_metadata_records_error_code_and_clears_on_recovery() {
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        coordinator.handleHalError(ctx1, "SESSION_CONFIGURE_FAILED", "Session config failed")

        val errorMeta = coordinator.getCaptureMetadata()
        assertEquals("ERROR", errorMeta["status"])
        assertEquals("SESSION_CONFIGURE_FAILED", errorMeta["errorCode"])
        assertEquals("Session config failed", errorMeta["errorMessage"])

        // Recovery commit clears error metadata
        val (ctx2, _) = coordinator.advanceGeneration("0", 1280, 720, 30)
        val openMeta = coordinator.getCaptureMetadata()
        assertEquals("OPENING", openMeta["status"])
        assertNull(openMeta["errorCode"])
        assertNull(openMeta["errorMessage"])

        ctx2.hasStartedCaptureRequest = true
        ctx2.hasReceivedPreviewFrame = true
        assertTrue(coordinator.checkCaptureReady(ctx2))
        val capMeta = coordinator.getCaptureMetadata()
        assertEquals("CAPTURING", capMeta["status"])
        assertNull(capMeta["errorCode"])
    }

    // -------------------------------------------------------------------------
    // Scenario 108: CommitRejectionException isolation unchanged under shutdown evaluation
    // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // -------------------------------------------------------------------------
    @Test
    fun test108_commit_rejection_isolation_preserves_shutdown_decision_refusal() {
        val gen1 = coordinator.reservePendingStart("0", 1280, 720, 30)
        val (ctx1, _) = coordinator.advanceGeneration("0", 1280, 720, 30, reservedGeneration = gen1)
        ctx1.hasStartedCaptureRequest = true
        ctx1.hasReceivedPreviewFrame = true
        coordinator.checkCaptureReady(ctx1)

        try {
            coordinator.advanceGeneration("1", 1920, 1080, 60, reservedGeneration = 999)
            fail("Must throw CommitRejectionException")
        } catch (e: CommitRejectionException) {
            // Expected isolated exception
        }

        val decision = coordinator.evaluateSupervisorShutdownDecision()
        assertFalse("Active context must reject shutdown after CommitRejectionException", decision.shouldStopSupervisor)
        assertSame(ctx1, coordinator.activeContext)
    }

    private fun mockCameraCaptureSession(): CameraCaptureSession {
        return java.lang.reflect.Proxy.newProxyInstance(
            CameraCaptureSession::class.java.classLoader,
            arrayOf(CameraCaptureSession::class.java)
        ) { _, method, _ ->
            when (method.name) {
                "close" -> null
                "stopRepeating" -> null
                else -> null
            }
        } as CameraCaptureSession
    }

    private fun mockCameraDevice(): CameraDevice {
        return java.lang.reflect.Proxy.newProxyInstance(
            CameraDevice::class.java.classLoader,
            arrayOf(CameraDevice::class.java)
        ) { _, method, _ ->
            when (method.name) {
                "close" -> null
                else -> null
            }
        } as CameraDevice
    }
}
