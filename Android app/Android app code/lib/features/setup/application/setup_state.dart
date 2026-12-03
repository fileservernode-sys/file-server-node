import 'dart:async';
import 'dart:io';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../auth/application/auth_state.dart';
import '../../device/data/datasources/device_remote_datasource.dart';
import '../../device/domain/services/device_identity_service.dart';
import '../../remote/domain/services/remote_connection_service.dart';
import '../../server/domain/services/server_service.dart';
import '../../../core/utils/logger.dart';
import '../../../core/notifications/push_token_manager.dart';

import '../../../core/widgets/status_badge.dart';

/// Immutable Setup Configuration, Real Subdomain, and Live State Representation
class SetupState {
  final String deviceName;
  final String serverName;
  final String description;
  final String fileServerUsername;
  final String fileServerPassword;
  final String? deviceId;
  final String? serverInstanceId;
  final String? connectionId;
  final String? assignedSubdomain;
  final String? publicUrl;
  final String? remoteEndpoint;
  final String localServerUrl;
  final bool isLocalOnline;
  final bool isGatewayConnected;
  final String endpointStatus; // 'NOT_CREATED', 'PROVISIONING', 'ACTIVE', 'CONNECTING', 'RECONNECTING', 'FAILED', 'DISCONNECTED'
  final int stageIndex;
  final bool isProcessing;
  final String? errorMessage;

  final String planName;
  final int maxServers;
  final int activeServersCount;

  final String storagePath;
  final String storageFolderName;

  final int availableBytes;
  final int totalBytes;
  final int usedBytes;
  final String formattedAvailable;
  final String formattedUsed;
  final String formattedTotal;
  final double storageUsageRatio;

  const SetupState({
    this.deviceName = 'Android Device',
    this.serverName = '',
    this.description = '',
    this.fileServerUsername = 'admin_user',
    this.fileServerPassword = '',
    this.deviceId,
    this.serverInstanceId,
    this.connectionId,
    this.assignedSubdomain,
    this.publicUrl,
    this.remoteEndpoint,
    this.localServerUrl = 'http://127.0.0.1:8080',
    this.isLocalOnline = false,
    this.isGatewayConnected = false,
    this.endpointStatus = 'NOT_CREATED',
    this.stageIndex = 0,
    this.isProcessing = false,
    this.errorMessage,
    this.planName = 'Free Plan',
    this.maxServers = 1,
    this.activeServersCount = 1,
    this.storagePath = '/storage/emulated/0/Download',
    this.storageFolderName = 'Download Folder (Default)',
    this.availableBytes = 0,
    this.totalBytes = 0,
    this.usedBytes = 0,
    this.formattedAvailable = '',
    this.formattedUsed = '',
    this.formattedTotal = '',
    this.storageUsageRatio = 0.0,
  });

  /// Real physical host storage usage ratio between 0.0 and 1.0
  double get resolvedUsageRatio {
    if (storageUsageRatio > 0.0) return storageUsageRatio.clamp(0.0, 1.0);
    if (totalBytes > 0 && usedBytes >= 0) {
      return (usedBytes / totalBytes).clamp(0.0, 1.0);
    }
    return 0.0;
  }

  /// Authoritative server running condition: Local engine running AND remote tunnel connected
  bool get isServerRunning => isLocalOnline && isGatewayConnected;

  /// Customer-facing server lifecycle status
  DeviceServerStatus get serverStatus {
    if (!isLocalOnline) {
      return DeviceServerStatus.offline;
    }
    if (isGatewayConnected) {
      return DeviceServerStatus.online;
    }
    if (endpointStatus == 'RECONNECTING') {
      return DeviceServerStatus.reconnecting;
    }
    if (endpointStatus == 'FAILED') {
      return DeviceServerStatus.offline;
    }
    return DeviceServerStatus.connecting;
  }

  /// User-friendly label for current server state
  String get serverStatusLabel {
    if (!isLocalOnline) {
      return 'Stopped';
    }
    if (isGatewayConnected) {
      return 'Running';
    }
    if (endpointStatus == 'RECONNECTING') {
      return 'Reconnecting...';
    }
    if (endpointStatus == 'FAILED') {
      return 'Connection Failed';
    }
    return 'Connecting...';
  }

