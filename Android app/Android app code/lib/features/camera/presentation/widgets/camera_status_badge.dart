import 'package:flutter/material.dart';
import '../../../../core/theme/app_colors.dart';
import '../../../../core/theme/app_spacing.dart';
import '../../../../core/theme/app_typography.dart';
import '../../application/camera_state.dart';
import '../../domain/entities/camera_connection_status.dart';

/// Reusable Camera Status Badge — Aligned with ZdexCloud Design System
///
/// Supports either legacy [CameraLifecycleStatus] or modern [CameraConnectionStatusModel]
/// to present honest, decoupled status without conflating local capture with remote streaming.
class CameraStatusBadge extends StatelessWidget {
  final CameraLifecycleStatus? status;
  final CameraConnectionStatusModel? connectionStatus;

  const CameraStatusBadge({
    super.key,
    this.status,
    this.connectionStatus,
  }) : assert(status != null || connectionStatus != null,
            'Must provide either status or connectionStatus');

  @override
  Widget build(BuildContext context) {
    late Color textColor;
    late Color bgColor;
    late String label;

    if (connectionStatus != null) {
      final conn = connectionStatus!;
      if (conn.isAuthRequired) {
        textColor = AppColors.statusError;
        bgColor = AppColors.statusErrorBg;
        label = 'AUTH REQUIRED';
      } else if (conn.localCapture == LocalCaptureState.error ||
          conn.backendStatus == BackendCameraStatus.error) {
        textColor = AppColors.statusError;
        bgColor = AppColors.statusErrorBg;
        label = 'ERROR';
      } else if (conn.recoveryMode == CameraRecoveryMode.reconnecting) {
        textColor = AppColors.statusConnecting;
        bgColor = AppColors.statusConnectingBg;
        label = 'RECONNECTING...';
      } else if (conn.recoveryMode == CameraRecoveryMode.scheduled) {
        textColor = AppColors.statusConnecting;
        bgColor = AppColors.statusConnectingBg;
        label = 'RETRY SCHEDULED';
      } else if (conn.recoveryMode == CameraRecoveryMode.suspendedByLifecycle) {
        textColor = AppColors.textMuted;
        bgColor = AppColors.surfaceSubtle;
        label = 'RECOVERY SUSPENDED';
      } else if (conn.isStale) {
        textColor = AppColors.statusConnecting;
        bgColor = AppColors.statusConnectingBg;
        label = 'STATUS STALE';
      } else if (conn.isRemoteViewingAvailable) {
        textColor = AppColors.statusOnline;
        bgColor = AppColors.statusOnlineBg;
        label = 'LIVE STREAMING';
      } else if (conn.backendStatus == BackendCameraStatus.streaming &&
          !conn.isMediaTransportCertified) {
        textColor = AppColors.statusConnecting;
        bgColor = AppColors.statusConnectingBg;
        label = 'MEDIA TRANSPORT NOT CERTIFIED';
      } else if (conn.isLocallyCapturing && conn.isAppBackgrounded) {
        textColor = AppColors.primary;
        bgColor = AppColors.primarySubtle;
        label = 'CAPTURE CONTINUES';
      } else if (conn.isLocallyCapturing) {
        textColor = AppColors.primary;
        bgColor = AppColors.primarySubtle;
        label = 'LOCAL PREVIEW ONLY';
      } else if (conn.backendStatus == BackendCameraStatus.streaming &&
          !conn.isLocallyCapturing) {
        textColor = AppColors.statusConnecting;
        bgColor = AppColors.statusConnectingBg;
        label = 'LOCAL CAPTURE STOPPED';
      } else if (conn.registration == DeviceRegistrationState.unregistered) {
        textColor = AppColors.textMuted;
        bgColor = AppColors.surfaceSubtle;
        label = 'NOT CONFIGURED';
      } else if (conn.backendStatus == BackendCameraStatus.online) {
        textColor = AppColors.statusOnline;
        bgColor = AppColors.statusOnlineBg;
        label = 'ONLINE (STANDBY)';
      } else if (conn.backendStatus == BackendCameraStatus.offline) {
        textColor = AppColors.statusOffline;
        bgColor = AppColors.statusOfflineBg;
        label = 'OFFLINE';
      } else if (conn.backendStatus == BackendCameraStatus.connecting ||
          conn.signaling.isConnecting) {
        textColor = AppColors.statusConnecting;
        bgColor = AppColors.statusConnectingBg;
        label = 'CONNECTING';
      } else if (conn.backendStatus == BackendCameraStatus.notFound) {
        textColor = AppColors.statusConnecting;
        bgColor = AppColors.statusConnectingBg;
        label = 'RESOURCE NOT FOUND (404)';
      } else {
        textColor = AppColors.textMuted;
        bgColor = AppColors.surfaceSubtle;
        label = conn.compositeSummaryLabel;
      }
    } else {
      switch (status!) {
        case CameraLifecycleStatus.notConfigured:
          textColor = AppColors.textMuted;
          bgColor = AppColors.surfaceSubtle;
          label = 'NOT CONFIGURED';
          break;
        case CameraLifecycleStatus.offline:
          textColor = AppColors.statusOffline;
          bgColor = AppColors.statusOfflineBg;
          label = 'OFFLINE';
          break;
        case CameraLifecycleStatus.connecting:
          textColor = AppColors.statusConnecting;
          bgColor = AppColors.statusConnectingBg;
          label = 'CONNECTING';
          break;
        case CameraLifecycleStatus.online:
          textColor = AppColors.statusOnline;
          bgColor = AppColors.statusOnlineBg;
          label = 'ONLINE';
          break;
        case CameraLifecycleStatus.streaming:
          textColor = AppColors.statusConnecting;
          bgColor = AppColors.statusConnectingBg;
          label = 'MEDIA TRANSPORT NOT CERTIFIED';
          break;
        case CameraLifecycleStatus.reconnecting:
          textColor = AppColors.statusConnecting;
          bgColor = AppColors.statusConnectingBg;
          label = 'RECONNECTING';
          break;
        case CameraLifecycleStatus.error:
          textColor = AppColors.statusError;
          bgColor = AppColors.statusErrorBg;
          label = 'ERROR';
          break;
      }
    }

    return Container(
      padding: const EdgeInsets.symmetric(
        horizontal: AppSpacing.xs,
        vertical: AppSpacing.xxs,
      ),
      decoration: BoxDecoration(
        color: bgColor,
        borderRadius: BorderRadius.circular(AppSpacing.radiusFull),
        border: Border.all(color: textColor.withValues(alpha: 0.3), width: 1.0),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Container(
            width: 6,
            height: 6,
            decoration: BoxDecoration(
              color: textColor,
              shape: BoxShape.circle,
            ),
          ),
          const SizedBox(width: AppSpacing.xxs),
          Text(
            label,
            style: AppTypography.caption.copyWith(
              color: textColor,
              fontWeight: FontWeight.bold,
              fontSize: 10.0,
              letterSpacing: 0.3,
            ),
          ),
        ],
      ),
    );
  }
}
