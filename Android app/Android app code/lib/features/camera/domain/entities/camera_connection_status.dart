import 'package:flutter/foundation.dart';

/// Camera Connection Status Model (Phase 21.6.1 / Phase 21.6.1.1 / Phase 21.6.1.1.2 / Phase 21.6.1.1.3)
///
/// Decouples and independently models:
/// 1. Local Camera2 capture lifecycle (hardware capture running vs stopped).
/// 2. Device/Camera registration state (backend entity binding).
/// 3. Signaling connection state (/ws/camera-signaling socket).
/// 4. Remote media transport state (WebRTC / RTP media transport certification gate).
/// 5. Backend-reported Camera server state (authoritative persisted status).
/// 6. Authoritative viewer and session telemetry from backend.
///
/// TRUTHFUL STATUS INVARIANTS (Phase 21.6.1.1):
/// 1. A locally capturing Camera engine does NOT prove remote viewing is available.
/// 2. A connected signaling socket does NOT prove remote viewing is available.
/// 3. Backend status reporting STREAMING does NOT prove remote viewing is available.
/// 4. Remote viewing availability requires certified, working media transport (Phase 22).
///    Until Phase 22 media transport is implemented and certified, remote viewing availability
///    remains unconditionally false.

/// Local Camera2 hardware capture pipeline state
enum LocalCaptureState {
  /// Camera2 hardware capture is idle or stopped
  stopped,

  /// Camera2 device is opening or capture session is configuring
  starting,

  /// Camera2 hardware is actively streaming frames to preview or encoder
  capturing,

  /// Camera2 is capturing in a degraded state (e.g. preview detached or encoder offline)
  degraded,

  /// Camera2 hardware encountered a native capture or configuration failure
  error;

  bool get isCapturing => this == capturing || this == degraded;
  bool get isStarting => this == starting;
  bool get isStopped => this == stopped;
  bool get isError => this == error;
}

/// Android Camera device registration and backend ownership state
enum DeviceRegistrationState {
  /// Device or camera instance is not registered in ZdexCloud backend
  unregistered,

  /// Registration or binding operation is currently in-flight
  registering,

  /// Camera instance is registered and verified under the active user account
  registered,

  /// Registration verification failed or credential ownership mismatch
  error;

  bool get isRegistered => this == registered;
  bool get isRegistering => this == registering;
  bool get isUnregistered => this == unregistered;
  bool get hasError => this == error;
}

/// WebSocket signaling connection state (/ws/camera-signaling)
enum SignalingConnectionState {
  /// Signaling socket is disconnected
  disconnected,

  /// WebSocket handshake in progress
  connecting,

  /// Authenticating signaling session with device credentials
  authenticating,

  /// Signaling connection active and ready for session negotiation
  connected,

  /// Signaling socket disconnected unexpectedly; reconnection in progress
  reconnecting,

  /// Signaling channel encountered an unrecoverable error
  error;

  bool get isConnected => this == connected;
  bool get isConnecting => this == connecting || this == authenticating;
  bool get isDisconnected => this == disconnected;
  bool get isReconnecting => this == reconnecting;
  bool get hasError => this == error;
}

/// Remote media transport capability and certification state (Phase 21.6.1.1.2 / Phase 22)
enum RemoteMediaTransportState {
  /// Remote media transport (WebRTC / RTP / TURN / SFU) is not certified or implemented (Pre-Phase 22)
  notCertified,

  /// Media transport layer is negotiating session parameters
  negotiating,

  /// Physical transport socket is established; awaiting Phase 22 capability verification
  connected,

  /// Media transport encountered an unrecoverable delivery error
  failed;

  bool get isNotCertified => this == notCertified;
  bool get isNegotiating => this == negotiating;
  bool get isConnectedState => this == connected;
  bool get isFailed => this == failed;
}

/// Capability token authorizing Phase 22 WebRTC/RTP media transport certification.
///
/// PRE-PHASE-22 FAIL-CLOSED INVARIANT:
/// In Pre-Phase-22, this token CANNOT be instantiated, acquired, or forged.
/// There is NO public constructor, NO factory, and NO simulation method.
///
/// Future Phase 22 Integration Point:
/// In Phase 22, this token will be generated exclusively by the native
/// WebRTC peer connection engine upon verified ICE connection and RTP media delivery.
class Phase22CertificationToken {
  final String _authorizationProof;
  final DateTime issuedAt;

