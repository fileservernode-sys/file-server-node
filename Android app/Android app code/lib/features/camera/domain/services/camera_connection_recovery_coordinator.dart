import 'dart:async';
import 'dart:math';
import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import '../../../../core/utils/logger.dart';
import '../entities/camera_connection_status.dart';

/// Callback invoked when recovery coordinator updates state
typedef OnRecoveryStateChanged = void Function(
  CameraRecoveryMode mode,
  int attempt,
  DateTime? nextRetryAt,
  CameraConnectionFailureType? failureType,
  String? errorMessage,
  bool isAppBackgrounded,
);

/// Callback signature for executing asynchronous status reconciliation
typedef ReconciliationExecutor = Future<void> Function({
  required String sessionToken,
  required String cameraId,
  required int generation,
});

/// Callback signature for executing asynchronous signaling reconnection
typedef SignalingReconnectExecutor = Future<void> Function({
  required int generation,
});

/// Immutable ownership token for in-flight recovery operations (Phase 21.6.2.2).
///
/// Encapsulates:
/// 1. Generation number at time of invocation.
/// 2. Active User ID binding.
/// 3. Active Camera ID binding.
/// 4. Monotonic operation sequence counter.
@immutable
class RecoveryOperationToken {
  final int generation;
  final String? userId;
  final String? cameraId;
  final int sequenceId;

  const RecoveryOperationToken({
    required this.generation,
    required this.userId,
    required this.cameraId,
    required this.sequenceId,
  });

  /// Checks whether this token matches the active coordinator context
  bool matches({
    required int activeGeneration,
    required String? activeUserId,
    required String? activeCameraId,
  }) {
    return generation == activeGeneration &&
        userId == activeUserId &&
        cameraId == activeCameraId;
  }

  @override
  bool operator ==(Object other) =>
      identical(this, other) ||
      other is RecoveryOperationToken &&
          runtimeType == other.runtimeType &&
          generation == other.generation &&
          userId == other.userId &&
          cameraId == other.cameraId &&
          sequenceId == other.sequenceId;

  @override
  int get hashCode => Object.hash(generation, userId, cameraId, sequenceId);

  @override
  String toString() =>
      'RecoveryOperationToken(gen: $generation, user: $userId, cam: $cameraId, seq: $sequenceId)';
}

/// Exponential Backoff Policy for transient Camera connection and reconciliation failures (Phase 21.6.2 / 21.6.2.1)
///
/// BACKOFF ALGORITHM & JITTER FORMULA:
/// 1. Safe attempt index: `safeAttempt = min(attempt, 30)` (prevents integer/floating-point overflow)
/// 2. Raw exponential delay: `rawSeconds = initialDelay * (multiplier ^ (safeAttempt - 1))`
/// 3. Bounded base delay: `boundedBase = min(rawSeconds, maxDelay)`
/// 4. Positive uniform jitter: `jitter = boundedBase * jitterFactor * Random().nextDouble()`
/// 5. Strict ceiling enforcement: `finalDelay = min(boundedBase + jitter, maxDelay)`
///
/// STRICT MAXIMUM DELAY GUARANTEE (Phase 21.6.2.1):
/// The final delay is strictly capped by [maxDelay] AFTER jitter calculation:
/// `totalDelay <= maxDelay` is guaranteed under all combinations of attempt, jitter, and random inputs.
/// With default configuration (maxDelay = 30s), the final delay NEVER exceeds 30,000 ms.
///
/// RATIONALE FOR DEFAULT VALUES:
/// - [initialDelay] = 1,000 ms (1 second): Fast initial recovery for brief packet loss or AP roaming.
/// - [multiplier] = 2.0: Standard binary exponential backoff to quickly back off during sustained outages.
/// - [maxDelay] = 30,000 ms (30 seconds): Aligned with ZdexCloud backend 30s heartbeat timeout threshold.
///   Ensures retry occurs frequently enough to reconcile fresh backend state without flooding server.
/// - [jitterFactor] = 0.25 (25%): Uniform positive randomization to decorrelate concurrent client reconnections
///   and prevent synchronized reconnect thundering herds against the backend.
class CameraBackoffPolicy {
  final Duration initialDelay;
  final double multiplier;
  final Duration maxDelay;
  final double jitterFactor;

