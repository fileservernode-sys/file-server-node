/**
 * ZDEXCLOUD — PHASE 23.7 TEST SUITE
 * MULTIPLE-CAMERA MANAGEMENT, PER-CAMERA ISOLATION & SAFE UNLINK / REMOVAL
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
import { CameraDeviceIdentityService } from '../src/services/camera_device_identity_service.js';
import { CameraSignalingService } from '../src/services/camera_signaling_service.js';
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
    querySelectorAll() { return []; },
    querySelector() { return null; },
    pause() {},
    reset() { this.value = ''; },
    click() {
      const arr = listeners.get('click') || [];
      arr.forEach((cb) => cb({ preventDefault: () => {}, target: this }));
    }
  };
}

function createMultiCameraOverviewDom() {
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
    'camera-device-filter',
    'camera-inventory-pagination',
    'camera-inventory-summary-text',
    'cameras-page-indicator',
    'btn-cameras-prev',
    'btn-cameras-next',
    'camera-monitoring-status-bar',
    'monitoring-sync-badge',
    'monitoring-sync-text',
    'monitoring-stale-count',
    'monitoring-offline-count',
    'monitoring-unknown-count',
    'monitoring-signaling-note',
    'camera-register-modal',
    'camera-register-form',
    'register-camera-name',
    'register-camera-resolution',
    'register-camera-fps',
    'register-camera-lens',
    'register-camera-device',
    'camera-register-error',
    'camera-pairing-modal',
    'pairing-modal-camera-name',
    'pairing-current-device',
    'pairing-associate-device-select',
    'btn-pairing-associate',
    'btn-pairing-dissociate',
    'pairing-dissociate-confirm',
    'pairing-dissociate-confirm-text',
    'btn-cancel-dissociate-device',
    'btn-confirm-dissociate-device',
    'pairing-status-banner',
    'pairing-error-box',
    'pairing-token-box',
    'pairing-token-expiry',
    'pairing-token-result',
    'camera-delete-modal',
    'delete-camera-name',
    'delete-camera-expected-phrase',
    'delete-camera-confirm-input',
    'delete-camera-consequence-note',
    'btn-confirm-delete-camera',
    'camera-delete-error',
    'camera-player-modal',
    'camera-toast-container'
  ];
  for (const id of ids) elements.set(id, createMockElement(id));
  elements.get('camera-register-modal')!.hidden = true;
  elements.get('camera-pairing-modal')!.hidden = true;
  elements.get('pairing-dissociate-confirm')!.hidden = true;
  elements.get('camera-delete-modal')!.hidden = true;
  elements.get('camera-player-modal')!.hidden = true;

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

function installMultiCamDbMock(seed: {
  users: Map<string, any>;
  devices: Map<string, any>;
  credentials: Map<string, any>;
  claims: Map<string, any>;
  cameras: Map<string, any>;
  endpoints: Map<string, any>;
  sessions: Map<string, any>;
  storageServers: Map<string, any>;
  userSessions?: Map<string, any>;
  auditEvents: any[];
  rowLocks: number[];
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

  const makeDelegate = (map: Map<string, any>) => ({
    findUnique: async ({ where, include }: any) => {
      for (const item of map.values()) {
        if (matches(item, where)) {
          const clone = { ...item };
          if (include?.credential && map === seed.devices) {
            clone.credential = Array.from(seed.credentials.values()).find((c) => c.deviceId === clone.id) || null;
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
    findMany: async ({ where }: any = {}) => Array.from(map.values()).filter((i) => matches(i, where)).map((i) => ({ ...i })),
    count: async ({ where }: any = {}) => Array.from(map.values()).filter((i) => matches(i, where)).length,
    create: async ({ data }: any) => {
      const id = data.id || `rec_${map.size + 1}`;
      const rec = { id, createdAt: new Date(), updatedAt: new Date(), ...data };
      map.set(id, rec);
      return { ...rec };
    },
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
    },
    delete: async ({ where }: any) => {
      const existing = map.get(where.id);
      if (!existing) throw new Error(`Missing record ${where.id}`);
      map.delete(where.id);
      return { ...existing };
    }
  });

  const camDel = makeDelegate(seed.cameras);
  const devDel = makeDelegate(seed.devices);
  const credDel = makeDelegate(seed.credentials);
  const claimDel = makeDelegate(seed.claims);
  const epDel = makeDelegate(seed.endpoints);
  const sessDel = makeDelegate(seed.sessions);
  const usrDel = makeDelegate(seed.users);
  const userSessDel = makeDelegate(seed.userSessions || new Map());
  const subDel = makeDelegate(new Map());
  const acctSubDel = makeDelegate(new Map());
  const auditDel = {
    create: async ({ data }: any) => {
      const rec = { id: `aud_${seed.auditEvents.length + 1}`, ...data };
      seed.auditEvents.push(rec);
      return { ...rec };
    }
  };

  const txProxy: any = {
    $queryRaw: async () => { seed.rowLocks.push(Date.now()); return [{ id: 'locked' }]; },
    $executeRawUnsafe: async () => 1,
    cameraInstance: camDel,
    device: devDel,
    deviceAuthCredential: credDel,
    deviceInstallationClaim: claimDel,
    cameraEndpoint: epDel,
    cameraStreamSession: sessDel,
    cameraSubscription: subDel,
    accountProductSubscription: acctSubDel,
    cameraAccessAuditEvent: auditDel
  };

  mock.method(prisma as any, '$transaction', async (fn: any) => fn(txProxy));
  mock.method(prisma as any, '$queryRaw', async () => [{ id: 'locked' }]);
  mock.method(prisma.user as any, 'findUnique', usrDel.findUnique);
  mock.method(prisma.cameraInstance as any, 'findUnique', camDel.findUnique);
  mock.method(prisma.cameraInstance as any, 'findFirst', camDel.findFirst);
  mock.method(prisma.cameraInstance as any, 'findMany', camDel.findMany);
  mock.method(prisma.cameraInstance as any, 'count', camDel.count);
  mock.method(prisma.cameraInstance as any, 'create', camDel.create);
  mock.method(prisma.cameraInstance as any, 'update', camDel.update);
  mock.method(prisma.cameraInstance as any, 'delete', camDel.delete);
  mock.method(prisma.device as any, 'findUnique', devDel.findUnique);
  mock.method(prisma.deviceAuthCredential as any, 'findFirst', credDel.findFirst);
  mock.method(prisma.deviceInstallationClaim as any, 'findUnique', claimDel.findUnique);
  mock.method(prisma.cameraEndpoint as any, 'create', epDel.create);
  mock.method(prisma.cameraEndpoint as any, 'updateMany', epDel.updateMany);
  mock.method(prisma.cameraStreamSession as any, 'updateMany', sessDel.updateMany);
  mock.method(prisma.userSession as any, 'findFirst', userSessDel.findFirst);
  mock.method(prisma.cameraAccessAuditEvent as any, 'create', auditDel.create);
}

describe('Phase 23.7 — Multiple-Camera Management [NOT RUN — DEFERRED TO PHASE 28]', () => {
  afterEach(() => {
    mock.restoreAll();
    EntitlementService.clearTestUserPlans();
  });

  it('1. Enforces multi-camera tenant isolation, strips injected internal metadata, and preserves secrets', async () => {
    const now = new Date();
    const users = new Map<string, any>([
      ['usr_alpha', { id: 'usr_alpha', status: UserStatus.ACTIVE, emailVerified: true }],
      ['usr_beta', { id: 'usr_beta', status: UserStatus.ACTIVE, emailVerified: true }]
    ]);
    const devices = new Map<string, any>([
      ['dev_alpha', { id: 'dev_alpha', userId: 'usr_alpha', platform: 'Android', installationId: 'inst-alpha-1', deviceName: 'Alpha Pixel' }],
      ['dev_beta', { id: 'dev_beta', userId: 'usr_beta', platform: 'Android', installationId: 'inst-beta-1', deviceName: 'Beta Galaxy' }]
    ]);
    const credentials = new Map<string, any>([
      ['cred_a', { id: 'cred_a', deviceId: 'dev_alpha', revokedAt: null, expiresAt: new Date(now.getTime() + 3600_000) }],
      ['cred_b', { id: 'cred_b', deviceId: 'dev_beta', revokedAt: null, expiresAt: new Date(now.getTime() + 3600_000) }]
    ]);
    const claims = new Map<string, any>([
      ['inst-alpha-1', { installationId: 'inst-alpha-1', userId: 'usr_alpha', status: 'ACTIVE' }],
      ['inst-beta-1', { installationId: 'inst-beta-1', userId: 'usr_beta', status: 'ACTIVE' }]
    ]);
    const cameras = new Map<string, any>([
      [
        'cam_beta_1',
        {
          id: 'cam_beta_1',
          userId: 'usr_beta',
          deviceId: 'dev_beta',
          cameraName: 'Beta Vault',
          status: CameraStatus.STREAMING,
          metadata: { pairingChallenge: { challengeHash: 'beta_secret_hash' } },
          createdAt: now,
          updatedAt: now
        }
      ]
    ]);
    const rowLocks: number[] = [];

    installMultiCamDbMock({
      users,
      devices,
      credentials,
      claims,
      cameras,
      endpoints: new Map(),
      sessions: new Map(),
      storageServers: new Map(),
      auditEvents: [],
      rowLocks
    });
    EntitlementService.setTestUserPlan('usr_alpha', 'PRO_MONTHLY');

    // Cross-tenant attempts must fail closed with 404 / 403 and leave Beta camera untouched
    await assert.rejects(
      () => CameraDeviceIdentityService.associateCameraWithDevice({ userId: 'usr_alpha', cameraId: 'cam_beta_1', deviceId: 'dev_alpha' }),
      (e: any) => e instanceof NotFoundError
    );
    await assert.rejects(
      () => CameraDeviceIdentityService.dissociateCameraFromDevice('usr_alpha', 'cam_beta_1'),
      (e: any) => e instanceof NotFoundError
    );
    await assert.rejects(
      () => CameraService.unregisterCamera('usr_alpha', 'cam_beta_1'),
      (e: any) => e instanceof NotFoundError
    );
    assert.equal(cameras.get('cam_beta_1').deviceId, 'dev_beta');
    assert.equal(cameras.get('cam_beta_1').status, CameraStatus.STREAMING);

    // Registration strips reserved internal keys & secrets
    const created = await CameraService.registerCamera('usr_alpha', {
      cameraName: 'Alpha Porch',
      deviceId: 'dev_alpha',
      metadata: {
        customTag: 'porch',
        pendingCommand: { action: 'START', commandId: 'forged_cmd' },
        pairingChallenge: { challengeHash: 'forged_hash' },
        secret: 'forged_secret'
      }
    });
    assert.equal((created.metadata as any).customTag, 'porch');
    assert.equal((created.metadata as any).pendingCommand, undefined);
    assert.equal((created.metadata as any).secret, undefined);
    assert.equal(JSON.stringify(created).includes('forged_hash'), false);

    // PATCH config cannot overwrite internal pendingCommand / pairing secrets
    const patched = await CameraService.updateCameraConfig('usr_alpha', created.id, {
      cameraName: 'Alpha Porch Renamed',
      metadata: {
        pendingCommand: { action: 'STOP', commandId: 'forged_stop' },
        connectionToken: 'leaked_tok'
      }
    });
    assert.equal(patched.camera.cameraName, 'Alpha Porch Renamed');
    assert.equal((patched.camera.metadata as any).pendingCommand, undefined);
    assert.equal((patched.camera.metadata as any).connectionToken, undefined);
  });

  it('2. Unlinking or removing one camera isolates sibling cameras on shared device and preserves Device, InstallationClaim, and Storage', async () => {
    const now = new Date();
    const devices = new Map<string, any>([
      ['dev_shared', { id: 'dev_shared', userId: 'usr_owner', platform: 'Android', installationId: 'inst-shared-1', deviceName: 'Shared Pixel' }],
      ['dev_second', { id: 'dev_second', userId: 'usr_owner', platform: 'Android', installationId: 'inst-second-2', deviceName: 'Backup Pixel' }]
    ]);
    const credentials = new Map<string, any>([
      ['cred_1', { id: 'cred_1', deviceId: 'dev_shared', revokedAt: null, expiresAt: new Date(now.getTime() + 3600_000) }],
      ['cred_2', { id: 'cred_2', deviceId: 'dev_second', revokedAt: null, expiresAt: new Date(now.getTime() + 3600_000) }]
    ]);
    const claims = new Map<string, any>([
      ['inst-shared-1', { installationId: 'inst-shared-1', userId: 'usr_owner', status: 'ACTIVE' }],
      ['inst-second-2', { installationId: 'inst-second-2', userId: 'usr_owner', status: 'ACTIVE' }]
    ]);
    const cameras = new Map<string, any>([
      [
        'cam_a',
        {
          id: 'cam_a',
          userId: 'usr_owner',
          deviceId: 'dev_shared',
          cameraName: 'Front Cam A',
          status: CameraStatus.STREAMING,
          metadata: {
            pendingCommand: { action: 'STOP', commandId: 'cmd_a_1', requestedAt: now.toISOString(), requestedBy: 'usr_owner' },
            pairingChallenge: { challengeHash: 'secret_a_hash' }
          },
          createdAt: now,
          updatedAt: now
        }
      ],
      [
        'cam_b',
        {
          id: 'cam_b',
          userId: 'usr_owner',
          deviceId: 'dev_shared',
          cameraName: 'Back Cam B',
          status: CameraStatus.STREAMING,
          metadata: { pendingCommand: { action: 'START', commandId: 'cmd_b_1', requestedAt: now.toISOString(), requestedBy: 'usr_owner' } },
          createdAt: now,
          updatedAt: now
        }
      ]
    ]);
    const endpoints = new Map<string, any>([
      ['ep_a', { id: 'ep_a', cameraInstanceId: 'cam_a', status: CameraEndpointStatus.CONNECTED }],
      ['ep_b', { id: 'ep_b', cameraInstanceId: 'cam_b', status: CameraEndpointStatus.CONNECTED }]
    ]);
    const sessions = new Map<string, any>([
      ['sess_a', { id: 'sess_a', cameraInstanceId: 'cam_a', status: CameraStreamSessionStatus.ACTIVE, expiresAt: new Date(now.getTime() + 600_000) }],
      ['sess_b', { id: 'sess_b', cameraInstanceId: 'cam_b', status: CameraStreamSessionStatus.ACTIVE, expiresAt: new Date(now.getTime() + 600_000) }]
    ]);
    const storageServers = new Map<string, any>([
      ['srv_1', { id: 'srv_1', deviceId: 'dev_shared', userId: 'usr_owner', status: 'ONLINE' }]
    ]);
    const auditEvents: any[] = [];
    const rowLocks: number[] = [];

    installMultiCamDbMock({
      users: new Map([['usr_owner', { id: 'usr_owner', status: UserStatus.ACTIVE, emailVerified: true }]]),
      devices,
      credentials,
      claims,
      cameras,
      endpoints,
      sessions,
      storageServers,
      auditEvents,
      rowLocks
    });

    // Dissociating Cam A must set ONLY Cam A OFFLINE, cancel pendingCommand, close ONLY ep_a and sess_a
    const dissociatedA = await CameraDeviceIdentityService.dissociateCameraFromDevice('usr_owner', 'cam_a');
    assert.ok(rowLocks.length >= 1);
    assert.equal(dissociatedA.deviceId, null);
    assert.equal(dissociatedA.status, CameraStatus.OFFLINE);
    assert.equal((dissociatedA.metadata as any).pendingCommand, undefined);
    assert.equal((dissociatedA.metadata as any).lastCommandResolution.status, 'CANCELLED_ON_UNLINK');
    assert.equal(JSON.stringify(dissociatedA).includes('secret_a_hash'), false);
    assert.equal(endpoints.get('ep_a').status, CameraEndpointStatus.INACTIVE);
    assert.equal(sessions.get('sess_a').status, CameraStreamSessionStatus.REVOKED);
    assert.equal(sessions.get('sess_a').terminationReason, 'CAMERA_DEVICE_UNLINKED');

    // Sibling Cam B, shared Device, InstallationClaim, Credential, and Storage Server MUST remain completely untouched
    assert.equal(cameras.get('cam_b').deviceId, 'dev_shared');
    assert.equal(cameras.get('cam_b').status, CameraStatus.STREAMING);
    assert.equal(cameras.get('cam_b').metadata.pendingCommand.commandId, 'cmd_b_1');
    assert.equal(endpoints.get('ep_b').status, CameraEndpointStatus.CONNECTED);
    assert.equal(sessions.get('sess_b').status, CameraStreamSessionStatus.ACTIVE);
    assert.ok(devices.get('dev_shared'));
    assert.equal(claims.get('inst-shared-1').status, 'ACTIVE');
    assert.equal(credentials.get('cred_1').revokedAt, null);
    assert.equal(storageServers.get('srv_1').status, 'ONLINE');

    // Unregistering Cam A removes ONLY Cam A while preserving Device, Claim, Credential, Cam B, and Storage
    const unregRes = await CameraService.unregisterCamera('usr_owner', 'cam_a');
    assert.equal(unregRes.success, true);
    assert.equal(cameras.has('cam_a'), false);
    assert.equal(cameras.has('cam_b'), true);
    assert.equal(storageServers.get('srv_1').status, 'ONLINE');
    assert.ok(auditEvents.some((a) => a.action === 'UNREGISTER_CAMERA' && a.metadata.unlinkedCameraId === 'cam_a'));

    // CameraSignalingService.disconnectCameraSocket disconnects ONLY target camera sockets
    const sigSvc = new CameraSignalingService({});
    let closedA = false;
    let closedB = false;
    (sigSvc as any).cameraConnections.set('cam_a', {
      cameraId: 'cam_a',
      isClosed: false,
      isEvicted: false,
      socket: { close: () => { closedA = true; }, readyState: 1 }
    });
    (sigSvc as any).cameraConnections.set('cam_b', {
      cameraId: 'cam_b',
      isClosed: false,
      isEvicted: false,
      socket: { close: () => { closedB = true; }, readyState: 1 }
    });
    const closedCount = sigSvc.disconnectCameraSocket('cam_a', 'Removed');
    assert.equal(closedCount, 1);
    assert.equal(closedA, true);
    assert.equal(closedB, false);
    assert.equal(sigSvc.getCameraSignalingState('cam_b').cameraConnected, true);
  });

  it('3. Multi-camera helpers summarize shared hosts and filter independently by host device, unbound slots, status, and search query', () => {
    const list = [
      { id: 'c1', cameraName: 'Gate Cam', status: 'ONLINE', deviceId: 'dev_1', device: { deviceName: 'Pixel 8' } },
      { id: 'c2', cameraName: 'Lobby Cam', status: 'STREAMING', deviceId: 'dev_1', device: { deviceName: 'Pixel 8' } },
      { id: 'c3', cameraName: 'Office Cam', status: 'OFFLINE', deviceId: 'dev_2', device: { deviceName: 'Galaxy S24' } },
      { id: 'c4', cameraName: 'Reserve Slot', status: 'OFFLINE', deviceId: null }
    ];

    const topology = CameraDashboard.summarizeMultiCameraTopology(list);
    assert.equal(topology.boundCount, 3);
    assert.equal(topology.unboundCount, 1);
    assert.equal(topology.uniqueHostCount, 2);
    assert.equal(topology.deviceShareCounts.dev_1, 2);
    assert.equal(topology.deviceShareCounts.dev_2, 1);

    // 3-arg backward compatibility preserved
    assert.equal(CameraDashboard.filterCamerasList(list, 'STREAMING', '').length, 1);
    // 4th deviceFilter argument supports deviceId and UNBOUND
    assert.equal(CameraDashboard.filterCamerasList(list, 'ALL', '', 'dev_1').length, 2);
    assert.equal(CameraDashboard.filterCamerasList(list, 'ALL', '', 'UNBOUND').map((c: any) => c.id).join(','), 'c4');
    assert.equal(CameraDashboard.filterCamerasList(list, 'ONLINE', 'lobby', 'dev_1').map((c: any) => c.id).join(','), 'c2');
  });

  it('4. Overview dashboard controller isolates unlink/delete of Camera B from active Camera A, enforces unlink confirmation, and prevents duplicate submits', async () => {
    const { doc, elements } = createMultiCameraOverviewDom();
    const win = createMockWindow();
    let deleteCalls = 0;
    let dissociateCalls = 0;
    let unregisterMode: 'HOLD' | 'OK' = 'HOLD';
    let releaseDelete: ((v: any) => void) | null = null;

    let camBDeleted = false;
    let camBDeviceId: string | null = 'dev_1';

    const makeCameras = () => {
      const arr: any[] = [
        {
          id: 'cam_live_a',
          cameraName: 'Active Live A',
          status: 'STREAMING',
          deviceId: 'dev_1',
          lastSeenAt: new Date().toISOString(),
          device: { id: 'dev_1', deviceName: 'Shared Pixel', status: 'ONLINE' },
          signaling: { cameraConnected: true, scope: 'LOCAL_PROCESS' }
        }
      ];
      if (!camBDeleted) {
        arr.push({
          id: 'cam_target_b',
          cameraName: 'Target Cam B',
          status: 'ONLINE',
          deviceId: camBDeviceId,
          lastSeenAt: new Date().toISOString(),
          device: camBDeviceId ? { id: 'dev_1', deviceName: 'Shared Pixel', status: 'ONLINE' } : null,
          signaling: { cameraConnected: false, scope: 'LOCAL_PROCESS' }
        });
      }
      return arr;
    };

    const mockApi = {
      normalizeCameraError: CameraAPI.normalizeCameraError,
      listCameras: async () => ({
        ok: true,
        status: 200,
        data: {
          success: true,
          data: {
            cameras: makeCameras(),
            totalCount: makeCameras().length,
            hasMore: false,
            page: 1,
            entitlements: { planCode: 'camera_pro', status: 'ACTIVE', maxCameras: 4, liveStreamingEnabled: true }
          }
        }
      }),
      listCameraDevices: async () => ({
        ok: true,
        status: 200,
        data: {
          success: true,
          data: { devices: [{ id: 'dev_1', deviceName: 'Shared Pixel', status: 'ONLINE', isEligibleForCamera: true }] }
        }
      }),
      dissociateDevice: async (cameraId: string) => {
        dissociateCalls += 1;
        assert.equal(cameraId, 'cam_target_b');
        camBDeviceId = null;
        return { ok: true, status: 200, data: { success: true, data: { camera: { id: 'cam_target_b', deviceId: null } } } };
      },
      unregisterCamera: async (cameraId: string) => {
        deleteCalls += 1;
        assert.equal(cameraId, 'cam_target_b');
        if (unregisterMode === 'HOLD') {
          return new Promise((res) => { releaseDelete = res; });
        }
        camBDeleted = true;
        return { ok: true, status: 200, data: { success: true, data: { unlinkedCameraId: cameraId } } };
      },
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
      // Simulate active live viewer on Camera A
      ctrl.getState().activeCameraId = 'cam_live_a';
      ctrl.getState().selectedFocusCameraId = 'cam_target_b';

      // Shared host indicator appears when Cam A and Cam B share dev_1
      assert.equal(elements.get('camera-grid')?.innerHTML.includes('Shares Android host'), true);

      // Opening Dissociate confirms explicitly without calling backend immediately
      ctrl.openPairingModal('cam_target_b');
      ctrl.openDissociateConfirm();
      assert.equal(elements.get('pairing-dissociate-confirm')?.hidden, false);
      assert.equal(dissociateCalls, 0);

      await ctrl.confirmDissociateDevice();
      assert.equal(dissociateCalls, 1);
      // Camera A live view must NOT be interrupted by unlinking Camera B
      assert.equal(ctrl.getState().activeCameraId, 'cam_live_a');

      // Delete modal shows accurate consequence warning & blocks duplicate clicks while in flight
      ctrl.openDeleteModal('cam_target_b');
      assert.equal(elements.get('delete-camera-consequence-note')?.textContent.includes('Storage servers remain completely unaffected'), true);
      const p1 = ctrl.confirmDeleteCamera();
      const p2 = ctrl.confirmDeleteCamera(); // duplicate must be ignored
      assert.equal(deleteCalls, 1);

      camBDeleted = true;
      releaseDelete?.({ ok: true, status: 200, data: { success: true, data: { unlinkedCameraId: 'cam_target_b' } } });
      await Promise.all([p1, p2]);

      assert.equal(ctrl.getState().cameras.length, 1);
      assert.equal(ctrl.getState().selectedFocusCameraId, null, 'Focus cleared only when deleted camera matched');
      assert.equal(ctrl.getState().activeCameraId, 'cam_live_a', 'Other active camera playback preserved');

      win.emit('zdex:auth-session-ended');
      assert.equal(elements.get('camera-delete-modal')?.hidden, true);
      assert.equal(elements.get('camera-pairing-modal')?.hidden, true);
    } finally {
      ctrl.dispose();
    }
    assert.equal(win.listenerCount('zdex:auth-session-ended'), 0);
  });

  it('5. Fastify multi-camera routes enforce auth, validation, non-owner 404, metadata sanitization, and static CSP/security invariants', async () => {
    const app = Fastify({ logger: false });
    app.setErrorHandler(globalErrorHandler);
    await app.register(cameraRoutes, { prefix: '/api/v1' });
    await app.ready();

    const now = new Date();
    const ownerToken = 'usr_tok_phase23_7_owner';
    const cameras = new Map<string, any>([
      ['cam_own_1', { id: 'cam_own_1', userId: 'usr_owner', deviceId: 'dev_1', cameraName: 'Cam 1', status: CameraStatus.OFFLINE, metadata: { pairingChallenge: { challengeHash: 'secret_hash' } }, createdAt: now, updatedAt: now }],
      ['cam_other_1', { id: 'cam_other_1', userId: 'usr_victim', deviceId: 'dev_2', cameraName: 'Other', status: CameraStatus.ONLINE, metadata: {}, createdAt: now, updatedAt: now }]
    ]);
    const devices = new Map<string, any>([
      ['dev_1', { id: 'dev_1', userId: 'usr_owner', platform: 'Android', installationId: 'inst-route-7', status: DeviceStatus.ONLINE }]
    ]);
    const credentials = new Map<string, any>([
      ['c1', { id: 'c1', deviceId: 'dev_1', revokedAt: null, expiresAt: new Date(now.getTime() + 3600_000) }]
    ]);
    const claims = new Map<string, any>([
      ['inst-route-7', { installationId: 'inst-route-7', userId: 'usr_owner', status: 'ACTIVE' }]
    ]);
    const userSessions = new Map<string, any>([
      [
        'us_7',
        {
          id: 'us_7',
          userId: 'usr_owner',
          tokenHash: hashSessionToken(ownerToken),
          expiresAt: new Date(now.getTime() + 3600_000),
          revokedAt: null,
          user: { id: 'usr_owner', email: 'owner@zdexcloud.com', status: UserStatus.ACTIVE, emailVerified: true }
        }
      ]
    ]);

    installMultiCamDbMock({
      users: new Map([['usr_owner', { id: 'usr_owner', status: UserStatus.ACTIVE, emailVerified: true }]]),
      devices,
      credentials,
      claims,
      cameras,
      endpoints: new Map(),
      sessions: new Map(),
      storageServers: new Map(),
      userSessions,
      auditEvents: [],
      rowLocks: []
    });

    try {
      const unauthDel = await app.inject({ method: 'DELETE', url: '/api/v1/cameras/cam_own_1' });
      assert.equal(unauthDel.statusCode, 401);

      const badId = await app.inject({
        method: 'DELETE',
        url: '/api/v1/cameras/bad%20id/device',
        headers: { authorization: `Bearer ${ownerToken}` }
      });
      assert.equal(badId.statusCode, 400);

      const nonOwnerDel = await app.inject({
        method: 'DELETE',
        url: '/api/v1/cameras/cam_other_1',
        headers: { authorization: `Bearer ${ownerToken}` }
      });
      assert.equal(nonOwnerDel.statusCode, 404);

      const dissociateOk = await app.inject({
        method: 'DELETE',
        url: '/api/v1/cameras/cam_own_1/device',
        headers: { authorization: `Bearer ${ownerToken}` }
      });
      assert.equal(dissociateOk.statusCode, 200);
      assert.equal(dissociateOk.body.includes('secret_hash'), false);
    } finally {
      await app.close();
    }

    const files = [
      path.join(PAGES_DIR, 'cameras.html'),
      path.join(PAGES_DIR, 'camera-details.html'),
      path.join(JS_DIR, 'camera-api.js'),
      path.join(JS_DIR, 'camera-dashboard.js'),
      path.join(JS_DIR, 'camera-details.js'),
      path.join(CSS_DIR, 'camera-dashboard.css')
    ];
    for (const filePath of files) {
      const content = fs.readFileSync(filePath, 'utf8');
      assert.equal(/\u2014/.test(content), false);
      assert.equal(/[\u2190-\u21FF\u27F0-\u27FF\u2900-\u297F]/.test(content), false);
      assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(content), false);
      if (filePath.endsWith('.html')) {
        assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(content), false);
        assert.equal(/\son[a-z]+\s*=/i.test(content), false);
      }
      if (filePath.endsWith('.js')) {
        assert.equal(/\b(localStorage|sessionStorage)\b/.test(content), false);
      }
    }
  });
});
