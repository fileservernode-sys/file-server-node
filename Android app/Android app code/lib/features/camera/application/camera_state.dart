import 'dart:async';
import 'dart:convert';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../domain/entities/camera_hardware_info.dart';
import '../domain/entities/camera_connection_status.dart';
import '../domain/services/camera_hardware_service.dart';
import '../domain/services/camera_permission_service.dart';
import '../domain/services/camera_registration_service.dart';
import '../domain/services/camera_status_reconciliation_service.dart';
import 'camera_providers.dart';
import '../../device/domain/services/device_identity_service.dart';
import 'package:flutter/widgets.dart';
import '../../../../core/config/app_config.dart';
import '../../../../core/storage/secure_storage_service.dart';
import '../../auth/application/auth_state.dart';
import '../domain/entities/camera_media_transport_foundation.dart';
import '../domain/services/camera_capture_service.dart';
import '../domain/services/camera_connection_recovery_coordinator.dart';
import '../domain/entities/camera_resource_protection.dart';

/// Typed Camera Lifecycle States aligned with ZdexCloud Backend Lifecycle Schema
enum CameraLifecycleStatus {
  notConfigured,
  offline,
  connecting,
  online,
  streaming,
  reconnecting,
  error,
}

/// Supported physical camera lens facings (user preference)
enum CameraLensFacing {
  back,
  front,
}

/// Supported streaming resolution presets (user preference)
enum CameraResolutionPreset {
  p360,
  p480,
  p720,
  p1080,
}

/// User feedback action status for camera settings configuration (Phase 21.6.3)
enum CameraConfigurationActionStatus {
  /// Configuration is synced and idle
  idle,

  /// Asynchronously applying or validating configuration
  applying,

  /// Configuration was successfully applied / persisted
  applied,

  /// Requested configuration is unsupported by the active sensor HAL
  unavailable,

  /// Configuration changed while capturing; capture restart required to take effect
  restartRequired,

  /// Camera permission is required to discover hardware or configure sensor
  permissionRequired,

  /// Configuration application or persistence failed
  failed;

  bool get isIdle => this == idle;
  bool get isApplying => this == applying;
  bool get isApplied => this == applied;
  bool get isUnavailable => this == unavailable;
  bool get isRestartRequired => this == restartRequired;
  bool get isPermissionRequired => this == permissionRequired;
  bool get isFailed => this == failed;

  String get displayLabel {
    switch (this) {
      case CameraConfigurationActionStatus.idle:
        return 'Configuration Synced';
      case CameraConfigurationActionStatus.applying:
        return 'Applying Configuration...';
      case CameraConfigurationActionStatus.applied:
        return 'Configuration Applied';
      case CameraConfigurationActionStatus.unavailable:
        return 'Configuration Unavailable';
      case CameraConfigurationActionStatus.restartRequired:
        return 'Restart Required';
      case CameraConfigurationActionStatus.permissionRequired:
        return 'Camera Permission Required';
      case CameraConfigurationActionStatus.failed:
        return 'Configuration Failed';
    }
  }
}

/// Local user-configured Camera preferences (Phase 21.6.3 / 21.6.3.1).
///
/// Strictly decoupled from authentication credentials and backend state.
/// Contains ONLY legitimate user preferences:
/// - lensFacing (front / back)
/// - resolution (p360, p480, p720, p1080)
/// - fps (15, 30)
/// - audioEnabled (bool, future preference without operational capture effect)
/// - cameraName (String)
/// - isHardwareVerified (bool)
/// - isValidCombination (bool)
@immutable
class CameraSettingsPreferences {
  final CameraLensFacing lensFacing;
  final CameraResolutionPreset resolution;
  final int fps;
  final bool audioEnabled;
  final String cameraName;
  final bool isHardwareVerified;
  final bool isValidCombination;

  const CameraSettingsPreferences({
    this.lensFacing = CameraLensFacing.back,
    this.resolution = CameraResolutionPreset.p720,
    this.fps = 30,
    this.audioEnabled = false,
    this.cameraName = 'Android Security Camera',
    this.isHardwareVerified = false,
    this.isValidCombination = false,
  });

  /// Deterministic default preferences based strictly on discovered hardware capabilities (Phase 21.6.3.1).
  ///
  /// Never claims a configuration is hardware-verified or valid if metadata does not support it.
  /// If hardware is empty or no supported resolution/FPS combination exists, returns a safe UI fallback
  /// with isHardwareVerified: false and isValidCombination: false.
  factory CameraSettingsPreferences.deterministicDefault(List<CameraHardwareInfo> hardware) {
    if (hardware.isEmpty) {
      return const CameraSettingsPreferences(
        lensFacing: CameraLensFacing.back,
        resolution: CameraResolutionPreset.p720,
        fps: 30,
        audioEnabled: false,
        cameraName: 'Android Security Camera',
        isHardwareVerified: false,
        isValidCombination: false,
      );
    }

    // Try back cameras first, then front, then any discovered sensor
    final sortedCameras = [
      ...hardware.where((c) => c.lensFacing == CameraLensFacing.back),
      ...hardware.where((c) => c.lensFacing == CameraLensFacing.front),
      ...hardware.where((c) =>
          c.lensFacing != CameraLensFacing.back &&
          c.lensFacing != CameraLensFacing.front),
    ];

    const preferredResolutions = [
      CameraResolutionPreset.p720,
      CameraResolutionPreset.p480,
      CameraResolutionPreset.p360,
      CameraResolutionPreset.p1080,
    ];

    const preferredFps = [30, 15];

    for (final cam in sortedCameras) {
      final supportedResolutions =
          preferredResolutions.where(cam.supportsResolutionPreset).toList();
      if (supportedResolutions.isEmpty) continue;

      final supportedFpsList = preferredFps.where(cam.supportsFps).toList();
      if (supportedFpsList.isEmpty) continue;

      for (final res in supportedResolutions) {
        for (final fps in supportedFpsList) {
          final comboStatus = cam.evaluateCombination(res, fps);
          if (comboStatus != CombinationSupportStatus.unsupported) {
            return CameraSettingsPreferences(
              lensFacing: cam.lensFacing,
              resolution: res,
              fps: fps,
              audioEnabled: false,
              cameraName: 'Android Security Camera',
              isHardwareVerified:
                  comboStatus == CombinationSupportStatus.halVerified,
              isValidCombination: true,
            );
          }
        }
      }
    }

    // No valid combination exists across any discovered camera
    final fallbackCam = sortedCameras.first;
    return CameraSettingsPreferences(
      lensFacing: fallbackCam.lensFacing,
      resolution: CameraResolutionPreset.p720,
      fps: 30,
      audioEnabled: false,
      cameraName: 'Android Security Camera',
      isHardwareVerified: false,
      isValidCombination: false,
    );
  }

  Map<String, dynamic> toJson() => {
        'lensFacing': lensFacing == CameraLensFacing.front ? 'FRONT' : 'BACK',
        'resolution': resolution.name,
        'fps': fps,
        'audioEnabled': audioEnabled,
        'cameraName': cameraName,
        'isHardwareVerified': isHardwareVerified,
        'isValidCombination': isValidCombination,
        'version': 1,
      };

  factory CameraSettingsPreferences.fromJson(Map<String, dynamic> json) {
    final lensStr = (json['lensFacing'] as String?)?.toUpperCase();
    final lens =
        lensStr == 'FRONT' ? CameraLensFacing.front : CameraLensFacing.back;

    final resStr = json['resolution'] as String?;
    final res = CameraResolutionPreset.values.firstWhere(
      (p) => p.name == resStr,
      orElse: () => CameraResolutionPreset.p720,
    );

    final rawFps = json['fps'];
    final fps = (rawFps is num) ? rawFps.toInt() : 30;
    final safeFps = (fps == 15 || fps == 30) ? fps : 30;

    final audio = (json['audioEnabled'] as bool?) ?? false;
    final name = (json['cameraName'] as String?)?.trim();
    final safeName =
        (name != null && name.isNotEmpty) ? name : 'Android Security Camera';

    final isHwVerified = (json['isHardwareVerified'] as bool?) ?? false;
    final isValidCombo = (json['isValidCombination'] as bool?) ?? true;

    return CameraSettingsPreferences(
      lensFacing: lens,
      resolution: res,
      fps: safeFps,
      audioEnabled: audio,
      cameraName: safeName,
      isHardwareVerified: isHwVerified,
      isValidCombination: isValidCombo,
    );
  }

  @override
  bool operator ==(Object other) =>
      identical(this, other) ||
      other is CameraSettingsPreferences &&
          runtimeType == other.runtimeType &&
          lensFacing == other.lensFacing &&
          resolution == other.resolution &&
          fps == other.fps &&
          audioEnabled == other.audioEnabled &&
          cameraName == other.cameraName &&
          isHardwareVerified == other.isHardwareVerified &&
          isValidCombination == other.isValidCombination;

  @override
  int get hashCode => Object.hash(
        lensFacing,
        resolution,
        fps,
        audioEnabled,
        cameraName,
        isHardwareVerified,
        isValidCombination,
      );
}

/// Immutable Presentation State for ZdexCloud Camera Mode
///
/// NOTE: Architectural decoupling:
/// 1. User preferences (lens, resolution, fps, audio preference)
/// 2. Hardware-reported capabilities (discovered Camera2 characteristics)
/// 3. Granted permissions (Camera, optional Microphone)
/// 4. Camera lifecycle status (notConfigured, offline, online, streaming)
/// 5. Actual streaming state
/// Explicit capture authorization status based on HAL evidence (Phase 21.6.3.2)
enum CaptureAuthorizationStatus {
  /// Configuration is fully verified by Camera2 HAL timing metadata and authorized to capture
  halVerified,

  /// Configuration is supported by resolution map and AE ranges, but lacks HAL min-frame-duration verification.
  /// Retained as a provisional preference, but NOT authorized to start capture under strict HAL verification policy.
  supportedUnverified,

  /// Joint combination of resolution and FPS is physically unsupported by the sensor
  unsupported,

  /// Camera hardware has not been discovered, permission is missing, or active camera is null
  unavailable;

  bool get isAuthorized => this == CaptureAuthorizationStatus.halVerified;
  bool get isProvisional => this == CaptureAuthorizationStatus.supportedUnverified;
  bool get isUnsupported => this == CaptureAuthorizationStatus.unsupported;
  bool get isUnavailable => this == CaptureAuthorizationStatus.unavailable;
}

/// Unified presentation and lifecycle state for the Android Security Camera feature
@immutable
class CameraState {
  final CameraLifecycleStatus status;
  final String cameraName;
  final String? cameraId;
  final String? deviceId;
  final CameraLensFacing selectedLens;
  final CameraResolutionPreset selectedResolution;
  final int targetFps;
  final bool audioEnabled;
  final int activeViewersCount;
  final DateTime? lastSeenAt;
  final String? errorMessage;
  final bool isConfigured;
  final bool isProcessing;

  // Granular Permission States (Phase 21.3)
  final CameraPermissionStatus cameraPermission;
  final CameraPermissionStatus microphonePermission;

  // Hardware Discovery Capabilities (Phase 21.3 / 21.3.1)
  final List<CameraHardwareInfo> hardwareCameras;
  final String? selectedCameraId;
  final bool isDiscoveringHardware;
  final String? hardwareDiscoveryError;

  // Backend Registration States (Phase 21.3 / 21.3.1)
  final bool isRegistering;
  final String? registrationError;
  final bool isRegistered;
  final String? successMessage;

  // Native Camera2 Capture States (Phase 21.4)
  final CameraCaptureStatus captureStatus;
  final int? textureId;
  final String? activeCaptureCameraId;
  final String? activeCaptureLens;
  final int? activeCaptureWidth;
  final int? activeCaptureHeight;
  final int? activeCaptureFps;
  final bool isEncoderActive;
  final String codecName;
  final String codecAcceleration;
  final bool isHardwareAcceleratedEncoder;
  final bool isCaptureRequestStarted;
  final bool hasPreviewFrame;
  final String? captureError;
  final String? captureErrorCode;

  // Phase 21.5.1.2 Decoupled Capture & Preview State Dimensions
  final bool isCameraDeviceOpened;
  final bool isSessionConfigured;
  final bool isPreviewAttached;
  final bool isRemoteStreamingActive;
  final bool isDegraded;
  final String? degradedReason;

  // Phase 21.6.1 Decoupled Connection Status & Reconciliation Model
  final CameraConnectionStatusModel connectionStatus;

  // Phase 21.6.3 Camera Settings & Action Status
  final CameraConfigurationActionStatus configurationStatus;
  final String? configurationMessage;

  // Phase 21.6.3.2 Native Camera Identity Confirmation
  final bool isNativeCameraIdVerified;
  final bool isNativeLensFacingVerified;

  // Phase 21.7.2 Thermal & Memory Resource Protection (strictly separate from user preferences)
  final ThermalPressureLevel thermalPressureLevel;
  final MemoryPressureLevel memoryPressureLevel;
  final bool isResourceProtectionActive;
  final bool isCapturePausedByResourceSafety;
  final CameraResolutionPreset? protectedCaptureResolution;
  final int? protectedCaptureFps;
  final String? resourceProtectionMessage;
  final bool isSystemMemoryLow;
  final bool isProcessHeapHigh;

  const CameraState({
    this.status = CameraLifecycleStatus.notConfigured,
    this.cameraName = 'Android Security Camera',
    this.cameraId,
    this.deviceId,
    this.selectedLens = CameraLensFacing.back,
    this.selectedResolution = CameraResolutionPreset.p720,
    this.targetFps = 30,
    this.audioEnabled = false,
    this.activeViewersCount = 0,
    this.lastSeenAt,
    this.errorMessage,
    this.isConfigured = false,
    this.isProcessing = false,
    this.cameraPermission = CameraPermissionStatus.notDetermined,
    this.microphonePermission = CameraPermissionStatus.notDetermined,
    this.hardwareCameras = const [],
    this.selectedCameraId,
    this.isDiscoveringHardware = false,
    this.hardwareDiscoveryError,
    this.isRegistering = false,
    this.registrationError,
    this.isRegistered = false,
    this.successMessage,
    this.captureStatus = CameraCaptureStatus.idle,
    this.textureId,
    this.activeCaptureCameraId,
    this.activeCaptureLens,
    this.activeCaptureWidth,
    this.activeCaptureHeight,
    this.activeCaptureFps,
    this.isEncoderActive = false,
    this.codecName = 'NONE',
    this.codecAcceleration = 'UNVERIFIED',
    this.isHardwareAcceleratedEncoder = false,
    this.isCaptureRequestStarted = false,
    this.hasPreviewFrame = false,
    this.captureError,
    this.captureErrorCode,
    this.isCameraDeviceOpened = false,
    this.isSessionConfigured = false,
    this.isPreviewAttached = false,
    this.isRemoteStreamingActive = false,
    this.isDegraded = false,
    this.degradedReason,
    this.connectionStatus = const CameraConnectionStatusModel(),
    this.configurationStatus = CameraConfigurationActionStatus.idle,
    this.configurationMessage,
    this.isNativeCameraIdVerified = false,
    this.isNativeLensFacingVerified = false,
    this.thermalPressureLevel = ThermalPressureLevel.unavailable,
    this.memoryPressureLevel = MemoryPressureLevel.unavailable,
    this.isResourceProtectionActive = false,
    this.isCapturePausedByResourceSafety = false,
    this.protectedCaptureResolution,
    this.protectedCaptureFps,
    this.resourceProtectionMessage,
    this.isSystemMemoryLow = false,
    this.isProcessHeapHigh = false,
  });

  /// Whether camera hardware capture is actually active (distinct from preview presentation)
  bool get isCaptureActive => captureStatus.isCapturing;

  /// Whether Flutter preview is receiving frames (requires both attachment and frame verification)
  bool get isPreviewReceivingFrames => hasPreviewFrame && isPreviewAttached;

  /// Whether camera permission is currently granted
  bool get hasCameraPermission =>
      cameraPermission == CameraPermissionStatus.granted;

  /// Whether camera permission was permanently denied (Never ask again)
  bool get isCameraPermissionPermanentlyDenied =>
      cameraPermission == CameraPermissionStatus.permanentlyDenied;

  /// Whether microphone permission is currently granted
  bool get hasMicrophonePermission =>
      microphonePermission == CameraPermissionStatus.granted;

  /// Whether microphone permission was permanently denied
  bool get isMicrophonePermissionPermanentlyDenied =>
      microphonePermission == CameraPermissionStatus.permanentlyDenied;

  /// Whether camera hardware capabilities have been discovered via Camera2
  bool get hasDiscoveredHardware => hardwareCameras.isNotEmpty;

  /// Resolves the discovered hardware characteristics for the currently selected lens/sensor (Phase 21.6.3.1)
  CameraHardwareInfo? get currentHardwareCamera {
    if (hardwareCameras.isEmpty) return null;
    if (selectedCameraId != null) {
      final exact = hardwareCameras.where(
        (c) => c.cameraId == selectedCameraId && c.lensFacing == selectedLens,
      ).firstOrNull;
      if (exact != null) return exact;
    }
    final lensMatch = hardwareCameras.where(
      (c) => c.lensFacing == selectedLens,
    ).firstOrNull;
    if (lensMatch != null) return lensMatch;

    if (selectedCameraId != null) {
      final idMatch = hardwareCameras.where(
        (c) => c.cameraId == selectedCameraId,
      ).firstOrNull;
      if (idMatch != null) return idMatch;
    }

    return null;
  }

  /// Evaluates joint resolution and FPS compatibility for the active sensor
  CombinationSupportStatus get combinationSupportStatus {
    final current = currentHardwareCamera;
    if (current == null) {
      return CombinationSupportStatus.unsupported;
    }
    return current.evaluateCombination(selectedResolution, targetFps);
  }

  /// Explicit capture-start authorization status based on HAL evidence (Phase 21.6.3.2)
  CaptureAuthorizationStatus get captureAuthorizationStatus {
    if (!hasDiscoveredHardware || currentHardwareCamera == null) {
      return CaptureAuthorizationStatus.unavailable;
    }
    final cam = currentHardwareCamera!;
    if (!cam.supportsResolutionPreset(selectedResolution) || !cam.supportsFps(targetFps)) {
      return CaptureAuthorizationStatus.unsupported;
    }
    final combo = cam.evaluateCombination(selectedResolution, targetFps);
    switch (combo) {
      case CombinationSupportStatus.halVerified:
        return CaptureAuthorizationStatus.halVerified;
      case CombinationSupportStatus.supportedUnverified:
        return CaptureAuthorizationStatus.supportedUnverified;
      case CombinationSupportStatus.unsupported:
        return CaptureAuthorizationStatus.unsupported;
    }
  }

  /// Explicit capture-start authorization rule (Phase 21.6.3.2):
  /// Requires HAL-verified capabilities. Unverified configurations fail closed before native capture call.
  bool get isCaptureAuthorized => captureAuthorizationStatus.isAuthorized;

  /// Whether current configuration is authorized for native capture startup (Phase 21.6.3.2)
  bool get isConfigurationValidForCapture => isCaptureAuthorized;

  /// Whether current configuration is fully verified by Camera2 HAL timing metadata (Phase 21.6.3.1)
  bool get isHardwareVerifiedConfiguration =>
      captureAuthorizationStatus == CaptureAuthorizationStatus.halVerified;

  /// Whether the configuration is valid as a user preference selection (can be saved/restored)
  bool get isPreferenceValid =>
      captureAuthorizationStatus == CaptureAuthorizationStatus.halVerified ||
      captureAuthorizationStatus == CaptureAuthorizationStatus.supportedUnverified;

  /// Human-readable label for combination support status
  String get combinationSupportLabel {
    switch (combinationSupportStatus) {
      case CombinationSupportStatus.halVerified:
        return 'HAL Verified';
      case CombinationSupportStatus.supportedUnverified:
        return 'Preference (Unverified by HAL)';
      case CombinationSupportStatus.unsupported:
        return 'Unsupported by Sensor';
    }
  }

  /// Human-readable label distinguishing preference, unverified, verified, and unavailable (Phase 21.6.3.2)
  String get captureAuthorizationLabel {
    switch (captureAuthorizationStatus) {
      case CaptureAuthorizationStatus.halVerified:
        return 'HAL-verified configuration';
      case CaptureAuthorizationStatus.supportedUnverified:
        return 'Hardware-supported (Unverified by HAL)';
      case CaptureAuthorizationStatus.unsupported:
        return 'Unsupported configuration';
      case CaptureAuthorizationStatus.unavailable:
        return 'Capture unavailable';
    }
  }

  /// Whether a specific lens facing is physically present on the device (Phase 21.6.3.1)
  bool isLensAvailable(CameraLensFacing lens) {
    if (hardwareCameras.isEmpty) return false;
    return hardwareCameras.any((c) => c.lensFacing == lens);
  }

