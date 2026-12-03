import 'dart:async';
import 'package:flutter/services.dart';
import '../entities/camera_media_transport_foundation.dart';
import '../entities/camera_resource_protection.dart';

/// Camera2 native capture state machine states
enum CameraCaptureStatus {
  idle,
  opening,
  configuring,
  capturing,
  degradedNoPreview,
  stopping,
  error;

  bool get isCapturing => this == capturing;
  bool get isDegraded => this == degradedNoPreview;
  bool get isOpening => this == opening || this == configuring;
  bool get isIdle => this == idle;
  bool get isError => this == error;

  static CameraCaptureStatus fromString(String? val) {
    switch (val?.toUpperCase()) {
      case 'OPENING':
        return CameraCaptureStatus.opening;
      case 'CONFIGURING':
        return CameraCaptureStatus.configuring;
      case 'CAPTURING':
        return CameraCaptureStatus.capturing;
      case 'DEGRADED_NO_PREVIEW':
        return CameraCaptureStatus.degradedNoPreview;
      case 'STOPPING':
        return CameraCaptureStatus.stopping;
      case 'ERROR':
        return CameraCaptureStatus.error;
      case 'IDLE':
      default:
        return CameraCaptureStatus.idle;
    }
  }
}

/// Structured result metadata returned by native Camera2 capture engine (Phase 21.4 / 21.5.1.2)
class CameraCaptureResult {
  final CameraCaptureStatus status;
  final bool isCapturing;
  final bool isCameraDeviceOpened;
  final bool isSessionConfigured;
  final bool isCaptureRequestStarted;
  final bool hasPreviewFrame;
  final bool isPreviewAttached;
  final bool isRemoteStreamingActive;
  final bool isDegraded;
  final String? degradedReason;
  final int? generation;
  final String? cameraId;
  final String? openedCameraId;
  final String? openedLensFacing;
  final bool isDeviceOpenedVerified;
  final int? width;
  final int? height;
  final int? fps;
  final int? textureId;
  final int sensorOrientation;
  final String lensFacing;
  final bool isEncoderActive;
  final String codecName;
  final String codecAcceleration;
  final bool isHardwareAccelerated;
  final String? errorCode;
  final String? errorMessage;
  final bool isPausedByThermalCritical;
  final int? thermalCriticalPauseGeneration;

  const CameraCaptureResult({
    this.status = CameraCaptureStatus.idle,
    this.isCapturing = false,
    this.isCameraDeviceOpened = false,
    this.isSessionConfigured = false,
    this.isCaptureRequestStarted = false,
    this.hasPreviewFrame = false,
    this.isPreviewAttached = false,
    this.isRemoteStreamingActive = false,
    this.isDegraded = false,
    this.degradedReason,
    this.generation,
    this.cameraId,
    this.openedCameraId,
    this.openedLensFacing,
    this.isDeviceOpenedVerified = false,
    this.width,
    this.height,
    this.fps,
    this.textureId,
    this.sensorOrientation = 0,
    this.lensFacing = 'BACK',
    this.isEncoderActive = false,
    this.codecName = 'NONE',
    this.codecAcceleration = 'UNVERIFIED',
    this.isHardwareAccelerated = false,
    this.errorCode,
    this.errorMessage,
    this.isPausedByThermalCritical = false,
    this.thermalCriticalPauseGeneration,
  });

  /// Effective native opened camera ID (derived directly from CameraDevice.getId())
  /// Strictly returns openedCameraId with NO fallback to compatibility cameraId (Phase 21.6.3.2.1).
  String? get actualOpenedCameraId => openedCameraId;

  /// Effective native opened lens facing
  /// Strictly returns openedLensFacing with NO fallback to lensFacing (Phase 21.6.3.2.1).
  String? get actualOpenedLensFacing => openedLensFacing;