  const Phase22CertificationToken._({
    required String authorizationProof,
    required this.issuedAt,
  }) : _authorizationProof = authorizationProof;

  /// Whether this token is non-empty and structurally valid
  bool get isValid => _authorizationProof.isNotEmpty;
}

/// Enforced Capability Gate for Phase 22 Remote Media Transport (WebRTC / RTP).
///
/// FAIL-CLOSED ARCHITECTURAL INVARIANT:
/// 1. Prior to Phase 22 implementation, no production or test code path has
///    the capability to certify media transport.
/// 2. Ordinary model construction, [copyWith], signaling connection events,
///    backend HTTP/WebSocket status messages, native Camera2 capture events,
///    and UI state updates are structurally prevented from granting media certification.
/// 3. Setting [RemoteMediaTransportState.connected] in an enum or status model does
///    NOT satisfy this gate by itself.
/// 4. An explicit, authorized [Phase22CertificationToken] is strictly required.
class Phase22MediaTransportGate {
  const Phase22MediaTransportGate._();

  /// Whether Phase 22 media transport (WebRTC/RTP) has been implemented and certified.
  /// Hard-locked to `false` during Pre-Phase 22.
  static const bool isPhase22Implemented = false;

  /// Evaluates whether media transport certification is satisfied.
  ///
  /// Pre-Phase-22 Invariant:
  /// Unconditionally returns `false`. No combination of parameters, tokens, or
  /// simulation paths can bypass this gate prior to physical Phase 22 WebRTC delivery.
  ///
  /// Future Phase 22 Integration Point:
  /// In Phase 22, this will require `isPhase22Implemented == true`,
  /// `transportState == RemoteMediaTransportState.connected`,
  /// and a valid, non-null [Phase22CertificationToken] issued by the WebRTC engine.
  static bool isCertified({
    required RemoteMediaTransportState transportState,
    required Phase22CertificationToken? token,
  }) {
    if (!isPhase22Implemented) {
      return false;
    }
    if (transportState != RemoteMediaTransportState.connected) {
      return false;
    }
    if (token == null || !token.isValid) {
      return false;
    }
    return true;
  }
}

/// Authoritative CameraInstance status reported by ZdexCloud backend
enum BackendCameraStatus {
  /// Status not yet queried or unauthenticated
  unknown,

  /// Camera is confirmed OFFLINE by backend
  offline,

  /// Camera is in negotiation/handshake state according to backend
  connecting,

  /// Camera is registered and online/idle, but not actively streaming to viewers
  online,

  /// Camera is actively streaming video according to backend database state
  streaming,

  /// Camera is reconnecting according to backend
  reconnecting,

  /// Backend reported an error state for this camera instance
  error,

  /// Last status fetch failed due to network error; displaying cached stale data
  stale,

  /// Camera status resource was not found (HTTP 404) on backend query
  notFound;

  bool get isConfirmed =>
      this != unknown && this != stale && this != notFound;
  bool get isOnline => this == online || this == streaming;
  bool get isStreaming => this == streaming;
  bool get isOffline => this == offline;
  bool get isStale => this == stale;
  bool get isNotFound => this == notFound;
  bool get isUnknown => this == unknown;
}

/// Typed failure classification for Camera connection and status operations (Phase 21.6.2)
enum CameraConnectionFailureType {
  /// Physical network connection is unavailable (DNS failure, no internet, unreachable host)
  networkUnavailable,

  /// Request or connection timed out before receiving a response
  connectionTimeout,

  /// Temporary backend server error (HTTP 500, 502, 503, 504)
  temporaryServerFailure,

  /// Authentication session token expired or invalid (HTTP 401)
  authenticationExpired,

  /// User or device lacks permission for this camera instance (HTTP 403)
  authorizationDenied,

  /// Camera instance or status resource not found on backend (HTTP 404)
  cameraNotFound,