  const CameraBackoffPolicy({
    this.initialDelay = const Duration(seconds: 1),
    this.multiplier = 2.0,
    this.maxDelay = const Duration(seconds: 30),
    this.jitterFactor = 0.25,
  })  : assert(multiplier >= 1.0, 'Multiplier must be at least 1.0'),
        assert(jitterFactor >= 0.0 && jitterFactor <= 1.0,
            'Jitter factor must be between 0.0 and 1.0');

  /// Calculates the next delay duration given a 1-based [attempt] count.
  ///
  /// STRICT FINAL DELAY CAP & OVERFLOW SAFETY (Phase 21.6.2.1):
  /// 1. Bounded attempt index: [safeAttempt = min(attempt, 30)] prevents double/int overflow.
  /// 2. Raw exponential delay: [rawSeconds = initialDelay * (multiplier ^ (safeAttempt - 1))].
  /// 3. Bounded base: [boundedBase = min(rawSeconds, maxSeconds)].
  /// 4. Jitter calculation: [jitterSeconds = boundedBase * jitterFactor * rnd.nextDouble()].
  /// 5. Strict ceiling: The final jittered delay is strictly capped:
  ///    [finalSeconds = max(0.0, min(boundedBase + jitterSeconds, maxSeconds))].
  ///    This GUARANTEES that [totalDelay <= maxDelay] holds under all conditions.
  Duration calculateDelay(int attempt, {Random? random}) {
    final double maxSeconds = maxDelay.inMilliseconds / 1000.0;
    if (attempt <= 0) {
      final double initialSec = initialDelay.inMilliseconds / 1000.0;
      final double safeInitial = max(0.0, min(initialSec, maxSeconds));
      return Duration(milliseconds: (safeInitial * 1000.0).round());
    }

    // Guard against floating-point overflow or infinity on very large attempts
    final int safeAttempt = min(attempt, 30);
    final double rawSeconds =
        (initialDelay.inMilliseconds / 1000.0) * pow(multiplier, safeAttempt - 1);
    final double boundedBaseSeconds = min(rawSeconds, maxSeconds);

    final rnd = random ?? Random();
    final double jitterSeconds =
        boundedBaseSeconds * jitterFactor * rnd.nextDouble();
    final double rawTotalSeconds = boundedBaseSeconds + jitterSeconds;

    // Strict invariant (Phase 21.6.2.1): enforce totalDelay <= maxDelay after jitter calculation
    final double finalSeconds = max(0.0, min(rawTotalSeconds, maxSeconds));

    return Duration(milliseconds: (finalSeconds * 1000.0).round());
  }
}

/// Authoritative Coordinator for Camera Connection Recovery & Reconciliation Retries (Phase 21.6.2 / 21.6.2.1 / 21.6.2.2)
///
/// RESPONSIBILITIES:
/// 1. Coordinates backend status reconciliation retries under bounded exponential backoff with strict cap.
/// 2. Maintains a strictly single active retry schedule timer per registration/session generation.
/// 3. Enforces single-flight concurrency lock: at most one reconciliation request in-flight per context.
/// 4. Protects against stale responses via monotonic generation, account/camera identity fencing, and
///    generation-scoped ownership tokens (Phase 21.6.2.2).
/// 5. Integrates with Flutter/Android app lifecycle: suspends automated retries when app is backgrounded
///    without an active foreground capture service, and resumes upon foreground transition.
/// 6. Truthfully reports signaling recovery integration: WebSocket signaling is deferred to Phase 22,
///    so signaling reconnection is marked not integrated and never fabricates false success.
/// 7. Preserves zero interference with ZdexCloud Storage engines, gateways, or credentials.
class CameraConnectionRecoveryCoordinator {
  final CameraBackoffPolicy backoffPolicy;
  final Random? _random;

  Timer? _retryTimer;
  int _attempt = 0;
  DateTime? _nextRetryAt;
  CameraRecoveryMode _currentMode = CameraRecoveryMode.idle;
  CameraConnectionFailureType? _lastFailureType;
  String? _lastErrorMessage;

  // Identity and Generation Fencing
  String? _activeUserId;
  String? _activeCameraId;
  int _activeGeneration = 0;

  // Generation-Scoped Operation Ownership Tokens (Phase 21.6.2.2)
  int _operationSequence = 0;
  RecoveryOperationToken? _activeReconciliationToken;
  RecoveryOperationToken? _activeSignalingToken;
  bool _isDisposed = false;

  // App and Platform Lifecycle
  AppLifecycleState _lifecycleState = AppLifecycleState.resumed;
  bool _isLocallyCapturing = false;

