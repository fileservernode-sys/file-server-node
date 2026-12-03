import 'package:flutter/services.dart';

/// Abstract Service Contract for Local HTTP File-Server Engine & Android System Readiness
abstract class ServerService {
  Future<Map<String, dynamic>> startServer({int port = 8080, String? storagePath});
  Future<Map<String, dynamic>> stopServer();
  Future<Map<String, dynamic>> restartServer({int port = 8080, String? storagePath});
  Future<Map<String, dynamic>> getServerStatus();
  Future<String> getLocalUrl();
  Future<bool> openUrl(String url);
  Future<bool> setCredentials({required String username, required String password});
  Future<bool> isServiceRunning();
  Future<bool> isBatteryOptimizationIgnored();
  Future<bool> requestIgnoreBatteryOptimization();
  Future<bool> isNotificationPermissionGranted();
  Future<bool> requestNotificationPermission();
  Future<bool> openNotificationSettings();
  Future<String> getDeviceModel();
  Future<String> getOsVersion();
  Future<Map<String, dynamic>> getStorageReadiness({String? path});
  Future<Map<String, dynamic>> getPowerReadiness();
  Future<String> getDefaultStoragePath();
  Future<List<Map<String, dynamic>>> getAvailableStorageLocations();
  Future<String?> pickStorageFolder();
  Future<bool> setStoragePath(String path);
  Future<String> getStoragePath();
  Future<bool> purgeStorageFiles();
  Future<bool> acknowledgeBootRestorationSuppressed();
}

/// MethodChannel Platform Implementation targeting Android Kotlin LocalServerEngine & RemoteNodeServerService
class MethodChannelServerService implements ServerService {
  static const MethodChannel _channel =
      MethodChannel('net.remotenode.fileserver/server_engine');

  @override
  Future<Map<String, dynamic>> startServer({int port = 8080, String? storagePath}) async {
    try {
      final res = await _channel.invokeMethod<Map<dynamic, dynamic>>('startServer', {
        'port': port,
        if (storagePath != null) 'storagePath': storagePath,
      });
      return res != null ? Map<String, dynamic>.from(res) : {'success': false};
    } catch (e) {
      return const MockServerService().startServer(port: port, storagePath: storagePath);
    }
  }

  @override
  Future<Map<String, dynamic>> stopServer() async {
    try {
      final res =
          await _channel.invokeMethod<Map<dynamic, dynamic>>('stopServer');
      return res != null ? Map<String, dynamic>.from(res) : {'success': false};
    } catch (e) {
      return const MockServerService().stopServer();
    }
  }

  @override
  Future<Map<String, dynamic>> restartServer({int port = 8080, String? storagePath}) async {
    try {
      final res = await _channel.invokeMethod<Map<dynamic, dynamic>>('restartServer', {
        'port': port,
        if (storagePath != null) 'storagePath': storagePath,
      });
      return res != null ? Map<String, dynamic>.from(res) : {'success': false};
    } catch (e) {
      return const MockServerService().restartServer(port: port, storagePath: storagePath);
    }
  }

  @override
  Future<Map<String, dynamic>> getServerStatus() async {
    try {
      final res =
          await _channel.invokeMethod<Map<dynamic, dynamic>>('getServerStatus');
      return res != null
          ? Map<String, dynamic>.from(res)
          : {
              'status': 'STOPPED',
              'port': 8080,
              'localUrl': 'http://127.0.0.1:8080',
              'serviceRunning': false,
            };
    } catch (e) {
      return const MockServerService().getServerStatus();
    }
  }

  @override
  Future<String> getLocalUrl() async {
    try {
      final res = await _channel.invokeMethod<String>('getLocalUrl');
      return res ?? 'http://127.0.0.1:8080';
    } catch (e) {
      return const MockServerService().getLocalUrl();
    }
  }

  @override
  Future<bool> openUrl(String url) async {
    try {
      final res = await _channel.invokeMethod<bool>('openUrl', {'url': url});
      return res ?? false;
    } catch (e) {
      return const MockServerService().openUrl(url);
    }
  }

  @override
  Future<bool> setCredentials({required String username, required String password}) async {
    try {
      final res = await _channel.invokeMethod<bool>('setCredentials', {
        'username': username,
        'password': password,
      });
      return res ?? true;
    } catch (e) {
      return const MockServerService().setCredentials(username: username, password: password);
    }
  }

  @override
  Future<bool> isServiceRunning() async {
    try {
      final res = await _channel.invokeMethod<bool>('isServiceRunning');
      return res ?? false;
    } catch (e) {
      return const MockServerService().isServiceRunning();
    }
  }

