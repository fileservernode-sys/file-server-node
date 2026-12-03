import { CameraStreamSessionStatus, CameraTransportType } from '@prisma/client';
import { config } from '../config/env.js';

/**
 * ZdexCloud Phase 22.1 — WebRTC Media Transport Foundation & Architecture Contract
 *
 * Defines the explicit architectural boundaries between:
 * 1. Backend signaling control plane (/ws/camera-signaling)
 * 2. WebRTC peer-to-peer / future TURN-relayed media transport (DTLS-SRTP)
 * 3. Storage HTTP server and outbound WebSocket relay gateway (/tunnel)
 *
 * Pre-22.2 Invariants:
 * - Signaling alone NEVER promotes a stream session to ACTIVE or CameraInstance to STREAMING.
 * - No STUN/TURN secrets or private relay credentials are embedded or exposed before TURN provisioning.
 * - Audio and cloud/local recording remain disabled in V1 video-only foundation.
 */

export interface WebRtcMediaFoundationDescriptor {
  protocol: 'WEBRTC';
  architecture: 'ANDROID_NATIVE_WEBRTC_TO_BROWSER';
  signalingPath: string;
  controlPlaneSeparatedFromMedia: true;
  storageGatewayIsolated: true;
  mediaTransportImplemented: false;
  audioSupportedInV1: false;
  encryption: {
    mode: 'DTLS_SRTP_TRANSPORT';
    endToEndAcrossDirectAndTurnRelay: true;
    endToEndAcrossFutureSfu: false;
  };
  videoCodecContract: {
    primaryCodec: 'H264';
    androidMimeType: 'video/avc';
    preferredProfileLevelIds: readonly string[];
    requiresExplicitBrowserSdpNegotiation: true;
    hardwareEncoderAvailabilityDoesNotImplyBrowserCompatibility: true;
  };
  iceInfrastructure: {
    stunTurnDeploymentStatus: 'DEFERRED_TO_PHASE_22_2';
    sfuStatus: 'DEFERRED_TO_PHASE_24';
    ephemeralTurnHmacRequired: true;
    turnCredentialTtlSeconds: number;
    supportedTransportTypes: readonly CameraTransportType[];
  };
}

export interface H264SdpContractInspection {
  hasVideoMedia: boolean;
  hasAudioMedia: boolean;
  hasDtlsFingerprint: boolean;
  offeredVideoCodecs: string[];
  hasH264: boolean;
  h264ProfileLevelIds: string[];
  hasPreferredConstrainedOrBaselineH264: boolean;
  isDtlsVideoReadyForPhase22Negotiation: boolean;
}

export interface MediaSessionActivationCheckInput {
  mediaTransportImplemented: boolean;
  sessionStatus: CameraStreamSessionStatus;
  expiresAt: Date | null;
  now?: Date;
  hasStreamingEntitlement: boolean;
  iceConnected: boolean;
  confirmedVideoFrames: boolean;
}

export interface MediaSessionActivationCheckResult {
  allowed: boolean;
  reason?:
    | 'MEDIA_TRANSPORT_NOT_IMPLEMENTED'
    | 'SESSION_TERMINAL_OR_INVALID'
    | 'SESSION_EXPIRED'
    | 'STREAMING_NOT_ENTITLED'
    | 'ICE_NOT_CONNECTED'
    | 'VIDEO_DELIVERY_UNCONFIRMED';
}

const PREFERRED_H264_PROFILE_PREFIXES = ['42e0', '4200'];

export function getNonSecretMediaFoundationDescriptor(): WebRtcMediaFoundationDescriptor {
  return {
    protocol: 'WEBRTC',
    architecture: 'ANDROID_NATIVE_WEBRTC_TO_BROWSER',
    signalingPath: config.CAMERA_SIGNALING_PATH,
    controlPlaneSeparatedFromMedia: true,
    storageGatewayIsolated: true,
    mediaTransportImplemented: false,
    audioSupportedInV1: false,
    encryption: {
      mode: 'DTLS_SRTP_TRANSPORT',
      endToEndAcrossDirectAndTurnRelay: true,
      endToEndAcrossFutureSfu: false
    },
    videoCodecContract: {
      primaryCodec: 'H264',
      androidMimeType: 'video/avc',
      preferredProfileLevelIds: ['42e01f', '42001f'],
      requiresExplicitBrowserSdpNegotiation: true,
      hardwareEncoderAvailabilityDoesNotImplyBrowserCompatibility: true
    },
    iceInfrastructure: {
      stunTurnDeploymentStatus: 'DEFERRED_TO_PHASE_22_2',
      sfuStatus: 'DEFERRED_TO_PHASE_24',
      ephemeralTurnHmacRequired: true,
      turnCredentialTtlSeconds: 600,
      supportedTransportTypes: [
        CameraTransportType.P2P,
        CameraTransportType.TURN_RELAY,
        CameraTransportType.SFU
      ]
    }
  };
}