  /// Whether a resolution preset is supported by the active camera sensor (Phase 21.6.3.1)
  bool isResolutionSupported(CameraResolutionPreset preset) {
    final current = currentHardwareCamera;
    if (current == null) return false;
    return current.supportsResolutionPreset(preset);
  }

  /// Whether an FPS option is supported by the active camera sensor (Phase 21.6.3.1)
  bool isFpsSupported(int fps) {
    final current = currentHardwareCamera;
    if (current == null) return false;
    return current.supportsFps(fps);
  }

  /// Human-readable resolution preference label
  String get displayResolution {
    switch (selectedResolution) {
      case CameraResolutionPreset.p360:
        return '360p (640x360)';
      case CameraResolutionPreset.p480:
        return '480p (854x480)';
      case CameraResolutionPreset.p720:
        return '720p (1280x720)';
      case CameraResolutionPreset.p1080:
        return '1080p (1920x1080)';
    }
  }

  /// Compact resolution tag
  String get resolutionTag {
    switch (selectedResolution) {
      case CameraResolutionPreset.p360:
        return '360p';
      case CameraResolutionPreset.p480:
        return '480p';
      case CameraResolutionPreset.p720:
        return '720p';
      case CameraResolutionPreset.p1080:
        return '1080p';
    }
  }

  /// Human-readable lens preference label
  String get displayLens {
    switch (selectedLens) {
      case CameraLensFacing.back:
        return 'Back (Primary)';
      case CameraLensFacing.front:
        return 'Front (Selfie)';
    }
  }

  /// Human-readable lifecycle status label
  String get statusLabel {
    switch (status) {
      case CameraLifecycleStatus.notConfigured:
        return 'NOT CONFIGURED';
      case CameraLifecycleStatus.offline:
        return 'OFFLINE';
      case CameraLifecycleStatus.connecting:
        return 'CONNECTING';
      case CameraLifecycleStatus.online:
        return 'ONLINE';
      case CameraLifecycleStatus.streaming:
        return 'STREAMING';
      case CameraLifecycleStatus.reconnecting:
        return 'RECONNECTING';
      case CameraLifecycleStatus.error:
        return 'ERROR';
    }
  }

  /// Formatted viewer count string with honest telemetry fallback
  String get displayViewersCount => connectionStatus.displayViewerCount;

  /// Whether camera is actively broadcasting live video to remote viewers.
  ///
  /// FIVE MANDATORY PRECONDITIONS (Phase 21.6.1.1.2):
  /// 1. Explicit Phase 22 media certification (enforced fail-closed gate).
  /// 2. Signaling socket is connected.
  /// 3. Backend status is confirmed STREAMING.
  /// 4. Local Camera2 capture is actively running.
  /// 5. Camera registration is verified.
  ///
  /// Pre-Phase-22: Unconditionally false in production.
  bool get isStreaming => connectionStatus.isRemoteViewingAvailable;

  /// Whether camera hardware and signaling are connected
  bool get isOnline =>
      connectionStatus.isOnline ||
      status == CameraLifecycleStatus.online ||
      status == CameraLifecycleStatus.streaming;

  /// Whether local Camera2 hardware capture is actively running
  bool get isLocallyCapturing => connectionStatus.isLocallyCapturing;

  /// Whether remote viewing is actively available (Phase 21.6.1.1.2)
  /// Strictly requires verified media transport (Phase 22), active signaling,
  /// backend-confirmed streaming, active local capture, AND verified registration.
  bool get isRemoteViewingAvailable => connectionStatus.isRemoteViewingAvailable;

  /// Whether backend connection status is stale
  bool get isStatusStale => connectionStatus.isStale;

  /// Whether remote media transport is verified and certified (Phase 22 gate)
  bool get isMediaTransportCertified => connectionStatus.isMediaTransportCertified;

  /// Authoritative backend boolean indicating whether there are active streaming sessions
  bool? get hasActiveSessions => connectionStatus.hasActiveSessions;

  /// Authoritative active viewer count reported by backend (nullable when unqueried/unavailable)
  int? get activeViewerCountOrNull => connectionStatus.activeViewerCount;

  /// Backend timestamp when camera record was last updated
  DateTime? get backendUpdatedAt => connectionStatus.backendUpdatedAt;

  /// Local timestamp when status was last successfully reconciled
  DateTime? get lastReconciledAt => connectionStatus.lastReconciledAt;

  /// Composite honest status label
  String get compositeStatusLabel => connectionStatus.compositeSummaryLabel;

  /// Whether encoder is platform-reported hardware accelerated (API 29+)
  bool get isHardwareAcceleratedCodec =>
      codecAcceleration.toUpperCase() == 'HARDWARE';

  /// Whether encoder is verified software-only
  bool get isSoftwareCodec =>
      codecAcceleration.toUpperCase() == 'SOFTWARE';

  /// Whether encoder acceleration cannot be verified by platform APIs (e.g. pre-API 29)
  bool get isUnverifiedCodec =>
      codecAcceleration.toUpperCase() == 'UNVERIFIED';

  /// Returns the transport & codec acceleration status label for UI display.
  /// Explicitly denotes platform-reported hardware classification to avoid
  /// claiming unverified physical hardware execution (Phase 21.4.3).
  String get transportStatusLabel {
    if (!isCapturing) return 'VIEWERS: NOT CONNECTED';
    if (!isEncoderActive) return 'PREVIEW ONLY • TRANSPORT OFFLINE';
    if (isHardwareAcceleratedCodec) {
      return 'HW H.264 (PLATFORM-REPORTED) • TRANSPORT OFFLINE';
    }
    if (isSoftwareCodec) {
      return 'SW H.264 • TRANSPORT OFFLINE';
    }
    return 'H.264 (ACCELERATION UNVERIFIED) • TRANSPORT OFFLINE';
  }

  /// Whether actual preview frames have been received on the preview texture
  bool get isPreviewReady => isCapturing && hasPreviewFrame;

  /// Whether native camera hardware is actively capturing and previewing
  bool get isCapturing =>
      captureStatus == CameraCaptureStatus.capturing && textureId != null;

  /// Whether camera is opening or configuring hardware capture
  bool get isOpeningCapture =>
      captureStatus == CameraCaptureStatus.opening ||
      captureStatus == CameraCaptureStatus.configuring;

  /// Whether capture encountered an error
  bool get hasCaptureError =>
      captureStatus == CameraCaptureStatus.error ||
      captureError != null ||
      captureErrorCode != null;

  /// Truthful composite resource protection status (Phase 21.7.2)
  ResourceProtectionStatus get resourceProtectionStatus =>
      CameraResourceProtectionPolicy.classifyStatus(
        thermalLevel: thermalPressureLevel,
        memoryLevel: memoryPressureLevel,
        isProtectionActive: isResourceProtectionActive,
      );

  /// Active capture resolution preset after accounting for temporary safety protection
  CameraResolutionPreset get effectiveCaptureResolution =>
      protectedCaptureResolution ?? selectedResolution;

  /// Active capture FPS after accounting for temporary safety protection
  int get effectiveCaptureFps => protectedCaptureFps ?? targetFps;

  /// Whether capture is actively running with parameters different from requested preferences (Phase 21.6.3 / Phase 21.6.3.1)
  bool get isRestartRequired {
    if (!isCapturing) return false;
    final current = currentHardwareCamera;
    if (current == null) return false;

    // 1. Verify physical / logical camera ID
    if (selectedCameraId != null &&
        activeCaptureCameraId != null &&
        activeCaptureCameraId != selectedCameraId) {
      return true;
    }

    // 2. Verify lens facing
    if (activeCaptureLens != null) {
      final currentLensStr =
          selectedLens == CameraLensFacing.front ? 'FRONT' : 'BACK';
      if (activeCaptureLens!.toUpperCase() != currentLensStr) {
        return true;
      }
    }

    // 3. Verify resolution dimensions against effective (protected or preferred) resolution
    final expectedPreset = effectiveCaptureResolution;
    final expectedFps = effectiveCaptureFps;
    final matchingResolutions =
        current.resolutions.where((r) => r.matchesPreset(expectedPreset)).toList();
    if (matchingResolutions.isNotEmpty) {
      final expectedWidth = matchingResolutions.first.width;
      final expectedHeight = matchingResolutions.first.height;
      final isResDifferent =
          (activeCaptureWidth != null && activeCaptureWidth != expectedWidth) ||
          (activeCaptureHeight != null && activeCaptureHeight != expectedHeight);
      if (isResDifferent) return true;
    }

    // 4. Verify framerate
    final isFpsDifferent =
        activeCaptureFps != null && activeCaptureFps != expectedFps;

    return isFpsDifferent;
  }

  /// Truthful summary of active running capture vs idle preference (Phase 21.6.3 / Phase 21.6.3.1 / Phase 21.7.2)
  String get activeConfigurationSummary {
    if (isCapturing) {
      final w = activeCaptureWidth ?? 1280;
      final h = activeCaptureHeight ?? 720;
      final f = activeCaptureFps ?? effectiveCaptureFps;
      final camId = activeCaptureCameraId != null ? ' (ID $activeCaptureCameraId)' : '';
      final lens = activeCaptureLens ?? displayLens;
      final protectionTag = isResourceProtectionActive ? ' • Protected' : '';
      return 'Active Capture: ${w}x${h} @ $f FPS • $lens$camId • $codecName ($codecAcceleration) • Video Only$protectionTag';
    }
    final verifiedStr = isHardwareVerifiedConfiguration
        ? 'HAL Verified'
        : (isConfigurationValidForCapture ? 'Unverified by HAL' : 'Unsupported');
    return 'Configured Preference: $displayResolution @ $targetFps FPS • $displayLens ($verifiedStr)';
  }

  CameraState copyWith({
    CameraLifecycleStatus? status,
    String? cameraName,
    String? cameraId,
    String? deviceId,
    CameraLensFacing? selectedLens,
    CameraResolutionPreset? selectedResolution,
    int? targetFps,
    bool? audioEnabled,
    int? activeViewersCount,
    DateTime? lastSeenAt,
    String? errorMessage,
    bool clearErrorMessage = false,
    bool? isConfigured,
    bool? isProcessing,
    CameraPermissionStatus? cameraPermission,
    CameraPermissionStatus? microphonePermission,
    List<CameraHardwareInfo>? hardwareCameras,
    String? selectedCameraId,
    bool? isDiscoveringHardware,
    String? hardwareDiscoveryError,
    bool? isRegistering,
    String? registrationError,
    bool? isRegistered,
    String? successMessage,
    CameraCaptureStatus? captureStatus,
    int? textureId,
    bool clearTextureId = false,
    String? activeCaptureCameraId,
    bool clearActiveCaptureCameraId = false,
    String? activeCaptureLens,
    bool clearActiveCaptureLens = false,
    int? activeCaptureWidth,
    int? activeCaptureHeight,
    int? activeCaptureFps,
    bool? isEncoderActive,
    String? codecName,
    String? codecAcceleration,
    bool? isHardwareAcceleratedEncoder,
    bool? isCaptureRequestStarted,
    bool? hasPreviewFrame,
    String? captureError,
    String? captureErrorCode,
    bool clearCaptureError = false,
    bool? isCameraDeviceOpened,
    bool? isSessionConfigured,
    bool? isPreviewAttached,
    bool? isRemoteStreamingActive,
    bool? isDegraded,
    String? degradedReason,
    CameraConnectionStatusModel? connectionStatus,
    CameraConfigurationActionStatus? configurationStatus,
    String? configurationMessage,
    bool clearConfigurationMessage = false,
    bool? isNativeCameraIdVerified,
    bool? isNativeLensFacingVerified,
    ThermalPressureLevel? thermalPressureLevel,
    MemoryPressureLevel? memoryPressureLevel,
    bool? isResourceProtectionActive,
    bool? isCapturePausedByResourceSafety,
    CameraResolutionPreset? protectedCaptureResolution,
    int? protectedCaptureFps,
    bool clearProtectedCapture = false,
    String? resourceProtectionMessage,
    bool clearResourceProtectionMessage = false,
    bool? isSystemMemoryLow,
    bool? isProcessHeapHigh,
  }) {
    return CameraState(
      status: status ?? this.status,
      cameraName: cameraName ?? this.cameraName,
      cameraId: cameraId ?? this.cameraId,
      deviceId: deviceId ?? this.deviceId,
      selectedLens: selectedLens ?? this.selectedLens,
      selectedResolution: selectedResolution ?? this.selectedResolution,
      targetFps: targetFps ?? this.targetFps,
      audioEnabled: audioEnabled ?? this.audioEnabled,
      activeViewersCount: activeViewersCount ?? this.activeViewersCount,
      lastSeenAt: lastSeenAt ?? this.lastSeenAt,
      errorMessage: clearErrorMessage ? null : (errorMessage ?? this.errorMessage),
      isConfigured: isConfigured ?? this.isConfigured,
      isProcessing: isProcessing ?? this.isProcessing,
      cameraPermission: cameraPermission ?? this.cameraPermission,
      microphonePermission:
          microphonePermission ?? this.microphonePermission,
      hardwareCameras: hardwareCameras ?? this.hardwareCameras,
      selectedCameraId: selectedCameraId ?? this.selectedCameraId,
      isDiscoveringHardware:
          isDiscoveringHardware ?? this.isDiscoveringHardware,
      hardwareDiscoveryError: hardwareDiscoveryError,
      isRegistering: isRegistering ?? this.isRegistering,
      registrationError: registrationError,
      isRegistered: isRegistered ?? this.isRegistered,
      successMessage: successMessage,
      captureStatus: captureStatus ?? this.captureStatus,
      textureId: clearTextureId ? null : (textureId ?? this.textureId),
      activeCaptureCameraId: clearActiveCaptureCameraId
          ? null
          : (activeCaptureCameraId ?? this.activeCaptureCameraId),
      activeCaptureLens: clearActiveCaptureLens
          ? null
          : (activeCaptureLens ?? this.activeCaptureLens),
      activeCaptureWidth: activeCaptureWidth ?? this.activeCaptureWidth,
      activeCaptureHeight: activeCaptureHeight ?? this.activeCaptureHeight,
      activeCaptureFps: activeCaptureFps ?? this.activeCaptureFps,
      isEncoderActive: isEncoderActive ?? this.isEncoderActive,
      codecName: codecName ?? this.codecName,
      codecAcceleration: codecAcceleration ?? this.codecAcceleration,
      isHardwareAcceleratedEncoder: isHardwareAcceleratedEncoder ?? this.isHardwareAcceleratedEncoder,
      isCaptureRequestStarted: isCaptureRequestStarted ?? this.isCaptureRequestStarted,
      hasPreviewFrame: hasPreviewFrame ?? this.hasPreviewFrame,
      captureError: clearCaptureError ? null : (captureError ?? this.captureError),
      captureErrorCode: clearCaptureError ? null : (captureErrorCode ?? this.captureErrorCode),
      isCameraDeviceOpened: isCameraDeviceOpened ?? this.isCameraDeviceOpened,
      isSessionConfigured: isSessionConfigured ?? this.isSessionConfigured,
      isPreviewAttached: isPreviewAttached ?? this.isPreviewAttached,
      isRemoteStreamingActive: isRemoteStreamingActive ?? this.isRemoteStreamingActive,
      isDegraded: isDegraded ?? this.isDegraded,
      degradedReason: degradedReason ?? this.degradedReason,
      connectionStatus: connectionStatus ?? this.connectionStatus,
      configurationStatus: configurationStatus ?? this.configurationStatus,
      configurationMessage: clearConfigurationMessage
          ? null
          : (configurationMessage ?? this.configurationMessage),
      isNativeCameraIdVerified: isNativeCameraIdVerified ?? this.isNativeCameraIdVerified,
      isNativeLensFacingVerified: isNativeLensFacingVerified ?? this.isNativeLensFacingVerified,
      thermalPressureLevel: thermalPressureLevel ?? this.thermalPressureLevel,
      memoryPressureLevel: memoryPressureLevel ?? this.memoryPressureLevel,
      isResourceProtectionActive: isResourceProtectionActive ?? this.isResourceProtectionActive,
      isCapturePausedByResourceSafety: isCapturePausedByResourceSafety ?? this.isCapturePausedByResourceSafety,
      protectedCaptureResolution: clearProtectedCapture
          ? null
          : (protectedCaptureResolution ?? this.protectedCaptureResolution),
      protectedCaptureFps: clearProtectedCapture
          ? null
          : (protectedCaptureFps ?? this.protectedCaptureFps),
      resourceProtectionMessage: clearResourceProtectionMessage
          ? null
          : (resourceProtectionMessage ?? this.resourceProtectionMessage),
      isSystemMemoryLow: isSystemMemoryLow ?? this.isSystemMemoryLow,
      isProcessHeapHigh: isProcessHeapHigh ?? this.isProcessHeapHigh,
    );
  }
}

/// Riverpod StateNotifier managing local Camera UI presentation, permission, and hardware discovery state

/// Asynchronous mutual-exclusion lock for Camera secure storage mutations.
///
/// Serializes all reads required for ownership decisions, credential writes,
/// and credential deletions. Prevents TOCTOU races between ownership verification
/// and deletions, and prevents concurrent credential writes from interleaving.
///
/// Supports reentrancy within the same asynchronous Zone context to allow
/// atomic helper methods (e.g. _clearCameraStorageIfOwned) to be called from within
/// larger atomic transactions (e.g. handleCredentialRotation) without deadlocking.
/// Asynchronous mutual-exclusion lock for Camera secure storage mutations.
///
/// Serializes all reads required for ownership decisions, credential writes,
/// and credential deletions. Prevents TOCTOU races between ownership verification
/// and deletions, and guarantees sequential FIFO execution.
///
/// NON-REENTRANT DESIGN (Phase 21.3.8):
/// Avoids Zone-based reentrancy which can be inherited by asynchronous child tasks,
/// preventing concurrent sibling/child work from erroneously bypassing mutual exclusion.
/// Nested helper operations are decoupled into internal unlocked primitives
/// executed within a single lock acquisition, completely eliminating deadlocks.
class CameraStorageLock {
  Future<void>? _lastOperation;

  /// Whether the lock is currently held by an active operation.
  bool get isLocked => _lastOperation != null;

  /// Executes [criticalSection] strictly under mutual exclusion.
  ///
  /// Every call queues behind the currently active operation in FIFO order.
  /// Guaranteed to release the lock in all cases: successful return,
  /// thrown exception, or cancellation.
  Future<T> synchronized<T>(Future<T> Function() criticalSection) async {
    final previous = _lastOperation;
    final completer = Completer<void>();
    _lastOperation = completer.future;

    if (previous != null) {
      try {
        await previous;
      } catch (_) {
        // Do not allow previous failures to break the lock queue
      }
    }

    try {
      return await criticalSection();
    } finally {
      if (identical(_lastOperation, completer.future)) {
        _lastOperation = null;
      }
      completer.complete();
    }
  }
}
/// Immutable token representing an in-flight configuration or restart operation (Phase 21.6.3.1 / Phase 21.6.3.2.1).
///
/// Binds the operation to the exact user identity, target camera ID, and initial capture generation.
/// An operation is authoritative ONLY while its token matches the active token on the notifier
/// and is not explicitly invalidated.
@immutable
class ConfigurationOperationToken {
  final int operationId;
  final String? userId;
  final String? targetCameraId;
  final int baseCaptureGeneration;
  final DateTime createdAt;
  final bool isInvalidated;

  ConfigurationOperationToken({
    required this.operationId,
    required this.userId,
    required this.targetCameraId,
    required this.baseCaptureGeneration,
    this.isInvalidated = false,
  }) : createdAt = DateTime.now();

  ConfigurationOperationToken copyWithInvalidated() {
    return ConfigurationOperationToken(
      operationId: operationId,
      userId: userId,
      targetCameraId: targetCameraId,
      baseCaptureGeneration: baseCaptureGeneration,
      isInvalidated: true,
    );
  }

  bool isStillValid({
    required ConfigurationOperationToken? activeToken,
    required String? currentUserId,
    required String? currentCameraId,
    int? currentCaptureGeneration,
  }) {
    if (isInvalidated) return false;
    if (!identical(activeToken, this)) return false;
    if (userId != currentUserId) return false;
    if (targetCameraId != currentCameraId) return false;
    if (currentCaptureGeneration != null &&
        baseCaptureGeneration != currentCaptureGeneration) {
      return false;
    }
    return true;
  }
}

/// Immutable identity token scoping an in-flight asynchronous Stop operation (Phase 21.6.3.2.3 / Phase 21.6.3.2.4).
///
/// Prevents a stale Stop completion for generation N from mutating, overwriting,
/// or clearing state belonging to generation N+1, an in-flight opening start,
/// a newer concurrent Stop operation, or a new authenticated session (even for the same account).
@immutable
class StopOperationToken {
  final int operationId;
  final int targetGeneration;
  final int allocatedGenerationAtStart;
  final String? userId;
  final int sessionGeneration;

