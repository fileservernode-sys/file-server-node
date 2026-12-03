/**
 * ZDEXCLOUD — PHASE 23.1 TEST SUITE
 * BROWSER CAMERA DASHBOARD, ENTITLEMENT CAPACITY, STRICT CSP & TRUTHFUL VIEWER UX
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
import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';

import { buildApp } from '../src/app.js';
import { prisma } from '../src/config/database.js';
import { EntitlementService } from '../src/services/billing/entitlement_service.js';
import { CameraService } from '../src/services/camera_service.js';
import { getCameraDashboardCspHeader, getAdminCspHeader } from '../src/utils/security.js';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const FRONTEND_DIR = path.resolve(__dirname, '../../Frontend');
const PAGES_DIR = path.join(FRONTEND_DIR, 'pages');
const JS_DIR = path.join(FRONTEND_DIR, 'js');
const CSS_DIR = path.join(FRONTEND_DIR, 'css');

const CameraAPI = require(path.join(JS_DIR, 'camera-api.js'));
const CameraDashboard = require(path.join(JS_DIR, 'camera-dashboard.js'));
const { ReceiverStage, TransportPath } = require(path.join(JS_DIR, 'camera-webrtc-receiver.js'));

function createMockElement(id: string) {
  const listeners = new Map<string, Array<(ev: any) => void>>();
  return {
    id,
    value: '',
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    title: '',
    className: '',
    classList: {
      toggle: () => {},
      add: () => {},
      remove: () => {}
    },
    attributes: new Map<string, string>(),
    children: [] as any[],
    srcObject: null as any,
    setAttribute(k: string, v: string) { this.attributes.set(k, String(v)); },
    getAttribute(k: string) { return this.attributes.get(k) ?? null; },
    addEventListener(type: string, cb: (ev: any) => void) {
      const arr = listeners.get(type) || [];
      arr.push(cb);
      listeners.set(type, arr);
    },
    appendChild(child: any) { this.children.push(child); return child; },
    removeChild(child: any) { this.children = this.children.filter((c) => c !== child); },
    pause() {},
    reset() {},
    click() {
      const arr = listeners.get('click') || [];
      arr.forEach((cb) => cb({ preventDefault: () => {}, target: this }));
    }
  };
}

describe('Phase 23.1 — Browser Camera Dashboard Architecture, Security & Truthful Viewer UX', () => {
  it('1. Enforces strict Camera Dashboard HTML invariants: zero inline scripts, zero inline event attributes, zero em dashes/emojis/arrows, and honest foreground copy', () => {
    const htmlPath = path.join(PAGES_DIR, 'cameras.html');
    const jsPath = path.join(JS_DIR, 'camera-dashboard.js');
    const apiJsPath = path.join(JS_DIR, 'camera-api.js');
    const cssPath = path.join(CSS_DIR, 'camera-dashboard.css');

    assert.equal(fs.existsSync(htmlPath), true, 'cameras.html must exist');
    assert.equal(fs.existsSync(jsPath), true, 'camera-dashboard.js must exist');
    assert.equal(fs.existsSync(apiJsPath), true, 'camera-api.js must exist');
    assert.equal(fs.existsSync(cssPath), true, 'camera-dashboard.css must exist');

    const html = fs.readFileSync(htmlPath, 'utf8');
    const dashJs = fs.readFileSync(jsPath, 'utf8');
    const apiJs = fs.readFileSync(apiJsPath, 'utf8');
    const dashCss = fs.readFileSync(cssPath, 'utf8');

    // Enforce 44px minimum touch targets & Plus Jakarta Sans / JetBrains Mono tokens
    assert.equal(html.includes('class="dashboard-page camera-dashboard-page"'), true);
    assert.equal(html.includes('Plus+Jakarta+Sans') && html.includes('JetBrains+Mono'), true);
    assert.equal(dashCss.includes('.camera-dashboard-page .btn-sm') && dashCss.includes('min-height: 44px'), true);
    assert.equal(html.includes('../js/camera-signaling-client.js'), true);
    assert.equal(html.includes('../js/camera-webrtc-receiver.js'), true);
    assert.equal(html.includes('../js/camera-receiver-mount.js'), true);
    assert.equal(html.includes('../js/camera-api.js'), true);
    assert.equal(html.includes('../js/camera-dashboard.js'), true);

    // No inline <script> tags without src attribute
    const scriptTags = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || [];
    assert.equal(scriptTags.length > 0, true);
    for (const tag of scriptTags) {
      assert.match(tag, /^<script\s+src="\.\.\/js\/[a-z0-9\-]+\.js"\s*><\/script>$/i);
    }

    // No inline on* event handlers anywhere in cameras.html or generated HTML in camera-dashboard.js
    assert.equal(/\son[a-z]+\s*=/i.test(html), false, 'cameras.html must not contain inline on* handlers');
    assert.equal(/\son[a-z]+\s*=/i.test(dashJs), false, 'camera-dashboard.js must not inject inline on* handlers');

    // Zero em dashes, Unicode arrows, or emojis
    assert.equal(/\u2014/.test(html), false, 'cameras.html must not contain em dashes');
    assert.equal(/[\u2190-\u21FF]/.test(html), false, 'cameras.html must not contain Unicode arrows');
    assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(html), false, 'cameras.html must not contain emojis');
    assert.equal(/\u2014/.test(dashJs), false, 'camera-dashboard.js UI strings must not contain em dashes');
    assert.equal(/[\u2190-\u21FF]/.test(dashJs), false, 'camera-dashboard.js must not contain Unicode arrows');

    // No unimplemented feature claims
    const lowerHtml = html.toLowerCase();
    for (const forbiddenClaim of [
      'two-way audio',
      'cloud recording',
      'cloud dvr',
      'motion detection',
      'ai person detection',
      'ptz control'
    ]) {
      assert.equal(lowerHtml.includes(forbiddenClaim), false, `cameras.html must not claim unimplemented ${forbiddenClaim}`);
    }
    assert.equal(
      lowerHtml.includes('prevents silent background camera activation') || !lowerHtml.includes('silent background camera activation'),
      true
    );
    assert.equal(lowerHtml.includes('android 14+'), true);
    assert.equal(lowerHtml.includes('h.264 video only'), true);

    // Zero Web Storage secret usage in frontend Camera files
    assert.equal(dashJs.includes('localStorage'), false);
    assert.equal(dashJs.includes('sessionStorage'), false);
    assert.equal(apiJs.includes('localStorage'), false);
    assert.equal(apiJs.includes('sessionStorage'), false);
  });

  it('2. Wires Cameras navigation link across dashboard pages without violating existing HTML invariants and protects cameras in auth.js', () => {
    const dashboardPages = [
      'cameras.html',
      'servers.html',
      'subscription.html',
      'transactions.html',
      'invoices.html',
      'billing.html',
      'activity.html',
      'notifications.html',
      'settings.html'
    ];

    for (const filename of dashboardPages) {
      const content = fs.readFileSync(path.join(PAGES_DIR, filename), 'utf8');
      const matches = content.match(/href="cameras\.html"/g) || [];
      assert.equal(matches.length >= 2, true, `${filename} must contain Cameras links in both mobile drawer and desktop sidebar`);
      assert.equal(/\u2014/.test(content), false, `${filename} must preserve zero em dashes invariant`);
    }

    const authJs = fs.readFileSync(path.join(JS_DIR, 'auth.js'), 'utf8');
    assert.equal(authJs.includes("currentPath.includes('cameras')"), true, 'auth.js must include cameras in protected pages');
    assert.equal(authJs.includes('onclick='), false, 'auth.js must not emit inline onclick handlers incompatible with script-src self');
  });

  it('3. Builds fail-closed Camera Dashboard CSP and attaches headers in app.ts without weakening Admin CSP', async () => {
    const prodCsp = getCameraDashboardCspHeader({ allowLocalDev: false });
    assert.equal(prodCsp.includes("script-src 'self'"), true);
    assert.equal(prodCsp.includes("'unsafe-inline'") && prodCsp.indexOf("'unsafe-inline'") < prodCsp.indexOf("style-src"), false);
    assert.equal(prodCsp.includes("frame-src 'none'"), true);
    assert.equal(prodCsp.includes("frame-ancestors 'none'"), true);
    assert.equal(prodCsp.includes("object-src 'none'"), true);
    assert.equal(prodCsp.includes("media-src 'self' blob: mediastream:"), true);
    assert.equal(prodCsp.includes("https://api.zdexcloud.com"), true);
    assert.equal(prodCsp.includes("wss://api.zdexcloud.com"), true);
    assert.equal(prodCsp.includes('http://localhost:4000'), false);

    const devCsp = getCameraDashboardCspHeader({
      allowLocalDev: true,
      extraConnectOrigins: ['https://custom-api.zdexcloud.com', 'https://evil.example.org']
    });
    assert.equal(devCsp.includes('http://localhost:4000'), true);
    assert.equal(devCsp.includes('https://custom-api.zdexcloud.com'), true);
    assert.equal(devCsp.includes('wss://custom-api.zdexcloud.com'), true);

    const app = await buildApp();
    try {
      const apiRes = await app.inject({ method: 'GET', url: '/api/v1/cameras' });
      assert.equal(apiRes.headers['x-frame-options'], 'DENY');
      assert.equal(apiRes.headers['referrer-policy'], 'no-referrer');
      assert.equal(String(apiRes.headers['content-security-policy']).includes("script-src 'self'"), true);
      assert.equal(String(apiRes.headers['content-security-policy']).includes("frame-ancestors 'none'"), true);

      const adminRes = await app.inject({ method: 'GET', url: '/admin' });
      assert.equal(adminRes.headers['content-security-policy'], getAdminCspHeader());
    } finally {
      await app.close();
    }
  });

  it('4. CameraService.listCameras strips raw challenge hashes, surfaces safe pairingChallengeStatus, and returns resolved camera entitlements', async () => {
    const originalFindMany = prisma.cameraInstance.findMany;
    const originalCount = prisma.cameraInstance.count;
    const entMock = mock.method(EntitlementService, 'resolveUserEntitlements', async () => ({
      camera: {
        productType: 'CAMERA',
        planCode: 'camera_basic',
        status: 'ACTIVE',
        maxCameras: 2,
        liveStreamingEnabled: true,
        recordingEnabled: false
      }
    }));

    (prisma.cameraInstance as any).findMany = async () => [
      {
        id: 'cam_1',
        userId: 'usr_1',
        cameraName: 'Studio Angle',
        status: 'ONLINE',
        resolution: '720p',
        fps: 15,
        lensFacing: 'BACK',
        deviceId: 'dev_1',
        device: { id: 'dev_1', deviceName: 'Pixel 8', platform: 'android', status: 'ACTIVE', lastSeenAt: new Date() },
        metadata: {
          pairingChallenge: {
            challengeHash: 'sha256_secret_hash_must_never_leak',
            expiresAt: '2026-12-03T00:00:00.000Z'
          },
          customTag: 'hallway'
        }
      }
    ];
    (prisma.cameraInstance as any).count = async () => 1;

    try {
      const result = await CameraService.listCameras('usr_1', { page: 1, limit: 20 });
      assert.equal(result.totalCount, 1);
      assert.equal(result.entitlements.maxCameras, 2);
      assert.equal(result.entitlements.liveStreamingEnabled, true);
      assert.equal(result.entitlements.planCode, 'camera_basic');

      const serialized = JSON.stringify(result.cameras);
      assert.equal(serialized.includes('sha256_secret_hash_must_never_leak'), false);
      assert.deepEqual((result.cameras[0].metadata as any).pairingChallengeStatus, {
        pending: true,
        expiresAt: '2026-12-03T00:00:00.000Z'
      });
      assert.equal((result.cameras[0].metadata as any).customTag, 'hallway');
    } finally {
      (prisma.cameraInstance as any).findMany = originalFindMany;
      (prisma.cameraInstance as any).count = originalCount;
      entMock.mock.restore();
    }
  });

  it('5. CameraAPI sanitizes patches, deduplicates single-flight mutations, and normalizes structured errors', async () => {
    const patch = CameraAPI.sanitizeConfigPatch({
      cameraName: '  Garage View  ',
      resolution: '1080p',
      fps: 24,
      lensFacing: 'front',
      status: 'STREAMING',
      userId: 'attacker',
      audioEnabled: true,
      recordingEnabled: true
    });
    assert.deepEqual(patch, {
      cameraName: 'Garage View',
      resolution: '1080p',
      fps: 24,
      lensFacing: 'FRONT'
    });

    // Rejects invalid bounds gracefully
    assert.deepEqual(
      CameraAPI.sanitizeConfigPatch({ resolution: '4k', fps: 60, lensFacing: 'WIDE' }),
      {}
    );

    // Single-flight deduplication on concurrent mutations
    let networkCalls = 0;
    const mockReq = async (_ep: string) => {
      networkCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { ok: true, status: 200, data: { success: true, data: {} } };
    };
    await Promise.all([
      CameraAPI.startCamera('cam_dedupe', { requestApi: mockReq }),
      CameraAPI.startCamera('cam_dedupe', { requestApi: mockReq })
    ]);
    assert.equal(networkCalls, 1);

    const unauthErr = CameraAPI.normalizeCameraError({
      data: { error: { code: 'UNAUTHORIZED', message: 'internal detail' } }
    });
    assert.equal(unauthErr.code, 'UNAUTHORIZED');
    assert.equal(unauthErr.retryable, false);

    const turnErr = CameraAPI.normalizeCameraError({
      data: { error: { code: 'TURN_UNAVAILABLE', message: 'Relay credentials temporarily unavailable' } }
    });
    assert.equal(turnErr.code, 'TURN_UNAVAILABLE');
    assert.equal(turnErr.retryable, true);
  });

  it('6. Truthful 4-dimension state model never marks control-plane STREAMING or pre-frame WebRTC stages as live rendered', () => {
    const baseCamera = {
      id: 'cam_truth',
      cameraName: 'Entryway Cam',
      status: 'STREAMING',
      isHeartbeatStale: false,
      deviceId: 'dev_1',
      device: { id: 'dev_1', deviceName: 'Pixel 7', status: 'ACTIVE' }
    };

    // (a) Control-plane STREAMING with no active browser viewer -> NOT live rendered
    const idleControlStreaming = CameraDashboard.deriveTruthfulViewerState(baseCamera, {
      activeCameraId: null,
      snapshot: null
    });
    assert.equal(idleControlStreaming.deviceDimension.code, 'STREAMING');
    assert.equal(idleControlStreaming.deviceDimension.label, 'Capture Active');
    assert.equal(idleControlStreaming.playbackDimension.isLiveRendered, false);
    assert.equal(idleControlStreaming.playbackDimension.code, 'IDLE');

    // (b) Signaling auth + ICE connected + track received WITHOUT remoteFramesRendered -> NOT live rendered
    const preFrameStages = [
      ReceiverStage.AUTHORIZATION_OBTAINED,
      ReceiverStage.SIGNALING_AUTHENTICATED,
      ReceiverStage.PEER_CONNECTION_CREATED,
      ReceiverStage.SDP_NEGOTIATION_COMPLETED,
      ReceiverStage.ICE_CONNECTED,
      ReceiverStage.REMOTE_VIDEO_TRACK_RECEIVED
    ];
    for (const stage of preFrameStages) {
      const truth = CameraDashboard.deriveTruthfulViewerState(baseCamera, {
        activeCameraId: 'cam_truth',
        snapshot: {
          stage,
          transportPath: TransportPath.TURN_RELAY,
          isStreamingRendered: false,
          milestones: {
            authorizationObtained: true,
            signalingAuthenticated: true,
            sdpNegotiationCompleted: true,
            iceConnectedOrCompleted: true,
            remoteTrackReceived: stage === ReceiverStage.REMOTE_VIDEO_TRACK_RECEIVED,
            remoteFramesRendered: false
          }
        }
      });
      assert.equal(truth.playbackDimension.isLiveRendered, false, `Stage ${stage} must not claim live rendered playback`);
      assert.equal(truth.transportDimension.code, 'TURN_RELAY');
    }

    // (c) Only BOTH isStreamingRendered && remoteFramesRendered unlock LIVE_RENDERED
    const verifiedLive = CameraDashboard.deriveTruthfulViewerState(baseCamera, {
      activeCameraId: 'cam_truth',
      snapshot: {
        stage: ReceiverStage.REMOTE_FRAMES_RENDERED,
        transportPath: TransportPath.DIRECT_P2P,
        isStreamingRendered: true,
        milestones: {
          authorizationObtained: true,
          signalingAuthenticated: true,
          sdpNegotiationCompleted: true,
          iceConnectedOrCompleted: true,
          remoteTrackReceived: true,
          remoteFramesRendered: true
        }
      }
    });
    assert.equal(verifiedLive.playbackDimension.isLiveRendered, true);
    assert.equal(verifiedLive.playbackDimension.code, 'LIVE_RENDERED');
    assert.equal(verifiedLive.transportDimension.code, 'DIRECT_P2P');

    // (d) Autoplay blocked exposes retry action without claiming live video
    const autoplayBlocked = CameraDashboard.deriveTruthfulViewerState(baseCamera, {
      activeCameraId: 'cam_truth',
      snapshot: {
        stage: ReceiverStage.AUTOPLAY_BLOCKED,
        transportPath: TransportPath.DIRECT_P2P,
        isStreamingRendered: false,
        milestones: { remoteFramesRendered: false }
      }
    });
    assert.equal(autoplayBlocked.playbackDimension.isLiveRendered, false);
    assert.equal(autoplayBlocked.playbackDimension.canRetryPlay, true);

    // (e) Entitlement & offline live-view gating + capacity meter calculations
    const summaryBlocked = CameraDashboard.computeDashboardSummary(
      [baseCamera],
      { planCode: 'free', maxCameras: 0, liveStreamingEnabled: false },
      1
    );
    assert.equal(summaryBlocked.capacityText, '1 / 0');
    assert.equal(summaryBlocked.canRegisterMore, false);

    assert.equal(
      CameraDashboard.canAttemptLiveView(baseCamera, { liveStreamingEnabled: false }, false).reasonCode,
      'ENTITLEMENT_REQUIRED'
    );
    assert.equal(
      CameraDashboard.canAttemptLiveView({ ...baseCamera, status: 'OFFLINE' }, { liveStreamingEnabled: true }, false).reasonCode,
      'CAMERA_OFFLINE'
    );
    assert.equal(
      CameraDashboard.canAttemptLiveView({ ...baseCamera, isHeartbeatStale: true }, { liveStreamingEnabled: true }, false).reasonCode,
      'CAMERA_OFFLINE'
    );
    assert.equal(
      CameraDashboard.canAttemptLiveView(baseCamera, { liveStreamingEnabled: true }, false).allowed,
      true
    );
  });

  it('7. Controller renders grid cleanly, formats media stats, and revokes pre-handshake sessionId when closed early', async () => {
    const domIds = [
      'camera-grid', 'stat-cameras-registered', 'stat-cameras-capacity', 'stat-cameras-online',
      'stat-cameras-streaming', 'stat-cameras-plan-sub', 'camera-entitlement-banner',
      'camera-entitlement-title', 'camera-entitlement-desc', 'btn-open-register-modal',
      'camera-player-modal', 'camera-player-video', 'player-modal-camera-name',
      'player-modal-camera-meta', 'player-modal-live-pill', 'player-viewport-overlay',
      'player-overlay-title', 'player-overlay-desc', 'btn-player-unblock-play',
      'btn-player-retry', 'btn-player-reconnect', 'player-truth-device',
      'player-truth-signaling', 'player-truth-transport', 'player-truth-encryption',
      'player-truth-playback', 'stat-media-bitrate', 'stat-media-fps',
      'stat-media-resolution', 'stat-media-loss', 'stat-media-jitter', 'stat-media-frames'
    ];
    const domMap = new Map<string, any>();
    for (const id of domIds) domMap.set(id, createMockElement(id));

    const docMock: any = {
      hidden: false,
      getElementById: (id: string) => domMap.get(id) || null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      createElement: (tag: string) => createMockElement(tag)
    };

    const revokedCalls: Array<{ cameraId: string; sessionId: string; reason: string }> = [];
    const cameraApiMock = {
      listCameras: async () => ({
        ok: true,
        status: 200,
        data: {
          success: true,
          data: {
            cameras: [
              {
                id: 'cam_live',
                cameraName: 'Backyard Pixel',
                status: 'ONLINE',
                resolution: '720p',
                fps: 15,
                lensFacing: 'BACK',
                deviceId: 'dev_99',
                isHeartbeatStale: false,
                device: { id: 'dev_99', deviceName: 'Pixel 9', status: 'ACTIVE' }
              }
            ],
            totalCount: 1,
            entitlements: {
              productType: 'CAMERA',
              planCode: 'camera_basic',
              status: 'ACTIVE',
              maxCameras: 2,
              liveStreamingEnabled: true,
              recordingEnabled: false
            }
          }
        }
      }),
      listOwnedDevices: async () => ({ ok: true, status: 200, data: { success: true, data: { devices: [] } } }),
      revokeViewingSession: async (cameraId: string, sessionId: string, reason: string) => {
        revokedCalls.push({ cameraId, sessionId, reason });
        return { ok: true, status: 200, data: { success: true } };
      },
      normalizeCameraError: CameraAPI.normalizeCameraError
    };

    class MockReceiver {
      attachVideoElement() {}
      getStateSnapshot() {
        return {
          cameraId: 'cam_live',
          stage: ReceiverStage.AUTHORIZATION_OBTAINED,
          transportPath: TransportPath.UNKNOWN,
          isStreamingRendered: false,
          milestones: {
            authorizationObtained: true,
            signalingAuthenticated: false,
            sdpNegotiationCompleted: false,
            iceConnectedOrCompleted: false,
            remoteTrackReceived: false,
            remoteFramesRendered: false
          }
        };
      }
      async startViewing() { return { started: true }; }
      async getMediaStats() {
        return {
          available: true,
          transportPath: TransportPath.DIRECT_P2P,
          bitrateKbps: 1450,
          framesPerSecond: 15,
          frameWidth: 1280,
          frameHeight: 720,
          packetsLost: 0,
          jitterMs: 8.5,
          framesDecoded: 320
        };
      }
      stop() {
        return {
          stopped: true,
          cameraId: 'cam_live',
          terminatedOverSignaling: false,
          sessionIdToRevoke: 'cvs_abort_pre_ws'
        };
      }
      dispose() {}
    }

    let unmountCount = 0;
    let mountCallCount = 0;
    const mockMountHelper = {
      mountMinimalCameraReceiver(mountParams: any) {
        mountCallCount += 1;
        assert.equal(mountParams.cameraId, 'cam_live');
        assert.equal(mountParams.videoElement.id, 'camera-player-video');
        assert.equal(mountParams.playbackButton.id, 'btn-player-unblock-play');
        const receiver = new MockReceiver();
        receiver.attachVideoElement();
        return {
          receiver,
          start: () => receiver.startViewing(),
          stop: () => receiver.stop(),
          unmount: () => {
            unmountCount += 1;
            receiver.dispose();
          }
        };
      }
    };

    const controller = CameraDashboard.createCameraDashboardController({
      document: docMock,
      window: { addEventListener: () => {} },
      cameraApi: cameraApiMock,
      mountHelper: mockMountHelper,
      receiverNamespace: { CameraWebRtcReceiver: MockReceiver },
      authService: { initSession: async () => ({ authenticated: true }) },
      skipAuthRedirect: true
    });

    await controller.init();
    assert.equal(domMap.get('stat-cameras-capacity').textContent, '1 / 2');
    assert.equal(domMap.get('camera-grid').innerHTML.includes('Backyard Pixel'), true);
    assert.equal(domMap.get('btn-open-register-modal').disabled, false);

    await controller.openLiveViewer('cam_live');
    assert.equal(mountCallCount, 1);
    assert.equal(domMap.get('camera-player-modal').hidden, false);

    await controller.closePlayerModal('viewer_closed_modal');
    assert.equal(unmountCount, 1);
    assert.equal(domMap.get('camera-player-modal').hidden, true);
    assert.deepEqual(revokedCalls, [
      { cameraId: 'cam_live', sessionId: 'cvs_abort_pre_ws', reason: 'viewer_closed_modal' }
    ]);

    controller.dispose();
    assert.equal(controller.getState().pollTimer, null);

    const statsText = CameraDashboard.formatMediaStatsSummary({
      available: true,
      transportPath: TransportPath.DIRECT_P2P,
      bitrateKbps: 1450,
      framesPerSecond: 15,
      frameWidth: 1280,
      frameHeight: 720,
      packetsLost: 0,
      jitterMs: 8.5,
      framesDecoded: 320
    }, TransportPath.DIRECT_P2P);
    assert.equal(statsText.bitrateText, '1450 kbps');
    assert.equal(statsText.fpsText, '15 fps');
    assert.equal(statsText.resolutionText, '1280x720');
    assert.equal(statsText.transportText, 'Direct P2P');
  });
});