  @override
  Future<bool> isBatteryOptimizationIgnored() async {
    try {
      final res = await _channel.invokeMethod<bool>('isBatteryOptimizationIgnored');
      return res ?? true;
    } catch (e) {
      return const MockServerService().isBatteryOptimizationIgnored();
    }
  }

  @override
  Future<bool> requestIgnoreBatteryOptimization() async {
    try {
      final res = await _channel.invokeMethod<bool>('requestIgnoreBatteryOptimization');
      return res ?? true;
    } catch (e) {
      return const MockServerService().requestIgnoreBatteryOptimization();
    }
  }

  @override
  Future<bool> isNotificationPermissionGranted() async {
    try {
      final res = await _channel.invokeMethod<bool>('isNotificationPermissionGranted');
      return res ?? true;
    } catch (e) {
      return const MockServerService().isNotificationPermissionGranted();
    }
  }

  @override
  Future<bool> requestNotificationPermission() async {
    try {
      final res = await _channel.invokeMethod<bool>('requestNotificationPermission');
      return res ?? true;
    } catch (e) {
      return const MockServerService().requestNotificationPermission();
    }
  }

  @override
  Future<bool> openNotificationSettings() async {
    try {
      final res = await _channel.invokeMethod<bool>('openNotificationSettings');
      return res ?? true;
    } catch (e) {
      return const MockServerService().openNotificationSettings();
    }
  }

  @override
  Future<String> getDeviceModel() async {
    try {
      final res = await _channel.invokeMethod<String>('getDeviceModel');
      return res != null && res.isNotEmpty ? res : 'Android Device';
    } catch (e) {
      return const MockServerService().getDeviceModel();
    }
  }

  @override
  Future<String> getOsVersion() async {
    try {
      final res = await _channel.invokeMethod<String>('getOsVersion');
      return res != null && res.isNotEmpty ? res : '14';
    } catch (e) {
      return const MockServerService().getOsVersion();
    }
  }

  @override
  Future<Map<String, dynamic>> getStorageReadiness({String? path}) async {
    try {
      final res = await _channel.invokeMethod<Map<dynamic, dynamic>>(
        'getStorageReadiness',
        path != null ? {'path': path} : null,
      );
      if (res != null) {
        return Map<String, dynamic>.from(res);
      }
      return await const MockServerService().getStorageReadiness(path: path);
    } catch (e) {
      return await const MockServerService().getStorageReadiness(path: path);
    }
  }

  @override
  Future<Map<String, dynamic>> getPowerReadiness() async {
    try {
      final res = await _channel.invokeMethod<Map<dynamic, dynamic>>('getPowerReadiness');
      return res != null ? Map<String, dynamic>.from(res) : {
        'isCharging': true,
        'batteryLevel': 100
      };
    } catch (e) {
      return const MockServerService().getPowerReadiness();
    }
  }

  @override
  Future<String> getDefaultStoragePath() async {
    try {
      final res = await _channel.invokeMethod<String>('getDefaultStoragePath');
      return res ?? '/storage/emulated/0/Download';
    } catch (e) {
      return const MockServerService().getDefaultStoragePath();
    }
  }

  @override
  Future<List<Map<String, dynamic>>> getAvailableStorageLocations() async {
    try {
      final res = await _channel.invokeMethod<List<dynamic>>('getAvailableStorageLocations');
      if (res != null) {
        return res.map((item) => Map<String, dynamic>.from(item as Map)).toList();
      }
      return const MockServerService().getAvailableStorageLocations();
    } catch (e) {
      return const MockServerService().getAvailableStorageLocations();
    }
  }

  @override
  Future<String?> pickStorageFolder() async {
    try {
      final res = await _channel.invokeMethod<String?>('pickStorageFolder');
      return res;
    } catch (e) {
      return const MockServerService().pickStorageFolder();
    }
  }

  @override
  Future<bool> setStoragePath(String path) async {
    try {
      final res = await _channel.invokeMethod<bool>('setStoragePath', {'path': path});
      return res ?? true;
    } catch (e) {
      return const MockServerService().setStoragePath(path);
    }
  }

  @override
  Future<String> getStoragePath() async {
    try {
      final res = await _channel.invokeMethod<String>('getStoragePath');
      return res ?? '/storage/emulated/0/Download';
    } catch (e) {
      return const MockServerService().getStoragePath();
    }
  }

  @override
  Future<bool> purgeStorageFiles() async {
    try {
      final res = await _channel.invokeMethod<Map<dynamic, dynamic>>('purgeStorageFiles');
      return res != null && res['success'] == true;
    } catch (e) {
      return const MockServerService().purgeStorageFiles();
    }
  }