  const StopOperationToken({
    required this.operationId,
    required this.targetGeneration,
    required this.allocatedGenerationAtStart,
    this.userId,
    required this.sessionGeneration,
  });

  /// Evaluates whether this Stop completion still owns the Dart state it intends to mutate.
  ///
  /// Authority is revoked if:
  /// 1. A newer capture generation has been allocated (allocatedGeneration > allocatedGenerationAtStart).
  /// 2. A newer capture generation is actively running (activeGeneration != null && activeGeneration != targetGeneration).
  /// 3. A newer Stop operation has superseded this operation (latestStopOperationId > operationId).
  /// 4. The authenticated user account changed during the await (currentUserId != userId).
  /// 5. The account session or registration lifecycle generation changed (currentSessionGeneration != sessionGeneration),
  ///    e.g. on logout, re-login (even with the same userId), account switch, or registration purge (Phase 21.6.3.2.4).
  bool hasStateMutationAuthority({
    required int currentAllocatedGeneration,
    required int? currentActiveGeneration,
    required int latestStopOperationId,
    required String? currentUserId,
    required int currentSessionGeneration,
  }) {
    if (operationId != latestStopOperationId) {
      return false; // Newer stop operation in-flight or completed
    }
    if (currentUserId != userId) {
      return false; // Account changed while stop was in-flight
    }
    if (currentSessionGeneration != sessionGeneration) {
      return false; // Account session or registration generation changed (logout/re-login/switch)
    }
    if (currentAllocatedGeneration > allocatedGenerationAtStart) {
      return false; // Newer generation has been allocated (e.g. startCapture or switchCameraLens)
    }
    if (currentActiveGeneration != null && currentActiveGeneration != targetGeneration) {
      return false; // Newer generation is actively capturing
    }
    return true;
  }
}

class CameraStateNotifier extends StateNotifier<CameraState> {
  static const String _keyCameraDeviceId = 'zdex_camera_device_id';
  static const String _keyCameraInstanceId = 'zdex_camera_instance_id';
  static const String _keyCameraDeviceCredential = 'zdex_camera_device_credential';
  static const String _keyCameraUserId = 'zdex_camera_user_id';
  static const String _keyCameraInstallationId = 'zdex_camera_installation_id';

  /// Scoped storage keys for local Camera configuration preferences (Phase 21.6.3)
  static String _keyCameraSettingsForUser(String userId) =>
      'zdex_camera_settings_$userId';
  static const String _keyCameraSettingsDefault =
      'zdex_camera_settings_default';

  /// Shared reentrant mutual exclusion lock for all Camera credential storage operations.
  static final CameraStorageLock _storageLock = CameraStorageLock();

  /// Test-visible getter for the shared camera storage lock.
  static CameraStorageLock get storageLockForTesting => _storageLock;

  /// Global generation counter incremented on every app-wide invalidation (Phase 21.3.7).
  static int _globalRegistrationGeneration = 0;

  /// Active CameraStateNotifier instances registered in the app.
  static final Set<CameraStateNotifier> _activeInstances = {};

  /// Synchronously cancels and invalidates all in-flight Camera registration and rotation operations
  /// across the entire application, even if no CameraScreen is currently mounted.
  static void invalidateAllActiveRegistrations() {
    _globalRegistrationGeneration++;
    for (final notifier in List<CameraStateNotifier>.from(_activeInstances)) {
      notifier.invalidateInFlightRegistrations();
    }
  }

  /// Synchronously cancels and invalidates all in-flight Camera configuration operations
  /// across the entire application (Phase 21.6.3.2.1).
  static void invalidateAllActiveConfigurations() {
    for (final notifier in List<CameraStateNotifier>.from(_activeInstances)) {
      notifier.invalidateInFlightConfiguration();
    }
  }

  final CameraPermissionService _permissionService;
  final CameraHardwareService _hardwareService;
  final CameraRegistrationService? _registrationService;
  final DeviceIdentityService? _deviceIdentityService;
  final SecureStorageService? _secureStorage;
  final CameraCaptureService _captureService;
  final CameraStatusReconciliationService? _reconciliationService;
  final CameraConnectionRecoveryCoordinator _recoveryCoordinator;
  final CameraResourceTelemetrySource? _resourceTelemetrySource;
  final CameraSignalingBridge? _signalingBridge;
  final DateTime Function() _clock;
  final Duration _protectionCooldown;
  final Duration _recoveryHysteresis;
  StreamSubscription<CameraCaptureResult>? _captureSubscription;
  StreamSubscription<CameraResourceTelemetry>? _resourceSubscription;
  StreamSubscription<CameraSignalingStatusEvent>? _signalingSubscription;
  int _allocatedCaptureGeneration = 0;
  int? _activeCaptureGeneration;
  int _invalidationCounter = 0;
  int _reconciliationGeneration = 0;
  int _userPreferenceEpoch = 0;
  int _resourceActionCounter = 0;
  DateTime? _lastProtectionStepAt;
  DateTime? _recoveryNormalSince;
  int? _protectionBasePrefEpoch;
  bool _isResourceReconfigInFlight = false;

  /// Current capture generation (active running capture generation, or last allocated generation) (Phase 21.6.3.2.2)
  int get captureGeneration => _activeCaptureGeneration ?? _allocatedCaptureGeneration;

  /// Active running capture generation, null if no capture is currently confirmed active (Phase 21.6.3.2.2)
  int? get activeCaptureGeneration => _activeCaptureGeneration;

  /// Invalidation counter for tracking configuration/lifecycle invalidations (Phase 21.6.3.2.2)
  int get invalidationCounter => _invalidationCounter;

  /// Monotonically incrementing generation counter for status reconciliation lifecycle safety
  int get reconciliationGeneration => _reconciliationGeneration;

  /// Strict native lens-facing validation helper (Phase 21.6.3.2.2).
  ///
  /// Accepts ONLY explicit native values: 'FRONT', 'BACK', 'EXTERNAL'.
  /// Rejects null, empty, whitespace-only, 'UNKNOWN', and arbitrary strings.
  static String? normalizeNativeLensFacing(String? lensFacing) {
    if (lensFacing == null) return null;
    final normalized = lensFacing.trim().toUpperCase();
    if (normalized == 'FRONT' || normalized == 'BACK' || normalized == 'EXTERNAL') {
      return normalized;
    }
    return null;
  }

  /// Authoritative connection recovery and retry coordinator (Phase 21.6.2)
  CameraConnectionRecoveryCoordinator get recoveryCoordinator => _recoveryCoordinator;

  // Concurrency & Mutex serialization for credential lifecycle operations (Phase 21.3.4)
  Future<void>? _activeCleanupFuture;
  bool _isCleaningUp = false;

  /// Whether an asynchronous cleanup operation is currently executing
  bool get isCleaningUp => _isCleaningUp;

  // Operation generation & user tracking for in-flight cancellation (Phase 21.3.5 / Phase 21.6.3.2.4)
  int _registrationGeneration = 0;
  String? _activeRegistrationUserId;

  /// Monotonically incrementing registration and session lifecycle generation (Phase 21.3.5 / Phase 21.6.3.2.4).
  int get registrationGeneration => _registrationGeneration;

  // Configuration operation ownership tracking (Phase 21.6.3.1)
  int _configurationOperationCounter = 0;
  ConfigurationOperationToken? _activeConfigurationToken;

  /// Returns whether a configuration operation is currently in-flight
  bool get isConfigurationInFlight => _activeConfigurationToken != null;

  /// Authoritative active configuration token for testing and inspection
  ConfigurationOperationToken? get activeConfigurationToken => _activeConfigurationToken;

  // Stop operation ownership tracking (Phase 21.6.3.2.3)
  int _stopOperationCounter = 0;
  StopOperationToken? _activeStopToken;

  /// Authoritative active stop operation token for testing and inspection (Phase 21.6.3.2.3)
  StopOperationToken? get activeStopToken => _activeStopToken;

  /// Cancels in-flight configuration authority
  void invalidateInFlightConfiguration() {
    _invalidationCounter++;
    _configurationOperationCounter++;
    final token = _activeConfigurationToken;
    _activeConfigurationToken = null;
    if (token != null) {
      // Token is invalidated and superseded
    }
    if (state.configurationStatus == CameraConfigurationActionStatus.applying) {
      state = state.copyWith(
        configurationStatus: CameraConfigurationActionStatus.idle,
        configurationMessage: 'Previous configuration operation cancelled.',
      );
    }
  }

  /// Explicitly notifies the notifier of an account change (Phase 21.6.3.2.1).
  /// Synchronously invalidates in-flight configuration tokens, recovery, and registration.
  void onAccountChanged(String? newUserId) {
    final effectiveNew = newUserId ?? '';
    if (_activeRegistrationUserId != effectiveNew) {
      invalidateInFlightConfiguration();
      invalidateInFlightRegistrations();
      unawaited(_disconnectSignalingSafely(reason: 'Account switched'));
      _activeRegistrationUserId = effectiveNew.isNotEmpty ? effectiveNew : null;
    }
  }

  /// Cancels and invalidates any in-flight registration, reconciliation, configuration, and stop operations.
  /// Subsequent returns will be discarded without mutating state or storage.
  void invalidateInFlightRegistrations() {
    _invalidationCounter++;
    _registrationGeneration++;
    _reconciliationGeneration++;
    _resourceActionCounter++;
    _lastProtectionStepAt = null;
    _recoveryNormalSince = null;
    _protectionBasePrefEpoch = null;
    _isResourceReconfigInFlight = false;
    _activeRegistrationUserId = null;
    _activeStopToken = null;
    _recoveryCoordinator.cancelRecovery(isAccountChange: true);
    unawaited(_disconnectSignalingSafely(reason: 'Registration invalidated'));
    invalidateInFlightConfiguration();
    if (state.isRegistering) {
      state = state.copyWith(isRegistering: false);
    }
    if (state.connectionStatus.isReconciling) {
      state = state.copyWith(
        connectionStatus: state.connectionStatus.copyWith(isReconciling: false),
      );
    }
  }

  /// Verifies whether an in-flight registration operation is still valid
  bool _isRegistrationValid(int generation, String expectedUserId) {
    return _registrationGeneration == generation &&
        _activeRegistrationUserId == expectedUserId;
  }

  CameraStateNotifier({
    CameraPermissionService? permissionService,
    CameraHardwareService? hardwareService,
    CameraRegistrationService? registrationService,
    DeviceIdentityService? deviceIdentityService,
    SecureStorageService? secureStorage,
    CameraCaptureService? captureService,
    CameraStatusReconciliationService? reconciliationService,
    CameraConnectionRecoveryCoordinator? recoveryCoordinator,
    CameraResourceTelemetrySource? resourceTelemetrySource,
    CameraSignalingBridge? signalingBridge,
    DateTime Function()? clock,
    Duration protectionCooldown = const Duration(seconds: 30),
    Duration recoveryHysteresis = const Duration(seconds: 60),
  })  : _permissionService =
            permissionService ?? PlatformCameraPermissionService(),
        _hardwareService =
            hardwareService ?? PlatformCameraHardwareService(),
        _registrationService = registrationService,
        _deviceIdentityService = deviceIdentityService,
        _secureStorage = secureStorage,
        _captureService = captureService ?? PlatformCameraCaptureService(),
        _reconciliationService = reconciliationService,
        _recoveryCoordinator =
            recoveryCoordinator ?? CameraConnectionRecoveryCoordinator(),
        _resourceTelemetrySource = resourceTelemetrySource,
        _signalingBridge = signalingBridge,
        _clock = clock ?? DateTime.now,
        _protectionCooldown = protectionCooldown,
        _recoveryHysteresis = recoveryHysteresis,
        super(const CameraState()) {
    _activeInstances.add(this);
    _recoveryCoordinator.configure(
      userId: _activeRegistrationUserId,
      cameraId: state.cameraId,
      generation: _reconciliationGeneration,
      isLocallyCapturing: state.isLocallyCapturing,
      onStateChanged: (mode, attempt, nextRetryAt, failureType, errorMessage, isAppBackgrounded) {
        state = state.copyWith(
          connectionStatus: state.connectionStatus.copyWith(
            recoveryMode: mode,
            retryAttempt: attempt,
            nextRetryAt: nextRetryAt,
            clearNextRetryAt: nextRetryAt == null,
            lastFailureType: failureType,
            clearLastFailureType: failureType == null,
            recoveryErrorMessage: errorMessage,
            clearRecoveryErrorMessage: errorMessage == null,
            isAppBackgrounded: isAppBackgrounded,
          ),
        );
      },
      reconcileExecutor: ({required sessionToken, required cameraId, required generation}) async {
        await reconcileStatus(sessionToken: sessionToken, forcedCameraId: cameraId);
      },
    );
    _listenToCaptureEvents();
    _listenToResourceEvents();
    _listenToSignalingEvents();
  }

  @override
  void dispose() {
    _resourceActionCounter++;
    _captureSubscription?.cancel();
    _resourceSubscription?.cancel();
    _signalingSubscription?.cancel();
    _recoveryCoordinator.dispose();
    invalidateInFlightConfiguration();
    _activeInstances.remove(this);
    super.dispose();
  }

  /// Unlocked internal helper to clear all camera keys from a [SecureStorageService].
  /// MUST only be called while [_storageLock] is already held.
  static Future<void> _performGlobalSessionClearedUnlocked(SecureStorageService secureStorage) async {
    final errors = <Object>[];
    for (final key in [
      _keyCameraDeviceId,
      _keyCameraInstanceId,
      _keyCameraDeviceCredential,
      _keyCameraUserId,
      _keyCameraInstallationId,
    ]) {
      try {
        await secureStorage.delete(key: key);
      } catch (e) {
        errors.add(e);
      }
    }
    if (errors.isNotEmpty) {
      throw Exception('Failed to delete one or more camera keys during session clearance: \ errors');
    }
  }

  /// Unlocked internal helper to clear all camera keys from local [_secureStorage].
  /// MUST only be called while [_storageLock] is already held.
  Future<void> _performClearCameraStorageUnlocked() async {
    if (_secureStorage == null) return;
    try {
      await _secureStorage!.delete(key: _keyCameraDeviceId);
      await _secureStorage!.delete(key: _keyCameraInstanceId);
      await _secureStorage!.delete(key: _keyCameraDeviceCredential);
      await _secureStorage!.delete(key: _keyCameraUserId);
      await _secureStorage!.delete(key: _keyCameraInstallationId);
    } catch (_) {}
  }

  /// Unlocked internal helper for account-safe camera credential deletion.
  /// MUST only be called while [_storageLock] is already held.
  Future<bool> _performClearCameraStorageIfOwnedUnlocked(String expectedUserId) async {
    if (_secureStorage == null || expectedUserId.isEmpty) return false;
    try {
      final storedUserId = await _secureStorage!.read(key: _keyCameraUserId);
      // Fail closed: must strictly match expectedUserId.
      // If storage is empty (null/empty) or owned by another user,
      // this operation does NOT hold ownership — do NOT delete.
      if (storedUserId == null || storedUserId != expectedUserId) {
        return false;
      }
      await _secureStorage!.delete(key: _keyCameraDeviceId);
      await _secureStorage!.delete(key: _keyCameraInstanceId);
      await _secureStorage!.delete(key: _keyCameraDeviceCredential);
      await _secureStorage!.delete(key: _keyCameraUserId);
      await _secureStorage!.delete(key: _keyCameraInstallationId);
      return true;
    } catch (_) {
      return false;
    }
  }

  /// Static handler to purge camera credentials directly from SecureStorageService,
  /// even if CameraStateNotifier is not active or instantiated.
  /// Strictly isolates Camera storage; leaves Storage (File Server) credentials untouched.
  static Future<void> handleGlobalSessionCleared(SecureStorageService secureStorage) async {
    await _storageLock.synchronized(() async {
      await _performGlobalSessionClearedUnlocked(secureStorage);
    });
  }

  /// Verifies that stored camera credentials match both the currently authenticated user
  /// and the physical hardware installation identity.
  ///
  /// FAIL-CLOSED GUARANTEE:
  /// If either the user ID or installation ID is missing or does not match expectations,
  /// all camera credentials are immediately purged and false is returned.
  Future<bool> verifyCredentialOwnership({
    required String expectedUserId,
    required String expectedInstallationId,
  }) async {
    if (_secureStorage == null) return false;

    if (_activeCleanupFuture != null) {
      await _activeCleanupFuture;
    }

    return _storageLock.synchronized(() async {
      try {
        final storedUserId = await _secureStorage!.read(key: _keyCameraUserId);
        final storedInstallationId =
            await _secureStorage!.read(key: _keyCameraInstallationId);

        if (storedUserId == null ||
            storedUserId.isEmpty ||
            storedUserId != expectedUserId ||
            storedInstallationId == null ||
            storedInstallationId.isEmpty ||
            storedInstallationId != expectedInstallationId) {
          // Ownership mismatch or missing metadata — fail closed and purge via unlocked helper
          await _performClearCameraStorageUnlocked();
          invalidateInFlightRegistrations();
          state = state.copyWith(
            deviceId: null,
            cameraId: null,
            isRegistered: false,
            isConfigured: false,
            status: CameraLifecycleStatus.notConfigured,
          );
          return false;
        }

        return true;
      } catch (_) {
        await _performClearCameraStorageUnlocked();
        invalidateInFlightRegistrations();
        state = state.copyWith(
          deviceId: null,
          cameraId: null,
          isRegistered: false,
          isConfigured: false,
          status: CameraLifecycleStatus.notConfigured,
        );
        return false;
      }
    });
  }

  /// Initializes registration state from local persistent storage on startup
  /// Isolates registration state by currentUserId and verifies physical installationId.
  Future<void> initRegistrationState({String? currentUserId}) async {
    if (_secureStorage == null) return;
    if (_activeCleanupFuture != null) {
      await _activeCleanupFuture;
    }

    await _storageLock.synchronized(() async {
      try {
        String? currentInstallationId;
        if (_deviceIdentityService != null) {
          try {
            currentInstallationId = await _deviceIdentityService!.getInstallationId();
          } catch (_) {}
        }

        if (currentUserId != null && currentUserId.isNotEmpty) {
          final storedUserId = await _secureStorage!.read(key: _keyCameraUserId);
          final storedInstallationId =
              await _secureStorage!.read(key: _keyCameraInstallationId);

          // Account switch detected! Invalidate and purge prior user's camera data via unlocked helper
          if (storedUserId != null && storedUserId.isNotEmpty && storedUserId != currentUserId) {
            await _performClearCameraStorageUnlocked();
            invalidateInFlightRegistrations();
            state = state.copyWith(
              deviceId: null,
              cameraId: null,
              isRegistered: false,
              isConfigured: false,
              status: CameraLifecycleStatus.notConfigured,
              connectionStatus: const CameraConnectionStatusModel.unconfigured(),
            );
            await _loadLocalConfigurationUnlocked(currentUserId: currentUserId);
            return;
          }

          // Installation ID mismatch detected! Fail closed and purge
          if (currentInstallationId != null && currentInstallationId.isNotEmpty) {
            if (storedInstallationId != null &&
                storedInstallationId.isNotEmpty &&
                storedInstallationId != currentInstallationId) {
              await _performClearCameraStorageUnlocked();
              invalidateInFlightRegistrations();
              state = state.copyWith(
                deviceId: null,
                cameraId: null,
                isRegistered: false,
                isConfigured: false,
                status: CameraLifecycleStatus.notConfigured,
                connectionStatus: const CameraConnectionStatusModel.unconfigured(),
              );
              await _loadLocalConfigurationUnlocked(currentUserId: currentUserId);
              return;
            }
          }
        }

        final savedDeviceId = await _secureStorage!.read(key: _keyCameraDeviceId);
        final savedCameraId = await _secureStorage!.read(key: _keyCameraInstanceId);

        var updated = state;
        if (savedDeviceId != null && savedDeviceId.isNotEmpty) {
          updated = updated.copyWith(deviceId: savedDeviceId);
        }
        if (savedCameraId != null && savedCameraId.isNotEmpty) {
          updated = updated.copyWith(
            cameraId: savedCameraId,
            isRegistered: true,
            isConfigured: true,
            status: CameraLifecycleStatus.offline, // Still OFFLINE, NOT ONLINE!
            connectionStatus: updated.connectionStatus.copyWith(
              registration: DeviceRegistrationState.registered,
              backendStatus: BackendCameraStatus.offline,
            ),
          );
        }
        state = updated;

        // Load persisted user-scoped preferences (Phase 21.6.3)
        await _loadLocalConfigurationUnlocked(currentUserId: currentUserId);
      } catch (_) {}
    });
  }

