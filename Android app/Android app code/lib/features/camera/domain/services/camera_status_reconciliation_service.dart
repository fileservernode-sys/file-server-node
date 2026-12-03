import 'dart:async';
import 'dart:convert';
import 'dart:io';
import '../../../../core/config/app_config.dart';
import '../../../../core/utils/logger.dart';
import '../entities/camera_connection_status.dart';

/// Result wrapper returned by CameraStatusReconciliationService
///
/// Telemetry fields strictly preserve backend types (Phase 21.6.1.1):
/// - [hasActiveSessions] is a boolean indicator, not a numeric count.
/// - [activeViewerCount] is nullable when not provided, not defaulted to zero.
/// - [updatedAt] captures backend update timestamp.
class CameraReconciliationResult {
  final bool success;
  final BackendCameraStatus status;
  final String? rawStatus;
  final String? endpointStatus;
  final int? activeViewerCount;
  final bool? hasActiveSessions;
  final DateTime? lastSeenAt;
  final DateTime? startedAt;
  final DateTime? stoppedAt;
  final DateTime? updatedAt;
  final bool isHeartbeatStale;
  final int heartbeatTimeoutMs;
  final String? errorCode;
  final String? errorMessage;
  final bool isNetworkError;
  final bool isAuthError;
  final bool isNotFound;
  final int generation;

  const CameraReconciliationResult({
    required this.success,
    required this.status,
    this.rawStatus,
    this.endpointStatus,
    this.activeViewerCount,
    this.hasActiveSessions,
    this.lastSeenAt,
    this.startedAt,
    this.stoppedAt,
    this.updatedAt,
    this.isHeartbeatStale = false,
    this.heartbeatTimeoutMs = 30000,
    this.errorCode,
    this.errorMessage,
    this.isNetworkError = false,
    this.isAuthError = false,
    this.isNotFound = false,
    required this.generation,
  });

  factory CameraReconciliationResult.success({
    required BackendCameraStatus status,
    required String rawStatus,
    String? endpointStatus,
    int? activeViewerCount,
    bool? hasActiveSessions,
    DateTime? lastSeenAt,
    DateTime? startedAt,
    DateTime? stoppedAt,
    DateTime? updatedAt,
    bool isHeartbeatStale = false,
    int heartbeatTimeoutMs = 30000,
    required int generation,
  }) {
    return CameraReconciliationResult(
      success: true,
      status: status,
      rawStatus: rawStatus,
      endpointStatus: endpointStatus,
      activeViewerCount: activeViewerCount,
      hasActiveSessions: hasActiveSessions,
      lastSeenAt: lastSeenAt,
      startedAt: startedAt,
      stoppedAt: stoppedAt,
      updatedAt: updatedAt,
      isHeartbeatStale: isHeartbeatStale,
      heartbeatTimeoutMs: heartbeatTimeoutMs,
      generation: generation,
    );
  }

  factory CameraReconciliationResult.networkError({
    required String message,
    required int generation,
  }) {
    return CameraReconciliationResult(
      success: false,
      status: BackendCameraStatus.stale,
      isNetworkError: true,
      errorCode: 'NETWORK_ERROR',
      errorMessage: message,
      generation: generation,
    );
  }

  factory CameraReconciliationResult.unauthorized({
    required String message,
    required int generation,
  }) {
    return CameraReconciliationResult(
      success: false,
      status: BackendCameraStatus.unknown,
      isAuthError: true,
      errorCode: 'UNAUTHORIZED',
      errorMessage: message,
      generation: generation,
    );
  }

  factory CameraReconciliationResult.notFound({
    required String message,
    required int generation,
  }) {
    return CameraReconciliationResult(
      success: false,
      status: BackendCameraStatus.notFound,
      isNotFound: true,
      errorCode: 'NOT_FOUND',
      errorMessage: message,
      generation: generation,
    );
  }

  factory CameraReconciliationResult.serverError({
    required int statusCode,
    required String message,
    required int generation,
  }) {
    return CameraReconciliationResult(
      success: false,
      status: BackendCameraStatus.stale,
      errorCode: 'SERVER_ERROR_$statusCode',
      errorMessage: message,
      generation: generation,
    );
  }

  factory CameraReconciliationResult.malformedResponse({
    required String message,
    required int generation,
  }) {
    return CameraReconciliationResult(
      success: false,
      status: BackendCameraStatus.stale,
      errorCode: 'MALFORMED_RESPONSE',
      errorMessage: message,
      generation: generation,
    );
  }
}

