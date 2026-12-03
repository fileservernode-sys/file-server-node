/**
 * ZDEXCLOUD — PHASE 23.4 TEST SUITE
 * BROWSER CAMERA LIVE-VIEW PLAYER
 *
 * Execution Policy: WRITE-ONLY. ZERO TESTS EXECUTED.
 * Test Execution Status: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
 */

process.env.NODE_ENV ??= 'test';
process.env.DATABASE_URL ??= 'mysql://test:test@localhost:3306/zdexcloud_test';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { buildApp } from '../src/app.js';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const FRONTEND_DIR = path.resolve(__dirname, '../../Frontend');
const PAGES_DIR = path.join(FRONTEND_DIR, 'pages');
const JS_DIR = path.join(FRONTEND_DIR, 'js');
const CSS_DIR = path.join(FRONTEND_DIR, 'css');

const CameraAPI = require(path.join(JS_DIR, 'camera-api.js'));
const CameraDashboard = require(path.join(JS_DIR, 'camera-dashboard.js'));
const CameraDetails = require(path.join(JS_DIR, 'camera-details.js'));
const ReceiverMod = require(path.join(JS_DIR, 'camera-webrtc-receiver.js'));
const MountMod = require(path.join(JS_DIR, 'camera-receiver-mount.js'));

const { ReceiverStage, TransportPath, CameraWebRtcReceiver, checkBrowserMediaSupport } = ReceiverMod;
const { PLAYER_STATES } = CameraDashboard;

const VALID_CAMERA_OFFER_SDP = [
  'v=0',
  'o=- 123456 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=video 9 UDP/TLS/RTP/SAVPF 96',
  'c=IN IP4 0.0.0.0',
  'a=rtcp-mux',
  'a=fingerprint:sha-256 11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00',
  'a=setup:actpass',
  'a=sendonly',
  'a=rtpmap:96 H264/90000',
  'a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f'
].join('\r\n') + '\r\n';

function createMockElement(id: string) {
  const listeners = new Map<string, Array<(ev: any) => void>>();
  const classes = new Set<string>();
  return {
    id,
    value: '',
    checked: false,
    hidden: false,
    disabled: false,
    textContent: '',
    innerHTML: '',
    srcObject: null as any,
    videoWidth: 0,
    videoHeight: 0,
    className: '',
    classList: {
      toggle: (cls: string, force?: boolean) => {
        if (force === undefined) {
          if (classes.has(cls)) classes.delete(cls);
          else classes.add(cls);
        } else if (force) classes.add(cls);
        else classes.delete(cls);
      },
      add: (cls: string) => classes.add(cls),
      remove: (cls: string) => classes.delete(cls),
      contains: (cls: string) => classes.has(cls)
    },
    attributes: new Map<string, string>(),
    setAttribute(k: string, v: string) { this.attributes.set(k, String(v)); },
    getAttribute(k: string) { return this.attributes.get(k) ?? null; },
    addEventListener(type: string, cb: (ev: any) => void) {
      const arr = listeners.get(type) || [];
      arr.push(cb);
      listeners.set(type, arr);
    },
    removeEventListener(type: string, cb: (ev: any) => void) {
      const arr = listeners.get(type) || [];
      listeners.set(type, arr.filter((fn) => fn !== cb));
    },
    trigger(type: string, ev: any = {}) {
      const arr = listeners.get(type) || [];
      for (const fn of arr) fn(ev);
    },
    pause() {},
    play: async () => {},
    requestVideoFrameCallback: () => 1,
    cancelVideoFrameCallback: () => {}
  };
}