  factory CameraCaptureResult.fromMap(Map<dynamic, dynamic> map) {
    final statusStr = map['status'] as String?;
    final parsedStatus = CameraCaptureStatus.fromString(statusStr);
    final textureIdVal = (map['textureId'] as num?)?.toInt();
    return CameraCaptureResult(
      status: parsedStatus,
      isCapturing: (map['isCapturing'] as bool?) ?? false,
      isCameraDeviceOpened: (map['isCameraDeviceOpened'] as bool?) ?? false,
      isSessionConfigured: (map['isSessionConfigured'] as bool?) ?? false,
      isCaptureRequestStarted: (map['isCaptureRequestStarted'] as bool?) ?? false,
      hasPreviewFrame: (map['hasPreviewFrame'] as bool?) ?? false,
      isPreviewAttached: (map['isPreviewAttached'] as bool?) ?? (textureIdVal != null),
      isRemoteStreamingActive: (map['isRemoteStreamingActive'] as bool?) ?? false,
      isDegraded: (map['isDegraded'] as bool?) ?? (parsedStatus == CameraCaptureStatus.degradedNoPreview),
      degradedReason: map['degradedReason'] as String?,
      generation: (map['generation'] as num?)?.toInt(),
      cameraId: map['cameraId'] as String?,
      openedCameraId: map['openedCameraId'] as String?,
      openedLensFacing: map['openedLensFacing'] as String?,
      isDeviceOpenedVerified: (map['isDeviceOpenedVerified'] as bool?) ?? false,
      width: (map['width'] as num?)?.toInt(),
      height: (map['height'] as num?)?.toInt(),
      fps: (map['fps'] as num?)?.toInt(),
      textureId: textureIdVal,
      sensorOrientation: (map['sensorOrientation'] as num?)?.toInt() ?? 0,
      lensFacing: (map['lensFacing'] as String?) ?? 'BACK',
      isEncoderActive: (map['isEncoderActive'] as bool?) ?? false,
      codecName: (map['codecName'] as String?) ?? 'NONE',
      codecAcceleration: (map['codecAcceleration'] as String?) ?? 'UNVERIFIED',
      isHardwareAccelerated: (map['isHardwareAccelerated'] as bool?) ?? false,
      errorCode: map['errorCode'] as String?,
      errorMessage: map['errorMessage'] as String?,
      isPausedByThermalCritical: (map['isPausedByThermalCritical'] as bool?) ?? false,
      thermalCriticalPauseGeneration: (map['thermalCriticalPauseGeneration'] as num?)?.toInt(),
    );
  }

  Map<String, dynamic> toMap() => {
        'status': status.name,
        'isCapturing': isCapturing,
        'isCameraDeviceOpened': isCameraDeviceOpened,
        'isSessionConfigured': isSessionConfigured,
        'isCaptureRequestStarted': isCaptureRequestStarted,
        'hasPreviewFrame': hasPreviewFrame,
        'isPreviewAttached': isPreviewAttached,
        'isRemoteStreamingActive': isRemoteStreamingActive,
        'isDegraded': isDegraded,
        'degradedReason': degradedReason,
        'generation': generation,
        'cameraId': cameraId,
        'openedCameraId': openedCameraId,
        'openedLensFacing': openedLensFacing,
        'isDeviceOpenedVerified': isDeviceOpenedVerified,
        'width': width,
        'height': height,
        'fps': fps,
        'textureId': textureId,
        'sensorOrientation': sensorOrientation,
        'lensFacing': lensFacing,
        'isEncoderActive': isEncoderActive,
        'codecName': codecName,
        'codecAcceleration': codecAcceleration,
        'isHardwareAccelerated': isHardwareAccelerated,
        'errorCode': errorCode,
        'errorMessage': errorMessage,
        'isPausedByThermalCritical': isPausedByThermalCritical,
        'thermalCriticalPauseGeneration': thermalCriticalPauseGeneration,
      };