/**
 * Inspects SDP lines safely without logging raw SDP, fingerprints, or network IP addresses.
 */
export function inspectH264SdpNegotiationContract(sdp: string): H264SdpContractInspection {
  const lines = typeof sdp === 'string' ? sdp.split(/\r?\n/) : [];
  let inVideoSection = false;
  let hasVideoMedia = false;
  let hasAudioMedia = false;
  let hasDtlsFingerprint = false;
  const codecs = new Set<string>();
  const profileIds = new Set<string>();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('m=video ')) {
      hasVideoMedia = true;
      inVideoSection = true;
      continue;
    }
    if (line.startsWith('m=audio ')) {
      hasAudioMedia = true;
      inVideoSection = false;
      continue;
    }
    if (line.startsWith('m=')) {
      inVideoSection = false;
      continue;
    }

    if (line.startsWith('a=fingerprint:')) {
      hasDtlsFingerprint = true;
      continue;
    }

    if (inVideoSection && line.startsWith('a=rtpmap:')) {
      const match = /^a=rtpmap:\d+\s+([A-Za-z0-9_-]+)\/\d+/i.exec(line);
      if (match?.[1]) {
        const codec = match[1].toUpperCase();
        if (codec !== 'RTX' && codec !== 'RED' && codec !== 'ULPFEC' && codec !== 'FLEXFEC-03') {
          codecs.add(codec);
        }
      }
      continue;
    }

    if (inVideoSection && line.startsWith('a=fmtp:')) {
      const profileMatch = /profile-level-id=([0-9a-fA-F]{6})/i.exec(line);
      if (profileMatch?.[1]) {
        profileIds.add(profileMatch[1].toLowerCase());
      }
    }
  }

  const offeredVideoCodecs = Array.from(codecs);
  const h264ProfileLevelIds = Array.from(profileIds);
  const hasH264 = codecs.has('H264');
  const hasPreferredConstrainedOrBaselineH264 =
    hasH264 &&
    h264ProfileLevelIds.some((id) =>
      PREFERRED_H264_PROFILE_PREFIXES.some((prefix) => id.startsWith(prefix))
    );

  return {
    hasVideoMedia,
    hasAudioMedia,
    hasDtlsFingerprint,
    offeredVideoCodecs,
    hasH264,
    h264ProfileLevelIds,
    hasPreferredConstrainedOrBaselineH264,
    isDtlsVideoReadyForPhase22Negotiation:
      hasVideoMedia && hasDtlsFingerprint && hasPreferredConstrainedOrBaselineH264
  };
}

/**
 * Enforces fail-closed Phase 22 gating before transitioning any CameraStreamSession to ACTIVE
 * or claiming a viewer is receiving live media.
 */
export function evaluateMediaSessionActivationGate(
  input: MediaSessionActivationCheckInput
): MediaSessionActivationCheckResult {
  if (!input.mediaTransportImplemented) {
    return { allowed: false, reason: 'MEDIA_TRANSPORT_NOT_IMPLEMENTED' };
  }

  if (
    input.sessionStatus !== CameraStreamSessionStatus.INITIATED &&
    input.sessionStatus !== CameraStreamSessionStatus.NEGOTIATING &&
    input.sessionStatus !== CameraStreamSessionStatus.ACTIVE
  ) {
    return { allowed: false, reason: 'SESSION_TERMINAL_OR_INVALID' };
  }

  const now = input.now ?? new Date();
  if (!input.expiresAt || input.expiresAt <= now) {
    return { allowed: false, reason: 'SESSION_EXPIRED' };
  }

  if (!input.hasStreamingEntitlement) {
    return { allowed: false, reason: 'STREAMING_NOT_ENTITLED' };
  }

  if (!input.iceConnected) {
    return { allowed: false, reason: 'ICE_NOT_CONNECTED' };
  }

  if (!input.confirmedVideoFrames) {
    return { allowed: false, reason: 'VIDEO_DELIVERY_UNCONFIRMED' };
  }

  return { allowed: true };
}