  // Registered Callbacks
  OnRecoveryStateChanged? _onStateChanged;
  ReconciliationExecutor? _reconcileExecutor;
  SignalingReconnectExecutor? _signalingExecutor;
  String? _cachedSessionToken;

  CameraConnectionRecoveryCoordinator({
    CameraBackoffPolicy? backoffPolicy,
    Random? random,
  })  : backoffPolicy = backoffPolicy ?? const CameraBackoffPolicy(),
        _random = random;

  /// Whether coordinator has been permanently disposed
  bool get isDisposed => _isDisposed;

  /// Active signaling operation token (for test inspection)
  RecoveryOperationToken? get activeSignalingToken => _activeSignalingToken;

  /// Active reconciliation operation token (for test inspection)
  RecoveryOperationToken? get activeReconciliationToken => _activeReconciliationToken;

  /// Current active recovery mode
  CameraRecoveryMode get currentMode => _currentMode;

  /// Current retry attempt counter
  int get currentAttempt => _attempt;

  /// Scheduled next retry timestamp (null if none active)
  DateTime? get nextRetryAt => _nextRetryAt;

  /// Active coordinator generation
  int get activeGeneration => _activeGeneration;

  /// Active bound Camera ID
  String? get activeCameraId => _activeCameraId;

  /// Active bound User ID
  String? get activeUserId => _activeUserId;

  /// Whether a retry timer is actively running
  bool get isScheduled => _retryTimer != null && _retryTimer!.isActive;

  /// Whether an asynchronous status reconciliation request is currently in flight for active context
  bool get isReconciliationInFlight =>
      !_isDisposed &&
      _activeReconciliationToken != null &&
      _activeReconciliationToken!.matches(
        activeGeneration: _activeGeneration,
        activeUserId: _activeUserId,
        activeCameraId: _activeCameraId,
      );

  /// Whether a signaling reconnection attempt is currently in flight for active context
  bool get isSignalingReconnectInFlight =>
      !_isDisposed &&
      _activeSignalingToken != null &&
      _activeSignalingToken!.matches(
        activeGeneration: _activeGeneration,
        activeUserId: _activeUserId,
        activeCameraId: _activeCameraId,
      );

  /// Whether an operational signaling client executor is currently integrated (Phase 21.6.2.1)
  bool get isSignalingIntegrationAvailable => _signalingExecutor != null;

  /// Whether an operational backend status reconciliation executor is currently integrated
  bool get isReconciliationIntegrationAvailable => _reconcileExecutor != null;

  /// Whether Flutter application is currently in background lifecycle
  bool get isAppBackgrounded => _isAppBackgrounded;

  /// Whether native Camera2 capture continues running in background while Dart status sync is not guaranteed
  bool get isBackgroundSyncNotGuaranteed => _isAppBackgrounded && _isLocallyCapturing;

  /// Verifies if a signaling operation token still possesses authority to complete or mutate state
  bool _isSignalingAuthorized(RecoveryOperationToken token) {
    if (_isDisposed) return false;
    if (!identical(_activeSignalingToken, token)) return false;
    return token.matches(
      activeGeneration: _activeGeneration,
      activeUserId: _activeUserId,
      activeCameraId: _activeCameraId,
    );
  }

  /// Verifies if a reconciliation operation token still possesses authority to complete or mutate state
  bool _isReconciliationAuthorized(RecoveryOperationToken token) {
    if (_isDisposed) return false;
    if (!identical(_activeReconciliationToken, token)) return false;
    return token.matches(
      activeGeneration: _activeGeneration,
      activeUserId: _activeUserId,
      activeCameraId: _activeCameraId,
    );
  }

  /// Configures identity bindings, generation fencing, and executors.
  /// If [userId], [cameraId], or [generation] changes, obsolete retry work is immediately cancelled.
  void configure({
    required String? userId,
    required String? cameraId,
    required int generation,
    required bool isLocallyCapturing,
    String? sessionToken,
    OnRecoveryStateChanged? onStateChanged,
    ReconciliationExecutor? reconcileExecutor,
    SignalingReconnectExecutor? signalingExecutor,
  }) {
    if (_isDisposed) return;

    final bool identityChanged =
        _activeUserId != userId || _activeCameraId != cameraId;
    final bool generationChanged = _activeGeneration != generation;

    if (identityChanged || generationChanged) {
      AppLogger.info(
          '[CameraRecoveryCoordinator] Binding or generation changed (user: $userId vs $_activeUserId, camera: $cameraId vs $_activeCameraId, gen: $generation vs $_activeGeneration). Cancelling prior recovery.');
      cancelRecovery();
    }

    _activeUserId = userId;
    _activeCameraId = cameraId;
    _activeGeneration = generation;
    _isLocallyCapturing = isLocallyCapturing;
    if (sessionToken != null) {
      _cachedSessionToken = sessionToken;
    }
    if (onStateChanged != null) {
      _onStateChanged = onStateChanged;
    }
    if (reconcileExecutor != null) {
      _reconcileExecutor = reconcileExecutor;
    }
    if (signalingExecutor != null) {
      _signalingExecutor = signalingExecutor;
    }
  }