  CameraCaptureResult copyWith({
    CameraCaptureStatus? status,
    bool? isCapturing,
    bool? isCameraDeviceOpened,
    bool? isSessionConfigured,
    bool? isCaptureRequestStarted,
    bool? hasPreviewFrame,
    bool? isPreviewAttached,
    bool? isRemoteStreamingActive,
    bool? isDegraded,
    String? degradedReason,
    int? generation,
    String? cameraId,
    String? openedCameraId,
    String? openedLensFacing,
    bool? isDeviceOpenedVerified,
    int? width,
    int? height,
    int? fps,
    int? textureId,
    int? sensorOrientation,
    String? lensFacing,
    bool? isEncoderActive,
    String? codecName,
    String? codecAcceleration,
    bool? isHardwareAccelerated,
    String? errorCode,
    String? errorMessage,
    bool? isPausedByThermalCritical,
    int? thermalCriticalPauseGeneration,
  }) {
    return CameraCaptureResult(
      status: status ?? this.status,
      isCapturing: isCapturing ?? this.isCapturing,
      isCameraDeviceOpened: isCameraDeviceOpened ?? this.isCameraDeviceOpened,
      isSessionConfigured: isSessionConfigured ?? this.isSessionConfigured,
      isCaptureRequestStarted: isCaptureRequestStarted ?? this.isCaptureRequestStarted,
      hasPreviewFrame: hasPreviewFrame ?? this.hasPreviewFrame,
      isPreviewAttached: isPreviewAttached ?? this.isPreviewAttached,
      isRemoteStreamingActive: isRemoteStreamingActive ?? this.isRemoteStreamingActive,
      isDegraded: isDegraded ?? this.isDegraded,
      degradedReason: degradedReason ?? this.degradedReason,
      generation: generation ?? this.generation,
      cameraId: cameraId ?? this.cameraId,
      openedCameraId: openedCameraId ?? this.openedCameraId,
      openedLensFacing: openedLensFacing ?? this.openedLensFacing,
      isDeviceOpenedVerified: isDeviceOpenedVerified ?? this.isDeviceOpenedVerified,
      width: width ?? this.width,
      height: height ?? this.height,
      fps: fps ?? this.fps,
      textureId: textureId ?? this.textureId,
      sensorOrientation: sensorOrientation ?? this.sensorOrientation,
      lensFacing: lensFacing ?? this.lensFacing,
      isEncoderActive: isEncoderActive ?? this.isEncoderActive,
      codecName: codecName ?? this.codecName,
      codecAcceleration: codecAcceleration ?? this.codecAcceleration,
      isHardwareAccelerated: isHardwareAccelerated ?? this.isHardwareAccelerated,
      errorCode: errorCode ?? this.errorCode,
      errorMessage: errorMessage ?? this.errorMessage,
      isPausedByThermalCritical: isPausedByThermalCritical ?? this.isPausedByThermalCritical,
      thermalCriticalPauseGeneration: thermalCriticalPauseGeneration ?? this.thermalCriticalPauseGeneration,
    );
  }
}

/// Abstract contract for controlling native Android Camera2 hardware capture
abstract class CameraCaptureService {
  /// Starts native camera capture session and returns capture result with Flutter textureId
  Future<CameraCaptureResult> startCapture({
    required String cameraId,
    required int width,
    required int height,
    required int fps,
    bool enableEncoder = true,
  });

  /// Stops native camera capture and releases all camera, surface, and encoder resources.
  /// Optional [generation] scopes the stop operation so older asynchronous teardowns
  /// cannot kill a newer capture session (Phase 21.6.3.2.1).
  Future<bool> stopCapture({int? generation});

  /// Switches active camera sensor and updates capture session
  Future<CameraCaptureResult> switchCamera({
    required String cameraId,
    required int width,
    required int height,
    required int fps,
  });

  /// Probes current native capture state
  Future<CameraCaptureResult> getCaptureState();

  /// Stream of native capture lifecycle and error events
  Stream<CameraCaptureResult> get captureEvents;

  /// Attaches Flutter preview texture to active service-owned capture session (Phase 21.5.1.2)
  Future<CameraCaptureResult?> attachPreview();

  /// Detaches Flutter preview texture from active capture session without stopping capture (Phase 21.5.1.2)
  Future<bool> detachPreview();