  /// Permanent client error or malformed request (HTTP 400, 422)
  invalidRequest,

  /// Signaling WebSocket connection error or unexpected disconnect
  signalingFailure,

  /// Explicit user logout or camera unregistration
  explicitCancellation;

  /// Whether this failure type is transient and safely retryable
  bool get isRetryable {
    switch (this) {
      case CameraConnectionFailureType.networkUnavailable:
      case CameraConnectionFailureType.connectionTimeout:
      case CameraConnectionFailureType.temporaryServerFailure:
      case CameraConnectionFailureType.cameraNotFound:
      case CameraConnectionFailureType.signalingFailure:
        return true;
      case CameraConnectionFailureType.authenticationExpired:
      case CameraConnectionFailureType.authorizationDenied:
      case CameraConnectionFailureType.invalidRequest:
      case CameraConnectionFailureType.explicitCancellation:
        return false;
    }
  }

  /// Whether this failure requires user authentication or credential renewal
  bool get requiresAuthentication =>
      this == CameraConnectionFailureType.authenticationExpired ||
      this == CameraConnectionFailureType.authorizationDenied;

  /// Human-readable label for dashboard display
  String get displayLabel {
    switch (this) {
      case CameraConnectionFailureType.networkUnavailable:
        return 'Network Unavailable';
      case CameraConnectionFailureType.connectionTimeout:
        return 'Connection Timed Out';
      case CameraConnectionFailureType.temporaryServerFailure:
        return 'Server Temporarily Unavailable';
      case CameraConnectionFailureType.authenticationExpired:
        return 'Session Expired';
      case CameraConnectionFailureType.authorizationDenied:
        return 'Authorization Denied';
      case CameraConnectionFailureType.cameraNotFound:
        return 'Camera Resource Not Found (404)';
      case CameraConnectionFailureType.invalidRequest:
        return 'Invalid Request';
      case CameraConnectionFailureType.signalingFailure:
        return 'Signaling Channel Disconnected';
      case CameraConnectionFailureType.explicitCancellation:
        return 'Cancelled';
    }
  }
}

/// Recovery mode and lifecycle schedule state for Camera connection (Phase 21.6.2)
enum CameraRecoveryMode {
  /// No connection recovery active or needed (idle/healthy)
  idle,

  /// Recovery timer scheduled; waiting for next bounded retry interval
  scheduled,

  /// Active reconnection/reconciliation request currently in-flight
  reconnecting,

  /// Connection successfully recovered and reconciled
  recovered,

  /// Retry suspended because application is backgrounded without an active foreground task
  suspendedByLifecycle,

  /// Authentication token expired or credentials invalid; user login required
  authenticationRequired,

  /// Waiting state after repeated transient failures before next interval
  waitingNextInterval;

  bool get isScheduled => this == scheduled;
  bool get isReconnecting => this == reconnecting;
  bool get isRecovered => this == recovered;
  bool get isSuspended => this == suspendedByLifecycle;
  bool get isAuthRequired => this == authenticationRequired;
  bool get isWaiting => this == waitingNextInterval;
}

/// Immutable, decoupled multi-dimensional Camera connection status model
class CameraConnectionStatusModel {
  /// Local Camera2 hardware capture state
  final LocalCaptureState localCapture;

  /// Device and Camera registration state with ZdexCloud backend
  final DeviceRegistrationState registration;

  /// WebSocket signaling connection state
  final SignalingConnectionState signaling;

  /// Remote media transport capability and certification gate
  final RemoteMediaTransportState mediaTransport;

  /// Internal Phase 22 media certification token (null in all pre-Phase-22 production code)
  final Phase22CertificationToken? mediaCertificationToken;

  /// Authoritative backend-reported status for this camera instance
  final BackendCameraStatus backendStatus;

  /// Raw backend status string (e.g., 'OFFLINE', 'ONLINE', 'STREAMING', 'ERROR')
  final String? backendRawStatus;

  /// Raw backend endpoint status string (e.g., 'INACTIVE', 'READY', 'CONNECTED')
  final String? backendEndpointStatus;