  /// Handles a connection or reconciliation failure and determines recovery action
  void handleFailure({
    required CameraConnectionFailureType failureType,
    required String? errorMessage,
    required String sessionToken,
    required String cameraId,
    required int generation,
  }) {
    if (_isDisposed) return;

    // Generation & Identity Fencing: ignore failures from obsolete generations or instances
    if (generation != _activeGeneration || cameraId != _activeCameraId) {
      AppLogger.warning(
          '[CameraRecoveryCoordinator] Discarding failure from obsolete generation ($generation vs $_activeGeneration) or camera ($cameraId vs $_activeCameraId).');
      return;
    }

    _cachedSessionToken = sessionToken;
    _lastFailureType = failureType;
    _lastErrorMessage = errorMessage;
    _cancelTimerOnly();

    // Check non-retryable failure conditions
    if (!failureType.isRetryable) {
      if (failureType.requiresAuthentication) {
        _currentMode = CameraRecoveryMode.authenticationRequired;
        AppLogger.warning(
            '[CameraRecoveryCoordinator] Authentication/Authorization failure. Recovery suspended pending credential renewal.');
      } else {
        _currentMode = CameraRecoveryMode.idle;
        AppLogger.warning(
            '[CameraRecoveryCoordinator] Non-retryable failure: ${failureType.name}. Recovery stopped.');
      }
      _notifyStateChanged();
      return;
    }

    // Lifecycle Invariant: If app is backgrounded and NO native foreground capture service owns the work,
    // suspend automated retries to prevent battery drain and respect Android background policies.
    if (_isAppBackgrounded && !_isLocallyCapturing) {
      _currentMode = CameraRecoveryMode.suspendedByLifecycle;
      AppLogger.info(
          '[CameraRecoveryCoordinator] App backgrounded without active foreground capture. Recovery suspended.');
      _notifyStateChanged();
      return;
    }

    // Retryable failure: calculate bounded exponential backoff
    _attempt++;
    final delay = backoffPolicy.calculateDelay(_attempt, random: _random);
    _nextRetryAt = DateTime.now().add(delay);
    _currentMode = CameraRecoveryMode.scheduled;

    AppLogger.info(
        '[CameraRecoveryCoordinator] Scheduling retry attempt $_attempt in ${delay.inMilliseconds}ms for camera $cameraId (gen: $generation). Reason: ${failureType.displayLabel}');
    _notifyStateChanged();

    _retryTimer = Timer(delay, () => _executeScheduledRetry(generation: generation));
  }

  /// Internal handler when retry timer fires
  Future<void> _executeScheduledRetry({required int generation}) async {
    if (_isDisposed) return;

    // Generation & Concurrency Guards
    if (generation != _activeGeneration || _activeCameraId == null) {
      AppLogger.warning(
          '[CameraRecoveryCoordinator] Timer fired for obsolete generation ($generation vs $_activeGeneration). Aborting.');
      return;
    }

    if (isReconciliationInFlight) {
      AppLogger.warning(
          '[CameraRecoveryCoordinator] Reconciliation request already in flight for generation $generation. Skipping duplicate trigger.');
      return;
    }

    if (_isAppBackgrounded && !_isLocallyCapturing) {
      _currentMode = CameraRecoveryMode.suspendedByLifecycle;
      _cancelTimerOnly();
      _notifyStateChanged();
      return;
    }

    final token = _cachedSessionToken;
    final camId = _activeCameraId;
    final uId = _activeUserId;
    if (token == null || token.isEmpty || camId == null || camId.isEmpty) {
      _currentMode = CameraRecoveryMode.authenticationRequired;
      _notifyStateChanged();
      return;
    }

    // Capture ownership token for this reconciliation operation (Phase 21.6.2.2)
    final opToken = RecoveryOperationToken(
      generation: generation,
      userId: uId,
      cameraId: camId,
      sequenceId: ++_operationSequence,
    );
    _activeReconciliationToken = opToken;
    _currentMode = CameraRecoveryMode.reconnecting;
    _notifyStateChanged();

    try {
      if (_reconcileExecutor != null) {
        await _reconcileExecutor!(
          sessionToken: token,
          cameraId: camId,
          generation: generation,
        );
      }
    } catch (e) {
      AppLogger.error(
          '[CameraRecoveryCoordinator] Uncaught error during reconciliation execution: $e');

      // Verify authorization before processing failure (Phase 21.6.2.2)
      if (_isReconciliationAuthorized(opToken)) {
        handleFailure(
          failureType: CameraConnectionFailureType.networkUnavailable,
          errorMessage: e.toString(),
          sessionToken: token,
          cameraId: camId,
          generation: generation,
        );
      } else {
        AppLogger.warning(
            '[CameraRecoveryCoordinator] Stale reconciliation failure from superseded operation $opToken discarded.');
      }
    } finally {
      // Clear in-flight token ONLY if this completing operation still owns it
      if (identical(_activeReconciliationToken, opToken)) {
        _activeReconciliationToken = null;
      }
    }
  }