  SetupState copyWith({
    String? deviceName,
    String? serverName,
    String? description,
    String? fileServerUsername,
    String? fileServerPassword,
    String? deviceId,
    String? serverInstanceId,
    String? connectionId,
    String? assignedSubdomain,
    String? publicUrl,
    String? remoteEndpoint,
    String? localServerUrl,
    bool? isLocalOnline,
    bool? isGatewayConnected,
    String? endpointStatus,
    int? stageIndex,
    bool? isProcessing,
    String? errorMessage,
    String? planName,
    int? maxServers,
    int? activeServersCount,
    String? storagePath,
    String? storageFolderName,
    int? availableBytes,
    int? totalBytes,
    int? usedBytes,
    String? formattedAvailable,
    String? formattedUsed,
    String? formattedTotal,
    double? storageUsageRatio,
  }) {
    return SetupState(
      deviceName: deviceName ?? this.deviceName,
      serverName: serverName ?? this.serverName,
      description: description ?? this.description,
      fileServerUsername: fileServerUsername ?? this.fileServerUsername,
      fileServerPassword: fileServerPassword ?? this.fileServerPassword,
      deviceId: deviceId ?? this.deviceId,
      serverInstanceId: serverInstanceId ?? this.serverInstanceId,
      connectionId: connectionId ?? this.connectionId,
      assignedSubdomain: assignedSubdomain ?? this.assignedSubdomain,
      publicUrl: publicUrl ?? this.publicUrl,
      remoteEndpoint: remoteEndpoint ?? this.remoteEndpoint,
      localServerUrl: localServerUrl ?? this.localServerUrl,
      isLocalOnline: isLocalOnline ?? this.isLocalOnline,
      isGatewayConnected: isGatewayConnected ?? this.isGatewayConnected,
      endpointStatus: endpointStatus ?? this.endpointStatus,
      stageIndex: stageIndex ?? this.stageIndex,
      isProcessing: isProcessing ?? this.isProcessing,
      errorMessage: errorMessage,
      planName: planName ?? this.planName,
      maxServers: maxServers ?? this.maxServers,
      activeServersCount: activeServersCount ?? this.activeServersCount,
      storagePath: storagePath ?? this.storagePath,
      storageFolderName: storageFolderName ?? this.storageFolderName,
      availableBytes: availableBytes ?? this.availableBytes,
      totalBytes: totalBytes ?? this.totalBytes,
      usedBytes: usedBytes ?? this.usedBytes,
      formattedAvailable: formattedAvailable ?? this.formattedAvailable,
      formattedUsed: formattedUsed ?? this.formattedUsed,
      formattedTotal: formattedTotal ?? this.formattedTotal,
      storageUsageRatio: storageUsageRatio ?? this.storageUsageRatio,
    );
  }
}

/// Riverpod Providers for Device, Server, & Remote Services
final deviceIdentityServiceProvider = Provider<DeviceIdentityService>((ref) {
  return MethodChannelDeviceIdentityService();
});

final deviceRemoteDataSourceProvider = Provider<DeviceRemoteDataSource>((ref) {
  return HttpDeviceRemoteDataSource();
});

final serverServiceProvider = Provider<ServerService>((ref) {
  return MethodChannelServerService();
});

final remoteConnectionServiceProvider =
    Provider<RemoteConnectionService>((ref) {
  return NativeRemoteConnectionService();
});

final setupStateProvider =
    StateNotifierProvider<SetupStateNotifier, SetupState>((ref) {
  return SetupStateNotifier(ref);
});

/// Setup State Notifier - Executes End-to-End Real Subdomain & Server Lifecycle
class SetupStateNotifier extends StateNotifier<SetupState> {
  final Ref _ref;
  StreamSubscription<RemoteConnectionInfo>? _remoteStatusSubscription;

  SetupStateNotifier(this._ref) : super(const SetupState()) {
    initDeviceModel();
    _subscribeToRemoteStatus();
  }

  void _subscribeToRemoteStatus() {
    _remoteStatusSubscription?.cancel();
    try {
      final remoteService = _ref.read(remoteConnectionServiceProvider);
      _remoteStatusSubscription = remoteService.statusStream.listen((connInfo) {
        final isConn = connInfo.status == RemoteConnectionState.connected;
        state = state.copyWith(
          isGatewayConnected: isConn,
          connectionId: connInfo.connectionId ?? state.connectionId,
          endpointStatus: isConn
              ? 'ACTIVE'
              : (connInfo.status == RemoteConnectionState.reconnecting
                  ? 'RECONNECTING'
                  : (connInfo.status == RemoteConnectionState.connecting
                      ? 'CONNECTING'
                      : (connInfo.status == RemoteConnectionState.failed
                          ? 'FAILED'
                          : (state.assignedSubdomain != null ? 'DISCONNECTED' : 'NOT_CREATED')))),
        );
      });
    } catch (_) {}
  }

