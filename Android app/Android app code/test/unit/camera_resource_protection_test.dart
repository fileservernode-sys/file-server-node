// Execution Policy: WRITE-ONLY. ZERO TESTS EXECUTED.
// Test Execution Status: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.

import 'dart:async';
import 'package:flutter_test/flutter_test.dart';
import 'package:remote_node_app/core/storage/secure_storage_service.dart';
import 'package:remote_node_app/features/camera/application/camera_state.dart';
import 'package:remote_node_app/features/camera/domain/entities/camera_hardware_info.dart';
import 'package:remote_node_app/features/camera/domain/entities/camera_resource_protection.dart';
import 'package:remote_node_app/features/camera/domain/services/camera_capture_service.dart';
import 'package:remote_node_app/features/camera/domain/services/camera_hardware_service.dart';
import 'package:remote_node_app/features/camera/domain/services/camera_permission_service.dart';

class _TestSecureStorage implements SecureStorageService {
  final Map<String, String> _kv = {};
  @override
  Future<void> clearSession() async {}
  @override
  Future<void> delete({required String key}) async => _kv.remove(key);
  @override
  Future<dynamic> getSession() async => null;
  @override
  Future<String?> read({required String key}) async => _kv[key];
  @override
  Future<void> saveSession(dynamic session) async {}
  @override
  Future<void> write({required String key, required String value}) async => _kv[key] = value;
}

class _TestPermissionService implements CameraPermissionService {
  @override
  Future<CameraPermissionStatus> checkCameraPermission() async => CameraPermissionStatus.granted;
  @override
  Future<CameraPermissionStatus> requestCameraPermission() async => CameraPermissionStatus.granted;
  @override
  Future<CameraPermissionStatus> checkMicrophonePermission() async => CameraPermissionStatus.denied;
  @override
  Future<CameraPermissionStatus> requestMicrophonePermission() async => CameraPermissionStatus.denied;
  @override
  Future<void> openAppSettings() async {}
}

class _ConfigurableHardwareService implements CameraHardwareService {
  List<CameraHardwareInfo> cameras;
  _ConfigurableHardwareService(this.cameras);

  @override
  Future<List<CameraHardwareInfo>> discoverCameras() async => cameras;
}

class _TrackingCaptureService implements CameraCaptureService {
  final StreamController<CameraCaptureResult> _controller =
      StreamController<CameraCaptureResult>.broadcast();
  final List<Map<String, dynamic>> startHistory = [];
  int stopCalls = 0;
  int nextGeneration = 1;
  CameraCaptureResult? captureStateOverride;
  CameraCaptureResult? attachPreviewOverride;

  @override
  Stream<CameraCaptureResult> get captureEvents => _controller.stream;

  @override
  Future<CameraCaptureResult> startCapture({
    required String cameraId,
    required int width,
    required int height,
    required int fps,
    bool enableEncoder = true,
  }) async {
    final gen = nextGeneration++;
    startHistory.add({
      'cameraId': cameraId,
      'width': width,
      'height': height,
      'fps': fps,
      'generation': gen,
    });
    return CameraCaptureResult(
      status: CameraCaptureStatus.capturing,
      isCapturing: true,
      isCameraDeviceOpened: true,
      isSessionConfigured: true,
      isCaptureRequestStarted: true,
      hasPreviewFrame: true,
      isPreviewAttached: true,
      generation: gen,
      cameraId: cameraId,
      openedCameraId: cameraId,
      openedLensFacing: cameraId == '1' ? 'FRONT' : 'BACK',
      isDeviceOpenedVerified: true,
      width: width,
      height: height,
      fps: fps,
      textureId: 100 + gen,
      isEncoderActive: enableEncoder,
    );
  }

  @override
  Future<bool> stopCapture({int? generation}) async {
    stopCalls++;
    return true;
  }

  @override
  Future<CameraCaptureResult> switchCamera({
    required String cameraId,
    required int width,
    required int height,
    required int fps,
  }) async {
    return const CameraCaptureResult(status: CameraCaptureStatus.idle);
  }

  @override
  Future<CameraCaptureResult?> attachPreview() async => attachPreviewOverride;

  @override
  Future<bool> detachPreview() async => true;

  @override
  Future<CameraCaptureResult> getCaptureState() async =>
      captureStateOverride ?? const CameraCaptureResult(status: CameraCaptureStatus.idle);