  /// Authoritative active viewer count reported by backend (null if unavailable or unqueried)
  final int? activeViewerCount;

  /// Authoritative boolean indicator whether camera has active streaming sessions
  final bool? hasActiveSessions;

  /// Local timestamp when status was last successfully reconciled with backend
  final DateTime? lastReconciledAt;

  /// Backend timestamp when camera was last seen by the heartbeat system
  final DateTime? backendLastSeenAt;

  /// Backend timestamp when camera lifecycle was started
  final DateTime? backendStartedAt;

  /// Backend timestamp when camera lifecycle was stopped
  final DateTime? backendStoppedAt;

  /// Backend timestamp when camera status record was last updated
  final DateTime? backendUpdatedAt;

  /// Human-readable reconciliation or network error message (sanitized, zero secrets)
  final String? reconciliationError;

  /// Whether an asynchronous status reconciliation request is currently in flight
  final bool isReconciling;

  /// Monotonically increasing generation number protecting against stale async updates
  final int generation;

  /// Whether the backend considers the camera heartbeat stale
  final bool isHeartbeatStale;

  /// Backend heartbeat timeout threshold in milliseconds (default 30,000 ms)
  final int heartbeatTimeoutMs;

  /// Recovery mode and lifecycle schedule state (Phase 21.6.2)
  final CameraRecoveryMode recoveryMode;

  /// Current retry attempt counter (reset upon successful recovery)
  final int retryAttempt;

  /// Scheduled timestamp for next retry attempt (null if not scheduled)
  final DateTime? nextRetryAt;

  /// Typed classification of the last failure encountered
  final CameraConnectionFailureType? lastFailureType;

  /// Human-readable error message explaining the last failure
  final String? recoveryErrorMessage;

  /// Whether Flutter application is currently in a background lifecycle state (Phase 21.6.2.1)
  final bool isAppBackgrounded;

  const CameraConnectionStatusModel({
    this.localCapture = LocalCaptureState.stopped,
    this.registration = DeviceRegistrationState.unregistered,
    this.signaling = SignalingConnectionState.disconnected,
    this.mediaTransport = RemoteMediaTransportState.notCertified,
    this.backendStatus = BackendCameraStatus.unknown,
    this.backendRawStatus,
    this.backendEndpointStatus,
    this.activeViewerCount,
    this.hasActiveSessions,
    this.lastReconciledAt,
    this.backendLastSeenAt,
    this.backendStartedAt,
    this.backendStoppedAt,
    this.backendUpdatedAt,
    this.reconciliationError,
    this.isReconciling = false,
    this.generation = 0,
    this.isHeartbeatStale = false,
    this.heartbeatTimeoutMs = 30000,
    this.recoveryMode = CameraRecoveryMode.idle,
    this.retryAttempt = 0,
    this.nextRetryAt,
    this.lastFailureType,
    this.recoveryErrorMessage,
    this.isAppBackgrounded = false,
  }) : mediaCertificationToken = null;

  /// Initial unconfigured status model
  const CameraConnectionStatusModel.unconfigured()
      : localCapture = LocalCaptureState.stopped,
        registration = DeviceRegistrationState.unregistered,
        signaling = SignalingConnectionState.disconnected,
        mediaTransport = RemoteMediaTransportState.notCertified,
        mediaCertificationToken = null,
        backendStatus = BackendCameraStatus.unknown,
        backendRawStatus = null,
        backendEndpointStatus = null,
        activeViewerCount = null,
        hasActiveSessions = null,
        lastReconciledAt = null,
        backendLastSeenAt = null,
        backendStartedAt = null,
        backendStoppedAt = null,
        backendUpdatedAt = null,
        reconciliationError = null,
        isReconciling = false,
        generation = 0,
        isHeartbeatStale = false,
        heartbeatTimeoutMs = 30000,
        recoveryMode = CameraRecoveryMode.idle,
        retryAttempt = 0,
        nextRetryAt = null,
        lastFailureType = null,
        recoveryErrorMessage = null,
        isAppBackgrounded = false;

  /// Whether local Camera2 hardware capture is actively running
  bool get isLocallyCapturing => localCapture.isCapturing;