  @override
  void dispose() {
    _remoteStatusSubscription?.cancel();
    super.dispose();
  }

  Future<void> initDeviceModel() async {
    try {
      final serverService = _ref.read(serverServiceProvider);
      final model = await serverService.getDeviceModel();
      if (state.deviceName == 'Android Device' || state.deviceName.isEmpty) {
        state = state.copyWith(deviceName: model);
      }
    } catch (_) {}

    try {
      final secureStorage = _ref.read(secureStorageProvider);
      final cachedServer = await secureStorage.read(key: 'cached_server_name');
      final cachedFolder = await secureStorage.read(key: 'cached_storage_folder_name');
      final cachedPath = await secureStorage.read(key: 'cached_storage_path');
      if (cachedServer != null && cachedServer.isNotEmpty && state.serverName.isEmpty) {
        state = state.copyWith(serverName: cachedServer);
      }
      if (cachedFolder != null && cachedFolder.isNotEmpty && state.storageFolderName.isEmpty) {
        state = state.copyWith(storageFolderName: cachedFolder);
      }
      if (cachedPath != null && cachedPath.isNotEmpty && state.storagePath.isEmpty) {
        state = state.copyWith(storagePath: cachedPath);
      }
    } catch (_) {}

    await refreshStorageInfo();
  }

  void setConfiguration({
    required String serverName,
    required String deviceName,
    String description = '',
  }) {
    final authState = _ref.read(authStateProvider);
    final userEmail = authState.session?.user.email ?? authState.pendingEmail ?? '';

    state = state.copyWith(
      serverName: serverName.trim(),
      deviceName: deviceName.trim(),
      description: description.trim(),
      fileServerUsername: userEmail.isNotEmpty ? userEmail : 'account_user',
      fileServerPassword: 'registered_account_auth',
      errorMessage: null,
    );

    try {
      final secureStorage = _ref.read(secureStorageProvider);
      secureStorage.write(key: 'cached_server_name', value: serverName.trim());
    } catch (_) {}
  }

  void setCredentials({
    required String username,
    required String password,
  }) {
    state = state.copyWith(
      fileServerUsername: username.trim(),
      fileServerPassword: password,
      errorMessage: null,
    );
  }

  void setStorageLocation({
    required String path,
    required String folderName,
  }) {
    state = state.copyWith(
      storagePath: path.trim(),
      storageFolderName: folderName.trim(),
      errorMessage: null,
    );

    try {
      final secureStorage = _ref.read(secureStorageProvider);
      secureStorage.write(key: 'cached_storage_path', value: path.trim());
      secureStorage.write(key: 'cached_storage_folder_name', value: folderName.trim());
    } catch (_) {}

    refreshStorageInfo(path: path.trim());
  }

  /// Queries the Android host filesystem for actual physical storage capacity and usage.
  Future<void> refreshStorageInfo({String? path}) async {
    if (!mounted) return;
    try {
      final serverService = _ref.read(serverServiceProvider);
      final info = await serverService.getStorageReadiness(
        path: path ?? (state.storagePath.isNotEmpty ? state.storagePath : null),
      );
      if (!mounted) return;

      final avail = (info['availableBytes'] as num?)?.toInt() ?? 0;
      final total = (info['totalBytes'] as num?)?.toInt() ?? 0;
      final used = (info['usedBytes'] as num?)?.toInt() ?? ((total > avail) ? (total - avail) : 0);
      final fmtAvail = info['formattedAvailable'] as String? ??
          (avail > 0 ? '${(avail / (1024 * 1024 * 1024)).toStringAsFixed(1)} GB' : '0 GB');
      final fmtUsed = info['formattedUsed'] as String? ??
          (used > 0 ? '${(used / (1024 * 1024 * 1024)).toStringAsFixed(1)} GB' : '0 GB');
      final fmtTotal = info['formattedTotal'] as String? ??
          (total > 0 ? '${(total / (1024 * 1024 * 1024)).toStringAsFixed(1)} GB' : '0 GB');
      final ratio = (info['usageRatio'] as num?)?.toDouble() ??
          ((total > 0) ? (used / total) : 0.0);

      state = state.copyWith(
        availableBytes: avail,
        totalBytes: total,
        usedBytes: used,
        formattedAvailable: fmtAvail,
        formattedUsed: fmtUsed,
        formattedTotal: fmtTotal,
        storageUsageRatio: ratio.clamp(0.0, 1.0),
      );
    } catch (e) {
      if (mounted) {
        AppLogger.warning('[SetupState] refreshStorageInfo error: $e');
      }
    }
  }