  /// Releases resources
  void dispose();
}

/// Production implementation communicating with native CameraEngineHandler via MethodChannel
class PlatformCameraCaptureService
    implements
        CameraCaptureService,
        CameraResourceTelemetrySource,
        CameraMediaTransportSource,
        CameraSignalingBridge {
  static const MethodChannel _defaultChannel = MethodChannel('camera_engine');

  final MethodChannel _channel;
  final StreamController<CameraCaptureResult> _eventController =
      StreamController<CameraCaptureResult>.broadcast();
  final StreamController<CameraResourceTelemetry> _resourceController =
      StreamController<CameraResourceTelemetry>.broadcast();
  final StreamController<CameraSignalingStatusEvent> _signalingController =
      StreamController<CameraSignalingStatusEvent>.broadcast();

  PlatformCameraCaptureService({MethodChannel? channel})
      : _channel = channel ?? _defaultChannel {
    _channel.setMethodCallHandler(_handleNativeCall);
  }

  Future<dynamic> _handleNativeCall(MethodCall call) async {
    if (call.method == 'onCaptureStateChanged') {
      final args = call.arguments;
      if (args is Map) {
        final result = CameraCaptureResult.fromMap(args);
        _eventController.add(result);
      }
    } else if (call.method == 'onCaptureError') {
      final args = call.arguments;
      if (args is Map) {
        final code = args['code'] as String?;
        final message = args['message'] as String? ?? 'Native camera error';
        final gen = (args['generation'] as num?)?.toInt();
        _eventController.add(CameraCaptureResult(
          status: CameraCaptureStatus.error,
          generation: gen,
          errorCode: code,
          errorMessage: message,
        ));
      }
    } else if (call.method == 'onResourcePressureChanged') {
      final args = call.arguments;
      if (args is Map && !_resourceController.isClosed) {
        _resourceController.add(CameraResourceTelemetry.fromMap(args));
      }
    } else if (call.method == 'onSignalingStateChanged') {
      final args = call.arguments;
      if (args is Map && !_signalingController.isClosed) {
        _signalingController.add(CameraSignalingStatusEvent.fromMap(args));
      }
    }
  }

  @override
  Stream<CameraCaptureResult> get captureEvents => _eventController.stream;

  @override
  Stream<CameraResourceTelemetry> get resourceEvents => _resourceController.stream;

  @override
  Stream<CameraSignalingStatusEvent> get signalingEvents =>
      _signalingController.stream;

  @override
  Future<bool> connectSignaling({
    required String apiBaseUrl,
    required String cameraId,
    required String deviceId,
    required String deviceCredential,
    String? signalingUrl,
    bool allowInsecureDevLocalhost = false,
  }) async {
    try {
      final ok = await _channel.invokeMethod<bool>('connectSignaling', {
        'apiBaseUrl': apiBaseUrl,
        'cameraId': cameraId,
        'deviceId': deviceId,
        'deviceCredential': deviceCredential,
        if (signalingUrl != null && signalingUrl.isNotEmpty)
          'signalingUrl': signalingUrl,
        'allowInsecureDevLocalhost': allowInsecureDevLocalhost,
      });
      return ok ?? false;
    } catch (_) {
      return false;
    }
  }

  @override
  Future<bool> disconnectSignaling({String reason = 'Camera stopped'}) async {
    try {
      final ok = await _channel.invokeMethod<bool>('disconnectSignaling', {
        'reason': reason,
      });
      return ok ?? true;
    } catch (_) {
      return false;
    }
  }

  @override
  Future<CameraResourceTelemetry> getResourceTelemetry() async {
    try {
      final raw = await _channel.invokeMethod<Map<dynamic, dynamic>>(
        'getResourceTelemetry',
      );
      if (raw != null) {
        return CameraResourceTelemetry.fromMap(raw);
      }
    } catch (_) {}
    return const CameraResourceTelemetry.unavailable();
  }

  @override
  Future<CameraMediaTransportArchitecture> getMediaTransportFoundationState() async {
    try {
      final raw = await _channel.invokeMethod<Map<dynamic, dynamic>>(
        'getMediaTransportFoundationState',
      );
      if (raw != null) {
        return CameraMediaTransportArchitecture.fromNativeMap(raw);
      }
    } catch (_) {}
    return const CameraMediaTransportArchitecture();
  }

  @override
  Future<CameraCaptureResult> startCapture({
    required String cameraId,
    required int width,
    required int height,
    required int fps,
    bool enableEncoder = true,
  }) async {
    try {
      final rawResult = await _channel.invokeMethod<Map<dynamic, dynamic>>(
        'startCapture',
        {
          'cameraId': cameraId,
          'width': width,
          'height': height,
          'fps': fps,
          'enableEncoder': enableEncoder,
        },
      );
      if (rawResult != null) {
        return CameraCaptureResult.fromMap(rawResult);
      }
      return const CameraCaptureResult(
        status: CameraCaptureStatus.error,
        errorCode: 'EMPTY_RESPONSE',
        errorMessage: 'Empty response from native camera engine',
      );
    } on PlatformException catch (e) {
      return CameraCaptureResult(
        status: CameraCaptureStatus.error,
        errorCode: e.code,
        errorMessage: e.message ?? 'Failed to start camera capture',
      );
    } catch (e) {
      return CameraCaptureResult(
        status: CameraCaptureStatus.error,
        errorCode: 'CAPTURE_ERROR',
        errorMessage: e.toString(),
      );
    }
  }

  @override
  Future<bool> stopCapture({int? generation}) async {
    try {
      final args = generation != null ? {'generation': generation} : null;
      final stopped = await _channel.invokeMethod<bool>('stopCapture', args);
      return stopped ?? true;
    } catch (_) {
      return false;
    }
  }

  @override
  Future<CameraCaptureResult> switchCamera({
    required String cameraId,
    required int width,
    required int height,
    required int fps,
  }) async {
    try {
      final rawResult = await _channel.invokeMethod<Map<dynamic, dynamic>>(
        'switchCamera',
        {
          'cameraId': cameraId,
          'width': width,
          'height': height,
          'fps': fps,
        },
      );
      if (rawResult != null) {
        return CameraCaptureResult.fromMap(rawResult);
      }
      return const CameraCaptureResult(
        status: CameraCaptureStatus.error,
        errorCode: 'EMPTY_RESPONSE',
        errorMessage: 'Empty response on switch camera',
      );
    } on PlatformException catch (e) {
      return CameraCaptureResult(
        status: CameraCaptureStatus.error,
        errorCode: e.code,
        errorMessage: e.message ?? 'Failed to switch camera',
      );
    } catch (e) {
      return CameraCaptureResult(
        status: CameraCaptureStatus.error,
        errorCode: 'SWITCH_CAMERA_FAILED',
        errorMessage: e.toString(),
      );
    }
  }

  @override
  Future<CameraCaptureResult> getCaptureState() async {
    try {
      final rawResult = await _channel.invokeMethod<Map<dynamic, dynamic>>(
        'getCaptureState',
      );
      if (rawResult != null) {
        return CameraCaptureResult.fromMap(rawResult);
      }
      return const CameraCaptureResult(status: CameraCaptureStatus.idle);
    } catch (_) {
      return const CameraCaptureResult(status: CameraCaptureStatus.idle);
    }
  }

  @override
  Future<CameraCaptureResult?> attachPreview() async {
    try {
      final rawResult = await _channel.invokeMethod<Map<dynamic, dynamic>>('attachPreview');
      if (rawResult != null) {
        return CameraCaptureResult.fromMap(rawResult);
      }
    } catch (_) {}
    return null;
  }

  @override
  Future<bool> detachPreview() async {
    try {
      final res = await _channel.invokeMethod<bool>('detachPreview');
      return res ?? false;
    } catch (_) {
      return false;
    }
  }

  @override
  void dispose() {
    _eventController.close();
    _resourceController.close();
    _signalingController.close();
  }
}

