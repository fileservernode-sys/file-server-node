import 'dart:async';
import '../../application/camera_state.dart';
import 'camera_hardware_info.dart';

/// Platform thermal status tier derived strictly from Android PowerManager thermal APIs (API 29+).
/// Never inferred from battery temperature or synthetic estimates.
enum ThermalPressureLevel {
  normal,
  warning,
  critical,
  unavailable;

  static ThermalPressureLevel fromString(String? raw) {
    switch (raw?.toUpperCase()) {
      case 'NORMAL':
        return ThermalPressureLevel.normal;
      case 'WARNING':
        return ThermalPressureLevel.warning;
      case 'CRITICAL':
        return ThermalPressureLevel.critical;
      case 'UNAVAILABLE':
      default:
        return ThermalPressureLevel.unavailable;
    }
  }
}

/// Platform memory pressure tier distinguishing OS low-memory watermarks from process JVM heap usage.
enum MemoryPressureLevel {
  normal,
  warning,
  unavailable;

  static MemoryPressureLevel fromString(String? raw) {
    switch (raw?.toUpperCase()) {
      case 'NORMAL':
        return MemoryPressureLevel.normal;
      case 'WARNING':
        return MemoryPressureLevel.warning;
      case 'UNAVAILABLE':
      default:
        return MemoryPressureLevel.unavailable;
    }
  }
}

/// Truthful user-facing resource protection state surfaced by Camera Mode (Phase 21.7.2).
enum ResourceProtectionStatus {
  normal,
  thermalWarning,
  thermalCritical,
  memoryWarning,
  protectionActive,
  telemetryUnavailable;

  String get displayLabel {
    switch (this) {
      case ResourceProtectionStatus.normal:
        return 'Normal';
      case ResourceProtectionStatus.thermalWarning:
        return 'Thermal Warning';
      case ResourceProtectionStatus.thermalCritical:
        return 'Thermal Critical';
      case ResourceProtectionStatus.memoryWarning:
        return 'Memory Warning';
      case ResourceProtectionStatus.protectionActive:
        return 'Resource Protection Active';
      case ResourceProtectionStatus.telemetryUnavailable:
        return 'Telemetry Unavailable';
    }
  }
}

/// Snapshot of thermal & memory telemetry reported by native ResourceProtectionMonitor.
class CameraResourceTelemetry {
  final ThermalPressureLevel thermalLevel;
  final int? thermalStatusCode;
  final bool isThermalAvailable;
  final String? thermalReason;
  final MemoryPressureLevel memoryLevel;
  final bool isMemoryAvailable;
  final String? memoryReason;
  final int? systemAvailableBytes;
  final int? systemTotalBytes;
  final int? systemThresholdBytes;
  final bool? systemLowMemory;
  final bool isSystemMemoryLow;
  final int? processHeapUsedBytes;
  final int? processHeapMaxBytes;
  final bool isProcessHeapHigh;
  final int? generation;
  final int? monitoringGeneration;
  final int timestampMs;

  const CameraResourceTelemetry({
    this.thermalLevel = ThermalPressureLevel.unavailable,
    this.thermalStatusCode,
    this.isThermalAvailable = false,
    this.thermalReason,
    this.memoryLevel = MemoryPressureLevel.unavailable,
    this.isMemoryAvailable = false,
    this.memoryReason,
    this.systemAvailableBytes,
    this.systemTotalBytes,
    this.systemThresholdBytes,
    this.systemLowMemory,
    this.isSystemMemoryLow = false,
    this.processHeapUsedBytes,
    this.processHeapMaxBytes,
    this.isProcessHeapHigh = false,
    this.generation,
    this.monitoringGeneration,
    this.timestampMs = 0,
  });

  const CameraResourceTelemetry.unavailable({
    String? thermalReason = 'TELEMETRY_UNAVAILABLE',
    String? memoryReason = 'TELEMETRY_UNAVAILABLE',
    this.generation,
  })  : thermalLevel = ThermalPressureLevel.unavailable,
        thermalStatusCode = null,
        isThermalAvailable = false,
        thermalReason = thermalReason,
        memoryLevel = MemoryPressureLevel.unavailable,
        isMemoryAvailable = false,
        memoryReason = memoryReason,
        systemAvailableBytes = null,
        systemTotalBytes = null,
        systemThresholdBytes = null,
        systemLowMemory = null,
        isSystemMemoryLow = false,
        processHeapUsedBytes = null,
        processHeapMaxBytes = null,
        isProcessHeapHigh = false,
        monitoringGeneration = null,
        timestampMs = 0;