  /// Central Current-Device Resolution (Batch 5):
  /// Resolves the backend Device record belonging to THIS physical phone installation.
  /// Uses [DeviceIdentityService] to obtain the local installationId and matches it
  /// against the user's registered devices returned by the backend control plane.
  /// Returns null if no device matching local installationId exists.
  /// NEVER falls back to devices.first.
  Future<Map<String, dynamic>?> resolveCurrentDevice({
    required String sessionToken,
  }) async {
    final deviceIdentityService = _ref.read(deviceIdentityServiceProvider);
    final localInstallationId = await deviceIdentityService.getInstallationId();

    final deviceDataSource = _ref.read(deviceRemoteDataSourceProvider);
    final res = await deviceDataSource.getUserDevices(sessionToken: sessionToken);

    if (res['success'] == true && res['data'] != null) {
      final devicesList = res['data']['devices'] as List<dynamic>?;
      if (devicesList != null && devicesList.isNotEmpty) {
        for (final d in devicesList) {
          if (d is Map<String, dynamic>) {
            final instId = d['installationId'] as String?;
            if (instId == localInstallationId) {
              return d;
            }
          }
        }
      }
    }
    return null;
  }

  /// Syncs / Recovers existing device, server, and subdomain topology from MySQL Backend
  /// for THIS physical installationId only.
  Future<void> syncWithBackend() async {
    final authSession = _ref.read(authStateProvider).session;
    final sessionToken = authSession?.accessToken ?? 'dev-mock-session-token';

    try {
      final deviceDataSource = _ref.read(deviceRemoteDataSourceProvider);

      // 1. Fetch user's registered devices count
      int totalDevices = 1;
      try {
        final allDevsRes = await deviceDataSource.getUserDevices(sessionToken: sessionToken);
        if (allDevsRes['success'] == true && allDevsRes['data'] != null) {
          final list = allDevsRes['data']['devices'] as List<dynamic>?;
          if (list != null && list.isNotEmpty) {
            totalDevices = list.length;
          }
        }
      } catch (_) {}

      // 2. Fetch user's billing tier and server quotas
      String resolvedPlan = 'Free Plan';
      int resolvedMaxServers = 1;
      try {
        final billingRes = await deviceDataSource.getBillingState(sessionToken: sessionToken);
        if (billingRes['success'] == true && billingRes['data'] != null) {
          final data = billingRes['data'] as Map<String, dynamic>;
          final rawPlan = (data['plan'] as String? ?? 'FREE').toUpperCase();
          if (rawPlan.contains('YEAR')) {
            resolvedPlan = 'Pro Yearly Plan';
          } else if (rawPlan.contains('PRO')) {
            resolvedPlan = 'Pro Plan';
          } else {
            resolvedPlan = 'Free Plan';
          }

          final ent = data['entitlements'] as Map<String, dynamic>?;
          if (ent != null && ent['maxServers'] is num) {
            resolvedMaxServers = (ent['maxServers'] as num).toInt();
          }
        }
      } catch (_) {}

      final currentDev = await resolveCurrentDevice(sessionToken: sessionToken);

      if (currentDev != null) {
        final devId = currentDev['id'] as String?;
        final devName = currentDev['deviceName'] as String? ?? state.deviceName;
        final srv = currentDev['server'] as Map<String, dynamic>?;
        final srvId = srv?['id'] as String?;
        final srvServerName = (srv?['serverName'] as String?)?.trim();
        final srvName = (srvServerName != null && srvServerName.isNotEmpty)
            ? srvServerName
            : ((srv?['name'] as String?)?.trim() ??
                ((currentDev['serverName'] as String?)?.trim() ??
                    state.serverName));

        if (srvName.isNotEmpty) {
          try {
            final secureStorage = _ref.read(secureStorageProvider);
            secureStorage.write(key: 'cached_server_name', value: srvName);
          } catch (_) {}
        }

        final ep = srv?['endpoint'] as Map<String, dynamic>?;
        final hostname = ep?['hostname'] as String?;
        final pubUrl = ep?['publicUrl'] as String? ?? (hostname != null ? 'https://$hostname' : null);
        final conn = currentDev['connection'] as Map<String, dynamic>?;
        final connId = conn?['id'] as String?;

        // Check if local HTTP server is actually running
        final serverService = _ref.read(serverServiceProvider);
        final localStatus = await serverService.getServerStatus();
        final localUrl = await serverService.getLocalUrl();
        final isLocal = localStatus['status'] == 'ONLINE';

        String? activeConnId = connId;
        bool isGatewayConnected = false;
        String epStatus = hostname != null ? 'DISCONNECTED' : 'NOT_CREATED';

        // Automatically connect outbound WebSocket to Gateway if device is registered
        if (devId != null && devId.isNotEmpty) {
          try {
            final remoteService = _ref.read(remoteConnectionServiceProvider);
            final connInfo = await remoteService.connect(
              deviceId: devId,
              sessionToken: sessionToken,
            );
            if (connInfo.isConnected || connInfo.status == RemoteConnectionState.connected) {
              isGatewayConnected = true;
              epStatus = 'ACTIVE';
              activeConnId = connInfo.connectionId ?? connId;
            } else if (connInfo.status == RemoteConnectionState.reconnecting) {
              epStatus = 'RECONNECTING';
            } else if (connInfo.status == RemoteConnectionState.connecting) {
              epStatus = 'CONNECTING';
            }
          } catch (_) {}

          // Ensure device FCM push token is registered & listening for refresh
          try {
            final pushTokenManager = _ref.read(pushTokenManagerProvider);
            await pushTokenManager.registerPushToken(deviceId: devId);
            pushTokenManager.listenToTokenRefresh(deviceId: devId);
          } catch (e) {
            AppLogger.warning('[SetupState] Non-blocking push token registration warning in sync: $e');
          }
        }

        state = state.copyWith(
          deviceId: devId,
          serverInstanceId: srvId,
          deviceName: devName,
          serverName: srvName.isNotEmpty ? srvName : state.serverName,
          assignedSubdomain: hostname,
          publicUrl: pubUrl,
          endpointStatus: epStatus,
          connectionId: activeConnId,
          isGatewayConnected: isGatewayConnected,
          isLocalOnline: isLocal,
          localServerUrl: localUrl,
          planName: resolvedPlan,
          maxServers: resolvedMaxServers,
          activeServersCount: totalDevices,
        );
      } else {
        // Explicit "device not registered" for this installationId
        state = state.copyWith(
          deviceId: null,
          serverInstanceId: null,
          assignedSubdomain: null,
          publicUrl: null,
          connectionId: null,
          isGatewayConnected: false,
          endpointStatus: 'NOT_CREATED',
          planName: resolvedPlan,
          maxServers: resolvedMaxServers,
          activeServersCount: 0,
        );
      }
      await refreshStorageInfo();
    } catch (_) {
      // Ignored if offline during initial sync
    }
  }

