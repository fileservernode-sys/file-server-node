/**
 * ZDEXCLOUD — PHASE 22.1 TEST SUITE
 * WEBRTC MEDIA TRANSPORT FOUNDATION & ARCHITECTURE TESTS
 *
 * Execution Policy: WRITE-ONLY. ZERO TESTS EXECUTED.
 * Test Execution Status: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CameraStreamSessionStatus } from '@prisma/client';
import {
  getNonSecretMediaFoundationDescriptor,
  inspectH264SdpNegotiationContract,
  evaluateMediaSessionActivationGate
} from '../src/services/camera_webrtc_architecture.js';

describe('Phase 22.1 — WebRTC Media Transport Foundation & Architecture', () => {
  it('1. Exposes non-secret media foundation architecture preserving signaling and Storage boundaries', () => {
    const descriptor = getNonSecretMediaFoundationDescriptor();

    assert.equal(descriptor.protocol, 'WEBRTC');
    assert.equal(descriptor.signalingPath, '/ws/camera-signaling');
    assert.equal(descriptor.controlPlaneSeparatedFromMedia, true);
    assert.equal(descriptor.storageGatewayIsolated, true);
    assert.equal(descriptor.mediaTransportImplemented, false);
    assert.equal(descriptor.audioSupportedInV1, false);
    assert.equal(descriptor.encryption.mode, 'DTLS_SRTP_TRANSPORT');
    assert.equal(descriptor.encryption.endToEndAcrossDirectAndTurnRelay, true);
    assert.equal(descriptor.encryption.endToEndAcrossFutureSfu, false);
    assert.equal(descriptor.videoCodecContract.primaryCodec, 'H264');
    assert.equal(descriptor.videoCodecContract.hardwareEncoderAvailabilityDoesNotImplyBrowserCompatibility, true);
    assert.equal(descriptor.iceInfrastructure.stunTurnDeploymentStatus, 'DEFERRED_TO_PHASE_22_2');
    assert.equal(descriptor.iceInfrastructure.sfuStatus, 'DEFERRED_TO_PHASE_24');
    assert.equal(descriptor.iceInfrastructure.turnCredentialTtlSeconds, 600);
  });

  it('2. Inspects SDP H.264 constrained/baseline negotiation and DTLS fingerprint requirements', () => {
    const validH264Sdp = [
      'v=0',
      'o=- 100 2 IN IP4 127.0.0.1',
      's=-',
      'm=video 9 UDP/TLS/RTP/SAVPF 96 97',
      'a=fingerprint:sha-256 AA:BB:CC:DD',
      'a=rtpmap:96 H264/90000',
      'a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
      'a=rtpmap:97 VP8/90000'
    ].join('\r\n');

    const inspected = inspectH264SdpNegotiationContract(validH264Sdp);
    assert.equal(inspected.hasVideoMedia, true);
    assert.equal(inspected.hasAudioMedia, false);
    assert.equal(inspected.hasDtlsFingerprint, true);
    assert.equal(inspected.hasH264, true);
    assert.deepEqual(inspected.h264ProfileLevelIds, ['42e01f']);
    assert.equal(inspected.hasPreferredConstrainedOrBaselineH264, true);
    assert.equal(inspected.isDtlsVideoReadyForPhase22Negotiation, true);

    const noDtlsOrNonBaseline = [
      'v=0',
      'm=video 9 RTP/AVP 96',
      'a=rtpmap:96 H264/90000',
      'a=fmtp:96 profile-level-id=640028'
    ].join('\r\n');
    const rejected = inspectH264SdpNegotiationContract(noDtlsOrNonBaseline);
    assert.equal(rejected.hasDtlsFingerprint, false);
    assert.equal(rejected.hasPreferredConstrainedOrBaselineH264, false);
    assert.equal(rejected.isDtlsVideoReadyForPhase22Negotiation, false);
  });

  it('3. Enforces fail-closed activation gate before claiming active remote streaming', () => {
    const now = new Date('2026-12-01T21:55:00.000Z');
    const future = new Date('2026-12-01T22:10:00.000Z');

    const unimplemented = evaluateMediaSessionActivationGate({
      mediaTransportImplemented: false,
      sessionStatus: CameraStreamSessionStatus.NEGOTIATING,
      expiresAt: future,
      now,
      hasStreamingEntitlement: true,
      iceConnected: true,
      confirmedVideoFrames: true
    });
    assert.deepEqual(unimplemented, { allowed: false, reason: 'MEDIA_TRANSPORT_NOT_IMPLEMENTED' });

    const expired = evaluateMediaSessionActivationGate({
      mediaTransportImplemented: true,
      sessionStatus: CameraStreamSessionStatus.NEGOTIATING,
      expiresAt: new Date(now.getTime() - 1000),
      now,
      hasStreamingEntitlement: true,
      iceConnected: true,
      confirmedVideoFrames: true
    });
    assert.deepEqual(expired, { allowed: false, reason: 'SESSION_EXPIRED' });

    const revoked = evaluateMediaSessionActivationGate({
      mediaTransportImplemented: true,
      sessionStatus: CameraStreamSessionStatus.REVOKED,
      expiresAt: future,
      now,
      hasStreamingEntitlement: true,
      iceConnected: true,
      confirmedVideoFrames: true
    });
    assert.deepEqual(revoked, { allowed: false, reason: 'SESSION_TERMINAL_OR_INVALID' });

    const unentitled = evaluateMediaSessionActivationGate({
      mediaTransportImplemented: true,
      sessionStatus: CameraStreamSessionStatus.NEGOTIATING,
      expiresAt: future,
      now,
      hasStreamingEntitlement: false,
      iceConnected: true,
      confirmedVideoFrames: true
    });
    assert.deepEqual(unentitled, { allowed: false, reason: 'STREAMING_NOT_ENTITLED' });

    const iceOnly = evaluateMediaSessionActivationGate({
      mediaTransportImplemented: true,
      sessionStatus: CameraStreamSessionStatus.NEGOTIATING,
      expiresAt: future,
      now,
      hasStreamingEntitlement: true,
      iceConnected: false,
      confirmedVideoFrames: true
    });
    assert.deepEqual(iceOnly, { allowed: false, reason: 'ICE_NOT_CONNECTED' });

    const noFrames = evaluateMediaSessionActivationGate({
      mediaTransportImplemented: true,
      sessionStatus: CameraStreamSessionStatus.NEGOTIATING,
      expiresAt: future,
      now,
      hasStreamingEntitlement: true,
      iceConnected: true,
      confirmedVideoFrames: false
    });
    assert.deepEqual(noFrames, { allowed: false, reason: 'VIDEO_DELIVERY_UNCONFIRMED' });

    const ok = evaluateMediaSessionActivationGate({
      mediaTransportImplemented: true,
      sessionStatus: CameraStreamSessionStatus.NEGOTIATING,
      expiresAt: future,
      now,
      hasStreamingEntitlement: true,
      iceConnected: true,
      confirmedVideoFrames: true
    });
    assert.deepEqual(ok, { allowed: true });
  });
});