  /// Whether remote media transport has been verified and certified.
  ///
  /// FAIL-CLOSED PHASE 22 GATE (Phase 21.6.1.1.2):
  /// Evaluates through [Phase22MediaTransportGate.isCertified].
  ///
  /// In Pre-Phase 22, this is GUARANTEED to return false in all production code paths.
  /// Setting [mediaTransport] to [RemoteMediaTransportState.connected] alone does NOT
  /// grant certification. An authorized [Phase22CertificationToken] is strictly required.
  bool get isMediaTransportCertified => Phase22MediaTransportGate.isCertified(
        transportState: mediaTransport,
        token: mediaCertificationToken,
      );

  /// Whether remote viewing is actively available to external clients.
  ///
  /// FIVE MANDATORY PRECONDITIONS (Phase 21.6.1.1.2):
  /// 1. Explicit Phase 22 media certification ([isMediaTransportCertified]).
  /// 2. Active signaling socket connection ([signaling == SignalingConnectionState.connected]).
  /// 3. Authoritative backend-confirmed STREAMING status ([backendStatus == BackendCameraStatus.streaming]).
  /// 4. Local Camera2 hardware capture is actively running ([isLocallyCapturing]).
  /// 5. Camera registration with ZdexCloud backend is verified ([registration.isRegistered]).
  ///
  /// If ANY of these 5 conditions is false, remote viewing availability evaluates to false:
  /// - A stopped, starting, or failed Camera2 capture pipeline immediately prevents remote viewing.
  /// - A disconnected or reconnecting signaling socket prevents remote viewing.
  /// - An unconfirmed, offline, or stale backend status prevents remote viewing.
  /// - Pre-Phase-22 media transport uncertified state unconditionally prevents remote viewing.
  /// - Unregistered device state prevents remote viewing.
  bool get isRemoteViewingAvailable =>
      isMediaTransportCertified &&
      signaling == SignalingConnectionState.connected &&
      backendStatus == BackendCameraStatus.streaming &&
      isLocallyCapturing &&
      registration.isRegistered;

  /// Whether the status was confirmed by a recent backend query
  bool get isBackendConfirmed => backendStatus.isConfirmed;

  /// Whether the displayed status is stale (network error during refresh or heartbeat timeout)
  bool get isStale => backendStatus == BackendCameraStatus.stale || isHeartbeatStale;

  /// Whether backend reports camera as online or streaming
  bool get isOnline => backendStatus.isOnline;

  /// Human-readable label for local capture status
  String get localCaptureLabel {
    switch (localCapture) {
      case LocalCaptureState.stopped:
        return 'STOPPED';
      case LocalCaptureState.starting:
        return 'STARTING...';
      case LocalCaptureState.capturing:
        return 'CAPTURING';
      case LocalCaptureState.degraded:
        return 'DEGRADED';
      case LocalCaptureState.error:
        return 'ERROR';
    }
  }

  /// Human-readable label for backend status
  String get backendStatusLabel {
    switch (backendStatus) {
      case BackendCameraStatus.unknown:
        return 'UNKNOWN';
      case BackendCameraStatus.offline:
        return 'OFFLINE';
      case BackendCameraStatus.connecting:
        return 'CONNECTING';
      case BackendCameraStatus.online:
        return 'ONLINE';
      case BackendCameraStatus.streaming:
        return 'STREAMING';
      case BackendCameraStatus.reconnecting:
        return 'RECONNECTING';
      case BackendCameraStatus.error:
        return 'BACKEND ERROR';
      case BackendCameraStatus.stale:
        return 'STALE (RETRYING)';
      case BackendCameraStatus.notFound:
        return 'RESOURCE NOT FOUND (404)';
    }
  }

  /// Human-readable label for signaling connection
  String get signalingLabel {
    switch (signaling) {
      case SignalingConnectionState.disconnected:
        return 'DISCONNECTED';
      case SignalingConnectionState.connecting:
        return 'CONNECTING';
      case SignalingConnectionState.authenticating:
        return 'AUTHENTICATING';
      case SignalingConnectionState.connected:
        return 'CONNECTED';
      case SignalingConnectionState.reconnecting:
        return 'RECONNECTING';
      case SignalingConnectionState.error:
        return 'SIGNALING ERROR';
    }
  }

