/**
 * ZDEXCLOUD — PHASE 23.11 TEST SUITE
 * CAMERA DASHBOARD SECURITY AND INTEGRATION CERTIFICATION
 *
 * Execution Policy: WRITE-ONLY. ZERO TESTS EXECUTED.
 * Test Execution Status: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
 */

process.env.NODE_ENV ??= 'test';
process.env.DATABASE_URL ??= 'mysql://test:test@localhost:3306/zdexcloud_test';

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { describe, it, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import {
  CameraStatus,
  DeviceStatus,
  UserStatus
} from '@prisma/client';

import { prisma } from '../src/config/database.js';
import { globalErrorHandler } from '../src/middleware/error-handler.js';
import { cameraRoutes } from '../src/routes/camera.js';
import { EntitlementService } from '../src/services/billing/entitlement_service.js';
import { CameraService } from '../src/services/camera_service.js';
import { generateCsrfToken } from '../src/utils/csrf.js';
import { hashSessionToken } from '../src/utils/crypto.js';
import { getCameraDashboardCspHeader } from '../src/utils/security.js';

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
    value: '',
    checked: false,
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    title: '',
    className: '',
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
    dispatch(type: string, ev: any = {}) {
      const eventObj = { preventDefault() {}, target: this, ...ev };
      const arr = listeners.get(type) || [];
      arr.forEach((cb) => cb(eventObj));
      return eventObj;
    },
    click() {
      return this.dispatch('click');
    }
  };
}

function createCertificationDetailDom(search = '?cameraId=cam_owner_1') {
  const elements = new Map<string, ReturnType<typeof createMockElement>>();
  const docListeners = new Map<string, Array<(ev: any) => void>>();
  const winListeners = new Map<string, Array<(ev: any) => void>>();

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
    'detail-open-live-link',
    'btn-logout',
    'btn-drawer-logout',
    'detail-camera-name',
    'detail-camera-ref',
    'detail-lifecycle-badge',
    'detail-availability-badge',
    'detail-host-conn-badge',
    'detail-playback-badge',
    'detail-stale-badge',
    'detail-truth-text',
    'detail-monitoring-bar',
    'detail-monitoring-sync',
    'detail-signaling-scope-note',
    'detail-supplementary-notice',
    'detail-identity-list',
    'detail-device-list',
    'detail-connection-list',
    'detail-config-list',
    'detail-command-list',
    'detail-signaling-list',
    'detail-subscription-list',
    'detail-command-status-badge',
    'detail-command-status-text',
    'btn-detail-start-camera',
    'btn-detail-stop-camera',
    'btn-detail-retry-command',
    'camera-detail-command-modal',
    'detail-settings-section',
    'detail-setting-camera-name',
    'detail-setting-lens',
    'detail-setting-resolution',
    'detail-setting-fps',
    'btn-detail-settings-save',
    'btn-detail-settings-cancel',
    'detail-settings-leave-confirm',
    'detail-settings-leave-text',
    'btn-detail-settings-stay',
    'btn-detail-settings-discard-leave',
    'detail-connection-layers-section',
    'detail-connection-layers-summary',
    'detail-connection-layers-grid',
    'detail-sessions-section',
    'detail-sessions-sync-badge',
    'btn-detail-refresh-sessions',
    'detail-sessions-active-count',
    'detail-sessions-signaling-count',
    'detail-sessions-evaluated-at',
    'detail-sessions-status-filter',
    'detail-sessions-include-inactive',
    'detail-sessions-feedback',
    'detail-sessions-body',
    'detail-sessions-summary-text',
    'detail-sessions-page-indicator',
    'btn-detail-sessions-prev',
    'btn-detail-sessions-next',
    'camera-detail-revoke-session-modal'
  ];

  for (const id of ids) {
    elements.set(id, createMockElement(id));
  }
  elements.get('btn-back-to-cameras')!.setAttribute('href', 'cameras.html');

  const assignedDestinations: string[] = [];
  const mockDoc = {
    hidden: false,
    getElementById(id: string) {
      return elements.get(id) || null;
    },
    addEventListener(type: string, cb: (ev: any) => void) {
      const arr = docListeners.get(type) || [];
      arr.push(cb);
      docListeners.set(type, arr);
    },
    removeEventListener(type: string, cb: (ev: any) => void) {
      const arr = docListeners.get(type) || [];
      docListeners.set(type, arr.filter((fn) => fn !== cb));
    }
  };

  const mockWin = {
    location: {
      pathname: '/pages/camera-details.html',
      search,
      replacedTo: '',
      replace(url: string) { this.replacedTo = url; },
      assign(url: string) { assignedDestinations.push(url); }
    },
    addEventListener(type: string, cb: (ev: any) => void) {
      const arr = winListeners.get(type) || [];
      arr.push(cb);
      winListeners.set(type, arr);
    },
    removeEventListener(type: string, cb: (ev: any) => void) {
      const arr = winListeners.get(type) || [];
      winListeners.set(type, arr.filter((fn) => fn !== cb));
    }
  };

  return { elements, mockDoc, mockWin, assignedDestinations };
}