  /// Internal helper to clear all camera-scoped secure storage keys unconditionally.
  /// Strictly isolates Camera storage; leaves Storage (File Server) credentials untouched.
  Future<void> _clearCameraStorage() async {
    if (_secureStorage == null) return;
    await _storageLock.synchronized(() async {
      await _performClearCameraStorageUnlocked();
    });
  }

  /// Account-safe variant of _clearCameraStorage.
  ///
  /// Atomically verifies that stored [_keyCameraUserId] exactly matches [expectedUserId],
  /// and if matched, deletes all Camera credentials within the same atomic transaction.
  Future<bool> _clearCameraStorageIfOwned(String expectedUserId) async {
    if (_secureStorage == null || expectedUserId.isEmpty) return false;
    return _storageLock.synchronized(() async {
      return await _performClearCameraStorageIfOwnedUnlocked(expectedUserId);
    });
  }

  /// Explicitly clears local camera credentials and registration state on account sign-out or reset.
  /// Immediately invalidates any in-flight registration operations.
  /// Idempotent, safe to call repeatedly, and serialized to prevent race conditions.
  Future<bool> clearCameraRegistration() async {
    // 1. Immediately invalidate in-flight registration operations
    invalidateInFlightRegistrations();

    if (_activeCleanupFuture != null) {
      await _activeCleanupFuture;
      return state.status == CameraLifecycleStatus.notConfigured;
    }

    _isCleaningUp = true;
    final future = _performCleanup();
    _activeCleanupFuture = future;

    try {
      final success = await future;
      return success;
    } finally {
      _isCleaningUp = false;
      _activeCleanupFuture = null;
    }
  }

  Future<bool> _performCleanup() async {
    bool storageCleaned = true;
    if (_secureStorage != null) {
      try {
        await _storageLock.synchronized(() async {
          await _performGlobalSessionClearedUnlocked(_secureStorage!);
        });
      } catch (_) {
        storageCleaned = false;
      }
    }

    state = state.copyWith(
      deviceId: null,
      cameraId: null,
      isRegistered: false,
      isConfigured: false,
      status: CameraLifecycleStatus.notConfigured,
      connectionStatus: const CameraConnectionStatusModel.unconfigured(),
      registrationError: storageCleaned
          ? null
          : 'Local camera credentials could not be fully cleared. Re-login will re-verify.',
      successMessage: null,
    );

    return storageCleaned;
  }

  /// Safely handles device credential rotation (e.g. following /api/v1/devices/re-enroll).
  ///
  /// ATOMIC STORAGE & GENERATION GUARANTEES (Phase 21.3.7 / 21.3.8):
  /// 1. Protected by non-reentrant [_storageLock.synchronized].
  /// 2. Generation and user identity are verified BOTH before acquiring lock and INSIDE the lock.
  /// 3. Checks existing storage ownership: if storage is owned by a different user, refuses to overwrite.
  /// 4. Encrypted write followed by verification read.
  /// 5. Post-write generation and user validation.
  /// 6. If any step fails, purges ONLY this operation's credentials via unlocked [_performClearCameraStorageIfOwnedUnlocked],
  ///    avoiding nested lock acquisition and deadlocks while leaving newer accounts' credentials untouched.
  Future<bool> handleCredentialRotation({
    required String newCredential,
    required String expectedUserId,
    required String expectedInstallationId,
    String? deviceId,
    int? expectedGeneration,
  }) async {
    if (_activeCleanupFuture != null) {
      await _activeCleanupFuture;
    }

    // Fast initial check before lock acquisition
    if (expectedGeneration != null &&
        !_isRegistrationValid(expectedGeneration, expectedUserId)) {
      return false;
    }

    if (_secureStorage == null) {
      state = state.copyWith(
        status: CameraLifecycleStatus.notConfigured,
        isRegistered: false,
        registrationError:
            'Secure storage not available. Device credential cannot be stored securely.',
      );
      return false;
    }

    final trimmedCred = newCredential.trim();
    if (trimmedCred.isEmpty) {
      await _clearCameraStorageIfOwned(expectedUserId);
      state = state.copyWith(
        status: CameraLifecycleStatus.notConfigured,
        isRegistered: false,
        deviceId: null,
        cameraId: null,
        registrationError:
            'Received empty device credential during rotation. Stored credentials purged. Re-enrollment required.',
      );
      return false;
    }

    return _storageLock.synchronized(() async {
      try {
        // Re-check generation and user identity INSIDE the lock before writing
        if (expectedGeneration != null &&
            !_isRegistrationValid(expectedGeneration, expectedUserId)) {
          return false;
        }

        // Ownership invariant: If storage already belongs to another user, do NOT overwrite!
        final currentOwner = await _secureStorage!.read(key: _keyCameraUserId);
        if (currentOwner != null &&
            currentOwner.isNotEmpty &&
            currentOwner != expectedUserId) {
          return false;
        }

        // Step 2: Encrypted persistence
        await _secureStorage!.write(
          key: _keyCameraDeviceCredential,
          value: trimmedCred,
        );
        await _secureStorage!.write(
          key: _keyCameraUserId,
          value: expectedUserId,
        );
        await _secureStorage!.write(
          key: _keyCameraInstallationId,
          value: expectedInstallationId,
        );
        if (deviceId != null && deviceId.isNotEmpty) {
          await _secureStorage!.write(
            key: _keyCameraDeviceId,
            value: deviceId,
          );
        }

        // Step 3: Verification read
        final verifiedCred =
            await _secureStorage!.read(key: _keyCameraDeviceCredential);
        final verifiedUser = await _secureStorage!.read(key: _keyCameraUserId);
        final verifiedInst =
            await _secureStorage!.read(key: _keyCameraInstallationId);

        if (verifiedCred != trimmedCred ||
            verifiedUser != expectedUserId ||
            verifiedInst != expectedInstallationId) {
          throw Exception('Verification read mismatch during credential rotation');
        }

        // Step 4: Verify operation was not invalidated/switched while writing
        if (expectedGeneration != null &&
            !_isRegistrationValid(expectedGeneration, expectedUserId)) {
          await _performClearCameraStorageIfOwnedUnlocked(expectedUserId);
          return false;
        }

        // Step 5: Success confirmation
        var updated = state.copyWith(
          registrationError: null,
          successMessage: 'Device credentials rotated successfully.',
        );
        if (deviceId != null && deviceId.isNotEmpty) {
          updated = updated.copyWith(deviceId: deviceId);
        }
        state = updated;
        return true;
      } catch (_) {
        // Step 6: Failure handling — purge revoked credential from storage (unlocked helper).
        await _performClearCameraStorageIfOwnedUnlocked(expectedUserId);
        state = state.copyWith(
          status: CameraLifecycleStatus.notConfigured,
          isRegistered: false,
          isConfigured: false,
          deviceId: null,
          cameraId: null,
          registrationError:
              'Device credential rotation failed to persist securely. Revoked credentials purged. Please re-enroll device.',
        );
        return false;
      }
    });
  }
  /// Checks runtime permission status without triggering system prompt
  Future<void> checkPermissions({String? currentUserId}) async {
    await initRegistrationState(currentUserId: currentUserId);

    final prevCam = state.cameraPermission;
    final cam = await _permissionService.checkCameraPermission();
    final mic = await _permissionService.checkMicrophonePermission();

    // Detect permission revocation while in background
    String? revocationMessage;
    if (prevCam == CameraPermissionStatus.granted &&
        cam != CameraPermissionStatus.granted) {
      revocationMessage =
          'Camera permission was revoked in Android Settings. Re-authorization required.';
    }

    state = state.copyWith(
      cameraPermission: cam,
      microphonePermission: mic,
      errorMessage: revocationMessage ?? state.errorMessage,
    );

    // If camera permission is already granted and hardware not yet probed, discover hardware
    if (cam == CameraPermissionStatus.granted && state.hardwareCameras.isEmpty) {
      await discoverHardware();
    }
  }

  /// Requests camera permission via system prompt
  Future<CameraPermissionStatus> requestCameraPermission() async {
    final status = await _permissionService.requestCameraPermission();
    state = state.copyWith(cameraPermission: status);

    if (status == CameraPermissionStatus.granted) {
      await discoverHardware();
    }
    return status;
  }

  /// Requests optional microphone permission via system prompt
  Future<CameraPermissionStatus> requestMicrophonePermission() async {
    final status = await _permissionService.requestMicrophonePermission();
    state = state.copyWith(
      microphonePermission: status,
      audioEnabled: status == CameraPermissionStatus.granted,
    );
    return status;
  }

  /// Navigates user to Android application details settings
  Future<bool> openAppSettings() async {
    return _permissionService.openAppSettings();
  }

  /// Non-destructive hardware discovery via Camera2 CameraManager
  Future<void> discoverHardware() async {
    state = state.copyWith(
      isDiscoveringHardware: true,
      hardwareDiscoveryError: null,
    );

    try {
      final cameras = await _hardwareService.discoverCameras();

      if (cameras.isEmpty) {
        state = state.copyWith(
          isDiscoveringHardware: false,
          hardwareCameras: [],
          hardwareDiscoveryError: 'No camera hardware detected on this device.',
        );
        return;
      }

      // Resolve matching camera ID for current lens preference
      CameraHardwareInfo? targetCam = cameras.firstWhere(
        (c) => c.lensFacing == state.selectedLens,
        orElse: () => cameras.first,
      );

      // If requested lens isn't present, adapt preference to available lens
      final effectiveLens = targetCam.lensFacing;

      // Validate resolution against hardware capabilities
      var effectiveResolution = state.selectedResolution;
      if (!targetCam.supportsResolutionPreset(effectiveResolution)) {
        for (final p in [
          CameraResolutionPreset.p720,
          CameraResolutionPreset.p480,
          CameraResolutionPreset.p360,
          CameraResolutionPreset.p1080,
        ]) {
          if (targetCam.supportsResolutionPreset(p)) {
            effectiveResolution = p;
            break;
          }
        }
      }

      // Validate FPS against hardware capabilities
      var effectiveFps = state.targetFps;
      if (!targetCam.supportsFps(effectiveFps)) {
        if (targetCam.supportsFps(30)) {
          effectiveFps = 30;
        } else if (targetCam.supportsFps(15)) {
          effectiveFps = 15;
        }
      }

      // Joint combination verification after hardware discovery (Phase 21.6.3)
      if (targetCam.evaluateCombination(effectiveResolution, effectiveFps) ==
          CombinationSupportStatus.unsupported) {
        if (targetCam.evaluateCombination(effectiveResolution, 15) !=
            CombinationSupportStatus.unsupported) {
          effectiveFps = 15;
        }
      }

      state = state.copyWith(
        isDiscoveringHardware: false,
        hardwareCameras: cameras,
        selectedCameraId: targetCam.cameraId,
        selectedLens: effectiveLens,
        selectedResolution: effectiveResolution,
        targetFps: effectiveFps,
      );
    } catch (e) {
      state = state.copyWith(
        isDiscoveringHardware: false,
        hardwareDiscoveryError: 'Hardware discovery failed: ${e.toString()}',
      );
    }
  }

  /// Updates preferred physical lens (Back / Front) with capability validation (Phase 21.6.3 / Phase 21.6.3.1)
  void setLens(CameraLensFacing lens) {
    if (!state.hasDiscoveredHardware) {
      state = state.copyWith(
        selectedLens: lens,
        configurationStatus: CameraConfigurationActionStatus.unavailable,
        configurationMessage:
            'Camera hardware discovery required to verify lens availability.',
        errorMessage: 'Camera hardware not discovered.',
      );
      return;
    }

    final matchingCam =
        state.hardwareCameras.where((c) => c.lensFacing == lens).firstOrNull;
    if (matchingCam == null) {
      state = state.copyWith(
        configurationStatus: CameraConfigurationActionStatus.unavailable,
        configurationMessage:
            'Lens ${lens == CameraLensFacing.front ? "Front" : "Back"} is unavailable on this device.',
        errorMessage: 'Selected lens is not physically present on hardware.',
      );
      return;
    }

    invalidateInFlightConfiguration();
    _userPreferenceEpoch++;
    _resourceActionCounter++;
    _recoveryNormalSince = null;

    final isRestartNeeded = state.isCapturing;

    state = state.copyWith(
      selectedLens: lens,
      selectedCameraId: matchingCam.cameraId,
      clearErrorMessage: true,
      isResourceProtectionActive: false,
      clearProtectedCapture: true,
      configurationStatus: isRestartNeeded
          ? CameraConfigurationActionStatus.restartRequired
          : CameraConfigurationActionStatus.applied,
      configurationMessage: isRestartNeeded
          ? 'Lens updated to ${matchingCam.displayTitle}. Capture restart required to switch sensor.'
          : 'Hardware lens updated to ${matchingCam.displayTitle}.',
    );

    // Re-verify resolution support for the new sensor
    if (!matchingCam.supportsResolutionPreset(state.selectedResolution)) {
      for (final p in [
        CameraResolutionPreset.p720,
        CameraResolutionPreset.p480,
        CameraResolutionPreset.p360,
        CameraResolutionPreset.p1080,
      ]) {
        if (matchingCam.supportsResolutionPreset(p)) {
          setResolution(p);
          break;
        }
      }
    }

    // Re-verify FPS support for the new sensor
    if (!matchingCam.supportsFps(state.targetFps)) {
      setFps(matchingCam.supportsFps(30) ? 30 : 15);
    }
  }

  /// Updates preferred target streaming resolution preset with combination validation (Phase 21.6.3)
  void setResolution(CameraResolutionPreset resolution) {
    if (!state.isResolutionSupported(resolution)) {
      state = state.copyWith(
        configurationStatus: CameraConfigurationActionStatus.unavailable,
        configurationMessage: 'Resolution ${resolution.name} is unsupported by the active camera sensor.',
        errorMessage: 'Selected resolution is unsupported by this sensor.',
      );
      return;
    }

    final current = state.currentHardwareCamera;
    if (current != null) {
      final combo = current.evaluateCombination(resolution, state.targetFps);
      if (combo == CombinationSupportStatus.unsupported) {
        state = state.copyWith(
          configurationStatus: CameraConfigurationActionStatus.unavailable,
          configurationMessage: 'Resolution ${resolution.name} cannot sustain ${state.targetFps} FPS on this sensor.',
          errorMessage: 'Selected resolution cannot sustain ${state.targetFps} FPS.',
        );
        return;
      }
    }

    invalidateInFlightConfiguration();
    _userPreferenceEpoch++;
    _resourceActionCounter++;
    _recoveryNormalSince = null;

    final isRestartNeeded = state.isCapturing;

    state = state.copyWith(
      selectedResolution: resolution,
      clearErrorMessage: true,
      isResourceProtectionActive: false,
      clearProtectedCapture: true,
      configurationStatus: isRestartNeeded
          ? CameraConfigurationActionStatus.restartRequired
          : CameraConfigurationActionStatus.applied,
      configurationMessage: isRestartNeeded
          ? 'Resolution updated. Capture restart required to take effect.'
          : 'Resolution preference updated.',
    );
  }

  /// Updates preferred target streaming frame rate with combination validation (Phase 21.6.3)
  void setFps(int fps) {
    if (!state.isFpsSupported(fps)) {
      state = state.copyWith(
        configurationStatus: CameraConfigurationActionStatus.unavailable,
        configurationMessage: '$fps FPS is unsupported by the active camera sensor.',
        errorMessage: 'Selected FPS is unsupported by this sensor.',
      );
      return;
    }

    final current = state.currentHardwareCamera;
    if (current != null) {
      final combo = current.evaluateCombination(state.selectedResolution, fps);
      if (combo == CombinationSupportStatus.unsupported) {
        state = state.copyWith(
          configurationStatus: CameraConfigurationActionStatus.unavailable,
          configurationMessage: '$fps FPS cannot be sustained at ${state.selectedResolution.name} on this sensor.',
          errorMessage: 'Selected FPS cannot be sustained at ${state.selectedResolution.name}.',
        );
        return;
      }
    }

    invalidateInFlightConfiguration();
    _userPreferenceEpoch++;
    _resourceActionCounter++;
    _recoveryNormalSince = null;

    final isRestartNeeded = state.isCapturing;

    state = state.copyWith(
      targetFps: fps,
      clearErrorMessage: true,
      isResourceProtectionActive: false,
      clearProtectedCapture: true,
      configurationStatus: isRestartNeeded
          ? CameraConfigurationActionStatus.restartRequired
          : CameraConfigurationActionStatus.applied,
      configurationMessage: isRestartNeeded
          ? 'Frame rate updated. Capture restart required to take effect.'
          : 'Frame rate preference updated.',
    );
  }

  /// Toggles optional audio capture preference
  void setAudioEnabled(bool enabled) {
    if (!enabled) {
      state = state.copyWith(audioEnabled: false);
    } else {
      if (state.hasMicrophonePermission) {
        state = state.copyWith(audioEnabled: true);
      }
    }
  }

  /// Sets camera local display name preference
  void setCameraName(String name) {
    if (name.trim().isNotEmpty) {
      state = state.copyWith(cameraName: name.trim());
    }
  }

  /// Unlocked internal helper to load user-scoped settings preferences.
  /// MUST only be called while [_storageLock] is already held.
  Future<void> _loadLocalConfigurationUnlocked({String? currentUserId}) async {
    if (_secureStorage == null) return;

    final effectiveUserId = currentUserId ?? _activeRegistrationUserId ?? '';
    final storageKey = effectiveUserId.isNotEmpty
        ? _keyCameraSettingsForUser(effectiveUserId)
        : _keyCameraSettingsDefault;

    try {
      final rawStr = await _secureStorage!.read(key: storageKey);
      if (rawStr != null && rawStr.trim().isNotEmpty) {
        final Map<String, dynamic> parsed = jsonDecode(rawStr);
        final prefs = CameraSettingsPreferences.fromJson(parsed);

        var effectiveLens = prefs.lensFacing;
        if (!state.isLensAvailable(effectiveLens)) {
          effectiveLens = state.hardwareCameras.isNotEmpty
              ? state.hardwareCameras.first.lensFacing
              : CameraLensFacing.back;
        }

        final matchingCam = state.hardwareCameras.isNotEmpty
            ? (state.hardwareCameras
                    .where((c) => c.lensFacing == effectiveLens)
                    .firstOrNull ??
                state.hardwareCameras.first)
            : null;

        var effectiveResolution = prefs.resolution;
        if (matchingCam != null &&
            !matchingCam.supportsResolutionPreset(effectiveResolution)) {
          for (final p in [
            CameraResolutionPreset.p720,
            CameraResolutionPreset.p480,
            CameraResolutionPreset.p360,
            CameraResolutionPreset.p1080,
          ]) {
            if (matchingCam.supportsResolutionPreset(p)) {
              effectiveResolution = p;
              break;
            }
          }
        }

        var effectiveFps = prefs.fps;
        if (matchingCam != null && !matchingCam.supportsFps(effectiveFps)) {
          effectiveFps = matchingCam.supportsFps(30)
              ? 30
              : (matchingCam.supportsFps(15) ? 15 : matchingCam.fpsRanges.firstOrNull?.min ?? 30);
        }

        final isHwVerified = matchingCam != null &&
            matchingCam.evaluateCombination(effectiveResolution, effectiveFps) ==
                CombinationSupportStatus.halVerified;

        state = state.copyWith(
          selectedLens: effectiveLens,
          selectedCameraId: matchingCam?.cameraId ?? state.selectedCameraId,
          selectedResolution: effectiveResolution,
          targetFps: effectiveFps,
          audioEnabled: prefs.audioEnabled,
          cameraName: prefs.cameraName,
          isConfigured: state.hardwareCameras.isNotEmpty,
          configurationStatus: isHwVerified || matchingCam != null
              ? CameraConfigurationActionStatus.idle
              : CameraConfigurationActionStatus.unavailable,
        );
        return;
      }
    } catch (_) {}

    // Apply deterministic default if no valid persisted settings exist
    final defaults =
        CameraSettingsPreferences.deterministicDefault(state.hardwareCameras);
    final isConfigValid = defaults.isValidCombination && state.hardwareCameras.isNotEmpty;
    state = state.copyWith(
      selectedLens: defaults.lensFacing,
      selectedResolution: defaults.resolution,
      targetFps: defaults.fps,
      audioEnabled: defaults.audioEnabled,
      cameraName: defaults.cameraName,
      isConfigured: isConfigValid,
      configurationStatus: isConfigValid
          ? CameraConfigurationActionStatus.idle
          : CameraConfigurationActionStatus.unavailable,
      configurationMessage: isConfigValid
          ? null
          : 'No supported camera configuration discovered on device.',
    );
  }

