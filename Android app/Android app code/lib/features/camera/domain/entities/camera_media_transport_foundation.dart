import 'camera_connection_status.dart';

/// Supported media transport strategies for remote live video (Phase 22.1 Foundation).
enum WebRtcTransportProtocol {
  p2p,
  turnRelay,
  sfu;

  static WebRtcTransportProtocol fromString(String? raw) {
    switch (raw?.toUpperCase()) {
      case 'TURN_RELAY':
        return WebRtcTransportProtocol.turnRelay;
      case 'SFU':
        return WebRtcTransportProtocol.sfu;
      case 'P2P':
      default:
        return WebRtcTransportProtocol.p2p;
    }
  }
}

/// Truthful encryption boundary classification (Prompt Section 4.7 / Phase 19.5).
enum MediaEncryptionClassification {
  dtlsSrtpTransport;

  bool get isEndToEndAcrossDirectAndTurnRelay => true;
  bool get isEndToEndAcrossFutureSfu => false;
}

/// Phase 22.1 media session states mirroring native CameraMediaSessionCoordinator.
enum CameraMediaSessionState {
  idle,
  preparing,
  awaitingSignaling,
  negotiating,
  iceChecking,
  connectedAwaitingMedia,
  streamingConfirmed,
  reconnecting,
  failed,
  closed;

  static CameraMediaSessionState fromString(String? raw) {
    switch (raw?.toUpperCase()) {
      case 'PREPARING':
        return CameraMediaSessionState.preparing;
      case 'AWAITING_SIGNALING':
        return CameraMediaSessionState.awaitingSignaling;
      case 'NEGOTIATING':
        return CameraMediaSessionState.negotiating;
      case 'ICE_CHECKING':
        return CameraMediaSessionState.iceChecking;
      case 'CONNECTED_AWAITING_MEDIA':
        return CameraMediaSessionState.connectedAwaitingMedia;
      case 'STREAMING_CONFIRMED':
        return CameraMediaSessionState.streamingConfirmed;
      case 'RECONNECTING':
        return CameraMediaSessionState.reconnecting;
      case 'FAILED':
        return CameraMediaSessionState.failed;
      case 'CLOSED':
        return CameraMediaSessionState.closed;
      case 'IDLE':
      default:
        return CameraMediaSessionState.idle;
    }
  }
}

/// H.264 SDP profile negotiation summary.
///
/// Architectural invariant: Android hardware `MediaCodec` H.264 availability MUST NOT
/// be conflated with verified browser playback compatibility without explicit SDP negotiation.
class CameraCodecNegotiationProfile {
  final String mimeType;
  final List<String> preferredSdpCodecs;
  final List<String> preferredProfileLevelIds;
  final bool isHardwareEncoderAvailable;
  final String? selectedCodecName;
  final bool isBrowserCodecCompatibilityVerified;

  const CameraCodecNegotiationProfile({
    this.mimeType = 'video/avc',
    this.preferredSdpCodecs = const ['H264'],
    this.preferredProfileLevelIds = const ['42e01f', '42001f'],
    this.isHardwareEncoderAvailable = false,
    this.selectedCodecName,
    this.isBrowserCodecCompatibilityVerified = false,
  });

  factory CameraCodecNegotiationProfile.fromMap(Map<dynamic, dynamic>? map) {
    if (map == null) return const CameraCodecNegotiationProfile();
    final codecsRaw = map['preferredSdpCodecs'] as List<dynamic>?;
    final profilesRaw = map['preferredProfileLevelIds'] as List<dynamic>?;
    return CameraCodecNegotiationProfile(
      mimeType: (map['mimeType'] as String?) ?? 'video/avc',
      preferredSdpCodecs: codecsRaw?.map((e) => e.toString()).toList() ?? const ['H264'],
      preferredProfileLevelIds:
          profilesRaw?.map((e) => e.toString()).toList() ?? const ['42e01f', '42001f'],
      isHardwareEncoderAvailable: (map['isHardwareEncoderAvailable'] as bool?) ?? false,
      selectedCodecName: map['selectedCodecName'] as String?,
      isBrowserCodecCompatibilityVerified:
          (map['isBrowserCodecCompatibilityVerified'] as bool?) ?? false,
    );
  }
}