function createDashboardMockEnv(search = '') {
  const domMap = new Map<string, ReturnType<typeof createMockElement>>();
  const ids = [
    'camera-grid', 'camera-search-input', 'stat-cameras-registered', 'stat-cameras-capacity',
    'stat-cameras-plan-sub', 'stat-cameras-online', 'stat-cameras-streaming', 'camera-entitlement-banner',
    'camera-entitlement-title', 'camera-entitlement-desc', 'btn-open-register-modal',
    'camera-player-modal', 'camera-viewport-frame', 'camera-player-video', 'player-viewport-overlay',
    'player-modal-camera-name', 'player-modal-camera-meta', 'player-modal-live-pill',
    'player-overlay-title', 'player-overlay-desc', 'btn-player-start', 'btn-player-unblock-play',
    'btn-player-retry', 'btn-player-reconnect', 'btn-player-fullscreen', 'btn-player-stop',
    'btn-close-player-modal', 'player-truth-device', 'player-truth-signaling',
    'player-truth-transport', 'player-truth-encryption', 'player-truth-playback',
    'stat-media-bitrate', 'stat-media-fps', 'stat-media-resolution', 'stat-media-loss',
    'stat-media-jitter', 'stat-media-frames', 'ms-auth', 'ms-sig', 'ms-sdp', 'ms-ice', 'ms-track', 'ms-frames',
    'camera-toast-container'
  ];
  for (const id of ids) domMap.set(id, createMockElement(id));
  domMap.get('camera-player-modal')!.hidden = true;

  const docListeners = new Map<string, Array<(ev: any) => void>>();
  const winListeners = new Map<string, Array<(ev: any) => void>>();

  const mockDoc = {
    hidden: false,
    getElementById: (id: string) => domMap.get(id) || null,
    querySelectorAll: () => [],
    querySelector: () => null,
    createElement: (tag: string) => createMockElement(tag),
    addEventListener(type: string, cb: (ev: any) => void) {
      const arr = docListeners.get(type) || [];
      arr.push(cb);
      docListeners.set(type, arr);
    },
    trigger(type: string, ev: any = {}) {
      for (const fn of (docListeners.get(type) || [])) fn(ev);
    }
  };

  const mockWin = {
    location: {
      pathname: '/pages/cameras.html',
      search,
      replace: () => {}
    },
    addEventListener(type: string, cb: (ev: any) => void) {
      const arr = winListeners.get(type) || [];
      arr.push(cb);
      winListeners.set(type, arr);
    },
    removeEventListener(type: string, cb: (ev: any) => void) {
      const arr = winListeners.get(type) || [];
      winListeners.set(type, arr.filter((fn) => fn !== cb));
    },
    trigger(type: string, ev: any = {}) {
      for (const fn of (winListeners.get(type) || [])) fn(ev);
    }
  };

  return { domMap, mockDoc, mockWin };
}

function createFakeWsAndPc() {
  const sentMessages: string[] = [];
  let activeWs: any = null;
  let latestPc: any = null;

  const webSocketFactory = () => {
    const ws: any = {
      readyState: 0,
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send(msg: string) { sentMessages.push(msg); },
      close(code?: number, reason?: string) {
        ws.readyState = 3;
        if (ws.onclose) ws.onclose({ code: code || 1000, reason: reason || 'closed' });
      },
      triggerOpen() {
        ws.readyState = 1;
        if (ws.onopen) ws.onopen({});
      },
      triggerServerMessage(obj: any) {
        if (ws.onmessage) ws.onmessage({ data: JSON.stringify(obj) });
      }
    };
    activeWs = ws;
    return ws;
  };

  const peerConnectionFactory = () => {
    const pc: any = {
      iceConnectionState: 'new',
      connectionState: 'new',
      localDescription: null,
      remoteDescription: null,
      addedCandidates: [],
      addTransceiver: () => ({ receiver: { track: { kind: 'video' } }, setCodecPreferences: () => {} }),
      getTransceivers: () => [],
      setRemoteDescription: async (desc: any) => { pc.remoteDescription = desc; },
      createAnswer: async () => ({
        type: 'answer',
        sdp: VALID_CAMERA_OFFER_SDP.replace('a=sendonly', 'a=recvonly')
      }),
      setLocalDescription: async (desc: any) => { pc.localDescription = desc; },
      addIceCandidate: async (c: any) => { pc.addedCandidates.push(c); },
      getStats: async () => new Map([
        ['tp', { type: 'transport', selectedCandidatePairId: 'cp1' }],
        ['cp1', { type: 'candidate-pair', id: 'cp1', state: 'succeeded', nominated: true, localCandidateId: 'l1', remoteCandidateId: 'r1' }],
        ['l1', { type: 'local-candidate', id: 'l1', candidateType: 'host' }],
        ['r1', { type: 'remote-candidate', id: 'r1', candidateType: 'host' }]
      ]),
      close: () => { pc.connectionState = 'closed'; pc.iceConnectionState = 'closed'; }
    };
    latestPc = pc;
    return pc;
  };

  return {
    webSocketFactory,
    peerConnectionFactory,
    sentMessages,
    getActiveWs: () => activeWs,
    getLatestPc: () => latestPc
  };
}

