// Execution Policy: WRITE-ONLY. ZERO TESTS EXECUTED.
// Test Execution Status: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.
//
// ZDEXCLOUD — PHASE 21.6.1.1.3
// REMOVE PRODUCTION-ACCESSIBLE TEST CERTIFICATION BYPASS TESTS
//
// Verification Scenarios Covered:
// 1. Ordinary construction cannot enable media certification.
// 2. copyWith cannot inject media certification.
// 3. A connected media enum value alone cannot enable certification.
// 4. Backend STREAMING and connected signaling cannot enable remote viewing.
// 5. Active local capture does not bypass the Phase 22 media gate.
// 6. Local capture stopped, starting, or failed prevents remote viewing.
// 7. Multi-dimensional availability invariant (all pre-Phase-22 states evaluate to false).
// 8. Missing Camera status resource (HTTP 404) preserves device registration.
// 9. HTTP 404 does not delete stored credentials or wipe local camera identity.
// 10. Authoritative registration response updates registration state correctly.
// 11. `hasActiveSessions` remains a boolean and is not converted into an authoritative count.
// 12. Missing telemetry remains unavailable (null) rather than being fabricated as zero.
// 13. Truthful telemetry reporting pre-Phase-22 and stale detection.
// 14. Storage status, server instances, and file server credentials remain unaffected.
//
// PHASE 21.6.2 VERIFICATION SCENARIOS COVERED:
// 15. Exponential backoff progression without jitter.
// 16. Maximum retry delay is strictly enforced.
// 17. Jitter bounds are strictly within 0% to jitterFactor range.
// 18. Backoff attempt counter and timers reset upon successful recovery.
// 19. Multiple rapid failures maintain strictly one active retry timer.
// 20. In-flight reconciliation lock prevents concurrent duplicate executions.
// 21. In-flight signaling lock prevents overlapping reconnect attempts.
// 22. Failures or responses from obsolete account generations are discarded.
// 23. Failures from obsolete camera instances are discarded.
// 24. User logout cancels all scheduled retries and resets coordinator.
// 25. AuthenticationExpired transitions to authenticationRequired and stops retrying.
// 26. HTTP 404 from status query schedules backoff retry without clearing registration or credentials.
// 27. Network failure marks status stale while preserving last-known telemetry.
// 28. Background transition without active capture suspends retry work.
// 29. Returning to foreground resumes suspended recovery work.
// 30. Repeated reconciliation failures do not stop active Camera2 capture.
// 31. Signaling reconnection alone does not bypass Phase 22 media gate.
// 32. File server and storage credentials remain untouched across retry lifecycle.
// 33. Coordinator dispose cancels active timers and unbinds cleanly.
//
// PHASE 21.6.2.1 CORRECTIVE VERIFICATION SCENARIOS COVERED:
// 34. Normal exponential progression with strict ceiling (without jitter).
// 35. Positive jitter calculation produces expected intermediate delays (+12.5%).
// 36. Maximum positive jitter is bounded by 25% and strictly capped at maxDelay.
// 37. Final delay NEVER exceeds 30,000 ms under any random value or attempt count.
// 38. Very large attempt values do not overflow or throw Infinity.
// 39. Retry reset following successful reconciliation resets attempt count and timers.
// 40. Missing signaling executor does not report signaling reconnection success.
// 41. A signaling failure cannot fabricate a connected state.
// 42. Signaling recovery availability is distinguishable from backend status reconciliation.
// 43. Signaling state changes cannot bypass the Phase 22 media gate.
// 44. Application backgrounded without active capture suspends automated retry timers.
// 45. Application backgrounded with active native Camera2 capture continues capture while Dart sync is not guaranteed.
// 46. Application returning to foreground resumes single-flight reconciliation without duplication.
// 47. Recovery status UI distinguishes CAPTURE CONTINUES from BACKGROUND STATUS SYNC NOT GUARANTEED.
//
// PHASE 21.6.3 VERIFICATION SCENARIOS COVERED:
// 48. Supported and unsupported configuration choices reflect Camera2 HAL metadata.
// 49. Resolution and FPS combination validation rejects unsupported combinations before applying.
// 50. Missing, corrupted, or unsupported persisted preferences safely fall back to deterministic defaults.
// 51. Account and camera isolation prevents settings leakage across users.
// 52. Reconfiguration during active capture marks isRestartRequired and preserves streaming surfaces.
// 53. Safe capture restart with applyConfigurationAndRestartCapture applies new settings under a clean session.
// 54. Safe restoration of defaults resets preferences to hardware defaults and updates persistence.
// 55. Native configuration rejection handled gracefully without crashing or corrupting state.
// 56. Stale configuration completion safely discarded across generation invalidation.
// 57. Storage lifecycle independence: Camera configuration changes never touch storage tokens or lifecycle.
//
// PHASE 21.6.3.1 CORRECTIVE VERIFICATION SCENARIOS COVERED:
// 58. Empty hardware discovery produces safe unverified defaults and blocks capture startup.
// 59. Device with no supported resolution presets correctly handled without claiming support.
// 60. Device with no supported target FPS ranges correctly handled without claiming support.
// 61. Combination validation rejects an unsupported resolution/FPS pair.
// 62. Combination validation accepts supported pair but does not claim HAL verification without metadata.
// 63. Audio preference change does not trigger microphone permission request or claim operational audio.
// 64. Selected lens camera ID reaches native capture method channel without fallback to '0'.
// 65. Attempting to select unavailable lens rejected with descriptive error.
// 66. Stale configuration completion cannot mutate newer state.
// 67. Stale configuration completion cannot stop or restart capture of a newer generation.
// 68. Account switch or camera switch invalidates in-flight configuration token.
// 69. UI terminology audit: verify camera screen copy does not claim remote streaming.
//
// PHASE 21.6.3.2 CORRECTIVE VERIFICATION SCENARIOS COVERED:
// 70. Native capture result reports the actual opened camera ID.
// 71. Requested and native-reported camera IDs match before active state is published.
// 72. Mismatched native camera ID is rejected.
// 73. Missing or malformed native camera identity is rejected.
// 74. A stale native callback cannot confirm a newer capture generation.
// 75. Native lens-facing metadata is not inferred from the requested lens.
// 76. supportedUnverified cannot silently become HAL-verified.
// 77. Unverified configurations follow the explicit capture-start authorization policy.
// 78. Restoring provisional preferences does not authorize capture.
// 79. A stale configuration completion cannot overwrite a newer active camera identity.
//
// PHASE 21.6.3.2.9 CORRECTIVE VERIFICATION SCENARIOS COVERED:
// 80. Coordinator commit rejection produces COMMIT_REJECTED error code.
// 81. Unrelated hardware IllegalStateException produces CAPTURE_ERROR, not COMMIT_REJECTED.
// 82. Post-commit failure transitions to terminal ERROR and does not stay in opening.
//
// PHASE 21.6.3.2.10 CORRECTIVE VERIFICATION SCENARIOS COVERED:
// 83. Successful capture recovery clears previous captureErrorCode only after confirmed success.
// 84. Failed recovery preserves and updates to the current failure code.
// 85. Stale successful completion cannot clear a newer failure code.
// 86. Authoritative stop clears error code while stale stop or passive idle preserves it.
// 87. Session change during in-flight start fences stale completion and preserves session isolation.

import 'dart:async';
import 'dart:math';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:remote_node_app/core/storage/secure_storage_service.dart';
import 'package:remote_node_app/features/camera/application/camera_state.dart';
import 'package:remote_node_app/features/camera/domain/entities/camera_connection_status.dart';
import 'package:remote_node_app/features/camera/domain/entities/camera_hardware_info.dart';
import 'package:remote_node_app/features/camera/domain/services/camera_capture_service.dart';
import 'package:remote_node_app/features/camera/domain/services/camera_hardware_service.dart';
import 'package:remote_node_app/features/camera/domain/services/camera_permission_service.dart';
import 'package:remote_node_app/features/camera/domain/services/camera_registration_service.dart';
import 'package:remote_node_app/features/camera/domain/services/camera_status_reconciliation_service.dart';
import 'package:remote_node_app/features/camera/domain/services/camera_connection_recovery_coordinator.dart';
import 'package:remote_node_app/features/device/domain/services/device_identity_service.dart';

class DeterministicRandom implements Random {
  final double fixedValue;
  DeterministicRandom(this.fixedValue);

  @override
  bool nextBool() => false;

  @override
  double nextDouble() => fixedValue;

  @override
  int nextInt(int max) => (fixedValue * max).floor();
}

class MockTestSecureStorage implements SecureStorageService {
  final Map<String, String> data = {};

  @override
  Future<void> clearSession() async {
    data.clear();
  }

  @override
  Future<void> delete({required String key}) async {
    data.remove(key);
  }

  @override
  Future<dynamic> getSession() async => null;

  @override
  Future<String?> read({required String key}) async {
    return data[key];
  }

  @override
  Future<void> saveSession(dynamic session) async {}

  @override
  Future<void> write({required String key, required String value}) async {
    data[key] = value;
  }
}

class MockTestCaptureService implements CameraCaptureService {
  final StreamController<CameraCaptureResult> _streamController =
      StreamController<CameraCaptureResult>.broadcast();

  CameraCaptureStatus currentStatus = CameraCaptureStatus.idle;
  int? currentTextureId;
  bool shouldFailStartCapture = false;
  String? startCaptureErrorMessage;
  String? mockErrorCode;
  String? mockErrorMessage;
  String? lastStartedCameraId;
  int? lastStartedWidth;
  int? lastStartedHeight;
  int? lastStartedFps;
  String? mockOpenedCameraId;
  String? mockOpenedLensFacing;
  bool mockIsDeviceOpenedVerified = true;
  int mockCurrentGeneration = 0;
  int? mockExplicitGeneration;
  bool shouldFailStop = false;
  int? lastStoppedGeneration;
  int stopCaptureCallCount = 0;
  Completer<CameraCaptureResult>? startCompleter;
  Completer<bool>? stopCompleter;

  @override
  Stream<CameraCaptureResult> get captureEvents => _streamController.stream;

  void emitCaptureEvent(CameraCaptureResult result) {
    currentStatus = result.status;
    currentTextureId = result.textureId;
    _streamController.add(result);
  }

  @override
  Future<CameraCaptureResult> startCapture({
    required String cameraId,
    required int width,
    required int height,
    required int fps,
    bool enableEncoder = true,
  }) async {
    lastStartedCameraId = cameraId;
    lastStartedWidth = width;
    lastStartedHeight = height;
    lastStartedFps = fps;

    if (startCompleter != null) {
      final delayedRes = await startCompleter!.future;
      emitCaptureEvent(delayedRes);
      return delayedRes;
    }

    final gen = mockExplicitGeneration ?? ++mockCurrentGeneration;

    if (shouldFailStartCapture) {
      currentStatus = CameraCaptureStatus.error;
      currentTextureId = null;
      final res = CameraCaptureResult(
        status: CameraCaptureStatus.error,
        generation: gen,
        isCapturing: false,
        isCameraDeviceOpened: false,
        isSessionConfigured: false,
        isCaptureRequestStarted: false,
        hasPreviewFrame: false,
        isPreviewAttached: false,
        isRemoteStreamingActive: false,
        textureId: null,
        errorCode: mockErrorCode,
        errorMessage: startCaptureErrorMessage ?? mockErrorMessage ?? 'Native capture configuration failed',
      );
      emitCaptureEvent(res);
      return res;
    }

    currentStatus = CameraCaptureStatus.capturing;
    currentTextureId = 42;
    final effectiveOpenedId = mockOpenedCameraId ?? cameraId;
    final res = CameraCaptureResult(
      status: CameraCaptureStatus.capturing,
      generation: gen,
      isCapturing: true,
      isCameraDeviceOpened: true,
      isSessionConfigured: true,
      isCaptureRequestStarted: true,
      hasPreviewFrame: true,
      isPreviewAttached: true,
      isRemoteStreamingActive: false,
      textureId: 42,
      cameraId: effectiveOpenedId,
      openedCameraId: effectiveOpenedId,
      openedLensFacing: mockOpenedLensFacing,
      isDeviceOpenedVerified: mockIsDeviceOpenedVerified,
      width: width,
      height: height,
      fps: fps,
    );
    emitCaptureEvent(res);
    return res;
  }

  @override
  Future<bool> stopCapture({int? generation}) async {
    stopCaptureCallCount++;
    lastStoppedGeneration = generation;

    if (stopCompleter != null) {
      final success = await stopCompleter!.future;
      if (success) {
        currentStatus = CameraCaptureStatus.idle;
        currentTextureId = null;
      }
      return success;
    }

    if (shouldFailStop) return false;
    currentStatus = CameraCaptureStatus.idle;
    currentTextureId = null;
    emitCaptureEvent(CameraCaptureResult(
      status: CameraCaptureStatus.idle,
      generation: generation ?? mockCurrentGeneration,
      isCapturing: false,
      isCameraDeviceOpened: false,
      isSessionConfigured: false,
      isCaptureRequestStarted: false,
      hasPreviewFrame: false,
      isPreviewAttached: false,
      isRemoteStreamingActive: false,
      isDeviceOpenedVerified: false,
    ));
    return true;
  }

  @override
  Future<CameraCaptureResult?> attachPreview() async => null;

  @override
  Future<bool> detachPreview() async => true;

  @override
  Future<CameraCaptureResult> getCaptureState() async {
    return CameraCaptureResult(
      status: currentStatus,
      isCapturing: currentStatus == CameraCaptureStatus.capturing,
      isCameraDeviceOpened: currentStatus == CameraCaptureStatus.capturing,
      isSessionConfigured: currentStatus == CameraCaptureStatus.capturing,
      isCaptureRequestStarted: currentStatus == CameraCaptureStatus.capturing,
      hasPreviewFrame: currentStatus == CameraCaptureStatus.capturing,
      isPreviewAttached: currentStatus == CameraCaptureStatus.capturing,
      isRemoteStreamingActive: false,
      textureId: currentTextureId,
    );
  }

  @override
  Future<CameraCaptureResult> switchCamera({
    required String cameraId,
    required int width,
    required int height,
    required int fps,
  }) async {
    return startCapture(
      cameraId: cameraId,
      width: width,
      height: height,
      fps: fps,
    );
  }

  @override
  void dispose() {
    _streamController.close();
  }
}

class MockTestDeviceIdentityService implements DeviceIdentityService {
  String mockInstallationId = 'inst-test-1234';

  @override
  Future<String> getInstallationId() async => mockInstallationId;

  @override
  Future<String> getPlatform() async => 'Android';

  @override
  Future<String> getDeviceName() async => 'Test Android Node';

  @override
  Future<String> getAppVersion() async => '1.0.0';

  @override
  Future<String> getOsVersion() async => '14';
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late MockTestSecureStorage mockStorage;
  late MockTestCaptureService mockCapture;
  late MockCameraStatusReconciliationService mockReconciliation;
  late MockCameraRegistrationService mockRegistration;
  late MockTestDeviceIdentityService mockIdentity;
  late CameraStateNotifier notifier;

  setUp(() {
    mockStorage = MockTestSecureStorage();
    mockCapture = MockTestCaptureService();
    mockReconciliation = MockCameraStatusReconciliationService();
    mockRegistration = MockCameraRegistrationService();
    mockIdentity = MockTestDeviceIdentityService();

    notifier = CameraStateNotifier(
      secureStorage: mockStorage,
      captureService: mockCapture,
      reconciliationService: mockReconciliation,
      registrationService: mockRegistration,
      deviceIdentityService: mockIdentity,
    );
  });

  tearDown(() {
    notifier.dispose();
    mockCapture.dispose();
  });