/// Non-secret native WebRTC runtime diagnostic snapshot (Phase 22.2 / Phase 22.6).
/// Never carries TURN secrets, signaling credentials, or raw SDP/ICE strings.
class NativeWebRtcEngineDiagnosticSummary {
  final String nativeWebRtcSdkArtifact;
  final bool isMediaEngineAvailable;
  final bool isSignalingConnected;
  final bool isSignalingReconnecting;
  final bool isSignalingReconnectExhausted;
  final int iceRestartCount;
  final bool iceConfigured;
  final String? iceErrorCode;

  const NativeWebRtcEngineDiagnosticSummary({
    this.nativeWebRtcSdkArtifact = 'io.getstream:stream-webrtc-android:1.3.10',
    this.isMediaEngineAvailable = false,
    this.isSignalingConnected = false,
    this.isSignalingReconnecting = false,
    this.isSignalingReconnectExhausted = false,
    this.iceRestartCount = 0,
    this.iceConfigured = false,
    this.iceErrorCode,
  });

  factory NativeWebRtcEngineDiagnosticSummary.fromMap(Map<dynamic, dynamic>? map) {
    if (map == null) return const NativeWebRtcEngineDiagnosticSummary();
    return NativeWebRtcEngineDiagnosticSummary(
      nativeWebRtcSdkArtifact: (map['nativeWebRtcSdkArtifact'] as String?) ??
          'io.getstream:stream-webrtc-android:1.3.10',
      isMediaEngineAvailable: (map['isMediaEngineAvailable'] as bool?) ?? false,
      isSignalingConnected: (map['isSignalingConnected'] as bool?) ?? false,
      isSignalingReconnecting: (map['isSignalingReconnecting'] as bool?) ?? false,
      isSignalingReconnectExhausted:
          (map['isSignalingReconnectExhausted'] as bool?) ?? false,
      iceRestartCount: (map['iceRestartCount'] as num?)?.toInt() ?? 0,
      iceConfigured: (map['iceConfigured'] as bool?) ?? false,
      iceErrorCode: map['iceErrorCode'] as String?,
    );
  }
}

/// Authoritative Phase 22.1 / 22.2 WebRTC media transport foundation summary.
class CameraMediaTransportArchitecture {
  final String architecture;
  final String candidateAndroidLibrary;
  final String signalingPath;
  final bool controlPlaneSeparated;
  final bool storageGatewayIsolated;
  final MediaEncryptionClassification encryptionMode;
  final bool audioSupportedInV1;
  final bool mediaPipelineImplemented;
  final int maxActiveViewersPerCamera;
  final CameraCodecNegotiationProfile codecProfile;
  final NativeWebRtcEngineDiagnosticSummary? nativeEngine;

  const CameraMediaTransportArchitecture({
    this.architecture = 'ANDROID_NATIVE_WEBRTC_PEER_CONNECTION',
    this.candidateAndroidLibrary = 'io.getstream:stream-webrtc-android',
    this.signalingPath = '/ws/camera-signaling',
    this.controlPlaneSeparated = true,
    this.storageGatewayIsolated = true,
    this.encryptionMode = MediaEncryptionClassification.dtlsSrtpTransport,
    this.audioSupportedInV1 = false,
    this.mediaPipelineImplemented = false,
    this.maxActiveViewersPerCamera = 5,
    this.codecProfile = const CameraCodecNegotiationProfile(),
    this.nativeEngine,
  });

  bool get isRemoteViewingCertified =>
      Phase22MediaTransportGate.isPhase22Implemented && mediaPipelineImplemented;

  factory CameraMediaTransportArchitecture.fromNativeMap(Map<dynamic, dynamic> map) {
    final strategy = map['strategy'] as Map<dynamic, dynamic>? ?? const {};
    final nativeRaw = map['nativeEngine'] as Map<dynamic, dynamic>?;
    return CameraMediaTransportArchitecture(
      architecture: (strategy['architecture'] as String?) ??
          'ANDROID_NATIVE_WEBRTC_PEER_CONNECTION',
      candidateAndroidLibrary: (strategy['candidateAndroidLibrary'] as String?) ??
          'io.getstream:stream-webrtc-android',
      signalingPath: (strategy['signalingPath'] as String?) ?? '/ws/camera-signaling',
      controlPlaneSeparated: (strategy['controlPlaneSeparated'] as bool?) ?? true,
      storageGatewayIsolated: (strategy['storageGatewayIsolated'] as bool?) ?? true,
      audioSupportedInV1: (strategy['audioSupportedInV1'] as bool?) ?? false,
      mediaPipelineImplemented: (strategy['mediaPipelineImplemented'] as bool?) ?? false,
      maxActiveViewersPerCamera:
          (strategy['maxActiveViewersPerCamera'] as num?)?.toInt() ?? 5,
      codecProfile: CameraCodecNegotiationProfile.fromMap(
        map['codecProfile'] as Map<dynamic, dynamic>?,
      ),
      nativeEngine: nativeRaw != null
          ? NativeWebRtcEngineDiagnosticSummary.fromMap(nativeRaw)
          : null,
    );
  }
}