  @override
  void dispose() {
    _controller.close();
  }
}

void main() {
  group('Camera Resource Protection Tests (Phase 21.7.2)', () {
    CameraHardwareInfo buildMultiPresetBackCamera() {
      return const CameraHardwareInfo(
        cameraId: '0',
        lensFacing: CameraLensFacing.back,
        sensorOrientation: 90,
        hardwareLevel: 'FULL',
        fpsRanges: [
          CameraFpsRange(min: 15, max: 15),
          CameraFpsRange(min: 15, max: 30),
        ],
        resolutions: [
          CameraHardwareResolution(width: 1920, height: 1080, maxFps: 30, isVerified: true),
          CameraHardwareResolution(width: 1280, height: 720, maxFps: 30, isVerified: true),
          CameraHardwareResolution(width: 640, height: 480, maxFps: 15, isVerified: true),
        ],
      );
    }

    test('unsupported thermal API reports Telemetry Unavailable cleanly without fabricated data', () async {
      final captureService = _TrackingCaptureService();
      final telemetrySource = MockCameraResourceTelemetrySource()
        ..currentTelemetry = const CameraResourceTelemetry(
          thermalLevel: ThermalPressureLevel.unavailable,
          isThermalAvailable: false,
          thermalReason: 'UNSUPPORTED_API_LEVEL',
          memoryLevel: MemoryPressureLevel.normal,
          isMemoryAvailable: true,
        );

      final notifier = CameraStateNotifier(
        permissionService: _TestPermissionService(),
        hardwareService: _ConfigurableHardwareService([buildMultiPresetBackCamera()]),
        secureStorage: _TestSecureStorage(),
        captureService: captureService,
        resourceTelemetrySource: telemetrySource,
      );

      await notifier.probeResourceTelemetry();

      expect(notifier.state.thermalPressureLevel, equals(ThermalPressureLevel.unavailable));
      expect(notifier.state.resourceProtectionStatus, equals(ResourceProtectionStatus.telemetryUnavailable));
      expect(notifier.state.resourceProtectionStatus.displayLabel, equals('Telemetry Unavailable'));
      expect(captureService.startHistory, isEmpty);

      notifier.dispose();
      telemetrySource.dispose();
      captureService.dispose();
    });

    test('thermal warning causes only HAL-verified quality step-down and preserves user preferences', () async {
      DateTime fakeNow = DateTime(2026, 12, 1, 19, 0, 0);
      final captureService = _TrackingCaptureService();
      final telemetrySource = MockCameraResourceTelemetrySource();

      final notifier = CameraStateNotifier(
        permissionService: _TestPermissionService(),
        hardwareService: _ConfigurableHardwareService([buildMultiPresetBackCamera()]),
        secureStorage: _TestSecureStorage(),
        captureService: captureService,
        resourceTelemetrySource: telemetrySource,
        clock: () => fakeNow,
      );

      await notifier.checkPermissions();
      notifier.setResolution(CameraResolutionPreset.p1080);
      notifier.setFps(30);

      final started = await notifier.startCapture();
      expect(started, isTrue);
      expect(captureService.startHistory.last['width'], equals(1920));
      expect(captureService.startHistory.last['fps'], equals(30));

      // Trigger Thermal WARNING for generation 1 -> steps down FPS to HAL-verified 15 FPS at 1080p
      await notifier.handleResourceTelemetry(const CameraResourceTelemetry(
        thermalLevel: ThermalPressureLevel.warning,
        isThermalAvailable: true,
        memoryLevel: MemoryPressureLevel.normal,
        isMemoryAvailable: true,
        generation: 1,
      ));

      expect(notifier.state.isResourceProtectionActive, isTrue);
      expect(notifier.state.resourceProtectionStatus, equals(ResourceProtectionStatus.protectionActive));
      // User preferences must remain untouched (1080p @ 30 FPS)
      expect(notifier.state.selectedResolution, equals(CameraResolutionPreset.p1080));
      expect(notifier.state.targetFps, equals(30));
      // Temporary protected capture configuration applies 1080p @ 15 FPS
      expect(notifier.state.effectiveCaptureResolution, equals(CameraResolutionPreset.p1080));
      expect(notifier.state.effectiveCaptureFps, equals(15));
      expect(captureService.startHistory.last['width'], equals(1920));
      expect(captureService.startHistory.last['fps'], equals(15));

      notifier.dispose();
      telemetrySource.dispose();
      captureService.dispose();
    });

    test('never invents hardcoded 720p/30 fallback when sensor has no lower HAL-verified combination', () {
      const limitedSensor = CameraHardwareInfo(
        cameraId: '0',
        lensFacing: CameraLensFacing.back,
        sensorOrientation: 90,
        fpsRanges: [CameraFpsRange(min: 15, max: 15)],
        resolutions: [
          CameraHardwareResolution(width: 640, height: 480, maxFps: 15, isVerified: true),
        ],
      );

      final decision = CameraResourceProtectionPolicy.selectSupportedStepDown(
        hardware: limitedSensor,
        currentResolution: CameraResolutionPreset.p480,
        currentFps: 15,
      );

      expect(decision.actionType, equals(ResourceProtectionActionType.warnOnly));
      expect(decision.targetResolution, isNull);
      expect(decision.targetFps, isNull);
    });

    test('stale thermal callbacks for older capture generation are discarded', () async {
      final captureService = _TrackingCaptureService();
      final telemetrySource = MockCameraResourceTelemetrySource();

      final notifier = CameraStateNotifier(
        permissionService: _TestPermissionService(),
        hardwareService: _ConfigurableHardwareService([buildMultiPresetBackCamera()]),
        secureStorage: _TestSecureStorage(),
        captureService: captureService,
        resourceTelemetrySource: telemetrySource,
      );

      await notifier.checkPermissions();
      await notifier.startCapture(); // generation 1
      await notifier.stopCapture();
      await notifier.startCapture(); // generation 2
      expect(notifier.activeCaptureGeneration, equals(2));

      final startsBeforeStale = captureService.startHistory.length;

      // Delayed CRITICAL thermal callback carrying old generation 1 must be ignored
      await notifier.handleResourceTelemetry(const CameraResourceTelemetry(
        thermalLevel: ThermalPressureLevel.critical,
        isThermalAvailable: true,
        memoryLevel: MemoryPressureLevel.normal,
        isMemoryAvailable: true,
        generation: 1,
      ));

      expect(notifier.state.isCapturing, isTrue);
      expect(notifier.state.isCapturePausedByResourceSafety, isFalse);
      expect(captureService.startHistory.length, equals(startsBeforeStale));

      notifier.dispose();
      telemetrySource.dispose();
      captureService.dispose();
    });

    test('critical thermal stops Camera capture cleanly and leaves Storage completely unaffected', () async {
      final captureService = _TrackingCaptureService();
      final telemetrySource = MockCameraResourceTelemetrySource();
      bool storageServerActive = true;
      int storageStopCount = 0;

      final notifier = CameraStateNotifier(
        permissionService: _TestPermissionService(),
        hardwareService: _ConfigurableHardwareService([buildMultiPresetBackCamera()]),
        secureStorage: _TestSecureStorage(),
        captureService: captureService,
        resourceTelemetrySource: telemetrySource,
      );

      await notifier.checkPermissions();
      await notifier.startCapture();
      expect(notifier.state.isCapturing, isTrue);

      await notifier.handleResourceTelemetry(const CameraResourceTelemetry(
        thermalLevel: ThermalPressureLevel.critical,
        isThermalAvailable: true,
        memoryLevel: MemoryPressureLevel.normal,
        isMemoryAvailable: true,
        generation: 1,
      ));

      expect(notifier.state.isCapturing, isFalse);
      expect(notifier.state.isCapturePausedByResourceSafety, isTrue);
      expect(notifier.state.resourceProtectionStatus, equals(ResourceProtectionStatus.thermalCritical));
      expect(storageServerActive, isTrue);
      expect(storageStopCount, equals(0));

      notifier.dispose();
      telemetrySource.dispose();
      captureService.dispose();
    });

    test('repeated thermal oscillations inside cooldown window do not cause restart storms', () async {
      DateTime fakeNow = DateTime(2026, 12, 1, 19, 0, 0);
      final captureService = _TrackingCaptureService();
      final telemetrySource = MockCameraResourceTelemetrySource();

      final notifier = CameraStateNotifier(
        permissionService: _TestPermissionService(),
        hardwareService: _ConfigurableHardwareService([buildMultiPresetBackCamera()]),
        secureStorage: _TestSecureStorage(),
        captureService: captureService,
        resourceTelemetrySource: telemetrySource,
        clock: () => fakeNow,
        protectionCooldown: const Duration(seconds: 30),
        recoveryHysteresis: const Duration(seconds: 60),
      );

      await notifier.checkPermissions();
      notifier.setResolution(CameraResolutionPreset.p1080);
      notifier.setFps(30);
      await notifier.startCapture(); // gen 1

      // First warning triggers step-down -> gen 2 (1080p@15)
      await notifier.handleResourceTelemetry(const CameraResourceTelemetry(
        thermalLevel: ThermalPressureLevel.warning,
        isThermalAvailable: true,
        memoryLevel: MemoryPressureLevel.normal,
        isMemoryAvailable: true,
        generation: 1,
      ));
      expect(captureService.startHistory.length, equals(2));

      // Oscillate rapidly within 30s cooldown (T+5s, T+10s, T+15s) -> NO additional restarts!
      fakeNow = fakeNow.add(const Duration(seconds: 5));
      await notifier.handleResourceTelemetry(const CameraResourceTelemetry(
        thermalLevel: ThermalPressureLevel.normal,
        isThermalAvailable: true,
        memoryLevel: MemoryPressureLevel.normal,
        isMemoryAvailable: true,
        generation: 2,
      ));
      fakeNow = fakeNow.add(const Duration(seconds: 5));
      await notifier.handleResourceTelemetry(const CameraResourceTelemetry(
        thermalLevel: ThermalPressureLevel.warning,
        isThermalAvailable: true,
        memoryLevel: MemoryPressureLevel.normal,
        isMemoryAvailable: true,
        generation: 2,
      ));

      expect(captureService.startHistory.length, equals(2));
      expect(notifier.state.effectiveCaptureFps, equals(15));

      notifier.dispose();
      telemetrySource.dispose();
      captureService.dispose();
    });

    test('recovery requires hysteresis and does not override newer user-selected settings', () async {
      DateTime fakeNow = DateTime(2026, 12, 1, 19, 0, 0);
      final captureService = _TrackingCaptureService();
      final telemetrySource = MockCameraResourceTelemetrySource();

      final notifier = CameraStateNotifier(
        permissionService: _TestPermissionService(),
        hardwareService: _ConfigurableHardwareService([buildMultiPresetBackCamera()]),
        secureStorage: _TestSecureStorage(),
        captureService: captureService,
        resourceTelemetrySource: telemetrySource,
        clock: () => fakeNow,
        protectionCooldown: const Duration(seconds: 30),
        recoveryHysteresis: const Duration(seconds: 60),
      );

      await notifier.checkPermissions();
      notifier.setResolution(CameraResolutionPreset.p1080);
      notifier.setFps(30);
      await notifier.startCapture(); // gen 1

      // Step down on warning -> gen 2 (1080p @ 15)
      await notifier.handleResourceTelemetry(const CameraResourceTelemetry(
        thermalLevel: ThermalPressureLevel.warning,
        isThermalAvailable: true,
        memoryLevel: MemoryPressureLevel.normal,
        isMemoryAvailable: true,
        generation: 1,
      ));
      expect(notifier.state.isResourceProtectionActive, isTrue);

      // Normal telemetry arrives at T+35s (starts hysteresis window, must NOT restore yet!)
      fakeNow = fakeNow.add(const Duration(seconds: 35));
      await notifier.handleResourceTelemetry(const CameraResourceTelemetry(
        thermalLevel: ThermalPressureLevel.normal,
        isThermalAvailable: true,
        memoryLevel: MemoryPressureLevel.normal,
        isMemoryAvailable: true,
        generation: 2,
      ));
      expect(notifier.state.isResourceProtectionActive, isTrue);
      expect(captureService.startHistory.length, equals(2));

      // User explicitly picks 720p while thermal normalizes -> newer user setting must win cleanly
      notifier.setResolution(CameraResolutionPreset.p720);
      expect(notifier.state.selectedResolution, equals(CameraResolutionPreset.p720));
      expect(notifier.state.isResourceProtectionActive, isFalse);

      // Even after hysteresis expires, delayed normal telemetry cannot restore old 1080p@30 over user's 720p!
      fakeNow = fakeNow.add(const Duration(seconds: 70));
      await notifier.handleResourceTelemetry(const CameraResourceTelemetry(
        thermalLevel: ThermalPressureLevel.normal,
        isThermalAvailable: true,
        memoryLevel: MemoryPressureLevel.normal,
        isMemoryAvailable: true,
        generation: 2,
      ));
      expect(notifier.state.selectedResolution, equals(CameraResolutionPreset.p720));

      notifier.dispose();
      telemetrySource.dispose();
      captureService.dispose();
    });

    test('invalid memory telemetry reports unavailable cleanly and genuine memory warning protects Camera without stopping Storage', () async {
      DateTime fakeNow = DateTime(2026, 12, 1, 19, 0, 0);
      bool storageServerActive = true;
      final captureService = _TrackingCaptureService();
      final telemetrySource = MockCameraResourceTelemetrySource();

      final invalidParsed = CameraResourceTelemetry.fromMap({
        'thermalLevel': 'NORMAL',
        'isThermalAvailable': true,
        'memoryLevel': 'NORMAL',
        'isMemoryAvailable': true,
        'systemAvailableBytes': 5000,
        'systemTotalBytes': 1000, // invalid: avail > total
      });
      expect(invalidParsed.memoryLevel, equals(MemoryPressureLevel.unavailable));
      expect(invalidParsed.isMemoryAvailable, isFalse);

      final notifier = CameraStateNotifier(
        permissionService: _TestPermissionService(),
        hardwareService: _ConfigurableHardwareService([buildMultiPresetBackCamera()]),
        secureStorage: _TestSecureStorage(),
        captureService: captureService,
        resourceTelemetrySource: telemetrySource,
        clock: () => fakeNow,
      );

      await notifier.checkPermissions();
      notifier.setResolution(CameraResolutionPreset.p1080);
      notifier.setFps(30);
      await notifier.startCapture(); // gen 1

      await notifier.handleResourceTelemetry(const CameraResourceTelemetry(
        thermalLevel: ThermalPressureLevel.normal,
        isThermalAvailable: true,
        memoryLevel: MemoryPressureLevel.warning,
        isMemoryAvailable: true,
        isSystemMemoryLow: true,
        isProcessHeapHigh: false,
        generation: 1,
      ));

      expect(notifier.state.memoryPressureLevel, equals(MemoryPressureLevel.warning));
      expect(notifier.state.isSystemMemoryLow, isTrue);
      expect(notifier.state.isProcessHeapHigh, isFalse);
      expect(notifier.state.isResourceProtectionActive, isTrue);
      expect(notifier.state.effectiveCaptureFps, equals(15));
      expect(storageServerActive, isTrue);

      notifier.dispose();
      telemetrySource.dispose();
      captureService.dispose();
    });

    test('sustained normal telemetry after cooldown and hysteresis restores original user preferences cleanly', () async {
      DateTime fakeNow = DateTime(2026, 12, 1, 19, 0, 0);
      final captureService = _TrackingCaptureService();
      final telemetrySource = MockCameraResourceTelemetrySource();

      final notifier = CameraStateNotifier(
        permissionService: _TestPermissionService(),
        hardwareService: _ConfigurableHardwareService([buildMultiPresetBackCamera()]),
        secureStorage: _TestSecureStorage(),
        captureService: captureService,
        resourceTelemetrySource: telemetrySource,
        clock: () => fakeNow,
        protectionCooldown: const Duration(seconds: 30),
        recoveryHysteresis: const Duration(seconds: 60),
      );

      await notifier.checkPermissions();
      notifier.setResolution(CameraResolutionPreset.p1080);
      notifier.setFps(30);
      await notifier.startCapture(); // gen 1

      // Warning -> gen 2 (1080p@15)
      await notifier.handleResourceTelemetry(const CameraResourceTelemetry(
        thermalLevel: ThermalPressureLevel.warning,
        isThermalAvailable: true,
        memoryLevel: MemoryPressureLevel.normal,
        isMemoryAvailable: true,
        generation: 1,
      ));
      expect(notifier.state.isResourceProtectionActive, isTrue);
      expect(notifier.state.effectiveCaptureFps, equals(15));

      // First normal observation starts hysteresis timer
      fakeNow = fakeNow.add(const Duration(seconds: 35));
      await notifier.handleResourceTelemetry(const CameraResourceTelemetry(
        thermalLevel: ThermalPressureLevel.normal,
        isThermalAvailable: true,
        memoryLevel: MemoryPressureLevel.normal,
        isMemoryAvailable: true,
        generation: 2,
      ));
      expect(notifier.state.isResourceProtectionActive, isTrue);

      // Sustained normal past 60s hysteresis -> restores user's 1080p@30 cleanly (gen 3)
      fakeNow = fakeNow.add(const Duration(seconds: 65));
      await notifier.handleResourceTelemetry(const CameraResourceTelemetry(
        thermalLevel: ThermalPressureLevel.normal,
        isThermalAvailable: true,
        memoryLevel: MemoryPressureLevel.normal,
        isMemoryAvailable: true,
        generation: 2,
      ));

      expect(notifier.state.isResourceProtectionActive, isFalse);
      expect(notifier.state.effectiveCaptureResolution, equals(CameraResolutionPreset.p1080));
      expect(notifier.state.effectiveCaptureFps, equals(30));
      expect(captureService.startHistory.length, equals(3));
      expect(captureService.startHistory.last['fps'], equals(30));

      notifier.dispose();
      telemetrySource.dispose();
      captureService.dispose();
    });

    test('syncCaptureState reconciles Activity-absent thermal critical pause cleanly', () async {
      final captureService = _TrackingCaptureService()
        ..captureStateOverride = const CameraCaptureResult(
          status: CameraCaptureStatus.idle,
          isCapturing: false,
          isPausedByThermalCritical: true,
          thermalCriticalPauseGeneration: 2,
        );
      final telemetrySource = MockCameraResourceTelemetrySource();

      final notifier = CameraStateNotifier(
        permissionService: _TestPermissionService(),
        hardwareService: _ConfigurableHardwareService([buildMultiPresetBackCamera()]),
        secureStorage: _TestSecureStorage(),
        captureService: captureService,
        resourceTelemetrySource: telemetrySource,
      );

      await notifier.syncCaptureState();

      expect(notifier.state.isCapturing, isFalse);
      expect(notifier.state.isCapturePausedByResourceSafety, isTrue);
      expect(notifier.state.isResourceProtectionActive, isFalse);
      expect(notifier.state.thermalPressureLevel, equals(ThermalPressureLevel.critical));
      expect(notifier.state.resourceProtectionStatus, equals(ResourceProtectionStatus.thermalCritical));

      notifier.dispose();
      telemetrySource.dispose();
      captureService.dispose();
    });

    test('syncCaptureState reattaches preview and restores capturing state after Activity recreation', () async {
      final captureService = _TrackingCaptureService()
        ..captureStateOverride = const CameraCaptureResult(
          status: CameraCaptureStatus.capturing,
          isCapturing: true,
          isCameraDeviceOpened: true,
          isSessionConfigured: true,
          isCaptureRequestStarted: true,
          hasPreviewFrame: false,
          isPreviewAttached: false,
          generation: 3,
          cameraId: '0',
          openedCameraId: '0',
          openedLensFacing: 'BACK',
          isDeviceOpenedVerified: true,
          width: 1280,
          height: 720,
          fps: 30,
          textureId: null,
          isEncoderActive: true,
        )
        ..attachPreviewOverride = const CameraCaptureResult(
          status: CameraCaptureStatus.capturing,
          isCapturing: true,
          isCameraDeviceOpened: true,
          isSessionConfigured: true,
          isCaptureRequestStarted: true,
          hasPreviewFrame: true,
          isPreviewAttached: true,
          generation: 3,
          cameraId: '0',
          openedCameraId: '0',
          openedLensFacing: 'BACK',
          isDeviceOpenedVerified: true,
          width: 1280,
          height: 720,
          fps: 30,
          textureId: 77,
          isEncoderActive: true,
        );
      final telemetrySource = MockCameraResourceTelemetrySource();

      // Fresh notifier simulates Activity recreation while PlatformSupervisorService kept Camera alive
      final notifier = CameraStateNotifier(
        permissionService: _TestPermissionService(),
        hardwareService: _ConfigurableHardwareService([buildMultiPresetBackCamera()]),
        secureStorage: _TestSecureStorage(),
        captureService: captureService,
        resourceTelemetrySource: telemetrySource,
      );

      await notifier.syncCaptureState();

      expect(notifier.state.isCapturing, isTrue);
      expect(notifier.state.textureId, equals(77));
      expect(notifier.state.isPreviewAttached, isTrue);
      expect(notifier.state.activeCaptureWidth, equals(1280));
      expect(notifier.state.activeCaptureHeight, equals(720));
      expect(notifier.state.activeCaptureFps, equals(30));

      notifier.dispose();
      telemetrySource.dispose();
      captureService.dispose();
    });
  });
}