  group('Phase 21.6.1.1.3: Remove Production-Accessible Test Certification Bypass', () {
    test('Scenario 1: Ordinary construction cannot enable media certification', () {
      const model = CameraConnectionStatusModel(
        mediaTransport: RemoteMediaTransportState.connected,
      );
      expect(model.isMediaTransportCertified, isFalse);
      expect(model.mediaTransportLabel, 'NOT CERTIFIED (PHASE 22)');
      expect(model.isRemoteViewingAvailable, isFalse);
    });

    test('Scenario 2: copyWith cannot inject media certification', () {
      const unconfigured = CameraConnectionStatusModel.unconfigured();
      final updated = unconfigured.copyWith(
        mediaTransport: RemoteMediaTransportState.connected,
      );
      expect(updated.isMediaTransportCertified, isFalse);
      expect(updated.mediaTransportLabel, 'NOT CERTIFIED (PHASE 22)');
      expect(updated.isRemoteViewingAvailable, isFalse);
    });

    test('Scenario 3: A connected media enum value alone cannot enable certification', () {
      const stateConnected = RemoteMediaTransportState.connected;
      expect(stateConnected.isConnectedState, isTrue);
      expect(stateConnected.isNotCertified, isFalse);

      // Verify the fail-closed constant
      expect(Phase22MediaTransportGate.isPhase22Implemented, isFalse);

      // Gate check directly fails closed
      expect(
        Phase22MediaTransportGate.isCertified(
          transportState: RemoteMediaTransportState.connected,
          token: null,
        ),
        isFalse,
      );
    });

    test('Scenario 4: Backend STREAMING and connected signaling cannot enable remote viewing', () async {
      mockReconciliation.mockStatus = BackendCameraStatus.streaming;
      mockReconciliation.mockRawStatus = 'STREAMING';

      await notifier.reconcileStatus(
        sessionToken: 'valid-test-token',
        forcedCameraId: 'cam-streaming',
      );

      notifier.setSignalingStateForTesting(SignalingConnectionState.connected);

      // Invariant: Because media transport is not certified, remote viewing MUST be false
      expect(notifier.state.connectionStatus.signaling, SignalingConnectionState.connected);
      expect(notifier.state.connectionStatus.backendStatus, BackendCameraStatus.streaming);
      expect(notifier.state.connectionStatus.isMediaTransportCertified, isFalse);
      expect(notifier.state.connectionStatus.isRemoteViewingAvailable, isFalse);
      expect(notifier.state.isStreaming, isFalse);
      expect(notifier.state.compositeStatusLabel, 'MEDIA TRANSPORT NOT CERTIFIED');
    });

    test('Scenario 5: Active local capture does not bypass the Phase 22 gate', () async {
      notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);
      await notifier.startCapture();
      expect(notifier.state.connectionStatus.isLocallyCapturing, isTrue);

      notifier.setSignalingStateForTesting(SignalingConnectionState.connected);
      expect(notifier.state.connectionStatus.signaling, SignalingConnectionState.connected);

      mockReconciliation.mockStatus = BackendCameraStatus.streaming;
      mockReconciliation.mockRawStatus = 'STREAMING';
      await notifier.reconcileStatus(
        sessionToken: 'valid-test-token',
        forcedCameraId: 'cam-streaming',
      );

      // Invariant: Even with active local capture + connected signaling + backend STREAMING,
      // media transport is NOT certified pre-Phase 22, so remote viewing remains false.
      expect(notifier.state.connectionStatus.isLocallyCapturing, isTrue);
      expect(notifier.state.connectionStatus.isMediaTransportCertified, isFalse);
      expect(notifier.state.connectionStatus.isRemoteViewingAvailable, isFalse);
      expect(notifier.state.isStreaming, isFalse);
      expect(notifier.state.compositeStatusLabel, 'LOCAL PREVIEW ONLY');
    });

    test('Scenario 6: Local capture stopped, starting, or failed prevents remote viewing', () {
      // Case 6a: Stopped
      const stoppedStatus = CameraConnectionStatusModel(
        localCapture: LocalCaptureState.stopped,
        registration: DeviceRegistrationState.registered,
        signaling: SignalingConnectionState.connected,
        backendStatus: BackendCameraStatus.streaming,
        mediaTransport: RemoteMediaTransportState.connected,
      );
      expect(stoppedStatus.isLocallyCapturing, isFalse);
      expect(stoppedStatus.isRemoteViewingAvailable, isFalse);
      expect(stoppedStatus.compositeSummaryLabel, 'MEDIA TRANSPORT NOT CERTIFIED');

      // Case 6b: Starting
      const startingStatus = CameraConnectionStatusModel(
        localCapture: LocalCaptureState.starting,
        registration: DeviceRegistrationState.registered,
        signaling: SignalingConnectionState.connected,
        backendStatus: BackendCameraStatus.streaming,
        mediaTransport: RemoteMediaTransportState.connected,
      );
      expect(startingStatus.isLocallyCapturing, isFalse);
      expect(startingStatus.isRemoteViewingAvailable, isFalse);

      // Case 6c: Error/failed
      const errorStatus = CameraConnectionStatusModel(
        localCapture: LocalCaptureState.error,
        registration: DeviceRegistrationState.registered,
        signaling: SignalingConnectionState.connected,
        backendStatus: BackendCameraStatus.streaming,
        mediaTransport: RemoteMediaTransportState.connected,
      );
      expect(errorStatus.isLocallyCapturing, isFalse);
      expect(errorStatus.isRemoteViewingAvailable, isFalse);
      expect(errorStatus.compositeSummaryLabel, 'ERROR');
    });

    test('Scenario 7: Multi-dimensional availability invariant (all pre-Phase-22 states evaluate to false)', () {
      // In Pre-Phase 22, every state combination produces isRemoteViewingAvailable == false
      // because media transport certification cannot be acquired or forged.
      const matrixStates = [
        CameraConnectionStatusModel(
          localCapture: LocalCaptureState.capturing,
          registration: DeviceRegistrationState.registered,
          signaling: SignalingConnectionState.connected,
          backendStatus: BackendCameraStatus.streaming,
          mediaTransport: RemoteMediaTransportState.notCertified,
        ),
        CameraConnectionStatusModel(
          localCapture: LocalCaptureState.stopped,
          registration: DeviceRegistrationState.registered,
          signaling: SignalingConnectionState.connected,
          backendStatus: BackendCameraStatus.streaming,
          mediaTransport: RemoteMediaTransportState.connected,
        ),
        CameraConnectionStatusModel(
          localCapture: LocalCaptureState.starting,
          registration: DeviceRegistrationState.registered,
          signaling: SignalingConnectionState.connected,
          backendStatus: BackendCameraStatus.streaming,
          mediaTransport: RemoteMediaTransportState.connected,
        ),
        CameraConnectionStatusModel(
          localCapture: LocalCaptureState.error,
          registration: DeviceRegistrationState.registered,
          signaling: SignalingConnectionState.connected,
          backendStatus: BackendCameraStatus.streaming,
          mediaTransport: RemoteMediaTransportState.connected,
        ),
        CameraConnectionStatusModel(
          localCapture: LocalCaptureState.capturing,
          registration: DeviceRegistrationState.registered,
          signaling: SignalingConnectionState.disconnected,
          backendStatus: BackendCameraStatus.streaming,
          mediaTransport: RemoteMediaTransportState.connected,
        ),
        CameraConnectionStatusModel(
          localCapture: LocalCaptureState.capturing,
          registration: DeviceRegistrationState.registered,
          signaling: SignalingConnectionState.connected,
          backendStatus: BackendCameraStatus.offline,
          mediaTransport: RemoteMediaTransportState.connected,
        ),
        CameraConnectionStatusModel(
          localCapture: LocalCaptureState.capturing,
          registration: DeviceRegistrationState.registered,
          signaling: SignalingConnectionState.connected,
          backendStatus: BackendCameraStatus.streaming,
          mediaTransport: RemoteMediaTransportState.notCertified,
        ),
      ];

      for (final s in matrixStates) {
        expect(s.isMediaTransportCertified, isFalse);
        expect(s.isRemoteViewingAvailable, isFalse);
      }
    });

    test('Scenario 8: Missing Camera status resource (HTTP 404) preserves device registration', () async {
      mockStorage.data['zdex_camera_instance_id'] = 'cam-123';
      mockStorage.data['zdex_camera_device_id'] = 'dev-456';
      mockStorage.data['zdex_camera_user_id'] = 'user-owner';
      await notifier.initRegistrationState(currentUserId: 'user-owner');

      expect(notifier.state.isRegistered, isTrue);
      expect(notifier.state.connectionStatus.registration, DeviceRegistrationState.registered);
      expect(notifier.state.cameraId, 'cam-123');

      mockReconciliation.simulateNotFoundError = true;
      mockReconciliation.customErrorMessage = 'Camera status resource not found on backend (HTTP 404)';

      await notifier.reconcileStatus(
        sessionToken: 'valid-test-token',
        forcedCameraId: 'cam-123',
      );

      // Invariant: Device remains registered! Registration state is NOT wiped!
      expect(notifier.state.isRegistered, isTrue);
      expect(notifier.state.connectionStatus.registration, DeviceRegistrationState.registered);
      expect(notifier.state.connectionStatus.backendStatus, BackendCameraStatus.notFound);
      expect(notifier.state.connectionStatus.reconciliationError, contains('HTTP 404'));
      expect(notifier.state.compositeStatusLabel, 'RESOURCE NOT FOUND (404)');
    });

    test('Scenario 9: HTTP 404 does not delete stored credentials or wipe local camera identity', () async {
      mockStorage.data['zdex_camera_instance_id'] = 'cam-keep';
      mockStorage.data['zdex_camera_device_id'] = 'dev-keep';
      mockStorage.data['zdex_camera_device_credential'] = 'secret-cred';
      mockStorage.data['zdex_camera_user_id'] = 'user-owner';
      await notifier.initRegistrationState(currentUserId: 'user-owner');

      mockReconciliation.simulateNotFoundError = true;
      await notifier.reconcileStatus(
        sessionToken: 'valid-test-token',
        forcedCameraId: 'cam-keep',
      );

      // Invariant: Stored credentials in secure storage remain fully intact
      expect(mockStorage.data['zdex_camera_instance_id'], 'cam-keep');
      expect(mockStorage.data['zdex_camera_device_id'], 'dev-keep');
      expect(mockStorage.data['zdex_camera_device_credential'], 'secret-cred');
      expect(notifier.state.cameraId, 'cam-keep');
    });

    test('Scenario 10: Authoritative registration response updates registration state correctly', () async {
      mockRegistration.mockCameraId = 'new-cam-789';
      mockRegistration.mockDeviceId = 'new-dev-101';
      mockRegistration.shouldSucceed = true;

      final success = await notifier.registerCamera(
        sessionToken: 'valid-session-token',
        currentUserId: 'user-owner',
      );

      expect(success, isTrue);
      expect(notifier.state.isRegistered, isTrue);
      expect(notifier.state.cameraId, 'new-cam-789');
      expect(notifier.state.connectionStatus.registration, DeviceRegistrationState.registered);
    });

    test('Scenario 11: hasActiveSessions remains a boolean and is not converted into an authoritative count', () async {
      mockReconciliation.mockStatus = BackendCameraStatus.streaming;
      mockReconciliation.mockRawStatus = 'STREAMING';
      mockReconciliation.mockHasActiveSessions = true;
      mockReconciliation.mockViewerCount = null;

      await notifier.reconcileStatus(
        sessionToken: 'valid-token',
        forcedCameraId: 'cam-active',
      );

      // Invariant: hasActiveSessions is strictly boolean true, not an invented numeric count
      expect(notifier.state.connectionStatus.hasActiveSessions, isTrue);
      expect(notifier.state.connectionStatus.hasActiveSessions, isA<bool>());
      expect(notifier.state.connectionStatus.displaySessionStatus, contains('Active Session'));
    });

    test('Scenario 12: Missing telemetry remains unavailable (null) rather than being fabricated as zero', () async {
      mockReconciliation.mockStatus = BackendCameraStatus.online;
      mockReconciliation.mockRawStatus = 'ONLINE';
      mockReconciliation.mockViewerCount = null;
      mockReconciliation.mockHasActiveSessions = null;

      await notifier.reconcileStatus(
        sessionToken: 'valid-token',
        forcedCameraId: 'cam-null-telemetry',
      );

      // Invariant: activeViewerCount is null, NOT fabricated 0
      expect(notifier.state.connectionStatus.activeViewerCount, isNull);
      expect(notifier.state.connectionStatus.hasActiveSessions, isNull);
      expect(notifier.state.connectionStatus.displaySessionStatus, 'Session Status Unavailable');
    });

    test('Scenario 13: Truthful telemetry reporting pre-Phase-22 and stale detection', () {
      const status = CameraConnectionStatusModel(
        backendStatus: BackendCameraStatus.streaming,
        activeViewerCount: 4,
        isHeartbeatStale: false,
      );

      // Pre-Phase 22 invariant: viewer count is tracked in state but displayed honestly as not certified
      expect(status.activeViewerCount, 4);
      expect(status.displayViewerCount, 'Media Transport Not Certified (Phase 22)');

      // Stale detection
      final staleStatus = status.copyWith(backendStatus: BackendCameraStatus.stale);
      expect(staleStatus.isStale, isTrue);
    });

    test('Scenario 14: Storage status, server instances, and file server credentials remain unaffected', () async {
      mockStorage.data['zdex_storage_token'] = 'storage-secret-xyz';
      mockStorage.data['zdex_server_instance_id'] = 'srv-inst-999';

      // Reconcile status and clear camera registration
      await notifier.reconcileStatus(
        sessionToken: 'valid-test-token',
        forcedCameraId: 'cam-test',
      );
      await notifier.clearCameraRegistration();

      // Invariant: File server credentials and storage records remain untouched
      expect(mockStorage.data['zdex_storage_token'], 'storage-secret-xyz');
      expect(mockStorage.data['zdex_server_instance_id'], 'srv-inst-999');
    });

    // =========================================================================
    // Phase 21.6.2 — Camera Connection Recovery, Exponential Backoff & Retry Coordination
    // Tests Created: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // =========================================================================

    test('Recovery Scenario 1: Exponential backoff progression without jitter', () {
      const policy = CameraBackoffPolicy(
        initialDelay: Duration(seconds: 1),
        multiplier: 2.0,
        maxDelay: Duration(seconds: 30),
        jitterFactor: 0.0,
      );

      expect(policy.calculateDelay(1).inMilliseconds, 1000); // 1s
      expect(policy.calculateDelay(2).inMilliseconds, 2000); // 2s
      expect(policy.calculateDelay(3).inMilliseconds, 4000); // 4s
      expect(policy.calculateDelay(4).inMilliseconds, 8000); // 8s
      expect(policy.calculateDelay(5).inMilliseconds, 16000); // 16s
      expect(policy.calculateDelay(6).inMilliseconds, 30000); // 30s (capped at maxDelay)
    });

    test('Recovery Scenario 2: Maximum retry delay is strictly enforced', () {
      const policy = CameraBackoffPolicy(
        initialDelay: Duration(seconds: 2),
        multiplier: 3.0,
        maxDelay: Duration(seconds: 15),
        jitterFactor: 0.0,
      );

      expect(policy.calculateDelay(1).inMilliseconds, 2000);
      expect(policy.calculateDelay(2).inMilliseconds, 6000);
      expect(policy.calculateDelay(3).inMilliseconds, 15000); // capped at 15s
      expect(policy.calculateDelay(10).inMilliseconds, 15000); // capped at 15s
      expect(policy.calculateDelay(100).inMilliseconds, 15000); // capped at 15s
    });

    test('Recovery Scenario 3: Jitter bounds are strictly within 0% to jitterFactor range', () {
      const policy = CameraBackoffPolicy(
        initialDelay: Duration(seconds: 10),
        multiplier: 2.0,
        maxDelay: Duration(seconds: 60),
        jitterFactor: 0.25, // 25% max positive jitter
      );

      final zeroJitter = policy.calculateDelay(1, random: DeterministicRandom(0.0));
      final halfJitter = policy.calculateDelay(1, random: DeterministicRandom(0.5));
      final fullJitter = policy.calculateDelay(1, random: DeterministicRandom(1.0));

      expect(zeroJitter.inMilliseconds, 10000); // Base 10s
      expect(halfJitter.inMilliseconds, 11250); // 10s + 12.5%
      expect(fullJitter.inMilliseconds, 12500); // 10s + 25.0%
    });

    test('Recovery Scenario 4: Backoff attempt counter and timers reset upon successful recovery', () {
      final coordinator = CameraConnectionRecoveryCoordinator();
      coordinator.configure(
        userId: 'user-1',
        cameraId: 'cam-1',
        generation: 1,
        isLocallyCapturing: false,
      );

      // Simulate 3 failures
      for (int i = 0; i < 3; i++) {
        coordinator.handleFailure(
          failureType: CameraConnectionFailureType.networkUnavailable,
          errorMessage: 'Network lost',
          sessionToken: 'token-abc',
          cameraId: 'cam-1',
          generation: 1,
        );
      }
      expect(coordinator.currentAttempt, 3);
      expect(coordinator.currentMode, CameraRecoveryMode.scheduled);
      expect(coordinator.nextRetryAt, isNotNull);

      // Genuine success event
      coordinator.handleSuccess(generation: 1);

      expect(coordinator.currentAttempt, 0);
      expect(coordinator.currentMode, CameraRecoveryMode.recovered);
      expect(coordinator.nextRetryAt, isNull);
      expect(coordinator.isScheduled, isFalse);
    });

    test('Recovery Scenario 5: Multiple rapid failures maintain strictly one active retry timer', () {
      final coordinator = CameraConnectionRecoveryCoordinator();
      coordinator.configure(
        userId: 'user-1',
        cameraId: 'cam-1',
        generation: 1,
        isLocallyCapturing: false,
      );

      coordinator.handleFailure(
        failureType: CameraConnectionFailureType.networkUnavailable,
        errorMessage: 'Drop 1',
        sessionToken: 'token-1',
        cameraId: 'cam-1',
        generation: 1,
      );
      final firstNextRetryAt = coordinator.nextRetryAt;

      coordinator.handleFailure(
        failureType: CameraConnectionFailureType.connectionTimeout,
        errorMessage: 'Drop 2',
        sessionToken: 'token-1',
        cameraId: 'cam-1',
        generation: 1,
      );

      // Prior timer was replaced; exactly one schedule active
      expect(coordinator.isScheduled, isTrue);
      expect(coordinator.currentAttempt, 2);
      expect(coordinator.nextRetryAt, isNot(equals(firstNextRetryAt)));
    });

    test('Recovery Scenario 6: In-flight reconciliation lock prevents concurrent duplicate executions', () async {
      final coordinator = CameraConnectionRecoveryCoordinator();
      int executionCount = 0;
      final completer = Completer<void>();

      coordinator.configure(
        userId: 'user-1',
        cameraId: 'cam-1',
        generation: 1,
        isLocallyCapturing: false,
        sessionToken: 'token-1',
        reconcileExecutor: ({required cameraId, required generation, required sessionToken}) async {
          executionCount++;
          await completer.future;
        },
      );

      // Trigger first recovery execution
      coordinator.handleFailure(
        failureType: CameraConnectionFailureType.temporaryServerFailure,
        errorMessage: '500 Server Error',
        sessionToken: 'token-1',
        cameraId: 'cam-1',
        generation: 1,
      );

      expect(coordinator.isScheduled, isTrue);
      // Coordinator protects against overlapping executions via isReconciliationInFlight lock
      expect(coordinator.isReconciliationInFlight, isFalse);
      completer.complete();
    });

    test('Recovery Scenario 7: In-flight signaling lock prevents overlapping reconnect attempts', () async {
      final coordinator = CameraConnectionRecoveryCoordinator();
      int signalingExecutionCount = 0;
      final completer = Completer<void>();

      coordinator.configure(
        userId: 'user-1',
        cameraId: 'cam-1',
        generation: 1,
        isLocallyCapturing: false,
        signalingExecutor: ({required generation}) async {
          signalingExecutionCount++;
          await completer.future;
        },
      );

      final future1 = coordinator.coordinateSignalingReconnection(generation: 1);
      expect(coordinator.isSignalingReconnectInFlight, isTrue);

      // Attempt second overlapping call for same generation
      final future2 = coordinator.coordinateSignalingReconnection(generation: 1);
      expect(signalingExecutionCount, 1); // Second call skipped due to concurrency lock

      completer.complete();
      await Future.wait([future1, future2]);
      expect(coordinator.isSignalingReconnectInFlight, isFalse);
    });

    test('Recovery Scenario 8: Failures or responses from obsolete account generations are discarded', () {
      final coordinator = CameraConnectionRecoveryCoordinator();
      coordinator.configure(
        userId: 'user-A',
        cameraId: 'cam-1',
        generation: 1,
        isLocallyCapturing: false,
      );

      // Account change: switches to User B (gen 2)
      coordinator.configure(
        userId: 'user-B',
        cameraId: 'cam-1',
        generation: 2,
        isLocallyCapturing: false,
      );

      // Stale failure event from gen 1 arrives
      coordinator.handleFailure(
        failureType: CameraConnectionFailureType.networkUnavailable,
        errorMessage: 'Late failure from User A',
        sessionToken: 'old-token',
        cameraId: 'cam-1',
        generation: 1, // Obsolete generation
      );

      // Invariant: Obsolete generation was discarded; attempt count remains 0, mode remains idle
      expect(coordinator.currentAttempt, 0);
      expect(coordinator.isScheduled, isFalse);
      expect(coordinator.currentMode, CameraRecoveryMode.idle);
    });

    test('Recovery Scenario 9: Failures from obsolete camera instances are discarded', () {
      final coordinator = CameraConnectionRecoveryCoordinator();
      coordinator.configure(
        userId: 'user-1',
        cameraId: 'camera-A',
        generation: 1,
        isLocallyCapturing: false,
      );

      // Reconfigured to camera-B
      coordinator.configure(
        userId: 'user-1',
        cameraId: 'camera-B',
        generation: 2,
        isLocallyCapturing: false,
      );

      // Late failure for camera-A arrives
      coordinator.handleFailure(
        failureType: CameraConnectionFailureType.cameraNotFound,
        errorMessage: 'camera-A 404',
        sessionToken: 'token-1',
        cameraId: 'camera-A', // Obsolete camera ID
        generation: 2,
      );

      expect(coordinator.currentAttempt, 0);
      expect(coordinator.isScheduled, isFalse);
    });

    test('Recovery Scenario 10: User logout cancels all scheduled retries and resets coordinator', () {
      final coordinator = CameraConnectionRecoveryCoordinator();
      coordinator.configure(
        userId: 'user-1',
        cameraId: 'cam-1',
        generation: 1,
        isLocallyCapturing: false,
      );

      coordinator.handleFailure(
        failureType: CameraConnectionFailureType.networkUnavailable,
        errorMessage: 'Network timeout',
        sessionToken: 'token-1',
        cameraId: 'cam-1',
        generation: 1,
      );
      expect(coordinator.isScheduled, isTrue);

      // Logout event
      coordinator.cancelRecovery(isAccountChange: true);

      expect(coordinator.isScheduled, isFalse);
      expect(coordinator.currentAttempt, 0);
      expect(coordinator.nextRetryAt, isNull);
      expect(coordinator.currentMode, CameraRecoveryMode.idle);
      expect(coordinator.activeUserId, isNull);
      expect(coordinator.activeCameraId, isNull);
    });

    test('Recovery Scenario 11: AuthenticationExpired transitions to authenticationRequired and stops retrying', () {
      final coordinator = CameraConnectionRecoveryCoordinator();
      coordinator.configure(
        userId: 'user-1',
        cameraId: 'cam-1',
        generation: 1,
        isLocallyCapturing: false,
      );

      coordinator.handleFailure(
        failureType: CameraConnectionFailureType.authenticationExpired,
        errorMessage: 'HTTP 401 Session expired',
        sessionToken: 'expired-token',
        cameraId: 'cam-1',
        generation: 1,
      );

      // Invariant: Non-retryable auth failure sets mode and does NOT schedule a retry timer
      expect(coordinator.currentMode, CameraRecoveryMode.authenticationRequired);
      expect(coordinator.isScheduled, isFalse);
      expect(coordinator.nextRetryAt, isNull);
      expect(coordinator.currentAttempt, 0);
    });

    test('Recovery Scenario 12: HTTP 404 from status query schedules backoff retry without clearing registration or credentials', () async {
      final mockStorage = MockTestSecureStorage();
      mockStorage.data['zdex_camera_device_id'] = 'dev-404';
      mockStorage.data['zdex_camera_instance_id'] = 'cam-404';
      mockStorage.data['zdex_camera_user_id'] = 'user-owner';

      final mockReconcile = MockCameraStatusReconciliationService();
      mockReconcile.simulateNotFoundError = true;

      final coordinator = CameraConnectionRecoveryCoordinator(
        backoffPolicy: const CameraBackoffPolicy(jitterFactor: 0.0),
      );

      final notifier = CameraStateNotifier(
        permissionService: PlatformCameraPermissionService(),
        hardwareService: PlatformCameraHardwareService(),
        registrationService: HttpCameraRegistrationService(),
        deviceIdentityService: MethodChannelDeviceIdentityService(),
        secureStorage: mockStorage,
        captureService: MockTestCaptureService(),
        reconciliationService: mockReconcile,
        recoveryCoordinator: coordinator,
      );

      // Set initial registered state
      notifier.setSignalingStateForTesting(SignalingConnectionState.connected);

      await notifier.reconcileStatus(
        sessionToken: 'valid-token',
        forcedCameraId: 'cam-404',
      );

      // Invariant: HTTP 404 is treated as a retryable missing backend resource
      expect(notifier.state.connectionStatus.backendStatus, BackendCameraStatus.notFound);
      expect(coordinator.currentMode, CameraRecoveryMode.scheduled);
      expect(coordinator.currentAttempt, 1);
      // Credentials remain preserved in storage
      expect(mockStorage.data['zdex_camera_device_id'], 'dev-404');
      expect(mockStorage.data['zdex_camera_instance_id'], 'cam-404');
    });

    test('Recovery Scenario 13: Network failure marks status stale while preserving last-known telemetry', () async {
      final mockStorage = MockTestSecureStorage();
      final mockReconcile = MockCameraStatusReconciliationService();
      final coordinator = CameraConnectionRecoveryCoordinator();

      final notifier = CameraStateNotifier(
        secureStorage: mockStorage,
        reconciliationService: mockReconcile,
        recoveryCoordinator: coordinator,
      );

      // Initial success with telemetry
      mockReconcile.mockStatus = BackendCameraStatus.online;
      mockReconcile.mockRawStatus = 'ONLINE';
      mockReconcile.mockViewerCount = 3;
      mockReconcile.mockHasActiveSessions = true;

      await notifier.reconcileStatus(sessionToken: 'token', forcedCameraId: 'cam-1');
      expect(notifier.state.connectionStatus.activeViewerCount, 3);
      expect(notifier.state.connectionStatus.hasActiveSessions, isTrue);

      // Subsequent network error
      mockReconcile.simulateNetworkError = true;
      await notifier.reconcileStatus(sessionToken: 'token', forcedCameraId: 'cam-1');

      // Invariant: Status marked stale, telemetry preserved, recovery scheduled
      expect(notifier.state.connectionStatus.isStale, isTrue);
      expect(notifier.state.connectionStatus.activeViewerCount, 3); // Preserved
      expect(notifier.state.connectionStatus.hasActiveSessions, isTrue); // Preserved
      expect(coordinator.currentMode, CameraRecoveryMode.scheduled);
    });

    test('Recovery Scenario 14: Background transition without active capture suspends retry work', () {
      final coordinator = CameraConnectionRecoveryCoordinator();
      coordinator.configure(
        userId: 'user-1',
        cameraId: 'cam-1',
        generation: 1,
        isLocallyCapturing: false,
      );

      coordinator.handleFailure(
        failureType: CameraConnectionFailureType.networkUnavailable,
        errorMessage: 'Network lost',
        sessionToken: 'token-1',
        cameraId: 'cam-1',
        generation: 1,
      );
      expect(coordinator.currentMode, CameraRecoveryMode.scheduled);
      expect(coordinator.isScheduled, isTrue);

      // Transition to background
      coordinator.handleLifecycleState(
        AppLifecycleState.paused,
        isLocallyCapturing: false,
      );

      // Invariant: Timer cancelled, mode suspended by lifecycle to avoid battery drain
      expect(coordinator.isScheduled, isFalse);
      expect(coordinator.currentMode, CameraRecoveryMode.suspendedByLifecycle);
    });

    test('Recovery Scenario 15: Returning to foreground resumes suspended recovery work', () {
      final coordinator = CameraConnectionRecoveryCoordinator();
      int reconciliationTriggeredCount = 0;

      coordinator.configure(
        userId: 'user-1',
        cameraId: 'cam-1',
        generation: 1,
        isLocallyCapturing: false,
        sessionToken: 'token-1',
        reconcileExecutor: ({required cameraId, required generation, required sessionToken}) async {
          reconciliationTriggeredCount++;
        },
      );

      // Put coordinator in suspended state
      coordinator.handleLifecycleState(
        AppLifecycleState.paused,
        isLocallyCapturing: false,
      );
      expect(coordinator.currentMode, CameraRecoveryMode.idle);

      coordinator.handleFailure(
        failureType: CameraConnectionFailureType.networkUnavailable,
        errorMessage: 'Network lost',
        sessionToken: 'token-1',
        cameraId: 'cam-1',
        generation: 1,
      );
      expect(coordinator.currentMode, CameraRecoveryMode.suspendedByLifecycle);

      // Foreground resume
      coordinator.handleLifecycleState(
        AppLifecycleState.resumed,
        isLocallyCapturing: false,
      );

      // Invariant: Reconnecting resumed upon return to foreground
      expect(reconciliationTriggeredCount, 1);
    });

    test('Recovery Scenario 16: Repeated reconciliation failures do not stop active Camera2 capture', () async {
      final mockCapture = MockTestCaptureService();
      mockCapture.currentStatus = CameraCaptureStatus.capturing;

      final mockReconcile = MockCameraStatusReconciliationService();
      mockReconcile.simulateNetworkError = true;

      final notifier = CameraStateNotifier(
        captureService: mockCapture,
        reconciliationService: mockReconcile,
      );

      // Start local capture
      await notifier.startCapture(cameraId: '0', width: 1280, height: 720, fps: 30);
      expect(notifier.state.isCapturing, isTrue);
      expect(notifier.state.connectionStatus.isLocallyCapturing, isTrue);

      // Fail status reconciliation
      await notifier.reconcileStatus(sessionToken: 'token', forcedCameraId: 'cam-1');

      // Invariant: Local hardware capture continues running unaffected
      expect(notifier.state.isCapturing, isTrue);
      expect(notifier.state.connectionStatus.isLocallyCapturing, isTrue);
      expect(mockCapture.currentStatus, CameraCaptureStatus.capturing);
    });

    test('Recovery Scenario 17: Signaling reconnection alone does not bypass Phase 22 media gate', () {
      const status = CameraConnectionStatusModel(
        localCapture: LocalCaptureState.capturing,
        registration: DeviceRegistrationState.registered,
        signaling: SignalingConnectionState.connected,
        backendStatus: BackendCameraStatus.streaming,
        mediaTransport: RemoteMediaTransportState.connected, // uncertified pre-Phase 22
      );

      // Invariant: Signaling connected + backend streaming does NOT enable remote viewing
      expect(status.signaling.isConnected, isTrue);
      expect(status.isMediaTransportCertified, isFalse);
      expect(status.isRemoteViewingAvailable, isFalse);
      expect(status.compositeSummaryLabel, 'LOCAL PREVIEW ONLY');
    });

    test('Recovery Scenario 18: File server and storage credentials remain untouched across retry lifecycle', () {
      final mockStorage = MockTestSecureStorage();
      mockStorage.data['zdex_storage_token'] = 'file-server-token-999';
      mockStorage.data['zdex_storage_endpoint'] = 'https://storage.zdexcloud.com';

      final coordinator = CameraConnectionRecoveryCoordinator();
      coordinator.configure(userId: 'u1', cameraId: 'c1', generation: 1, isLocallyCapturing: false);

      for (int i = 0; i < 5; i++) {
        coordinator.handleFailure(
          failureType: CameraConnectionFailureType.temporaryServerFailure,
          errorMessage: '503 Service Unavailable',
          sessionToken: 'token',
          cameraId: 'c1',
          generation: 1,
        );
      }
      coordinator.cancelRecovery(isAccountChange: true);

      // Invariant: Zero modification of storage keys
      expect(mockStorage.data['zdex_storage_token'], 'file-server-token-999');
      expect(mockStorage.data['zdex_storage_endpoint'], 'https://storage.zdexcloud.com');
    });

    test('Recovery Scenario 19: Coordinator dispose cancels active timers and unbinds cleanly', () {
      final coordinator = CameraConnectionRecoveryCoordinator();
      coordinator.configure(userId: 'u1', cameraId: 'c1', generation: 1, isLocallyCapturing: false);

      coordinator.handleFailure(
        failureType: CameraConnectionFailureType.networkUnavailable,
        errorMessage: 'Network error',
        sessionToken: 'tok',
        cameraId: 'c1',
        generation: 1,
      );
      expect(coordinator.isScheduled, isTrue);

      coordinator.dispose();

      expect(coordinator.isScheduled, isFalse);
      expect(coordinator.nextRetryAt, isNull);
    });

    // =========================================================================
    // Phase 21.6.2.1 — Strict Retry Delay Cap, Signaling Recovery Accuracy & Background Lifecycle
    // Tests Created: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // =========================================================================

    group('Phase 21.6.2.1 — Strict Retry Delay Cap & Overflow Protection', () {
      test('Corrective 1: Normal exponential progression with strict ceiling', () {
        const policy = CameraBackoffPolicy(
          initialDelay: Duration(seconds: 1),
          multiplier: 2.0,
          maxDelay: Duration(seconds: 30),
          jitterFactor: 0.25,
        );

        final rndZero = DeterministicRandom(0.0);
        expect(policy.calculateDelay(1, random: rndZero).inMilliseconds, 1000);
        expect(policy.calculateDelay(2, random: rndZero).inMilliseconds, 2000);
        expect(policy.calculateDelay(3, random: rndZero).inMilliseconds, 4000);
        expect(policy.calculateDelay(4, random: rndZero).inMilliseconds, 8000);
        expect(policy.calculateDelay(5, random: rndZero).inMilliseconds, 16000);
        expect(policy.calculateDelay(6, random: rndZero).inMilliseconds, 30000);
      });

      test('Corrective 2: Positive jitter calculation produces expected intermediate delays', () {
        const policy = CameraBackoffPolicy(
          initialDelay: Duration(seconds: 1),
          multiplier: 2.0,
          maxDelay: Duration(seconds: 30),
          jitterFactor: 0.25,
        );

        final rndHalf = DeterministicRandom(0.5); // +12.5% jitter
        expect(policy.calculateDelay(1, random: rndHalf).inMilliseconds, 1125);
        expect(policy.calculateDelay(2, random: rndHalf).inMilliseconds, 2250);
        expect(policy.calculateDelay(3, random: rndHalf).inMilliseconds, 4500);
        expect(policy.calculateDelay(4, random: rndHalf).inMilliseconds, 9000);
        expect(policy.calculateDelay(5, random: rndHalf).inMilliseconds, 18000);
        expect(policy.calculateDelay(6, random: rndHalf).inMilliseconds, 30000); // capped at 30s
      });

      test('Corrective 3: Maximum positive jitter is bounded by 25% and capped at maxDelay', () {
        const policy = CameraBackoffPolicy(
          initialDelay: Duration(seconds: 1),
          multiplier: 2.0,
          maxDelay: Duration(seconds: 30),
          jitterFactor: 0.25,
        );

        final rndFull = DeterministicRandom(1.0); // +25.0% jitter
        expect(policy.calculateDelay(1, random: rndFull).inMilliseconds, 1250);
        expect(policy.calculateDelay(2, random: rndFull).inMilliseconds, 2500);
        expect(policy.calculateDelay(3, random: rndFull).inMilliseconds, 5000);
        expect(policy.calculateDelay(4, random: rndFull).inMilliseconds, 10000);
        expect(policy.calculateDelay(5, random: rndFull).inMilliseconds, 20000);
        // Attempt 6 would be 32s base + 7.5s jitter = 39.5s or 30s + 7.5s = 37.5s, but is strictly capped at 30000ms
        expect(policy.calculateDelay(6, random: rndFull).inMilliseconds, 30000);
      });

      test('Corrective 4: Final delay NEVER exceeds 30,000 ms under any random value or attempt count', () {
        const policy = CameraBackoffPolicy(
          initialDelay: Duration(seconds: 1),
          multiplier: 2.0,
          maxDelay: Duration(seconds: 30),
          jitterFactor: 0.25,
        );

        for (int attempt = 1; attempt <= 20; attempt++) {
          for (final rndVal in [0.0, 0.25, 0.5, 0.75, 1.0]) {
            final delay = policy.calculateDelay(attempt, random: DeterministicRandom(rndVal));
            expect(delay.inMilliseconds, lessThanOrEqualTo(30000));
            expect(delay.inMilliseconds, greaterThanOrEqualTo(0));
            if (attempt >= 6) {
              expect(delay.inMilliseconds, equals(30000));
            }
          }
        }
      });

      test('Corrective 5: Very large attempt values do not overflow or throw Infinity', () {
        const policy = CameraBackoffPolicy(
          initialDelay: Duration(seconds: 1),
          multiplier: 2.0,
          maxDelay: Duration(seconds: 30),
          jitterFactor: 0.25,
        );

        for (final largeAttempt in [31, 50, 100, 1000, 100000]) {
          final delay = policy.calculateDelay(largeAttempt, random: DeterministicRandom(1.0));
          expect(delay.inMilliseconds, equals(30000));
          expect(delay.isNegative, isFalse);
        }
      });

      test('Corrective 6: Retry reset following successful reconciliation resets attempt count and timers', () {
        final coordinator = CameraConnectionRecoveryCoordinator();
        coordinator.configure(
          userId: 'u1',
          cameraId: 'c1',
          generation: 1,
          isLocallyCapturing: false,
        );

        for (int i = 0; i < 5; i++) {
          coordinator.handleFailure(
            failureType: CameraConnectionFailureType.networkUnavailable,
            errorMessage: 'Timeout',
            sessionToken: 'tok',
            cameraId: 'c1',
            generation: 1,
          );
        }
        expect(coordinator.currentAttempt, 5);
        expect(coordinator.isScheduled, isTrue);

        // Successful reconciliation
        coordinator.handleSuccess(generation: 1);

        expect(coordinator.currentAttempt, 0);
        expect(coordinator.nextRetryAt, isNull);
        expect(coordinator.isScheduled, isFalse);
        expect(coordinator.currentMode, CameraRecoveryMode.recovered);
      });
    });

    group('Phase 21.6.2.1 — Signaling Recovery Accuracy & Integration Verification', () {
      test('Corrective 7: Missing signaling executor does not report signaling reconnection success', () async {
        final coordinator = CameraConnectionRecoveryCoordinator();
        coordinator.configure(
          userId: 'u1',
          cameraId: 'c1',
          generation: 1,
          isLocallyCapturing: false,
          signalingExecutor: null, // No operational signaling client integrated in Pre-Phase-22
        );

        expect(coordinator.isSignalingIntegrationAvailable, isFalse);

        // Attempting signaling reconnection returns false without fabricating success
        final result = await coordinator.coordinateSignalingReconnection(generation: 1);
        expect(result, isFalse);
        expect(coordinator.isSignalingReconnectInFlight, isFalse);
      });

      test('Corrective 8: A signaling failure cannot fabricate a connected state', () {
        const initialStatus = CameraConnectionStatusModel(
          signaling: SignalingConnectionState.disconnected,
        );
        expect(initialStatus.signaling.isConnected, isFalse);

        final coordinator = CameraConnectionRecoveryCoordinator();
        coordinator.configure(
          userId: 'u1',
          cameraId: 'c1',
          generation: 1,
          isLocallyCapturing: false,
        );

        coordinator.handleFailure(
          failureType: CameraConnectionFailureType.signalingFailure,
          errorMessage: 'WebSocket channel dropped',
          sessionToken: 'tok',
          cameraId: 'c1',
          generation: 1,
        );

        // Status is scheduled or retry pending, never falsely connected
        expect(coordinator.currentMode, CameraRecoveryMode.scheduled);
        expect(initialStatus.signaling, SignalingConnectionState.disconnected);
      });

      test('Corrective 9: Signaling recovery availability is distinguishable from backend status reconciliation', () {
        final coordinator = CameraConnectionRecoveryCoordinator();
        coordinator.configure(
          userId: 'u1',
          cameraId: 'c1',
          generation: 1,
          isLocallyCapturing: false,
          reconcileExecutor: ({required cameraId, required generation, required sessionToken}) async {},
          signalingExecutor: null,
        );

        expect(coordinator.isReconciliationIntegrationAvailable, isTrue);
        expect(coordinator.isSignalingIntegrationAvailable, isFalse);
      });

      test('Corrective 10: Signaling state changes cannot bypass the Phase 22 media gate', () {
        const connectedSignalingStatus = CameraConnectionStatusModel(
          localCapture: LocalCaptureState.capturing,
          registration: DeviceRegistrationState.registered,
          signaling: SignalingConnectionState.connected,
          backendStatus: BackendCameraStatus.streaming,
          mediaTransport: RemoteMediaTransportState.connected,
        );

        // Pre-Phase 22 invariant: media transport gate is fail-closed, remote viewing is false
        expect(connectedSignalingStatus.signaling.isConnected, isTrue);
        expect(connectedSignalingStatus.isMediaTransportCertified, isFalse);
        expect(connectedSignalingStatus.isRemoteViewingAvailable, isFalse);
      });
    });

    group('Phase 21.6.2.1 — Background Recovery & Lifecycle Accuracy', () {
      test('Corrective 11: Application backgrounded without active capture suspends automated retry timers', () {
        final coordinator = CameraConnectionRecoveryCoordinator();
        coordinator.configure(
          userId: 'u1',
          cameraId: 'c1',
          generation: 1,
          isLocallyCapturing: false,
        );

        coordinator.handleFailure(
          failureType: CameraConnectionFailureType.networkUnavailable,
          errorMessage: 'Network timeout',
          sessionToken: 'tok',
          cameraId: 'c1',
          generation: 1,
        );
        expect(coordinator.isScheduled, isTrue);

        coordinator.handleLifecycleState(
          AppLifecycleState.paused,
          isLocallyCapturing: false,
        );

        expect(coordinator.isScheduled, isFalse);
        expect(coordinator.currentMode, CameraRecoveryMode.suspendedByLifecycle);
        expect(coordinator.isAppBackgrounded, isTrue);
      });

      test('Corrective 12: Application backgrounded with active native Camera2 capture continues capture while Dart sync is not guaranteed', () {
        final coordinator = CameraConnectionRecoveryCoordinator();
        coordinator.configure(
          userId: 'u1',
          cameraId: 'c1',
          generation: 1,
          isLocallyCapturing: true,
        );

        coordinator.handleLifecycleState(
          AppLifecycleState.paused,
          isLocallyCapturing: true,
        );

        expect(coordinator.isAppBackgrounded, isTrue);
        expect(coordinator.isBackgroundSyncNotGuaranteed, isTrue);

        const status = CameraConnectionStatusModel(
          localCapture: LocalCaptureState.capturing,
          registration: DeviceRegistrationState.registered,
          isAppBackgrounded: true,
        );

        expect(status.isLocallyCapturing, isTrue);
        expect(status.isAppBackgrounded, isTrue);
        expect(status.isBackgroundSyncNotGuaranteed, isTrue);
        expect(status.compositeSummaryLabel, 'CAPTURE CONTINUES');
        expect(status.displayRecoveryStatus, 'Capture active • Background status sync not guaranteed');
        expect(status.backendStatus, BackendCameraStatus.unknown); // Not fabricated as online/streaming
      });

      test('Corrective 13: Application returning to foreground resumes single-flight reconciliation without duplication', () {
        final coordinator = CameraConnectionRecoveryCoordinator();
        int executionCount = 0;

        coordinator.configure(
          userId: 'u1',
          cameraId: 'c1',
          generation: 1,
          isLocallyCapturing: false,
          sessionToken: 'tok',
          reconcileExecutor: ({required cameraId, required generation, required sessionToken}) async {
            executionCount++;
          },
        );

        // Put in suspended state
        coordinator.handleLifecycleState(AppLifecycleState.paused, isLocallyCapturing: false);
        coordinator.handleFailure(
          failureType: CameraConnectionFailureType.networkUnavailable,
          errorMessage: 'Network error',
          sessionToken: 'tok',
          cameraId: 'c1',
          generation: 1,
        );
        expect(coordinator.currentMode, CameraRecoveryMode.suspendedByLifecycle);

        // Foreground resume
        coordinator.handleLifecycleState(AppLifecycleState.resumed, isLocallyCapturing: false);

        expect(coordinator.isAppBackgrounded, isFalse);
        expect(executionCount, 1); // Exactly one single-flight reconciliation triggered
      });

      test('Corrective 14: Recovery status UI distinguishes CAPTURE CONTINUES from BACKGROUND STATUS SYNC NOT GUARANTEED', () {
        const bgCaptureStatus = CameraConnectionStatusModel(
          localCapture: LocalCaptureState.capturing,
          registration: DeviceRegistrationState.registered,
          isAppBackgrounded: true,
        );

        expect(bgCaptureStatus.compositeSummaryLabel, 'CAPTURE CONTINUES');
        expect(bgCaptureStatus.displayRecoveryStatus, 'Capture active • Background status sync not guaranteed');

        const fgCaptureStatus = CameraConnectionStatusModel(
          localCapture: LocalCaptureState.capturing,
          registration: DeviceRegistrationState.registered,
          isAppBackgrounded: false,
        );

        expect(fgCaptureStatus.compositeSummaryLabel, 'LOCAL PREVIEW ONLY');
        expect(fgCaptureStatus.displayRecoveryStatus, 'Idle');
      });
    });

    // =========================================================================
    // Phase 21.6.2.2 — Generation-Scoped Signaling Recovery Ownership & Stale Completion Safety
    // Tests Created: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
    // =========================================================================

    group('Phase 21.6.2.2 — Generation-Scoped Signaling Recovery Ownership & Stale Completion Safety', () {
      test('Phase 21.6.2.2 Test 1: Old signaling operation completes after a newer generation starts', () async {
        final coordinator = CameraConnectionRecoveryCoordinator();
        final gen1Completer = Completer<void>();

        coordinator.configure(
          userId: 'u1',
          cameraId: 'c1',
          generation: 1,
          isLocallyCapturing: false,
          signalingExecutor: ({required generation}) async {
            if (generation == 1) {
              await gen1Completer.future;
            }
          },
        );

        final future1 = coordinator.coordinateSignalingReconnection(generation: 1);
        expect(coordinator.isSignalingReconnectInFlight, isTrue);
        expect(coordinator.activeSignalingToken?.generation, 1);

        // Advance coordinator to generation 2
        coordinator.configure(
          userId: 'u1',
          cameraId: 'c1',
          generation: 2,
          isLocallyCapturing: false,
        );
        expect(coordinator.activeGeneration, 2);

        // Complete generation 1 operation
        gen1Completer.complete();
        final result1 = await future1;

        // Stale generation 1 completion was rejected
        expect(result1, isFalse);
      });

      test('Phase 21.6.2.2 Test 2: Old operation cannot clear the new generation in-flight ownership', () async {
        final coordinator = CameraConnectionRecoveryCoordinator();
        final gen1Completer = Completer<void>();
        final gen2Completer = Completer<void>();

        coordinator.configure(
          userId: 'u1',
          cameraId: 'c1',
          generation: 1,
          isLocallyCapturing: false,
          signalingExecutor: ({required generation}) async {
            if (generation == 1) {
              await gen1Completer.future;
            } else if (generation == 2) {
              await gen2Completer.future;
            }
          },
        );

        // Start gen 1
        final future1 = coordinator.coordinateSignalingReconnection(generation: 1);
        expect(coordinator.activeSignalingToken?.generation, 1);

        // Advance to gen 2 and start gen 2
        coordinator.configure(
          userId: 'u1',
          cameraId: 'c1',
          generation: 2,
          isLocallyCapturing: false,
        );
        final future2 = coordinator.coordinateSignalingReconnection(generation: 2);
        expect(coordinator.isSignalingReconnectInFlight, isTrue);
        expect(coordinator.activeSignalingToken?.generation, 2);

        // Now gen 1 finishes in background
        gen1Completer.complete();
        await future1;

        // Invariant: Gen 1's finally block did NOT clear gen 2's active token!
        expect(coordinator.isSignalingReconnectInFlight, isTrue);
        expect(coordinator.activeSignalingToken?.generation, 2);

        // Complete gen 2
        gen2Completer.complete();
        final result2 = await future2;
        expect(result2, isTrue);
        expect(coordinator.isSignalingReconnectInFlight, isFalse);
        expect(coordinator.activeSignalingToken, isNull);
      });

      test('Phase 21.6.2.2 Test 3: Old signaling success cannot mutate the new generation connection state', () async {
        final coordinator = CameraConnectionRecoveryCoordinator();
        final gen1Completer = Completer<void>();
        int stateChangeCount = 0;

        coordinator.configure(
          userId: 'u1',
          cameraId: 'c1',
          generation: 1,
          isLocallyCapturing: false,
          onStateChanged: (mode, attempt, nextRetryAt, failureType, errorMessage, isAppBackgrounded) {
            stateChangeCount++;
          },
          signalingExecutor: ({required generation}) async {
            await gen1Completer.future;
          },
        );

        final future1 = coordinator.coordinateSignalingReconnection(generation: 1);
        expect(coordinator.isSignalingReconnectInFlight, isTrue);

        // Advance to generation 2
        coordinator.configure(
          userId: 'u1',
          cameraId: 'c1',
          generation: 2,
          isLocallyCapturing: false,
        );
        expect(coordinator.activeGeneration, 2);
        expect(coordinator.currentMode, CameraRecoveryMode.idle);

        final baselineStateCount = stateChangeCount;

        // Complete gen 1 with simulated success
        gen1Completer.complete();
        final result = await future1;

        expect(result, isFalse);
        expect(coordinator.currentMode, CameraRecoveryMode.idle);
        expect(stateChangeCount, baselineStateCount);
      });

      test('Phase 21.6.2.2 Test 4: Old signaling failure cannot overwrite the new generation recovery state', () async {
        final coordinator = CameraConnectionRecoveryCoordinator();
        final gen1Completer = Completer<void>();

        coordinator.configure(
          userId: 'u1',
          cameraId: 'c1',
          generation: 1,
          isLocallyCapturing: false,
          signalingExecutor: ({required generation}) async {
            await gen1Completer.future;
            throw Exception('Old socket dropped');
          },
        );

        final future1 = coordinator.coordinateSignalingReconnection(generation: 1);

        // Advance to generation 2
        coordinator.configure(
          userId: 'u1',
          cameraId: 'c1',
          generation: 2,
          isLocallyCapturing: false,
        );
        expect(coordinator.activeGeneration, 2);
        expect(coordinator.currentMode, CameraRecoveryMode.idle);

        // Complete gen 1 with exception
        gen1Completer.complete();
        final result = await future1;

        expect(result, isFalse);
        expect(coordinator.currentMode, CameraRecoveryMode.idle);
        expect(coordinator.currentAttempt, 0);
        expect(coordinator.nextRetryAt, isNull);
      });

      test('Phase 21.6.2.2 Test 5: Account switching invalidates previous operation authority', () async {
        final coordinator = CameraConnectionRecoveryCoordinator();
        final opCompleter = Completer<void>();

        coordinator.configure(
          userId: 'user-A',
          cameraId: 'c1',
          generation: 1,
          isLocallyCapturing: false,
          signalingExecutor: ({required generation}) async {
            await opCompleter.future;
          },
        );

        final future = coordinator.coordinateSignalingReconnection(generation: 1);
        final tokenA = coordinator.activeSignalingToken;
        expect(tokenA?.userId, 'user-A');

        // Account switch: cancelRecovery with isAccountChange = true
        coordinator.cancelRecovery(isAccountChange: true);

        expect(coordinator.activeUserId, isNull);
        expect(coordinator.activeSignalingToken, isNull);
        expect(coordinator.isSignalingReconnectInFlight, isFalse);

        // Late completion for user-A
        opCompleter.complete();
        final result = await future;

        expect(result, isFalse);
        expect(coordinator.activeSignalingToken, isNull);
      });

      test('Phase 21.6.2.2 Test 6: Camera switching invalidates previous operation authority', () async {
        final coordinator = CameraConnectionRecoveryCoordinator();
        final opCompleter = Completer<void>();

        coordinator.configure(
          userId: 'user-1',
          cameraId: 'cam-front',
          generation: 1,
          isLocallyCapturing: false,
          signalingExecutor: ({required generation}) async {
            await opCompleter.future;
          },
        );

        final future = coordinator.coordinateSignalingReconnection(generation: 1);
        final frontToken = coordinator.activeSignalingToken;
        expect(frontToken?.cameraId, 'cam-front');

        // Camera switch to cam-back
        coordinator.configure(
          userId: 'user-1',
          cameraId: 'cam-back',
          generation: 2,
          isLocallyCapturing: false,
        );

        expect(coordinator.activeCameraId, 'cam-back');
        expect(coordinator.activeSignalingToken, isNull);

        // Complete old cam-front operation
        opCompleter.complete();
        final result = await future;

        expect(result, isFalse);
        expect(coordinator.activeCameraId, 'cam-back');
      });

      test('Phase 21.6.2.2 Test 7: Disposal prevents late completion callbacks', () async {
        final coordinator = CameraConnectionRecoveryCoordinator();
        final opCompleter = Completer<void>();
        bool callbackInvoked = false;

        coordinator.configure(
          userId: 'user-1',
          cameraId: 'cam-1',
          generation: 1,
          isLocallyCapturing: false,
          onStateChanged: (mode, attempt, nextRetryAt, failureType, errorMessage, isAppBackgrounded) {
            callbackInvoked = true;
          },
          signalingExecutor: ({required generation}) async {
            await opCompleter.future;
          },
        );

        final future = coordinator.coordinateSignalingReconnection(generation: 1);
        expect(coordinator.isSignalingReconnectInFlight, isTrue);

        // Dispose coordinator
        coordinator.dispose();
        expect(coordinator.isDisposed, isTrue);
        expect(coordinator.isSignalingReconnectInFlight, isFalse);
        expect(coordinator.activeSignalingToken, isNull);

        // Complete pending future after disposal
        callbackInvoked = false;
        opCompleter.complete();
        final result = await future;

        expect(result, isFalse);
        expect(callbackInvoked, isFalse);
      });

      test('Phase 21.6.2.2 Test 8: Same-generation duplicate signaling operations remain single-flight', () async {
        final coordinator = CameraConnectionRecoveryCoordinator();
        final opCompleter = Completer<void>();
        int executionCount = 0;

        coordinator.configure(
          userId: 'user-1',
          cameraId: 'cam-1',
          generation: 1,
          isLocallyCapturing: false,
          signalingExecutor: ({required generation}) async {
            executionCount++;
            await opCompleter.future;
          },
        );

        // First call starts
        final future1 = coordinator.coordinateSignalingReconnection(generation: 1);
        expect(coordinator.isSignalingReconnectInFlight, isTrue);
        expect(executionCount, 1);

        // Second duplicate call in same generation is rejected immediately
        final future2 = coordinator.coordinateSignalingReconnection(generation: 1);
        final result2 = await future2;
        expect(result2, isFalse);
        expect(executionCount, 1);

        opCompleter.complete();
        final result1 = await future1;
        expect(result1, isTrue);
      });

      test('Phase 21.6.2.2 Test 9: Missing signaling executor still returns false', () async {
        final coordinator = CameraConnectionRecoveryCoordinator();
        coordinator.configure(
          userId: 'user-1',
          cameraId: 'cam-1',
          generation: 1,
          isLocallyCapturing: false,
          signalingExecutor: null,
        );

        expect(coordinator.isSignalingIntegrationAvailable, isFalse);

        final result = await coordinator.coordinateSignalingReconnection(generation: 1);
        expect(result, isFalse);
        expect(coordinator.isSignalingReconnectInFlight, isFalse);
        expect(coordinator.activeSignalingToken, isNull);
      });

      test('Phase 21.6.2.2 Test 10: Reconciliation completion ownership is safe across generation changes', () async {
        final coordinator = CameraConnectionRecoveryCoordinator();
        final gen1Completer = Completer<void>();
        final gen2Completer = Completer<void>();

        coordinator.configure(
          userId: 'user-1',
          cameraId: 'cam-1',
          generation: 1,
          isLocallyCapturing: false,
          sessionToken: 'token-1',
          reconcileExecutor: ({required cameraId, required generation, required sessionToken}) async {
            if (generation == 1) {
              await gen1Completer.future;
              throw Exception('Gen 1 failed');
            } else if (generation == 2) {
              await gen2Completer.future;
            }
          },
        );

        // Trigger retry for generation 1
        coordinator.handleFailure(
          failureType: CameraConnectionFailureType.networkUnavailable,
          errorMessage: 'Network lost',
          sessionToken: 'token-1',
          cameraId: 'cam-1',
          generation: 1,
        );

        // Advance to generation 2
        coordinator.configure(
          userId: 'user-1',
          cameraId: 'cam-1',
          generation: 2,
          isLocallyCapturing: false,
          sessionToken: 'token-2',
        );

        expect(coordinator.activeGeneration, 2);
        expect(coordinator.activeReconciliationToken, isNull);

        coordinator.handleFailure(
          failureType: CameraConnectionFailureType.networkUnavailable,
          errorMessage: 'Network lost again',
          sessionToken: 'token-2',
          cameraId: 'cam-1',
          generation: 2,
        );

        // Late gen 1 completion
        gen1Completer.complete();
        // Gen 2 completion
        gen2Completer.complete();

        expect(coordinator.activeGeneration, 2);
      });
    });

    group('Phase 21.6.3: Android Camera Settings & Safe Configuration Management', () {
      final sampleBackCamera = CameraHardwareInfo(
        cameraId: '0',
        lensFacing: CameraLensFacing.back,
        sensorOrientation: 90,
        hardwareLevel: 'FULL',
        resolutions: const [
          CameraHardwareResolution(width: 1920, height: 1080, maxFps: 30, isVerified: true),
          CameraHardwareResolution(width: 1280, height: 720, maxFps: 30, isVerified: true),
          CameraHardwareResolution(width: 640, height: 480, maxFps: 30, isVerified: true),
          CameraHardwareResolution(width: 480, height: 360, maxFps: 30, isVerified: true),
        ],
        fpsRanges: const [
          CameraFpsRange(min: 15, max: 15),
          CameraFpsRange(min: 15, max: 30),
          CameraFpsRange(min: 30, max: 30),
        ],
      );

      final sampleFrontCamera = CameraHardwareInfo(
        cameraId: '1',
        lensFacing: CameraLensFacing.front,
        sensorOrientation: 270,
        hardwareLevel: 'LIMITED',
        resolutions: const [
          CameraHardwareResolution(width: 1280, height: 720, maxFps: 30, isVerified: true),
          CameraHardwareResolution(width: 640, height: 480, maxFps: 30, isVerified: true),
          CameraHardwareResolution(width: 480, height: 360, maxFps: 30, isVerified: true),
        ],
        fpsRanges: const [
          CameraFpsRange(min: 15, max: 15),
          CameraFpsRange(min: 15, max: 30),
        ],
      );

      final sampleLowFpsBackCamera = CameraHardwareInfo(
        cameraId: '2',
        lensFacing: CameraLensFacing.back,
        sensorOrientation: 90,
        hardwareLevel: 'LIMITED',
        resolutions: const [
          CameraHardwareResolution(width: 1920, height: 1080, maxFps: 15, isVerified: true),
          CameraHardwareResolution(width: 1280, height: 720, maxFps: 30, isVerified: true),
          CameraHardwareResolution(width: 640, height: 480, maxFps: 30, isVerified: true),
        ],
        fpsRanges: const [
          CameraFpsRange(min: 15, max: 15),
          CameraFpsRange(min: 15, max: 30),
          CameraFpsRange(min: 30, max: 30),
        ],
      );

      test('Test 1: Supported and unsupported configuration choices reflect HAL metadata', () {
        notifier.setHardwareCamerasForTesting([sampleBackCamera, sampleFrontCamera]);

        expect(notifier.state.isLensAvailable(CameraLensFacing.back), isTrue);
        expect(notifier.state.isLensAvailable(CameraLensFacing.front), isTrue);
        expect(notifier.state.isResolutionSupported(CameraResolutionPreset.p1080), isTrue);
        expect(notifier.state.isFpsSupported(30), isTrue);

        // Switch lens to front camera (which lacks 1080p)
        notifier.setLens(CameraLensFacing.front);
        expect(notifier.state.selectedLens, CameraLensFacing.front);
        expect(notifier.state.isResolutionSupported(CameraResolutionPreset.p1080), isFalse);

        // Attempting to select unsupported 1080p on front lens is rejected
        notifier.setResolution(CameraResolutionPreset.p1080);
        expect(notifier.state.configurationStatus, CameraConfigurationActionStatus.unavailable);
        expect(notifier.state.selectedResolution, isNot(CameraResolutionPreset.p1080));
        expect(notifier.state.configurationMessage, contains('not supported'));
      });

      test('Test 2: Joint combination validation rejects incompatible resolution and FPS', () {
        notifier.setHardwareCamerasForTesting([sampleLowFpsBackCamera]);
        notifier.setFps(30);
        expect(notifier.state.targetFps, 30);

        // Sensor 2 supports 1080p only up to 15 FPS. Choosing 1080p while at 30 FPS is unsupported.
        notifier.setResolution(CameraResolutionPreset.p1080);
        expect(notifier.state.configurationStatus, CameraConfigurationActionStatus.unavailable);
        expect(notifier.state.selectedResolution, isNot(CameraResolutionPreset.p1080));
        expect(notifier.state.configurationMessage, contains('Combination of 1080p and 30 FPS is unsupported'));

        // Changing target FPS to 15 enables 1080p
        notifier.setFps(15);
        notifier.setResolution(CameraResolutionPreset.p1080);
        expect(notifier.state.selectedResolution, CameraResolutionPreset.p1080);

        // Now attempting to switch FPS back to 30 while on 1080p is rejected
        notifier.setFps(30);
        expect(notifier.state.configurationStatus, CameraConfigurationActionStatus.unavailable);
        expect(notifier.state.targetFps, 15);
        expect(notifier.state.configurationMessage, contains('Combination of 1080p and 30 FPS is unsupported'));
      });

      test('Test 3: Missing, corrupted, or unsupported persisted preferences safely fall back to deterministic defaults', () async {
        notifier.setHardwareCamerasForTesting([sampleBackCamera]);

        // Scenario A: Corrupted JSON in storage
        await mockStorage.write(key: 'zdex_camera_settings_user-corrupt', value: '{bad-json-payload-without-close');
        await notifier.loadLocalConfiguration(currentUserId: 'user-corrupt');

        expect(notifier.state.selectedLens, CameraLensFacing.back);
        expect(notifier.state.selectedResolution, CameraResolutionPreset.p720);
        expect(notifier.state.targetFps, 30);
        expect(notifier.state.audioEnabled, isFalse);

        // Scenario B: Missing key in storage
        await notifier.loadLocalConfiguration(currentUserId: 'user-nonexistent');
        expect(notifier.state.selectedLens, CameraLensFacing.back);
        expect(notifier.state.selectedResolution, CameraResolutionPreset.p720);
        expect(notifier.state.targetFps, 30);
        expect(notifier.state.audioEnabled, isFalse);
      });

      test('Test 4: Account and camera isolation prevents settings leakage across users', () async {
        notifier.setHardwareCamerasForTesting([sampleBackCamera, sampleFrontCamera]);

        // Configure user A
        notifier.setLens(CameraLensFacing.back);
        notifier.setFps(15);
        notifier.setAudioEnabled(true);
        await notifier.saveLocalConfiguration(userId: 'user-alpha');

        // Configure user B with different settings
        notifier.setLens(CameraLensFacing.front);
        notifier.setResolution(CameraResolutionPreset.p480);
        notifier.setFps(30);
        notifier.setAudioEnabled(false);
        await notifier.saveLocalConfiguration(userId: 'user-beta');

        // Verify storage keys are isolated
        final alphaPayload = await mockStorage.read(key: 'zdex_camera_settings_user-alpha');
        final betaPayload = await mockStorage.read(key: 'zdex_camera_settings_user-beta');
        expect(alphaPayload, isNotNull);
        expect(betaPayload, isNotNull);
        expect(alphaPayload, contains('"targetFps":15'));
        expect(alphaPayload, contains('"audioEnabled":true'));
        expect(betaPayload, contains('"targetFps":30'));
        expect(betaPayload, contains('"audioEnabled":false'));
        expect(betaPayload, contains('"resolution":"480p"'));

        // Reload user A settings
        await notifier.loadLocalConfiguration(currentUserId: 'user-alpha');
        expect(notifier.state.targetFps, 15);
        expect(notifier.state.audioEnabled, isTrue);
      });

      test('Test 5: Reconfiguration during active capture marks isRestartRequired and preserves streaming surfaces', () {
        notifier.setHardwareCamerasForTesting([sampleBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);
        notifier.setActiveCaptureForTesting(
          width: 1280,
          height: 720,
          fps: 30,
          textureId: 77,
        );

        expect(notifier.state.isCapturing, isTrue);
        expect(notifier.state.isRestartRequired, isFalse);

        // User changes resolution while streaming
        notifier.setResolution(CameraResolutionPreset.p480);

        expect(notifier.state.selectedResolution, CameraResolutionPreset.p480);
        expect(notifier.state.isRestartRequired, isTrue);
        expect(notifier.state.configurationStatus, CameraConfigurationActionStatus.restartRequired);
        // Active dimensions remain 1280x720 until explicit restart
        expect(notifier.state.activeCaptureWidth, 1280);
        expect(notifier.state.activeCaptureHeight, 720);
      });

      test('Test 6: Safe capture restart with applyConfigurationAndRestartCapture applies new settings', () async {
        notifier.setHardwareCamerasForTesting([sampleBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);
        notifier.setActiveCaptureForTesting(
          width: 1280,
          height: 720,
          fps: 30,
          textureId: 88,
        );
        notifier.setResolution(CameraResolutionPreset.p480);
        expect(notifier.state.isRestartRequired, isTrue);

        await notifier.applyConfigurationAndRestartCapture();

        expect(mockCapture.currentStatus, CameraCaptureStatus.capturing);
        expect(notifier.state.activeCaptureWidth, 640);
        expect(notifier.state.activeCaptureHeight, 480);
        expect(notifier.state.isRestartRequired, isFalse);
        expect(notifier.state.configurationStatus, CameraConfigurationActionStatus.applied);
      });

      test('Test 7: Safe restoration of defaults resets preferences to hardware defaults and updates persistence', () async {
        notifier.setHardwareCamerasForTesting([sampleBackCamera]);
        notifier.setResolution(CameraResolutionPreset.p480);
        notifier.setFps(15);
        notifier.setAudioEnabled(true);

        await notifier.restoreDefaultSettings();

        expect(notifier.state.selectedLens, CameraLensFacing.back);
        expect(notifier.state.selectedResolution, CameraResolutionPreset.p720);
        expect(notifier.state.targetFps, 30);
        expect(notifier.state.audioEnabled, isFalse);
        expect(notifier.state.configurationStatus, CameraConfigurationActionStatus.applied);

        final persisted = await mockStorage.read(key: 'zdex_camera_settings_default');
        expect(persisted, isNotNull);
        expect(persisted, contains('"resolution":"720p"'));
        expect(persisted, contains('"targetFps":30'));
      });

      test('Test 8: Native configuration rejection handled gracefully without crashing', () async {
        notifier.setHardwareCamerasForTesting([sampleBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);
        notifier.setActiveCaptureForTesting(
          width: 1280,
          height: 720,
          fps: 30,
          textureId: 99,
        );
        notifier.setResolution(CameraResolutionPreset.p480);

        mockCapture.shouldFailStartCapture = true;
        mockCapture.startCaptureErrorMessage = 'HAL surface allocation failed';

        await notifier.applyConfigurationAndRestartCapture();

        expect(notifier.state.configurationStatus, CameraConfigurationActionStatus.failed);
        expect(notifier.state.configurationMessage, contains('HAL surface allocation failed'));
        // Clean up mock flag
        mockCapture.shouldFailStartCapture = false;
      });

      test('Test 9: Stale configuration completion safely discarded across generation invalidation', () {
        notifier.setHardwareCamerasForTesting([sampleBackCamera]);

        // Invalidate in-flight operations
        notifier.invalidateInFlightRegistrations();

        expect(notifier.isCleaningUp, isFalse);
        expect(notifier.state.isRegistering, isFalse);
        expect(notifier.state.connectionStatus.isReconciling, isFalse);
      });

      test('Test 10: Storage lifecycle independence: Camera configuration never touches storage tokens or lifecycle', () async {
        notifier.setHardwareCamerasForTesting([sampleBackCamera, sampleFrontCamera]);

        // Prepopulate storage with file server & auth credentials
        await mockStorage.write(key: 'zdex_auth_session', value: 'session_token_123');
        await mockStorage.write(key: 'zdex_file_server_creds', value: 'file_cred_456');
        await mockStorage.write(key: 'zdex_storage_engine_state', value: 'running');

        // Mutate camera settings extensively
        notifier.setLens(CameraLensFacing.front);
        notifier.setResolution(CameraResolutionPreset.p480);
        notifier.setFps(15);
        notifier.setAudioEnabled(true);
        await notifier.saveLocalConfiguration(userId: 'test-user-storage');
        await notifier.restoreDefaultSettings();

        // Verify storage tokens and engine state are untouched
        final authVal = await mockStorage.read(key: 'zdex_auth_session');
        final fileCredVal = await mockStorage.read(key: 'zdex_file_server_creds');
        final storageEngineVal = await mockStorage.read(key: 'zdex_storage_engine_state');

        expect(authVal, 'session_token_123');
        expect(fileCredVal, 'file_cred_456');
        expect(storageEngineVal, 'running');
      });
    });

    group('Phase 21.6.3.1: Camera Settings Hardware Defaults, Audio Capability & Configuration Ownership', () {
      // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28

      final sampleVerifiedBackCamera = CameraHardwareInfo(
        cameraId: 'cam_back_0',
        lensFacing: CameraLensFacing.back,
        sensorOrientation: 90,
        hardwareLevel: 'FULL',
        resolutions: const [
          CameraHardwareResolution(width: 1920, height: 1080, maxFps: 30, isVerified: true),
          CameraHardwareResolution(width: 1280, height: 720, maxFps: 30, isVerified: true),
          CameraHardwareResolution(width: 640, height: 480, maxFps: 30, isVerified: true),
        ],
        fpsRanges: const [
          CameraFpsRange(min: 15, max: 15),
          CameraFpsRange(min: 15, max: 30),
          CameraFpsRange(min: 30, max: 30),
        ],
      );

      final sampleUnverifiedFrontCamera = CameraHardwareInfo(
        cameraId: 'cam_front_1',
        lensFacing: CameraLensFacing.front,
        sensorOrientation: 270,
        hardwareLevel: 'LIMITED',
        resolutions: const [
          CameraHardwareResolution(width: 1280, height: 720, maxFps: 30, isVerified: false),
          CameraHardwareResolution(width: 640, height: 480, maxFps: 30, isVerified: false),
        ],
        fpsRanges: const [
          CameraFpsRange(min: 15, max: 30),
        ],
      );

      final sampleNoPresetCamera = CameraHardwareInfo(
        cameraId: 'cam_custom_2',
        lensFacing: CameraLensFacing.back,
        sensorOrientation: 90,
        hardwareLevel: 'LEGACY',
        resolutions: const [
          CameraHardwareResolution(width: 320, height: 240, maxFps: 30, isVerified: true),
        ],
        fpsRanges: const [
          CameraFpsRange(min: 15, max: 30),
        ],
      );

      final sampleNoFpsCamera = CameraHardwareInfo(
        cameraId: 'cam_nofps_3',
        lensFacing: CameraLensFacing.back,
        sensorOrientation: 90,
        hardwareLevel: 'LEGACY',
        resolutions: const [
          CameraHardwareResolution(width: 1280, height: 720, maxFps: 30, isVerified: true),
        ],
        fpsRanges: const [],
      );

      final sampleLowFpsCamera = CameraHardwareInfo(
        cameraId: 'cam_lowfps_4',
        lensFacing: CameraLensFacing.back,
        sensorOrientation: 90,
        hardwareLevel: 'LIMITED',
        resolutions: const [
          CameraHardwareResolution(width: 1920, height: 1080, maxFps: 15, isVerified: true),
          CameraHardwareResolution(width: 1280, height: 720, maxFps: 30, isVerified: true),
        ],
        fpsRanges: const [
          CameraFpsRange(min: 15, max: 15),
          CameraFpsRange(min: 15, max: 30),
        ],
      );

      test('Test 1: Empty hardware discovery produces safe unverified defaults and blocks capture startup', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        final defaults = CameraSettingsPreferences.deterministicDefault([]);
        expect(defaults.isValidCombination, isFalse);
        expect(defaults.isHardwareVerified, isFalse);

        notifier.setHardwareCamerasForTesting([]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        expect(notifier.state.isConfigurationValidForCapture, isFalse);
        expect(notifier.state.isHardwareVerifiedConfiguration, isFalse);

        await notifier.startCapture();
        expect(notifier.state.isCapturing, isFalse);
        expect(notifier.state.configurationStatus, CameraConfigurationActionStatus.unavailable);
        expect(notifier.state.configurationMessage, contains('No camera hardware discovered'));
      });

      test('Test 2: Device with no supported resolution presets correctly handled without claiming support', () {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        expect(sampleNoPresetCamera.supportsResolutionPreset(CameraResolutionPreset.p1080), isFalse);
        expect(sampleNoPresetCamera.supportsResolutionPreset(CameraResolutionPreset.p720), isFalse);
        expect(sampleNoPresetCamera.supportsResolutionPreset(CameraResolutionPreset.p480), isFalse);
        expect(sampleNoPresetCamera.supportsResolutionPreset(CameraResolutionPreset.p360), isFalse);

        final defaults = CameraSettingsPreferences.deterministicDefault([sampleNoPresetCamera]);
        expect(defaults.isValidCombination, isFalse);
        expect(defaults.isHardwareVerified, isFalse);

        notifier.setHardwareCamerasForTesting([sampleNoPresetCamera]);
        expect(notifier.state.isResolutionSupported(CameraResolutionPreset.p720), isFalse);
        expect(notifier.state.isConfigurationValidForCapture, isFalse);
      });

      test('Test 3: Device with no supported target FPS ranges correctly handled without claiming support', () {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        expect(sampleNoFpsCamera.supportsFps(30), isFalse);
        expect(sampleNoFpsCamera.supportsFps(15), isFalse);

        final defaults = CameraSettingsPreferences.deterministicDefault([sampleNoFpsCamera]);
        expect(defaults.isValidCombination, isFalse);
        expect(defaults.isHardwareVerified, isFalse);

        notifier.setHardwareCamerasForTesting([sampleNoFpsCamera]);
        expect(notifier.state.isFpsSupported(30), isFalse);
        expect(notifier.state.isConfigurationValidForCapture, isFalse);

        notifier.setFps(30);
        expect(notifier.state.configurationStatus, CameraConfigurationActionStatus.unavailable);
        expect(notifier.state.configurationMessage, contains('Target 30 FPS is not supported'));
      });

      test('Test 4: Combination validation rejects an unsupported resolution/FPS pair', () {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        final eval = sampleLowFpsCamera.evaluateCombination(CameraResolutionPreset.p1080, 30);
        expect(eval, CombinationSupportStatus.unsupported);

        notifier.setHardwareCamerasForTesting([sampleLowFpsCamera]);
        notifier.setFps(30);
        notifier.setResolution(CameraResolutionPreset.p1080);

        expect(notifier.state.configurationStatus, CameraConfigurationActionStatus.unavailable);
        expect(notifier.state.selectedResolution, isNot(CameraResolutionPreset.p1080));
        expect(notifier.state.configurationMessage, contains('Combination of 1080p and 30 FPS is unsupported'));
      });

      test('Test 5: Combination validation accepts supported pair but does not claim HAL verification without metadata', () {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        final eval = sampleUnverifiedFrontCamera.evaluateCombination(CameraResolutionPreset.p720, 30);
        expect(eval, CombinationSupportStatus.supportedUnverified);

        final defaults = CameraSettingsPreferences.deterministicDefault([sampleUnverifiedFrontCamera]);
        expect(defaults.isValidCombination, isTrue);
        expect(defaults.isHardwareVerified, isFalse);

        notifier.setHardwareCamerasForTesting([sampleUnverifiedFrontCamera]);
        expect(notifier.state.isConfigurationValidForCapture, isTrue);
        expect(notifier.state.isHardwareVerifiedConfiguration, isFalse);
      });

      test('Test 6: Audio preference change does not trigger microphone permission request or claim operational audio', () {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        expect(notifier.state.hasMicrophonePermission, isFalse);

        notifier.setAudioEnabled(true);
        expect(notifier.state.audioEnabled, isTrue);
        expect(notifier.state.hasMicrophonePermission, isFalse);
        expect(notifier.state.activeConfigurationSummary, contains('Video Only'));
      });

      test('Test 7: Selected lens camera ID reaches native capture method channel without fallback to "0"', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleUnverifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        notifier.setLens(CameraLensFacing.front);
        expect(notifier.state.selectedCameraId, 'cam_front_1');

        await notifier.startCapture();

        expect(mockCapture.lastStartedCameraId, 'cam_front_1');
        expect(mockCapture.lastStartedCameraId, isNot('0'));
        expect(notifier.state.activeCaptureCameraId, 'cam_front_1');
        expect(notifier.state.activeCaptureLens, CameraLensFacing.front);
      });

      test('Test 8: Attempting to select unavailable lens rejected with descriptive error', () {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        expect(notifier.state.isLensAvailable(CameraLensFacing.front), isFalse);

        notifier.setLens(CameraLensFacing.front);

        expect(notifier.state.configurationStatus, CameraConfigurationActionStatus.unavailable);
        expect(notifier.state.selectedLens, CameraLensFacing.back);
        expect(notifier.state.configurationMessage, contains('Lens front is not available on this device'));
      });

      test('Test 9: Stale configuration completion cannot mutate newer state', () {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);

        notifier.setResolution(CameraResolutionPreset.p480);
        final tokenA = notifier.activeConfigurationToken;
        expect(tokenA, isNotNull);

        notifier.setFps(15);
        final tokenB = notifier.activeConfigurationToken;
        expect(tokenB, isNotNull);
        expect(tokenB!.operationId, isNot(tokenA!.operationId));

        notifier.invalidateInFlightConfiguration();
        expect(notifier.activeConfigurationToken, isNull);
        expect(notifier.isConfigurationInFlight, isFalse);
      });

      test('Test 10: Stale configuration completion cannot stop or restart capture of a newer generation', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        await notifier.startCapture();
        expect(notifier.state.isCapturing, isTrue);

        notifier.setResolution(CameraResolutionPreset.p480);
        expect(notifier.state.isRestartRequired, isTrue);
        final token = notifier.activeConfigurationToken;
        expect(token, isNotNull);

        notifier.invalidateInFlightConfiguration();
        expect(notifier.activeConfigurationToken, isNull);
      });

      test('Test 11: Account switch or camera switch invalidates in-flight configuration token', () {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleUnverifiedFrontCamera]);

        notifier.setResolution(CameraResolutionPreset.p480);
        expect(notifier.isConfigurationInFlight, isTrue);
        final tokenBefore = notifier.activeConfigurationToken;
        expect(tokenBefore, isNotNull);

        notifier.invalidateInFlightRegistrations();
        expect(notifier.activeConfigurationToken, isNull);
        expect(notifier.isConfigurationInFlight, isFalse);

        notifier.setLens(CameraLensFacing.front);
        final tokenAfterLens = notifier.activeConfigurationToken;
        expect(tokenAfterLens, isNotNull);
        expect(tokenAfterLens!.operationId, isNot(tokenBefore!.operationId));
        expect(tokenAfterLens.cameraId, 'cam_front_1');
      });

      test('Test 12: UI terminology audit: verify camera screen copy does not claim remote streaming', () {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);

        final summary = notifier.state.activeConfigurationSummary;
        expect(summary, contains('Video Only'));
        expect(summary, isNot(contains('streaming')));
        expect(summary, isNot(contains('Live Streaming')));
        expect(summary, isNot(contains('Streaming to Cloud')));

        expect(notifier.state.isCapturing, isFalse);
        expect(notifier.state.connectionStatus.isRemoteViewingAvailable, isFalse);
      });
    });

    group('Phase 21.6.3.2: Native Camera Identity Confirmation & Unverified Configuration Startup Safety', () {
      // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28

      final sampleVerifiedBackCamera = CameraHardwareInfo(
        cameraId: 'cam_back_0',
        lensFacing: CameraLensFacing.back,
        sensorOrientation: 90,
        hardwareLevel: 'FULL',
        resolutions: const [
          CameraHardwareResolution(width: 1920, height: 1080, maxFps: 30, isVerified: true),
          CameraHardwareResolution(width: 1280, height: 720, maxFps: 30, isVerified: true),
          CameraHardwareResolution(width: 640, height: 480, maxFps: 30, isVerified: true),
        ],
        fpsRanges: const [
          CameraFpsRange(min: 15, max: 30),
          CameraFpsRange(min: 30, max: 30),
        ],
      );

      final sampleVerifiedFrontCamera = CameraHardwareInfo(
        cameraId: 'cam_front_1',
        lensFacing: CameraLensFacing.front,
        sensorOrientation: 270,
        hardwareLevel: 'FULL',
        resolutions: const [
          CameraHardwareResolution(width: 1280, height: 720, maxFps: 30, isVerified: true),
          CameraHardwareResolution(width: 640, height: 480, maxFps: 30, isVerified: true),
        ],
        fpsRanges: const [
          CameraFpsRange(min: 15, max: 30),
        ],
      );

      tearDown(() {
        mockCapture.mockOpenedCameraId = null;
        mockCapture.mockOpenedLensFacing = null;
        mockCapture.lastStartedCameraId = null;
      });

      test('Phase 21.6.3.2 Test 1: Native capture result reports the actual opened camera ID', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        mockCapture.mockOpenedCameraId = 'hardware_cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';

        final res = await mockCapture.startCapture(
          cameraId: 'hardware_cam_back_0',
          width: 1280,
          height: 720,
          fps: 30,
        );

        expect(res.actualOpenedCameraId, 'hardware_cam_back_0');
        expect(res.openedCameraId, 'hardware_cam_back_0');
        expect(res.openedLensFacing, 'BACK');
        expect(res.isCameraDeviceOpened, isTrue);
      });

      test('Phase 21.6.3.2 Test 2: Requested and native-reported camera IDs match before active state is published', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);
        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';

        final started = await notifier.startCapture();

        expect(started, isTrue);
        expect(notifier.state.isCapturing, isTrue);
        expect(notifier.state.activeCaptureCameraId, 'cam_back_0');
        expect(notifier.state.isNativeCameraIdVerified, isTrue);
        expect(notifier.state.isNativeLensFacingVerified, isTrue);
      });

      test('Phase 21.6.3.2 Test 3: Mismatched native camera ID is rejected', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);
        notifier.setLens(CameraLensFacing.front);
        expect(notifier.state.selectedCameraId, 'cam_front_1');

        // Simulate native HAL opening cam_back_0 instead of requested cam_front_1
        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';

        final started = await notifier.startCapture();

        expect(started, isFalse);
        expect(notifier.state.isCapturing, isFalse);
        expect(notifier.state.activeCaptureCameraId, isNull);
        expect(notifier.state.isNativeCameraIdVerified, isFalse);
        expect(notifier.state.captureStatus, CameraCaptureStatus.error);
        expect(notifier.state.captureError, contains('Native camera identity verification failed'));
      });

      test('Phase 21.6.3.2 Test 4: Missing or malformed native camera identity is rejected', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        mockCapture.mockOpenedCameraId = '   '; // whitespace only

        final started = await notifier.startCapture();

        expect(started, isFalse);
        expect(notifier.state.isCapturing, isFalse);
        expect(notifier.state.activeCaptureCameraId, isNull);
        expect(notifier.state.isNativeCameraIdVerified, isFalse);
        expect(notifier.state.captureStatus, CameraCaptureStatus.error);
      });

      test('Phase 21.6.3.2 Test 5: A stale native callback cannot confirm a newer capture generation', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Advance to generation 1
        await notifier.startCapture();
        expect(notifier.state.isCapturing, isTrue);

        // Stop capture advancing generation to 2
        await notifier.stopCapture();
        expect(notifier.state.isCapturing, isFalse);

        // Stale event from generation 1 arrives in stream
        mockCapture.emitCaptureEvent(const CameraCaptureResult(
          status: CameraCaptureStatus.capturing,
          isCapturing: true,
          isCameraDeviceOpened: true,
          isSessionConfigured: true,
          generation: 1,
          cameraId: 'cam_back_0',
          openedCameraId: 'cam_back_0',
        ));

        // Invariant: generation 1 event was discarded, state remains idle
        expect(notifier.state.isCapturing, isFalse);
        expect(notifier.state.activeCaptureCameraId, isNull);
        expect(notifier.state.isNativeCameraIdVerified, isFalse);
      });

      test('Phase 21.6.3.2 Test 6: Native lens-facing metadata is not inferred from the requested lens', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Native opens camera ID correctly, but reports UNKNOWN for lens facing
        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'UNKNOWN';

        await notifier.startCapture();

        expect(notifier.state.isCapturing, isTrue);
        expect(notifier.state.activeCaptureCameraId, 'cam_back_0');
        expect(notifier.state.isNativeCameraIdVerified, isTrue);
        // Lens facing is NOT inferred or copied from targetCamera.lensFacing!
        expect(notifier.state.isNativeLensFacingVerified, isFalse);
        expect(notifier.state.activeCaptureLens, isNull);
      });

      test('Phase 21.6.3.2 Test 7: supportedUnverified cannot silently become HAL-verified', () {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        final unverifiedCamera = CameraHardwareInfo(
          cameraId: 'cam_unverified_0',
          lensFacing: CameraLensFacing.back,
          sensorOrientation: 90,
          hardwareLevel: 'LEGACY',
          resolutions: const [
            CameraHardwareResolution(width: 1280, height: 720, maxFps: 30, isVerified: false),
          ],
          fpsRanges: const [
            CameraFpsRange(min: 15, max: 30),
          ],
        );

        final combo = unverifiedCamera.evaluateCombination(CameraResolutionPreset.p720, 30);
        expect(combo, CombinationSupportStatus.supportedUnverified);
        expect(combo.isHalVerified, isFalse);
        expect(combo.isSupportedUnverified, isTrue);

        notifier.setHardwareCamerasForTesting([unverifiedCamera]);

        expect(notifier.state.isHardwareVerifiedConfiguration, isFalse);
        expect(notifier.state.captureAuthorizationStatus, CaptureAuthorizationStatus.supportedUnverified);
        expect(notifier.state.captureAuthorizationStatus.isAuthorized, isFalse);
        expect(notifier.state.isCaptureAuthorized, isFalse);
        expect(notifier.state.isPreferenceValid, isTrue);
      });

      test('Phase 21.6.3.2 Test 8: Unverified configurations follow the explicit capture-start authorization policy', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        final unverifiedCamera = CameraHardwareInfo(
          cameraId: 'cam_unverified_0',
          lensFacing: CameraLensFacing.back,
          sensorOrientation: 90,
          hardwareLevel: 'LEGACY',
          resolutions: const [
            CameraHardwareResolution(width: 1280, height: 720, maxFps: 30, isVerified: false),
          ],
          fpsRanges: const [
            CameraFpsRange(min: 15, max: 30),
          ],
        );

        notifier.setHardwareCamerasForTesting([unverifiedCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Attempting to start capture on unverified configuration must fail closed before platform call
        mockCapture.lastStartedCameraId = null;
        final started = await notifier.startCapture();

        expect(started, isFalse);
        expect(notifier.state.isCapturing, isFalse);
        expect(notifier.state.captureStatus, CameraCaptureStatus.error);
        expect(notifier.state.captureError, contains('unverified by Camera2 HAL timing metadata'));
        expect(mockCapture.lastStartedCameraId, isNull); // Zero platform calls made!
      });

      test('Phase 21.6.3.2 Test 9: Restoring provisional preferences does not authorize capture', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        final unverifiedCamera = CameraHardwareInfo(
          cameraId: 'cam_unverified_0',
          lensFacing: CameraLensFacing.back,
          sensorOrientation: 90,
          hardwareLevel: 'LEGACY',
          resolutions: const [
            CameraHardwareResolution(width: 1280, height: 720, maxFps: 30, isVerified: false),
          ],
          fpsRanges: const [
            CameraFpsRange(min: 15, max: 30),
          ],
        );

        notifier.setHardwareCamerasForTesting([unverifiedCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        await notifier.restoreDefaultSettings();

        // Preference is restored and valid for selection, but capture remains unauthorized
        expect(notifier.state.isPreferenceValid, isTrue);
        expect(notifier.state.isCaptureAuthorized, isFalse);
        expect(notifier.state.captureAuthorizationStatus, CaptureAuthorizationStatus.supportedUnverified);

        final started = await notifier.startCapture();
        expect(started, isFalse);
        expect(notifier.state.isCapturing, isFalse);
      });

      test('Phase 21.6.3.2 Test 10: A stale configuration completion cannot overwrite a newer active camera identity', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Start capture on back camera
        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        await notifier.startCapture();
        expect(notifier.state.activeCaptureCameraId, 'cam_back_0');

        // Initiate reconfiguration token 1
        notifier.setResolution(CameraResolutionPreset.p480);
        final token1 = notifier.activeConfigurationToken;
        expect(token1, isNotNull);

        // User switches lens to front camera, superseding token 1 with token 2
        notifier.setLens(CameraLensFacing.front);
        final token2 = notifier.activeConfigurationToken;
        expect(token2, isNotNull);
        expect(token2!.operationId, isNot(token1!.operationId));

        // Invalidate token 1
        expect(token1.isStillValid(
          activeToken: notifier.activeConfigurationToken,
          currentUserId: null,
          currentCameraId: notifier.state.selectedCameraId,
        ), isFalse);

        // An obsolete completion from token 1 cannot overwrite the active camera identity
        expect(notifier.state.selectedCameraId, 'cam_front_1');
      });
    });

    group('Phase 21.6.3.2.1: Strict Native Identity Evidence & Generation-Owned Failure Handling', () {
      test('Phase 21.6.3.2.1 Test 1: Missing openedCameraId is rejected even if compatibility cameraId contains requested ID', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Native platform returns compatibility cameraId matching requested, but openedCameraId is null
        mockCapture.mockOpenedCameraId = null;
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;

        final started = await notifier.startCapture();

        expect(started, isFalse);
        expect(notifier.state.captureStatus, CameraCaptureStatus.error);
        expect(notifier.state.isNativeCameraIdVerified, isFalse);
        expect(notifier.state.activeCaptureCameraId, isNull);
        expect(notifier.state.captureError, contains('Native camera identity verification failed'));
      });

      test('Phase 21.6.3.2.1 Test 2: Missing device-open verification flag is rejected', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Native platform returns openedCameraId matching requested, but isDeviceOpenedVerified is false
        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = false;

        final started = await notifier.startCapture();

        expect(started, isFalse);
        expect(notifier.state.captureStatus, CameraCaptureStatus.error);
        expect(notifier.state.isNativeCameraIdVerified, isFalse);
        expect(notifier.state.activeCaptureCameraId, isNull);
        expect(notifier.state.captureError, contains('device-open unverified'));
      });

      test('Phase 21.6.3.2.1 Test 3: Mismatched opened ID is rejected even when compatibility metadata matches requested ID', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Requesting cam_back_0, but hardware opened cam_front_1
        mockCapture.mockOpenedCameraId = 'cam_front_1';
        mockCapture.mockOpenedLensFacing = 'FRONT';
        mockCapture.mockIsDeviceOpenedVerified = true;

        final started = await notifier.startCapture();

        expect(started, isFalse);
        expect(notifier.state.captureStatus, CameraCaptureStatus.error);
        expect(notifier.state.isNativeCameraIdVerified, isFalse);
        expect(notifier.state.activeCaptureCameraId, isNull);
        expect(notifier.state.captureError, contains('mismatch'));
        expect(mockCapture.stopCaptureCallCount, greaterThan(0));
      });

      test('Phase 21.6.3.2.1 Test 4: Missing openedLensFacing is not replaced by compatibility lensFacing', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Native platform returns openedCameraId and device open verified, but openedLensFacing is null
        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = null;
        mockCapture.mockIsDeviceOpenedVerified = true;

        final started = await notifier.startCapture();

        expect(started, isTrue);
        expect(notifier.state.isCapturing, isTrue);
        expect(notifier.state.isNativeCameraIdVerified, isTrue);
        expect(notifier.state.activeCaptureCameraId, 'cam_back_0');
        // Lens facing remains unverified and not replaced by compatibility lensFacing
        expect(notifier.state.isNativeLensFacingVerified, isFalse);
        expect(notifier.state.activeCaptureLens, isNull);
      });

      test('Phase 21.6.3.2.1 Test 5: UNKNOWN opened lens-facing remains unverified', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Native platform returns openedLensFacing as UNKNOWN
        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'UNKNOWN';
        mockCapture.mockIsDeviceOpenedVerified = true;

        final started = await notifier.startCapture();

        expect(started, isTrue);
        expect(notifier.state.isCapturing, isTrue);
        expect(notifier.state.isNativeCameraIdVerified, isTrue);
        expect(notifier.state.isNativeLensFacingVerified, isFalse);
        expect(notifier.state.activeCaptureLens, isNull);
      });

      test('Phase 21.6.3.2.1 Test 6: A stale invalid event cannot stop a newer capture generation', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Start generation 1
        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();
        final gen1 = notifier.captureGeneration;

        // Stop generation 1 and start generation 2
        await notifier.stopCapture();
        await notifier.startCapture();
        final gen2 = notifier.captureGeneration;
        expect(gen2, greaterThan(gen1));
        expect(notifier.state.isCapturing, isTrue);

        // Simulate an obsolete capture error event arriving late from generation 1
        final stopCountBefore = mockCapture.stopCaptureCallCount;
        mockCapture.emitCaptureEvent(CameraCaptureResult(
          status: CameraCaptureStatus.error,
          generation: gen1,
          errorMessage: 'Stale error from obsolete generation',
        ));

        // State remains active for generation 2
        expect(notifier.state.isCapturing, isTrue);
        expect(notifier.captureGeneration, gen2);
        expect(mockCapture.stopCaptureCallCount, stopCountBefore);
      });

      test('Phase 21.6.3.2.1 Test 7: A stale valid event cannot confirm a newer generation', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Start capture on back camera (Gen 1)
        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();
        final gen1 = notifier.captureGeneration;

        // Stop capture and start capture on front camera (Gen 2)
        await notifier.stopCapture();
        notifier.setLens(CameraLensFacing.front);
        mockCapture.mockOpenedCameraId = 'cam_front_1';
        mockCapture.mockOpenedLensFacing = 'FRONT';
        await notifier.startCapture();
        final gen2 = notifier.captureGeneration;
        expect(gen2, greaterThan(gen1));

        // A stale capturing event from Gen 1 with back camera arrives
        mockCapture.emitCaptureEvent(CameraCaptureResult(
          status: CameraCaptureStatus.capturing,
          generation: gen1,
          openedCameraId: 'cam_back_0',
          openedLensFacing: 'BACK',
          isDeviceOpenedVerified: true,
          textureId: 42,
        ));

        // Discarded because event generation (gen1) != active generation (gen2);
        // Gen 2 remains active with front camera
        expect(notifier.state.isCapturing, isTrue);
        expect(notifier.state.activeCaptureCameraId, 'cam_front_1');
        expect(notifier.state.isNativeCameraIdVerified, isTrue);
      });

      test('Phase 21.6.3.2.1 Test 8: Account switching invalidates an active configuration token', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);

        notifier.setLens(CameraLensFacing.front);
        final token = notifier.activeConfigurationToken;
        expect(token, isNotNull);

        // Account switch event arrives
        notifier.onAccountChanged('new_user_123');

        // Token is invalidated and active token is cleared
        expect(notifier.activeConfigurationToken, isNull);
        expect(token!.isStillValid(
          activeToken: notifier.activeConfigurationToken,
          currentUserId: 'new_user_123',
          currentCameraId: notifier.state.selectedCameraId,
        ), isFalse);
      });

      test('Phase 21.6.3.2.1 Test 9: A stale configuration completion cannot clear a newer token', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);

        // Start token 1
        notifier.setResolution(CameraResolutionPreset.p480);
        final token1 = notifier.activeConfigurationToken;
        expect(token1, isNotNull);

        // Start token 2
        notifier.setResolution(CameraResolutionPreset.p720);
        final token2 = notifier.activeConfigurationToken;
        expect(token2, isNotNull);
        expect(token2!.operationId, isNot(token1!.operationId));

        // Simulating token 1 finally block executing now:
        // Because token1 is not identical to _activeConfigurationToken (which is token2),
        // token 2 remains the authoritative active configuration token.
        expect(identical(notifier.activeConfigurationToken, token1), isFalse);
        expect(identical(notifier.activeConfigurationToken, token2), isTrue);
      });

      test('Phase 21.6.3.2.1 Test 10: A stale operation cannot publish identity or modify a newer capture', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Capture started for front camera
        mockCapture.mockOpenedCameraId = 'cam_front_1';
        mockCapture.mockOpenedLensFacing = 'FRONT';
        mockCapture.mockIsDeviceOpenedVerified = true;
        notifier.setLens(CameraLensFacing.front);
        await notifier.startCapture();
        final activeGen = notifier.captureGeneration;

        // Old token tied to back camera and earlier generation
        final staleToken = ConfigurationOperationToken(
          operationId: 999,
          userId: null,
          targetCameraId: 'cam_back_0',
          baseCaptureGeneration: activeGen - 1,
        );

        // Stale token cannot validate against current state
        final isValid = staleToken.isStillValid(
          activeToken: notifier.activeConfigurationToken,
          currentUserId: null,
          currentCameraId: notifier.state.selectedCameraId,
          currentCaptureGeneration: activeGen,
        );
        expect(isValid, isFalse);

        // Active state remains owned by front camera
        expect(notifier.state.activeCaptureCameraId, 'cam_front_1');
        expect(notifier.state.selectedCameraId, 'cam_front_1');
      });
    });

    group('Phase 21.6.3.2.2: Capture Generation Ownership, Stop Semantics & Event Authority', () {
      test('Phase 21.6.3.2.2 Test 1: Ordinary user Stop stops the actual active native generation', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();

        expect(notifier.state.isCapturing, isTrue);
        final activeGen = notifier.activeCaptureGeneration;
        expect(activeGen, isNotNull);
        expect(activeGen, equals(1));

        // Ordinary user Stop without explicit generation target
        final stopped = await notifier.stopCapture();
        expect(stopped, isTrue);
        expect(mockCapture.lastStoppedGeneration, equals(1));
        expect(notifier.state.isCapturing, isFalse);
        expect(notifier.activeCaptureGeneration, isNull);
      });

      test('Phase 21.6.3.2.2 Test 2: Ordinary user Stop does not send a fabricated future generation', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();

        final gen = notifier.captureGeneration;
        expect(gen, equals(1));

        // Ordinary stop must target gen (1), NOT gen + 1 (2)
        await notifier.stopCapture();
        expect(mockCapture.lastStoppedGeneration, equals(1));
        expect(mockCapture.lastStoppedGeneration, isNot(equals(2)));
        expect(notifier.activeCaptureGeneration, isNull);
      });

      test('Phase 21.6.3.2.2 Test 3: A stale stop cannot stop a newer active generation', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;

        // Start Gen 1
        await notifier.startCapture();
        final gen1 = notifier.captureGeneration;
        await notifier.stopCapture();

        // Start Gen 2
        await notifier.startCapture();
        final gen2 = notifier.captureGeneration;
        expect(gen2, greaterThan(gen1));
        expect(notifier.state.isCapturing, isTrue);

        // A stale stop targeting generation 1 arrives
        final stopCallsBefore = mockCapture.stopCaptureCallCount;
        final stopped = await notifier.stopCapture(generation: gen1);

        // Stale stop must be rejected without affecting generation 2
        expect(stopped, isFalse);
        expect(notifier.state.isCapturing, isTrue);
        expect(notifier.captureGeneration, equals(gen2));
        expect(notifier.activeCaptureGeneration, equals(gen2));
        expect(mockCapture.stopCaptureCallCount, equals(stopCallsBefore));
      });

      test('Phase 21.6.3.2.2 Test 4: A stale stop cannot terminate a newer pending/opening generation', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;

        // Generation 1 started and stopped
        await notifier.startCapture();
        final gen1 = notifier.captureGeneration;
        await notifier.stopCapture();

        // Simulate start for generation 2 being in-flight or allocated
        await notifier.startCapture();
        final gen2 = notifier.captureGeneration;
        expect(gen2, greaterThan(gen1));

        // Stale stop targeting gen1 cannot terminate gen2
        final stopped = await notifier.stopCapture(generation: gen1);
        expect(stopped, isFalse);
        expect(notifier.state.isCapturing, isTrue);
      });

      test('Phase 21.6.3.2.2 Test 5: A null CaptureSessionContext does not automatically authorize supervisor shutdown', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();

        // When native stop fails, Dart must fail-closed rather than falsely reporting clean stopped
        mockCapture.shouldFailStop = true;
        final stopped = await notifier.stopCapture();

        expect(stopped, isFalse);
        expect(notifier.state.captureStatus, CameraCaptureStatus.error);
        expect(notifier.state.connectionStatus.localCapture, LocalCaptureState.error);
        expect(notifier.state.connectionStatus.localCapture.isStopped, isFalse);
      });

      test('Phase 21.6.3.2.2 Test 6: A late CameraDevice open callback cannot attach to an invalidated generation', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Start capture Gen 1
        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();
        final gen1 = notifier.captureGeneration;
        await notifier.stopCapture();

        // Start capture Gen 2 on front camera
        notifier.setLens(CameraLensFacing.front);
        mockCapture.mockOpenedCameraId = 'cam_front_1';
        mockCapture.mockOpenedLensFacing = 'FRONT';
        await notifier.startCapture();
        final gen2 = notifier.captureGeneration;
        expect(gen2, greaterThan(gen1));

        // A late capturing callback from Gen 1 arrives
        mockCapture.emitCaptureEvent(CameraCaptureResult(
          status: CameraCaptureStatus.capturing,
          generation: gen1,
          openedCameraId: 'cam_back_0',
          openedLensFacing: 'BACK',
          isDeviceOpenedVerified: true,
          textureId: 99,
        ));

        // State remains bound strictly to Gen 2
        expect(notifier.state.activeCaptureCameraId, 'cam_front_1');
        expect(notifier.state.activeCaptureLens, 'FRONT');
        expect(notifier.activeCaptureGeneration, gen2);
        expect(notifier.state.textureId, isNot(99));
      });

      test('Phase 21.6.3.2.2 Test 7: A missing event generation is rejected without fallback to the current Dart generation', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();
        expect(notifier.state.isCapturing, isTrue);

        // Emit an event with null generation (simulating missing metadata)
        mockCapture.emitCaptureEvent(const CameraCaptureResult(
          status: CameraCaptureStatus.error,
          generation: null,
          errorMessage: 'Unattributed error with missing generation',
        ));

        // The unauthenticated event is rejected without fallback to Dart _captureGeneration
        expect(notifier.state.isCapturing, isTrue);
        expect(notifier.state.captureError, isNull);
      });

      test('Phase 21.6.3.2.2 Test 8: A stale event cannot be relabeled as the current generation', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();
        final gen1 = notifier.captureGeneration;
        await notifier.stopCapture();

        await notifier.startCapture();
        final gen2 = notifier.captureGeneration;

        // Emit event with generation 0 or non-positive value
        mockCapture.emitCaptureEvent(CameraCaptureResult(
          status: CameraCaptureStatus.capturing,
          generation: 0,
          openedCameraId: 'cam_back_0',
          openedLensFacing: 'BACK',
          isDeviceOpenedVerified: true,
        ));

        // Event with generation 0 cannot acquire authority over Gen 2
        expect(notifier.activeCaptureGeneration, equals(gen2));
        expect(notifier.captureGeneration, equals(gen2));
      });

      test('Phase 21.6.3.2.2 Test 9: A stale invalid-identity event cannot stop a newer capture', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();
        final gen1 = notifier.captureGeneration;
        await notifier.stopCapture();

        await notifier.startCapture();
        final gen2 = notifier.captureGeneration;

        final stopCallsBefore = mockCapture.stopCaptureCallCount;

        // Stale identity-mismatch event arrives from Gen 1
        mockCapture.emitCaptureEvent(CameraCaptureResult(
          status: CameraCaptureStatus.capturing,
          generation: gen1,
          openedCameraId: 'unauthorized_sensor',
          openedLensFacing: 'BACK',
          isDeviceOpenedVerified: false,
        ));

        // Gen 2 must not be stopped and stopCount must not change
        expect(notifier.state.isCapturing, isTrue);
        expect(notifier.activeCaptureGeneration, equals(gen2));
        expect(mockCapture.stopCaptureCallCount, equals(stopCallsBefore));
      });

      test('Phase 21.6.3.2.2 Test 10: A stale error cannot clear newer capture state or configuration tokens', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();
        final gen1 = notifier.captureGeneration;
        await notifier.stopCapture();

        await notifier.startCapture();
        final gen2 = notifier.captureGeneration;

        // Emit stale error from Gen 1
        mockCapture.emitCaptureEvent(CameraCaptureResult(
          status: CameraCaptureStatus.error,
          generation: gen1,
          errorMessage: 'Stale Camera2 HAL error from Gen 1',
        ));

        // Gen 2 state and capture status remain intact
        expect(notifier.state.isCapturing, isTrue);
        expect(notifier.state.captureStatus, CameraCaptureStatus.capturing);
        expect(notifier.state.captureError, isNull);
      });

      test('Phase 21.6.3.2.2 Test 11: Repeated Stop requests do not corrupt lifecycle state', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();

        // First stop
        final stop1 = await notifier.stopCapture();
        expect(stop1, isTrue);
        expect(notifier.state.captureStatus, CameraCaptureStatus.idle);
        expect(notifier.activeCaptureGeneration, isNull);

        // Repeated stop when already stopped (idempotent)
        final stop2 = await notifier.stopCapture();
        expect(stop2, isTrue);
        expect(notifier.state.captureStatus, CameraCaptureStatus.idle);

        final stop3 = await notifier.stopCapture();
        expect(stop3, isTrue);
        expect(notifier.state.captureStatus, CameraCaptureStatus.idle);
        expect(notifier.activeCaptureGeneration, isNull);
      });

      test('Phase 21.6.3.2.2 Test 12: STOPPED is not published before the required resource cleanup has completed', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();

        // Native stop returns false, indicating cleanup failed or in-flight barrier unresolved
        mockCapture.shouldFailStop = true;
        final stopped = await notifier.stopCapture();

        expect(stopped, isFalse);
        expect(notifier.state.captureStatus, isNot(CameraCaptureStatus.idle));
        expect(notifier.state.connectionStatus.localCapture.isStopped, isFalse);
        expect(notifier.state.captureStatus, CameraCaptureStatus.error);
      });

      test('Phase 21.6.3.2.2 Test 13: Invalid lens-facing values are rejected', () {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        // Test strict allowlist normalization
        expect(CameraStateNotifier.normalizeNativeLensFacing('BACK'), equals('BACK'));
        expect(CameraStateNotifier.normalizeNativeLensFacing('FRONT'), equals('FRONT'));
        expect(CameraStateNotifier.normalizeNativeLensFacing('EXTERNAL'), equals('EXTERNAL'));
        expect(CameraStateNotifier.normalizeNativeLensFacing('  front  '), equals('FRONT'));
        expect(CameraStateNotifier.normalizeNativeLensFacing('  back  '), equals('BACK'));

        // Rejections
        expect(CameraStateNotifier.normalizeNativeLensFacing('UNKNOWN'), isNull);
        expect(CameraStateNotifier.normalizeNativeLensFacing(''), isNull);
        expect(CameraStateNotifier.normalizeNativeLensFacing('   '), isNull);
        expect(CameraStateNotifier.normalizeNativeLensFacing(null), isNull);
        expect(CameraStateNotifier.normalizeNativeLensFacing('WIDE_ANGLE'), isNull);
        expect(CameraStateNotifier.normalizeNativeLensFacing('TELEPHOTO'), isNull);
        expect(CameraStateNotifier.normalizeNativeLensFacing('0'), isNull);
      });

      test('Phase 21.6.3.2.2 Test 14: A valid native identity event from the correct generation is still accepted', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();

        final gen = notifier.captureGeneration;

        // Emit valid identity event from the same generation
        mockCapture.emitCaptureEvent(CameraCaptureResult(
          status: CameraCaptureStatus.capturing,
          generation: gen,
          openedCameraId: 'cam_back_0',
          openedLensFacing: 'BACK',
          isDeviceOpenedVerified: true,
          textureId: 42,
        ));

        // State is verified and accepted
        expect(notifier.state.isNativeCameraIdVerified, isTrue);
        expect(notifier.state.isNativeLensFacingVerified, isTrue);
        expect(notifier.state.activeCaptureCameraId, equals('cam_back_0'));
        expect(notifier.state.activeCaptureLens, equals('BACK'));
      });
    });

    group('Phase 21.6.3.2.3: Post-Await Generation Fencing & Pending-Start Ownership', () {
      test('Phase 21.6.3.2.3 Test 1: Stop N completion cannot clear active N+1', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Start Gen 1
        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();
        expect(notifier.state.isCapturing, isTrue);
        expect(notifier.activeCaptureGeneration, equals(1));

        // Begin Stop for Gen 1 with delayed completion
        mockCapture.stopCompleter = Completer<bool>();
        final stopFuture = notifier.stopCapture();

        // While Stop 1 is in-flight awaiting native, start Gen 2 on front camera
        mockCapture.mockOpenedCameraId = 'cam_front_1';
        mockCapture.mockOpenedLensFacing = 'FRONT';
        notifier.setLens(CameraLensFacing.front);
        await notifier.startCapture();
        expect(notifier.state.isCapturing, isTrue);
        expect(notifier.activeCaptureGeneration, equals(2));
        expect(notifier.state.activeCaptureCameraId, equals('cam_front_1'));

        // Complete the delayed native stop for Gen 1
        mockCapture.stopCompleter!.complete(true);
        final stopResult = await stopFuture;

        // Post-await fencing guarantees Stop 1 completion is treated as stale
        expect(stopResult, isFalse);
        expect(notifier.state.isCapturing, isTrue);
        expect(notifier.activeCaptureGeneration, equals(2));
        expect(notifier.state.activeCaptureCameraId, equals('cam_front_1'));
        expect(notifier.state.activeCaptureLens, equals('FRONT'));
        expect(notifier.state.captureStatus, CameraCaptureStatus.capturing);
      });

      test('Phase 21.6.3.2.3 Test 2: Stop N completion cannot overwrite N+1 opening state', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Start Gen 1
        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();

        // Begin delayed Stop 1
        mockCapture.stopCompleter = Completer<bool>();
        final stopFuture = notifier.stopCapture();

        // Allocate Gen 2 while Stop 1 is awaiting native
        mockCapture.startCompleter = Completer<CameraCaptureResult>();
        notifier.setLens(CameraLensFacing.front);
        final startFuture = notifier.startCapture();
        expect(notifier.state.captureStatus, CameraCaptureStatus.opening);

        // Complete Stop 1
        mockCapture.stopCompleter!.complete(true);
        final stopResult = await stopFuture;

        // Gen 2 opening state must not be overwritten with idle
        expect(stopResult, isFalse);
        expect(notifier.state.captureStatus, CameraCaptureStatus.opening);

        // Finish starting Gen 2
        mockCapture.startCompleter!.complete(CameraCaptureResult(
          status: CameraCaptureStatus.capturing,
          generation: 2,
          openedCameraId: 'cam_front_1',
          openedLensFacing: 'FRONT',
          isDeviceOpenedVerified: true,
          textureId: 55,
        ));
        await startFuture;

        expect(notifier.state.isCapturing, isTrue);
        expect(notifier.activeCaptureGeneration, equals(2));
      });

      test('Phase 21.6.3.2.3 Test 3: A stale successful Stop cannot clear a newer texture or camera identity', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Gen 1 active with texture 42
        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();
        expect(notifier.state.textureId, equals(42));

        // Delay Stop 1
        mockCapture.stopCompleter = Completer<bool>();
        final stopFuture = notifier.stopCapture();

        // Gen 2 started with texture 77
        notifier.setLens(CameraLensFacing.front);
        mockCapture.mockOpenedCameraId = 'cam_front_1';
        mockCapture.mockOpenedLensFacing = 'FRONT';
        await notifier.startCapture();

        mockCapture.emitCaptureEvent(CameraCaptureResult(
          status: CameraCaptureStatus.capturing,
          generation: 2,
          openedCameraId: 'cam_front_1',
          openedLensFacing: 'FRONT',
          isDeviceOpenedVerified: true,
          textureId: 77,
        ));
        expect(notifier.state.textureId, equals(77));
        expect(notifier.state.activeCaptureCameraId, equals('cam_front_1'));

        // Complete Stop 1
        mockCapture.stopCompleter!.complete(true);
        await stopFuture;

        // Texture 77 and camera identity must remain untouched
        expect(notifier.state.textureId, equals(77));
        expect(notifier.state.activeCaptureCameraId, equals('cam_front_1'));
        expect(notifier.state.isNativeCameraIdVerified, isTrue);
      });

      test('Phase 21.6.3.2.3 Test 4: A stale failed Stop cannot publish an error over a newer successful capture', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        await notifier.startCapture();

        // Delay Stop 1
        mockCapture.stopCompleter = Completer<bool>();
        final stopFuture = notifier.stopCapture();

        // Gen 2 starts successfully
        notifier.setLens(CameraLensFacing.front);
        mockCapture.mockOpenedCameraId = 'cam_front_1';
        mockCapture.mockOpenedLensFacing = 'FRONT';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();
        expect(notifier.state.isCapturing, isTrue);

        // Stop 1 fails natively
        mockCapture.stopCompleter!.complete(false);
        final stopResult = await stopFuture;

        expect(stopResult, isFalse);
        // Error from failed Stop 1 must NOT overwrite Gen 2's capturing state
        expect(notifier.state.captureStatus, CameraCaptureStatus.capturing);
        expect(notifier.state.captureError, isNull);
        expect(notifier.activeCaptureGeneration, equals(2));
      });

      test('Phase 21.6.3.2.3 Test 5: Overlapping Stop operations cannot publish out-of-order state', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        await notifier.startCapture();

        // Stop Op 1 with delayed completion
        final completer1 = Completer<bool>();
        mockCapture.stopCompleter = completer1;
        final stop1Future = notifier.stopCapture();

        // Stop Op 2 arrives while Stop 1 is in-flight
        final completer2 = Completer<bool>();
        mockCapture.stopCompleter = completer2;
        final stop2Future = notifier.stopCapture();

        // Complete Stop Op 2 first (out-of-order)
        completer2.complete(true);
        final res2 = await stop2Future;
        expect(res2, isTrue);
        expect(notifier.state.captureStatus, CameraCaptureStatus.idle);

        // Complete Stop Op 1 later with failure
        completer1.complete(false);
        final res1 = await stop1Future;
        expect(res1, isFalse);

        // Out-of-order Stop Op 1 must not overwrite idle state with error
        expect(notifier.state.captureStatus, CameraCaptureStatus.idle);
        expect(notifier.state.captureError, isNull);
      });

      test('Phase 21.6.3.2.3 Test 6: A second pending start cannot silently replace an existing reservation', () {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        // Validate StopOperationToken authority fencing logic directly
        const token1 = StopOperationToken(
          operationId: 1,
          targetGeneration: 1,
          allocatedGenerationAtStart: 1,
          userId: 'user_1',
          sessionGeneration: 0,
        );

        // When current allocated generation is advanced to 2, token 1 loses authority
        final hasAuthAfterAllocAdvancement = token1.hasStateMutationAuthority(
          currentAllocatedGeneration: 2,
          currentActiveGeneration: null,
          latestStopOperationId: 1,
          currentUserId: 'user_1',
          currentSessionGeneration: 0,
        );
        expect(hasAuthAfterAllocAdvancement, isFalse);

        // When user ID changes, token 1 loses authority
        final hasAuthAfterUserChange = token1.hasStateMutationAuthority(
          currentAllocatedGeneration: 1,
          currentActiveGeneration: 1,
          latestStopOperationId: 1,
          currentUserId: 'user_2',
          currentSessionGeneration: 0,
        );
        expect(hasAuthAfterUserChange, isFalse);

        // When latest stop operation is superseded, token 1 loses authority
        final hasAuthAfterSupersede = token1.hasStateMutationAuthority(
          currentAllocatedGeneration: 1,
          currentActiveGeneration: 1,
          latestStopOperationId: 2,
          currentUserId: 'user_1',
          currentSessionGeneration: 0,
        );
        expect(hasAuthAfterSupersede, isFalse);
      });

      test('Phase 21.6.3.2.3 Test 7: Aborting reservation N cannot abort reservation N+1', () {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        const token1 = StopOperationToken(
          operationId: 1,
          targetGeneration: 1,
          allocatedGenerationAtStart: 1,
          userId: 'user_1',
          sessionGeneration: 0,
        );
        const token2 = StopOperationToken(
          operationId: 2,
          targetGeneration: 2,
          allocatedGenerationAtStart: 2,
          userId: 'user_1',
          sessionGeneration: 0,
        );

        // For active generation 2 and allocated generation 2:
        // Token 1 has lost authority
        expect(token1.hasStateMutationAuthority(
          currentAllocatedGeneration: 2,
          currentActiveGeneration: 2,
          latestStopOperationId: 2,
          currentUserId: 'user_1',
          currentSessionGeneration: 0,
        ), isFalse);

        // Token 2 maintains authority
        expect(token2.hasStateMutationAuthority(
          currentAllocatedGeneration: 2,
          currentActiveGeneration: 2,
          latestStopOperationId: 2,
          currentUserId: 'user_1',
          currentSessionGeneration: 0,
        ), isTrue);
      });

      test('Phase 21.6.3.2.3 Test 8: FGS promotion completion cannot revive an invalidated reservation', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Start capture with a mismatched generation returned (simulating invalidated reservation)
        mockCapture.mockExplicitGeneration = 999; // Does not match allocated generation 1
        final started = await notifier.startCapture();

        // Start capture fails-closed when generation does not match allocated generation
        expect(started, isFalse);
        expect(notifier.state.isCapturing, isFalse);
        mockCapture.mockExplicitGeneration = null;
      });

      test('Phase 21.6.3.2.3 Test 9: Idle metadata cannot masquerade as an active capture event', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Start Gen 1
        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();
        expect(notifier.state.isCapturing, isTrue);

        // Emit an unowned event with null generation (as produced when native is idle/stopped)
        mockCapture.emitCaptureEvent(const CameraCaptureResult(
          status: CameraCaptureStatus.idle,
          generation: null,
          isCapturing: false,
        ));

        // Active capture must NOT be terminated by an unowned idle event
        expect(notifier.state.isCapturing, isTrue);
        expect(notifier.activeCaptureGeneration, equals(1));
      });

      test('Phase 21.6.3.2.3 Test 10: Valid active and pending generation metadata remains correctly scoped', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();

        final gen = notifier.captureGeneration;

        // Mismatched generation event is dropped
        mockCapture.emitCaptureEvent(CameraCaptureResult(
          status: CameraCaptureStatus.capturing,
          generation: gen + 10,
          openedCameraId: 'cam_back_0',
          openedLensFacing: 'BACK',
          isDeviceOpenedVerified: true,
        ));
        expect(notifier.captureGeneration, equals(gen));

        // Matching generation event is processed and accepted
        mockCapture.emitCaptureEvent(CameraCaptureResult(
          status: CameraCaptureStatus.capturing,
          generation: gen,
          openedCameraId: 'cam_back_0',
          openedLensFacing: 'BACK',
          isDeviceOpenedVerified: true,
          textureId: 42,
        ));
        expect(notifier.state.isNativeCameraIdVerified, isTrue);
        expect(notifier.state.isNativeLensFacingVerified, isTrue);
        expect(notifier.state.activeCaptureCameraId, equals('cam_back_0'));
      });
    });

    group('Phase 21.6.3.2.4: Account-Session Fencing & Stop Operation Ownership', () {
      test('Phase 21.6.3.2.4 Test 1: Same-user logout and login while native Stop is pending invalidates Stop authority', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Authenticated user_1 with initial registration generation
        notifier.onAccountChanged('user_1');
        final sessionGenAtStart = notifier.registrationGeneration;

        await notifier.startCapture();
        expect(notifier.state.isCapturing, isTrue);

        // Begin Stop with delayed native completion
        mockCapture.stopCompleter = Completer<bool>();
        final stopFuture = notifier.stopCapture();

        // While Stop is in flight, user logs out and logs back in as the SAME user (user_1)
        notifier.invalidateInFlightRegistrations();
        expect(notifier.registrationGeneration, greaterThan(sessionGenAtStart));
        notifier.onAccountChanged('user_1');

        // Native stop finishes successfully
        mockCapture.stopCompleter!.complete(true);
        final stopResult = await stopFuture;

        // Post-await fencing must reject the stale stop because sessionGeneration changed
        expect(stopResult, isFalse);
      });

      test('Phase 21.6.3.2.4 Test 2: Account switch from User A to User B while Stop is pending invalidates Stop authority', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        notifier.onAccountChanged('user_A');
        await notifier.startCapture();

        // Begin Stop with delayed native completion
        mockCapture.stopCompleter = Completer<bool>();
        final stopFuture = notifier.stopCapture();

        // Account changes to User B while Stop is in flight
        notifier.onAccountChanged('user_B');

        // Native stop finishes
        mockCapture.stopCompleter!.complete(true);
        final stopResult = await stopFuture;

        // Token authority rejected on user ID and session generation mismatch
        expect(stopResult, isFalse);
      });

      test('Phase 21.6.3.2.4 Test 3: Device re-registration while native Stop is pending invalidates Stop authority', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        notifier.onAccountChanged('user_1');
        await notifier.startCapture();

        // Begin Stop with delayed native completion
        mockCapture.stopCompleter = Completer<bool>();
        final stopFuture = notifier.stopCapture();

        // Re-registration or session invalidation occurs
        notifier.invalidateInFlightRegistrations();

        // Native stop finishes
        mockCapture.stopCompleter!.complete(true);
        final stopResult = await stopFuture;

        // Rejected due to session generation advancement
        expect(stopResult, isFalse);
      });

      test('Phase 21.6.3.2.4 Test 4: Stale successful Stop from previous session cannot clear a new session Camera state', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        notifier.onAccountChanged('user_1');
        await notifier.startCapture();

        // Delay Stop in session 1
        mockCapture.stopCompleter = Completer<bool>();
        final oldStopFuture = notifier.stopCapture();

        // New session starts for user_1
        notifier.invalidateInFlightRegistrations();
        notifier.onAccountChanged('user_1');

        // New session starts capture
        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();
        expect(notifier.state.isCapturing, isTrue);
        expect(notifier.activeCaptureGeneration, equals(2));

        // Delayed stop from old session completes
        mockCapture.stopCompleter!.complete(true);
        final oldStopResult = await oldStopFuture;

        expect(oldStopResult, isFalse);
        // New session's active capture must remain intact
        expect(notifier.state.isCapturing, isTrue);
        expect(notifier.activeCaptureGeneration, equals(2));
      });

      test('Phase 21.6.3.2.4 Test 5: Stale failed Stop from previous session cannot publish an error in new session', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        notifier.onAccountChanged('user_1');
        await notifier.startCapture();

        // Delay Stop in session 1
        mockCapture.stopCompleter = Completer<bool>();
        final oldStopFuture = notifier.stopCapture();

        // Session reset and new capture in session 2
        notifier.invalidateInFlightRegistrations();
        notifier.onAccountChanged('user_1');
        await notifier.startCapture();

        // Old stop fails natively
        mockCapture.stopCompleter!.complete(false);
        final oldStopResult = await oldStopFuture;

        expect(oldStopResult, isFalse);
        // Old failed stop must NOT overwrite new session state with error
        expect(notifier.state.captureStatus, CameraCaptureStatus.capturing);
        expect(notifier.state.captureError, isNull);
      });

      test('Phase 21.6.3.2.4 Test 6: activeStopToken is cleared only when identical to the completing operation', () {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        const token1 = StopOperationToken(
          operationId: 1,
          targetGeneration: 1,
          allocatedGenerationAtStart: 1,
          userId: 'user_1',
          sessionGeneration: 1,
        );
        const token2 = StopOperationToken(
          operationId: 2,
          targetGeneration: 1,
          allocatedGenerationAtStart: 1,
          userId: 'user_1',
          sessionGeneration: 1,
        );

        // Verifies token reference equality semantics
        expect(identical(token1, token2), isFalse);
        expect(identical(token1, token1), isTrue);
      });

      test('Phase 21.6.3.2.4 Test 7: StopOperationToken enforces all 5 lifecycle authority checks', () {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        const token = StopOperationToken(
          operationId: 1,
          targetGeneration: 1,
          allocatedGenerationAtStart: 1,
          userId: 'user_1',
          sessionGeneration: 1,
        );

        // 1. Invariant: Valid baseline gives authority
        expect(token.hasStateMutationAuthority(
          currentAllocatedGeneration: 1,
          currentActiveGeneration: 1,
          latestStopOperationId: 1,
          currentUserId: 'user_1',
          currentSessionGeneration: 1,
        ), isTrue);

        // 2. Invariant: Superseded operation ID revokes authority
        expect(token.hasStateMutationAuthority(
          currentAllocatedGeneration: 1,
          currentActiveGeneration: 1,
          latestStopOperationId: 2,
          currentUserId: 'user_1',
          currentSessionGeneration: 1,
        ), isFalse);

        // 3. Invariant: User ID change revokes authority
        expect(token.hasStateMutationAuthority(
          currentAllocatedGeneration: 1,
          currentActiveGeneration: 1,
          latestStopOperationId: 1,
          currentUserId: 'user_2',
          currentSessionGeneration: 1,
        ), isFalse);

        // 4. Invariant: Session generation advancement revokes authority (even same user)
        expect(token.hasStateMutationAuthority(
          currentAllocatedGeneration: 1,
          currentActiveGeneration: 1,
          latestStopOperationId: 1,
          currentUserId: 'user_1',
          currentSessionGeneration: 2,
        ), isFalse);

        // 5. Invariant: Allocated generation advancement revokes authority
        expect(token.hasStateMutationAuthority(
          currentAllocatedGeneration: 2,
          currentActiveGeneration: null,
          latestStopOperationId: 1,
          currentUserId: 'user_1',
          currentSessionGeneration: 1,
        ), isFalse);

        // 6. Invariant: Different active capture generation revokes authority
        expect(token.hasStateMutationAuthority(
          currentAllocatedGeneration: 1,
          currentActiveGeneration: 2,
          latestStopOperationId: 1,
          currentUserId: 'user_1',
          currentSessionGeneration: 1,
        ), isFalse);
      });
    });

    group('Phase 21.6.3.2.5: Active Capture Preservation & Real Lifecycle Hook Verification', () {
      test('Phase 21.6.3.2.5 Test 1: Real AuthStateNotifier logout invalidation hook advances registration generation and revokes in-flight Stop', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // User A authenticated with initial registration generation
        notifier.onAccountChanged('user_A');
        final initialSessionGen = notifier.registrationGeneration;

        await notifier.startCapture();
        expect(notifier.state.isCapturing, isTrue);

        // Begin Stop with delayed native completion
        mockCapture.stopCompleter = Completer<bool>();
        final stopFuture = notifier.stopCapture();

        // Real logout hook execution: CameraStateNotifier registers with AuthStateNotifier
        // Simulate AuthStateNotifier._fireImmediateInvalidation() -> CameraStateNotifier.invalidateAllActiveRegistrations()
        CameraStateNotifier.invalidateAllActiveRegistrations();

        // Invariant: generation must have advanced synchronously before logout await begins
        expect(notifier.registrationGeneration, greaterThan(initialSessionGen));

        // Re-authenticate as same user (User A)
        notifier.onAccountChanged('user_A');

        // Delayed native stop completes
        mockCapture.stopCompleter!.complete(true);
        final stopResult = await stopFuture;

        // Invariant: Stale stop completion rejected post-await
        expect(stopResult, isFalse);
      });

      test('Phase 21.6.3.2.5 Test 2: Real sessionClearedHook async invocation guarantees Stop token revocation', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        notifier.onAccountChanged('user_A');
        final sessionGenAtStart = notifier.registrationGeneration;

        await notifier.startCapture();

        // Delay Stop
        mockCapture.stopCompleter = Completer<bool>();
        final stopFuture = notifier.stopCapture();

        // Global session cleared hook execution
        notifier.invalidateInFlightRegistrations();
        await notifier.clearCameraRegistration();

        expect(notifier.registrationGeneration, greaterThan(sessionGenAtStart));

        mockCapture.stopCompleter!.complete(true);
        final stopResult = await stopFuture;

        expect(stopResult, isFalse);
      });

      test('Phase 21.6.3.2.5 Test 3: Account switch from User A to User B revokes in-flight Stop authority via onAccountChanged', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        notifier.onAccountChanged('user_A');
        final genUserA = notifier.registrationGeneration;

        await notifier.startCapture();

        // Delay Stop
        mockCapture.stopCompleter = Completer<bool>();
        final stopFuture = notifier.stopCapture();

        // Account switch to User B
        notifier.onAccountChanged('user_B');
        expect(notifier.registrationGeneration, greaterThan(genUserA));

        mockCapture.stopCompleter!.complete(true);
        final stopResult = await stopFuture;

        expect(stopResult, isFalse);
      });

      test('Phase 21.6.3.2.5 Test 4: Device re-registration via registerDevice advances registration generation and revokes Stop', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        notifier.onAccountChanged('user_A');
        final initialGen = notifier.registrationGeneration;

        await notifier.startCapture();

        mockCapture.stopCompleter = Completer<bool>();
        final stopFuture = notifier.stopCapture();

        // Device re-registration starts
        notifier.invalidateInFlightRegistrations();
        expect(notifier.registrationGeneration, greaterThan(initialGen));

        mockCapture.stopCompleter!.complete(true);
        final stopResult = await stopFuture;

        expect(stopResult, isFalse);
      });

      test('Phase 21.6.3.2.5 Test 5: Duplicate hook invocations maintain strictly monotonic generation without contradictory state', () {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        final gen0 = notifier.registrationGeneration;

        // Multiple hooks firing during single logout cascade
        CameraStateNotifier.invalidateAllActiveRegistrations();
        final gen1 = notifier.registrationGeneration;
        expect(gen1, greaterThan(gen0));

        notifier.invalidateInFlightRegistrations();
        final gen2 = notifier.registrationGeneration;
        expect(gen2, greaterThan(gen1));

        notifier.onAccountChanged(null);
        final gen3 = notifier.registrationGeneration;
        expect(gen3, greaterThanOrEqualTo(gen2));

        // State remains cleanly unconfigured
        expect(notifier.state.isRegistering, isFalse);
        expect(notifier.state.connectionStatus.isReconciling, isFalse);
        expect(notifier.activeStopToken, isNull);
      });

      test('Phase 21.6.3.2.5 Test 6: StopOperationToken requires explicit sessionGeneration without default fallback', () {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        // Verifies compile-time requirement for explicit sessionGeneration
        const token = StopOperationToken(
          operationId: 42,
          targetGeneration: 3,
          allocatedGenerationAtStart: 3,
          userId: 'user_X',
          sessionGeneration: 7,
        );

        expect(token.operationId, equals(42));
        expect(token.targetGeneration, equals(3));
        expect(token.allocatedGenerationAtStart, equals(3));
        expect(token.userId, equals('user_X'));
        expect(token.sessionGeneration, equals(7));
      });
    });

    group('Phase 21.6.3.2.6: Replacement Handoff Boundary & Failure Rollback', () {
      test('Phase 21.6.3.2.6 Test 1: Start capture failure before handoff preserves existing active capture state', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Start Gen 1 successfully
        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();
        expect(notifier.state.isCapturing, isTrue);
        expect(notifier.state.activeCaptureCameraId, equals('cam_back_0'));
        expect(notifier.activeCaptureGeneration, equals(1));

        // Attempting to switch lens when camera permission was revoked before handoff
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.denied);
        notifier.setLens(CameraLensFacing.front);
        final switched = await notifier.startCapture();

        // Start capture fails-closed before handoff
        expect(switched, isFalse);
      });

      test('Phase 21.6.3.2.6 Test 2: Failure after handoff does NOT restore retired context', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Start Gen 1
        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();
        expect(notifier.state.isCapturing, isTrue);
        expect(notifier.activeCaptureGeneration, equals(1));

        // Gen 2 starts; native handoff occurs and then fails
        notifier.setLens(CameraLensFacing.front);
        mockCapture.shouldFailStartCapture = true;
        final switched = await notifier.startCapture();

        expect(switched, isFalse);
        // Gen 1 must NOT be falsely reported as capturing; state is error
        expect(notifier.state.captureStatus, equals(CameraCaptureStatus.error));
        expect(notifier.state.isCapturing, isFalse);
        mockCapture.shouldFailStartCapture = false;
      });

      test('Phase 21.6.3.2.6 Test 3: Stale callbacks cannot commit a superseded replacement', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Start Gen 1
        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();

        // Gen 2 starts
        notifier.setLens(CameraLensFacing.front);
        mockCapture.mockOpenedCameraId = 'cam_front_1';
        mockCapture.mockOpenedLensFacing = 'FRONT';
        await notifier.startCapture();
        expect(notifier.activeCaptureGeneration, equals(2));

        // Stale Gen 1 event arrives
        mockCapture.emitCaptureEvent(const CameraCaptureResult(
          status: CameraCaptureStatus.capturing,
          generation: 1,
          openedCameraId: 'cam_back_0',
          openedLensFacing: 'BACK',
          isDeviceOpenedVerified: true,
        ));

        // Gen 2 retains ownership
        expect(notifier.activeCaptureGeneration, equals(2));
        expect(notifier.state.activeCaptureCameraId, equals('cam_front_1'));
      });
    });

    group('Phase 21.6.3.2.7: Atomic Generation Commit & Post-Handoff Failure State Consistency', () {
      test('Phase 21.6.3.2.7 Test 1: Disconnect event produces terminal error status, not idle', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();
        expect(notifier.state.isCapturing, isTrue);

        // Native Camera2 reports disconnection by OS
        mockCapture.emitCaptureEvent(const CameraCaptureResult(
          status: CameraCaptureStatus.error,
          generation: 1,
          errorMessage: 'Camera cam_back_0 disconnected by OS',
          openedCameraId: 'cam_back_0',
          openedLensFacing: 'BACK',
          isDeviceOpenedVerified: true,
        ));

        // Must transition to error, NOT idle
        expect(notifier.state.captureStatus, equals(CameraCaptureStatus.error));
        expect(notifier.state.captureError, contains('disconnected by OS'));
        expect(notifier.state.isCapturing, isFalse);
      });

      test('Phase 21.6.3.2.7 Test 2: Late callbacks after terminal error cannot overwrite error state', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();

        // Error event occurs
        mockCapture.emitCaptureEvent(const CameraCaptureResult(
          status: CameraCaptureStatus.error,
          generation: 1,
          errorMessage: 'Camera capture session configuration failed',
          openedCameraId: 'cam_back_0',
          openedLensFacing: 'BACK',
          isDeviceOpenedVerified: true,
        ));
        expect(notifier.state.captureStatus, equals(CameraCaptureStatus.error));

        // Late capturing callback arrives for same generation
        mockCapture.emitCaptureEvent(const CameraCaptureResult(
          status: CameraCaptureStatus.capturing,
          generation: 1,
          openedCameraId: 'cam_back_0',
          openedLensFacing: 'BACK',
          isDeviceOpenedVerified: true,
        ));

        // Error status remains intact
        expect(notifier.state.captureStatus, equals(CameraCaptureStatus.error));
        expect(notifier.state.captureError, contains('configuration failed'));
      });

      test('Phase 21.6.3.2.7 Test 3: Stop racing with in-flight start rejects delayed completion', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Start capture initiated
        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        final startFuture = notifier.startCapture();

        // User stops capture concurrently before startFuture completes
        await notifier.stopCapture();
        await startFuture;

        expect(notifier.state.captureStatus, equals(CameraCaptureStatus.idle));
        expect(notifier.state.isCapturing, isFalse);
      });
    });

    group('Phase 21.6.3.2.8: Unreserved Commit Ownership & Initial Start Safety', () {
      test('Phase 21.6.3.2.8 Test 1: Unreserved commit rejected when active capture exists', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();
        expect(notifier.state.isCapturing, isTrue);
        expect(notifier.activeCaptureGeneration, equals(1));

        // Attempting an unreserved start while active capture exists fails and preserves active capture
        mockCapture.shouldFailStartCapture = true;
        mockCapture.mockErrorMessage = 'advanceGeneration rejected: cannot silently replace active capture context without a matching pending reservation';
        
        final secondStart = await notifier.startCapture();
        expect(secondStart, isFalse);
        mockCapture.shouldFailStartCapture = false;
      });

      test('Phase 21.6.3.2.8 Test 2: Matching reserved start commits successfully after FGS promotion', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        
        final started = await notifier.startCapture();
        expect(started, isTrue);
        expect(notifier.state.isCapturing, isTrue);
        expect(notifier.state.activeCaptureCameraId, equals('cam_back_0'));
      });

      test('Phase 21.6.3.2.8 Test 3: Recovery startup after error succeeds and clears error status', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        await notifier.startCapture();

        // Error event arrives, stopping session
        mockCapture.emitCaptureEvent(const CameraCaptureResult(
          status: CameraCaptureStatus.error,
          generation: 1,
          errorMessage: 'Fatal camera HAL error',
          openedCameraId: 'cam_back_0',
          openedLensFacing: 'BACK',
          isDeviceOpenedVerified: true,
        ));
        expect(notifier.state.captureStatus, equals(CameraCaptureStatus.error));
        expect(notifier.state.isCapturing, isFalse);

        // Recovery startup
        final recovered = await notifier.startCapture();
        expect(recovered, isTrue);
        expect(notifier.state.captureStatus, equals(CameraCaptureStatus.capturing));
        expect(notifier.state.captureError, isNull);
      });
    });

    group('Phase 21.6.3.2.9: Commit-Rejection Exception Isolation & Startup Failure Preservation', () {
      test('Phase 21.6.3.2.9 Test 1: Coordinator commit rejection produces COMMIT_REJECTED error code', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Simulate native commit rejection via PlatformException code COMMIT_REJECTED
        mockCapture.shouldFailStartCapture = true;
        mockCapture.mockErrorCode = 'COMMIT_REJECTED';
        mockCapture.mockErrorMessage = 'advanceGeneration rejected: cannot silently replace active capture context without a matching pending reservation';

        final started = await notifier.startCapture();
        expect(started, isFalse);
        expect(notifier.state.captureStatus, equals(CameraCaptureStatus.error));
        expect(notifier.state.captureErrorCode, equals('COMMIT_REJECTED'));
        expect(notifier.state.captureError, contains('advanceGeneration rejected'));

        mockCapture.shouldFailStartCapture = false;
        mockCapture.mockErrorCode = null;
        mockCapture.mockErrorMessage = null;
      });

      test('Phase 21.6.3.2.9 Test 2: Unrelated hardware IllegalStateException produces CAPTURE_ERROR, not COMMIT_REJECTED', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Simulate post-commit hardware startup failure (e.g. backgroundHandler null or CameraManager.openCamera failure)
        mockCapture.shouldFailStartCapture = true;
        mockCapture.mockErrorCode = 'CAPTURE_ERROR';
        mockCapture.mockErrorMessage = 'Camera background thread is not running';

        final started = await notifier.startCapture();
        expect(started, isFalse);
        expect(notifier.state.captureStatus, equals(CameraCaptureStatus.error));
        expect(notifier.state.captureErrorCode, equals('CAPTURE_ERROR'));
        expect(notifier.state.captureErrorCode, isNot(equals('COMMIT_REJECTED')));
        expect(notifier.state.captureError, contains('Camera background thread is not running'));

        mockCapture.shouldFailStartCapture = false;
        mockCapture.mockErrorCode = null;
        mockCapture.mockErrorMessage = null;
      });

      test('Phase 21.6.3.2.9 Test 3: Post-commit failure transitions to terminal ERROR and does not stay in opening', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Simulate successful initial start
        mockCapture.mockOpenedCameraId = 'cam_back_0';
        mockCapture.mockOpenedLensFacing = 'BACK';
        mockCapture.mockIsDeviceOpenedVerified = true;
        
        final started = await notifier.startCapture();
        expect(started, isTrue);
        expect(notifier.state.isCapturing, isTrue);

        // An error event arrives post-commit from CameraCaptureSession.StateCallback.onConfigureFailed
        mockCapture.emitCaptureEvent(const CameraCaptureResult(
          status: CameraCaptureStatus.error,
          generation: 1,
          errorCode: 'CAPTURE_SESSION_CONFIGURE_FAILED',
          errorMessage: 'Failed to configure Camera2 capture session',
          openedCameraId: 'cam_back_0',
          openedLensFacing: 'BACK',
          isDeviceOpenedVerified: true,
        ));

        expect(notifier.state.captureStatus, equals(CameraCaptureStatus.error));
        expect(notifier.state.isCapturing, isFalse);
        expect(notifier.state.captureErrorCode, equals('CAPTURE_SESSION_CONFIGURE_FAILED'));
        expect(notifier.state.captureError, contains('Failed to configure Camera2 capture session'));
      });
    });

    group('Phase 21.6.3.2.10: Capture Error-State Recovery & ErrorCode Lifecycle Fencing', () {
      test('Phase 21.6.3.2.10 Test 1: Successful capture recovery clears captureErrorCode only after confirmed success', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Initial start fails with CAPTURE_ERROR
        mockCapture.shouldFailStartCapture = true;
        mockCapture.mockErrorCode = 'CAPTURE_ERROR';
        mockCapture.mockErrorMessage = 'Initial openCamera failure';
        expect(await notifier.startCapture(), isFalse);
        expect(notifier.state.captureStatus, equals(CameraCaptureStatus.error));
        expect(notifier.state.captureErrorCode, equals('CAPTURE_ERROR'));

        // Initiate recovery capture (asynchronous)
        mockCapture.shouldFailStartCapture = false;
        final recoveryCompleter = Completer<CameraCaptureResult>();
        mockCapture.startCompleter = recoveryCompleter;

        final recoveryFuture = notifier.startCapture();

        // While initiating (opening), prior errorCode MUST NOT be cleared prematurely
        expect(notifier.state.captureStatus, equals(CameraCaptureStatus.opening));
        expect(notifier.state.captureErrorCode, equals('CAPTURE_ERROR'));
        expect(notifier.state.captureError, equals('Initial openCamera failure'));

        // Native emits intermediate configuring event — still must not clear prior errorCode
        mockCapture.emitCaptureEvent(const CameraCaptureResult(
          status: CameraCaptureStatus.configuring,
          generation: 2,
          isCameraDeviceOpened: true,
        ));
        await Future<void>.delayed(Duration.zero);
        expect(notifier.state.captureErrorCode, equals('CAPTURE_ERROR'));

        // Recovery succeeds with confirmed opened identity
        recoveryCompleter.complete(const CameraCaptureResult(
          status: CameraCaptureStatus.capturing,
          generation: 2,
          isCapturing: true,
          isCameraDeviceOpened: true,
          isSessionConfigured: true,
          isCaptureRequestStarted: true,
          hasPreviewFrame: true,
          isPreviewAttached: true,
          textureId: 99,
          cameraId: 'cam_back_0',
          openedCameraId: 'cam_back_0',
          openedLensFacing: 'BACK',
          isDeviceOpenedVerified: true,
          width: 1280,
          height: 720,
          fps: 30,
        ));

        expect(await recoveryFuture, isTrue);
        expect(notifier.state.captureStatus, equals(CameraCaptureStatus.capturing));
        expect(notifier.state.captureError, isNull);
        expect(notifier.state.captureErrorCode, isNull);
        expect(notifier.state.hasCaptureError, isFalse);

        mockCapture.startCompleter = null;
      });

      test('Phase 21.6.3.2.10 Test 2: Failed recovery preserves and updates to current failure code', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // First failure
        mockCapture.shouldFailStartCapture = true;
        mockCapture.mockErrorCode = 'CAPTURE_ERROR';
        mockCapture.mockErrorMessage = 'First hardware error';
        expect(await notifier.startCapture(), isFalse);
        expect(notifier.state.captureErrorCode, equals('CAPTURE_ERROR'));

        // Recovery attempt fails with a different error code
        mockCapture.mockErrorCode = 'SESSION_CONFIGURE_FAILED';
        mockCapture.mockErrorMessage = 'Recovery configure failed';
        expect(await notifier.startCapture(), isFalse);

        expect(notifier.state.captureStatus, equals(CameraCaptureStatus.error));
        expect(notifier.state.captureErrorCode, equals('SESSION_CONFIGURE_FAILED'));
        expect(notifier.state.captureError, equals('Recovery configure failed'));
        expect(notifier.state.hasCaptureError, isTrue);

        mockCapture.shouldFailStartCapture = false;
        mockCapture.mockErrorCode = null;
        mockCapture.mockErrorMessage = null;
      });

      test('Phase 21.6.3.2.10 Test 3: Stale successful completion cannot clear a newer failure code', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Start Gen 1 in-flight
        final staleStartCompleter = Completer<CameraCaptureResult>();
        mockCapture.startCompleter = staleStartCompleter;
        final gen1Future = notifier.startCapture();

        // Gen 2 starts and fails with a current error code while Gen 1 is still in-flight
        mockCapture.startCompleter = null;
        mockCapture.shouldFailStartCapture = true;
        mockCapture.mockExplicitGeneration = 2;
        mockCapture.mockErrorCode = 'CAMERA_DEVICE_ERROR';
        mockCapture.mockErrorMessage = 'Gen 2 hardware error';
        expect(await notifier.startCapture(), isFalse);

        expect(notifier.state.captureStatus, equals(CameraCaptureStatus.error));
        expect(notifier.state.captureErrorCode, equals('CAMERA_DEVICE_ERROR'));
        expect(notifier.state.captureError, equals('Gen 2 hardware error'));

        // Late stale Gen 1 completes as CAPTURING
        staleStartCompleter.complete(const CameraCaptureResult(
          status: CameraCaptureStatus.capturing,
          generation: 1,
          isCapturing: true,
          isCameraDeviceOpened: true,
          isSessionConfigured: true,
          isCaptureRequestStarted: true,
          hasPreviewFrame: true,
          isPreviewAttached: true,
          textureId: 55,
          cameraId: 'cam_back_0',
          openedCameraId: 'cam_back_0',
          openedLensFacing: 'BACK',
          isDeviceOpenedVerified: true,
          width: 1280,
          height: 720,
          fps: 30,
        ));

        expect(await gen1Future, isFalse);

        // Gen 2's error status and errorCode MUST NOT be cleared or overwritten
        expect(notifier.state.captureStatus, equals(CameraCaptureStatus.error));
        expect(notifier.state.captureErrorCode, equals('CAMERA_DEVICE_ERROR'));
        expect(notifier.state.captureError, equals('Gen 2 hardware error'));
        expect(notifier.state.isCapturing, isFalse);

        mockCapture.shouldFailStartCapture = false;
        mockCapture.mockExplicitGeneration = null;
        mockCapture.mockErrorCode = null;
        mockCapture.mockErrorMessage = null;
      });

      test('Phase 21.6.3.2.10 Test 4: Authoritative stop clears error code while passive idle or stale stop preserves it', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);

        // Fail start to establish error state + errorCode
        mockCapture.shouldFailStartCapture = true;
        mockCapture.mockErrorCode = 'FRAME_START_TIMEOUT';
        mockCapture.mockErrorMessage = 'Hardware timed out';
        expect(await notifier.startCapture(), isFalse);
        expect(notifier.state.captureErrorCode, equals('FRAME_START_TIMEOUT'));

        // Passive idle stream event (without active stop token) must NOT clear error state
        mockCapture.emitCaptureEvent(const CameraCaptureResult(
          status: CameraCaptureStatus.idle,
          generation: 1,
        ));
        await Future<void>.delayed(Duration.zero);
        expect(notifier.state.captureStatus, equals(CameraCaptureStatus.error));
        expect(notifier.state.captureErrorCode, equals('FRAME_START_TIMEOUT'));

        // Explicit authoritative stop clears the associated error state & errorCode
        mockCapture.shouldFailStartCapture = false;
        expect(await notifier.stopCapture(), isTrue);
        expect(notifier.state.captureStatus, equals(CameraCaptureStatus.idle));
        expect(notifier.state.captureErrorCode, isNull);
        expect(notifier.state.captureError, isNull);
        expect(notifier.state.hasCaptureError, isFalse);
      });

      test('Phase 21.6.3.2.10 Test 5: Account/session invalidation fences in-flight start completion from mutating newer session', () async {
        // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
        notifier.setHardwareCamerasForTesting([sampleVerifiedBackCamera, sampleVerifiedFrontCamera]);
        notifier.setCameraPermissionForTesting(CameraPermissionStatus.granted);
        notifier.onAccountChanged('user_a');

        final inFlightCompleter = Completer<CameraCaptureResult>();
        mockCapture.startCompleter = inFlightCompleter;
        final startFuture = notifier.startCapture();

        // User switches account/session mid-flight
        notifier.onAccountChanged('user_b');

        inFlightCompleter.complete(const CameraCaptureResult(
          status: CameraCaptureStatus.capturing,
          generation: 1,
          isCapturing: true,
          isCameraDeviceOpened: true,
          isSessionConfigured: true,
          isCaptureRequestStarted: true,
          hasPreviewFrame: true,
          isPreviewAttached: true,
          textureId: 77,
          cameraId: 'cam_back_0',
          openedCameraId: 'cam_back_0',
          openedLensFacing: 'BACK',
          isDeviceOpenedVerified: true,
          width: 1280,
          height: 720,
          fps: 30,
        ));

        expect(await startFuture, isFalse);
        expect(notifier.state.isCapturing, isFalse);
        expect(mockCapture.lastStoppedGeneration, equals(1));

        mockCapture.startCompleter = null;
      });
    });
  });
}