  /// Loads persisted user configuration preferences from SecureStorage (Phase 21.6.3).
  /// Scoped strictly by [currentUserId] to prevent cross-account preference leakage.
  Future<void> loadLocalConfiguration({String? currentUserId}) async {
    if (_secureStorage == null) return;
    await _storageLock.synchronized(() async {
      await _loadLocalConfigurationUnlocked(currentUserId: currentUserId);
    });
  }

  /// Saves current user configuration preferences locally to SecureStorage (Phase 21.6.3).
  /// Scoped by [userId] to ensure strict account isolation.
  Future<bool> saveLocalConfiguration({String? userId}) async {
    final effectiveUserId = userId ?? _activeRegistrationUserId ?? '';
    final storageKey = effectiveUserId.isNotEmpty
        ? _keyCameraSettingsForUser(effectiveUserId)
        : _keyCameraSettingsDefault;

    state = state.copyWith(
      configurationStatus: CameraConfigurationActionStatus.applying,
      configurationMessage: 'Saving camera preferences...',
    );

    final prefs = CameraSettingsPreferences(
      lensFacing: state.selectedLens,
      resolution: state.selectedResolution,
      fps: state.targetFps,
      audioEnabled: state.audioEnabled,
      cameraName: state.cameraName,
      isHardwareVerified: state.isHardwareVerifiedConfiguration,
      isValidCombination: state.isConfigurationValidForCapture,
    );

    if (_secureStorage == null) {
      state = state.copyWith(
        isConfigured: true,
        configurationStatus: CameraConfigurationActionStatus.applied,
        configurationMessage:
            'Preferences saved in-memory (Storage unavailable).',
        successMessage: 'Camera configuration saved successfully.',
      );
      return true;
    }

    try {
      await _storageLock.synchronized(() async {
        final jsonStr = jsonEncode(prefs.toJson());
        await _secureStorage!.write(key: storageKey, value: jsonStr);
      });

      state = state.copyWith(
        isConfigured: true,
        configurationStatus: CameraConfigurationActionStatus.applied,
        configurationMessage: 'Preferences saved securely.',
        successMessage: 'Camera configuration saved successfully.',
      );
      return true;
    } catch (e) {
      state = state.copyWith(
        configurationStatus: CameraConfigurationActionStatus.failed,
        configurationMessage: 'Failed to persist camera preferences: $e',
        errorMessage: 'Failed to persist camera preferences.',
      );
      return false;
    }
  }

  /// Safely restores camera settings to deterministic hardware-supported defaults (Phase 21.6.3 / Phase 21.6.3.1).
  Future<void> restoreDefaultSettings() async {
    state = state.copyWith(
      configurationStatus: CameraConfigurationActionStatus.applying,
      configurationMessage: 'Restoring default configuration...',
    );

    final defaults =
        CameraSettingsPreferences.deterministicDefault(state.hardwareCameras);

    CameraHardwareInfo? matchingCam;
    if (state.hardwareCameras.isNotEmpty) {
      matchingCam = state.hardwareCameras.where(
        (c) => c.lensFacing == defaults.lensFacing,
      ).firstOrNull ?? state.hardwareCameras.first;
    }

    final isConfigValid = defaults.isValidCombination && state.hardwareCameras.isNotEmpty;
    final actionStatus = !isConfigValid
        ? CameraConfigurationActionStatus.unavailable
        : (state.isCapturing
            ? CameraConfigurationActionStatus.restartRequired
            : CameraConfigurationActionStatus.applied);

    final actionMsg = !isConfigValid
        ? 'No valid hardware configuration discovered on device.'
        : (state.isCapturing
            ? 'Defaults restored. Restart capture to apply.'
            : 'Default settings restored.');

    invalidateInFlightConfiguration();
    _userPreferenceEpoch++;
    _resourceActionCounter++;
    _recoveryNormalSince = null;

    state = state.copyWith(
      selectedLens: defaults.lensFacing,
      selectedCameraId: matchingCam?.cameraId ?? state.selectedCameraId,
      selectedResolution: defaults.resolution,
      targetFps: defaults.fps,
      audioEnabled: defaults.audioEnabled,
      cameraName: defaults.cameraName,
      isResourceProtectionActive: false,
      clearProtectedCapture: true,
      configurationStatus: actionStatus,
      configurationMessage: actionMsg,
      successMessage: isConfigValid ? 'Default camera settings restored.' : null,
      errorMessage: !isConfigValid ? 'No supported hardware defaults available.' : null,
    );

    await saveLocalConfiguration();
  }

  /// Safely applies the configured resolution, FPS, and lens by restarting the native capture session (Phase 21.6.3 / Phase 21.6.3.1).
  ///
  /// CONFIGURATION OPERATION OWNERSHIP INVARIANT:
  /// 1. Each operation is stamped with a unique [ConfigurationOperationToken] bound to account, camera ID, and generation.
  /// 2. Any account change, camera change, disposal, or newer operation invalidates authority immediately.
  /// 3. Obsolete operations NEVER publish state, mutate configuration status, or stop/restart newer sessions.
  /// 4. Confirms native engine's actual opened camera identity before declaring configuration applied.
  Future<bool> applyConfigurationAndRestartCapture() async {
    // Pre-flight capability and hardware validation
    if (!state.hasDiscoveredHardware) {
      state = state.copyWith(
        configurationStatus: CameraConfigurationActionStatus.unavailable,
        configurationMessage:
            'Cannot apply configuration: camera hardware not discovered.',
        errorMessage: 'Camera hardware discovery required.',
      );
      return false;
    }

    final targetCamera = state.currentHardwareCamera;
    if (targetCamera == null) {
      state = state.copyWith(
        configurationStatus: CameraConfigurationActionStatus.unavailable,
        configurationMessage:
            'No hardware camera matches selected lens (${state.displayLens}).',
        errorMessage: 'Selected lens unavailable.',
      );
      return false;
    }

    if (!state.isCaptureAuthorized) {
      final reason = state.captureAuthorizationStatus ==
              CaptureAuthorizationStatus.supportedUnverified
          ? 'Configuration (${state.resolutionTag} @ ${state.targetFps} FPS) is unverified by Camera2 HAL timing metadata. Native capture requires HAL-verified configuration.'
          : 'Configuration (${state.resolutionTag} @ ${state.targetFps} FPS) is unsupported on active sensor.';
      state = state.copyWith(
        configurationStatus: CameraConfigurationActionStatus.unavailable,
        configurationMessage: reason,
        errorMessage: 'Capture reconfiguration not authorized.',
      );
      return false;
    }

    final targetCameraId = targetCamera.cameraId;

    // Bind operation authority
    _configurationOperationCounter++;
    final initialCaptureGen = _activeCaptureGeneration ?? _allocatedCaptureGeneration;
    final token = ConfigurationOperationToken(
      operationId: _configurationOperationCounter,
      userId: _activeRegistrationUserId,
      targetCameraId: targetCameraId,
      baseCaptureGeneration: initialCaptureGen,
    );
    _activeConfigurationToken = token;

    state = state.copyWith(
      configurationStatus: CameraConfigurationActionStatus.applying,
      configurationMessage: 'Applying configuration and restarting capture...',
    );

    try {
      if (state.isCapturing) {
        final stopped = await stopCapture(generation: initialCaptureGen);
        if (!token.isStillValid(
          activeToken: _activeConfigurationToken,
          currentUserId: _activeRegistrationUserId,
          currentCameraId: state.selectedCameraId,
        )) {
          return false;
        }

        if (!stopped) {
          state = state.copyWith(
            configurationStatus: CameraConfigurationActionStatus.failed,
            configurationMessage:
                'Failed to stop capture session before reconfiguration.',
            errorMessage: 'Failed to stop capture session.',
          );
          return false;
        }
      }

      if (!token.isStillValid(
        activeToken: _activeConfigurationToken,
        currentUserId: _activeRegistrationUserId,
        currentCameraId: state.selectedCameraId,
      )) {
        return false;
      }

      final started = await startCapture();
      if (!token.isStillValid(
        activeToken: _activeConfigurationToken,
        currentUserId: _activeRegistrationUserId,
        currentCameraId: state.selectedCameraId,
      )) {
        return false;
      }

      if (!started) {
        state = state.copyWith(
          configurationStatus: CameraConfigurationActionStatus.failed,
          configurationMessage: state.captureError ??
              'Failed to restart capture with new configuration.',
          errorMessage: 'Failed to restart capture with new configuration.',
        );
        return false;
      }

      // Confirm actual opened camera identity (Phase 21.6.3.2)
      if (!state.isNativeCameraIdVerified ||
          state.activeCaptureCameraId != targetCameraId) {
        state = state.copyWith(
          configurationStatus: CameraConfigurationActionStatus.failed,
          configurationMessage:
              'Native camera opened (ID ${state.activeCaptureCameraId ?? "none"}) did not match requested camera ID ($targetCameraId).',
          errorMessage: 'Hardware camera mismatch after restart.',
        );
        return false;
      }

      state = state.copyWith(
        configurationStatus: CameraConfigurationActionStatus.applied,
        configurationMessage: 'Capture active with updated configuration.',
        successMessage: 'Configuration applied to active capture.',
      );
      return true;
    } catch (e) {
      if (token.isStillValid(
        activeToken: _activeConfigurationToken,
        currentUserId: _activeRegistrationUserId,
        currentCameraId: state.selectedCameraId,
      )) {
        state = state.copyWith(
          configurationStatus: CameraConfigurationActionStatus.failed,
          configurationMessage: 'Configuration restart failed: $e',
          errorMessage: 'Configuration restart error: $e',
        );
      }
      return false;
    } finally {
      if (identical(_activeConfigurationToken, token)) {
        _activeConfigurationToken = null;
      }
    }
  }

  /// Idempotent backend registration with partial-failure handling (Phase 21.3.1 / 21.3.2 / 21.3.3 / 21.3.5)
  ///
  /// FAIL-CLOSED & IN-FLIGHT CANCELLATION GUARANTEES:
  /// 1. Captures current authenticated user identity and operation generation before starting.
  /// 2. If user logs out, switches account, or session expires in-flight, generation increments
  ///    and operation is immediately invalidated.
  /// 3. Invalidation checks occur after every asynchronous boundary and before every write.
  /// 4. An invalidated operation NEVER mutates state or writes credentials to SecureStorageService.
  /// 5. Re-enrollment/credential rotation is directly routed to handleCredentialRotation.
  Future<bool> registerWithBackend({
    String? sessionToken,
    String? userId,
  }) async {
    // 0. Await any active cleanup to prevent race conditions (Phase 21.3.4)
    if (_activeCleanupFuture != null) {
      await _activeCleanupFuture;
    }

    // 1. Guard against concurrent / duplicate taps
    if (state.isRegistering || _isCleaningUp) {
      return false;
    }

    if (_registrationService == null || _deviceIdentityService == null) {
      state = state.copyWith(
        registrationError: 'Registration service not initialized.',
      );
      return false;
    }

    if (sessionToken == null || sessionToken.isEmpty) {
      state = state.copyWith(
        registrationError: 'Account login required to register camera node.',
      );
      return false;
    }

    // 2. Capture operation generation and user identity for in-flight cancellation (Phase 21.3.5)
    final int currentGeneration = ++_registrationGeneration;
    final String currentUserId = (userId != null && userId.isNotEmpty) ? userId : '';
    if (_activeRegistrationUserId != null && _activeRegistrationUserId != currentUserId) {
      invalidateInFlightConfiguration();
    }
    _activeRegistrationUserId = currentUserId;

    state = state.copyWith(
      isRegistering: true,
      registrationError: null,
      successMessage: null,
    );

    try {
      final installationId = await _deviceIdentityService!.getInstallationId();

      // Check boundary 1: after device identity lookup
      if (!_isRegistrationValid(currentGeneration, currentUserId)) {
        return false;
      }

      // Account Switch Safeguard: purge old user's camera credentials if userId changed
      if (currentUserId.isNotEmpty && _secureStorage != null) {
        final needsPurge = await _storageLock.synchronized(() async {
          final storedUserId = await _secureStorage!.read(key: _keyCameraUserId);
          if (storedUserId != null && storedUserId.isNotEmpty && storedUserId != currentUserId) {
            await _performClearCameraStorageUnlocked();
            return true;
          }
          return false;
        });
        if (!_isRegistrationValid(currentGeneration, currentUserId)) return false;
        if (needsPurge) {
          invalidateInFlightConfiguration();
          state = state.copyWith(
            deviceId: null,
            cameraId: null,
            isRegistered: false,
            isConfigured: false,
            status: CameraLifecycleStatus.notConfigured,
          );
        }
      }

      // 3. Step 1: Resolve or Register Device Node (Idempotent)
      String? targetDeviceId = state.deviceId;

      if (targetDeviceId == null || targetDeviceId.isEmpty) {
        final savedDeviceId =
            await _secureStorage?.read(key: _keyCameraDeviceId);
        if (!_isRegistrationValid(currentGeneration, currentUserId)) return false;

        if (savedDeviceId != null && savedDeviceId.isNotEmpty) {
          targetDeviceId = savedDeviceId;
          state = state.copyWith(deviceId: targetDeviceId);
        }
      }

      if (targetDeviceId == null || targetDeviceId.isEmpty) {
        final devRes = await _registrationService!.registerCameraDevice(
          sessionToken: sessionToken,
          deviceName: state.cameraName,
          installationId: installationId,
        );

        // Check boundary 2: after registerCameraDevice network response
        if (!_isRegistrationValid(currentGeneration, currentUserId)) {
          return false;
        }

        if (devRes['success'] != true) {
          final err = devRes['error'] as Map<String, dynamic>?;
          final errMsg = err?['message'] as String? ?? 'Device registration failed';
          state = state.copyWith(
            isRegistering: false,
            registrationError: '$errMsg. Tap to retry.',
          );
          return false;
        }

        final devData = devRes['data']?['device'] as Map<String, dynamic>?;
        targetDeviceId = devData?['id'] as String?;

        if (targetDeviceId == null || targetDeviceId.isEmpty) {
          state = state.copyWith(
            isRegistering: false,
            registrationError:
                'Device registration returned empty device ID. Tap to retry.',
          );
          return false;
        }

        // Before writing device ID to storage, verify validity
        if (!_isRegistrationValid(currentGeneration, currentUserId)) {
          return false;
        }

        state = state.copyWith(deviceId: targetDeviceId);

        // Securely persist device ID & userId (atomic under storage lock)
        try {
          await _storageLock.synchronized(() async {
            if (!_isRegistrationValid(currentGeneration, currentUserId)) return;
            await _secureStorage?.write(
                key: _keyCameraDeviceId, value: targetDeviceId!);
            if (currentUserId.isNotEmpty) {
              await _secureStorage?.write(key: _keyCameraUserId, value: currentUserId);
            }
          });
        } catch (e) {
          if (!_isRegistrationValid(currentGeneration, currentUserId)) return false;
          state = state.copyWith(
            isRegistering: false,
            registrationError:
                'Failed to securely persist device ID: \. Tap to retry.',
          );
          return false;
        }

        if (!_isRegistrationValid(currentGeneration, currentUserId)) {
          return false;
        }

        // Credential Lifecycle & Persistence Handling via handleCredentialRotation
        final rawCredential = devRes['data']?['deviceCredential'] as String?;
        if (rawCredential != null && rawCredential.trim().isNotEmpty) {
          final rotationSuccess = await handleCredentialRotation(
            newCredential: rawCredential,
            expectedUserId: currentUserId,
            expectedInstallationId: installationId,
            deviceId: targetDeviceId,
            expectedGeneration: currentGeneration,
          );
          if (!rotationSuccess) {
            return false;
          }
        } else {
          // If backend did not return a fresh credential (existing device reuse), ensure we already hold a valid credential
          final existingCred =
              await _secureStorage?.read(key: _keyCameraDeviceCredential);
          if (!_isRegistrationValid(currentGeneration, currentUserId)) return false;

          if (existingCred == null || existingCred.trim().isEmpty) {
            state = state.copyWith(
              isRegistering: false,
              registrationError:
                  'Device node is missing authentication credentials. Device re-enrollment required.',
            );
            return false;
          }
        }
      } else {
        // Device ID was already present; verify we hold a valid credential for this device
        final existingCred =
            await _secureStorage?.read(key: _keyCameraDeviceCredential);
        if (!_isRegistrationValid(currentGeneration, currentUserId)) return false;

        if (existingCred == null || existingCred.trim().isEmpty) {
          state = state.copyWith(
            isRegistering: false,
            registrationError:
                'Device node is missing authentication credentials. Device re-enrollment required.',
          );
          return false;
        }
      }

      // Check boundary 3: before pagination lookup
      if (!_isRegistrationValid(currentGeneration, currentUserId)) {
        return false;
      }

      // 4. Step 2: Idempotent Lookup with Pagination (FAIL-CLOSED)
      final matchingCameras = <Map<String, dynamic>>[];
      int currentPage = 1;
      bool hasMore = true;
      const pageLimit = 100;
      const maxSafetyPages = 5; // 5 * 100 = 500 records ceiling
      bool lookupFailed = false;
      String? lookupErrorMessage;

      while (hasMore) {
        if (!_isRegistrationValid(currentGeneration, currentUserId)) {
          return false;
        }

        if (currentPage > maxSafetyPages) {
          // Ceiling reached while hasMore is still true! FAIL CLOSED!
          lookupFailed = true;
          lookupErrorMessage =
              'Camera lookup ceiling reached (more than 500 records). Existing cameras could not be verified conclusively. Please manage cameras in the web console.';
          break;
        }

        final Map<String, dynamic> listRes;
        try {
          listRes = await _registrationService!.listCameras(
            sessionToken: sessionToken,
            deviceId: targetDeviceId,
            page: currentPage,
            limit: pageLimit,
          );
        } catch (e) {
          lookupFailed = true;
          lookupErrorMessage =
              'Failed to query existing cameras on page $currentPage: ${e.toString()}. Tap to retry.';
          break;
        }

        if (!_isRegistrationValid(currentGeneration, currentUserId)) {
          return false;
        }

        if (listRes['success'] != true) {
          lookupFailed = true;
          final err = listRes['error'] as Map<String, dynamic>?;
          final errMsg = err?['message'] as String? ?? 'Network or server failure';
          lookupErrorMessage =
              'Failed to query existing cameras on page $currentPage: $errMsg. Tap to retry.';
          break;
        }

        final data = listRes['data'] as Map<String, dynamic>?;
        if (data == null || data['cameras'] is! List) {
          lookupFailed = true;
          lookupErrorMessage =
              'Invalid response format when querying cameras on page $currentPage. Tap to retry.';
          break;
        }

        final pageCameras = data['cameras'] as List<dynamic>;
        for (final c in pageCameras) {
          if (c is Map && c['deviceId'] == targetDeviceId) {
            matchingCameras.add(Map<String, dynamic>.from(c));
          }
        }

        hasMore = (data['hasMore'] as bool?) ?? false;
        currentPage++;
      }

      if (!_isRegistrationValid(currentGeneration, currentUserId)) {
        return false;
      }

      // FAIL-CLOSED CHECK: If lookup failed at any point, abort registration.
      // Under NO circumstances issue POST /api/v1/cameras!
      if (lookupFailed) {
        state = state.copyWith(
          isRegistering: false,
          registrationError: lookupErrorMessage ??
              'Failed to verify existing cameras. Please tap to retry.',
        );
        return false;
      }

      // Complete, conclusive lookup completed (hasMore == false across all fetched pages)
      if (matchingCameras.isNotEmpty) {
        // Check for exact name match first
        final exactNameMatches = matchingCameras
            .where((c) => c['cameraName'] == state.cameraName)
            .toList();

        if (exactNameMatches.length == 1) {
          // Exact single match found on this device
          final existing = exactNameMatches.first;
          final existingId = existing['id'] as String?;
          if (existingId != null && existingId.isNotEmpty) {
            if (!_isRegistrationValid(currentGeneration, currentUserId)) return false;
            await _storageLock.synchronized(() async {
              if (!_isRegistrationValid(currentGeneration, currentUserId)) return;
              await _secureStorage?.write(
                  key: _keyCameraInstanceId, value: existingId);
            });
            if (!_isRegistrationValid(currentGeneration, currentUserId)) return false;

            state = state.copyWith(
              isRegistering: false,
              isRegistered: true,
              isConfigured: true,
              cameraId: existingId,
              status: CameraLifecycleStatus.offline, // Still OFFLINE, NOT ONLINE!
              connectionStatus: state.connectionStatus.copyWith(
                registration: DeviceRegistrationState.registered,
                backendStatus: BackendCameraStatus.offline,
              ),
              successMessage:
                  'Reused existing camera registration for this device.',
            );
            return true;
          }
        } else if (exactNameMatches.length > 1) {
          // Explicit ambiguity: multiple cameras with the same name on this device
          state = state.copyWith(
            isRegistering: false,
            registrationError:
                'Multiple camera records found with name "${state.cameraName}" for this device. Please manage cameras in the web console.',
          );
          return false;
        } else {
          // No exact name match among registered cameras on this device
          if (matchingCameras.length == 1) {
            // Exactly one camera registered for this physical device; safely reuse it
            final singleExisting = matchingCameras.first;
            final existingId = singleExisting['id'] as String?;
            if (existingId != null && existingId.isNotEmpty) {
              if (!_isRegistrationValid(currentGeneration, currentUserId)) return false;
              await _storageLock.synchronized(() async {
                if (!_isRegistrationValid(currentGeneration, currentUserId)) return;
                await _secureStorage?.write(
                    key: _keyCameraInstanceId, value: existingId);
              });
              if (!_isRegistrationValid(currentGeneration, currentUserId)) return false;

              state = state.copyWith(
                isRegistering: false,
                isRegistered: true,
                isConfigured: true,
                cameraId: existingId,
                status: CameraLifecycleStatus.offline,
                connectionStatus: state.connectionStatus.copyWith(
                  registration: DeviceRegistrationState.registered,
                  backendStatus: BackendCameraStatus.offline,
                ),
                successMessage:
                    'Reused existing camera registration for this device.',
              );
              if (state.isCapturing && _activeCaptureGeneration != null) {
                unawaited(_syncCameraSignalingConnectionIfReady(
                  captureGeneration: _activeCaptureGeneration!,
                  userId: currentUserId,
                  sessionGeneration: _registrationGeneration,
                ));
              }
              return true;
            }
          } else {
            // Multiple cameras registered on this device with different names!
            // Explicit ambiguity: do NOT arbitrarily select one
            state = state.copyWith(
              isRegistering: false,
              registrationError:
                  'Multiple cameras (${matchingCameras.length}) found for this device. Set a matching camera name or manage cameras on the web console.',
            );
            return false;
          }
        }
      }

      // Check boundary 4: before registerCamera
      if (!_isRegistrationValid(currentGeneration, currentUserId)) {
        return false;
      }

      // 5. Step 3: Register New Camera Instance (only after complete and conclusive lookup found 0 matches)
      final camRes = await _registrationService!.registerCamera(
        sessionToken: sessionToken,
        cameraName: state.cameraName,
        installationId: installationId,
        deviceId: targetDeviceId,
        lensFacing: state.selectedLens,
        resolution: state.selectedResolution,
        fps: state.targetFps,
        audioEnabled: state.audioEnabled,
      );

      // Check boundary 5: after registerCamera network response
      if (!_isRegistrationValid(currentGeneration, currentUserId)) {
        return false;
      }

      if (camRes['success'] == true) {
        final camData = camRes['data']?['camera'] as Map<String, dynamic>?;
        final newCamId = camData?['id'] as String?;

        if (newCamId != null && newCamId.isNotEmpty) {
          if (!_isRegistrationValid(currentGeneration, currentUserId)) return false;
          await _storageLock.synchronized(() async {
            if (!_isRegistrationValid(currentGeneration, currentUserId)) return;
            await _secureStorage?.write(
                key: _keyCameraInstanceId, value: newCamId);
          });
        }

        if (!_isRegistrationValid(currentGeneration, currentUserId)) {
          return false;
        }

        state = state.copyWith(
          isRegistering: false,
          isRegistered: true,
          isConfigured: true,
          cameraId: newCamId ?? state.cameraId,
          status: CameraLifecycleStatus.offline, // Still OFFLINE, NOT ONLINE!
          connectionStatus: state.connectionStatus.copyWith(
            registration: DeviceRegistrationState.registered,
            backendStatus: BackendCameraStatus.offline,
          ),
          successMessage: 'Camera registered successfully with ZdexCloud.',
        );
        if (state.isCapturing && _activeCaptureGeneration != null) {
          unawaited(_syncCameraSignalingConnectionIfReady(
            captureGeneration: _activeCaptureGeneration!,
            userId: currentUserId,
            sessionGeneration: _registrationGeneration,
          ));
        }
        return true;
      } else {
        // Partial failure: Device registered, but Camera registration failed!
        final err = camRes['error'] as Map<String, dynamic>?;
        final errMsg = err?['message'] as String? ??
            'Camera instance creation rejected';
        state = state.copyWith(
          isRegistering: false,
          isRegistered: false,
          registrationError:
              '$errMsg. Device node registered (ID: $targetDeviceId); tap to retry camera binding.',
        );
        return false;
      }
    } catch (e) {
      if (!_isRegistrationValid(currentGeneration, currentUserId)) {
        return false;
      }
      state = state.copyWith(
        isRegistering: false,
        registrationError:
            'Registration network failure: ${e.toString()}. Tap to retry.',
      );
      return false;
    } finally {
      if (_registrationGeneration == currentGeneration) {
        if (state.isRegistering) {
          state = state.copyWith(isRegistering: false);
        }
      }
    }
  }

