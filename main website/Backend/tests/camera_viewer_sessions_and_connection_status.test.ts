/**
 * ZDEXCLOUD — PHASE 23.9 TEST SUITE
 * VIEWER SESSIONS AND CONNECTION STATUS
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
import { describe, it, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import {
  CameraAuditEventType,
  CameraStatus,
  CameraStreamSessionStatus,
  DeviceStatus,
  UserStatus
} from '@prisma/client';

import { prisma } from '../src/config/database.js';
import { globalErrorHandler } from '../src/middleware/error-handler.js';
import { cameraRoutes } from '../src/routes/camera.js';
import { NotFoundError } from '../src/errors/app-error.js';
import { EntitlementService } from '../src/services/billing/entitlement_service.js';
import { CameraService } from '../src/services/camera_service.js';
import { defaultCameraSignalingService } from '../src/services/camera_signaling_service.js';
import { hashSessionToken } from '../src/utils/crypto.js';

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
      const eventObj = { preventDefault: () => {}, target: this, ...ev };
      const arr = listeners.get(type) || [];
      arr.forEach((cb) => cb(eventObj));
      return eventObj;
    },
    click() {
      return this.dispatch('click');
    }
  };
}

function createDetailSessionsDom(search = '?cameraId=cam_alpha_1') {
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
    'camera-detail-revoke-session-modal',
    'detail-revoke-session-camera',
    'detail-revoke-session-ref',
    'detail-revoke-session-state',
    'detail-revoke-session-expires',
    'detail-revoke-reason-input',
    'detail-revoke-session-error',
    'btn-detail-revoke-confirm',
    'btn-detail-revoke-cancel',
    'btn-detail-revoke-close'
  ];

  for (const id of ids) {
    elements.set(id, createMockElement(id));
  }
  elements.get('btn-back-to-cameras')!.setAttribute('href', 'cameras.html');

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
    listenerCount(type: string) {
      return (winListeners.get(type) || []).length;
    },
    trigger(type: string, ev: any = {}) {
      const eventObj = { preventDefault() {}, ...ev };
      const arr = winListeners.get(type) || [];
      arr.forEach((cb) => cb(eventObj));
    }
  };

  return { elements, mockDoc, mockWin };
}

function installSessionsDbMock(seed: {
  users: Map<string, any>;
  devices: Map<string, any>;
  credentials: Map<string, any>;
  claims: Map<string, any>;
  cameras: Map<string, any>;
  sessions: Map<string, any>;
  userSessions?: Map<string, any>;
  auditEvents: any[];
  rowLocks: number[];
}) {
  const matches = (row: any, where: any): boolean => {
    if (!where) return true;
    return Object.entries(where).every(([k, v]) => {
      if (k === 'AND' && Array.isArray(v)) {
        return v.every((clause) => matches(row, clause));
      }
      if (k === 'OR' && Array.isArray(v)) {
        return v.some((clause) => matches(row, clause));
      }
      if (k === 'cameraInstance' && v && typeof v === 'object') {
        const cam = seed.cameras.get(row.cameraInstanceId);
        return cam ? matches(cam, v) : false;
      }
      if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
        if ('in' in v && Array.isArray((v as any).in)) return (v as any).in.includes(row[k]);
        if ('gt' in v) return row[k] instanceof Date && row[k].getTime() > ((v as any).gt as Date).getTime();
        return true;
      }
      if (v instanceof Date) return row[k] instanceof Date && row[k].getTime() === v.getTime();
      return row[k] === v;
    });
  };

  const makeDelegate = (map: Map<string, any>) => ({
    findUnique: async ({ where, include }: any) => {
      for (const item of map.values()) {
        if (matches(item, where)) {
          const clone = { ...item };
          if (map === seed.sessions && include?.cameraInstance) {
            clone.cameraInstance = seed.cameras.get(clone.cameraInstanceId)
              ? { ...seed.cameras.get(clone.cameraInstanceId) }
              : null;
          }
          if (map === seed.cameras && clone.deviceId && seed.devices.has(clone.deviceId)) {
            const dev = { ...seed.devices.get(clone.deviceId) };
            dev.credential = Array.from(seed.credentials.values()).find((c) => c.deviceId === dev.id) || null;
            dev.connections = [];
            clone.device = dev;
            clone.endpoints = [];
            clone.subscription = null;
          }
          return clone;
        }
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
      Array.from(map.values())
        .filter((i) => matches(i, where))
        .map((i) => {
          const clone = { ...i };
          if (map === seed.sessions) {
            const cam = seed.cameras.get(clone.cameraInstanceId);
            clone.cameraInstance = cam ? { id: cam.id, cameraName: cam.cameraName, status: cam.status } : null;
          }
          return clone;
        }),
    count: async ({ where }: any = {}) =>
      Array.from(map.values()).filter((i) => matches(i, where)).length,
    update: async ({ where, data }: any) => {
      const existing = map.get(where.id);
      if (!existing) throw new Error(`Missing record ${where.id}`);
      const updated = { ...existing, ...data, updatedAt: new Date() };
      map.set(where.id, updated);
      return { ...updated };
    },
    updateMany: async ({ where, data }: any) => {
      let count = 0;
      for (const [id, item] of map.entries()) {
        if (matches(item, where)) {
          map.set(id, { ...item, ...data, updatedAt: new Date() });
          count += 1;
        }
      }
      return { count };
    }
  });

  const camDel = makeDelegate(seed.cameras);
  const sessDel = makeDelegate(seed.sessions);
  const usrDel = makeDelegate(seed.users);
  const claimDel = makeDelegate(seed.claims);
  const userSessDel = makeDelegate(seed.userSessions || new Map());
  const auditDel = {
    create: async ({ data }: any) => {
      const rec = { id: `aud_${seed.auditEvents.length + 1}`, ...data };
      seed.auditEvents.push(rec);
      return { ...rec };
    }
  };

  const txProxy: any = {
    $queryRaw: async () => { seed.rowLocks.push(Date.now()); return [{ id: 'locked' }]; },
    cameraStreamSession: sessDel,
    cameraInstance: camDel,
    cameraAccessAuditEvent: auditDel
  };

  mock.method(prisma as any, '$transaction', async (fn: any) => fn(txProxy));
  mock.method(prisma as any, '$queryRaw', async () => [{ id: 'locked' }]);
  mock.method(prisma.user as any, 'findUnique', usrDel.findUnique);
  mock.method(prisma.cameraInstance as any, 'findUnique', camDel.findUnique);
  mock.method(prisma.cameraStreamSession as any, 'findUnique', sessDel.findUnique);
  mock.method(prisma.cameraStreamSession as any, 'findMany', sessDel.findMany);
  mock.method(prisma.cameraStreamSession as any, 'count', sessDel.count);
  mock.method(prisma.cameraStreamSession as any, 'update', sessDel.update);
  mock.method(prisma.cameraStreamSession as any, 'updateMany', sessDel.updateMany);
  mock.method(prisma.deviceInstallationClaim as any, 'findMany', claimDel.findMany);
  mock.method(prisma.userSession as any, 'findFirst', userSessDel.findFirst);
  mock.method(prisma.cameraAccessAuditEvent as any, 'create', auditDel.create);
}

describe('Phase 23.9 — Viewer Sessions and Connection Status [NOT RUN — DEFERRED TO PHASE 28]', () => {
  afterEach(() => {
    mock.restoreAll();
    EntitlementService.clearTestUserPlans?.();
  });

  it('1. Enforces session ownership, camera-to-session binding, row-locked revocation isolation, idempotent history, and secret redaction', async () => {
    const now = new Date();
    const cameras = new Map<string, any>([
      ['cam_alpha_1', { id: 'cam_alpha_1', userId: 'usr_alpha', deviceId: 'dev_shared', cameraName: 'Alpha Porch', status: CameraStatus.STREAMING }],
      ['cam_alpha_2', { id: 'cam_alpha_2', userId: 'usr_alpha', deviceId: 'dev_shared', cameraName: 'Alpha Garage', status: CameraStatus.STREAMING }],
      ['cam_beta_1', { id: 'cam_beta_1', userId: 'usr_beta', deviceId: 'dev_beta', cameraName: 'Beta Vault', status: CameraStatus.ONLINE }]
    ]);
    const sessions = new Map<string, any>([
      [
        'cses_alpha_v1',
        {
          id: 'cses_alpha_v1',
          cameraInstanceId: 'cam_alpha_1',
          viewerUserId: 'usr_alpha',
          sessionTokenHash: 'secret_hash_v1',
          status: CameraStreamSessionStatus.ACTIVE,
          transportType: 'P2P',
          protocol: 'WEBRTC',
          startedAt: now,
          endedAt: null,
          expiresAt: new Date(now.getTime() + 600_000),
          durationSeconds: 0,
          terminationReason: null,
          metadata: { secretTurn: 'never_expose', signalingUrl: 'wss://internal' },
          createdAt: now,
          updatedAt: now
        }
      ],
      [
        'cses_alpha_v2',
        {
          id: 'cses_alpha_v2',
          cameraInstanceId: 'cam_alpha_1',
          viewerUserId: 'usr_alpha',
          sessionTokenHash: 'secret_hash_v2',
          status: CameraStreamSessionStatus.ACTIVE,
          transportType: 'TURN_RELAY',
          protocol: 'WEBRTC',
          startedAt: now,
          endedAt: null,
          expiresAt: new Date(now.getTime() + 600_000),
          durationSeconds: 0,
          terminationReason: null,
          createdAt: now,
          updatedAt: now
        }
      ],
      [
        'cses_alpha_cam2',
        {
          id: 'cses_alpha_cam2',
          cameraInstanceId: 'cam_alpha_2',
          viewerUserId: 'usr_alpha',
          sessionTokenHash: 'secret_hash_cam2',
          status: CameraStreamSessionStatus.ACTIVE,
          transportType: 'P2P',
          protocol: 'WEBRTC',
          startedAt: now,
          endedAt: null,
          expiresAt: new Date(now.getTime() + 600_000),
          durationSeconds: 0,
          terminationReason: null,
          createdAt: now,
          updatedAt: now
        }
      ],
      [
        'cses_beta_1',
        {
          id: 'cses_beta_1',
          cameraInstanceId: 'cam_beta_1',
          viewerUserId: 'usr_beta',
          sessionTokenHash: 'secret_hash_beta',
          status: CameraStreamSessionStatus.ACTIVE,
          transportType: 'P2P',
          protocol: 'WEBRTC',
          startedAt: now,
          endedAt: null,
          expiresAt: new Date(now.getTime() + 600_000),
          durationSeconds: 0,
          terminationReason: null,
          createdAt: now,
          updatedAt: now
        }
      ]
    ]);
    const revokedSockets: string[] = [];
    const notifyMock = mock.method(defaultCameraSignalingService, 'notifySessionRevoked', (sid: string) => {
      revokedSockets.push(sid);
    });
    const runtimeMock = mock.method(defaultCameraSignalingService, 'getViewerSessionRuntimeState', (sid: string) => ({
      signalingConnected: sid === 'cses_alpha_v1',
      connectedAt: sid === 'cses_alpha_v1' ? now.toISOString() : null,
      lastHeartbeatAt: sid === 'cses_alpha_v1' ? now.toISOString() : null
    }));

    const auditEvents: any[] = [];
    const rowLocks: number[] = [];
    installSessionsDbMock({
      users: new Map([['usr_alpha', { id: 'usr_alpha', status: UserStatus.ACTIVE }]]),
      devices: new Map(),
      credentials: new Map(),
      claims: new Map(),
      cameras,
      sessions,
      auditEvents,
      rowLocks
    });

    try {
      // Cross-tenant & wrong-camera association must fail closed with 404 NotFoundError
      await assert.rejects(
        () => CameraService.revokeViewingSession('usr_alpha', 'cses_beta_1', 'OWNER', { expectedCameraId: 'cam_beta_1' }),
        (e: any) => e instanceof NotFoundError
      );
      await assert.rejects(
        () => CameraService.revokeViewingSession('usr_alpha', 'cses_alpha_cam2', 'OWNER', { expectedCameraId: 'cam_alpha_1' }),
        (e: any) => e instanceof NotFoundError
      );

      // List projections omit secret fields & separate local-process signaling from DB active status
      const list = await CameraService.listViewingSessions('usr_alpha', { cameraId: 'cam_alpha_1', includeInactive: true });
      assert.equal(list.sessions.length, 2);
      assert.equal(list.sessions[0].signalingScope, 'LOCAL_PROCESS');
      assert.equal(list.sessions[0].mediaPlaybackVerified, false);
      assert.equal(list.sessions[1].lastActivityAt, null, 'Must never substitute updatedAt when no live WS heartbeat exists');
      const serializedList = JSON.stringify(list);
      assert.equal(serializedList.includes('secret_hash'), false);
      assert.equal(serializedList.includes('secretTurn'), false);
      assert.equal(serializedList.includes('signalingUrl'), false);

      // Revoking Viewer 1 closes ONLY cses_alpha_v1, leaving Viewer 2 & sibling Camera 2 untouched
      const rev1 = await CameraService.revokeViewingSession('usr_alpha', 'cses_alpha_v1', 'OWNER_STOP', {
        expectedCameraId: 'cam_alpha_1'
      });
      assert.equal(rowLocks.length >= 1, true);
      assert.equal(rev1.status, CameraStreamSessionStatus.REVOKED);
      assert.equal(rev1.alreadyRevoked, false);
      assert.deepEqual(revokedSockets, ['cses_alpha_v1']);
      assert.equal(sessions.get('cses_alpha_v2').status, CameraStreamSessionStatus.ACTIVE);
      assert.equal(sessions.get('cses_alpha_cam2').status, CameraStreamSessionStatus.ACTIVE);
      assert.equal(cameras.get('cam_alpha_1').status, CameraStatus.STREAMING, 'Sibling active session keeps camera STREAMING');
      assert.equal(cameras.get('cam_alpha_2').status, CameraStatus.STREAMING);

      // Idempotent repeat revocation reports alreadyRevoked without duplicating ENDED transitions
      const revRepeat = await CameraService.revokeViewingSession('usr_alpha', 'cses_alpha_v1', 'OWNER_STOP', {
        expectedCameraId: 'cam_alpha_1'
      });
      assert.equal(revRepeat.alreadyRevoked, true);
      assert.equal(revRepeat.status, CameraStreamSessionStatus.REVOKED);
    } finally {
      notifyMock.mock.restore();
      runtimeMock.mock.restore();
    }
  });

  it('2. Fastify session routes validate IDs, enforce 401/404 ownership, and handle per-session revocation', async () => {
    const now = new Date();
    const rawToken = 'sess_tok_239';
    const tokenHash = hashSessionToken(rawToken);
    const cameras = new Map<string, any>([
      ['cam_alpha_1', { id: 'cam_alpha_1', userId: 'usr_alpha', deviceId: 'dev_a', cameraName: 'Side Entry', status: CameraStatus.ONLINE }]
    ]);
    const sessions = new Map<string, any>([
      [
        'cses_route_1',
        {
          id: 'cses_route_1',
          cameraInstanceId: 'cam_alpha_1',
          viewerUserId: 'usr_alpha',
          status: CameraStreamSessionStatus.ACTIVE,
          transportType: 'P2P',
          protocol: 'WEBRTC',
          startedAt: now,
          endedAt: null,
          expiresAt: new Date(now.getTime() + 600_000),
          durationSeconds: 0,
          terminationReason: null,
          createdAt: now,
          updatedAt: now
        }
      ]
    ]);
    installSessionsDbMock({
      users: new Map([['usr_alpha', { id: 'usr_alpha', status: UserStatus.ACTIVE, emailVerified: true }]]),
      devices: new Map(),
      credentials: new Map(),
      claims: new Map(),
      cameras,
      sessions,
      userSessions: new Map([
        ['us_1', { id: 'us_1', userId: 'usr_alpha', tokenHash, isRevoked: false, expiresAt: new Date(now.getTime() + 3600_000) }]
      ]),
      auditEvents: [],
      rowLocks: []
    });
    const notifyMock = mock.method(defaultCameraSignalingService, 'notifySessionRevoked', () => {});

    const app = Fastify({ logger: false });
    app.setErrorHandler(globalErrorHandler);
    await app.register(cameraRoutes, { prefix: '/api/v1' });

    try {
      const unauth = await app.inject({ method: 'GET', url: '/api/v1/cameras/cam_alpha_1/sessions' });
      assert.equal(unauth.statusCode, 401);

      const badRevokeId = await app.inject({
        method: 'POST',
        url: '/api/v1/cameras/cam_alpha_1/sessions/bad$id!/revoke',
        headers: { authorization: `Bearer ${rawToken}` },
        payload: {}
      });
      assert.equal(badRevokeId.statusCode, 400);

      const okRevoke = await app.inject({
        method: 'POST',
        url: '/api/v1/cameras/cam_alpha_1/sessions/cses_route_1/revoke',
        headers: { authorization: `Bearer ${rawToken}` },
        payload: { reason: 'REVOKED_BY_OWNER' }
      });
      assert.equal(okRevoke.statusCode, 200);
      assert.equal(okRevoke.json().data.status, 'REVOKED');
      assert.equal(okRevoke.json().data.cameraId, 'cam_alpha_1');
    } finally {
      notifyMock.mock.restore();
      await app.close();
    }
  });

  it('3. Connection layers and session rows preserve LOCAL_PROCESS, UNVERIFIED_OFF_INSTANCE, no updatedAt substitution, and non-inferred playback', () => {
    const mon = CameraDashboard.deriveCameraMonitoringSummary(
      {
        id: 'cam_1',
        deviceId: 'dev_1',
        status: 'STREAMING',
        lastSeenAt: null,
        updatedAt: '2026-12-03T18:00:00.000Z',
        device: { id: 'dev_1', status: 'ONLINE', isCredentialRevoked: false, lastSeenAt: '2026-12-03T18:00:00.000Z' },
        signaling: { cameraConnected: false, scope: 'LOCAL_PROCESS', activeViewerConnections: 0, maxViewersPerCamera: 5 },
        monitoring: { heartbeatStatus: 'MISSING', signalingScope: 'LOCAL_PROCESS', signalingAvailabilityState: 'UNVERIFIED_OFF_INSTANCE' }
      },
      { activeStream: null, activeCameraId: null, streamState: 'IDLE', framesRendered: false }
    );

    const layers = CameraDetails.deriveCameraConnectionLayersPresentation(
      { monitoring: mon },
      { loading: false, evaluatedAt: '2026-12-03T18:00:00.000Z', activeSessionCount: 1, signalingConnectedCount: 0, errorMessage: '' }
    );

    assert.equal(layers.length, 6);
    assert.equal(layers[1].label, 'Missing / Unverified');
    assert.equal(layers[3].detail.includes('LOCAL_PROCESS') || layers[3].detail.includes('another replica'), true);
    assert.equal(layers[4].label, '1 Active Auth / 0 Local WS');
    assert.equal(layers[5].label, 'Not Playing');

    const rowNoActivity = CameraDetails.deriveDetailSessionRowView(
      {
        sessionId: 'cses_row_123456',
        sessionRef: 'cses_r...3456',
        dbStatus: 'ACTIVE',
        effectiveState: 'PENDING_OR_DISCONNECTED',
        signalingConnected: false,
        signalingAvailabilityState: 'UNVERIFIED_OFF_INSTANCE',
        createdAt: '2026-12-03T17:50:00.000Z',
        updatedAt: '2026-12-03T17:59:00.000Z',
        expiresAt: '2026-12-03T18:05:00.000Z',
        lastActivityAt: null,
        isRevocable: true
      },
      CameraDashboard
    );
    assert.equal(rowNoActivity.activityText, 'Not reported (Inactive)');
    assert.equal(rowNoActivity.signalingText.includes('UNVERIFIED_OFF_INSTANCE'), true);
    assert.equal(rowNoActivity.canRevoke, true);
  });

  it('4. Detail page controller loads camera sessions, prevents duplicate revocation, discards slow reads after revoke & camera switch, and disposes cleanly', async () => {
    const { elements, mockDoc, mockWin } = createDetailSessionsDom('?cameraId=cam_alpha_1');
    let revokeCalls = 0;
    let resolveRevoke!: (v: any) => void;
    let resolveSlowRead!: (v: any) => void;
    let sessFetchCount = 0;
    let revokedOnServer = false;

    const mockReq = async (ep: string, method: string) => {
      if (ep === '/cameras/cam_alpha_1' && method === 'GET') {
        return {
          ok: true,
          status: 200,
          data: {
            success: true,
            data: {
              camera: {
                id: 'cam_alpha_1',
                deviceId: 'dev_shared',
                cameraName: 'Alpha Porch',
                status: 'ONLINE',
                resolution: '720p',
                fps: 30,
                lensFacing: 'BACK',
                lastSeenAt: new Date().toISOString(),
                device: { id: 'dev_shared', deviceName: 'Pixel Shared', isCredentialRevoked: false, isEligibleForCamera: true }
              }
            }
          }
        };
      }
      if (ep === '/cameras/cam_alpha_1/status' && method === 'GET') {
        return { ok: true, status: 200, data: { success: true, data: { cameraId: 'cam_alpha_1', status: 'ONLINE', isHeartbeatStale: false } } };
      }
      if (ep === '/cameras/cam_alpha_1/signaling' && method === 'GET') {
        return { ok: true, status: 200, data: { success: true, data: { signaling: { cameraConnected: true, activeViewerConnections: revokedOnServer ? 0 : 1, maxViewersPerCamera: 5 } } } };
      }
      if (ep.startsWith('/cameras/cam_alpha_1/sessions') && method === 'GET') {
        sessFetchCount += 1;
        if (sessFetchCount === 2) {
          return new Promise((resolve) => { resolveSlowRead = resolve; });
        }
        return {
          ok: true,
          status: 200,
          data: {
            success: true,
            data: {
              sessions: revokedOnServer
                ? []
                : [
                    {
                      sessionId: 'cses_v1_target',
                      sessionRef: 'cses_v...rget',
                      cameraId: 'cam_alpha_1',
                      dbStatus: 'ACTIVE',
                      effectiveState: 'ACTIVE_SIGNALING_CONNECTED',
                      signalingConnected: true,
                      signalingLastHeartbeatAt: new Date().toISOString(),
                      transportType: 'P2P',
                      protocol: 'WEBRTC',
                      createdAt: new Date().toISOString(),
                      expiresAt: new Date(Date.now() + 600_000).toISOString(),
                      isRevocable: true
                    }
                  ],
              totalCount: revokedOnServer ? 0 : 1,
              activeSessionCount: revokedOnServer ? 0 : 1,
              signalingConnectedCount: revokedOnServer ? 0 : 1,
              hasMore: false,
              evaluatedAt: new Date().toISOString()
            }
          }
        };
      }
      if (ep === '/cameras/cam_alpha_1/sessions/cses_v1_target/revoke' && method === 'POST') {
        revokeCalls += 1;
        return new Promise((resolve) => { resolveRevoke = resolve; });
      }
      return { ok: false, status: 404, data: { success: false, error: { code: 'NOT_FOUND', message: 'Not found' } } };
    };

    const ctrl = CameraDetails.createCameraDetailsController({
      document: mockDoc,
      window: mockWin,
      search: '?cameraId=cam_alpha_1',
      skipAuthRedirect: true,
      requestApi: mockReq,
      AuthService: { initSession: async () => ({ authenticated: true, user: { id: 'usr_alpha' } }) },
      CameraAPI,
      CameraDashboard
    });

    await ctrl.init();
    assert.equal(elements.get('detail-sessions-active-count')?.textContent, '1');
    assert.equal(elements.get('detail-sessions-body')?.innerHTML.includes('cses_v...rget'), true);

    // Dirty Phase 23.8 setting must survive session refresh without reset
    ctrl.setSettingsDraftField('cameraName', 'Unsaved Name Draft');

    // Start slow read, then open revoke modal & confirm duplicate-protected revoke
    const slowReadP = ctrl.refreshSessions({ silent: false });
    ctrl.openRevokeSessionModal('cses_v1_target');
    assert.equal(elements.get('camera-detail-revoke-session-modal')?.hidden, false);

    const revP1 = ctrl.confirmRevokeSession();
    const revP2 = ctrl.confirmRevokeSession();
    const dupRes = await revP2;
    assert.equal(dupRes.reason, 'already_in_flight');
    assert.equal(revokeCalls, 1);

    revokedOnServer = true;
    resolveRevoke({
      ok: true,
      status: 200,
      data: { success: true, data: { success: true, sessionId: 'cses_v1_target', cameraId: 'cam_alpha_1', status: 'REVOKED' } }
    });
    const revDone = await revP1;
    assert.equal(revDone.ok, true);
    assert.equal(elements.get('detail-sessions-active-count')?.textContent, '0');
    assert.equal(elements.get('detail-setting-camera-name')?.value, 'Unsaved Name Draft');

    // Stale slow read started BEFORE revocation must be discarded cleanly
    resolveSlowRead({
      ok: true,
      status: 200,
      data: {
        success: true,
        data: { sessions: [{ sessionId: 'cses_v1_target', dbStatus: 'ACTIVE', isRevocable: true }], activeSessionCount: 1, signalingConnectedCount: 1 }
      }
    });
    const slowOut = await slowReadP;
    assert.equal(slowOut.stale, true);
    assert.equal(elements.get('detail-sessions-active-count')?.textContent, '0');

    // Disposal & auth-session-ended clean up listeners & state
    ctrl.dispose();
    assert.equal(ctrl.getState().disposed, true);
    assert.equal(mockWin.listenerCount('pagehide'), 0);
  });

  it('5. Enforces CSP, Web Storage, CameraAPI AbortSignal forwarding, and Phase 23.1–23.8 regression invariants', async () => {
    const frontendFiles = [
      path.join(PAGES_DIR, 'cameras.html'),
      path.join(PAGES_DIR, 'camera-details.html'),
      path.join(JS_DIR, 'camera-api.js'),
      path.join(JS_DIR, 'camera-dashboard.js'),
      path.join(JS_DIR, 'camera-details.js'),
      path.join(CSS_DIR, 'camera-dashboard.css')
    ];

    for (const filePath of frontendFiles) {
      const raw = fs.readFileSync(filePath, 'utf8');
      assert.equal(/\blocalStorage\b|\bsessionStorage\b/.test(raw), false, `${filePath} must never use Web Storage`);
      assert.equal(/\u2014/.test(raw), false, `${filePath} must have zero em-dashes`);
      assert.equal(/[\u2190-\u21FF]/.test(raw), false, `${filePath} must have zero unicode arrows`);
      if (filePath.endsWith('.html')) {
        assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(raw), false);
        assert.equal(/\son[a-z]+\s*=/i.test(raw), false);
      }
    }

    // Verify revokeViewingSession validates IDs & respects aborted AbortSignal
    const invalidRev = await CameraAPI.revokeViewingSession('cam_1', 'bad$id', 'OWNER');
    assert.equal(invalidRev.status, 400);
    const ac = new AbortController();
    ac.abort();
    const abortedRev = await CameraAPI.revokeViewingSession('cam_1', 'cses_valid_1', 'OWNER', { signal: ac.signal });
    assert.equal(abortedRev.aborted, true);
  });
});