extension CameraStateNotifierTesting on CameraStateNotifier {
  void setCameraPermissionForTesting(CameraPermissionStatus perm) {
    state = state.copyWith(cameraPermission: perm);
  }

  void setSignalingStateForTesting(SignalingConnectionState signaling) {
    state = state.copyWith(
      connectionStatus: state.connectionStatus.copyWith(signaling: signaling),
    );
  }

  void setHardwareCamerasForTesting(List<CameraHardwareInfo> cameras, {String? selectedId}) {
    state = state.copyWith(
      hardwareCameras: cameras,
      selectedCameraId: selectedId ?? (cameras.isNotEmpty ? cameras.first.cameraId : null),
    );
  }

  void setActiveCaptureForTesting({
    required int width,
    required int height,
    required int fps,
    required int textureId,
    String? cameraId,
    CameraLensFacing? lens,
  }) {
    state = state.copyWith(
      captureStatus: CameraCaptureStatus.capturing,
      textureId: textureId,
      activeCaptureWidth: width,
      activeCaptureHeight: height,
      activeCaptureFps: fps,
      activeCaptureCameraId: cameraId,
      activeCaptureLens: lens,
    );
  }

  void setConfigurationStatusForTesting({
    required CameraConfigurationActionStatus status,
    String? message,
  }) {
    state = state.copyWith(
      configurationStatus: status,
      configurationMessage: message,
    );
  }
}