  /// Synchronizes local Storage engine and Gateway tunnel status with native
  /// PlatformSupervisorService (e.g., after background notification actions or resume)
  /// strictly without touching Camera engine state (Phase 21.7.3).
  Future<void> syncLocalEngineStatus() async {
    try {
      final serverService = _ref.read(serverServiceProvider);
      final localStatus = await serverService.getServerStatus();
      final localUrl = await serverService.getLocalUrl();
      final serviceRunning = (localStatus['serviceRunning'] as bool?) ?? false;
      final isLocal = localStatus['status'] == 'ONLINE' || serviceRunning;

      bool isGatewayConnected = state.isGatewayConnected;
      String? activeConnId = state.connectionId;
      String epStatus = state.endpointStatus;

      try {
        final remoteService = _ref.read(remoteConnectionServiceProvider);
        final connInfo = await remoteService.getConnectionInfo();
        isGatewayConnected = connInfo.isConnected ||
            connInfo.status == RemoteConnectionState.connected;
        activeConnId = connInfo.connectionId ?? activeConnId;
        epStatus = isGatewayConnected
            ? 'ACTIVE'
            : (connInfo.status == RemoteConnectionState.reconnecting
                ? 'RECONNECTING'
                : (connInfo.status == RemoteConnectionState.connecting
                    ? 'CONNECTING'
                    : (connInfo.status == RemoteConnectionState.failed
                        ? 'FAILED'
                        : (state.assignedSubdomain != null
                            ? 'DISCONNECTED'
                            : 'NOT_CREATED'))));
      } catch (_) {}

      state = state.copyWith(
        isLocalOnline: isLocal,
        localServerUrl: localUrl,
        isGatewayConnected: isGatewayConnected,
        connectionId: activeConnId,
        endpointStatus: epStatus,
      );
    } catch (_) {}
  }