/// Configurable in-memory mock capture service for unit and widget testing
class MockCameraCaptureService implements CameraCaptureService {
  CameraCaptureStatus currentStatus = CameraCaptureStatus.idle;
  int? currentTextureId;
  String? activeCameraId;
  int activeWidth = 1280;
  int activeHeight = 720;
  int activeFps = 30;
  bool activeEncoder = true;
  String mockCodecName = 'c2.qcom.avc.encoder';
  String mockCodecAcceleration = 'HARDWARE';
  bool mockIsHardwareAccelerated = true;
  bool mockIsCaptureRequestStarted = true;
  bool mockHasPreviewFrame = true;
  int mockGeneration = 1;
  String? simulatedError;

  void emitEvent(CameraCaptureResult event) => _mockEvents.add(event);

  bool shouldFailStart = false;
  bool shouldFailStop = false;
  bool shouldFailSwitch = false;

  final StreamController<CameraCaptureResult> _mockEvents =
      StreamController<CameraCaptureResult>.broadcast();

  @override
  Stream<CameraCaptureResult> get captureEvents => _mockEvents.stream;

  @override
  Future<CameraCaptureResult> startCapture({
    required String cameraId,
    required int width,
    required int height,
    required int fps,
    bool enableEncoder = true,
  }) async {
    if (shouldFailStart) {
      currentStatus = CameraCaptureStatus.error;
      simulatedError = 'Simulated hardware capture error';
      final res = CameraCaptureResult(
        status: CameraCaptureStatus.error,
        errorMessage: simulatedError,
      );
      _mockEvents.add(res);
      return res;
    }

    currentStatus = CameraCaptureStatus.capturing;
    currentTextureId = 42; // standard mock texture ID
    activeCameraId = cameraId;
    activeWidth = width;
    activeHeight = height;
    activeFps = fps;
    activeEncoder = enableEncoder;
    simulatedError = null;

    final gen = mockGeneration ?? mockGenerationCounter++;
    final res = CameraCaptureResult(
      status: CameraCaptureStatus.capturing,
      isCapturing: true,
      isCaptureRequestStarted: mockIsCaptureRequestStarted,
      hasPreviewFrame: mockHasPreviewFrame,
      generation: gen,
      cameraId: cameraId,
      width: width,
      height: height,
      fps: fps,
      textureId: currentTextureId,
      isEncoderActive: enableEncoder,
      codecName: enableEncoder ? mockCodecName : 'NONE',
      codecAcceleration: enableEncoder ? mockCodecAcceleration : 'UNVERIFIED',
      isHardwareAccelerated: enableEncoder && mockIsHardwareAccelerated,
      lensFacing: cameraId == '1' ? 'FRONT' : 'BACK',
    );
    _mockEvents.add(res);
    return res;
  }

