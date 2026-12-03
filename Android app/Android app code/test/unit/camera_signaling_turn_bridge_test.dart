// Execution Policy: WRITE-ONLY. ZERO TESTS EXECUTED.
// Test Execution Status: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.

import 'dart:async';
import 'package:flutter_test/flutter_test.dart';
import 'package:remote_node_app/core/config/app_config.dart';
import 'package:remote_node_app/core/storage/secure_storage_service.dart';
import 'package:remote_node_app/features/auth/domain/entities/auth_session.dart';
import 'package:remote_node_app/features/camera/application/camera_state.dart';
import 'package:remote_node_app/features/camera/domain/entities/camera_connection_status.dart';
import 'package:remote_node_app/features/camera/domain/entities/camera_hardware_info.dart';
import 'package:remote_node_app/features/camera/domain/entities/camera_media_transport_foundation.dart';
import 'package:remote_node_app/features/camera/domain/services/camera_capture_service.dart';
import 'package:remote_node_app/features/camera/domain/services/camera_hardware_service.dart';
import 'package:remote_node_app/features/camera/domain/services/camera_permission_service.dart';

class _InMemorySecureStorage implements SecureStorageService {
  final Map<String, String> values = {};

  @override
  Future<void> clearSession() async => values.clear();

  @override
  Future<void> delete({required String key}) async => values.remove(key);

  @override
  Future<AuthSession?> getSession() async => null;

  @override
  Future<String?> read({required String key}) async => values[key];

  @override
  Future<void> saveSession(AuthSession session) async {}

  @override
  Future<void> write({required String key, required String value}) async {
    values[key] = value;
  }
}

class _FakeSignalingBridge implements CameraSignalingBridge {
  final StreamController<CameraSignalingStatusEvent> _controller =
      StreamController<CameraSignalingStatusEvent>.broadcast();

  final List<Map<String, dynamic>> connectCalls = [];
  final List<String> disconnectReasons = [];

  @override
  Stream<CameraSignalingStatusEvent> get signalingEvents => _controller.stream;

  void emitStatus(CameraSignalingStatusEvent event) {
    _controller.add(event);
  }

  @override
  Future<bool> connectSignaling({
    required String apiBaseUrl,
    required String cameraId,
    required String deviceId,
    required String deviceCredential,
    String? signalingUrl,
    bool allowInsecureDevLocalhost = false,
  }) async {
    connectCalls.add({
      'apiBaseUrl': apiBaseUrl,
      'cameraId': cameraId,
      'deviceId': deviceId,
      'deviceCredential': deviceCredential,
      'allowInsecureDevLocalhost': allowInsecureDevLocalhost,
    });
    return true;
  }

  @override
  Future<bool> disconnectSignaling({String reason = 'Camera stopped'}) async {
    disconnectReasons.add(reason);
    return true;
  }

  void dispose() {
    _controller.close();
  }
}

class _VerifiedCaptureService implements CameraCaptureService {
  final StreamController<CameraCaptureResult> _events =
      StreamController<CameraCaptureResult>.broadcast();
  int _gen = 0;

  @override
  Stream<CameraCaptureResult> get captureEvents => _events.stream;

  @override
  Future<CameraCaptureResult> startCapture({
    required String cameraId,
    required int width,
    required int height,
    required int fps,
    bool enableEncoder = true,
  }) async {
    _gen++;
    return CameraCaptureResult(
      status: CameraCaptureStatus.capturing,
      isCapturing: true,
      isCameraDeviceOpened: true,
      isSessionConfigured: true,
      isCaptureRequestStarted: true,
      hasPreviewFrame: true,
      isPreviewAttached: true,
      generation: _gen,
      cameraId: cameraId,
      openedCameraId: cameraId,
      openedLensFacing: 'BACK',
      isDeviceOpenedVerified: true,
      width: width,
      height: height,
      fps: fps,
      textureId: 101,
      isEncoderActive: enableEncoder,
      codecName: 'c2.qcom.avc.encoder',
      codecAcceleration: 'HARDWARE',
      isHardwareAccelerated: true,
    );
  }

  @override
  Future<bool> stopCapture({int? generation}) async => true;

  @override
  Future<CameraCaptureResult> switchCamera({
    required String cameraId,
    required int width,
    required int height,
    required int fps,
  }) async =>
      startCapture(cameraId: cameraId, width: width, height: height, fps: fps);