/// Abstract contract for querying backend Camera instance status
abstract class CameraStatusReconciliationService {
  /// Queries GET /api/v1/cameras/:cameraId/status
  ///
  /// Reconciles the authoritative backend status, active viewer counts,
  /// session telemetry, and heartbeat freshness without fabricating state.
  Future<CameraReconciliationResult> reconcileStatus({
    required String sessionToken,
    required String cameraId,
    required int generation,
  });
}

/// HTTP implementation querying ZdexCloud backend GET /api/v1/cameras/:cameraId/status
class HttpCameraStatusReconciliationService
    implements CameraStatusReconciliationService {
  final HttpClient _httpClient;
  final String _baseUrl;

  HttpCameraStatusReconciliationService({
    HttpClient? httpClient,
    String? baseUrl,
  })  : _httpClient = httpClient ??
            (HttpClient()
              ..badCertificateCallback = (cert, host, port) =>
                  AppConfig.current.environment != 'production'),
        _baseUrl = baseUrl ?? AppConfig.current.apiBaseUrl;

  @override
  Future<CameraReconciliationResult> reconcileStatus({
    required String sessionToken,
    required String cameraId,
    required int generation,
  }) async {
    if (sessionToken.isEmpty) {
      return CameraReconciliationResult.unauthorized(
        message: 'Account authentication required to reconcile camera status.',
        generation: generation,
      );
    }

    if (cameraId.isEmpty) {
      return CameraReconciliationResult.notFound(
        message: 'No camera instance ID provided.',
        generation: generation,
      );
    }

    try {
      final url = Uri.parse('$_baseUrl/cameras/$cameraId/status');
      final req = await _httpClient.getUrl(url);
      req.headers.set('authorization', 'Bearer $sessionToken');
      req.headers.set('accept', 'application/json');

      final res = await req.close().timeout(const Duration(seconds: 15));
      final body = await res.transform(utf8.decoder).join();

      if (res.statusCode == 401 || res.statusCode == 403) {
        return CameraReconciliationResult.unauthorized(
          message: 'Camera session expired or unauthorized (HTTP ${res.statusCode}).',
          generation: generation,
        );
      }

      if (res.statusCode == 404) {
        return CameraReconciliationResult.notFound(
          message: 'Camera status resource not found on backend (HTTP 404).',
          generation: generation,
        );
      }

      final dynamic decoded = jsonDecode(body);
      if (decoded is! Map<String, dynamic>) {
        return CameraReconciliationResult.malformedResponse(
          message: 'Expected JSON object response from camera status endpoint.',
          generation: generation,
        );
      }

      final json = decoded;
      if (res.statusCode < 200 || res.statusCode >= 300) {
        final err = json['error'] as Map<String, dynamic>?;
        final errMsg =
            err?['message'] as String? ?? 'Backend error HTTP ${res.statusCode}';
        return CameraReconciliationResult.serverError(
          statusCode: res.statusCode,
          message: errMsg,
          generation: generation,
        );
      }

      if (json['success'] != true || json['data'] is! Map) {
        return CameraReconciliationResult.malformedResponse(
          message: 'Invalid success status or missing data in status response.',
          generation: generation,
        );
      }

      final data = json['data'] as Map<String, dynamic>;
      final rawStatus = data['status'] as String? ?? 'OFFLINE';
      final rawEndpointStatus = data['endpointStatus'] as String?;
      final activeViewerCount = (data['activeViewerCount'] as num?)?.toInt();
      final hasActiveSessions = data['hasActiveSessions'] as bool?;
      final isHeartbeatStale = data['isHeartbeatStale'] as bool? ?? false;
      final heartbeatTimeoutMs =
          (data['heartbeatTimeoutMs'] as num?)?.toInt() ?? 30000;

      DateTime? parseDate(dynamic val) {
        if (val == null) return null;
        if (val is String && val.isNotEmpty) {
          try {
            return DateTime.parse(val);
          } catch (_) {}
        }
        return null;
      }

      final lastSeenAt = parseDate(data['lastSeenAt']);
      final startedAt = parseDate(data['startedAt']);
      final stoppedAt = parseDate(data['stoppedAt']);
      final updatedAt = parseDate(data['updatedAt']);

      final mappedStatus = _mapBackendStatus(rawStatus);

      return CameraReconciliationResult.success(
        status: mappedStatus,
        rawStatus: rawStatus,
        endpointStatus: rawEndpointStatus,
        activeViewerCount: activeViewerCount,
        hasActiveSessions: hasActiveSessions,
        lastSeenAt: lastSeenAt,
        startedAt: startedAt,
        stoppedAt: stoppedAt,
        updatedAt: updatedAt,
        isHeartbeatStale: isHeartbeatStale,
        heartbeatTimeoutMs: heartbeatTimeoutMs,
        generation: generation,
      );
    } catch (e) {
      AppLogger.warning(
          '[CameraStatusReconciliation] Network error while querying camera status: $e');
      return CameraReconciliationResult.networkError(
        message: 'Failed to reach camera status service: ${e.toString()}',
        generation: generation,
      );
    }
  }

  static BackendCameraStatus _mapBackendStatus(String raw) {
    switch (raw.toUpperCase()) {
      case 'OFFLINE':
        return BackendCameraStatus.offline;
      case 'CONNECTING':
        return BackendCameraStatus.connecting;
      case 'ONLINE':
        return BackendCameraStatus.online;
      case 'STREAMING':
        return BackendCameraStatus.streaming;
      case 'RECONNECTING':
        return BackendCameraStatus.reconnecting;
      case 'ERROR':
        return BackendCameraStatus.error;
      default:
        return BackendCameraStatus.offline;
    }
  }
}

