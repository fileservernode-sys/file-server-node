/**
 * ZDEXCLOUD — PHASE 23.6 TEST SUITE
 * START, STOP AND REMOTE CAMERA CONTROLS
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
  CameraEndpointStatus,
  CameraStatus,
  CameraStreamSessionStatus,
  DeviceStatus,
  UserStatus
} from '@prisma/client';

import { prisma } from '../src/config/database.js';
import { globalErrorHandler } from '../src/middleware/error-handler.js';
import { cameraRoutes } from '../src/routes/camera.js';
import { NotFoundError, ForbiddenError } from '../src/errors/app-error.js';
import { EntitlementService } from '../src/services/billing/entitlement_service.js';
import { CameraService } from '../src/services/camera_service.js';
import { CameraLifecycleService } from '../src/services/camera_lifecycle_service.js';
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
    selected: false,
    title: '',
    className: '',
    classList: { toggle: () => {}, add: () => {}, remove: () => {} },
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
    removeEventListener(type: string, cb: (ev: any) => void) {
      const arr = listeners.get(type) || [];
      listeners.set(type, arr.filter((fn) => fn !== cb));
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

function createOverviewDom() {
  const elements = new Map<string, ReturnType<typeof createMockElement>>();
  const docListeners = new Map<string, Array<(ev: any) => void>>();
  const ids = [
    'camera-grid',
    'stat-cameras-registered',
    'stat-cameras-capacity',
    'stat-cameras-online',
    'stat-cameras-streaming',
    'stat-cameras-plan-sub',
    'camera-entitlement-banner',
    'camera-entitlement-title',
    'camera-entitlement-desc',
    'btn-open-register-modal',
    'btn-refresh-cameras',
    'camera-monitoring-status-bar',
    'monitoring-sync-badge',
    'monitoring-sync-text',
    'monitoring-stale-count',
    'monitoring-offline-count',
    'monitoring-unknown-count',
    'monitoring-signaling-note',
    'camera-command-modal',
    'command-modal-title',
    'command-modal-desc',
    'command-modal-camera-name',
    'command-modal-camera-ref',
    'command-modal-device-name',
    'command-modal-current-status',
    'command-modal-warning',
    'camera-command-error',
    'btn-confirm-camera-command',
    'camera-toast-container'
  ];
  for (const id of ids) elements.set(id, createMockElement(id));
  elements.get('camera-command-modal')!.hidden = true;

  const doc: any = {
    hidden: false,
    getElementById(id: string) { return elements.get(id) ?? null; },
    querySelectorAll() { return []; },
    createElement(tag: string) { return createMockElement(`tag_${tag}`); },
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
  return { doc, elements };
}

function createDetailDom() {
  const elements = new Map<string, ReturnType<typeof createMockElement>>();
  const docListeners = new Map<string, Array<(ev: any) => void>>();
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
    'btn-logout',
    'btn-drawer-logout',
    'detail-camera-name',
    'detail-camera-ref',
    'detail-lifecycle-badge',
    'detail-availability-badge',
    'detail-host-conn-badge',
    'detail-playback-badge',
    'detail-stale-badge',
    'detail-monitoring-bar',
    'detail-monitoring-sync',
    'detail-signaling-scope-note',
    'detail-truth-text',
    'detail-open-live-link',
    'detail-supplementary-notice',
    'detail-command-controls',
    'detail-command-status-badge',
    'detail-command-status-text',
    'btn-detail-start-camera',
    'btn-detail-stop-camera',
    'btn-detail-retry-command',
    'camera-detail-command-modal',
    'detail-cmd-modal-title',
    'detail-cmd-modal-desc',
    'detail-cmd-modal-camera',
    'detail-cmd-modal-ref',
    'detail-cmd-modal-device',
    'detail-cmd-modal-status',
    'detail-cmd-modal-warning',
    'detail-cmd-modal-error',
    'btn-detail-cmd-confirm',
    'btn-detail-cmd-cancel',
    'btn-detail-cmd-close',
    'detail-identity-list',
    'detail-device-list',
    'detail-connection-list',
    'detail-config-list',
    'detail-command-list',
    'detail-signaling-list',
    'detail-subscription-list'
  ];
  for (const id of ids) elements.set(id, createMockElement(id));
  elements.get('camera-detail-command-modal')!.hidden = true;

  const doc: any = {
    hidden: false,
    getElementById(id: string) { return elements.get(id) ?? null; },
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
  return { doc, elements };
}

function createMockWindow() {
  const winListeners = new Map<string, Array<(ev: any) => void>>();
  return {
    location: { search: '', replace: () => {} },
    addEventListener(type: string, cb: (ev: any) => void) {
      const arr = winListeners.get(type) || [];
      arr.push(cb);
      winListeners.set(type, arr);
    },
    removeEventListener(type: string, cb: (ev: any) => void) {
      const arr = winListeners.get(type) || [];
      winListeners.set(type, arr.filter((fn) => fn !== cb));
    },
    emit(type: string, ev: any = {}) {
      const arr = winListeners.get(type) || [];
      arr.forEach((cb) => cb(ev));
    },
    listenerCount(type: string) {
      return (winListeners.get(type) || []).length;
    }
  };
}

function installCommandDbMock(seed: {
  cameras: Map<string, any>;
  devices: Map<string, any>;
  credentials: Map<string, any>;
  claims: Map<string, any>;
  endpoints?: Map<string, any>;
  sessions?: Map<string, any>;
  users?: Map<string, any>;
  userSessions?: Map<string, any>;
  auditEvents: any[];
  rowLockQueries: number[];
}) {
  const matches = (row: any, where: any): boolean => {
    if (!where) return true;
    return Object.entries(where).every(([k, v]) => {
      if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
        if ('in' in v && Array.isArray((v as any).in)) return (v as any).in.includes(row[k]);
        if ('lt' in v) return row[k] instanceof Date && row[k].getTime() < ((v as any).lt as Date).getTime();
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
          if (include?.device) {
            const dev = seed.devices.get(clone.deviceId);
            clone.device = dev ? { ...dev } : null;
          }
          if (include?.user && seed.users) {
            const u = seed.users.get(clone.userId);
            clone.user = u ? { ...u } : null;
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
    findMany: async ({ where, take }: any = {}) => {
      const list = Array.from(map.values()).filter((i) => matches(i, where)).map((i) => ({ ...i }));
      return typeof take === 'number' ? list.slice(0, take) : list;
    },
    count: async ({ where }: any = {}) => Array.from(map.values()).filter((i) => matches(i, where)).length,
    update: async ({ where, data }: any) => {
      const existing = map.get(where.id);
      if (!existing) throw new Error(`Missing record ${where.id}`);
      const updated = { ...existing, ...data, updatedAt: data.updatedAt || new Date() };
      map.set(where.id, updated);
      return { ...updated };
    },
    updateMany: async ({ where, data }: any) => {
      let count = 0;
      for (const [id, item] of map.entries()) {
        if (matches(item, where)) {
          map.set(id, { ...item, ...data, updatedAt: data.updatedAt || new Date() });
          count += 1;
        }
      }
      return { count };
    }
  });

  const camDel = makeDelegate(seed.cameras);
  const devDel = makeDelegate(seed.devices);
  const credDel = makeDelegate(seed.credentials);
  const claimDel = makeDelegate(seed.claims);
  const epDel = makeDelegate(seed.endpoints || new Map());
  const sessDel = makeDelegate(seed.sessions || new Map());
  const userSessDel = makeDelegate(seed.userSessions || new Map());
  const auditDel = {
    create: async ({ data }: any) => {
      const rec = { id: `aud_${seed.auditEvents.length + 1}`, ...data };
      seed.auditEvents.push(rec);
      return { ...rec };
    }
  };

  const txProxy: any = {
    $queryRaw: async () => {
      seed.rowLockQueries.push(Date.now());
      return [{ id: 'locked' }];
    },
    cameraInstance: camDel,
    device: devDel,
    deviceAuthCredential: credDel,
    deviceInstallationClaim: claimDel,
    cameraEndpoint: epDel,
    cameraStreamSession: sessDel,
    userSession: userSessDel,
    cameraAccessAuditEvent: auditDel
  };

  mock.method(prisma as any, '$transaction', async (fn: any) => fn(txProxy));
  mock.method(prisma as any, '$queryRaw', async () => [{ id: 'locked' }]);
  mock.method(prisma.cameraInstance as any, 'findUnique', camDel.findUnique);
  mock.method(prisma.cameraInstance as any, 'findMany', camDel.findMany);
  mock.method(prisma.cameraInstance as any, 'update', camDel.update);
  mock.method(prisma.cameraInstance as any, 'updateMany', camDel.updateMany);
  mock.method(prisma.device as any, 'findUnique', devDel.findUnique);
  mock.method(prisma.device as any, 'update', devDel.update);
  mock.method(prisma.deviceAuthCredential as any, 'findFirst', credDel.findFirst);
  mock.method(prisma.deviceAuthCredential as any, 'update', credDel.update);
  mock.method(prisma.deviceInstallationClaim as any, 'findUnique', claimDel.findUnique);
  mock.method(prisma.cameraEndpoint as any, 'updateMany', epDel.updateMany);
  mock.method(prisma.cameraStreamSession as any, 'count', sessDel.count);
  mock.method(prisma.cameraStreamSession as any, 'updateMany', sessDel.updateMany);
  mock.method(prisma.userSession as any, 'findFirst', userSessDel.findFirst);
  mock.method(prisma.cameraAccessAuditEvent as any, 'create', auditDel.create);
}

describe('Phase 23.6 — Start, Stop & Remote Camera Controls [NOT RUN — DEFERRED TO PHASE 28]', () => {
  afterEach(() => {
    mock.restoreAll();
    EntitlementService.clearTestUserPlans();
  });

  it('1. Enforces ownership, entitlement, device binding, revocation, expiry, secret stripping, and row-locked Start/Stop validation', async () => {
    const now = new Date();
    const auditEvents: any[] = [];
    const rowLockQueries: number[] = [];
    const cameras = new Map<string, any>([
      [
        'cam_ok',
        {
          id: 'cam_ok',
          userId: 'usr_owner',
          deviceId: 'dev_ok',
          cameraName: 'Studio Cam',
          status: CameraStatus.OFFLINE,
          metadata: { pairingChallenge: { challengeHash: 'secret_hash_never_leak' } },
          createdAt: now,
          updatedAt: now
        }
      ],
      [
        'cam_unbound',
        { id: 'cam_unbound', userId: 'usr_owner', deviceId: null, status: CameraStatus.OFFLINE, metadata: {}, createdAt: now, updatedAt: now }
      ],
      [
        'cam_revoked',
        { id: 'cam_revoked', userId: 'usr_owner', deviceId: 'dev_rev', status: CameraStatus.OFFLINE, metadata: {}, createdAt: now, updatedAt: now }
      ],
      [
        'cam_expired',
        { id: 'cam_expired', userId: 'usr_owner', deviceId: 'dev_exp', status: CameraStatus.OFFLINE, metadata: {}, createdAt: now, updatedAt: now }
      ],
      [
        'cam_other',
        { id: 'cam_other', userId: 'usr_victim', deviceId: 'dev_ok', status: CameraStatus.STREAMING, metadata: {}, createdAt: now, updatedAt: now }
      ]
    ]);
    const devices = new Map<string, any>([
      ['dev_ok', { id: 'dev_ok', userId: 'usr_owner', platform: 'Android', installationId: 'inst-ok-1', status: DeviceStatus.ONLINE }],
      ['dev_rev', { id: 'dev_rev', userId: 'usr_owner', platform: 'Android', installationId: 'inst-rev-1', status: DeviceStatus.REVOKED }],
      ['dev_exp', { id: 'dev_exp', userId: 'usr_owner', platform: 'Android', installationId: 'inst-exp-1', status: DeviceStatus.ONLINE }]
    ]);
    const credentials = new Map<string, any>([
      ['c1', { id: 'c1', deviceId: 'dev_ok', revokedAt: null, expiresAt: new Date(now.getTime() + 3600_000) }],
      ['c2', { id: 'c2', deviceId: 'dev_rev', revokedAt: new Date(now.getTime() - 1000), expiresAt: null }],
      ['c3', { id: 'c3', deviceId: 'dev_exp', revokedAt: null, expiresAt: new Date(now.getTime() - 5000) }]
    ]);
    const claims = new Map<string, any>([
      ['inst-ok-1', { installationId: 'inst-ok-1', userId: 'usr_owner', status: 'ACTIVE' }],
      ['inst-rev-1', { installationId: 'inst-rev-1', userId: 'usr_owner', status: 'REVOKED' }],
      ['inst-exp-1', { installationId: 'inst-exp-1', userId: 'usr_owner', status: 'ACTIVE' }]
    ]);

    installCommandDbMock({ cameras, devices, credentials, claims, auditEvents, rowLockQueries });

    // Anti-enumeration ownership failure on Start and Stop
    EntitlementService.setTestUserPlan('usr_owner', 'PRO_MONTHLY');
    await assert.rejects(() => CameraService.requestStartCamera('usr_owner', 'cam_other'), (e: any) => e instanceof NotFoundError);
    await assert.rejects(() => CameraService.requestStopCamera('usr_owner', 'cam_other'), (e: any) => e instanceof NotFoundError);

    // Unbound, revoked, expired device rejections on Start
    await assert.rejects(
      () => CameraService.requestStartCamera('usr_owner', 'cam_unbound'),
      (e: any) => e instanceof ForbiddenError && e.errorCode === 'CAMERA_NOT_LINKED_TO_DEVICE'
    );
    await assert.rejects(
      () => CameraService.requestStartCamera('usr_owner', 'cam_revoked'),
      (e: any) => e instanceof ForbiddenError && e.errorCode === 'DEVICE_REVOKED'
    );
    await assert.rejects(
      () => CameraService.requestStartCamera('usr_owner', 'cam_expired'),
      (e: any) => e instanceof ForbiddenError && e.errorCode === 'CREDENTIAL_EXPIRED'
    );

    // Missing streaming entitlement fails Start with CAMERA_STREAMING_NOT_ENTITLED
    EntitlementService.setTestUserPlan('usr_owner', 'FREE');
    await assert.rejects(
      () => CameraService.requestStartCamera('usr_owner', 'cam_ok'),
      (e: any) => e instanceof ForbiddenError && e.errorCode === 'CAMERA_STREAMING_NOT_ENTITLED'
    );

    // Eligible Start succeeds with row lock, queues pending START without spoofing ONLINE/STREAMING, strips pairing secrets
    EntitlementService.setTestUserPlan('usr_owner', 'PRO_MONTHLY');
    const startRes = await CameraService.requestStartCamera('usr_owner', 'cam_ok');
    assert.ok(rowLockQueries.length >= 1);
    assert.equal(startRes.commandAccepted, true);
    assert.equal(startRes.stateConfirmedByDevice, false);
    assert.equal(startRes.idempotent, false);
    assert.equal(startRes.camera.status, CameraStatus.CONNECTING);
    assert.equal(startRes.pendingCommand?.action, 'START');
    assert.equal(JSON.stringify(startRes).includes('secret_hash_never_leak'), false);

    // Duplicate Start while pending START & unexpired returns same commandId idempotently
    const dupStart = await CameraService.requestStartCamera('usr_owner', 'cam_ok');
    assert.equal(dupStart.idempotent, true);
    assert.equal(dupStart.pendingCommand?.commandId, startRes.pendingCommand?.commandId);

    // Owner without streaming entitlement can still request STOP on a running camera
    cameras.get('cam_ok').status = CameraStatus.STREAMING;
    delete cameras.get('cam_ok').metadata.pendingCommand;
    EntitlementService.setTestUserPlan('usr_owner', 'FREE');
    const stopRes = await CameraService.requestStopCamera('usr_owner', 'cam_ok');
    assert.equal(stopRes.commandAccepted, true);
    assert.equal(stopRes.stateConfirmedByDevice, false);
    assert.equal(stopRes.pendingCommand?.action, 'STOP');
    assert.equal(cameras.get('cam_ok').status, CameraStatus.STREAMING, 'Stop must not falsify OFFLINE before Android confirmation');

    // Duplicate Stop while pending STOP & unexpired returns same commandId idempotently
    const dupStop = await CameraService.requestStopCamera('usr_owner', 'cam_ok');
    assert.equal(dupStop.idempotent, true);
    assert.equal(dupStop.pendingCommand?.commandId, stopRes.pendingCommand?.commandId);

    // Expired pending STOP allows safe retry with fresh commandId
    cameras.get('cam_ok').metadata.pendingCommand.requestedAt = new Date(Date.now() - 300_000).toISOString();
    const retryStop = await CameraService.requestStopCamera('usr_owner', 'cam_ok');
    assert.equal(retryStop.idempotent, false);
    assert.notEqual(retryStop.pendingCommand?.commandId, stopRes.pendingCommand?.commandId);
  });

  it('2. Resolves START/STOP errors and reconciles stale pending STOP/START timeouts without touching Storage services', async () => {
    const past = new Date(Date.now() - 300_000);
    const cameras = new Map<string, any>([
      [
        'cam_stop_timeout',
        {
          id: 'cam_stop_timeout',
          userId: 'usr_owner',
          deviceId: 'dev_ok',
          status: CameraStatus.RECONNECTING,
          lastSeenAt: past,
          metadata: {
            reconnectingSince: past.toISOString(),
            pendingCommand: { action: 'STOP', commandId: 'cmd_stop_old', requestedAt: past.toISOString(), requestedBy: 'usr_owner' }
          },
          createdAt: past,
          updatedAt: past
        }
      ],
      [
        'cam_err_fail',
        {
          id: 'cam_err_fail',
          userId: 'usr_owner',
          deviceId: 'dev_ok',
          status: CameraStatus.STREAMING,
          lastSeenAt: new Date(),
          metadata: {
            pendingCommand: { action: 'STOP', commandId: 'cmd_stop_err', requestedAt: new Date().toISOString(), requestedBy: 'usr_owner' }
          },
          createdAt: past,
          updatedAt: new Date()
        }
      ]
    ]);
    const devices = new Map<string, any>([
      ['dev_ok', { id: 'dev_ok', userId: 'usr_owner', platform: 'Android', status: DeviceStatus.ONLINE }]
    ]);
    const credentials = new Map<string, any>([
      ['c1', { id: 'c1', deviceId: 'dev_ok', revokedAt: null, expiresAt: new Date(Date.now() + 3600_000) }]
    ]);
    const sessions = new Map<string, any>([
      ['sess_active_1', { id: 'sess_active_1', cameraInstanceId: 'cam_err_fail', status: CameraStreamSessionStatus.ACTIVE, expiresAt: new Date(Date.now() + 600_000) }]
    ]);

    installCommandDbMock({
      cameras,
      devices,
      credentials,
      claims: new Map(),
      sessions,
      auditEvents: [],
      rowLockQueries: []
    });

    const stopErrorRes = await CameraLifecycleService.reportCameraLifecycle({
      cameraId: 'cam_err_fail',
      authDevice: { deviceId: 'dev_ok', userId: 'usr_owner', installationId: 'inst-1', credentialId: 'c1', authMethod: 'DEVICE_CREDENTIAL' },
      status: CameraStatus.ERROR,
      errorCode: 'HARDWARE_LOCKED',
      errorMessage: 'CameraHAL failed to release sensor'
    });
    assert.equal(stopErrorRes.pendingCommand, null);
    assert.equal(stopErrorRes.lastCommandResolution?.status, 'FAILED');
    assert.equal(stopErrorRes.lastCommandResolution?.errorCode, 'HARDWARE_LOCKED');

    const reconRes = await CameraLifecycleService.reconcileStaleCameras({
      now: new Date(),
      heartbeatTimeoutMs: 90_000,
      connectingTimeoutMs: 120_000,
      reconnectGraceMs: 180_000
    });
    assert.equal(reconRes.transitionedToOffline >= 1, true);
    const timedOutCam = cameras.get('cam_stop_timeout');
    assert.equal(timedOutCam.status, CameraStatus.OFFLINE);
    assert.equal(timedOutCam.metadata.pendingCommand, undefined);
    assert.equal(timedOutCam.metadata.lastCommandResolution.status, 'TIMED_OUT');
    assert.equal(timedOutCam.metadata.lastCommandResolution.action, 'STOP');
  });

  it('3. deriveCameraCommandState maps all customer command states accurately and avoids [object Object] serialization', () => {
    const ent = { liveStreamingEnabled: true };
    const now = Date.parse('2026-12-03T12:00:00.000Z');
    const baseCam = {
      id: 'cam_1',
      deviceId: 'dev_1',
      commandTimeoutMs: 120000,
      device: { id: 'dev_1', status: 'ONLINE', connection: { status: 'CONNECTED' } }
    };

    const readyStart = CameraDashboard.deriveCameraCommandState({ ...baseCam, status: 'OFFLINE' }, ent, {}, now);
    assert.equal(readyStart.label, 'Ready to start');
    assert.equal(readyStart.canStart, true);
    assert.equal(readyStart.canStop, false);

    const submitting = CameraDashboard.deriveCameraCommandState({ ...baseCam, status: 'OFFLINE' }, ent, { inFlightAction: 'START' }, now);
    assert.equal(submitting.label, 'Submitting command');
    assert.equal(submitting.canStart, false);

    const accepted = CameraDashboard.deriveCameraCommandState(
      { ...baseCam, status: 'CONNECTING', pendingCommand: { action: 'START', commandId: 'cmd_1234', requestedAt: '2026-12-03T11:59:50.000Z' } },
      ent,
      { lastSubmitResult: { ok: true, accepted: true, action: 'START', commandId: 'cmd_1234' } },
      now
    );
    assert.equal(accepted.label, 'Command accepted');
    assert.equal(accepted.canStart, false);

    const starting = CameraDashboard.deriveCameraCommandState(
      { ...baseCam, status: 'CONNECTING', pendingCommand: { action: 'START', commandId: 'cmd_1234', requestedAt: '2026-12-03T11:59:50.000Z' } },
      ent,
      {},
      now
    );
    assert.equal(starting.label, 'Camera starting');

    const pendingOnly = CameraDashboard.deriveCameraCommandState(
      { ...baseCam, status: 'OFFLINE', pendingCommand: { action: 'START', commandId: 'cmd_1234', requestedAt: '2026-12-03T11:59:50.000Z' } },
      ent,
      {},
      now
    );
    assert.equal(pendingOnly.label, 'Command pending');

    const running = CameraDashboard.deriveCameraCommandState({ ...baseCam, status: 'STREAMING' }, ent, {}, now);
    assert.equal(running.label, 'Camera running');
    assert.equal(running.canStart, false);
    assert.equal(running.canStop, true);

    const stopping = CameraDashboard.deriveCameraCommandState(
      { ...baseCam, status: 'STREAMING', pendingCommand: { action: 'STOP', commandId: 'cmd_999', requestedAt: '2026-12-03T11:59:50.000Z' } },
      ent,
      {},
      now
    );
    assert.equal(stopping.label, 'Camera stopping');
    assert.equal(stopping.canStop, false);

    const timedOut = CameraDashboard.deriveCameraCommandState(
      { ...baseCam, status: 'CONNECTING', pendingCommand: { action: 'START', commandId: 'cmd_old', requestedAt: '2026-12-03T11:56:00.000Z' } },
      ent,
      {},
      now
    );
    assert.equal(timedOut.label, 'Command timed out');
    assert.equal(timedOut.canRetry, true);
    assert.equal(timedOut.canStart, true);

    const rejected = CameraDashboard.deriveCameraCommandState(
      { ...baseCam, status: 'ERROR', lastCommandResolution: { action: 'START', status: 'FAILED', errorMessage: 'Camera busy' } },
      ent,
      {},
      now
    );
    assert.equal(rejected.label, 'Command rejected');
    assert.equal(rejected.canRetry, true);
    assert.equal(rejected.lastResolutionSummary, 'START -> FAILED');

    const stoppedUnentitled = CameraDashboard.deriveCameraCommandState({ ...baseCam, status: 'OFFLINE' }, { liveStreamingEnabled: false }, {}, now);
    assert.equal(stoppedUnentitled.label, 'Device unavailable');

    const offlineDevice = CameraDashboard.deriveCameraCommandState(
      { id: 'cam_off_dev', status: 'OFFLINE', deviceId: 'dev_off', device: { id: 'dev_off', status: 'OFFLINE' } },
      ent,
      {},
      now
    );
    assert.equal(offlineDevice.label, 'Device unavailable');
    assert.equal(offlineDevice.canStart, false);

    const unknown = CameraDashboard.deriveCameraCommandState({ ...baseCam, status: 'WEIRD_FUTURE_STATE' }, ent, {}, now);
    assert.equal(unknown.label, 'State unknown');
    assert.equal(JSON.stringify(rejected).includes('[object Object]'), false);
  });

  it('4. Overview dashboard controller requires confirmation modal before Start/Stop, prevents duplicates, separates live viewing, and aborts on logout/dispose', async () => {
    const { doc, elements } = createOverviewDom();
    const win = createMockWindow();
    let startCalls = 0;
    let stopCalls = 0;
    let tokenCalls = 0;
    let camStatus = 'OFFLINE';
    let pendingCommand: any = null;
    let failStart = false;

    const mockApi = {
      normalizeCameraError: CameraAPI.normalizeCameraError,
      createViewingToken: async () => { tokenCalls += 1; return { ok: false, status: 500 }; },
      startCamera: async () => {
        startCalls += 1;
        if (failStart) {
          return { ok: false, status: 403, data: { success: false, error: { code: 'DEVICE_REVOKED', message: 'Device credential revoked' } } };
        }
        camStatus = 'CONNECTING';
        pendingCommand = { action: 'START', commandId: `cmd_s_${startCalls}`, requestedAt: new Date().toISOString() };
        return {
          ok: true,
          status: 200,
          data: {
            success: true,
            data: {
              camera: { id: 'cam_ov_1', status: camStatus, pendingCommand },
              pendingCommand,
              commandAccepted: true,
              stateConfirmedByDevice: false,
              message: 'Camera start command accepted. Awaiting Android device capture confirmation.'
            }
          }
        };
      },
      stopCamera: async () => {
        stopCalls += 1;
        pendingCommand = { action: 'STOP', commandId: `cmd_p_${stopCalls}`, requestedAt: new Date().toISOString() };
        return {
          ok: true,
          status: 200,
          data: {
            success: true,
            data: {
              camera: { id: 'cam_ov_1', status: camStatus, pendingCommand },
              pendingCommand,
              commandAccepted: true,
              stateConfirmedByDevice: false,
              message: 'Camera stop command accepted. Awaiting Android device confirmation.'
            }
          }
        };
      },
      listCameras: async () => ({
        ok: true,
        status: 200,
        data: {
          success: true,
          data: {
            cameras: [
              {
                id: 'cam_ov_1',
                cameraName: 'Warehouse Gate',
                status: camStatus,
                deviceId: 'dev_1',
                lastSeenAt: new Date().toISOString(),
                pendingCommand,
                device: { id: 'dev_1', deviceName: 'Pixel 8', status: 'ONLINE', connection: { status: 'CONNECTED' } },
                signaling: { cameraConnected: false, scope: 'LOCAL_PROCESS' }
              }
            ],
            totalCount: 1,
            entitlements: { planCode: 'camera_pro', status: 'ACTIVE', maxCameras: 4, liveStreamingEnabled: true }
          }
        }
      }),
      listDevices: async () => ({ ok: true, status: 200, data: { success: true, data: { devices: [] } } }),
      listViewingSessions: async () => ({ ok: true, status: 200, data: { success: true, data: { sessions: [], totalCount: 0 } } }),
      getUsageSummary: async () => ({ ok: true, status: 200, data: { success: true, data: { totalSessions: 0 } } }),
      getDiagnostics: async () => ({ ok: true, status: 200, data: { success: true, data: { items: [] } } })
    };

    const ctrl = CameraDashboard.createCameraDashboardController({
      document: doc,
      window: win,
      cameraApi: mockApi,
      skipAuthRedirect: true,
      authService: { initSession: async () => ({ authenticated: true }), handleSessionExpired: () => {} }
    });

    try {
      await ctrl.init();
      // Opening confirmation modal must NOT submit command immediately
      ctrl.openCommandModal('cam_ov_1', 'START');
      assert.equal(elements.get('camera-command-modal')?.hidden, false);
      assert.equal(elements.get('command-modal-camera-name')?.textContent, 'Warehouse Gate');
      assert.equal(startCalls, 0);

      // Explicit confirmation triggers startCamera once and never auto-starts viewer token
      const startResult = await ctrl.confirmCameraCommand();
      assert.equal(startResult.ok, true);
      assert.equal(startCalls, 1);
      assert.equal(tokenCalls, 0);
      assert.equal(elements.get('camera-command-modal')?.hidden, true);
      assert.equal(ctrl.getState().cameras[0].status, 'CONNECTING');

      // Duplicate Start while pending START must not send another command
      ctrl.openCommandModal('cam_ov_1', 'START');
      assert.equal(elements.get('camera-command-modal')?.hidden, true);
      assert.equal(startCalls, 1);

      // Android confirms ONLINE -> Stop Camera works with modal confirmation & active viewer warning when STREAMING
      camStatus = 'STREAMING';
      pendingCommand = null;
      await ctrl.refreshCameras(true);
      ctrl.openCommandModal('cam_ov_1', 'STOP');
      assert.equal(elements.get('command-modal-warning')?.textContent.includes('Active browser viewing sessions will terminate'), true);
      const stopResult = await ctrl.confirmCameraCommand();
      assert.equal(stopResult.ok, true);
      assert.equal(stopCalls, 1);

      // Rejection exposes error message and does NOT auto-retry
      camStatus = 'OFFLINE';
      pendingCommand = null;
      failStart = true;
      await ctrl.refreshCameras(true);
      ctrl.openCommandModal('cam_ov_1', 'START');
      const rejectedRes = await ctrl.confirmCameraCommand();
      assert.equal(rejectedRes.ok, false);
      assert.equal(elements.get('camera-command-error')?.hidden, false);
      assert.equal(startCalls, 2);

      // Auth session end closes modal & stops poller cleanly
      win.emit('zdex:auth-session-ended');
      assert.equal(elements.get('camera-command-modal')?.hidden, true);
      assert.equal(ctrl.getState().monitorState.stoppedFatal, true);
    } finally {
      ctrl.dispose();
    }
  });

  it('5. Detail page controller enforces confirmation, handles stale responses, supports safe retry, and detaches cleanly on dispose', async () => {
    const { doc, elements } = createDetailDom();
    const win = createMockWindow();
    win.location.search = '?cameraId=cam_det_cmd_1';

    let statusValue = 'OFFLINE';
    let pendingCommand: any = null;
    let lastCommandResolution: any = null;
    let stopMode: 'HOLD_ABORT' | 'OK' = 'OK';
    let abortSignalSeen = false;

    const mockApi = {
      normalizeCameraError: CameraAPI.normalizeCameraError,
      getCameraDetails: async () => ({
        ok: true,
        status: 200,
        data: {
          success: true,
          data: {
            camera: {
              id: 'cam_det_cmd_1',
              cameraName: 'Loading Dock Cam',
              status: statusValue,
              deviceId: 'dev_1',
              lastSeenAt: new Date().toISOString(),
              pendingCommand,
              lastCommandResolution,
              device: { id: 'dev_1', deviceName: 'Pixel 9 Pro', status: 'ONLINE', connection: { status: 'CONNECTED' } },
              entitlements: { planCode: 'camera_pro', status: 'ACTIVE', maxCameras: 4, liveStreamingEnabled: true }
            }
          }
        }
      }),
      getCameraStatus: async () => ({
        ok: true,
        status: 200,
        data: {
          success: true,
          data: {
            cameraId: 'cam_det_cmd_1',
            status: statusValue,
            pendingCommand,
            lastCommandResolution,
            lastSeenAt: new Date().toISOString(),
            isHeartbeatStale: false
          }
        }
      }),
      getCameraSignalingState: async () => ({
        ok: true,
        status: 200,
        data: { success: true, data: { signaling: { cameraConnected: false, scope: 'LOCAL_PROCESS' } } }
      }),
      startCamera: async () => {
        statusValue = 'CONNECTING';
        pendingCommand = { action: 'START', commandId: 'cmd_det_1', requestedAt: new Date().toISOString() };
        return {
          ok: true,
          status: 200,
          data: {
            success: true,
            data: {
              camera: { id: 'cam_det_cmd_1', status: statusValue, pendingCommand },
              pendingCommand,
              commandAccepted: true,
              stateConfirmedByDevice: false,
              message: 'Camera start command accepted.'
            }
          }
        };
      },
      stopCamera: async (_id: string, opts?: any) => {
        if (stopMode === 'HOLD_ABORT') {
          return new Promise((resolve) => {
            if (opts?.signal) {
              opts.signal.addEventListener('abort', () => {
                abortSignalSeen = true;
                resolve({ ok: false, aborted: true, status: 0, data: { success: false, error: { code: 'REQUEST_ABORTED', message: 'Aborted' } } });
              });
            }
          });
        }
        pendingCommand = { action: 'STOP', commandId: 'cmd_det_stop_1', requestedAt: new Date().toISOString() };
        return {
          ok: true,
          status: 200,
          data: { success: true, data: { camera: { id: 'cam_det_cmd_1', status: statusValue, pendingCommand }, pendingCommand, commandAccepted: true, stateConfirmedByDevice: false } }
        };
      }
    };

    const ctrl = CameraDetails.createCameraDetailsController({
      document: doc,
      window: win,
      CameraAPI: mockApi,
      CameraDashboard,
      skipAuthRedirect: true,
      authService: { initSession: async () => ({ authenticated: true }) }
    });

    try {
      await ctrl.init();
      assert.equal(elements.get('detail-command-status-badge')?.textContent, 'Ready to start');
      assert.equal(elements.get('btn-detail-start-camera')?.disabled, false);
      assert.equal(elements.get('btn-detail-stop-camera')?.disabled, true);

      assert.equal(ctrl.openCommandModal('START'), true);
      assert.equal(elements.get('camera-detail-command-modal')?.hidden, false);
      const resStart = await ctrl.confirmCommand();
      assert.equal(resStart.ok, true);
      assert.equal(elements.get('detail-command-status-badge')?.textContent, 'Command accepted');
      assert.equal(elements.get('btn-detail-start-camera')?.disabled, true);
      assert.equal(elements.get('detail-playback-badge')?.textContent, 'Playback: Not Playing');

      // Timed-out resolution enables Retry button cleanly
      statusValue = 'OFFLINE';
      pendingCommand = null;
      lastCommandResolution = { action: 'START', status: 'TIMED_OUT', resolvedAt: new Date().toISOString() };
      await ctrl.refresh({ silent: true });
      assert.equal(elements.get('detail-command-status-badge')?.textContent, 'Command timed out');
      assert.equal(elements.get('btn-detail-retry-command')?.hidden, false);

      // Auth session end aborts in-flight stop command cleanly
      statusValue = 'ONLINE';
      pendingCommand = null;
      lastCommandResolution = null;
      await ctrl.refresh({ silent: true });
      stopMode = 'HOLD_ABORT';
      ctrl.openCommandModal('STOP');
      const stopPromise = ctrl.confirmCommand();
      win.emit('zdex:auth-session-ended');
      const abortedStopRes = await stopPromise;
      assert.equal(abortSignalSeen, true);
      assert.equal(abortedStopRes.stale || abortedStopRes.aborted, true);
      assert.equal(elements.get('camera-detail-command-modal')?.hidden, true);
    } finally {
      ctrl.dispose();
    }
    assert.equal(win.listenerCount('zdex:auth-session-ended'), 0);
  });

  it('6. Fastify /cameras/:cameraId/start and /stop routes enforce auth, validation, ownership, and non-secret serialization', async () => {
    const app = Fastify({ logger: false });
    app.setErrorHandler(globalErrorHandler);
    await app.register(cameraRoutes, { prefix: '/api/v1' });
    await app.ready();

    const now = new Date();
    const ownerToken = 'usr_tok_phase23_6_owner';
    const cameras = new Map<string, any>([
      ['cam_route_1', { id: 'cam_route_1', userId: 'usr_owner', deviceId: 'dev_1', status: CameraStatus.OFFLINE, metadata: { pairingChallenge: { challengeHash: 'hidden_hash' } }, createdAt: now, updatedAt: now }],
      ['cam_route_other', { id: 'cam_route_other', userId: 'usr_someone_else', deviceId: 'dev_2', status: CameraStatus.ONLINE, metadata: {}, createdAt: now, updatedAt: now }]
    ]);
    const devices = new Map<string, any>([
      ['dev_1', { id: 'dev_1', userId: 'usr_owner', platform: 'Android', installationId: 'inst-route-1', status: DeviceStatus.ONLINE }]
    ]);
    const credentials = new Map<string, any>([
      ['c1', { id: 'c1', deviceId: 'dev_1', revokedAt: null, expiresAt: new Date(now.getTime() + 3600_000) }]
    ]);
    const claims = new Map<string, any>([
      ['inst-route-1', { installationId: 'inst-route-1', userId: 'usr_owner', status: 'ACTIVE' }]
    ]);
    const userSessions = new Map<string, any>([
      [
        'us_1',
        {
          id: 'us_1',
          userId: 'usr_owner',
          tokenHash: hashSessionToken(ownerToken),
          expiresAt: new Date(now.getTime() + 3600_000),
          revokedAt: null,
          user: { id: 'usr_owner', email: 'owner@zdexcloud.com', status: UserStatus.ACTIVE, emailVerified: true }
        }
      ]
    ]);

    installCommandDbMock({
      cameras,
      devices,
      credentials,
      claims,
      userSessions,
      auditEvents: [],
      rowLockQueries: []
    });
    EntitlementService.setTestUserPlan('usr_owner', 'PRO_MONTHLY');

    try {
      const unauth = await app.inject({ method: 'POST', url: '/api/v1/cameras/cam_route_1/start', payload: {} });
      assert.equal(unauth.statusCode, 401);

      const badId = await app.inject({
        method: 'POST',
        url: '/api/v1/cameras/bad%20id/start',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {}
      });
      assert.equal(badId.statusCode, 400);

      const crossTenantStop = await app.inject({
        method: 'POST',
        url: '/api/v1/cameras/cam_route_other/stop',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {}
      });
      assert.equal(crossTenantStop.statusCode, 404);

      const okStart = await app.inject({
        method: 'POST',
        url: '/api/v1/cameras/cam_route_1/start',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: {}
      });
      assert.equal(okStart.statusCode, 200);
      const parsedStart = JSON.parse(okStart.body);
      assert.equal(parsedStart.success, true);
      assert.equal(parsedStart.data.commandAccepted, true);
      assert.equal(parsedStart.data.stateConfirmedByDevice, false);
      assert.equal(okStart.body.includes('hidden_hash'), false);
    } finally {
      await app.close();
    }
  });

  it('7. Enforces CSP, security, copy formatting, and boundary isolation invariants across all Phase 23.6 files', () => {
    const filesToCheck = [
      path.join(PAGES_DIR, 'cameras.html'),
      path.join(PAGES_DIR, 'camera-details.html'),
      path.join(JS_DIR, 'camera-api.js'),
      path.join(JS_DIR, 'camera-dashboard.js'),
      path.join(JS_DIR, 'camera-details.js'),
      path.join(CSS_DIR, 'camera-dashboard.css')
    ];

    for (const filePath of filesToCheck) {
      const content = fs.readFileSync(filePath, 'utf8');
      assert.equal(/\u2014/.test(content), false, `${path.basename(filePath)} must not contain em dashes`);
      assert.equal(/[\u2190-\u21FF\u27F0-\u27FF\u2900-\u297F]/.test(content), false, `${path.basename(filePath)} must not contain Unicode arrows`);
      assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(content), false, `${path.basename(filePath)} must not contain emojis`);

      if (filePath.endsWith('.html')) {
        assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(content), false, `${path.basename(filePath)} must contain zero inline scripts`);
        assert.equal(/\son[a-z]+\s*=/i.test(content), false, `${path.basename(filePath)} must contain zero inline event handlers`);
      }
      if (filePath.endsWith('.js')) {
        assert.equal(/\b(localStorage|sessionStorage)\b/.test(content), false, `${path.basename(filePath)} must not persist state in Web Storage`);
      }
    }
  });
});