  /// Human-readable label for media transport gate
  String get mediaTransportLabel {
    if (!isMediaTransportCertified) {
      return 'NOT CERTIFIED (PHASE 22)';
    }
    switch (mediaTransport) {
      case RemoteMediaTransportState.notCertified:
        return 'NOT CERTIFIED (PHASE 22)';
      case RemoteMediaTransportState.negotiating:
        return 'NEGOTIATING';
      case RemoteMediaTransportState.connected:
        return 'CERTIFIED';
      case RemoteMediaTransportState.failed:
        return 'FAILED';
    }
  }

  /// Composite summary badge label reflecting the honest overall state.
  /// Enforces Phase 21.6.1.1.2 media transport gate, local capture invariant, and Phase 21.6.2 recovery states.
  String get compositeSummaryLabel {
    if (registration == DeviceRegistrationState.unregistered) {
      return 'NOT CONFIGURED';
    }
    if (isAuthRequired) {
      return 'AUTH REQUIRED';
    }
    if (localCapture == LocalCaptureState.error || backendStatus == BackendCameraStatus.error) {
      return 'ERROR';
    }
    if (isLocallyCapturing && isAppBackgrounded) {
      return 'CAPTURE CONTINUES';
    }
    if (isLocallyCapturing && !isRemoteViewingAvailable) {
      return 'LOCAL PREVIEW ONLY';
    }
    if (recoveryMode == CameraRecoveryMode.reconnecting) {
      return 'RECONNECTING...';
    }
    if (recoveryMode == CameraRecoveryMode.scheduled) {
      return 'RETRY SCHEDULED';
    }
    if (recoveryMode == CameraRecoveryMode.suspendedByLifecycle) {
      return 'RECOVERY SUSPENDED';
    }
    if (backendStatus == BackendCameraStatus.streaming && !isMediaTransportCertified) {
      return 'MEDIA TRANSPORT NOT CERTIFIED';
    }
    if (isRemoteViewingAvailable) {
      return 'LIVE STREAMING';
    }
    if (backendStatus == BackendCameraStatus.streaming && !isLocallyCapturing) {
      return 'LOCAL CAPTURE STOPPED';
    }
    if (isStale) {
      return 'STATUS STALE';
    }
    if (backendStatus == BackendCameraStatus.notFound) {
      return 'RESOURCE NOT FOUND (404)';
    }
    if (backendStatus == BackendCameraStatus.online) {
      return 'ONLINE (STANDBY)';
    }
    if (backendStatus == BackendCameraStatus.offline) {
      return 'OFFLINE';
    }
    return backendStatusLabel;
  }

  /// Formatted viewer count string with honest telemetry fallback.
  /// Never fabricates zero if telemetry is missing, and explicitly denotes Phase 22 transport gate.
  String get displayViewerCount {
    if (!isMediaTransportCertified) {
      return 'Media Transport Not Certified (Phase 22)';
    }
    if (activeViewerCount == null) {
      return 'Telemetry Unavailable';
    }
    if (isStale) {
      return '$activeViewerCount Viewers (Cached)';
    }
    return '$activeViewerCount Active ${activeViewerCount == 1 ? "Viewer" : "Viewers"}';
  }

  /// Formatted session status string reflecting backend boolean [hasActiveSessions].
  String get displaySessionStatus {
    if (hasActiveSessions == null) {
      return 'Session Status Unavailable';
    }
    if (hasActiveSessions == true) {
      return 'Active Session (Remote Transport Standby)';
    }
    return 'No Active Sessions';
  }

  /// Whether a connection recovery/reconciliation attempt is scheduled
  bool get isRecoveryScheduled => recoveryMode == CameraRecoveryMode.scheduled;

  /// Whether user authentication is required to recover connection
  bool get isAuthRequired =>
      recoveryMode == CameraRecoveryMode.authenticationRequired ||
      (lastFailureType != null && lastFailureType!.requiresAuthentication);