/// In-memory mock reconciliation service for deterministic unit testing
class MockCameraStatusReconciliationService
    implements CameraStatusReconciliationService {
  bool shouldSucceed = true;
  BackendCameraStatus mockStatus = BackendCameraStatus.offline;
  String mockRawStatus = 'OFFLINE';
  String? mockEndpointStatus;
  int? mockViewerCount;
  bool? mockHasActiveSessions;
  DateTime? mockLastSeenAt;
  DateTime? mockStartedAt;
  DateTime? mockStoppedAt;
  DateTime? mockUpdatedAt;
  bool mockIsHeartbeatStale = false;
  int mockHeartbeatTimeoutMs = 30000;
  bool simulateNetworkError = false;
  bool simulateAuthError = false;
  bool simulateNotFoundError = false;
  bool simulateServerError = false;
  int simulateServerErrorCode = 500;
  String? customErrorMessage;
  Duration? delay;

  int callCount = 0;
  String? lastReconciledCameraId;
  int? lastReconciledGeneration;

  @override
  Future<CameraReconciliationResult> reconcileStatus({
    required String sessionToken,
    required String cameraId,
    required int generation,
  }) async {
    callCount++;
    lastReconciledCameraId = cameraId;
    lastReconciledGeneration = generation;

    if (delay != null) {
      await Future.delayed(delay!);
    }

    if (simulateNetworkError) {
      return CameraReconciliationResult.networkError(
        message: customErrorMessage ?? 'Connection timed out',
        generation: generation,
      );
    }

    if (simulateAuthError) {
      return CameraReconciliationResult.unauthorized(
        message: customErrorMessage ?? 'Invalid session token',
        generation: generation,
      );
    }

    if (simulateNotFoundError) {
      return CameraReconciliationResult.notFound(
        message: customErrorMessage ?? 'Camera instance not found',
        generation: generation,
      );
    }

    if (simulateServerError) {
      return CameraReconciliationResult.serverError(
        statusCode: simulateServerErrorCode,
        message: customErrorMessage ?? 'Internal server error',
        generation: generation,
      );
    }

    if (!shouldSucceed) {
      return CameraReconciliationResult.networkError(
        message: customErrorMessage ?? 'Mock reconciliation failed',
        generation: generation,
      );
    }

    return CameraReconciliationResult.success(
      status: mockStatus,
      rawStatus: mockRawStatus,
      endpointStatus: mockEndpointStatus,
      activeViewerCount: mockViewerCount,
      hasActiveSessions: mockHasActiveSessions,
      lastSeenAt: mockLastSeenAt,
      startedAt: mockStartedAt,
      stoppedAt: mockStoppedAt,
      updatedAt: mockUpdatedAt,
      isHeartbeatStale: mockIsHeartbeatStale,
      heartbeatTimeoutMs: mockHeartbeatTimeoutMs,
      generation: generation,
    );
  }
}