  /// Coordinates signaling reconnection with generation-scoped ownership (Phase 21.6.2.2).
  ///
  /// TRUTHFUL INTEGRATION INVARIANT (Phase 21.6.2.1):
  /// Returns `true` only if an integrated signaling executor physically ran and succeeded,
  /// or `false` if rejected due to obsolete generation, concurrency lock, or missing integration.
  /// Never fabricates a successful signaling reconnection when no operational client is connected.
  Future<bool> coordinateSignalingReconnection({required int generation}) async {
    if (_isDisposed) {
      AppLogger.warning(
          '[CameraRecoveryCoordinator] Signaling reconnect rejected: coordinator is disposed.');
      return false;
    }

    if (generation != _activeGeneration) {
      AppLogger.warning(
          '[CameraRecoveryCoordinator] Signaling reconnect rejected for obsolete generation ($generation vs $_activeGeneration).');
      return false;
    }

    if (!isSignalingIntegrationAvailable) {
      AppLogger.info(
          '[CameraRecoveryCoordinator] Signaling client integration deferred to Phase 22; signaling executor not connected.');
      return false;
    }

    if (isSignalingReconnectInFlight) {
      AppLogger.warning(
          '[CameraRecoveryCoordinator] Signaling reconnection attempt already active. Skipping duplicate.');
      return false;
    }

    // Capture ownership token for this signaling operation (Phase 21.6.2.2)
    final opToken = RecoveryOperationToken(
      generation: generation,
      userId: _activeUserId,
      cameraId: _activeCameraId,
      sequenceId: ++_operationSequence,
    );
    _activeSignalingToken = opToken;

    try {
      await _signalingExecutor!(generation: generation);

      // Verify authorization before publishing success/state (Phase 21.6.2.2)
      if (!_isSignalingAuthorized(opToken)) {
        AppLogger.warning(
            '[CameraRecoveryCoordinator] Signaling completion arrived from superseded operation $opToken. Discarding result.');
        return false;
      }

      return true;
    } catch (e) {
      AppLogger.error(
          '[CameraRecoveryCoordinator] Error during signaling reconnection: $e');

      // Verify authorization before processing failure (Phase 21.6.2.2)
      if (!_isSignalingAuthorized(opToken)) {
        AppLogger.warning(
            '[CameraRecoveryCoordinator] Signaling error arrived from superseded operation $opToken. Discarding error.');
        return false;
      }

      return false;
    } finally {
      // Clear in-flight token ONLY if this completing operation still owns it (Phase 21.6.2.2)
      if (identical(_activeSignalingToken, opToken)) {
        _activeSignalingToken = null;
      }
    }
  }

  /// Called upon a genuinely successful connection / reconciliation event
  void handleSuccess({required int generation, String? cameraId}) {
    if (_isDisposed) return;

    if (generation != _activeGeneration ||
        (cameraId != null && cameraId != _activeCameraId)) {
      AppLogger.warning(
          '[CameraRecoveryCoordinator] Discarding success callback from obsolete generation ($generation vs $_activeGeneration) or camera ($cameraId vs $_activeCameraId).');
      return;
    }

    _cancelTimerOnly();
    _attempt = 0;
    _nextRetryAt = null;
    _lastFailureType = null;
    _lastErrorMessage = null;
    _currentMode = CameraRecoveryMode.recovered;

    AppLogger.info(
        '[CameraRecoveryCoordinator] Connection successfully recovered for camera $_activeCameraId (gen: $generation). Backoff reset.');
    _notifyStateChanged();
  }

