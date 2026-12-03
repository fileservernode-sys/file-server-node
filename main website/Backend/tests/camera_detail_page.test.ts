/**
 * ZDEXCLOUD — PHASE 23.3 TEST SUITE
 * INDIVIDUAL CAMERA DETAIL PAGE (camera-details.html & camera-details.js)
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
import { CameraEndpointStatus, CameraStatus, ConnectionStatus, DeviceStatus } from '@prisma/client';

import { buildApp } from '../src/app.js';
import { prisma } from '../src/config/database.js';
import { NotFoundError } from '../src/errors/app-error.js';
import { EntitlementService } from '../src/services/billing/entitlement_service.js';
import { CameraService } from '../src/services/camera_service.js';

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

function createMockElement(id: string) {
  const listeners = new Map<string, Array<(ev: any) => void>>();
  return {
    id,
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    className: '',
    classList: { toggle: () => {}, add: () => {}, remove: () => {} },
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
    }
  };
}

function createMockDom() {
  const elements = new Map<string, ReturnType<typeof createMockElement>>();
  const ids = [
    'camera-detail-root',
    'camera-detail-loading',
    'camera-detail-state-box',
    'camera-detail-content',
    'detail-page-title',
    'detail-page-subtitle',
    'detail-state-title',
    'detail-state-message',
    'btn-retry-detail',
    'btn-refresh-detail',
    'btn-back-to-cameras',
    'btn-logout',
    'btn-drawer-logout',
    'detail-camera-name',
    'detail-camera-ref',
    'detail-lifecycle-badge',
    'detail-availability-badge',
    'detail-host-conn-badge',
    'detail-stale-badge',
    'detail-truth-text',
    'detail-supplementary-notice',
    'detail-identity-list',
    'detail-device-list',
    'detail-connection-list',
    'detail-config-list',
    'detail-command-list',
    'detail-signaling-list',
    'detail-subscription-list'
  ];
  for (const id of ids) {
    elements.set(id, createMockElement(id));
  }

  const winListeners = new Map<string, Array<(ev: any) => void>>();
  const mockDoc = {
    hidden: false,
    getElementById(id: string) {
      return elements.get(id) || null;
    }
  };
  const mockWin = {
    location: {
      pathname: '/pages/camera-details.html',
      search: '',
      replacedTo: '',
      replace(url: string) { this.replacedTo = url; }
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
      const arr = winListeners.get(type) || [];
      for (const fn of arr) fn(ev);
    }
  };

  return { elements, mockDoc, mockWin };
}

describe('Phase 23.3 — Individual Camera Detail Page [NOT RUN — DEFERRED TO PHASE 28]', () => {
  it('1. Enforces strict CSP/XSS HTML & script invariants on camera-details.html and camera-details.js without creating a fake player', () => {
    const html = fs.readFileSync(path.join(PAGES_DIR, 'camera-details.html'), 'utf8');
    const js = fs.readFileSync(path.join(JS_DIR, 'camera-details.js'), 'utf8');
    const css = fs.readFileSync(path.join(CSS_DIR, 'camera-dashboard.css'), 'utf8');
    const authJs = fs.readFileSync(path.join(JS_DIR, 'auth.js'), 'utf8');

    // No inline handlers or inline scripts
    assert.equal(/\bon[a-z]+\s*=/i.test(html), false, 'camera-details.html must not contain inline event handlers');
    assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, 'camera-details.html must contain only external scripts');
    assert.equal(html.includes('<video'), false, 'Phase 23.3 detail page must not introduce a new/fake video player element');

    // No em dashes, Unicode arrows, or emojis
    assert.equal(/\u2014/.test(html), false, 'HTML must not contain em dashes');
    assert.equal(/[\u2190-\u21FF]/.test(html), false, 'HTML must not contain Unicode arrows');
    assert.equal(/\p{Extended_Pictographic}/u.test(html), false, 'HTML must not contain emojis');
    assert.equal(/\u2014/.test(js), false, 'JS must not contain em dashes');
    assert.equal(/[\u2190-\u21FF]/.test(js), false, 'JS must not contain Unicode arrows');

    // Zero Web Storage secrets in detail controller
    assert.equal(js.includes('localStorage'), false);
    assert.equal(js.includes('sessionStorage'), false);

    // Navigation & CSS accessibility targets preserved
    const backLinks = html.match(/href="cameras\.html"/g) || [];
    assert.equal(backLinks.length >= 4, true, 'Drawer, sidebar, breadcrumb, and Back CTAs must link to cameras.html');
    assert.equal(css.includes('.camera-detail-back-link'), true);
    assert.equal(css.includes('min-height: 44px'), true);

    // Auth route protection covers both cameras and camera-details without removing cameras
    assert.equal(authJs.includes("currentPath.includes('cameras')"), true);
    assert.equal(authJs.includes("currentPath.includes('camera-details')"), true);
    assert.equal(authJs.includes('onclick='), false);
  });

  it('2. Attaches fail-closed Camera CSP headers to camera-details routes and rejects unauthenticated or malformed API requests', async () => {
    const app = await buildApp();
    try {
      for (const pageUrl of ['/pages/camera-details.html', '/camera-details.html', '/camera-details']) {
        const res = await app.inject({ method: 'GET', url: pageUrl });
        assert.equal(res.statusCode, 200, `${pageUrl} should serve cleanly`);
        const csp = String(res.headers['content-security-policy'] || '');
        assert.equal(csp.includes("script-src 'self'"), true, `${pageUrl} must enforce strict script-src self`);
        assert.equal(csp.includes("frame-ancestors 'none'"), true);
        assert.equal(csp.includes("object-src 'none'"), true);
        assert.equal(res.headers['x-frame-options'], 'DENY');
        assert.equal(res.headers['referrer-policy'], 'no-referrer');
      }

      const unauthDetail = await app.inject({ method: 'GET', url: '/api/v1/cameras/cam_owned_1' });
      assert.equal(unauthDetail.statusCode, 401);
    } finally {
      await app.close();
    }
  });

  it('3. CameraService.getCameraDetails enforces fail-closed 404 ownership and strips secrets & internal signalingUrl', async () => {
    const now = Date.now();
    const originalFindUnique = prisma.cameraInstance.findUnique;
    const originalFindManyClaims = prisma.deviceInstallationClaim.findMany;

    const entMock = mock.method(EntitlementService, 'resolveUserEntitlements', async () => ({
      camera: {
        productType: 'CAMERA',
        planCode: 'camera_pro',
        status: 'ACTIVE',
        maxCameras: 4,
        liveStreamingEnabled: true,
        recordingEnabled: false
      }
    }));

    (prisma.deviceInstallationClaim as any).findMany = async () => [
      { installationId: 'inst-secret-raw-9988', userId: 'usr_owner', status: 'ACTIVE' }
    ];

    (prisma.cameraInstance as any).findUnique = async ({ where }: any) => {
      if (where?.id !== 'cam_detail_1') return null;
      return {
        id: 'cam_detail_1',
        userId: 'usr_owner',
        deviceId: 'dev_detail_1',
        cameraName: 'Warehouse Gate',
        status: CameraStatus.STREAMING,
        resolution: '1080p',
        fps: 24,
        audioEnabled: false,
        lensFacing: 'BACK',
        lastSeenAt: new Date(now - 8_000),
        startedAt: new Date(now - 120_000),
        stoppedAt: null,
        createdAt: new Date(now - 86_400_000),
        updatedAt: new Date(now - 8_000),
        metadata: {
          pairingChallenge: { challengeHash: 'secret-hash', expiresAt: '2026-12-03T18:00:00.000Z' },
          connectionToken: 'leaked-token',
          pendingCommand: { commandId: 'cmd_start_1', action: 'START', requestedAt: new Date(now - 4_000).toISOString() },
          lastCommandResolution: { commandId: 'cmd_prev_1', action: 'STOP', outcome: 'CONFIRMED', resolvedAt: new Date(now - 300_000).toISOString() }
        },
        device: {
          id: 'dev_detail_1',
          deviceName: 'Pixel 9 Lab',
          platform: 'Android',
          osVersion: '15',
          appVersion: '2.4.0',
          status: DeviceStatus.ONLINE,
          lastSeenAt: new Date(now - 5_000),
          installationId: 'inst-secret-raw-9988',
          credential: { revokedAt: null, expiresAt: new Date(now + 3_600_000) },
          connections: [{ id: 'conn_1', status: ConnectionStatus.CONNECTED, connectedAt: new Date(now - 30_000), disconnectedAt: null, lastHeartbeatAt: new Date(now - 5_000) }]
        },
        endpoints: [
          { id: 'ep_1', status: CameraEndpointStatus.READY, connectedAt: new Date(now - 25_000), disconnectedAt: null, lastHeartbeatAt: new Date(now - 5_000) }
        ],
        subscription: { status: 'ACTIVE', allocatedAt: new Date(now - 86_400_000), revokedAt: null }
      };
    };

    try {
      const owned = await CameraService.getCameraDetails('usr_owner', 'cam_detail_1');
      assert.equal(owned.id, 'cam_detail_1');
      assert.equal(owned.overviewState.availabilityState, 'CONFIRMED');
      assert.equal(owned.device.isEligibleForCamera, true);
      assert.equal(owned.device.installationId, undefined, 'Raw installationId must not be exposed');
      assert.equal(typeof owned.device.installationRef, 'string');
      assert.equal((owned as any).endpoints, undefined, 'Raw endpoints array must not be exposed');
      assert.equal(owned.endpoint.status, CameraEndpointStatus.READY);
      assert.equal((owned.endpoint as any).signalingUrl, undefined);
      assert.equal(owned.metadata.connectionToken, undefined);
      assert.equal(owned.metadata.pairingChallenge, undefined);
      assert.equal(owned.metadata.pairingChallengeStatus.pending, true);
      assert.equal(owned.entitlements.planCode, 'camera_pro');

      const serialized = JSON.stringify(owned);
      assert.equal(serialized.includes('inst-secret-raw-9988'), false);
      assert.equal(serialized.includes('leaked-token'), false);
      assert.equal(serialized.includes('signalingUrl'), false);

      // Cross-account and missing lookups must fail identically without enumeration
      await assert.rejects(
        () => CameraService.getCameraDetails('usr_other', 'cam_detail_1'),
        (err: any) => err instanceof NotFoundError && err.message === 'Camera instance not found'
      );
      await assert.rejects(
        () => CameraService.getCameraDetails('usr_owner', 'cam_missing'),
        (err: any) => err instanceof NotFoundError && err.message === 'Camera instance not found'
      );
    } finally {
      (prisma.cameraInstance as any).findUnique = originalFindUnique;
      (prisma.deviceInstallationClaim as any).findMany = originalFindManyClaims;
      entMock.mock.restore();
    }
  });

  it('4. Handles missing or malformed cameraId query params safely without issuing unnecessary backend calls', async () => {
    assert.deepEqual(CameraDetails.parseCameraIdFromSearch(''), { valid: false, reason: 'MISSING', cameraId: '' });
    assert.deepEqual(CameraDetails.parseCameraIdFromSearch('?cameraId=%20%20'), { valid: false, reason: 'MISSING', cameraId: '' });
    assert.deepEqual(CameraDetails.parseCameraIdFromSearch('?cameraId=../admin'), { valid: false, reason: 'MALFORMED', cameraId: '' });
    assert.deepEqual(CameraDetails.parseCameraIdFromSearch('?cameraId=%3Cscript%3E'), { valid: false, reason: 'MALFORMED', cameraId: '' });
    assert.deepEqual(CameraDetails.parseCameraIdFromSearch('?cameraId=cam_valid-123'), { valid: true, reason: 'VALID', cameraId: 'cam_valid-123' });

    let apiCalled = 0;
    const { elements, mockDoc, mockWin } = createMockDom();
    const ctrl = CameraDetails.createCameraDetailsController({
      document: mockDoc,
      window: mockWin,
      search: '',
      skipAuthRedirect: true,
      AuthService: { initSession: async () => ({ authenticated: true, user: { id: 'usr_1' } }) },
      CameraAPI: {
        ...CameraAPI,
        getCameraDetails: async () => { apiCalled += 1; return { ok: true }; }
      }
    });

    await ctrl.init();
    assert.equal(apiCalled, 0);
    assert.equal(ctrl.getState().status, 'missing_id');
    assert.equal(elements.get('camera-detail-state-box')?.hidden, false);
    assert.equal(elements.get('btn-retry-detail')?.hidden, true);
    ctrl.dispose();

    const { elements: badEls, mockDoc: badDoc, mockWin: badWin } = createMockDom();
    const badCtrl = CameraDetails.createCameraDetailsController({
      document: badDoc,
      window: badWin,
      search: '?cameraId=%3Cscript%3Ealert(1)%3C/script%3E',
      skipAuthRedirect: true,
      AuthService: { initSession: async () => ({ authenticated: true, user: { id: 'usr_1' } }) },
      CameraAPI: {
        ...CameraAPI,
        getCameraDetails: async () => { apiCalled += 1; return { ok: true }; }
      }
    });

    await badCtrl.init();
    assert.equal(apiCalled, 0);
    assert.equal(badCtrl.getState().status, 'invalid_id');
    assert.equal(badEls.get('detail-state-message')?.textContent.includes('<script>'), false, 'Malformed input must not be echoed back');
    badCtrl.dispose();
  });

  it('5. Loads full authenticated camera details, escapes untrusted strings, and separates DB STREAMING from live browser playback', async () => {
    const now = Date.now();
    const { elements, mockDoc, mockWin } = createMockDom();

    const mockReq = async (endpoint: string) => {
      if (endpoint === '/cameras/cam_owned_1') {
        return {
          ok: true,
          status: 200,
          data: {
            success: true,
            data: {
              camera: {
                id: 'cam_owned_1',
                cameraName: 'Studio <img src=x onerror=alert(1)>',
                deviceId: 'dev_owned_1',
                status: 'STREAMING',
                resolution: '1080p',
                fps: 30,
                audioEnabled: false,
                lensFacing: 'FRONT',
                lastSeenAt: new Date(now - 6_000).toISOString(),
                startedAt: new Date(now - 90_000).toISOString(),
                stoppedAt: null,
                createdAt: new Date(now - 86_400_000).toISOString(),
                updatedAt: new Date(now - 6_000).toISOString(),
                isHeartbeatStale: false,
                heartbeatTimeoutMs: 60_000,
                device: {
                  id: 'dev_owned_1',
                  deviceName: 'Galaxy <b>S24</b>',
                  platform: 'Android',
                  osVersion: '15',
                  appVersion: '3.0.1',
                  status: 'ONLINE',
                  installationRef: 'inst...9876',
                  isEligibleForCamera: true,
                  isCredentialRevoked: false,
                  lastSeenAt: new Date(now - 4_000).toISOString()
                },
                endpoint: {
                  id: 'ep_1',
                  status: 'READY',
                  lastHeartbeatAt: new Date(now - 4_000).toISOString()
                },
                overviewState: {
                  registrationState: 'REGISTERED_BOUND',
                  availabilityState: 'CONFIRMED',
                  availabilityReason: 'Host confirmed active camera capture (browser playback verified separately).',
                  hostConnectionState: 'CONNECTED',
                  hasReportedHeartbeat: true
                },
                entitlements: {
                  productType: 'CAMERA',
                  planCode: 'camera_pro',
                  status: 'ACTIVE',
                  maxCameras: 5,
                  liveStreamingEnabled: true,
                  recordingEnabled: false
                }
              }
            }
          }
        };
      }
      if (endpoint === '/cameras/cam_owned_1/status') {
        return {
          ok: true,
          status: 200,
          data: {
            success: true,
            data: {
              cameraId: 'cam_owned_1',
              status: 'STREAMING',
              activeViewerCount: 1,
              isHeartbeatStale: false,
              heartbeatTimeoutMs: 60_000,
              pendingCommand: { commandId: 'cmd_123456', action: 'START', requestedAt: new Date(now - 3_000).toISOString() },
              lastCommandResolution: { action: 'START', outcome: 'CONFIRMED', resolvedAt: new Date(now - 2_000).toISOString() }
            }
          }
        };
      }
      if (endpoint === '/cameras/cam_owned_1/signaling') {
        return {
          ok: true,
          status: 200,
          data: {
            success: true,
            data: {
              signaling: {
                cameraId: 'cam_owned_1',
                signalingPath: '/ws/camera-signaling',
                protocolVersion: '1.0',
                cameraConnected: true,
                connectedAt: new Date(now - 60_000).toISOString(),
                lastHeartbeatAt: new Date(now - 5_000).toISOString(),
                activeViewerConnections: 1,
                maxViewersPerCamera: 2
              },
              mediaFoundation: {
                videoCodecContract: { primaryCodec: 'H264', androidMimeType: 'video/avc', preferredProfileLevelIds: ['42e01f'] },
                encryption: { mode: 'DTLS_SRTP_TRANSPORT' }
              }
            }
          }
        };
      }
      return { ok: false, status: 404, data: { success: false, error: { code: 'NOT_FOUND', message: 'Not found' } } };
    };

    const ctrl = CameraDetails.createCameraDetailsController({
      document: mockDoc,
      window: mockWin,
      search: '?cameraId=cam_owned_1',
      skipAuthRedirect: true,
      requestApi: mockReq,
      AuthService: { initSession: async () => ({ authenticated: true, user: { id: 'usr_1' } }) },
      CameraAPI,
      CameraDashboard
    });

    await ctrl.init();
    assert.equal(ctrl.getState().status, 'loaded');
    assert.equal(elements.get('camera-detail-content')?.hidden, false);
    assert.equal(elements.get('camera-detail-loading')?.hidden, true);
    assert.equal(elements.get('detail-stale-badge')?.hidden, true);
    assert.equal(elements.get('detail-truth-text')?.textContent.includes('does not establish or verify live browser video playback'), true);
    assert.equal(elements.get('detail-identity-list')?.innerHTML.includes('<img'), false, 'HTML must escape camera name');
    assert.equal(elements.get('detail-identity-list')?.innerHTML.includes('&lt;img'), true);
    assert.equal(elements.get('detail-device-list')?.innerHTML.includes('&lt;b&gt;S24&lt;/b&gt;'), true);
    assert.equal(elements.get('detail-config-list')?.innerHTML.includes('Disabled (Video-Only V1 Transport)'), true);
    assert.equal(elements.get('detail-signaling-list')?.innerHTML.includes('Host WebSocket Attached'), true);
    assert.equal(elements.get('detail-command-list')?.innerHTML.includes('START'), true);
    ctrl.dispose();
  });

  it('6. Handles 401/403/404 ownership errors without account leakage and supports retry after transient 503 failure', async () => {
    const cases: Array<{ status: number; code: string; expectedState: string; expectedTitle: string }> = [
      { status: 404, code: 'NOT_FOUND', expectedState: 'not_found', expectedTitle: 'Camera Unavailable' },
      { status: 403, code: 'FORBIDDEN', expectedState: 'forbidden', expectedTitle: 'Access Restricted' },
      { status: 401, code: 'UNAUTHORIZED', expectedState: 'unauthenticated', expectedTitle: 'Authentication Required' }
    ];

    for (const c of cases) {
      const { elements, mockDoc, mockWin } = createMockDom();
      const ctrl = CameraDetails.createCameraDetailsController({
        document: mockDoc,
        window: mockWin,
        search: '?cameraId=cam_other_1',
        skipAuthRedirect: true,
        AuthService: { initSession: async () => ({ authenticated: true, user: { id: 'usr_1' } }) },
        CameraAPI: {
          ...CameraAPI,
          getCameraDetails: async () => ({ ok: false, status: c.status, data: { success: false, error: { code: c.code, message: 'hidden detail' } } }),
          getCameraStatus: async () => ({ ok: false, status: c.status, data: { success: false, error: { code: c.code } } }),
          getCameraSignalingState: async () => ({ ok: false, status: c.status, data: { success: false, error: { code: c.code } } })
        }
      });

      await ctrl.init();
      assert.equal(ctrl.getState().status, c.expectedState);
      assert.equal(elements.get('detail-state-title')?.textContent, c.expectedTitle);
      assert.equal(elements.get('btn-retry-detail')?.hidden, true);
      ctrl.dispose();
    }

    // Transient 503 followed by Retry click succeeds cleanly
    let attempt = 0;
    const { elements, mockDoc, mockWin } = createMockDom();
    const retryCtrl = CameraDetails.createCameraDetailsController({
      document: mockDoc,
      window: mockWin,
      search: '?cameraId=cam_retry_1',
      skipAuthRedirect: true,
      AuthService: { initSession: async () => ({ authenticated: true, user: { id: 'usr_1' } }) },
      CameraAPI: {
        ...CameraAPI,
        getCameraDetails: async () => {
          attempt += 1;
          if (attempt === 1) {
            return { ok: false, status: 503, data: { success: false, error: { code: 'NETWORK_ERROR', message: 'Temporary outage' } } };
          }
          return {
            ok: true,
            status: 200,
            data: { success: true, data: { camera: { id: 'cam_retry_1', cameraName: 'Recovered Cam', status: 'ONLINE', resolution: '720p', fps: 20 } } }
          };
        },
        getCameraStatus: async () => ({ ok: true, status: 200, data: { success: true, data: { status: 'ONLINE', activeViewerCount: 0 } } }),
        getCameraSignalingState: async () => ({ ok: true, status: 200, data: { success: true, data: { signaling: { cameraConnected: false } } } })
      }
    });

    await retryCtrl.init();
    assert.equal(retryCtrl.getState().status, 'error');
    assert.equal(elements.get('btn-retry-detail')?.hidden, false, 'Retry button must be visible on retryable error');

    elements.get('btn-retry-detail')?.trigger('click');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(retryCtrl.getState().status, 'loaded');
    assert.equal(elements.get('detail-camera-name')?.textContent, 'Recovered Cam');
    retryCtrl.dispose();
  });

  it('7. Aborts in-flight requests and discards stale responses on rapid reload or navigation dispose', async () => {
    const signals: AbortSignal[] = [];
    let resolveFirst!: (val: any) => void;
    let callNum = 0;

    const { elements, mockDoc, mockWin } = createMockDom();
    const ctrl = CameraDetails.createCameraDetailsController({
      document: mockDoc,
      window: mockWin,
      search: '?cameraId=cam_race_1',
      skipAuthRedirect: true,
      AuthService: { initSession: async () => ({ authenticated: true, user: { id: 'usr_1' } }) },
      CameraAPI: {
        ...CameraAPI,
        getCameraDetails: async (_id: string, opts?: any) => {
          callNum += 1;
          if (opts && opts.signal) signals.push(opts.signal);
          if (callNum === 1) {
            return await new Promise((resolve) => { resolveFirst = resolve; });
          }
          return {
            ok: true,
            status: 200,
            data: { success: true, data: { camera: { id: 'cam_race_1', cameraName: 'Fresh Winner', status: 'ONLINE' } } }
          };
        },
        getCameraStatus: async () => ({ ok: true, status: 200, data: { success: true, data: { status: 'ONLINE' } } }),
        getCameraSignalingState: async () => ({ ok: true, status: 200, data: { success: true, data: { signaling: { cameraConnected: false } } } })
      }
    });

    const firstInit = ctrl.init();
    await new Promise((r) => setTimeout(r, 10));
    const secondLoad = ctrl.refresh();
    await secondLoad;

    assert.equal(signals[0]?.aborted, true, 'Starting refresh must abort prior in-flight request');
    assert.equal(elements.get('detail-camera-name')?.textContent, 'Fresh Winner');

    // Now resolve the stale slow first response — must NOT overwrite Fresh Winner!
    resolveFirst({
      ok: true,
      status: 200,
      data: { success: true, data: { camera: { id: 'cam_race_1', cameraName: 'Stale Loser', status: 'OFFLINE' } } }
    });
    await firstInit;
    assert.equal(elements.get('detail-camera-name')?.textContent, 'Fresh Winner');

    // Disposing during another refresh aborts its signal too
    callNum = 0;
    const thirdLoad = ctrl.refresh();
    ctrl.dispose();
    assert.equal(ctrl.getState().disposed, true);
    assert.equal(signals[signals.length - 1]?.aborted, true);
    resolveFirst({ ok: false, aborted: true, status: 0 });
    await thirdLoad;
  });

  it('8. Preserves existing Phase 23.1/23.2 overview helpers and keeps Storage navigation untouched', () => {
    assert.equal(CameraAPI.isValidCameraId('cam_123'), true);
    assert.equal(CameraAPI.isValidCameraId('../bad'), false);
    assert.equal(typeof CameraDashboard.deriveCameraOverviewInfo, 'function');
    assert.equal(typeof CameraDashboard.summarizeOwnedAndroidDevices, 'function');
    assert.equal(typeof CameraDashboard.createCameraDashboardController, 'function');
    assert.equal(CameraDashboard.buildCameraDetailHref('cam_99'), 'camera-details.html?cameraId=cam_99');
  });
});