  @override
  Future<CameraCaptureResult> getCaptureState() async =>
      const CameraCaptureResult(status: CameraCaptureStatus.idle);

  @override
  Future<CameraCaptureResult?> attachPreview() async => null;

  @override
  Future<bool> detachPreview() async => true;

  @override
  void dispose() {
    _events.close();
  }
}

class _NoopPermissionService implements CameraPermissionService {
  @override
  Future<CameraPermissionStatus> checkCameraPermission() async =>
      CameraPermissionStatus.granted;

  @override
  Future<CameraPermissionStatus> checkMicrophonePermission() async =>
      CameraPermissionStatus.denied;

  @override
  Future<bool> openAppSettings() async => true;

  @override
  Future<CameraPermissionStatus> requestCameraPermission() async =>
      CameraPermissionStatus.granted;

  @override
  Future<CameraPermissionStatus> requestMicrophonePermission() async =>
      CameraPermissionStatus.denied;
}

class _NoopHardwareService implements CameraHardwareService {
  @override
  Future<List<CameraHardwareInfo>> discoverCameras() async => const [];
}

void main() {
  group('Phase 22.6 — Android Control-Plane <-> Signaling & TURN Bridge Tests', () {
    late _InMemorySecureStorage storage;
    late _FakeSignalingBridge bridge;
    late _VerifiedCaptureService captureService;

    final verifiedCamera = const CameraHardwareInfo(
      cameraId: '0',
      lensFacing: CameraLensFacing.back,
      sensorOrientation: 90,
      hardwareLevel: 'FULL',
      resolutions: [
        CameraHardwareResolution(
          width: 1280,
          height: 720,
          maxFps: 30,
          isVerified: true,
        ),
      ],
      fpsRanges: [
        CameraFpsRange(min: 15, max: 30),
        CameraFpsRange(min: 30, max: 30),
      ],
    );

    setUp(() {
      AppConfig.setEnvironment(AppConfig.testing());
      storage = _InMemorySecureStorage();
      bridge = _FakeSignalingBridge();
      captureService = _VerifiedCaptureService();
    });

    tearDown(() {
      bridge.dispose();
      captureService.dispose();
    });

    test('connects native signaling on verified startCapture when registered credentials exist and disconnects on stopCapture', () async {
      // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
      storage.values['zdex_camera_user_id'] = 'user_a';
      storage.values['zdex_camera_device_id'] = 'dev_a';
      storage.values['zdex_camera_instance_id'] = 'cam_reg_a';
      storage.values['zdex_camera_device_credential'] = 'dst_secret_cam_a';
      storage.values['zdex_storage_server_token'] = 'storage_token_intact';

      final notifier = CameraStateNotifier(
        permissionService: _NoopPermissionService(),
        hardwareService: _NoopHardwareService(),
        secureStorage: storage,
        captureService: captureService,
        signalingBridge: bridge,
      );
      notifier.onAccountChanged('user_a');
      await notifier.initRegistrationState(currentUserId: 'user_a');
      notifier.state = notifier.state.copyWith(
        cameraPermission: CameraPermissionStatus.granted,
        hardwareCameras: [verifiedCamera],
        selectedCameraId: '0',
      );

      final started = await notifier.startCapture();
      await Future<void>.delayed(Duration.zero);

      expect(started, isTrue);
      expect(bridge.connectCalls.length, equals(1));
      expect(bridge.connectCalls.first['cameraId'], equals('cam_reg_a'));
      expect(bridge.connectCalls.first['deviceId'], equals('dev_a'));
      expect(bridge.connectCalls.first['deviceCredential'], equals('dst_secret_cam_a'));
      expect(bridge.connectCalls.first['apiBaseUrl'], equals('https://api.zdexcloud.com/api/v1'));
      expect(bridge.connectCalls.first['allowInsecureDevLocalhost'], isFalse);

      // Stopping capture triggers clean signaling disconnect and keeps Storage credentials untouched
      await notifier.stopCapture();
      await Future<void>.delayed(Duration.zero);
      expect(bridge.disconnectReasons, contains('Camera capture stopped'));
      expect(storage.values['zdex_storage_server_token'], equals('storage_token_intact'));
      notifier.dispose();
    });

    test('native signaling events update SignalingConnectionState while keeping Phase 22 gate hard-locked false', () async {
      // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
      final notifier = CameraStateNotifier(
        permissionService: _NoopPermissionService(),
        hardwareService: _NoopHardwareService(),
        secureStorage: storage,
        captureService: captureService,
        signalingBridge: bridge,
      );

      bridge.emitStatus(const CameraSignalingStatusEvent(
        state: SignalingConnectionState.connecting,
        connected: false,
        reconnecting: false,
        exhausted: false,
        reason: 'CONNECTING',
      ));
      await Future<void>.delayed(Duration.zero);
      expect(notifier.state.connectionStatus.signaling, SignalingConnectionState.connecting);

      bridge.emitStatus(const CameraSignalingStatusEvent(
        state: SignalingConnectionState.connected,
        connected: true,
        reconnecting: false,
        exhausted: false,
      ));
      await Future<void>.delayed(Duration.zero);
      expect(notifier.state.connectionStatus.signaling, SignalingConnectionState.connected);
      expect(Phase22MediaTransportGate.isPhase22Implemented, isFalse);
      expect(notifier.state.connectionStatus.isMediaTransportCertified, isFalse);
      expect(notifier.state.connectionStatus.isRemoteViewingAvailable, isFalse);

      bridge.emitStatus(const CameraSignalingStatusEvent(
        state: SignalingConnectionState.reconnecting,
        connected: false,
        reconnecting: true,
        exhausted: false,
        reason: 'SocketException',
      ));
      await Future<void>.delayed(Duration.zero);
      expect(notifier.state.connectionStatus.signaling, SignalingConnectionState.reconnecting);

      bridge.emitStatus(const CameraSignalingStatusEvent(
        state: SignalingConnectionState.error,
        connected: false,
        reconnecting: false,
        exhausted: true,
        reason: 'RECONNECT_EXHAUSTED',
      ));
      await Future<void>.delayed(Duration.zero);
      expect(notifier.state.connectionStatus.signaling, SignalingConnectionState.error);
      expect(
        notifier.state.connectionStatus.lastFailureType,
        CameraConnectionFailureType.signalingFailure,
      );
      expect(notifier.state.connectionStatus.recoveryErrorMessage, equals('RECONNECT_EXHAUSTED'));
      notifier.dispose();
    });

    test('account switch refuses stale credentials and disconnects active signaling safely', () async {
      // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
      storage.values['zdex_camera_user_id'] = 'user_other';
      storage.values['zdex_camera_device_id'] = 'dev_other';
      storage.values['zdex_camera_instance_id'] = 'cam_other';
      storage.values['zdex_camera_device_credential'] = 'dst_other_user';

      final notifier = CameraStateNotifier(
        permissionService: _NoopPermissionService(),
        hardwareService: _NoopHardwareService(),
        secureStorage: storage,
        captureService: captureService,
        signalingBridge: bridge,
      );
      notifier.onAccountChanged('user_active');
      notifier.state = notifier.state.copyWith(
        cameraPermission: CameraPermissionStatus.granted,
        hardwareCameras: [verifiedCamera],
        selectedCameraId: '0',
        cameraId: 'cam_other',
        deviceId: 'dev_other',
      );

      final started = await notifier.startCapture();
      await Future<void>.delayed(Duration.zero);

      expect(started, isTrue);
      expect(bridge.connectCalls, isEmpty);

      notifier.onAccountChanged('user_next');
      await Future<void>.delayed(Duration.zero);
      expect(bridge.disconnectReasons, contains('Account switched'));
      notifier.dispose();
    });

    test('parses Phase 22.6 diagnostic summary and signaling status event maps cleanly', () {
      // NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
      final diag = NativeWebRtcEngineDiagnosticSummary.fromMap({
        'nativeWebRtcSdkArtifact': 'io.getstream:stream-webrtc-android:1.3.10',
        'isMediaEngineAvailable': true,
        'isSignalingConnected': false,
        'isSignalingReconnecting': false,
        'isSignalingReconnectExhausted': true,
        'iceRestartCount': 2,
        'iceConfigured': true,
      });

      expect(diag.isSignalingReconnectExhausted, isTrue);
      expect(diag.iceRestartCount, equals(2));
      expect(diag.iceConfigured, isTrue);

      final evt = CameraSignalingStatusEvent.fromMap({
        'state': 'ERROR',
        'connected': false,
        'reconnecting': false,
        'exhausted': true,
        'reason': 'RECONNECT_EXHAUSTED',
      });
      expect(evt.state, SignalingConnectionState.error);
      expect(evt.exhausted, isTrue);
      expect(evt.reason, equals('RECONNECT_EXHAUSTED'));
    });
  });
}