  int mockGenerationCounter = 1;
  int? lastStoppedGeneration;

  @override
  Future<bool> stopCapture({int? generation}) async {
    lastStoppedGeneration = generation;
    if (shouldFailStop) return false;
    currentStatus = CameraCaptureStatus.idle;
    currentTextureId = null;
    final res = CameraCaptureResult(
      status: CameraCaptureStatus.idle,
      isCapturing: false,
      generation: generation ?? mockGenerationCounter,
    );
    _mockEvents.add(res);
    return true;
  }

  @override
  Future<CameraCaptureResult> switchCamera({
    required String cameraId,
    required int width,
    required int height,
    required int fps,
  }) async {
    if (shouldFailSwitch) {
      currentStatus = CameraCaptureStatus.error;
      simulatedError = 'Simulated switch camera error';
      final res = CameraCaptureResult(
        status: CameraCaptureStatus.error,
        errorMessage: simulatedError,
      );
      _mockEvents.add(res);
      return res;
    }

    activeCameraId = cameraId;
    activeWidth = width;
    activeHeight = height;
    activeFps = fps;

    final res = CameraCaptureResult(
      status: currentStatus,
      isCapturing: currentStatus == CameraCaptureStatus.capturing,
      isCaptureRequestStarted: mockIsCaptureRequestStarted,
      hasPreviewFrame: mockHasPreviewFrame,
      cameraId: cameraId,
      width: width,
      height: height,
      fps: fps,
      textureId: currentTextureId,
      isEncoderActive: activeEncoder,
      codecName: activeEncoder ? mockCodecName : 'NONE',
      codecAcceleration: activeEncoder ? mockCodecAcceleration : 'UNVERIFIED',
      isHardwareAccelerated: activeEncoder && mockIsHardwareAccelerated,
      lensFacing: cameraId == '1' ? 'FRONT' : 'BACK',
    );
    _mockEvents.add(res);
    return res;
  }