  /// Test-accessible wrapper for the account-safe storage clear.
  /// For use in unit tests only — never call in production code.
  Future<bool> clearCameraStorageIfOwnedForTesting(String expectedUserId) {
    return _clearCameraStorageIfOwned(expectedUserId);
  }

  /// Clears any transient UI error message
  void clearError() {
    state = state.copyWith(
      errorMessage: null,
      hardwareDiscoveryError: null,
      registrationError: null,
    );
  }

  void _listenToCaptureEvents() {
    _captureSubscription = _captureService.captureEvents.listen((event) {
      // Mandatory Event-Generation Validation (Phase 21.6.3.2.2)
      // Reject capture events with missing, null, or non-positive generation without fallback.
      final eventGen = event.generation;
      if (eventGen == null || eventGen <= 0) {
        return;
      }

      // Discard stale or mismatched capture events
      final expectedGen = _activeCaptureGeneration ?? _allocatedCaptureGeneration;
      if (eventGen != expectedGen) {
        return;
      }

      // Discard stale capturing events if notifier is already idle or stopping
      if ((state.captureStatus == CameraCaptureStatus.idle ||
              state.captureStatus == CameraCaptureStatus.stopping) &&
          event.status == CameraCaptureStatus.capturing) {
        return;
      }

      // Passive idle events (e.g. pending-start abort teardown) must not clear an existing
      // terminal error status or error code unless an authoritative stop operation owns state.
      if (state.captureStatus == CameraCaptureStatus.error &&
          event.status == CameraCaptureStatus.idle &&
          _activeStopToken == null) {
        return;
      }

      if (event.status == CameraCaptureStatus.error) {
        if (_activeCaptureGeneration == eventGen) {
          _activeCaptureGeneration = null;
        }
        state = state.copyWith(
          captureStatus: CameraCaptureStatus.error,
          captureError: event.errorMessage ?? 'Native camera capture error',
          captureErrorCode: event.errorCode ?? 'CAPTURE_ERROR',
          clearTextureId: true,
          clearActiveCaptureCameraId: true,
          clearActiveCaptureLens: true,
          isNativeCameraIdVerified: false,
          isNativeLensFacingVerified: false,
          isCaptureRequestStarted: false,
          hasPreviewFrame: false,
          isPreviewAttached: false,
          isCameraDeviceOpened: false,
          isSessionConfigured: false,
          isEncoderActive: false,
          isDegraded: false,
          connectionStatus: state.connectionStatus.copyWith(
            localCapture: LocalCaptureState.error,
          ),
        );
      } else {
        // Identity validation before publishing capturing state (Phase 21.6.3.2 / Phase 21.6.3.2.1 / Phase 21.6.3.2.2)
        if (event.status == CameraCaptureStatus.capturing) {
          final confirmedId = event.openedCameraId;
          final requestedId = state.selectedCameraId;

          final isMismatch = confirmedId == null ||
              confirmedId.trim().isEmpty ||
              confirmedId != requestedId ||
              !event.isDeviceOpenedVerified;

          if (isMismatch) {
            // Stop ONLY the specific event generation that failed
            _captureService.stopCapture(generation: eventGen);
            if (_activeCaptureGeneration == eventGen) {
              _activeCaptureGeneration = null;
            }
            state = state.copyWith(
              captureStatus: CameraCaptureStatus.error,
              captureError: !event.isDeviceOpenedVerified
                  ? 'Native camera device-open unverified: hardware CameraDevice confirmation missing.'
                  : 'Native camera identity mismatch: requested "$requestedId", but native opened "${confirmedId ?? "none"}".',
              captureErrorCode: !event.isDeviceOpenedVerified
                  ? 'CAMERA_DEVICE_UNVERIFIED'
                  : 'CAMERA_IDENTITY_MISMATCH',
              clearTextureId: true,
              clearActiveCaptureCameraId: true,
              clearActiveCaptureLens: true,
              isNativeCameraIdVerified: false,
              isNativeLensFacingVerified: false,
              connectionStatus: state.connectionStatus.copyWith(
                localCapture: LocalCaptureState.error,
              ),
            );
            return;
          }
        }

        LocalCaptureState mappedCapture;
        if (event.status == CameraCaptureStatus.capturing) {
          mappedCapture = event.isDegraded
              ? LocalCaptureState.degraded
              : LocalCaptureState.capturing;
        } else if (event.status == CameraCaptureStatus.opening ||
            event.status == CameraCaptureStatus.configuring) {
          mappedCapture = LocalCaptureState.starting;
        } else if (event.status == CameraCaptureStatus.degradedNoPreview) {
          mappedCapture = LocalCaptureState.degraded;
        } else {
          mappedCapture = LocalCaptureState.stopped;
        }

        final isCapturing = event.status == CameraCaptureStatus.capturing;
        if (isCapturing) {
          _activeCaptureGeneration = eventGen;
        } else if (event.status == CameraCaptureStatus.idle) {
          if (_activeCaptureGeneration == eventGen) {
            _activeCaptureGeneration = null;
          }
        }

        final confirmedId = event.openedCameraId;
        final isIdVerified = isCapturing &&
            event.isDeviceOpenedVerified &&
            confirmedId != null &&
            confirmedId.trim().isNotEmpty &&
            confirmedId == state.selectedCameraId;

        final normalizedLens = normalizeNativeLensFacing(event.openedLensFacing);
        final isLensVerified = isCapturing && normalizedLens != null;

        // Clear errors ONLY when capture has succeeded (capturing/degradedNoPreview) or stopped
        // cleanly to idle while not preserving an error; never on opening/configuring initiation.
        final shouldClearError =
            event.status == CameraCaptureStatus.capturing ||
            event.status == CameraCaptureStatus.degradedNoPreview ||
            (event.status == CameraCaptureStatus.idle &&
                state.captureStatus != CameraCaptureStatus.error);

        state = state.copyWith(
          captureStatus: event.status,
          textureId: event.textureId ?? (event.status.isCapturing ? state.textureId : null),
          activeCaptureCameraId: isIdVerified ? confirmedId : (isCapturing ? null : state.activeCaptureCameraId),
          activeCaptureLens: isLensVerified ? normalizedLens : (isCapturing ? null : state.activeCaptureLens),
          isNativeCameraIdVerified: isIdVerified,
          isNativeLensFacingVerified: isLensVerified,
          activeCaptureWidth: event.width ?? state.activeCaptureWidth,
          activeCaptureHeight: event.height ?? state.activeCaptureHeight,
          activeCaptureFps: event.fps ?? state.activeCaptureFps,
          isEncoderActive: event.isEncoderActive,
          codecName: event.codecName,
          codecAcceleration: event.codecAcceleration,
          isHardwareAcceleratedEncoder: event.isHardwareAccelerated,
          isCaptureRequestStarted: event.isCaptureRequestStarted,
          hasPreviewFrame: event.hasPreviewFrame,
          isCameraDeviceOpened: event.isCameraDeviceOpened,
          isSessionConfigured: event.isSessionConfigured,
          isPreviewAttached: event.isPreviewAttached,
          isRemoteStreamingActive: event.isRemoteStreamingActive,
          isDegraded: event.isDegraded,
          degradedReason: event.degradedReason,
          clearCaptureError: shouldClearError,
          connectionStatus: state.connectionStatus.copyWith(
            localCapture: mappedCapture,
          ),
        );
      }

      // Synchronize local capture status with recovery coordinator
      _recoveryCoordinator.configure(
        userId: _activeRegistrationUserId,
        cameraId: state.cameraId,
        generation: _reconciliationGeneration,
        isLocallyCapturing: state.isLocallyCapturing,
      );
    });
  }

  /// Attaches Flutter preview texture to active service-owned capture session (Phase 21.5.1.2)
  Future<bool> attachPreview() async {
    final result = await _captureService.attachPreview();
    if (result != null) {
      state = state.copyWith(
        textureId: result.textureId,
        isPreviewAttached: result.isPreviewAttached,
        hasPreviewFrame: result.hasPreviewFrame,
        isDegraded: result.isDegraded,
        degradedReason: result.degradedReason,
      );
      return true;
    }
    return false;
  }

  /// Detaches Flutter preview texture from active capture session without stopping capture (Phase 21.5.1.2)
  Future<bool> detachPreview() async {
    final success = await _captureService.detachPreview();
    if (success) {
      state = state.copyWith(
        clearTextureId: true,
        isPreviewAttached: false,
        hasPreviewFrame: false,
        isDegraded: !state.isEncoderActive,
        degradedReason: !state.isEncoderActive ? 'Preview detached without active encoder' : null,
      );
    }
    return success;
  }

  /// Starts native hardware camera capture.
  ///
  /// Guarantees:
  /// 1. Verifies Camera runtime permission before opening hardware.
  /// 2. Verifies hardware capabilities were discovered and resolves actual camera ID.
  /// 3. Validates joint resolution & FPS combination against HAL capabilities before starting.
  /// 4. Initiates zero-copy SurfaceTexture preview via PlatformChannel.
  /// 5. Does NOT report camera as streaming/online (local capture is not remote streaming).
  /// 6. Idempotent: returns true if already capturing with matching configuration.
  Future<bool> startCapture() async {
    if (!state.hasCameraPermission) {
      state = state.copyWith(
        captureStatus: CameraCaptureStatus.error,
        captureError: 'Camera permission is required to start camera preview.',
        captureErrorCode: 'PERMISSION_DENIED',
      );
      return false;
    }

    if (state.isCapturing) {
      return true;
    }

    // 1. Verify hardware availability
    if (!state.hasDiscoveredHardware) {
      state = state.copyWith(
        captureStatus: CameraCaptureStatus.error,
        captureError:
            'Cannot start capture: camera hardware capabilities have not been discovered.',
        captureErrorCode: 'HARDWARE_NOT_DISCOVERED',
      );
      return false;
    }

    // 2. Resolve target camera ID strictly from discovered hardware
    final targetCamera = state.currentHardwareCamera;
    if (targetCamera == null) {
      state = state.copyWith(
        captureStatus: CameraCaptureStatus.error,
        captureError:
            'Cannot start capture: no camera hardware found matching selected lens (${state.displayLens}).',
        captureErrorCode: 'CAMERA_NOT_FOUND',
      );
      return false;
    }

    final targetCameraId = targetCamera.cameraId;
    final effectiveResolution = state.effectiveCaptureResolution;
    final effectiveFps = state.effectiveCaptureFps;

    // 3. Validate resolution against sensor capabilities
    if (!targetCamera.supportsResolutionPreset(effectiveResolution)) {
      state = state.copyWith(
        captureStatus: CameraCaptureStatus.error,
        captureError:
            'Selected resolution ${effectiveResolution.name} is unsupported by the active camera sensor.',
        captureErrorCode: 'UNSUPPORTED_RESOLUTION',
      );
      return false;
    }

    // 4. Validate FPS against sensor capabilities
    if (!targetCamera.supportsFps(effectiveFps)) {
      state = state.copyWith(
        captureStatus: CameraCaptureStatus.error,
        captureError:
            'Selected frame rate $effectiveFps FPS is unsupported by the active camera sensor.',
        captureErrorCode: 'UNSUPPORTED_FPS',
      );
      return false;
    }

    // 5. Explicit capture-start authorization rule (Phase 21.6.3.2)
    final effectiveCombo =
        targetCamera.evaluateCombination(effectiveResolution, effectiveFps);
    if (effectiveCombo != CombinationSupportStatus.halVerified) {
      final reason = effectiveCombo ==
              CombinationSupportStatus.supportedUnverified
          ? 'Configuration (${effectiveResolution.name} @ $effectiveFps FPS) is unverified by Camera2 HAL timing metadata. Native capture requires HAL-verified configuration.'
          : 'Configuration (${effectiveResolution.name} @ $effectiveFps FPS) is unsupported on active sensor.';
      state = state.copyWith(
        captureStatus: CameraCaptureStatus.error,
        captureError: 'Capture not authorized: $reason',
        captureErrorCode: 'CONFIGURATION_NOT_AUTHORIZED',
        configurationStatus: CameraConfigurationActionStatus.unavailable,
        configurationMessage: reason,
        isNativeCameraIdVerified: false,
        isNativeLensFacingVerified: false,
      );
      return false;
    }

    // Determine target resolution width and height strictly from discovered capabilities
    final matching = targetCamera.resolutions
        .where((r) => r.matchesPreset(effectiveResolution))
        .toList();
    if (matching.isEmpty) {
      state = state.copyWith(
        captureStatus: CameraCaptureStatus.error,
        captureError:
            'No matching hardware resolution dimensions found for ${effectiveResolution.name}.',
        captureErrorCode: 'UNSUPPORTED_RESOLUTION',
      );
      return false;
    }
    final reqWidth = matching.first.width;
    final reqHeight = matching.first.height;

    final currentGen = ++_allocatedCaptureGeneration;
    final initialUserId = _activeRegistrationUserId;
    final initialSessionGen = _registrationGeneration;

    // Transition to opening WITHOUT clearing prior error/errorCode prematurely;
    // error state is cleared strictly upon confirmed capture success (Phase 21.6.3.2.10).
    state = state.copyWith(
      captureStatus: CameraCaptureStatus.opening,
      isCapturePausedByResourceSafety: false,
    );

    try {
      final result = await _captureService.startCapture(
        cameraId: targetCameraId,
        width: reqWidth,
        height: reqHeight,
        fps: effectiveFps,
        enableEncoder: true,
      );

      // Verify account/session and generation mutation authority (Phase 21.6.3.2.2 / Phase 21.6.3.2.10)
      final hasSessionAuthority = _activeRegistrationUserId == initialUserId &&
          _registrationGeneration == initialSessionGen;
      final hasGenerationAuthority = result.generation != null &&
          result.generation! > 0 &&
          result.generation == currentGen &&
          _allocatedCaptureGeneration == currentGen;

      if (!hasSessionAuthority || !hasGenerationAuthority) {
        // Capture was cancelled, superseded while in-flight, or session changed.
        // Do NOT clear or overwrite newer operation's error state!
        final genToStop = (result.generation != null && result.generation! > 0)
            ? result.generation!
            : currentGen;
        await _captureService.stopCapture(generation: genToStop);
        return false;
      }

      if (result.status == CameraCaptureStatus.error || result.errorMessage != null) {
        state = state.copyWith(
          captureStatus: CameraCaptureStatus.error,
          captureError: result.errorMessage ?? 'Failed to start camera capture',
          captureErrorCode: result.errorCode ?? 'CAPTURE_ERROR',
          clearTextureId: true,
          clearActiveCaptureCameraId: true,
          clearActiveCaptureLens: true,
          isNativeCameraIdVerified: false,
          isNativeLensFacingVerified: false,
        );
        return false;
      }

      final confirmedId = result.openedCameraId;
      if (result.status == CameraCaptureStatus.capturing) {
        // Validate native opened camera identity before declaring active capture (Phase 21.6.3.2 / Phase 21.6.3.2.1)
        final isMismatch = confirmedId == null ||
            confirmedId.trim().isEmpty ||
            confirmedId != targetCameraId ||
            !result.isDeviceOpenedVerified;

        if (isMismatch) {
          await _captureService.stopCapture(generation: currentGen);
          state = state.copyWith(
            captureStatus: CameraCaptureStatus.error,
            captureError: !result.isDeviceOpenedVerified
                ? 'Native camera device-open unverified: hardware CameraDevice confirmation missing.'
                : 'Native camera identity verification failed: requested "$targetCameraId", but native opened "${confirmedId ?? "none"}".',
            captureErrorCode: !result.isDeviceOpenedVerified
                ? 'CAMERA_DEVICE_UNVERIFIED'
                : 'CAMERA_IDENTITY_MISMATCH',
            clearTextureId: true,
            clearActiveCaptureCameraId: true,
            clearActiveCaptureLens: true,
            isNativeCameraIdVerified: false,
            isNativeLensFacingVerified: false,
          );
          return false;
        }
      }

      final isCapturing = result.status == CameraCaptureStatus.capturing;
      if (isCapturing) {
        _activeCaptureGeneration = currentGen;
      }

      final isIdVerified = isCapturing &&
          result.isDeviceOpenedVerified &&
          confirmedId != null &&
          confirmedId.trim().isNotEmpty &&
          confirmedId == targetCameraId;

      final normalizedLens = normalizeNativeLensFacing(result.openedLensFacing);
      final isLensVerified = isCapturing && normalizedLens != null;

      // Clear stale error/errorCode only when capture start has succeeded (capturing/degradedNoPreview)
      final shouldClearError = isCapturing ||
          result.status == CameraCaptureStatus.degradedNoPreview;

      state = state.copyWith(
        captureStatus: result.status,
        textureId: result.textureId,
        activeCaptureCameraId: isIdVerified ? confirmedId : null,
        activeCaptureLens: isLensVerified ? normalizedLens : null,
        isNativeCameraIdVerified: isIdVerified,
        isNativeLensFacingVerified: isLensVerified,
        activeCaptureWidth: result.width ?? reqWidth,
        activeCaptureHeight: result.height ?? reqHeight,
        activeCaptureFps: result.fps ?? effectiveFps,
        isEncoderActive: result.isEncoderActive,
        codecName: result.codecName,
        codecAcceleration: result.codecAcceleration,
        isHardwareAcceleratedEncoder: result.isHardwareAccelerated,
        isCaptureRequestStarted: result.isCaptureRequestStarted,
        hasPreviewFrame: result.hasPreviewFrame,
        clearCaptureError: shouldClearError,
      );
      if (isCapturing && isIdVerified) {
        unawaited(_syncCameraSignalingConnectionIfReady(
          captureGeneration: currentGen,
          userId: initialUserId,
          sessionGeneration: initialSessionGen,
        ));
      }
      return true;
    } catch (e) {
      if (_allocatedCaptureGeneration != currentGen ||
          _activeRegistrationUserId != initialUserId ||
          _registrationGeneration != initialSessionGen) {
        return false;
      }
      state = state.copyWith(
        captureStatus: CameraCaptureStatus.error,
        captureError: e.toString(),
        captureErrorCode: e is PlatformException ? e.code : 'CAPTURE_ERROR',
        clearTextureId: true,
        clearActiveCaptureCameraId: true,
        clearActiveCaptureLens: true,
        isNativeCameraIdVerified: false,
        isNativeLensFacingVerified: false,
      );
      return false;
    }
  }