function installCertificationDbMock(seed: {
  users: Map<string, any>;
  devices: Map<string, any>;
  credentials: Map<string, any>;
  claims: Map<string, any>;
  cameras: Map<string, any>;
  userSessions: Map<string, any>;
  auditEvents: any[];
}) {
  const matches = (row: any, where: any): boolean => {
    if (!where) return true;
    return Object.entries(where).every(([k, v]) => {
      if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
        if ('in' in v && Array.isArray((v as any).in)) return (v as any).in.includes(row[k]);
        if ('gt' in v) return row[k] instanceof Date && row[k].getTime() > ((v as any).gt as Date).getTime();
        return true;
      }
      if (v instanceof Date) return row[k] instanceof Date && row[k].getTime() === v.getTime();
      return row[k] === v;
    });
  };

  const makeDel = (map: Map<string, any>, prefix: string) => ({
    findUnique: async ({ where }: any) => {
      for (const item of map.values()) {
        if (matches(item, where)) return { ...item };
      }
      return null;
    },
    findFirst: async ({ where }: any) => {
      for (const item of map.values()) {
        if (matches(item, where)) return { ...item };
      }
      return null;
    },
    findMany: async ({ where }: any = {}) =>
      Array.from(map.values()).filter((i) => matches(i, where)).map((i) => ({ ...i })),
    count: async ({ where }: any = {}) =>
      Array.from(map.values()).filter((i) => matches(i, where)).length,
    create: async ({ data }: any) => {
      const id = data.id || `${prefix}_${map.size + 1}`;
      const rec = { id, ...data, createdAt: new Date(), updatedAt: new Date() };
      map.set(id, rec);
      return { ...rec };
    },
    update: async ({ where, data }: any) => {
      const existing = map.get(where.id);
      if (!existing) throw new Error(`Missing ${where.id}`);
      const updated = { ...existing, ...data, updatedAt: new Date() };
      map.set(where.id, updated);
      return { ...updated };
    }
  });

  const camDel = makeDel(seed.cameras, 'cam');
  const usrDel = makeDel(seed.users, 'usr');
  const devDel = makeDel(seed.devices, 'dev');
  const credDel = makeDel(seed.credentials, 'cred');
  const claimDel = makeDel(seed.claims, 'claim');
  const sessDel = makeDel(seed.userSessions, 'us');
  const endpoints = new Map<string, any>();
  const epDel = makeDel(endpoints, 'ep');
  const auditDel = {
    create: async ({ data }: any) => {
      const rec = { id: `aud_${seed.auditEvents.length + 1}`, ...data };
      seed.auditEvents.push(rec);
      return { ...rec };
    }
  };
  const subDel = { findFirst: async () => null, create: async ({ data }: any) => data };

  const txProxy: any = {
    $queryRaw: async () => [{ id: 'locked' }],
    $executeRawUnsafe: async () => 1,
    cameraInstance: camDel,
    cameraEndpoint: epDel,
    accountProductSubscription: subDel,
    cameraSubscription: subDel,
    cameraAccessAuditEvent: auditDel
  };

  mock.method(prisma as any, '$transaction', async (fn: any) => fn(txProxy));
  mock.method(prisma as any, '$queryRaw', async () => [{ id: 'locked' }]);
  mock.method(prisma.user as any, 'findUnique', usrDel.findUnique);
  mock.method(prisma.device as any, 'findUnique', devDel.findUnique);
  mock.method(prisma.deviceAuthCredential as any, 'findFirst', credDel.findFirst);
  mock.method(prisma.deviceInstallationClaim as any, 'findMany', claimDel.findMany);
  mock.method(prisma.userSession as any, 'findFirst', sessDel.findFirst);
  mock.method(prisma.cameraInstance as any, 'findUnique', camDel.findUnique);
  mock.method(prisma.cameraInstance as any, 'findMany', camDel.findMany);
  mock.method(prisma.cameraInstance as any, 'count', camDel.count);
  mock.method(prisma.cameraInstance as any, 'create', camDel.create);
  mock.method(prisma.cameraInstance as any, 'update', camDel.update);
  mock.method(prisma.cameraAccessAuditEvent as any, 'create', auditDel.create);
}