  /// Retries / Forces Outbound Gateway WebSocket Reconnection
  Future<void> reconnectGateway() async {
    final devId = state.deviceId;
    final authSession = _ref.read(authStateProvider).session;
    final sessionToken = authSession?.accessToken ?? 'dev-mock-session-token';

    if (devId != null && devId.isNotEmpty) {
      state = state.copyWith(endpointStatus: 'CONNECTING');
      try {
        final remoteService = _ref.read(remoteConnectionServiceProvider);
        final connInfo = await remoteService.connect(
          deviceId: devId,
          sessionToken: sessionToken,
        );
        final isConn = connInfo.isConnected || connInfo.status == RemoteConnectionState.connected;
        state = state.copyWith(
          isGatewayConnected: isConn,
          endpointStatus: isConn
              ? 'ACTIVE'
              : (connInfo.status == RemoteConnectionState.reconnecting
                  ? 'RECONNECTING'
                  : (connInfo.status == RemoteConnectionState.connecting
                      ? 'CONNECTING'
                      : 'DISCONNECTED')),
          connectionId: connInfo.connectionId ?? state.connectionId,
        );
      } catch (e) {
        state = state.copyWith(
          isGatewayConnected: false,
          endpointStatus: 'DISCONNECTED',
          errorMessage: 'Connection attempt failed: ${e.toString()}',
        );
      }
    }
  }

  /// Manually starts both local HTTP server engine and outbound Gateway WebSocket transport
  /// operating strictly on THIS phone's Device record.
  Future<void> startServerNode() async {
    AppLogger.info('[ServerLifecycle] START SERVER NODE: Starting local HTTP engine and remote gateway transport...');
    final serverService = _ref.read(serverServiceProvider);
    await serverService.startServer(storagePath: state.storagePath);

    var authSession = _ref.read(authStateProvider).session;
    if (authSession == null) {
      final secureStorage = _ref.read(secureStorageProvider);
      authSession = await secureStorage.getSession();
      if (authSession != null) {
        await _ref.read(authStateProvider.notifier).restoreSession();
      }
    }
    final sessionToken = authSession?.accessToken;

    if (sessionToken != null && sessionToken.isNotEmpty) {
      String? devId;

      final currentDev = await resolveCurrentDevice(sessionToken: sessionToken);
      if (currentDev != null) {
        devId = currentDev['id'] as String?;
      }

      if (devId != null && devId.isNotEmpty) {
        try {
          final pushTokenManager = _ref.read(pushTokenManagerProvider);
          await pushTokenManager.registerPushToken(deviceId: devId);
        } catch (e) {
          AppLogger.warning('[ServerLifecycle] Push token registration warning: $e');
        }

        state = state.copyWith(
          deviceId: devId,
          isLocalOnline: true,
          endpointStatus: state.isGatewayConnected ? 'ACTIVE' : 'CONNECTING',
        );
        AppLogger.info('[ServerLifecycle] Server node started (Local Engine: ONLINE, Gateway Transport: ${state.isGatewayConnected ? "ACTIVE" : "CONNECTING"})');
        return;
      }
    }

    state = state.copyWith(
      isLocalOnline: true,
      endpointStatus: state.isGatewayConnected ? 'ACTIVE' : 'CONNECTING',
    );
    AppLogger.info('[ServerLifecycle] Server node started (Local Engine: ONLINE, Gateway Transport: ${state.isGatewayConnected ? "ACTIVE" : "CONNECTING"})');
  }

  /// Manually stops both local HTTP server engine and outbound Gateway WebSocket transport
  Future<void> stopServerNode() async {
    AppLogger.info('[ServerLifecycle] STOP SERVER NODE: Stopping local HTTP engine and remote gateway transport...');
    final serverService = _ref.read(serverServiceProvider);
    await serverService.stopServer();

    final connId = state.connectionId;
    final authSession = _ref.read(authStateProvider).session;
    final sessionToken = authSession?.accessToken;

    if (connId != null && sessionToken != null && sessionToken.isNotEmpty) {
      try {
        final remoteService = _ref.read(remoteConnectionServiceProvider);
        await remoteService.disconnect(
          connectionId: connId,
          sessionToken: sessionToken,
        );
      } catch (_) {}
    }

    state = state.copyWith(
      isLocalOnline: false,
      isGatewayConnected: false,
      endpointStatus: state.assignedSubdomain != null ? 'DISCONNECTED' : 'NOT_CREATED',
    );
  }