  @override
  Future<CameraCaptureResult> getCaptureState() async {
    return CameraCaptureResult(
      status: currentStatus,
      isCapturing: currentStatus == CameraCaptureStatus.capturing,
      isCaptureRequestStarted: mockIsCaptureRequestStarted,
      hasPreviewFrame: mockHasPreviewFrame,
      cameraId: activeCameraId,
      width: activeWidth,
      height: activeHeight,
      fps: activeFps,
      textureId: currentTextureId,
      isEncoderActive: activeEncoder,
      codecName: activeEncoder ? mockCodecName : 'NONE',
      codecAcceleration: activeEncoder ? mockCodecAcceleration : 'UNVERIFIED',
      isHardwareAccelerated: activeEncoder && mockIsHardwareAccelerated,
      errorMessage: simulatedError,
    );
  }

  @override
  Future<CameraCaptureResult?> attachPreview() async {
    currentTextureId = 42;
    final res = CameraCaptureResult(
      status: currentStatus,
      isCapturing: currentStatus == CameraCaptureStatus.capturing,
      isCameraDeviceOpened: true,
      isSessionConfigured: true,
      isCaptureRequestStarted: mockIsCaptureRequestStarted,
      hasPreviewFrame: mockHasPreviewFrame,
      isPreviewAttached: true,
      cameraId: activeCameraId,
      width: activeWidth,
      height: activeHeight,
      fps: activeFps,
      textureId: currentTextureId,
      isEncoderActive: activeEncoder,
      codecName: activeEncoder ? mockCodecName : 'NONE',
      codecAcceleration: activeEncoder ? mockCodecAcceleration : 'UNVERIFIED',
      isHardwareAccelerated: activeEncoder && mockIsHardwareAccelerated,
    );
    _mockEvents.add(res);
    return res;
  }

  @override
  Future<bool> detachPreview() async {
    currentTextureId = null;
    if (!activeEncoder && currentStatus == CameraCaptureStatus.capturing) {
      currentStatus = CameraCaptureStatus.degradedNoPreview;
    }
    final res = CameraCaptureResult(
      status: currentStatus,
      isCapturing: currentStatus == CameraCaptureStatus.capturing,
      isCameraDeviceOpened: true,
      isSessionConfigured: true,
      isCaptureRequestStarted: mockIsCaptureRequestStarted,
      hasPreviewFrame: false,
      isPreviewAttached: false,
      isDegraded: currentStatus == CameraCaptureStatus.degradedNoPreview,
      degradedReason: currentStatus == CameraCaptureStatus.degradedNoPreview
          ? 'Preview detached without active encoder'
          : null,
      cameraId: activeCameraId,
      width: activeWidth,
      height: activeHeight,
      fps: activeFps,
      textureId: null,
      isEncoderActive: activeEncoder,
      codecName: activeEncoder ? mockCodecName : 'NONE',
      codecAcceleration: activeEncoder ? mockCodecAcceleration : 'UNVERIFIED',
      isHardwareAccelerated: activeEncoder && mockIsHardwareAccelerated,
    );
    _mockEvents.add(res);
    return true;
  }

  @override
  void dispose() {
    _mockEvents.close();
  }
}