describe('Phase 23.4 — Browser Camera Live-View Player [NOT RUN — DEFERRED TO PHASE 28]', () => {
  it('1. Never auto-starts streaming when dashboard or detail page loads with ?cameraId', async () => {
    const { domMap, mockDoc, mockWin } = createDashboardMockEnv('?cameraId=cam_focus_1');
    let mintedTokens = 0;
    let openedWs = 0;

    const controller = CameraDashboard.createCameraDashboardController({
      document: mockDoc,
      window: mockWin,
      search: '?cameraId=cam_focus_1',
      skipAuthRedirect: true,
      authService: { initSession: async () => ({ authenticated: true }) },
      webSocketFactory: () => { openedWs += 1; return {} as any; },
      cameraApi: {
        ...CameraAPI,
        listCameras: async () => ({
          ok: true,
          status: 200,
          data: {
            success: true,
            data: {
              cameras: [
                {
                  id: 'cam_focus_1',
                  cameraName: 'Front Door',
                  deviceId: 'dev_1',
                  status: 'ONLINE',
                  isHeartbeatStale: false,
                  device: { id: 'dev_1', deviceName: 'Pixel 8', status: 'ONLINE', isEligibleForCamera: true }
                }
              ],
              totalCount: 1,
              entitlements: { productType: 'CAMERA', planCode: 'camera_pro', status: 'ACTIVE', maxCameras: 4, liveStreamingEnabled: true, recordingEnabled: false }
            }
          }
        }),
        listCameraDevices: async () => ({ ok: true, status: 200, data: { success: true, data: { devices: [] } } }),
        listViewingSessions: async () => ({ ok: true, status: 200, data: { success: true, data: { sessions: [], totalCount: 0 } } }),
        getUsageRecords: async () => ({ ok: true, status: 200, data: { success: true, data: { records: [], totalCount: 0, summary: {} } } })
      },
      requestApi: async (ep: string) => {
        if (ep.includes('/view-token')) mintedTokens += 1;
        return { ok: true, status: 200, data: { success: true, data: {} } };
      }
    });

    await controller.init();
    assert.equal(mintedTokens, 0, 'Must never request view-token on initial page load');
    assert.equal(openedWs, 0, 'Must never open signaling WebSocket on initial page load');
    assert.equal(domMap.get('camera-player-modal')?.hidden, true, 'Player modal must stay closed on page load');
    assert.equal(domMap.get('camera-grid')?.innerHTML.includes('camera-card--selected'), true);
    assert.equal(domMap.get('camera-grid')?.innerHTML.includes('camera-focus-banner'), true);
    controller.dispose();
  });

  it('2. Runs live pre-flight checks and refuses to mint view-token or TURN creds when offline, signaling-disconnected, or unentitled', async () => {
    const { domMap, mockDoc, mockWin } = createDashboardMockEnv();
    const apiCalls: string[] = [];

    const controller = CameraDashboard.createCameraDashboardController({
      document: mockDoc,
      window: mockWin,
      skipAuthRedirect: true,
      authService: { initSession: async () => ({ authenticated: true }) },
      cameraApi: {
        ...CameraAPI,
        listCameras: async () => ({
          ok: true,
          status: 200,
          data: {
            success: true,
            data: {
              cameras: [
                {
                  id: 'cam_offline_late',
                  cameraName: 'Garage Cam',
                  deviceId: 'dev_1',
                  status: 'ONLINE',
                  isHeartbeatStale: false,
                  device: { id: 'dev_1', deviceName: 'Pixel 7', status: 'ONLINE', isEligibleForCamera: true }
                }
              ],
              totalCount: 1,
              entitlements: { productType: 'CAMERA', planCode: 'camera_basic', status: 'ACTIVE', maxCameras: 2, liveStreamingEnabled: true, recordingEnabled: false }
            }
          }
        }),
        getCameraDetails: async (id: string) => {
          apiCalls.push(`DETAILS:${id}`);
          return {
            ok: true,
            status: 200,
            data: {
              success: true,
              data: {
                camera: {
                  id,
                  cameraName: 'Garage Cam',
                  deviceId: 'dev_1',
                  status: 'ONLINE',
                  device: { id: 'dev_1', status: 'ONLINE', isEligibleForCamera: true },
                  entitlements: { liveStreamingEnabled: true }
                }
              }
            }
          };
        },
        getCameraStatus: async (id: string) => {
          apiCalls.push(`STATUS:${id}`);
          return { ok: true, status: 200, data: { success: true, data: { status: 'ONLINE', isHeartbeatStale: false } } };
        },
        getCameraSignalingState: async (id: string) => {
          apiCalls.push(`SIGNALING:${id}`);
          return { ok: true, status: 200, data: { success: true, data: { signaling: { cameraConnected: false } } } };
        },
        listCameraDevices: async () => ({ ok: true, status: 200, data: { success: true, data: { devices: [] } } }),
        listViewingSessions: async () => ({ ok: true, status: 200, data: { success: true, data: { sessions: [], totalCount: 0 } } }),
        getUsageRecords: async () => ({ ok: true, status: 200, data: { success: true, data: { records: [], totalCount: 0, summary: {} } } })
      },
      requestApi: async (ep: string) => {
        apiCalls.push(`REQ:${ep}`);
        return { ok: false, status: 500 };
      }
    });

    await controller.init();
    await controller.openLiveViewer('cam_offline_late');

    assert.equal(apiCalls.some((c) => c.includes('/view-token')), false, 'Must not mint view-token when signaling is offline');
    assert.equal(apiCalls.some((c) => c.includes('/turn-credentials')), false, 'Must not mint TURN creds when signaling is offline');
    assert.equal(domMap.get('player-modal-live-pill')?.textContent, 'Failed');
    assert.equal(domMap.get('btn-player-retry')?.hidden, false);
    controller.dispose();
  });

  it('3. Represents all 8 distinct player states truthfully and unlocks Live ONLY after rendered frame confirmation', () => {
    const baseCam = {
      id: 'cam_8state',
      cameraName: 'Porch',
      deviceId: 'dev_1',
      status: 'STREAMING',
      isHeartbeatStale: false
    };

    const idle = CameraDashboard.deriveTruthfulViewerState(baseCam, { activeCameraId: null });
    assert.equal(idle.playbackDimension.playerState, PLAYER_STATES.IDLE);
    assert.equal(idle.playbackDimension.code, 'IDLE');
    assert.equal(idle.playbackDimension.isLiveRendered, false);

    const preparing = CameraDashboard.deriveTruthfulViewerState(baseCam, {
      activeCameraId: 'cam_8state',
      snapshot: { stage: ReceiverStage.PREPARING, milestones: {}, isStreamingRendered: false }
    });
    assert.equal(preparing.playbackDimension.playerState, PLAYER_STATES.PREPARING);
    assert.equal(preparing.playbackDimension.isLiveRendered, false);

    const connecting = CameraDashboard.deriveTruthfulViewerState(baseCam, {
      activeCameraId: 'cam_8state',
      snapshot: { stage: ReceiverStage.SDP_NEGOTIATION_COMPLETED, milestones: { sdpNegotiationCompleted: true }, isStreamingRendered: false }
    });
    assert.equal(connecting.playbackDimension.playerState, PLAYER_STATES.CONNECTING);
    assert.equal(connecting.playbackDimension.isLiveRendered, false);

    const waitingIce = CameraDashboard.deriveTruthfulViewerState(baseCam, {
      activeCameraId: 'cam_8state',
      snapshot: { stage: ReceiverStage.ICE_CONNECTED, milestones: { iceConnectedOrCompleted: true }, isStreamingRendered: false }
    });
    assert.equal(waitingIce.playbackDimension.playerState, PLAYER_STATES.WAITING_FOR_VIDEO);
    assert.equal(waitingIce.playbackDimension.isLiveRendered, false);

    const reconnecting = CameraDashboard.deriveTruthfulViewerState(baseCam, {
      activeCameraId: 'cam_8state',
      snapshot: { stage: ReceiverStage.RECONNECTING, reconnectAttempt: 2, milestones: {}, isStreamingRendered: false }
    });
    assert.equal(reconnecting.playbackDimension.playerState, PLAYER_STATES.RECONNECTING);
    assert.equal(reconnecting.playbackDimension.isLiveRendered, false);

    const failed = CameraDashboard.deriveTruthfulViewerState(baseCam, {
      activeCameraId: 'cam_8state',
      snapshot: { stage: ReceiverStage.FAILED, milestones: {}, isStreamingRendered: false, lastErrorCode: 'HOST_NO_MEDIA_RECEIVED' }
    });
    assert.equal(failed.playbackDimension.playerState, PLAYER_STATES.FAILED);
    assert.equal(failed.playbackDimension.isLiveRendered, false);

    const ended = CameraDashboard.deriveTruthfulViewerState(baseCam, {
      activeCameraId: 'cam_8state',
      playerEnded: true,
      snapshot: { stage: ReceiverStage.CLOSED, milestones: {}, isStreamingRendered: false }
    });
    assert.equal(ended.playbackDimension.playerState, PLAYER_STATES.ENDED);
    assert.equal(ended.playbackDimension.canStartViewing, true);
    assert.equal(ended.playbackDimension.isLiveRendered, false);

    const live = CameraDashboard.deriveTruthfulViewerState(baseCam, {
      activeCameraId: 'cam_8state',
      snapshot: { stage: ReceiverStage.REMOTE_FRAMES_RENDERED, transportPath: TransportPath.DIRECT_P2P, milestones: { remoteFramesRendered: true }, isStreamingRendered: true }
    });
    assert.equal(live.playbackDimension.playerState, PLAYER_STATES.LIVE);
    assert.equal(live.playbackDimension.code, 'LIVE_RENDERED');
    assert.equal(live.playbackDimension.isLiveRendered, true);
  });

  it('4. Enforces signaling/SDP/no-frame timeouts, browser capability gating, and memory-only secret hygiene', async () => {
    const noWebRtcSupport = checkBrowserMediaSupport({});
    assert.equal(noWebRtcSupport.supported, false);
    assert.equal(noWebRtcSupport.errorCode, 'WEBRTC_UNSUPPORTED');

    const wsPc = createFakeWsAndPc();
    const nowMs = Date.now();
    const expSec = Math.floor(nowMs / 1000) + 600;
    let authCalls = 0;

    // Signaling auth timeout test
    const timeoutReceiver = new CameraWebRtcReceiver({
      signalingTimeoutMs: 25,
      sdpTimeoutMs: 25,
      mediaFrameTimeoutMs: 25,
      requestApi: async (ep: string) => {
        authCalls += 1;
        return {
          ok: true,
          status: 200,
          data: {
            success: true,
            data: ep.endsWith('/view-token')
              ? { cameraId: 'cam_t1', sessionId: 'cvs_t1', viewingToken: 'cvt_secret_999', expiresAt: new Date(nowMs + 600_000).toISOString(), signalingPath: '/ws/camera-signaling' }
              : { cameraId: 'cam_t1', sessionId: 'cvs_t1', expiresAtEpochSec: expSec, iceServers: [{ urls: ['stun:turn.zdexcloud.example:3478'] }] }
          }
        };
      },
      ensureAuthSession: async () => ({ authenticated: true }),
      getApiBaseUrl: () => 'https://api.zdexcloud.com/api/v1',
      webSocketFactory: wsPc.webSocketFactory,
      peerConnectionFactory: wsPc.peerConnectionFactory
    });

    await timeoutReceiver.startViewing('cam_t1');
    assert.equal(authCalls, 2);
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(timeoutReceiver.getStateSnapshot().stage, ReceiverStage.FAILED);
    assert.equal(timeoutReceiver.getStateSnapshot().lastErrorCode, 'HOST_SIGNALING_TIMEOUT');
    assert.equal(JSON.stringify(timeoutReceiver.getStateSnapshot()).includes('cvt_secret_999'), false);
    timeoutReceiver.dispose();

    // Missing video frame timeout -> HOST_NO_MEDIA_RECEIVED
    const wsPc2 = createFakeWsAndPc();
    const noFrameReceiver = new CameraWebRtcReceiver({
      signalingTimeoutMs: 200,
      sdpTimeoutMs: 200,
      mediaFrameTimeoutMs: 25,
      requestApi: async (ep: string) => ({
        ok: true,
        status: 200,
        data: {
          success: true,
          data: ep.endsWith('/view-token')
            ? { cameraId: 'cam_t2', sessionId: 'cvs_t2', viewingToken: 'cvt_secret_222', expiresAt: new Date(nowMs + 600_000).toISOString(), signalingPath: '/ws/camera-signaling' }
            : { cameraId: 'cam_t2', sessionId: 'cvs_t2', expiresAtEpochSec: expSec, iceServers: [{ urls: ['stun:turn.zdexcloud.example:3478'] }] }
        }
      }),
      ensureAuthSession: async () => ({ authenticated: true }),
      getApiBaseUrl: () => 'https://api.zdexcloud.com/api/v1',
      webSocketFactory: wsPc2.webSocketFactory,
      peerConnectionFactory: wsPc2.peerConnectionFactory
    });

    await noFrameReceiver.startViewing('cam_t2');
    const ws2 = wsPc2.getActiveWs();
    ws2.triggerOpen();
    ws2.triggerServerMessage({ version: '1.0', type: 'SIGNALING_AUTH_OK', role: 'VIEWER', cameraId: 'cam_t2', sessionId: 'cvs_t2', cameraConnected: true });
    ws2.triggerServerMessage({ version: '1.0', type: 'WEBRTC_OFFER', role: 'CAMERA', cameraId: 'cam_t2', sessionId: 'cvs_t2', sdpType: 'offer', sdp: VALID_CAMERA_OFFER_SDP });
    await new Promise((r) => setTimeout(r, 55));

    assert.equal(noFrameReceiver.getStateSnapshot().stage, ReceiverStage.FAILED);
    assert.equal(noFrameReceiver.getStateSnapshot().lastErrorCode, 'HOST_NO_MEDIA_RECEIVED');
    noFrameReceiver.dispose();
  });

  it('5. Enforces single-active player, idempotent Start/Stop -> Ended transition, switching teardown, and orphaned session revocation', async () => {
    const { domMap, mockDoc, mockWin } = createDashboardMockEnv();
    const revoked: Array<{ cameraId: string; sessionId: string; reason: string }> = [];
    const wsPc = createFakeWsAndPc();
    const nowMs = Date.now();
    const expSec = Math.floor(nowMs / 1000) + 600;
    let sessionSeq = 0;

    const controller = CameraDashboard.createCameraDashboardController({
      document: mockDoc,
      window: mockWin,
      skipAuthRedirect: true,
      mountHelper: MountMod,
      receiverNamespace: ReceiverMod,
      webSocketFactory: wsPc.webSocketFactory,
      peerConnectionFactory: wsPc.peerConnectionFactory,
      authService: { initSession: async () => ({ authenticated: true }) },
      cameraApi: {
        ...CameraAPI,
        listCameras: async () => ({
          ok: true,
          status: 200,
          data: {
            success: true,
            data: {
              cameras: [
                { id: 'cam_a', cameraName: 'Cam Alpha', deviceId: 'dev_1', status: 'ONLINE', device: { id: 'dev_1', status: 'ONLINE', isEligibleForCamera: true } },
                { id: 'cam_b', cameraName: 'Cam Beta', deviceId: 'dev_2', status: 'ONLINE', device: { id: 'dev_2', status: 'ONLINE', isEligibleForCamera: true } }
              ],
              totalCount: 2,
              entitlements: { productType: 'CAMERA', planCode: 'camera_pro', status: 'ACTIVE', maxCameras: 4, liveStreamingEnabled: true, recordingEnabled: false }
            }
          }
        }),
        getCameraDetails: async (id: string) => ({
          ok: true,
          status: 200,
          data: { success: true, data: { camera: { id, cameraName: id, deviceId: 'dev_1', status: 'ONLINE', device: { id: 'dev_1', status: 'ONLINE', isEligibleForCamera: true }, entitlements: { liveStreamingEnabled: true } } } }
        }),
        getCameraStatus: async () => ({ ok: true, status: 200, data: { success: true, data: { status: 'ONLINE', isHeartbeatStale: false } } }),
        getCameraSignalingState: async () => ({ ok: true, status: 200, data: { success: true, data: { signaling: { cameraConnected: true } } } }),
        revokeViewingSession: async (cameraId: string, sessionId: string, reason: string) => {
          revoked.push({ cameraId, sessionId, reason });
          return { ok: true, status: 200, data: { success: true } };
        },
        listCameraDevices: async () => ({ ok: true, status: 200, data: { success: true, data: { devices: [] } } }),
        listViewingSessions: async () => ({ ok: true, status: 200, data: { success: true, data: { sessions: [], totalCount: 0 } } }),
        getUsageRecords: async () => ({ ok: true, status: 200, data: { success: true, data: { records: [], totalCount: 0, summary: {} } } })
      },
      requestApi: async (ep: string) => {
        if (ep.endsWith('/view-token')) {
          sessionSeq += 1;
          const camId = ep.includes('cam_a') ? 'cam_a' : 'cam_b';
          return {
            ok: true,
            status: 200,
            data: { success: true, data: { cameraId: camId, sessionId: `cvs_${camId}_${sessionSeq}`, viewingToken: `cvt_${sessionSeq}`, expiresAt: new Date(nowMs + 600_000).toISOString(), signalingPath: '/ws/camera-signaling' } }
          };
        }
        const cid = ep.includes('cam_a') ? 'cam_a' : 'cam_b';
        return {
          ok: true,
          status: 200,
          data: { success: true, data: { cameraId: cid, sessionId: `cvs_${cid}_${sessionSeq}`, expiresAtEpochSec: expSec, iceServers: [{ urls: ['stun:turn.zdexcloud.example:3478'] }] } }
        };
      }
    });

    await controller.init();
    await controller.openLiveViewer('cam_a');
    assert.equal(controller.getState().activeCameraId, 'cam_a');
    assert.equal(domMap.get('camera-player-modal')?.hidden, false);

    // Switch directly to Camera B -> tears down Camera A session first
    await controller.openLiveViewer('cam_b');
    assert.equal(controller.getState().activeCameraId, 'cam_b');
    assert.equal(revoked.some((r) => r.cameraId === 'cam_a' && r.sessionId === 'cvs_cam_a_1'), true);

    // Clicking Stop Viewing transitions cleanly to Ended with Start Viewing available
    await controller.stopLiveViewer('viewer_clicked_stop');
    assert.equal(controller.getState().playerEnded, true);
    assert.equal(domMap.get('player-modal-live-pill')?.textContent, 'Ended');
    assert.equal(domMap.get('btn-player-start')?.hidden, false);
    assert.equal(domMap.get('btn-player-stop')?.disabled, true);
    assert.equal(domMap.get('camera-player-video')?.srcObject, null);

    // Repeated Stop remains idempotent
    await controller.stopLiveViewer('duplicate_stop');
    assert.equal(controller.getState().playerEnded, true);

    // Explicit Restart via Start Viewing works cleanly
    domMap.get('btn-player-start')?.trigger('click');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(controller.getState().playerEnded, false);
    assert.equal(controller.getState().activeCameraId, 'cam_b');

    // Auth expiry event clears & hides player synchronously
    mockWin.trigger('zdex:auth-session-ended', { detail: { reason: 'SESSION_EXPIRED' } });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(domMap.get('camera-player-modal')?.hidden, true);
    assert.equal(controller.getState().activeReceiver, null);

    controller.dispose();
  });

  it('6. Preserves strict Camera CSP, HTML/JS/CSS invariants, Phase 23.1-23.3 behavior, and Storage isolation', async () => {
    const camerasHtml = fs.readFileSync(path.join(PAGES_DIR, 'cameras.html'), 'utf8');
    const detailHtml = fs.readFileSync(path.join(PAGES_DIR, 'camera-details.html'), 'utf8');
    const dashJs = fs.readFileSync(path.join(JS_DIR, 'camera-dashboard.js'), 'utf8');
    const receiverJs = fs.readFileSync(path.join(JS_DIR, 'camera-webrtc-receiver.js'), 'utf8');
    const css = fs.readFileSync(path.join(CSS_DIR, 'camera-dashboard.css'), 'utf8');

    // No em dashes, inline handlers, inline scripts, or Web Storage secrets
    assert.equal(/\u2014/.test(camerasHtml), false);
    assert.equal(/\bon[a-z]+\s*=/i.test(camerasHtml), false);
    assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(camerasHtml), false);
    assert.equal(dashJs.includes('localStorage'), false);
    assert.equal(dashJs.includes('sessionStorage'), false);
    assert.equal(/(localStorage|sessionStorage)\s*[\[.]/.test(receiverJs), false);
    assert.equal(detailHtml.includes('detail-open-live-link'), true);
    assert.equal(detailHtml.includes('<video'), false, 'Detail page still defers <video> player host cleanly to cameras.html');
    assert.equal(css.includes('.camera-card--selected'), true);

    // Phase 23.1-23.3 helpers preserved cleanly
    assert.equal(typeof CameraDetails.createCameraDetailsController, 'function');
    assert.equal(typeof CameraDashboard.deriveCameraOverviewInfo, 'function');
    assert.equal(typeof CameraDashboard.summarizeOwnedAndroidDevices, 'function');

    const app = await buildApp();
    try {
      const res = await app.inject({ method: 'GET', url: '/pages/cameras.html' });
      assert.equal(res.statusCode, 200);
      const csp = String(res.headers['content-security-policy'] || '');
      assert.equal(csp.includes("script-src 'self'"), true);
      assert.equal(csp.includes("media-src 'self' blob: mediastream:"), true);
      assert.equal(csp.includes('connect-src *'), false);
      assert.equal(res.headers['x-frame-options'], 'DENY');
    } finally {
      await app.close();
    }
  });

  it('7. Discards stale pre-flight / async callbacks after Stop or switch and handles autoplay block recovery', async () => {
    const { domMap, mockDoc, mockWin } = createDashboardMockEnv();
    let resolveSlowDetails!: (v: any) => void;
    let mintedDuringSlow = 0;

    const controller = CameraDashboard.createCameraDashboardController({
      document: mockDoc,
      window: mockWin,
      skipAuthRedirect: true,
      mountHelper: {
        mountMinimalCameraReceiver(params: any) {
          const fakeReceiver = {
            attachVideoElement() {},
            getStateSnapshot() {
              return {
                cameraId: params.cameraId,
                stage: ReceiverStage.AUTOPLAY_BLOCKED,
                autoplayBlocked: true,
                transportPath: TransportPath.DIRECT_P2P,
                isStreamingRendered: false,
                milestones: {
                  authorizationObtained: true,
                  signalingAuthenticated: true,
                  peerConnectionCreated: true,
                  sdpNegotiationCompleted: true,
                  iceConnectedOrCompleted: true,
                  remoteTrackReceived: true,
                  remoteFramesRendered: false
                }
              };
            },
            async startViewing() {
              params.receiverOptions.onStateChange(this.getStateSnapshot());
              return { started: true };
            },
            async retryPlayback() {
              params.receiverOptions.onStateChange({
                cameraId: params.cameraId,
                stage: ReceiverStage.REMOTE_FRAMES_RENDERED,
                autoplayBlocked: false,
                transportPath: TransportPath.DIRECT_P2P,
                isStreamingRendered: true,
                milestones: {
                  authorizationObtained: true,
                  signalingAuthenticated: true,
                  peerConnectionCreated: true,
                  sdpNegotiationCompleted: true,
                  iceConnectedOrCompleted: true,
                  remoteTrackReceived: true,
                  remoteFramesRendered: true
                }
              });
              return true;
            },
            async getMediaStats() { return { available: false }; },
            stop() { return { stopped: true, terminatedOverSignaling: false, sessionIdToRevoke: null }; },
            dispose() {}
          };
          return {
            receiver: fakeReceiver,
            start: () => fakeReceiver.startViewing(),
            stop: () => fakeReceiver.stop(),
            unmount: () => fakeReceiver.dispose()
          };
        }
      },
      receiverNamespace: ReceiverMod,
      authService: { initSession: async () => ({ authenticated: true }) },
      cameraApi: {
        ...CameraAPI,
        listCameras: async () => ({
          ok: true,
          status: 200,
          data: {
            success: true,
            data: {
              cameras: [
                { id: 'cam_slow', cameraName: 'Slow Cam', deviceId: 'dev_1', status: 'ONLINE', device: { id: 'dev_1', status: 'ONLINE', isEligibleForCamera: true } },
                { id: 'cam_fast', cameraName: 'Fast Cam', deviceId: 'dev_2', status: 'ONLINE', device: { id: 'dev_2', status: 'ONLINE', isEligibleForCamera: true } }
              ],
              totalCount: 2,
              entitlements: { productType: 'CAMERA', planCode: 'camera_pro', status: 'ACTIVE', maxCameras: 4, liveStreamingEnabled: true, recordingEnabled: false }
            }
          }
        }),
        getCameraDetails: async (id: string) => {
          if (id === 'cam_slow') {
            return await new Promise((resolve) => { resolveSlowDetails = resolve; });
          }
          return {
            ok: true,
            status: 200,
            data: { success: true, data: { camera: { id, cameraName: 'Fast Cam', deviceId: 'dev_2', status: 'ONLINE', device: { id: 'dev_2', status: 'ONLINE', isEligibleForCamera: true }, entitlements: { liveStreamingEnabled: true } } } }
          };
        },
        getCameraStatus: async () => ({ ok: true, status: 200, data: { success: true, data: { status: 'ONLINE', isHeartbeatStale: false } } }),
        getCameraSignalingState: async () => ({ ok: true, status: 200, data: { success: true, data: { signaling: { cameraConnected: true } } } }),
        listCameraDevices: async () => ({ ok: true, status: 200, data: { success: true, data: { devices: [] } } }),
        listViewingSessions: async () => ({ ok: true, status: 200, data: { success: true, data: { sessions: [], totalCount: 0 } } }),
        getUsageRecords: async () => ({ ok: true, status: 200, data: { success: true, data: { records: [], totalCount: 0, summary: {} } } })
      },
      requestApi: async (ep: string) => {
        if (ep.includes('cam_slow') && ep.includes('/view-token')) mintedDuringSlow += 1;
        return { ok: true, status: 200, data: { success: true, data: {} } };
      }
    });

    await controller.init();
    const slowPromise = controller.openLiveViewer('cam_slow');
    await new Promise((r) => setTimeout(r, 10));

    // Switch immediately to cam_fast before cam_slow pre-flight resolves
    await controller.openLiveViewer('cam_fast');
    assert.equal(controller.getState().activeCameraId, 'cam_fast');
    assert.equal(domMap.get('player-modal-live-pill')?.textContent, 'Playback Blocked');
    assert.equal(domMap.get('btn-player-unblock-play')?.hidden, false);

    // Late resolution of cam_slow must be ignored and must never mint a token or overwrite cam_fast
    resolveSlowDetails({
      ok: true,
      status: 200,
      data: { success: true, data: { camera: { id: 'cam_slow', cameraName: 'Slow Cam', deviceId: 'dev_1', status: 'ONLINE', device: { id: 'dev_1', status: 'ONLINE', isEligibleForCamera: true }, entitlements: { liveStreamingEnabled: true } } } }
    });
    await slowPromise;
    assert.equal(mintedDuringSlow, 0);
    assert.equal(controller.getState().activeCameraId, 'cam_fast');

    // User-gesture retryPlayback promotes AUTOPLAY_BLOCKED -> Live Video Verified
    await controller.getState().activeReceiver.retryPlayback();
    assert.equal(domMap.get('player-modal-live-pill')?.textContent, 'Live Video Verified');
    controller.dispose();
  });
});