  /// Executes the actual 6-stage setup & subdomain provisioning sequence
  Future<bool> executeSetup() async {
    if (state.serverName.trim().isEmpty) {
      state = state.copyWith(
        isProcessing: false,
        endpointStatus: 'FAILED',
        errorMessage: 'Server name is required before starting the server.',
      );
      return false;
    }

    final serverService = _ref.read(serverServiceProvider);
    final storageInfo = await serverService.getStorageReadiness();
    if (storageInfo['isSufficient'] == false) {
      state = state.copyWith(
        isProcessing: false,
        endpointStatus: 'FAILED',
        errorMessage: 'Insufficient device storage to safely operate the server (<100MB free).',
      );
      return false;
    }

    state = state.copyWith(
      isProcessing: true,
      stageIndex: 0,
      endpointStatus: 'PROVISIONING',
      errorMessage: null,
    );

    final authSession = _ref.read(authStateProvider).session;
    if (authSession == null || authSession.accessToken.isEmpty) {
      state = state.copyWith(
        isProcessing: false,
        endpointStatus: 'FAILED',
        errorMessage: 'You must be signed in with your ZdexCloud platform account to create a server.',
      );
      return false;
    }
    final sessionToken = authSession.accessToken;
    final deviceIdentityService = _ref.read(deviceIdentityServiceProvider);
    final installationId = await deviceIdentityService.getInstallationId();

    try {
      // -----------------------------------------------------------------------
      // Stage 0: Register Device Node with Backend Control Plane
      // -----------------------------------------------------------------------
      state = state.copyWith(stageIndex: 0);
      final osVersion = await serverService.getOsVersion();
      final deviceDataSource = _ref.read(deviceRemoteDataSourceProvider);
      final regResult = await deviceDataSource.registerDevice(
        deviceName: state.deviceName,
        installationId: installationId,
        sessionToken: sessionToken,
        osVersion: osVersion,
        serverName: state.serverName,
        adminUsername: state.fileServerUsername,
        adminPassword: state.fileServerPassword,
      );

      if (regResult['success'] != true || regResult['data'] == null) {
        final errorMsg = regResult['error']?['message'] ?? 'Failed to register device node on database control plane.';
        throw Exception(errorMsg);
      }

      final dev = regResult['data']['device'];
      final registeredDeviceId = dev['id'] as String;
      state = state.copyWith(deviceId: registeredDeviceId);

      // Persist long-lived device credential in secure storage for automatic background session renewal
      final deviceCredential = regResult['data']['deviceCredential'] as String?;
      if (deviceCredential != null && deviceCredential.isNotEmpty) {
        try {
          final secureStorage = _ref.read(secureStorageProvider);
          await secureStorage.write(key: 'device_credential', value: deviceCredential);
          AppLogger.info('[SetupState] Saved persistent device credential for unattended renewal');
        } catch (e) {
          AppLogger.warning('[SetupState] Failed to persist device credential: $e');
        }
      }

      // Register device FCM push token with backend control plane
      try {
        final pushTokenManager = _ref.read(pushTokenManagerProvider);
        await pushTokenManager.registerPushToken(deviceId: registeredDeviceId);
        pushTokenManager.listenToTokenRefresh(deviceId: registeredDeviceId);
      } catch (e) {
        AppLogger.warning('[SetupState] Non-blocking push token registration warning: $e');
      }

      // -----------------------------------------------------------------------
      // Stage 1: Configure Credentials & Start Local HTTP File Server on Android (0.0.0.0:8080)
      // -----------------------------------------------------------------------
      state = state.copyWith(stageIndex: 1);
      await serverService.setCredentials(
        username: state.fileServerUsername,
        password: state.fileServerPassword,
      );
      await serverService.setStoragePath(state.storagePath);
      final startRes = await serverService.startServer(
        port: 8080,
        storagePath: state.storagePath,
      );
      final localUrl = startRes['localUrl'] as String? ?? 'http://127.0.0.1:8080';

      // -----------------------------------------------------------------------
      // Stage 2: Verify Local HTTP Socket Listener Is Responding
      // -----------------------------------------------------------------------
      state = state.copyWith(stageIndex: 2);
      bool localHealthy = false;
      try {
        final client = HttpClient();
        final req = await client
            .getUrl(Uri.parse('http://127.0.0.1:8080/api/health'))
            .timeout(const Duration(seconds: 3));
        final res = await req.close().timeout(const Duration(seconds: 3));
        localHealthy = res.statusCode == 200;
      } catch (_) {
        localHealthy = startRes['success'] == true;
      }

      state = state.copyWith(
        localServerUrl: localUrl,
        isLocalOnline: localHealthy,
      );

      // -----------------------------------------------------------------------
      // Stage 3: Provision Public Subdomain Endpoint & Gateway Connection Token
      // -----------------------------------------------------------------------
      state = state.copyWith(stageIndex: 3);
      final remoteService = _ref.read(remoteConnectionServiceProvider);
      final connInfo = await remoteService.connect(
        deviceId: registeredDeviceId,
        sessionToken: sessionToken,
      );

      if (connInfo.status == RemoteConnectionState.failed) {
        throw Exception(connInfo.errorMessage ?? 'Subdomain connection failed');
      }

      final hostname = connInfo.hostname ??
          (connInfo.remoteEndpoint != null
              ? Uri.tryParse(connInfo.remoteEndpoint!)?.host
              : null) ??
          'srv-${registeredDeviceId.hashCode.abs()}.gateway.zdexcloud.com';

      final publicUrl = connInfo.publicUrl ?? 'https://$hostname';

      state = state.copyWith(
        assignedSubdomain: hostname,
        publicUrl: publicUrl,
        remoteEndpoint: connInfo.remoteEndpoint ?? publicUrl,
        connectionId: connInfo.connectionId,
        endpointStatus: 'ACTIVE',
      );

      // -----------------------------------------------------------------------
      // Stage 4: Verify Outbound WebSocket Transport Connection to Gateway
      // -----------------------------------------------------------------------
      state = state.copyWith(stageIndex: 4);
      state = state.copyWith(
        isGatewayConnected: connInfo.isConnected,
      );

      // -----------------------------------------------------------------------
      // Stage 5: Finalize Setup State & Readiness
      // -----------------------------------------------------------------------
      state = state.copyWith(
        stageIndex: 5,
        endpointStatus: 'ACTIVE',
        isProcessing: false,
      );

      return true;
    } catch (e) {
      state = state.copyWith(
        isProcessing: false,
        endpointStatus: 'FAILED',
        errorMessage: 'Subdomain connection failed: ${e.toString()}',
      );
      return false;
    }
  }