  factory CameraResourceTelemetry.fromMap(Map<dynamic, dynamic> map) {
    final sysAvail = (map['systemAvailableBytes'] as num?)?.toInt();
    final sysTotal = (map['systemTotalBytes'] as num?)?.toInt();
    final validSys = sysTotal != null &&
        sysTotal > 0 &&
        sysAvail != null &&
        sysAvail >= 0 &&
        sysAvail <= sysTotal;

    return CameraResourceTelemetry(
      thermalLevel: ThermalPressureLevel.fromString(map['thermalLevel'] as String?),
      thermalStatusCode: (map['thermalStatusCode'] as num?)?.toInt(),
      isThermalAvailable: (map['isThermalAvailable'] as bool?) ?? false,
      thermalReason: map['thermalReason'] as String?,
      memoryLevel: validSys
          ? MemoryPressureLevel.fromString(map['memoryLevel'] as String?)
          : MemoryPressureLevel.unavailable,
      isMemoryAvailable: validSys && ((map['isMemoryAvailable'] as bool?) ?? false),
      memoryReason: map['memoryReason'] as String?,
      systemAvailableBytes: validSys ? sysAvail : null,
      systemTotalBytes: validSys ? sysTotal : null,
      systemThresholdBytes: (map['systemThresholdBytes'] as num?)?.toInt(),
      systemLowMemory: map['systemLowMemory'] as bool?,
      isSystemMemoryLow: (map['isSystemMemoryLow'] as bool?) ?? false,
      processHeapUsedBytes: (map['processHeapUsedBytes'] as num?)?.toInt(),
      processHeapMaxBytes: (map['processHeapMaxBytes'] as num?)?.toInt(),
      isProcessHeapHigh: (map['isProcessHeapHigh'] as bool?) ?? false,
      generation: (map['generation'] as num?)?.toInt(),
      monitoringGeneration: (map['monitoringGeneration'] as num?)?.toInt(),
      timestampMs: (map['timestampMs'] as num?)?.toInt() ?? 0,
    );
  }
}

enum ResourceProtectionActionType {
  none,
  reduceFps,
  reduceResolution,
  suspendCapture,
  warnOnly,
}

/// Deterministic, hardware-verified step-down proposal produced by [CameraResourceProtectionPolicy].
class ResourceProtectionDecision {
  final ResourceProtectionActionType actionType;
  final CameraResolutionPreset? targetResolution;
  final int? targetFps;
  final String reason;

  const ResourceProtectionDecision({
    required this.actionType,
    this.targetResolution,
    this.targetFps,
    required this.reason,
  });
}

/// Pure policy evaluating only HAL-verified Camera2 configuration steps (Phase 21.7.2).
///
/// Guarantees:
/// - Never invents capabilities or falls back to an unverified preset.
/// - Prefers FPS reduction before resolution reduction.
/// - Never claims runtime encoder bitrate adaptation (unsupported by MediaCodecEncoder).
class CameraResourceProtectionPolicy {
  static const List<CameraResolutionPreset> _descendingPresets = [
    CameraResolutionPreset.p1080,
    CameraResolutionPreset.p720,
    CameraResolutionPreset.p480,
    CameraResolutionPreset.p360,
  ];

  static const List<int> _standardCandidateFps = [60, 30, 24, 15, 10];

  static int _presetRank(CameraResolutionPreset preset) {
    switch (preset) {
      case CameraResolutionPreset.p1080:
        return 4;
      case CameraResolutionPreset.p720:
        return 3;
      case CameraResolutionPreset.p480:
        return 2;
      case CameraResolutionPreset.p360:
        return 1;
    }
  }

  /// Collects discrete supported FPS targets strictly below [maxExclusive] using actual sensor ranges.
  static List<int> _candidateLowerFps(CameraHardwareInfo hardware, int maxExclusive) {
    final candidates = <int>{};
    for (final f in _standardCandidateFps) {
      if (f > 0 && f < maxExclusive && hardware.supportsFps(f)) {
        candidates.add(f);
      }
    }
    for (final range in hardware.fpsRanges) {
      if (range.max > 0 && range.max < maxExclusive && hardware.supportsFps(range.max)) {
        candidates.add(range.max);
      }
      if (range.min > 0 && range.min < maxExclusive && hardware.supportsFps(range.min)) {
        candidates.add(range.min);
      }
    }
    final sorted = candidates.toList()..sort((a, b) => b.compareTo(a));
    return sorted;
  }