  /// Whether connection is currently actively reconnecting
  bool get isReconnecting =>
      recoveryMode == CameraRecoveryMode.reconnecting ||
      signaling.isReconnecting;

  /// Whether native Camera2 capture continues running in background while Dart status sync is not guaranteed
  bool get isBackgroundSyncNotGuaranteed => isAppBackgrounded && isLocallyCapturing;

  /// Human-readable label for recovery state
  String get displayRecoveryStatus {
    if (isAuthRequired) {
      return 'Authentication Required';
    }
    if (isBackgroundSyncNotGuaranteed) {
      return 'Capture active • Background status sync not guaranteed';
    }
    switch (recoveryMode) {
      case CameraRecoveryMode.idle:
        return 'Idle';
      case CameraRecoveryMode.scheduled:
        if (nextRetryAt != null) {
          final remaining = nextRetryAt!.difference(DateTime.now()).inSeconds;
          return remaining > 0
              ? 'Retry in ${remaining}s (Attempt $retryAttempt)'
              : 'Retrying now (Attempt $retryAttempt)';
        }
        return 'Retry Scheduled (Attempt $retryAttempt)';
      case CameraRecoveryMode.reconnecting:
        return 'Reconnecting...';
      case CameraRecoveryMode.recovered:
        return 'Connection Recovered';
      case CameraRecoveryMode.suspendedByLifecycle:
        return 'Recovery Suspended (App Backgrounded)';
      case CameraRecoveryMode.authenticationRequired:
        return 'Authentication Required';
      case CameraRecoveryMode.waitingNextInterval:
        return 'Waiting next interval (Attempt $retryAttempt)';
    }
  }

  /// Formatted countdown label until next scheduled retry
  String? get displayNextRetryCountdown {
    if (nextRetryAt == null) return null;
    final remaining = nextRetryAt!.difference(DateTime.now()).inSeconds;
    if (remaining <= 0) return 'now';
    return '${remaining}s';
  }

  CameraConnectionStatusModel copyWith({
    LocalCaptureState? localCapture,
    DeviceRegistrationState? registration,
    SignalingConnectionState? signaling,
    RemoteMediaTransportState? mediaTransport,
    BackendCameraStatus? backendStatus,
    String? backendRawStatus,
    bool clearBackendRawStatus = false,
    String? backendEndpointStatus,
    bool clearBackendEndpointStatus = false,
    int? activeViewerCount,
    bool clearActiveViewerCount = false,
    bool? hasActiveSessions,
    bool clearHasActiveSessions = false,
    DateTime? lastReconciledAt,
    bool clearLastReconciledAt = false,
    DateTime? backendLastSeenAt,
    bool clearBackendLastSeenAt = false,
    DateTime? backendStartedAt,
    bool clearBackendStartedAt = false,
    DateTime? backendStoppedAt,
    bool clearBackendStoppedAt = false,
    DateTime? backendUpdatedAt,
    bool clearBackendUpdatedAt = false,
    String? reconciliationError,
    bool clearReconciliationError = false,
    bool? isReconciling,
    int? generation,
    bool? isHeartbeatStale,
    int? heartbeatTimeoutMs,
    CameraRecoveryMode? recoveryMode,
    int? retryAttempt,
    DateTime? nextRetryAt,
    bool clearNextRetryAt = false,
    CameraConnectionFailureType? lastFailureType,
    bool clearLastFailureType = false,
    String? recoveryErrorMessage,
    bool clearRecoveryErrorMessage = false,
    bool? isAppBackgrounded,
  }) {
    return CameraConnectionStatusModel(
      localCapture: localCapture ?? this.localCapture,
      registration: registration ?? this.registration,
      signaling: signaling ?? this.signaling,
      mediaTransport: mediaTransport ?? this.mediaTransport,
      backendStatus: backendStatus ?? this.backendStatus,
      backendRawStatus: clearBackendRawStatus
          ? null
          : (backendRawStatus ?? this.backendRawStatus),
      backendEndpointStatus: clearBackendEndpointStatus
          ? null
          : (backendEndpointStatus ?? this.backendEndpointStatus),
      activeViewerCount: clearActiveViewerCount
          ? null
          : (activeViewerCount ?? this.activeViewerCount),
      hasActiveSessions: clearHasActiveSessions
          ? null
          : (hasActiveSessions ?? this.hasActiveSessions),
      lastReconciledAt: clearLastReconciledAt
          ? null
          : (lastReconciledAt ?? this.lastReconciledAt),
      backendLastSeenAt: clearBackendLastSeenAt
          ? null
          : (backendLastSeenAt ?? this.backendLastSeenAt),
      backendStartedAt: clearBackendStartedAt
          ? null
          : (backendStartedAt ?? this.backendStartedAt),
      backendStoppedAt: clearBackendStoppedAt
          ? null
          : (backendStoppedAt ?? this.backendStoppedAt),
      backendUpdatedAt: clearBackendUpdatedAt
          ? null
          : (backendUpdatedAt ?? this.backendUpdatedAt),
      reconciliationError: clearReconciliationError
          ? null
          : (reconciliationError ?? this.reconciliationError),
      isReconciling: isReconciling ?? this.isReconciling,
      generation: generation ?? this.generation,
      isHeartbeatStale: isHeartbeatStale ?? this.isHeartbeatStale,
      heartbeatTimeoutMs: heartbeatTimeoutMs ?? this.heartbeatTimeoutMs,
      recoveryMode: recoveryMode ?? this.recoveryMode,
      retryAttempt: retryAttempt ?? this.retryAttempt,
      nextRetryAt: clearNextRetryAt ? null : (nextRetryAt ?? this.nextRetryAt),
      lastFailureType: clearLastFailureType
          ? null
          : (lastFailureType ?? this.lastFailureType),
      recoveryErrorMessage: clearRecoveryErrorMessage
          ? null
          : (recoveryErrorMessage ?? this.recoveryErrorMessage),
      isAppBackgrounded: isAppBackgrounded ?? this.isAppBackgrounded,
    );
  }