  /// Stops native camera capture and releases preview and encoder resources. Idempotent.
  /// Optional [generation] scopes the stop operation so older asynchronous teardowns
  /// cannot kill a newer capture session (Phase 21.6.3.2.1 / Phase 21.6.3.2.2 / Phase 21.6.3.2.3).
  Future<bool> stopCapture({int? generation}) async {
    final activeGen = _activeCaptureGeneration;
    final currentTarget = activeGen ?? _allocatedCaptureGeneration;

    // 1. If explicit generation is provided, validate it matches active or allocated generation
    if (generation != null) {
      if (activeGen != null && generation != activeGen) {
        // Obsolete generation stop requested; ignore so active capture is unaffected
        return false;
      }
      if (activeGen == null && generation != _allocatedCaptureGeneration) {
        // Obsolete generation stop requested against in-flight start
        return false;
      }
    }

    // 2. If ordinary stop without generation, check if already idle
    if (generation == null &&
        activeGen == null &&
        state.captureStatus == CameraCaptureStatus.idle &&
        state.textureId == null) {
      return true;
    }

    final targetGen = generation ?? currentTarget;

    // Capture an immutable Stop operation identity before awaiting native code (Phase 21.6.3.2.3 / Phase 21.6.3.2.4)
    final opId = ++_stopOperationCounter;
    final token = StopOperationToken(
      operationId: opId,
      targetGeneration: targetGen,
      allocatedGenerationAtStart: _allocatedCaptureGeneration,
      userId: _activeRegistrationUserId,
      sessionGeneration: _registrationGeneration,
    );
    _activeStopToken = token;

    try {
      state = state.copyWith(captureStatus: CameraCaptureStatus.stopping);
      bool stopped = false;
      try {
        stopped = await _captureService.stopCapture(generation: targetGen);
      } catch (_) {
        stopped = false;
      }

      // Post-await generation fencing: verify this Stop operation still owns Dart state (Phase 21.6.3.2.3 / Phase 21.6.3.2.4)
      final hasAuthority = token.hasStateMutationAuthority(
        currentAllocatedGeneration: _allocatedCaptureGeneration,
        currentActiveGeneration: _activeCaptureGeneration,
        latestStopOperationId: _stopOperationCounter,
        currentUserId: _activeRegistrationUserId,
        currentSessionGeneration: _registrationGeneration,
      );

      if (!stopped) {
        // If native stop failed, publish error ONLY if this stop still owns state.
        // A stale failed stop MUST NOT overwrite a newer successful capture with an error!
        if (hasAuthority) {
          state = state.copyWith(
            captureStatus: CameraCaptureStatus.error,
            captureError: 'Failed to stop native camera capture generation $targetGen.',
            captureErrorCode: 'STOP_CAPTURE_FAILED',
            connectionStatus: state.connectionStatus.copyWith(
              localCapture: LocalCaptureState.error,
            ),
          );
        }
        return false;
      }

      if (!hasAuthority) {
        // Stale Stop completion: native stopped targetGen, but a newer generation (N+1)
        // was allocated or activated, or account session changed while stop was in-flight.
        // Must NOT publish idle, must NOT clear textures, must NOT alter activeCaptureGeneration!
        return false;
      }

      // On confirmed authoritative stop, clear active capture generation
      _activeCaptureGeneration = null;

      state = state.copyWith(
        captureStatus: CameraCaptureStatus.idle,
        clearCaptureError: true,
        clearTextureId: true,
        clearActiveCaptureCameraId: true,
        clearActiveCaptureLens: true,
        isEncoderActive: false,
        isCaptureRequestStarted: false,
        hasPreviewFrame: false,
        isPreviewAttached: false,
        isCameraDeviceOpened: false,
        isSessionConfigured: false,
        isNativeCameraIdVerified: false,
        isNativeLensFacingVerified: false,
        isResourceProtectionActive:
            _isResourceReconfigInFlight ? state.isResourceProtectionActive : false,
        clearProtectedCapture: !_isResourceReconfigInFlight,
        connectionStatus: state.connectionStatus.copyWith(
          localCapture: LocalCaptureState.stopped,
        ),
      );
      if (!_isResourceReconfigInFlight) {
        unawaited(_disconnectSignalingSafely(reason: 'Camera capture stopped'));
      }
      return true;
    } finally {
      if (identical(_activeStopToken, token)) {
        _activeStopToken = null;
      }
    }
  }

  /// Switches active camera lens and reconfigures active capture session if running.
  Future<bool> switchCameraLens(CameraLensFacing newLens) async {
    if (state.selectedLens == newLens) {
      return true;
    }

    final matchingCam =
        state.hardwareCameras.where((c) => c.lensFacing == newLens).firstOrNull;
    if (matchingCam == null) {
      state = state.copyWith(
        configurationStatus: CameraConfigurationActionStatus.unavailable,
        configurationMessage:
            'Cannot switch camera: lens ${newLens == CameraLensFacing.front ? "Front" : "Back"} is not present on device.',
        errorMessage: 'Target lens unavailable on hardware.',
      );
      return false;
    }

    invalidateInFlightConfiguration();

    state = state.copyWith(
      selectedLens: newLens,
      selectedCameraId: matchingCam.cameraId,
    );

    if (state.isCapturing) {
      final width = state.activeCaptureWidth ?? 1280;
      final height = state.activeCaptureHeight ?? 720;
      final fps = state.activeCaptureFps ?? state.targetFps;
      final switchGen = ++_allocatedCaptureGeneration;
      final initialUserId = _activeRegistrationUserId;
      final initialSessionGen = _registrationGeneration;

      try {
        final result = await _captureService.switchCamera(
          cameraId: matchingCam.cameraId,
          width: width,
          height: height,
          fps: fps,
        );

        // Verify session and generation mutation authority (Phase 21.6.3.2.2 / Phase 21.6.3.2.10)
        final hasSessionAuthority = _activeRegistrationUserId == initialUserId &&
            _registrationGeneration == initialSessionGen;
        final hasGenerationAuthority = result.generation != null &&
            result.generation! > 0 &&
            result.generation == switchGen &&
            _allocatedCaptureGeneration == switchGen;

        if (!hasSessionAuthority || !hasGenerationAuthority) {
          final genToStop = (result.generation != null && result.generation! > 0)
              ? result.generation!
              : switchGen;
          await _captureService.stopCapture(generation: genToStop);
          return false;
        }

        if (result.status == CameraCaptureStatus.error || result.errorMessage != null) {
          state = state.copyWith(
            captureStatus: CameraCaptureStatus.error,
            captureError: result.errorMessage ?? 'Failed to switch camera',
            captureErrorCode: result.errorCode ?? 'SWITCH_CAMERA_FAILED',
            clearTextureId: true,
            clearActiveCaptureCameraId: true,
            clearActiveCaptureLens: true,
            isNativeCameraIdVerified: false,
            isNativeLensFacingVerified: false,
          );
          return false;
        }

        final confirmedId = result.openedCameraId;
        final isMismatch = confirmedId == null ||
            confirmedId.trim().isEmpty ||
            confirmedId != matchingCam.cameraId ||
            !result.isDeviceOpenedVerified;

        if (isMismatch) {
          await _captureService.stopCapture(generation: switchGen);
          if (_activeCaptureGeneration == switchGen) {
            _activeCaptureGeneration = null;
          }
          state = state.copyWith(
            captureStatus: CameraCaptureStatus.error,
            captureError: !result.isDeviceOpenedVerified
                ? 'Native camera switch device-open unverified: hardware CameraDevice confirmation missing.'
                : 'Native camera switch identity mismatch: expected "${matchingCam.cameraId}", but native opened "${confirmedId ?? "none"}".',
            captureErrorCode: !result.isDeviceOpenedVerified
                ? 'CAMERA_DEVICE_UNVERIFIED'
                : 'CAMERA_IDENTITY_MISMATCH',
            clearTextureId: true,
            clearActiveCaptureCameraId: true,
            clearActiveCaptureLens: true,
            isNativeCameraIdVerified: false,
            isNativeLensFacingVerified: false,
          );
          return false;
        }

        _activeCaptureGeneration = switchGen;

        final normalizedLens = normalizeNativeLensFacing(result.openedLensFacing);
        final isLensVerified = normalizedLens != null;
        final shouldClearError =
            result.status == CameraCaptureStatus.capturing ||
            result.status == CameraCaptureStatus.degradedNoPreview;

        state = state.copyWith(
          captureStatus: result.status,
          textureId: result.textureId ?? state.textureId,
          activeCaptureCameraId: confirmedId,
          activeCaptureLens: isLensVerified ? normalizedLens : null,
          isNativeCameraIdVerified: true,
          isNativeLensFacingVerified: isLensVerified,
          activeCaptureWidth: result.width ?? width,
          activeCaptureHeight: result.height ?? height,
          activeCaptureFps: result.fps ?? fps,
          isEncoderActive: result.isEncoderActive,
          clearCaptureError: shouldClearError,
        );
        return true;
      } catch (e) {
        if (_allocatedCaptureGeneration != switchGen ||
            _activeRegistrationUserId != initialUserId ||
            _registrationGeneration != initialSessionGen) {
          return false;
        }
        state = state.copyWith(
          captureStatus: CameraCaptureStatus.error,
          captureError: e.toString(),
          captureErrorCode: e is PlatformException ? e.code : 'SWITCH_CAMERA_FAILED',
          clearTextureId: true,
          clearActiveCaptureCameraId: true,
          clearActiveCaptureLens: true,
          isNativeCameraIdVerified: false,
          isNativeLensFacingVerified: false,
        );
        return false;
      }
    }
    return true;
  }

  /// App lifecycle state change handler (Phase 21.5.1.1).
  ///
  /// Background Lifecycle Policy:
  /// A normal transition to background (paused, inactive, detached) MUST NOT
  /// automatically stop a Camera engine that was explicitly started and successfully
  /// promoted to a Camera foreground service under PlatformSupervisorService.
  /// The Flutter preview detaches independently while service-owned capture persists.
  ///
  /// Upon resume, queries native platform HAL reality via [syncCaptureState] to align
  /// presentation state without spuriously launching a secondary capture session.
  void handleAppLifecycleState(AppLifecycleState lifecycleState) {
    final isBackgrounded = lifecycleState == AppLifecycleState.paused ||
        lifecycleState == AppLifecycleState.inactive ||
        lifecycleState == AppLifecycleState.detached;

    state = state.copyWith(
      connectionStatus: state.connectionStatus.copyWith(
        isAppBackgrounded: isBackgrounded,
      ),
    );

    _recoveryCoordinator.handleLifecycleState(
      lifecycleState,
      isLocallyCapturing: state.isLocallyCapturing,
      cameraId: state.cameraId,
    );

    if (lifecycleState == AppLifecycleState.paused ||
        lifecycleState == AppLifecycleState.inactive ||
        lifecycleState == AppLifecycleState.detached) {
      // NOTE: Service-owned Camera capture is maintained continuously in the background
      // by PlatformSupervisorService. Do NOT terminate capture on background transition.
    } else if (lifecycleState == AppLifecycleState.resumed) {
      // Synchronize presentation state with actual native platform engine status
      syncCaptureState();
    }
  }

  /// Synchronizes camera capture state with the native platform engine.
  /// Ensures Flutter presentation state accurately reflects native HAL reality
  /// following activity lifecycle pauses, recreation, or external state mutations.
  Future<void> syncCaptureState() async {
    final syncGen = _allocatedCaptureGeneration;
    final syncUserId = _activeRegistrationUserId;
    final syncSessionGen = _registrationGeneration;
    try {
      final nativeState = await _captureService.getCaptureState();
      if (_allocatedCaptureGeneration != syncGen ||
          _activeRegistrationUserId != syncUserId ||
          _registrationGeneration != syncSessionGen) {
        return;
      }
      if (nativeState.status == CameraCaptureStatus.idle ||
          nativeState.status == CameraCaptureStatus.error) {
        if (state.isCapturing ||
            state.isOpeningCapture ||
            nativeState.isPausedByThermalCritical) {
          _activeCaptureGeneration = null;
          final isErr = nativeState.status == CameraCaptureStatus.error;
          final isThermalPaused = nativeState.isPausedByThermalCritical;
          state = state.copyWith(
            captureStatus: nativeState.status,
            clearTextureId: true,
            clearActiveCaptureCameraId: true,
            clearActiveCaptureLens: true,
            isNativeCameraIdVerified: false,
            isNativeLensFacingVerified: false,
            isEncoderActive: false,
            isCaptureRequestStarted: false,
            hasPreviewFrame: false,
            isPreviewAttached: false,
            isCameraDeviceOpened: false,
            isSessionConfigured: false,
            isDegraded: false,
            isResourceProtectionActive: false,
            clearProtectedCapture: true,
            isCapturePausedByResourceSafety:
                isThermalPaused ? true : state.isCapturePausedByResourceSafety,
            thermalPressureLevel: isThermalPaused
                ? ThermalPressureLevel.critical
                : state.thermalPressureLevel,
            resourceProtectionMessage: isThermalPaused
                ? 'Thermal Critical: Camera capture paused safely. Storage remains unaffected.'
                : state.resourceProtectionMessage,
            captureError: isErr ? nativeState.errorMessage : null,
            captureErrorCode: isErr ? (nativeState.errorCode ?? 'CAPTURE_ERROR') : null,
            clearCaptureError: !isErr,
            connectionStatus: state.connectionStatus.copyWith(
              localCapture: isErr
                  ? LocalCaptureState.error
                  : LocalCaptureState.stopped,
            ),
          );
        }
      } else if (nativeState.status == CameraCaptureStatus.capturing ||
          nativeState.status == CameraCaptureStatus.degradedNoPreview) {
        if (nativeState.generation != null && nativeState.generation! > 0) {
          _activeCaptureGeneration = nativeState.generation;
        }
        var effectiveState = nativeState;
        // If native engine is running without an attached preview, reattach preview texture
        if (nativeState.textureId == null) {
          final attached = await _captureService.attachPreview();
          if (attached != null && attached.textureId != null) {
            effectiveState = attached;
          }
        }
        final confirmedId = effectiveState.openedCameraId;
        final isIdVerified = effectiveState.isDeviceOpenedVerified &&
            confirmedId != null &&
            confirmedId.trim().isNotEmpty;
        final normalizedLens = normalizeNativeLensFacing(effectiveState.openedLensFacing);
        state = state.copyWith(
          captureStatus: effectiveState.status,
          textureId: effectiveState.textureId,
          activeCaptureCameraId: isIdVerified ? confirmedId : null,
          activeCaptureLens: normalizedLens,
          isNativeCameraIdVerified: isIdVerified,
          isNativeLensFacingVerified: normalizedLens != null,
          activeCaptureWidth: effectiveState.width,
          activeCaptureHeight: effectiveState.height,
          activeCaptureFps: effectiveState.fps,
          isEncoderActive: effectiveState.isEncoderActive,
          codecName: effectiveState.codecName,
          codecAcceleration: effectiveState.codecAcceleration,
          isHardwareAcceleratedEncoder: effectiveState.isHardwareAccelerated,
          isCaptureRequestStarted: effectiveState.isCaptureRequestStarted,
          hasPreviewFrame: effectiveState.hasPreviewFrame,
          isCameraDeviceOpened: effectiveState.isCameraDeviceOpened,
          isSessionConfigured: effectiveState.isSessionConfigured,
          isPreviewAttached: effectiveState.isPreviewAttached,
          isRemoteStreamingActive: effectiveState.isRemoteStreamingActive,
          isDegraded: effectiveState.isDegraded,
          degradedReason: effectiveState.degradedReason,
          clearCaptureError: true,
          connectionStatus: state.connectionStatus.copyWith(
            localCapture: effectiveState.status == CameraCaptureStatus.degradedNoPreview
                ? LocalCaptureState.degraded
                : LocalCaptureState.capturing,
          ),
        );
      }
    } catch (_) {}
  }