  /// Selects the safest single-step reduction strictly verified by the active sensor's HAL metadata.
  /// Returns [ResourceProtectionActionType.warnOnly] if no lower HAL-verified combination exists.
  static ResourceProtectionDecision selectSupportedStepDown({
    required CameraHardwareInfo? hardware,
    required CameraResolutionPreset currentResolution,
    required int currentFps,
  }) {
    if (hardware == null) {
      return const ResourceProtectionDecision(
        actionType: ResourceProtectionActionType.warnOnly,
        reason: 'Active sensor capabilities unavailable; warning surfaced without blind reconfiguration.',
      );
    }

    // 1. Prefer reducing FPS first at the current resolution if HAL-verified
    for (final lowerFps in _candidateLowerFps(hardware, currentFps)) {
      if (hardware.evaluateCombination(currentResolution, lowerFps) ==
          CombinationSupportStatus.halVerified) {
        return ResourceProtectionDecision(
          actionType: ResourceProtectionActionType.reduceFps,
          targetResolution: currentResolution,
          targetFps: lowerFps,
          reason: 'Reducing frame rate to $lowerFps FPS (${currentResolution.name}) under resource pressure.',
        );
      }
    }

    // 2. Next, step down to a strictly smaller HAL-verified resolution preset
    final currentRank = _presetRank(currentResolution);
    final smallerPresets = _descendingPresets
        .where((p) => _presetRank(p) < currentRank)
        .toList();

    for (final smallerRes in smallerPresets) {
      if (hardware.evaluateCombination(smallerRes, currentFps) ==
          CombinationSupportStatus.halVerified) {
        return ResourceProtectionDecision(
          actionType: ResourceProtectionActionType.reduceResolution,
          targetResolution: smallerRes,
          targetFps: currentFps,
          reason: 'Reducing resolution to ${smallerRes.name} @ $currentFps FPS under resource pressure.',
        );
      }
      for (final lowerFps in _candidateLowerFps(hardware, currentFps)) {
        if (hardware.evaluateCombination(smallerRes, lowerFps) ==
            CombinationSupportStatus.halVerified) {
          return ResourceProtectionDecision(
            actionType: ResourceProtectionActionType.reduceResolution,
            targetResolution: smallerRes,
            targetFps: lowerFps,
            reason: 'Reducing resolution to ${smallerRes.name} @ $lowerFps FPS under resource pressure.',
          );
        }
      }
    }

    return const ResourceProtectionDecision(
      actionType: ResourceProtectionActionType.warnOnly,
      reason: 'Already at minimum HAL-verified capture settings; warning surfaced without unsupported fallback.',
    );
  }

  /// Derives the truthful composite [ResourceProtectionStatus] from discrete signals.
  static ResourceProtectionStatus classifyStatus({
    required ThermalPressureLevel thermalLevel,
    required MemoryPressureLevel memoryLevel,
    required bool isProtectionActive,
  }) {
    if (thermalLevel == ThermalPressureLevel.critical) {
      return ResourceProtectionStatus.thermalCritical;
    }
    if (isProtectionActive) {
      return ResourceProtectionStatus.protectionActive;
    }
    if (thermalLevel == ThermalPressureLevel.warning) {
      return ResourceProtectionStatus.thermalWarning;
    }
    if (memoryLevel == MemoryPressureLevel.warning) {
      return ResourceProtectionStatus.memoryWarning;
    }
    if (thermalLevel == ThermalPressureLevel.unavailable &&
        memoryLevel == MemoryPressureLevel.unavailable) {
      return ResourceProtectionStatus.telemetryUnavailable;
    }
    if (thermalLevel == ThermalPressureLevel.unavailable &&
        memoryLevel == MemoryPressureLevel.normal) {
      // Surface unavailable if primary thermal telemetry is missing on unsupported APIs
      return ResourceProtectionStatus.telemetryUnavailable;
    }
    return ResourceProtectionStatus.normal;
  }
}

/// Optional decoupled telemetry stream contract implemented by PlatformCameraCaptureService
/// so existing mocks implementing CameraCaptureService remain 100% backwards-compatible.
abstract class CameraResourceTelemetrySource {
  Stream<CameraResourceTelemetry> get resourceEvents;
  Future<CameraResourceTelemetry> getResourceTelemetry();
}

/// Test-friendly telemetry source for write-only unit tests.
class MockCameraResourceTelemetrySource implements CameraResourceTelemetrySource {
  final StreamController<CameraResourceTelemetry> _controller =
      StreamController<CameraResourceTelemetry>.broadcast();

  CameraResourceTelemetry currentTelemetry = const CameraResourceTelemetry(
    thermalLevel: ThermalPressureLevel.normal,
    isThermalAvailable: true,
    memoryLevel: MemoryPressureLevel.normal,
    isMemoryAvailable: true,
  );

  void emitTelemetry(CameraResourceTelemetry telemetry) {
    currentTelemetry = telemetry;
    if (!_controller.isClosed) {
      _controller.add(telemetry);
    }
  }

  @override
  Stream<CameraResourceTelemetry> get resourceEvents => _controller.stream;

  @override
  Future<CameraResourceTelemetry> getResourceTelemetry() async => currentTelemetry;

  void dispose() {
    _controller.close();
  }
}