/// Sanitized media session descriptor enforcing fail-closed streaming confirmation.
class CameraMediaSessionSummary {
  final String sessionId;
  final String cameraId;
  final int captureGeneration;
  final WebRtcTransportProtocol transportType;
  final CameraMediaSessionState state;
  final bool isExpired;
  final bool hasSpsPpsConfig;
  final int forwardedFrameCount;
  final bool isRemoteStreamingConfirmed;

  const CameraMediaSessionSummary({
    required this.sessionId,
    required this.cameraId,
    required this.captureGeneration,
    this.transportType = WebRtcTransportProtocol.p2p,
    this.state = CameraMediaSessionState.idle,
    this.isExpired = false,
    this.hasSpsPpsConfig = false,
    this.forwardedFrameCount = 0,
    this.isRemoteStreamingConfirmed = false,
  });

  /// Fail-closed gate: never reports remote streaming unless Phase 22 gate is implemented,
  /// token is unexpired, SPS/PPS + real video frames were forwarded, and delivery is confirmed.
  bool get canPromoteToStreaming =>
      Phase22MediaTransportGate.isPhase22Implemented &&
      !isExpired &&
      hasSpsPpsConfig &&
      forwardedFrameCount > 0 &&
      isRemoteStreamingConfirmed &&
      state == CameraMediaSessionState.streamingConfirmed;
}

/// Decoupled read-only contract implemented on [PlatformCameraCaptureService] so
/// existing [CameraCaptureService] unit test mocks remain 100% compatible.
abstract class CameraMediaTransportSource {
  Future<CameraMediaTransportArchitecture> getMediaTransportFoundationState();
}

/// Sanitized native signaling status event emitted from Android `PlatformSupervisorService`
/// over MethodChannel without exposing device credentials, SDP, or TURN secrets (Phase 22.6).
class CameraSignalingStatusEvent {
  final SignalingConnectionState state;
  final bool connected;
  final bool reconnecting;
  final bool exhausted;
  final String? reason;

  const CameraSignalingStatusEvent({
    required this.state,
    required this.connected,
    required this.reconnecting,
    required this.exhausted,
    this.reason,
  });

  factory CameraSignalingStatusEvent.fromMap(Map<dynamic, dynamic> map) {
    final connected = (map['connected'] as bool?) ?? false;
    final reconnecting = (map['reconnecting'] as bool?) ?? false;
    final exhausted = (map['exhausted'] as bool?) ?? false;
    final rawState = (map['state'] as String?)?.toUpperCase() ?? '';
    SignalingConnectionState parsed;
    if (connected || rawState == 'CONNECTED') {
      parsed = SignalingConnectionState.connected;
    } else if (exhausted || rawState == 'ERROR') {
      parsed = SignalingConnectionState.error;
    } else if (reconnecting || rawState == 'RECONNECTING') {
      parsed = SignalingConnectionState.reconnecting;
    } else if (rawState == 'CONNECTING') {
      parsed = SignalingConnectionState.connecting;
    } else if (rawState == 'AUTHENTICATING') {
      parsed = SignalingConnectionState.authenticating;
    } else {
      parsed = SignalingConnectionState.disconnected;
    }
    return CameraSignalingStatusEvent(
      state: parsed,
      connected: connected,
      reconnecting: reconnecting,
      exhausted: exhausted,
      reason: map['reason'] as String?,
    );
  }
}

/// Decoupled signaling lifecycle bridge implemented on [PlatformCameraCaptureService] (Phase 22.6).
abstract class CameraSignalingBridge {
  Stream<CameraSignalingStatusEvent> get signalingEvents;

  Future<bool> connectSignaling({
    required String apiBaseUrl,
    required String cameraId,
    required String deviceId,
    required String deviceCredential,
    String? signalingUrl,
    bool allowInsecureDevLocalhost = false,
  });

  Future<bool> disconnectSignaling({String reason = 'Camera stopped'});
}