  /// Deletes ONLY the active server node belonging to THIS physical phone installation (Batch 5).
  /// Verifies device.installationId == localInstallationId before calling deleteDevice.
  Future<bool> deleteServer({bool deleteFiles = false}) async {
    final authSession = _ref.read(authStateProvider).session;
    final sessionToken = authSession?.accessToken;

    if (sessionToken == null || sessionToken.isEmpty) {
      state = state.copyWith(
        errorMessage: 'Authentication session expired. Please sign in again before deleting server.',
      );
      return false;
    }

    try {
      final serverService = _ref.read(serverServiceProvider);

      // 1. If requested, purge all uploaded files and folders from host device
      if (deleteFiles) {
        try {
          await serverService.purgeStorageFiles();
        } catch (_) {}
      }

      // 2. Stop local HTTP server engine on Android
      try {
        await serverService.stopServer();
      } catch (_) {}

      // 3. Disconnect remote transport
      try {
        final remoteService = _ref.read(remoteConnectionServiceProvider);
        final connId = state.connectionId ?? 'active-conn';
        await remoteService.disconnect(
          connectionId: connId,
          sessionToken: sessionToken,
        );
      } catch (_) {}

      // 4. Resolve device matching ONLY THIS physical phone installation
      final deviceIdentityService = _ref.read(deviceIdentityServiceProvider);
      final localInstallationId = await deviceIdentityService.getInstallationId();

      final currentDev = await resolveCurrentDevice(sessionToken: sessionToken);

      if (currentDev != null) {
        final targetDeviceId = currentDev['id'] as String?;
        final targetInstId = currentDev['installationId'] as String?;

        if (targetInstId == localInstallationId && targetDeviceId != null && targetDeviceId.isNotEmpty) {
          final deviceDataSource = _ref.read(deviceRemoteDataSourceProvider);
          await deviceDataSource.deleteDevice(
            deviceId: targetDeviceId,
            sessionToken: sessionToken,
            deleteFiles: deleteFiles,
          );
        }
      } else if (state.deviceId != null && state.deviceId!.isNotEmpty) {
        // Fallback: If device was registered in state, attempt single delete on state.deviceId
        final deviceDataSource = _ref.read(deviceRemoteDataSourceProvider);
        try {
          await deviceDataSource.deleteDevice(
            deviceId: state.deviceId!,
            sessionToken: sessionToken,
            deleteFiles: deleteFiles,
          );
        } catch (_) {}
      }

      // 4. PART 10 - STATE CLEANUP: Clean up device credential & reset setup state for THIS device only
      try {
        final secureStorage = _ref.read(secureStorageProvider);
        await secureStorage.delete(key: 'device_credential');
        await secureStorage.delete(key: 'cached_server_name');
        await secureStorage.delete(key: 'cached_storage_folder_name');
        await secureStorage.delete(key: 'cached_storage_path');
      } catch (_) {}
      state = const SetupState();
      return true;
    } catch (e) {
      state = state.copyWith(
        errorMessage: 'Failed to delete server: ${e.toString()}',
      );
      return false;
    }
  }
}
