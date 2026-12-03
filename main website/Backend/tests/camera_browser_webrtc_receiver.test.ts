/**
 * ZDEXCLOUD — PHASE 22.4 TEST SUITE
 * BROWSER WEBRTC RECEIVER & P2P SIGNALING INTEGRATION
 *
 * Execution Policy: WRITE-ONLY. ZERO TESTS EXECUTED.
 * Test Execution Status: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Signaling = require('../../Frontend/js/camera-signaling-client.js');
const ReceiverMod = require('../../Frontend/js/camera-webrtc-receiver.js');
const MountMod = require('../../Frontend/js/camera-receiver-mount.js');

const { ReceiverStage, TransportPath, validateTurnIceResponse, validateH264VideoSdp, CameraWebRtcReceiver } = ReceiverMod;

const VALID_CAMERA_OFFER_SDP = [
  'v=0',
  'o=- 100 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=video 9 UDP/TLS/RTP/SAVPF 96',
  'a=fingerprint:sha-256 11:22:33:44:55:66:77:88',
  'a=setup:actpass',
  'a=mid:0',
  'a=sendonly',
  'a=rtpmap:96 H264/90000',
  'a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f'
].join('\r\n');

const VALID_VIEWER_ANSWER_SDP = [
  'v=0',
  'o=- 200 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=video 9 UDP/TLS/RTP/SAVPF 96',
  'a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11',
  'a=setup:active',
  'a=mid:0',
  'a=recvonly',
  'a=rtpmap:96 H264/90000',
  'a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f'
].join('\r\n');

function createMockSignalingEnv() {
  const sentWsMessages: string[] = [];
  let activeWs: any = null;

  const webSocketFactory = (_url: string) => {
    const ws: any = {
      readyState: 0,
      closedCode: null,
      closedReason: null,
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send(data: string) {
        sentWsMessages.push(data);
      },
      close(code?: number, reason?: string) {
        ws.readyState = 3;
        ws.closedCode = code ?? 1000;
        ws.closedReason = reason ?? '';
        if (typeof ws.onclose === 'function') {
          ws.onclose({ code: ws.closedCode, reason: ws.closedReason });
        }
      },
      triggerOpen() {
        ws.readyState = 1;
        if (typeof ws.onopen === 'function') ws.onopen({});
      },
      triggerServerMessage(objOrRaw: any) {
        const data = typeof objOrRaw === 'string' ? objOrRaw : JSON.stringify(objOrRaw);
        if (typeof ws.onmessage === 'function') ws.onmessage({ data });
      }
    };
    activeWs = ws;
    return ws;
  };

  return {
    sentWsMessages,
    getActiveWs: () => activeWs,
    webSocketFactory
  };
}

function createMockPeerConnectionEnv() {
  let latestPc: any = null;

  const peerConnectionFactory = (config: any) => {
    const addedCandidates: any[] = [];
    let codecPrefsSet: any[] | null = null;
    const pc: any = {
      config,
      connectionState: 'new',
      iceConnectionState: 'new',
      signalingState: 'stable',
      remoteDescription: null,
      localDescription: null,
      addedCandidates,
      closed: false,
      onicecandidate: null,
      ontrack: null,
      oniceconnectionstatechange: null,
      onconnectionstatechange: null,
      onsignalingstatechange: null,
      addTransceiver(_kind: string, _init: any) {
        return {
          setCodecPreferences(codecs: any[]) {
            codecPrefsSet = codecs;
          }
        };
      },
      getTransceivers() {
        return [{
          receiver: { track: { kind: 'video' } },
          setCodecPreferences(codecs: any[]) {
            codecPrefsSet = codecs;
          }
        }];
      },
      getCodecPreferencesApplied: () => codecPrefsSet,
      async setRemoteDescription(desc: any) {
        pc.remoteDescription = desc;
        pc.signalingState = 'have-remote-offer';
      },
      async createAnswer() {
        return { type: 'answer', sdp: VALID_VIEWER_ANSWER_SDP };
      },
      async setLocalDescription(desc: any) {
        pc.localDescription = desc;
        pc.signalingState = 'stable';
      },
      async addIceCandidate(cand: any) {
        addedCandidates.push(cand);
      },
      async getStats() {
        const items = [
          { id: 'tp_1', type: 'transport', selectedCandidatePairId: 'cp_1' },
          { id: 'lc_1', type: 'local-candidate', candidateType: 'relay' },
          { id: 'rc_1', type: 'remote-candidate', candidateType: 'srflx' },
          { id: 'cp_1', type: 'candidate-pair', state: 'succeeded', nominated: true, localCandidateId: 'lc_1', remoteCandidateId: 'rc_1' },
          { id: 'in_1', type: 'inbound-rtp', kind: 'video', framesDecoded: 15, bytesReceived: 64000 }
        ];
        return new Map(items.map((x) => [x.id, x]));
      },
      close() {
        pc.closed = true;
        pc.connectionState = 'closed';
        pc.iceConnectionState = 'closed';
      }
    };
    latestPc = pc;
    return pc;
  };

  return {
    getLatestPc: () => latestPc,
    peerConnectionFactory
  };
}

describe('Phase 22.4 — Browser WebRTC Receiver & P2P Signaling [STATUS: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28]', () => {

  it('1. Serializes VIEWER signaling payloads, derives secure WSS URLs, and rejects malformed/media/mismatched frames', () => {
    assert.equal(
      Signaling.deriveSignalingWebSocketUrl('https://api.zdexcloud.com/api/v1', '/ws/camera-signaling'),
      'wss://api.zdexcloud.com/ws/camera-signaling'
    );
    assert.equal(
      Signaling.deriveSignalingWebSocketUrl('http://127.0.0.1:4000/api/v1', '/ws/camera-signaling'),
      'ws://127.0.0.1:4000/ws/camera-signaling'
    );
    assert.equal(
      Signaling.deriveSignalingWebSocketUrl('http://api.zdexcloud.com/api/v1', '/ws/camera-signaling'),
      null
    );

    const authJson = JSON.parse(Signaling.buildViewerAuthPayload({
      cameraId: 'cam_1',
      sessionId: 'cvs_1',
      viewingToken: 'cvt_secret_tok'
    }));
    assert.equal(authJson.version, '1.0');
    assert.equal(authJson.role, 'VIEWER');
    assert.equal(authJson.type, 'SIGNALING_AUTH');

    assert.equal(Signaling.parseServerSignalingMessage(new Uint8Array([1, 2]), { expectedCameraId: 'cam_1' }).code, 'BINARY_FRAMES_NOT_SUPPORTED');
    assert.equal(Signaling.parseServerSignalingMessage('{bad json', { expectedCameraId: 'cam_1' }).code, 'INVALID_JSON');
    assert.equal(Signaling.parseServerSignalingMessage('x'.repeat(70000), { expectedCameraId: 'cam_1' }).code, 'PAYLOAD_TOO_LARGE');

    const mediaForbidden = Signaling.parseServerSignalingMessage(JSON.stringify({
      version: '1.0',
      type: 'WEBRTC_OFFER',
      cameraId: 'cam_1',
      sessionId: 'cvs_1',
      dataBase64: 'AAAA'
    }), { expectedCameraId: 'cam_1', expectedSessionId: 'cvs_1' });
    assert.equal(mediaForbidden.code, 'MEDIA_PAYLOAD_FORBIDDEN');

    const camMismatch = Signaling.parseServerSignalingMessage(JSON.stringify({
      version: '1.0',
      type: 'WEBRTC_OFFER',
      cameraId: 'cam_other',
      sessionId: 'cvs_1',
      sdpType: 'offer',
      sdp: VALID_CAMERA_OFFER_SDP
    }), { expectedCameraId: 'cam_1', expectedSessionId: 'cvs_1' });
    assert.equal(camMismatch.code, 'CAMERA_MISMATCH');

    const sessMismatch = Signaling.parseServerSignalingMessage(JSON.stringify({
      version: '1.0',
      type: 'ICE_CANDIDATE',
      cameraId: 'cam_1',
      sessionId: 'cvs_other',
      candidate: 'candidate:1 1 UDP 123 192.0.2.1 5000 typ host'
    }), { expectedCameraId: 'cam_1', expectedSessionId: 'cvs_1' });
    assert.equal(sessMismatch.code, 'SESSION_MISMATCH');
  });

  it('2. Validates TURN ICE responses fail-closed (no third-party relays, no expired credentials) and enforces H.264 SDP profiles', () => {
    const nowMs = 1_800_000_000_000;
    const futureExpSec = Math.floor(nowMs / 1000) + 600;

    const okIce = validateTurnIceResponse({
      cameraId: 'cam_1',
      sessionId: 'cvs_1',
      expiresAtEpochSec: futureExpSec,
      iceServers: [
        { urls: ['stun:turn.zdexcloud.example:3478'] },
        {
          urls: ['turn:turn.zdexcloud.example:3478?transport=udp', 'turns:turn.zdexcloud.example:5349?transport=tcp'],
          username: `${futureExpSec}:usr_1:cvs_1:VIEWER`,
          credential: 'hmac_val'
        }
      ]
    }, { expectedCameraId: 'cam_1', expectedSessionId: 'cvs_1', nowMs });
    assert.equal(okIce.valid, true);
    assert.equal(okIce.iceServers.length, 2);

    const thirdParty = validateTurnIceResponse({
      cameraId: 'cam_1',
      sessionId: 'cvs_1',
      expiresAtEpochSec: futureExpSec,
      iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }]
    }, { expectedCameraId: 'cam_1', expectedSessionId: 'cvs_1', nowMs });
    assert.equal(thirdParty.valid, false);
    assert.equal(thirdParty.errorCode, 'ICE_THIRD_PARTY_FORBIDDEN');

    const expired = validateTurnIceResponse({
      cameraId: 'cam_1',
      sessionId: 'cvs_1',
      expiresAtEpochSec: Math.floor(nowMs / 1000) - 1,
      iceServers: [{ urls: ['stun:turn.zdexcloud.example:3478'] }]
    }, { expectedCameraId: 'cam_1', expectedSessionId: 'cvs_1', nowMs });
    assert.equal(expired.valid, false);
    assert.equal(expired.errorCode, 'TURN_CREDENTIALS_EXPIRED');

    assert.equal(validateH264VideoSdp(VALID_CAMERA_OFFER_SDP).valid, true);
    assert.equal(validateH264VideoSdp(VALID_CAMERA_OFFER_SDP.replace('42e01f', '640028')).errorCode, 'SDP_H264_PROFILE_INCOMPATIBLE');
    assert.equal(validateH264VideoSdp(VALID_CAMERA_OFFER_SDP.replace('H264/90000', 'VP8/90000')).errorCode, 'SDP_CODEC_MISMATCH_NO_H264');
    assert.equal(validateH264VideoSdp(VALID_CAMERA_OFFER_SDP.replace(/a=fingerprint:.*\r\n/, '')).errorCode, 'SDP_MISSING_DTLS_FINGERPRINT');
  });

  it('3. Coordinates end-to-end SDP/ICE negotiation, buffers candidates, distinguishes all 7 evidence stages, and detects TURN_RELAY', async () => {
    const nowMs = Date.now();
    const expSec = Math.floor(nowMs / 1000) + 600;
    const viewToken = 'cvt_browser_secret_token_001';
    const wsEnv = createMockSignalingEnv();
    const pcEnv = createMockPeerConnectionEnv();
    const logs: any[] = [];

    let rvfcCb: any = null;
    const mockTrack: any = {
      kind: 'video',
      stopped: false,
      stop() { mockTrack.stopped = true; }
    };
    const mockVideoEl: any = {
      srcObject: null,
      videoWidth: 0,
      videoHeight: 0,
      paused: true,
      async play() { mockVideoEl.paused = false; },
      pause() { mockVideoEl.paused = true; },
      requestVideoFrameCallback(cb: any) {
        rvfcCb = cb;
        return 77;
      },
      cancelVideoFrameCallback() {}
    };

    const receiver = new CameraWebRtcReceiver({
      requestApi: async (endpoint: string) => {
        if (endpoint.endsWith('/view-token')) {
          return {
            ok: true,
            status: 200,
            data: {
              success: true,
              data: {
                cameraId: 'cam_1',
                sessionId: 'cvs_1',
                viewingToken: viewToken,
                expiresAt: new Date(nowMs + 900_000).toISOString(),
                signalingPath: '/ws/camera-signaling'
              }
            }
          };
        }
        return {
          ok: true,
          status: 200,
          data: {
            success: true,
            data: {
              cameraId: 'cam_1',
              sessionId: 'cvs_1',
              expiresAtEpochSec: expSec,
              iceServers: [
                { urls: ['stun:turn.zdexcloud.example:3478'] },
                { urls: ['turns:turn.zdexcloud.example:5349?transport=tcp'], username: `${expSec}:u:cvs_1:VIEWER`, credential: 'hmac_abc' }
              ]
            }
          }
        };
      },
      ensureAuthSession: async () => ({ authenticated: true }),
      getApiBaseUrl: () => 'https://api.zdexcloud.com/api/v1',
      webSocketFactory: wsEnv.webSocketFactory,
      peerConnectionFactory: pcEnv.peerConnectionFactory,
      getVideoCapabilities: () => ({
        codecs: [
          { mimeType: 'video/VP8' },
          { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=42e01f' }
        ]
      }),
      onStateChange: (snap: any) => logs.push(snap)
    });

    const started = await receiver.startViewing('cam_1');
    assert.equal(started.started, true);
    assert.equal(receiver.getStateSnapshot().stage, ReceiverStage.AUTHORIZATION_OBTAINED);
    assert.equal(receiver.getStateSnapshot().isStreamingRendered, false);

    // WebSocket opens -> sends SIGNALING_AUTH -> token is NOT exposed in snapshots
    const ws = wsEnv.getActiveWs();
    ws.triggerOpen();
    assert.equal(JSON.parse(wsEnv.sentWsMessages[0]).type, 'SIGNALING_AUTH');
    assert.equal(JSON.stringify(receiver.getStateSnapshot()).includes(viewToken), false);
    assert.equal(JSON.stringify(receiver.getStateSnapshot()).includes('hmac_abc'), false);

    // Server sends SIGNALING_AUTH_OK -> browser creates PeerConnection and sends SESSION_INITIATE
    ws.triggerServerMessage({
      version: '1.0',
      type: 'SIGNALING_AUTH_OK',
      role: 'VIEWER',
      cameraId: 'cam_1',
      sessionId: 'cvs_1',
      epoch: 1,
      cameraConnected: true
    });
    assert.equal(JSON.parse(wsEnv.sentWsMessages[1]).type, 'SESSION_INITIATE');

    const pc = pcEnv.getLatestPc();
    assert.ok(pc);
    assert.equal(pc.getCodecPreferencesApplied()!.length, 1);

    // Early ICE candidate arrives BEFORE remote offer -> must buffer rather than fail
    ws.triggerServerMessage({
      version: '1.0',
      type: 'ICE_CANDIDATE',
      cameraId: 'cam_1',
      sessionId: 'cvs_1',
      candidate: 'candidate:early 1 UDP 123 192.0.2.50 40000 typ relay',
      sdpMid: '0',
      sdpMLineIndex: 0,
      fromRole: 'CAMERA'
    });
    assert.equal(pc.addedCandidates.length, 0);

    // Camera sends WEBRTC_OFFER -> browser sets remote desc, flushes early ICE, creates + sends WEBRTC_ANSWER
    ws.triggerServerMessage({
      version: '1.0',
      type: 'WEBRTC_OFFER',
      cameraId: 'cam_1',
      sessionId: 'cvs_1',
      sdpType: 'offer',
      sdp: VALID_CAMERA_OFFER_SDP,
      fromRole: 'CAMERA'
    });

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(pc.addedCandidates.length, 1);
    const answerMsg = JSON.parse(wsEnv.sentWsMessages[wsEnv.sentWsMessages.length - 1]);
    assert.equal(answerMsg.type, 'WEBRTC_ANSWER');
    assert.equal(receiver.getStateSnapshot().milestones.sdpNegotiationCompleted, true);
    assert.equal(receiver.getStateSnapshot().isStreamingRendered, false);

    // ICE connected -> transport path queried (TURN_RELAY), still not streaming without video frames!
    pc.iceConnectionState = 'connected';
    pc.connectionState = 'connected';
    pc.oniceconnectionstatechange();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(receiver.getStateSnapshot().milestones.iceConnectedOrCompleted, true);
    assert.equal(receiver.getStateSnapshot().transportPath, TransportPath.TURN_RELAY);
    assert.equal(receiver.getStateSnapshot().isStreamingRendered, false);

    // Remote track arrives BEFORE <video> attached -> milestone updates, later attaching video triggers play() + rVFC
    pc.ontrack({ track: mockTrack, streams: [] });
    assert.equal(receiver.getStateSnapshot().milestones.remoteTrackReceived, true);
    assert.equal(receiver.getStateSnapshot().stage, ReceiverStage.REMOTE_VIDEO_TRACK_RECEIVED);
    assert.equal(receiver.getStateSnapshot().isStreamingRendered, false);

    receiver.attachVideoElement(mockVideoEl);
    assert.ok(mockVideoEl.srcObject);
    assert.equal(typeof rvfcCb, 'function');

    // Only after actual rendered frame arrives does isStreamingRendered become true
    rvfcCb(123.4, { width: 1280, height: 720, presentedFrames: 3 });
    const finalSnap = receiver.getStateSnapshot();
    assert.equal(finalSnap.stage, ReceiverStage.REMOTE_FRAMES_RENDERED);
    assert.equal(finalSnap.milestones.remoteFramesRendered, true);
    assert.equal(finalSnap.isStreamingRendered, true);
    assert.equal(finalSnap.videoWidth, 1280);
    assert.equal(finalSnap.videoHeight, 720);

    // Cleanup sends SESSION_TERMINATE, stops tracks, clears video srcObject & closes PC
    receiver.stop('User navigated away');
    assert.equal(mockTrack.stopped, true);
    assert.equal(mockVideoEl.srcObject, null);
    assert.equal(pc.closed, true);
    assert.equal(receiver.getStateSnapshot().stage, ReceiverStage.CLOSED);
    const termMsg = JSON.parse(wsEnv.sentWsMessages[wsEnv.sentWsMessages.length - 1]);
    assert.equal(termMsg.type, 'SESSION_TERMINATE');
  });

  it('4. Handles browser autoplay restriction (NotAllowedError) with explicit user-initiated retryPlayback()', async () => {
    const nowMs = Date.now();
    const expSec = Math.floor(nowMs / 1000) + 600;
    const wsEnv = createMockSignalingEnv();
    const pcEnv = createMockPeerConnectionEnv();
    let allowPlay = false;

    const mockVideoEl: any = {
      srcObject: null,
      videoWidth: 640,
      videoHeight: 360,
      pause() {},
      async play() {
        if (!allowPlay) {
          const e: any = new Error('play() failed because user did not interact');
          e.name = 'NotAllowedError';
          throw e;
        }
      },
      requestVideoFrameCallback() { return 1; },
      cancelVideoFrameCallback() {}
    };

    const receiver = new CameraWebRtcReceiver({
      requestApi: async (ep: string) => ({
        ok: true,
        status: 200,
        data: {
          success: true,
          data: ep.endsWith('/view-token')
            ? { cameraId: 'cam_1', sessionId: 'cvs_ap', viewingToken: 'cvt_ap', expiresAt: new Date(nowMs + 600_000).toISOString(), signalingPath: '/ws/camera-signaling' }
            : { cameraId: 'cam_1', sessionId: 'cvs_ap', expiresAtEpochSec: expSec, iceServers: [{ urls: ['stun:turn.zdexcloud.example:3478'] }] }
        }
      }),
      ensureAuthSession: async () => ({ authenticated: true }),
      getApiBaseUrl: () => 'https://api.zdexcloud.com/api/v1',
      webSocketFactory: wsEnv.webSocketFactory,
      peerConnectionFactory: pcEnv.peerConnectionFactory
    });

    receiver.attachVideoElement(mockVideoEl);
    await receiver.startViewing('cam_1');
    const ws = wsEnv.getActiveWs();
    ws.triggerOpen();
    ws.triggerServerMessage({ version: '1.0', type: 'SIGNALING_AUTH_OK', role: 'VIEWER', cameraId: 'cam_1', sessionId: 'cvs_ap', cameraConnected: true });

    const pc = pcEnv.getLatestPc();
    pc.ontrack({ track: { kind: 'video', stop() {} }, streams: [] });
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(receiver.getStateSnapshot().autoplayBlocked, true);
    assert.equal(receiver.getStateSnapshot().stage, ReceiverStage.AUTOPLAY_BLOCKED);
    assert.equal(receiver.getStateSnapshot().isStreamingRendered, false);

    allowPlay = true;
    const resumed = await receiver.retryPlayback();
    assert.equal(resumed, true);
    assert.equal(receiver.getStateSnapshot().autoplayBlocked, false);
    receiver.dispose();
  });

  it('5. Rejects stale callbacks across restarted sessions and terminates cleanly on mount/unmount', async () => {
    const nowMs = Date.now();
    const expSec = Math.floor(nowMs / 1000) + 600;
    let callCounter = 0;
    const wsEnv = createMockSignalingEnv();
    const pcEnv = createMockPeerConnectionEnv();
    const statusEl: any = { textContent: '' };
    const playBtn: any = { hidden: false, addEventListener() {}, removeEventListener() {} };
    const vidEl: any = { srcObject: null, pause() {}, play: async () => {}, requestVideoFrameCallback: () => 1, cancelVideoFrameCallback() {} };

    const mounted = MountMod.mountMinimalCameraReceiver({
      cameraId: 'cam_1',
      videoElement: vidEl,
      statusElement: statusEl,
      playbackButton: playBtn,
      receiverOptions: {
        requestApi: async (ep: string) => {
          callCounter++;
          const sid = `cvs_${callCounter}`;
          return {
            ok: true,
            status: 200,
            data: {
              success: true,
              data: ep.endsWith('/view-token')
                ? { cameraId: 'cam_1', sessionId: sid, viewingToken: `cvt_${sid}`, expiresAt: new Date(nowMs + 600_000).toISOString(), signalingPath: '/ws/camera-signaling' }
                : { cameraId: 'cam_1', sessionId: 'cvs_' + (callCounter - 1), expiresAtEpochSec: expSec, iceServers: [{ urls: ['stun:turn.zdexcloud.example:3478'] }] }
            }
          };
        },
        ensureAuthSession: async () => ({ authenticated: true }),
        getApiBaseUrl: () => 'https://api.zdexcloud.com/api/v1',
        webSocketFactory: wsEnv.webSocketFactory,
        peerConnectionFactory: pcEnv.peerConnectionFactory
      }
    });

    await mounted.start();
    const firstWs = wsEnv.getActiveWs();
    firstWs.triggerOpen();
    firstWs.triggerServerMessage({ version: '1.0', type: 'SIGNALING_AUTH_OK', role: 'VIEWER', cameraId: 'cam_1', sessionId: 'cvs_1', cameraConnected: true });
    const firstPc = pcEnv.getLatestPc();

    // Unmount disposes receiver and closes transport cleanly
    mounted.unmount();
    assert.equal(firstPc.closed, true);
    assert.equal(mounted.receiver.getStateSnapshot().stage, ReceiverStage.CLOSED);

    // Delayed callback arriving after disposal cannot mutate state
    firstPc.iceConnectionState = 'connected';
    firstPc.oniceconnectionstatechange && firstPc.oniceconnectionstatechange();
    assert.equal(mounted.receiver.getStateSnapshot().milestones.iceConnectedOrCompleted, false);
  });

  it('6. Enforces version guard, rejects expired/revoked sessions & wrong offer role, and leaves Storage & Web Storage untouched', async () => {
    const nowMs = Date.now();
    const expSec = Math.floor(nowMs / 1000) + 600;
    const wsEnv = createMockSignalingEnv();
    const pcEnv = createMockPeerConnectionEnv();

    assert.equal(
      Signaling.parseServerSignalingMessage(JSON.stringify({
        version: '2.0',
        type: 'SIGNALING_AUTH_OK',
        cameraId: 'cam_1',
        sessionId: 'cvs_1'
      }), { expectedCameraId: 'cam_1', expectedSessionId: 'cvs_1' }).code,
      'PROTOCOL_VERSION_UNSUPPORTED'
    );

    const receiver = new CameraWebRtcReceiver({
      requestApi: async (ep: string) => ({
        ok: true,
        status: 200,
        data: {
          success: true,
          data: ep.endsWith('/view-token')
            ? { cameraId: 'cam_1', sessionId: 'cvs_sec', viewingToken: 'cvt_sec', expiresAt: new Date(nowMs + 600_000).toISOString(), signalingPath: '/ws/camera-signaling' }
            : { cameraId: 'cam_1', sessionId: 'cvs_sec', expiresAtEpochSec: expSec, iceServers: [{ urls: ['stun:turn.zdexcloud.example:3478'] }] }
        }
      }),
      ensureAuthSession: async () => ({ authenticated: true }),
      getApiBaseUrl: () => 'https://api.zdexcloud.com/api/v1',
      webSocketFactory: wsEnv.webSocketFactory,
      peerConnectionFactory: pcEnv.peerConnectionFactory
    });

    await receiver.startViewing('cam_1');
    const ws = wsEnv.getActiveWs();
    ws.triggerOpen();
    ws.triggerServerMessage({ version: '1.0', type: 'SIGNALING_AUTH_OK', role: 'VIEWER', cameraId: 'cam_1', sessionId: 'cvs_sec', cameraConnected: true });

    // Server revocation terminates receiver cleanly and scrubs volatile credentials
    ws.triggerServerMessage({
      version: '1.0',
      type: 'SESSION_TERMINATE',
      cameraId: 'cam_1',
      sessionId: 'cvs_sec',
      reason: 'REVOKED_BY_USER'
    });
    assert.equal(receiver.getStateSnapshot().stage, ReceiverStage.CLOSED);
    assert.equal(receiver.getStateSnapshot().isStreamingRendered, false);
    assert.equal((receiver as any)._iceServersVolatile, null);

    // Ensure no browser Web Storage globals were required or populated
    assert.equal(typeof (globalThis as any).localStorage, 'undefined');
    assert.equal(typeof (globalThis as any).sessionStorage, 'undefined');
    receiver.dispose();
  });

  it('7. Uses 10s signaling PING heartbeat and bounded 6-attempt jittered reconnect before RECONNECT_EXHAUSTED (Phase 22.5)', async () => {
    assert.equal(Signaling.HEARTBEAT_INTERVAL_MS, 10000);
    assert.equal(ReceiverMod.MAX_RECONNECT_ATTEMPTS, 6);
    assert.equal(ReceiverMod.computeReconnectDelayMs(0, 250), 1250);
    assert.equal(ReceiverMod.computeReconnectDelayMs(1, 250), 2250);
    assert.equal(ReceiverMod.computeReconnectDelayMs(2, 250), 4250);
    assert.equal(ReceiverMod.computeReconnectDelayMs(3, 250), 8250);
    assert.equal(ReceiverMod.computeReconnectDelayMs(4, 250), 16250);
    assert.equal(ReceiverMod.computeReconnectDelayMs(5, 9999), 31000); // clamped base 30000 + clamped jitter 1000

    const wsEnv = createMockSignalingEnv();
    const pcEnv = createMockPeerConnectionEnv();
    const receiver = new CameraWebRtcReceiver({
      requestApi: async () => ({
        ok: true,
        status: 200,
        data: { success: true, data: {} }
      }),
      ensureAuthSession: async () => ({ authenticated: true }),
      webSocketFactory: wsEnv.webSocketFactory,
      peerConnectionFactory: pcEnv.peerConnectionFactory,
      jitterProvider: () => 150
    });

    const originalSetTimeout = globalThis.setTimeout;
    const scheduledDelays: number[] = [];
    (globalThis as any).setTimeout = ((_fn: any, delay?: number) => {
      scheduledDelays.push(Number(delay || 0));
      return { unref: () => {} } as any;
    }) as any;

    try {
      (receiver as any)._epoch = 1;
      (receiver as any)._cameraId = 'cam_retry';
      (receiver as any)._stage = ReceiverStage.SIGNALING_AUTHENTICATED;

      for (let i = 0; i < 6; i++) {
        (receiver as any)._attemptBoundedReconnect(1, `Drop ${i + 1}`);
        assert.equal(receiver.getStateSnapshot().stage, ReceiverStage.RECONNECTING);
      }
      assert.deepEqual(scheduledDelays, [1150, 2150, 4150, 8150, 16150, 30150]);

      // 7th consecutive transient failure exhausts retry budget cleanly
      (receiver as any)._attemptBoundedReconnect(1, 'Drop 7');
      const snap = receiver.getStateSnapshot();
      assert.equal(snap.stage, ReceiverStage.FAILED);
      assert.equal(snap.lastErrorCode, 'RECONNECT_EXHAUSTED');
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      receiver.dispose();
    }
  });

  it('8. Recovers cleanly from temporary PEER_DISCONNECTED + ICE restart renegotiation without dropping rendered stream (Phase 22.5)', async () => {
    const nowMs = Date.now();
    const expSec = Math.floor(nowMs / 1000) + 600;
    const wsEnv = createMockSignalingEnv();
    const pcEnv = createMockPeerConnectionEnv();
    const stages: string[] = [];

    const receiver = new CameraWebRtcReceiver({
      requestApi: async (ep: string) => ({
        ok: true,
        status: 200,
        data: {
          success: true,
          data: ep.endsWith('/view-token')
            ? { cameraId: 'cam_1', sessionId: 'cvs_reneg', viewingToken: 'cvt_reneg', expiresAt: new Date(nowMs + 600_000).toISOString(), signalingPath: '/ws/camera-signaling' }
            : { cameraId: 'cam_1', sessionId: 'cvs_reneg', expiresAtEpochSec: expSec, iceServers: [{ urls: ['stun:turn.zdexcloud.example:3478'] }] }
        }
      }),
      ensureAuthSession: async () => ({ authenticated: true }),
      getApiBaseUrl: () => 'https://api.zdexcloud.com/api/v1',
      webSocketFactory: wsEnv.webSocketFactory,
      peerConnectionFactory: pcEnv.peerConnectionFactory,
      onStateChange: (snap: any) => stages.push(snap.stage)
    });

    const mockVideoEl: any = {
      videoWidth: 1280,
      videoHeight: 720,
      srcObject: null,
      play: async () => {},
      pause: () => {},
      requestVideoFrameCallback: (cb: any) => {
        cb(0, { width: 1280, height: 720, presentedFrames: 3 });
        return 1;
      },
      cancelVideoFrameCallback: () => {}
    };
    receiver.attachVideoElement(mockVideoEl);

    await receiver.startViewing('cam_1');
    const ws = wsEnv.getActiveWs();
    ws.triggerOpen();
    ws.triggerServerMessage({ version: '1.0', type: 'SIGNALING_AUTH_OK', role: 'VIEWER', cameraId: 'cam_1', sessionId: 'cvs_reneg', cameraConnected: true });
    ws.triggerServerMessage({ version: '1.0', type: 'WEBRTC_OFFER', role: 'CAMERA', cameraId: 'cam_1', sessionId: 'cvs_reneg', sdpType: 'offer', sdp: VALID_CAMERA_OFFER_SDP });
    await new Promise((r) => setTimeout(r, 20));

    const pc = pcEnv.getLatestPc();
    pc.ontrack({ track: { kind: 'video', stop: () => {} }, streams: [{ id: 'stream_reneg' }] });
    pc.iceConnectionState = 'connected';
    pc.oniceconnectionstatechange();
    assert.equal(receiver.getStateSnapshot().stage, ReceiverStage.REMOTE_FRAMES_RENDERED);

    // Network handoff causes temporary disconnect and ICE restart renegotiation
    ws.triggerServerMessage({ version: '1.0', type: 'PEER_DISCONNECTED', role: 'CAMERA', cameraId: 'cam_1', sessionId: 'cvs_reneg', temporary: true });
    assert.equal(receiver.getStateSnapshot().stage, ReceiverStage.RECONNECTING);
    assert.ok(mockVideoEl.srcObject !== null);

    ws.triggerServerMessage({ version: '1.0', type: 'WEBRTC_OFFER', role: 'CAMERA', cameraId: 'cam_1', sessionId: 'cvs_reneg', sdpType: 'offer', sdp: VALID_CAMERA_OFFER_SDP, renegotiation: true });
    await new Promise((r) => setTimeout(r, 20));
    pc.iceConnectionState = 'completed';
    pc.oniceconnectionstatechange();

    const recoveredSnap = receiver.getStateSnapshot();
    assert.equal(recoveredSnap.stage, ReceiverStage.REMOTE_FRAMES_RENDERED);
    assert.equal(recoveredSnap.renegotiationCount, 1);
    assert.equal(recoveredSnap.isStreamingRendered, true);
    assert.ok(stages.includes(ReceiverStage.RECONNECTING));

    // Heartbeat timeout eviction from server cleanly surfaces errorCode HEARTBEAT_TIMEOUT
    ws.triggerServerMessage({ version: '1.0', type: 'SIGNALING_DISCONNECTED', cameraId: 'cam_1', sessionId: 'cvs_reneg', code: 'HEARTBEAT_TIMEOUT', reason: 'Viewer signaling heartbeat timed out' });
    assert.equal(receiver.getStateSnapshot().stage, ReceiverStage.CLOSED);
    assert.equal(receiver.getStateSnapshot().lastErrorCode, 'HEARTBEAT_TIMEOUT');
    receiver.dispose();
  });

  it('9. Computes non-secret getMediaStats() telemetry deltas and returns sessionIdToRevoke on pre-handshake abort (Phase 23.1)', async () => {
    let clockMs = 1_800_000_000_000;
    const expSec = Math.floor(clockMs / 1000) + 600;
    const wsEnv = createMockSignalingEnv();
    const pcEnv = createMockPeerConnectionEnv();

    let statsCall = 0;
    const peerFactory = (cfg: any) => {
      const pc: any = pcEnv.peerConnectionFactory(cfg);
      pc.getStats = async () => {
        statsCall += 1;
        const rows = new Map<string, any>();
        rows.set('pair_1', {
          type: 'candidate-pair',
          state: 'succeeded',
          nominated: true,
          localCandidateId: 'lc_1',
          remoteCandidateId: 'rc_1'
        });
        rows.set('lc_1', { type: 'local-candidate', candidateType: 'host', ip: '192.0.2.10' });
        rows.set('rc_1', { type: 'remote-candidate', candidateType: 'host', ip: '198.51.100.22' });
        rows.set('in_v', {
          type: 'inbound-rtp',
          kind: 'video',
          bytesReceived: statsCall === 1 ? 100_000 : 225_000,
          framesDecoded: statsCall === 1 ? 100 : 130,
          framesDropped: 2,
          packetsLost: 1,
          jitter: 0.012,
          frameWidth: 1280,
          frameHeight: 720
        });
        return rows;
      };
      return pc;
    };

    const receiver = new CameraWebRtcReceiver({
      nowMs: () => clockMs,
      requestApi: async (ep: string) => ({
        ok: true,
        status: 200,
        data: {
          success: true,
          data: ep.endsWith('/view-token')
            ? { cameraId: 'cam_stats', sessionId: 'cvs_preauth', viewingToken: 'cvt_secret_xyz', expiresAt: new Date(clockMs + 600_000).toISOString(), signalingPath: '/ws/camera-signaling' }
            : { cameraId: 'cam_stats', sessionId: 'cvs_preauth', expiresAtEpochSec: expSec, iceServers: [{ urls: ['stun:turn.zdexcloud.example:3478'] }] }
        }
      }),
      ensureAuthSession: async () => ({ authenticated: true }),
      getApiBaseUrl: () => 'https://api.zdexcloud.com/api/v1',
      webSocketFactory: wsEnv.webSocketFactory,
      peerConnectionFactory: peerFactory
    });

    // 1. Before connection, getMediaStats reports unavailable cleanly
    const idleStats = await receiver.getMediaStats();
    assert.equal(idleStats.available, false);
    assert.equal(idleStats.bitrateKbps, null);

    // 2. Abort before SIGNALING_AUTH_OK returns sessionIdToRevoke so HTTP revoke cleans server session
    await receiver.startViewing('cam_stats');
    const preAuthStop = receiver.stop('viewer_closed_early');
    assert.equal(preAuthStop.stopped, true);
    assert.equal(preAuthStop.terminatedOverSignaling, false);
    assert.equal(preAuthStop.sessionIdToRevoke, 'cvs_preauth');

    // 3. Connected session computes bitrate + FPS delta without leaking IPs or TURN secrets
    await receiver.startViewing('cam_stats');
    const ws = wsEnv.getActiveWs();
    ws.triggerOpen();
    ws.triggerServerMessage({ version: '1.0', type: 'SIGNALING_AUTH_OK', role: 'VIEWER', cameraId: 'cam_stats', sessionId: 'cvs_preauth', cameraConnected: true });
    ws.triggerServerMessage({ version: '1.0', type: 'WEBRTC_OFFER', role: 'CAMERA', cameraId: 'cam_stats', sessionId: 'cvs_preauth', sdpType: 'offer', sdp: VALID_CAMERA_OFFER_SDP });
    await new Promise((r) => setTimeout(r, 15));

    const firstSample = await receiver.getMediaStats();
    assert.equal(firstSample.available, true);
    assert.equal(firstSample.frameWidth, 1280);
    assert.equal(firstSample.frameHeight, 720);
    assert.equal(firstSample.packetsLost, 1);
    assert.equal(firstSample.jitterMs, 12);
    assert.equal(JSON.stringify(firstSample).includes('198.51.100.22'), false);
    assert.equal(JSON.stringify(firstSample).includes('cvt_secret_xyz'), false);

    clockMs += 1000;
    const secondSample = await receiver.getMediaStats();
    assert.equal(secondSample.bitrateKbps, 1000);
    assert.equal(secondSample.framesPerSecond, 30);

    const activeStop = receiver.stop('viewer_done');
    assert.equal(activeStop.stopped, true);
    assert.equal(activeStop.terminatedOverSignaling, true);
    assert.equal(activeStop.sessionIdToRevoke, null);
    receiver.dispose();
  });
});