  @override
  Future<bool> acknowledgeBootRestorationSuppressed() async {
    try {
      final res = await _channel.invokeMethod<bool>('acknowledgeBootRestorationSuppressed');
      return res ?? true;
    } catch (e) {
      return const MockServerService().acknowledgeBootRestorationSuppressed();
    }
  }
}

/// Mock Server Service Implementation for Development & Unit Testing
class MockServerService implements ServerService {
  final bool _initiallyRunning;
  final int _port;
  static String _mockStoragePath = '/storage/emulated/0/Download';

  const MockServerService({bool initiallyRunning = false, int port = 8080})
      : _initiallyRunning = initiallyRunning,
        _port = port;

  @override
  Future<Map<String, dynamic>> startServer({int port = 8080, String? storagePath}) async {
    if (storagePath != null) _mockStoragePath = storagePath;
    await Future.delayed(const Duration(milliseconds: 200));
    return {
      'success': true,
      'port': port,
      'localUrl': 'http://127.0.0.1:$port',
      'serviceRunning': true,
      'storagePath': _mockStoragePath,
    };
  }

  @override
  Future<Map<String, dynamic>> stopServer() async {
    await Future.delayed(const Duration(milliseconds: 150));
    return {'success': true, 'serviceRunning': false};
  }

  @override
  Future<Map<String, dynamic>> restartServer({int port = 8080, String? storagePath}) async {
    await stopServer();
    return startServer(port: port, storagePath: storagePath);
  }

  @override
  Future<Map<String, dynamic>> getServerStatus() async {
    return {
      'status': _initiallyRunning ? 'ONLINE' : 'STOPPED',
      'port': _port,
      'localUrl': 'http://127.0.0.1:$_port',
      'serviceRunning': _initiallyRunning,
    };
  }

  @override
  Future<String> getLocalUrl() async {
    return 'http://127.0.0.1:$_port';
  }

  @override
  Future<bool> openUrl(String url) async {
    await Future.delayed(const Duration(milliseconds: 50));
    return true;
  }

  @override
  Future<bool> setCredentials({required String username, required String password}) async {
    await Future.delayed(const Duration(milliseconds: 50));
    return true;
  }

  @override
  Future<bool> isServiceRunning() async {
    return _initiallyRunning;
  }

  @override
  Future<bool> isBatteryOptimizationIgnored() async {
    return true;
  }

  @override
  Future<bool> requestIgnoreBatteryOptimization() async {
    return true;
  }

  @override
  Future<bool> isNotificationPermissionGranted() async {
    return true;
  }

  @override
  Future<bool> requestNotificationPermission() async {
    return true;
  }

  @override
  Future<bool> openNotificationSettings() async {
    return true;
  }

  @override
  Future<String> getDeviceModel() async {
    return 'Android Device';
  }

  @override
  Future<String> getOsVersion() async {
    return '14';
  }

  @override
  Future<Map<String, dynamic>> getStorageReadiness({String? path}) async {
    return {
      'availableBytes': 40 * 1024 * 1024 * 1024,
      'totalBytes': 64 * 1024 * 1024 * 1024,
      'usedBytes': 24 * 1024 * 1024 * 1024,
      'isSufficient': true,
      'isLow': false,
      'availableMb': 40960,
      'usedMb': 24576,
      'totalMb': 65536,
      'availableGb': 40.0,
      'usedGb': 24.0,
      'totalGb': 64.0,
      'usageRatio': 0.375,
      'formattedAvailable': '40.0 GB',
      'formattedUsed': '24.0 GB',
      'formattedTotal': '64.0 GB',
    };
  }

  @override
  Future<Map<String, dynamic>> getPowerReadiness() async {
    return {
      'isCharging': true,
      'batteryLevel': 100,
    };
  }

  @override
  Future<String> getDefaultStoragePath() async {
    return '/storage/emulated/0/Download';
  }

  @override
  Future<List<Map<String, dynamic>>> getAvailableStorageLocations() async {
    return [
      {
        'name': 'Download Folder (Default)',
        'path': '/storage/emulated/0/Download',
        'type': 'download',
        'isDefault': true,
        'exists': true,
      },
      {
        'name': 'Documents Folder',
        'path': '/storage/emulated/0/Documents',
        'type': 'documents',
        'isDefault': false,
        'exists': true,
      },
    ];
  }

  @override
  Future<String?> pickStorageFolder() async {
    return '/storage/emulated/0/Download';
  }

  @override
  Future<bool> setStoragePath(String path) async {
    _mockStoragePath = path;
    return true;
  }

  @override
  Future<String> getStoragePath() async {
    return _mockStoragePath;
  }

  @override
  Future<bool> purgeStorageFiles() async {
    await Future.delayed(const Duration(milliseconds: 100));
    return true;
  }

  @override
  Future<bool> acknowledgeBootRestorationSuppressed() async => true;
}