  /// Integrates with Android / Flutter AppLifecycleState changes
  void handleLifecycleState(
    AppLifecycleState lifecycleState, {
    required bool isLocallyCapturing,
    String? sessionToken,
    String? cameraId,
  }) {
    if (_isDisposed) return;

    final oldState = _lifecycleState;
    _lifecycleState = lifecycleState;
    _isLocallyCapturing = isLocallyCapturing;

    if (sessionToken != null) {
      _cachedSessionToken = sessionToken;
    }
    if (cameraId != null) {
      _activeCameraId = cameraId;
    }

    if (_isAppBackgrounded) {
      if (!_isLocallyCapturing) {
        // Application backgrounded, no active capture:
        // Suspend automated recovery timers to conserve battery and satisfy Android background policies.
        if (_currentMode == CameraRecoveryMode.scheduled ||
            _currentMode == CameraRecoveryMode.reconnecting) {
          _cancelTimerOnly();
          _currentMode = CameraRecoveryMode.suspendedByLifecycle;
          AppLogger.info(
              '[CameraRecoveryCoordinator] Backgrounded without active capture. Suspending recovery timer.');
          _notifyStateChanged();
        }
      } else {
        // Application backgrounded, active native Camera2 capture:
        // Native capture continues in PlatformSupervisorService.
        // Dart background network sync is NOT guaranteed by Android platform.
        // We preserve existing scheduled timers without claiming guaranteed background execution.
        AppLogger.info(
            '[CameraRecoveryCoordinator] Backgrounded with active Camera2 capture. Capture continues; Dart background sync not guaranteed.');
        _notifyStateChanged();
      }
    } else if (oldState != AppLifecycleState.resumed &&
        lifecycleState == AppLifecycleState.resumed) {
      // Application returns to foreground:
      // Resume eligible recovery: cancel any pending timer and execute one single-flight reconciliation.
      if (_currentMode == CameraRecoveryMode.suspendedByLifecycle ||
          _currentMode == CameraRecoveryMode.scheduled ||
          (_isLocallyCapturing && _lastFailureType != null && _lastFailureType!.isRetryable)) {
        AppLogger.info(
            '[CameraRecoveryCoordinator] Resumed to foreground. Resuming single-flight reconciliation.');
        if (_activeCameraId != null &&
            _cachedSessionToken != null &&
            _cachedSessionToken!.isNotEmpty) {
          _cancelTimerOnly();
          _executeScheduledRetry(generation: _activeGeneration);
        } else {
          _currentMode = CameraRecoveryMode.idle;
          _notifyStateChanged();
        }
      } else {
        _notifyStateChanged();
      }
    }
  }

  /// Cancels all active retry work and resets state.
  /// If [isAccountChange] is true, increments generation and clears user/camera IDs.
  void cancelRecovery({bool isAccountChange = false}) {
    _cancelTimerOnly();
    _attempt = 0;
    _nextRetryAt = null;
    _lastFailureType = null;
    _lastErrorMessage = null;
    _activeReconciliationToken = null;
    _activeSignalingToken = null;

    if (isAccountChange) {
      _activeGeneration++;
      _activeUserId = null;
      _activeCameraId = null;
      _cachedSessionToken = null;
    }

    _currentMode = CameraRecoveryMode.idle;
    _notifyStateChanged();
  }

  void _cancelTimerOnly() {
    if (_retryTimer != null) {
      _retryTimer!.cancel();
      _retryTimer = null;
    }
    _nextRetryAt = null;
  }

  bool get _isAppBackgrounded =>
      _lifecycleState == AppLifecycleState.paused ||
      _lifecycleState == AppLifecycleState.inactive ||
      _lifecycleState == AppLifecycleState.detached;

  void _notifyStateChanged() {
    if (_isDisposed) return;
    if (_onStateChanged != null) {
      _onStateChanged!(
        _currentMode,
        _attempt,
        _nextRetryAt,
        _lastFailureType,
        _lastErrorMessage,
        _isAppBackgrounded,
      );
    }
  }

  /// Disposes coordinator resources cleanly
  void dispose() {
    _isDisposed = true;
    _cancelTimerOnly();
    _activeSignalingToken = null;
    _activeReconciliationToken = null;
    _onStateChanged = null;
    _reconcileExecutor = null;
    _signalingExecutor = null;
  }
}