  /// Asynchronously reconciles local status with authoritative backend status
  /// via GET /api/v1/cameras/:cameraId/status.
  ///
  /// LIFECYCLE & FRESHNESS INVARIANTS (Phase 21.6.1):
  /// 1. Increments monotonic [_reconciliationGeneration].
  /// 2. Stale responses from prior generations or camera instances are strictly discarded.
  /// 3. Network timeouts or connectivity failures set [BackendCameraStatus.stale] and record
  ///    [reconciliationError] without modifying local capture status or fabricating OFFLINE/STOPPED.
  /// 4. 401/403 session expirations clear backend authorization without stopping native capture.
  /// 5. 404 marks instance as notFound and resets registration.
  /// 6. Does not report remote availability unless backend confirms STREAMING and signaling is connected.
  Future<void> reconcileStatus({
    required String sessionToken,
    String? forcedCameraId,
  }) async {
    final targetCameraId = forcedCameraId ?? state.cameraId;
    if (targetCameraId == null || targetCameraId.isEmpty) {
      state = state.copyWith(
        connectionStatus: state.connectionStatus.copyWith(
          registration: DeviceRegistrationState.unregistered,
          backendStatus: BackendCameraStatus.unknown,
          clearBackendRawStatus: true,
          clearLastReconciledAt: true,
        ),
      );
      return;
    }

    if (sessionToken.isEmpty) {
      _recoveryCoordinator.handleFailure(
        failureType: CameraConnectionFailureType.authenticationExpired,
        errorMessage: 'Authentication token required.',
        sessionToken: sessionToken,
        cameraId: targetCameraId,
        generation: _reconciliationGeneration,
      );
      state = state.copyWith(
        connectionStatus: state.connectionStatus.copyWith(
          reconciliationError: 'Authentication token required.',
          isReconciling: false,
        ),
      );
      return;
    }

    _reconciliationGeneration++;
    final currentGen = _reconciliationGeneration;

    _recoveryCoordinator.configure(
      userId: _activeRegistrationUserId,
      cameraId: targetCameraId,
      generation: currentGen,
      isLocallyCapturing: state.isLocallyCapturing,
      sessionToken: sessionToken,
    );

    state = state.copyWith(
      connectionStatus: state.connectionStatus.copyWith(
        isReconciling: true,
        generation: currentGen,
      ),
    );

    final service =
        _reconciliationService ?? HttpCameraStatusReconciliationService();
    final result = await service.reconcileStatus(
      sessionToken: sessionToken,
      cameraId: targetCameraId,
      generation: currentGen,
    );

    // Stale check: discard if a newer reconciliation was requested or cameraId changed
    if (_reconciliationGeneration != currentGen ||
        state.cameraId != targetCameraId) {
      return;
    }

    if (result.isNetworkError) {
      state = state.copyWith(
        connectionStatus: state.connectionStatus.copyWith(
          backendStatus: BackendCameraStatus.stale,
          reconciliationError:
              result.errorMessage ?? 'Network timeout while refreshing status',
          isReconciling: false,
        ),
      );
      _recoveryCoordinator.handleFailure(
        failureType: CameraConnectionFailureType.networkUnavailable,
        errorMessage:
            result.errorMessage ?? 'Network timeout while refreshing status',
        sessionToken: sessionToken,
        cameraId: targetCameraId,
        generation: currentGen,
      );
      return;
    }

    if (result.isAuthError) {
      state = state.copyWith(
        connectionStatus: state.connectionStatus.copyWith(
          backendStatus: BackendCameraStatus.unknown,
          reconciliationError:
              result.errorMessage ?? 'Session expired or unauthorized',
          isReconciling: false,
        ),
      );
      _recoveryCoordinator.handleFailure(
        failureType: CameraConnectionFailureType.authenticationExpired,
        errorMessage:
            result.errorMessage ?? 'Session expired or unauthorized',
        sessionToken: sessionToken,
        cameraId: targetCameraId,
        generation: currentGen,
      );
      return;
    }

    if (result.isNotFound) {
      // REGISTRATION INTEGRITY INVARIANT (Phase 21.6.1.1):
      // HTTP 404 indicates the Camera status resource is missing or unready on backend.
      // It does NOT indicate device registration is missing or revoked.
      // Stored credentials, deviceId, isRegistered, and isConfigured are fully preserved
      // so that retry or refresh remains possible without wiping local state.
      state = state.copyWith(
        connectionStatus: state.connectionStatus.copyWith(
          backendStatus: BackendCameraStatus.notFound,
          reconciliationError:
              result.errorMessage ?? 'Camera status resource not found on backend (HTTP 404)',
          isReconciling: false,
        ),
      );
      _recoveryCoordinator.handleFailure(
        failureType: CameraConnectionFailureType.cameraNotFound,
        errorMessage: result.errorMessage ??
            'Camera status resource not found on backend (HTTP 404)',
        sessionToken: sessionToken,
        cameraId: targetCameraId,
        generation: currentGen,
      );
      return;
    }

    if (!result.success) {
      state = state.copyWith(
        connectionStatus: state.connectionStatus.copyWith(
          backendStatus: BackendCameraStatus.stale,
          reconciliationError:
              result.errorMessage ?? 'Status reconciliation query failed',
          isReconciling: false,
        ),
      );
      _recoveryCoordinator.handleFailure(
        failureType: CameraConnectionFailureType.temporaryServerFailure,
        errorMessage:
            result.errorMessage ?? 'Status reconciliation query failed',
        sessionToken: sessionToken,
        cameraId: targetCameraId,
        generation: currentGen,
      );
      return;
    }

    // Map backend status to lifecycle status for backward compatibility
    CameraLifecycleStatus lifecycleStatus = state.status;
    switch (result.status) {
      case BackendCameraStatus.streaming:
        lifecycleStatus = CameraLifecycleStatus.streaming;
        break;
      case BackendCameraStatus.online:
        lifecycleStatus = CameraLifecycleStatus.online;
        break;
      case BackendCameraStatus.offline:
        lifecycleStatus = CameraLifecycleStatus.offline;
        break;
      case BackendCameraStatus.connecting:
        lifecycleStatus = CameraLifecycleStatus.connecting;
        break;
      case BackendCameraStatus.reconnecting:
        lifecycleStatus = CameraLifecycleStatus.reconnecting;
        break;
      case BackendCameraStatus.error:
        lifecycleStatus = CameraLifecycleStatus.error;
        break;
      default:
        break;
    }

    state = state.copyWith(
      status: lifecycleStatus,
      activeViewersCount: result.activeViewerCount ?? state.activeViewersCount,
      lastSeenAt: result.lastSeenAt,
      connectionStatus: state.connectionStatus.copyWith(
        backendStatus: result.status,
        backendRawStatus: result.rawStatus,
        backendEndpointStatus: result.endpointStatus,
        activeViewerCount: result.activeViewerCount,
        hasActiveSessions: result.hasActiveSessions,
        lastReconciledAt: DateTime.now(),
        backendLastSeenAt: result.lastSeenAt,
        backendStartedAt: result.startedAt,
        backendStoppedAt: result.stoppedAt,
        backendUpdatedAt: result.updatedAt,
        isHeartbeatStale: result.isHeartbeatStale,
        heartbeatTimeoutMs: result.heartbeatTimeoutMs,
        isReconciling: false,
        clearReconciliationError: true,
      ),
    );

    _recoveryCoordinator.handleSuccess(generation: currentGen);
  }

  /// Probes current native thermal and memory telemetry without polling wakeup timers (Phase 21.7.2)
  Future<CameraResourceTelemetry> probeResourceTelemetry() async {
    final source = _resourceTelemetrySource ??
        (_captureService is CameraResourceTelemetrySource
            ? _captureService as CameraResourceTelemetrySource
            : null);
    if (source == null) {
      const unavail = CameraResourceTelemetry.unavailable();
      await handleResourceTelemetry(unavail);
      return unavail;
    }
    final telemetry = await source.getResourceTelemetry();
    await handleResourceTelemetry(telemetry);
    return telemetry;
  }

  void _listenToResourceEvents() {
    final source = _resourceTelemetrySource ??
        (_captureService is CameraResourceTelemetrySource
            ? _captureService as CameraResourceTelemetrySource
            : null);
    if (source == null) return;
    _resourceSubscription = source.resourceEvents.listen((telemetry) {
      handleResourceTelemetry(telemetry);
    });
  }

  CameraSignalingBridge? get _resolvedSignalingBridge =>
      _signalingBridge ??
      (_captureService is CameraSignalingBridge
          ? _captureService as CameraSignalingBridge
          : null);

  void _listenToSignalingEvents() {
    final bridge = _resolvedSignalingBridge;
    if (bridge == null) return;
    _signalingSubscription = bridge.signalingEvents.listen((event) {
      handleSignalingStatusEvent(event);
    });
  }

  /// Processes a sanitized native signaling state update (Phase 22.6).
  /// Never lowers Phase 22 fail-closed certification gates (`isPhase22Implemented`).
  void handleSignalingStatusEvent(CameraSignalingStatusEvent event) {
    state = state.copyWith(
      connectionStatus: state.connectionStatus.copyWith(
        signaling: event.state,
        lastFailureType: event.exhausted
            ? CameraConnectionFailureType.signalingFailure
            : (event.connected ? null : state.connectionStatus.lastFailureType),
        clearLastFailureType: event.connected,
        recoveryErrorMessage: event.exhausted
            ? (event.reason ?? 'Signaling reconnect attempts exhausted.')
            : (event.connected ? null : state.connectionStatus.recoveryErrorMessage),
        clearRecoveryErrorMessage: event.connected,
      ),
    );
  }

  Future<void> _disconnectSignalingSafely({String reason = 'Camera stopped'}) async {
    final bridge = _resolvedSignalingBridge;
    if (bridge == null) return;
    try {
      await bridge.disconnectSignaling(reason: reason);
    } catch (_) {}
    if (state.connectionStatus.signaling != SignalingConnectionState.disconnected) {
      state = state.copyWith(
        connectionStatus: state.connectionStatus.copyWith(
          signaling: SignalingConnectionState.disconnected,
        ),
      );
    }
  }

  Future<void> _syncCameraSignalingConnectionIfReady({
    required int captureGeneration,
    required String? userId,
    required int sessionGeneration,
  }) async {
    final bridge = _resolvedSignalingBridge;
    if (bridge == null || _secureStorage == null) return;
    final camId = state.cameraId?.trim() ?? '';
    final devId = state.deviceId?.trim() ?? '';
    if (camId.isEmpty || devId.isEmpty) return;

    String? deviceCredential;
    String effectiveCamId = camId;
    String effectiveDevId = devId;
    await _storageLock.synchronized(() async {
      if (_activeCaptureGeneration != captureGeneration ||
          _activeRegistrationUserId != userId ||
          _registrationGeneration != sessionGeneration) {
        return;
      }
      final storedUser = await _secureStorage!.read(key: _keyCameraUserId);
      if (userId != null &&
          userId.isNotEmpty &&
          storedUser != null &&
          storedUser.isNotEmpty &&
          storedUser != userId) {
        return;
      }
      deviceCredential = await _secureStorage!.read(key: _keyCameraDeviceCredential);
      final storedCam = await _secureStorage!.read(key: _keyCameraInstanceId);
      final storedDev = await _secureStorage!.read(key: _keyCameraDeviceId);
      if (storedCam != null && storedCam.trim().isNotEmpty) {
        effectiveCamId = storedCam.trim();
      }
      if (storedDev != null && storedDev.trim().isNotEmpty) {
        effectiveDevId = storedDev.trim();
      }
    });

    final cred = deviceCredential?.trim() ?? '';
    if (cred.isEmpty) return;
    if (_activeCaptureGeneration != captureGeneration ||
        _activeRegistrationUserId != userId ||
        _registrationGeneration != sessionGeneration ||
        !state.isCapturing) {
      return;
    }

    await bridge.connectSignaling(
      apiBaseUrl: AppConfig.current.apiBaseUrl,
      cameraId: effectiveCamId,
      deviceId: effectiveDevId,
      deviceCredential: cred,
      allowInsecureDevLocalhost: AppConfig.current.environment == 'development',
    );
  }

  /// Processes a resource telemetry snapshot with generation fencing, cooldown, and hysteresis (Phase 21.7.2).
  Future<void> handleResourceTelemetry(CameraResourceTelemetry telemetry) async {
    // Generation fence: reject telemetry tied to a stale or disposed capture generation
    if (telemetry.generation != null) {
      final expectedGen = _activeCaptureGeneration ?? _allocatedCaptureGeneration;
      if (expectedGen <= 0 || telemetry.generation != expectedGen) {
        return;
      }
      if (_activeCaptureGeneration == null &&
          state.captureStatus != CameraCaptureStatus.opening &&
          state.captureStatus != CameraCaptureStatus.configuring) {
        return;
      }
    }

    final initialUserId = _activeRegistrationUserId;
    final initialSessionGen = _registrationGeneration;

    state = state.copyWith(
      thermalPressureLevel: telemetry.thermalLevel,
      memoryPressureLevel: telemetry.memoryLevel,
      isSystemMemoryLow: telemetry.isSystemMemoryLow,
      isProcessHeapHigh: telemetry.isProcessHeapHigh,
    );

    // 1. Critical Thermal Safety Policy (never gated by cooldown)
    if (telemetry.thermalLevel == ThermalPressureLevel.critical) {
      _recoveryNormalSince = null;
      _lastProtectionStepAt = _clock();

      if (state.isCapturing || state.isOpeningCapture) {
        final actionId = ++_resourceActionCounter;
        final targetGen = _activeCaptureGeneration ?? _allocatedCaptureGeneration;
        _isResourceReconfigInFlight = true;
        try {
          await stopCapture(generation: targetGen);
          if (_activeRegistrationUserId != initialUserId ||
              _registrationGeneration != initialSessionGen ||
              _resourceActionCounter != actionId) {
            return;
          }
          // Do not mutate state if a newer capture started concurrently
          if (_activeCaptureGeneration != null && _activeCaptureGeneration != targetGen) {
            return;
          }
          state = state.copyWith(
            isCapturePausedByResourceSafety: true,
            isResourceProtectionActive: false,
            clearProtectedCapture: true,
            resourceProtectionMessage:
                'Thermal Critical: Camera capture paused safely. Storage remains unaffected.',
          );
        } finally {
          _isResourceReconfigInFlight = false;
        }
      } else {
        state = state.copyWith(
          resourceProtectionMessage:
              'Thermal Critical: Device cooling required before starting Camera capture.',
        );
      }
      return;
    }

    // 2. Thermal or Memory Warning Handling
    final isWarning = telemetry.thermalLevel == ThermalPressureLevel.warning ||
        telemetry.memoryLevel == MemoryPressureLevel.warning;

    if (isWarning) {
      _recoveryNormalSince = null;
      final warningPrefix = telemetry.thermalLevel == ThermalPressureLevel.warning
          ? 'Thermal Warning'
          : (telemetry.isProcessHeapHigh
              ? 'Process Memory Warning'
              : 'System Low-Memory Warning');

      if (!state.isCapturing) {
        state = state.copyWith(
          resourceProtectionMessage:
              '$warningPrefix detected. Capture configuration unchanged while idle.',
        );
        return;
      }

      if (_isResourceReconfigInFlight) {
        return;
      }

      final now = _clock();
      if (_lastProtectionStepAt != null &&
          now.difference(_lastProtectionStepAt!) < _protectionCooldown) {
        return;
      }

      final decision = CameraResourceProtectionPolicy.selectSupportedStepDown(
        hardware: state.currentHardwareCamera,
        currentResolution: state.effectiveCaptureResolution,
        currentFps: state.effectiveCaptureFps,
      );

      if (decision.actionType == ResourceProtectionActionType.warnOnly ||
          decision.targetResolution == null ||
          decision.targetFps == null) {
        _lastProtectionStepAt = now;
        state = state.copyWith(
          resourceProtectionMessage: '$warningPrefix: ${decision.reason}',
        );
        return;
      }

      await _applyResourceProtectionStepDown(
        decision: decision,
        warningPrefix: warningPrefix,
      );
      return;
    }

    // 3. Normal Recovery with Hysteresis & User-Preference Fence
    if (telemetry.thermalLevel == ThermalPressureLevel.normal &&
        telemetry.memoryLevel == MemoryPressureLevel.normal) {
      if (!state.isResourceProtectionActive) {
        if (state.isCapturePausedByResourceSafety) {
          state = state.copyWith(
            isCapturePausedByResourceSafety: false,
            resourceProtectionMessage:
                'Thermal conditions normalized. Ready to start Camera when authorized.',
          );
        } else if (state.resourceProtectionMessage != null) {
          state = state.copyWith(clearResourceProtectionMessage: true);
        }
        _recoveryNormalSince = null;
        return;
      }

      final now = _clock();
      _recoveryNormalSince ??= now;

      final hysteresisSatisfied =
          now.difference(_recoveryNormalSince!) >= _recoveryHysteresis;
      final cooldownSatisfied = _lastProtectionStepAt == null ||
          now.difference(_lastProtectionStepAt!) >= _protectionCooldown;

      if (hysteresisSatisfied && cooldownSatisfied && !_isResourceReconfigInFlight) {
        await _restoreNormalQuality();
      }
      return;
    }

    // 4. Telemetry Unavailable
    if (!telemetry.isThermalAvailable && !telemetry.isMemoryAvailable) {
      if (!state.isResourceProtectionActive && state.resourceProtectionMessage == null) {
        state = state.copyWith(
          resourceProtectionMessage: 'Resource telemetry unavailable on this platform.',
        );
      }
    }
  }

  Future<void> _applyResourceProtectionStepDown({
    required ResourceProtectionDecision decision,
    required String warningPrefix,
  }) async {
    final actionId = ++_resourceActionCounter;
    final baseGen = _activeCaptureGeneration ?? _allocatedCaptureGeneration;
    final prefEpoch = _userPreferenceEpoch;
    final initialUserId = _activeRegistrationUserId;
    final initialSessionGen = _registrationGeneration;

    _lastProtectionStepAt = _clock();
    _protectionBasePrefEpoch = prefEpoch;
    _isResourceReconfigInFlight = true;

    try {
      final stopped = await stopCapture(generation: baseGen);
      if (!stopped ||
          _resourceActionCounter != actionId ||
          _userPreferenceEpoch != prefEpoch ||
          _activeRegistrationUserId != initialUserId ||
          _registrationGeneration != initialSessionGen) {
        return;
      }

      // Apply temporary safety configuration WITHOUT mutating user preferences (selectedResolution / targetFps)
      state = state.copyWith(
        isResourceProtectionActive: true,
        protectedCaptureResolution: decision.targetResolution,
        protectedCaptureFps: decision.targetFps,
        resourceProtectionMessage: '$warningPrefix: ${decision.reason}',
      );

      await startCapture();
    } finally {
      _isResourceReconfigInFlight = false;
    }
  }

  Future<void> _restoreNormalQuality() async {
    final actionId = ++_resourceActionCounter;
    final baseGen = _activeCaptureGeneration ?? _allocatedCaptureGeneration;
    final initialUserId = _activeRegistrationUserId;
    final initialSessionGen = _registrationGeneration;

    // If user explicitly updated preferences while protection was active, do not override them;
    // simply clear the stale safety override and exit.
    if (_protectionBasePrefEpoch != null &&
        _userPreferenceEpoch != _protectionBasePrefEpoch) {
      _recoveryNormalSince = null;
      _protectionBasePrefEpoch = null;
      state = state.copyWith(
        isResourceProtectionActive: false,
        clearProtectedCapture: true,
        clearResourceProtectionMessage: true,
      );
      return;
    }

    final prefEpoch = _userPreferenceEpoch;
    _lastProtectionStepAt = _clock();
    _recoveryNormalSince = null;
    _protectionBasePrefEpoch = null;
    _isResourceReconfigInFlight = true;

    try {
      if (state.isCapturing && baseGen > 0) {
        final stopped = await stopCapture(generation: baseGen);
        if (!stopped ||
            _resourceActionCounter != actionId ||
            _userPreferenceEpoch != prefEpoch ||
            _activeRegistrationUserId != initialUserId ||
            _registrationGeneration != initialSessionGen) {
          return;
        }
      }

      if (_userPreferenceEpoch != prefEpoch ||
          _activeRegistrationUserId != initialUserId ||
          _registrationGeneration != initialSessionGen) {
        return;
      }

      state = state.copyWith(
        isResourceProtectionActive: false,
        clearProtectedCapture: true,
        resourceProtectionMessage:
            'Thermal and memory conditions normalized. Normal quality restored.',
      );

      if (state.hasCameraPermission && state.isCaptureAuthorized) {
        await startCapture();
      }
    } finally {
      _isResourceReconfigInFlight = false;
    }
  }

  /// Clears active capture error message and returns to idle state if in error
  void clearCaptureError() {
    state = state.copyWith(
      clearCaptureError: true,
      captureStatus: state.captureStatus == CameraCaptureStatus.error
          ? CameraCaptureStatus.idle
          : state.captureStatus,
    );
  }

    /// Clears transient success banner message
  void clearSuccessMessage() {
    state = state.copyWith(successMessage: null);
  }
}

/// Global Riverpod Provider for Camera State
final cameraStateProvider =
    StateNotifierProvider<CameraStateNotifier, CameraState>((ref) {
  final storage = ref.watch(secureStorageProvider);
  final reconciliation = ref.watch(cameraStatusReconciliationServiceProvider);
  final coordinator = ref.watch(cameraConnectionRecoveryCoordinatorProvider);

  final notifier = CameraStateNotifier(
    permissionService: PlatformCameraPermissionService(),
    hardwareService: PlatformCameraHardwareService(),
    registrationService: HttpCameraRegistrationService(),
    deviceIdentityService: MethodChannelDeviceIdentityService(),
    secureStorage: storage,
    captureService: PlatformCameraCaptureService(),
    reconciliationService: reconciliation,
    recoveryCoordinator: coordinator,
  );

  // Auto-dispose the notifier on provider disposal, unregistering from active instances
  ref.onDispose(() {
    notifier.dispose();
  });

  // 1. Register async session-cleared hook with AuthStateNotifier when provider is active.
  //    Ensures the live notifier's state is reset if session is cleared while active.
  //    (Immediate invalidation hook is registered globally at startup in main.dart / root lifecycle).
  Future<void> sessionClearedHook() async {
    notifier.invalidateInFlightRegistrations();
    await notifier.clearCameraRegistration();
  }

  AuthStateNotifier.registerSessionClearedHook(sessionClearedHook);
  ref.onDispose(() {
    AuthStateNotifier.unregisterSessionClearedHook(sessionClearedHook);
  });

  // 2. Reactively listen to AuthState changes
  // Catches account switching (User A -> User B) without application restart,
  // or state transitioning to unauthenticated.
  ref.listen<AuthState>(authStateProvider, (previous, next) {
    final prevUserId = previous?.session?.user.id;
    final nextUserId = next.session?.user.id;

    if (next.status == AuthStatus.unauthenticated) {
      notifier.invalidateInFlightRegistrations();
      notifier.clearCameraRegistration();
    } else if (prevUserId != null && nextUserId != null && prevUserId != nextUserId) {
      notifier.invalidateInFlightRegistrations();
      notifier.clearCameraRegistration();
    }
  });

  return notifier;
});