  @override
  bool operator ==(Object other) =>
      identical(this, other) ||
      other is CameraConnectionStatusModel &&
          runtimeType == other.runtimeType &&
          localCapture == other.localCapture &&
          registration == other.registration &&
          signaling == other.signaling &&
          mediaTransport == other.mediaTransport &&
          mediaCertificationToken == other.mediaCertificationToken &&
          backendStatus == other.backendStatus &&
          backendRawStatus == other.backendRawStatus &&
          backendEndpointStatus == other.backendEndpointStatus &&
          activeViewerCount == other.activeViewerCount &&
          hasActiveSessions == other.hasActiveSessions &&
          lastReconciledAt == other.lastReconciledAt &&
          backendLastSeenAt == other.backendLastSeenAt &&
          backendStartedAt == other.backendStartedAt &&
          backendStoppedAt == other.backendStoppedAt &&
          backendUpdatedAt == other.backendUpdatedAt &&
          reconciliationError == other.reconciliationError &&
          isReconciling == other.isReconciling &&
          generation == other.generation &&
          isHeartbeatStale == other.isHeartbeatStale &&
          heartbeatTimeoutMs == other.heartbeatTimeoutMs &&
          recoveryMode == other.recoveryMode &&
          retryAttempt == other.retryAttempt &&
          nextRetryAt == other.nextRetryAt &&
          lastFailureType == other.lastFailureType &&
          recoveryErrorMessage == other.recoveryErrorMessage &&
          isAppBackgrounded == other.isAppBackgrounded;

  @override
  int get hashCode => Object.hashAll([
        localCapture,
        registration,
        signaling,
        mediaTransport,
        mediaCertificationToken,
        backendStatus,
        backendRawStatus,
        backendEndpointStatus,
        activeViewerCount,
        hasActiveSessions,
        lastReconciledAt,
        backendLastSeenAt,
        backendStartedAt,
        backendStoppedAt,
        backendUpdatedAt,
        reconciliationError,
        isReconciling,
        generation,
        isHeartbeatStale,
        heartbeatTimeoutMs,
        recoveryMode,
        retryAttempt,
        nextRetryAt,
        lastFailureType,
        recoveryErrorMessage,
        isAppBackgrounded,
      ]);
}