describe('Phase 23.11 — Camera Dashboard Security & Integration Certification [NOT RUN — DEFERRED TO PHASE 28]', () => {
  afterEach(() => {
    mock.restoreAll();
    EntitlementService.clearTestUserPlans?.();
  });

  it('1. Enforces cookie+CSRF protection, blocks device-runtime tokens, prevents cross-tenant IDOR, and blocks V1 audio registration bypass', async () => {
    const now = new Date();
    const aliceRawTok = 'sess_alice_cert_2311';
    const aliceHash = hashSessionToken(aliceRawTok);
    const aliceCsrf = generateCsrfToken({ id: 'us_alice', tokenHash: aliceHash });
    const deviceRawTok = 'dst_dev1_runtime_cert';
    const deviceHash = hashSessionToken(deviceRawTok);

    const cameras = new Map<string, any>([
      [
        'cam_bob_1',
        {
          id: 'cam_bob_1',
          userId: 'usr_bob',
          deviceId: null,
          cameraName: 'Bob Private Cam',
          status: CameraStatus.OFFLINE,
          resolution: '720p',
          fps: 20,
          audioEnabled: false,
          lensFacing: 'BACK',
          metadata: {},
          createdAt: now,
          updatedAt: now
        }
      ]
    ]);
    const userSessions = new Map<string, any>([
      ['us_alice', { id: 'us_alice', userId: 'usr_alice', tokenHash: aliceHash, isRevoked: false, expiresAt: new Date(now.getTime() + 3600_000) }],
      ['us_dev_dst', { id: 'us_dev_dst', userId: 'usr_alice', tokenHash: deviceHash, isRevoked: false, expiresAt: new Date(now.getTime() + 3600_000) }]
    ]);

    installCertificationDbMock({
      users: new Map([
        ['usr_alice', { id: 'usr_alice', status: UserStatus.ACTIVE, emailVerified: true, email: 'alice@test.local' }],
        ['usr_bob', { id: 'usr_bob', status: UserStatus.ACTIVE, emailVerified: true, email: 'bob@test.local' }]
      ]),
      devices: new Map(),
      credentials: new Map(),
      claims: new Map(),
      cameras,
      userSessions,
      auditEvents: []
    });
    EntitlementService.setTestUserPlan('usr_alice', 'CAMERA_PRO');

    const app = Fastify({ logger: false });
    await app.register(cookie);
    app.setErrorHandler(globalErrorHandler);
    await app.register(cameraRoutes, { prefix: '/api/v1' });

    // Unauthenticated POST fails 401
    const unauth = await app.inject({
      method: 'POST',
      url: '/api/v1/cameras',
      payload: { cameraName: 'NoAuthCam' }
    });
    assert.equal(unauth.statusCode, 401);

    // Cookie-authenticated mutation without x-zdex-csrf-token fails 403
    const missingCsrf = await app.inject({
      method: 'POST',
      url: '/api/v1/cameras',
      headers: { cookie: `__Host-zdex_session=${aliceRawTok}` },
      payload: { cameraName: 'CsrfMissingCam' }
    });
    assert.equal(missingCsrf.statusCode, 403);

    // Device runtime dst_ token cannot access customer management routes (403)
    const dstBlocked = await app.inject({
      method: 'GET',
      url: '/api/v1/cameras',
      headers: { authorization: `Bearer ${deviceRawTok}` }
    });
    assert.equal(dstBlocked.statusCode, 403);

    // Cross-tenant GET on Bob's camera fails closed with 404 anti-enumeration
    const crossTenant = await app.inject({
      method: 'GET',
      url: '/api/v1/cameras/cam_bob_1',
      headers: { cookie: `__Host-zdex_session=${aliceRawTok}` }
    });
    assert.equal(crossTenant.statusCode, 404);

    // V1 audio bypass via POST /cameras { audioEnabled: true } fails closed with 400 ValidationError
    const audioBypass = await app.inject({
      method: 'POST',
      url: '/api/v1/cameras',
      headers: {
        cookie: `__Host-zdex_session=${aliceRawTok}`,
        'x-zdex-csrf-token': aliceCsrf
      },
      payload: { cameraName: 'AudioBypassCam', audioEnabled: true }
    });
    assert.equal(audioBypass.statusCode, 400);

    // Valid registration persists audioEnabled=false explicitly
    const validCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/cameras',
      headers: {
        cookie: `__Host-zdex_session=${aliceRawTok}`,
        'x-zdex-csrf-token': aliceCsrf
      },
      payload: { cameraName: 'SafeAliceCam', resolution: '720p', fps: 20 }
    });
    assert.equal(validCreate.statusCode, 201);
    const createdBody = validCreate.json();
    assert.equal(createdBody.data.camera.audioEnabled, false);
  });

  it('2. auth.js preserves authoritative backend 404 JSON without cross-origin fallback or mutation replay on prod hosts', async () => {
    const authCode = fs.readFileSync(path.join(JS_DIR, 'auth.js'), 'utf8');
    const fetchCalls: Array<{ url: string; method: string }> = [];

    const mockFetch = async (url: string, init: any) => {
      fetchCalls.push({ url, method: init.method || 'GET' });
      return {
        ok: false,
        status: 404,
        async json() {
          return {
            success: false,
            error: {
              code: 'NOT_FOUND',
              message: 'Camera instance not found'
            }
          };
        }
      };
    };

    const winObj: any = {
      location: {
        hostname: 'app.zdexcloud.com',
        protocol: 'https:',
        pathname: '/pages/camera-details.html',
        search: '?cameraId=cam_missing'
      },
      dispatchEvent() {},
      addEventListener() {}
    };

    const sandbox: any = {
      window: winObj,
      document: { getElementById: () => null },
      fetch: mockFetch,
      CustomEvent: class CustomEvent {
        type: string;
        detail: any;
        constructor(t: string, d?: any) { this.type = t; this.detail = d?.detail; }
      },
      URL,
      URLSearchParams
    };
    winObj.window = winObj;
    vm.createContext(sandbox);
    vm.runInContext(authCode, sandbox);

    const getRes = await winObj.AuthService.apiRequest('/cameras/cam_missing', 'GET');
    assert.equal(getRes.ok, false);
    assert.equal(getRes.status, 404);
    assert.equal(getRes.data?.error?.code, 'NOT_FOUND');
    assert.equal(fetchCalls.length, 1, 'Authoritative JSON 404 must not fallback-retry to localhost or other origins');
    assert.equal(fetchCalls[0].url, 'https://api.zdexcloud.com/api/v1/cameras/cam_missing');

    fetchCalls.length = 0;
    const delRes = await winObj.AuthService.apiRequest('/cameras/cam_missing', 'DELETE');
    assert.equal(delRes.status, 404);
    assert.equal(fetchCalls.length, 1, 'State-changing DELETE returning 404 must never be replayed across fallback URLs');
  });

  it('3. CameraAPI.registerCamera forwards AbortSignal and CameraDetails sanitizes dirty-navigation href targets', async () => {
    const ac = new AbortController();
    ac.abort();
    const abortedReg = await CameraAPI.registerCamera({ cameraName: 'TestCam' }, { signal: ac.signal });
    assert.equal(abortedReg.ok, false);
    assert.equal(abortedReg.aborted, true);

    const { elements, mockDoc, mockWin, assignedDestinations } = createCertificationDetailDom('?cameraId=cam_owner_1');
    const mockReq = async (ep: string, method: string) => {
      if (ep === '/cameras/cam_owner_1' && method === 'GET') {
        return {
          ok: true,
          status: 200,
          data: {
            success: true,
            data: {
              camera: {
                id: 'cam_owner_1',
                cameraName: 'Front Porch',
                status: 'ONLINE',
                resolution: '720p',
                fps: 20,
                audioEnabled: false,
                lensFacing: 'BACK',
                lastSeenAt: new Date().toISOString()
              }
            }
          }
        };
      }
      if (ep === '/cameras/cam_owner_1/status') {
        return { ok: true, status: 200, data: { success: true, data: { cameraId: 'cam_owner_1', status: 'ONLINE', isHeartbeatStale: false } } };
      }
      if (ep === '/cameras/cam_owner_1/signaling') {
        return { ok: true, status: 200, data: { success: true, data: { signaling: { cameraConnected: true, activeViewerConnections: 0, maxViewersPerCamera: 5 } } } };
      }
      if (ep.startsWith('/cameras/cam_owner_1/sessions')) {
        return { ok: true, status: 200, data: { success: true, data: { sessions: [], totalCount: 0, activeSessionCount: 0, signalingConnectedCount: 0, hasMore: false } } };
      }
      return { ok: false, status: 404, data: { success: false, error: { code: 'NOT_FOUND', message: 'Not found' } } };
    };

    const ctrl = CameraDetails.createCameraDetailsController({
      document: mockDoc,
      window: mockWin,
      search: '?cameraId=cam_owner_1',
      skipAuthRedirect: true,
      requestApi: mockReq,
      AuthService: { initSession: async () => ({ authenticated: true, user: { id: 'usr_alice' } }) },
      CameraAPI,
      CameraDashboard
    });

    await ctrl.init();
    ctrl.setSettingsDraftField('cameraName', 'Modified Local Name');
    ctrl.attemptNavigate({ preventDefault() {} }, 'javascript:alert(1)');
    assert.equal(ctrl.getState().settingsState.pendingLeaveHref, 'cameras.html');

    elements.get('btn-detail-settings-discard-leave')!.click();
    assert.deepEqual(assignedDestinations, ['cameras.html']);

    ctrl.dispose();
  });

  it('4. Strict CSP, zero dangerous execution sinks, zero Web Storage secrets, and source hygiene hold across Camera assets', () => {
    const prodCsp = getCameraDashboardCspHeader({ allowLocalDev: false });
    assert.equal(prodCsp.includes("script-src 'self'"), true);
    assert.equal(prodCsp.includes("frame-ancestors 'none'"), true);
    assert.equal(prodCsp.includes("object-src 'none'"), true);
    assert.equal(prodCsp.includes('localhost:4000'), false, 'Production Camera CSP must not whitelist localhost');

    const cameraAssets = [
      path.join(PAGES_DIR, 'cameras.html'),
      path.join(PAGES_DIR, 'camera-details.html'),
      path.join(JS_DIR, 'camera-api.js'),
      path.join(JS_DIR, 'camera-dashboard.js'),
      path.join(JS_DIR, 'camera-details.js'),
      path.join(JS_DIR, 'camera-signaling-client.js'),
      path.join(JS_DIR, 'camera-webrtc-receiver.js'),
      path.join(JS_DIR, 'camera-receiver-mount.js'),
      path.join(CSS_DIR, 'camera-dashboard.css')
    ];

    for (const filePath of cameraAssets) {
      const raw = fs.readFileSync(filePath, 'utf8');
      const codeOnly = filePath.endsWith('.js')
        ? raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
        : raw;
      assert.equal(/\beval\s*\(|\bnew\s+Function\b|document\.write\s*\(|insertAdjacentHTML\b/.test(codeOnly), false, `${filePath} contains forbidden execution/DOM sink`);
      assert.equal(/\blocalStorage\b|\bsessionStorage\b/.test(codeOnly), false, `${filePath} must never use Web Storage`);
      assert.equal(/\u2014/.test(raw), false, `${filePath} must have zero em-dashes`);
      assert.equal(/[\u2190-\u21FF]/.test(raw), false, `${filePath} must have zero unicode arrows`);
      if (filePath.endsWith('.html')) {
        assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(raw), false, `${filePath} must have zero inline scripts`);
        assert.equal(/\son[a-z]+\s*=/i.test(raw), false, `${filePath} must have zero inline event attributes`);
      }
    }
  });
});
