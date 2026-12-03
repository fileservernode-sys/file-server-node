/**
 * ZDEXCLOUD — PHASE 23.8 TEST SUITE
 * CAMERA CONFIGURATION AND SETTINGS INTERFACE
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
  CameraEndpointStatus,
  CameraStatus,
  ConnectionStatus,
  DeviceStatus,
  UserStatus
} from '@prisma/client';

import { prisma } from '../src/config/database.js';
import { globalErrorHandler } from '../src/middleware/error-handler.js';
import { cameraRoutes } from '../src/routes/camera.js';
import { NotFoundError, ValidationError } from '../src/errors/app-error.js';
import { EntitlementService } from '../src/services/billing/entitlement_service.js';
import { CameraService } from '../src/services/camera_service.js';
import { sanitizeCustomerMetadataInput } from '../src/services/camera_device_identity_service.js';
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

function createDetailSettingsDom() {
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
    'detail-settings-state-badge',
    'detail-settings-availability-note',
    'detail-setting-saved-name',
    'detail-setting-saved-updated',
    'detail-setting-saved-lens',
    'detail-setting-reported-lens',
    'detail-setting-saved-resolution',
    'detail-setting-reported-resolution',
    'detail-setting-saved-fps',
    'detail-setting-reported-fps',
    'detail-setting-capability-status',
    'detail-settings-form',
    'detail-setting-camera-name',
    'detail-setting-camera-name-error',
    'detail-setting-lens',
    'detail-setting-lens-error',
    'detail-setting-resolution',
    'detail-setting-resolution-error',
    'detail-setting-fps',
    'detail-setting-fps-error',
    'btn-detail-fps-15',
    'btn-detail-fps-30',
    'detail-setting-audio-readonly',
    'detail-setting-audio-badge',
    'detail-setting-audio-note',
    'detail-settings-feedback',
    'detail-settings-leave-confirm',
    'detail-settings-leave-text',
    'btn-detail-settings-stay',
    'btn-detail-settings-discard-leave',
    'detail-settings-dirty-indicator',
    'btn-detail-settings-cancel',
    'btn-detail-settings-save'
  ];

  for (const id of ids) {
    elements.set(id, createMockElement(id));
  }
  elements.get('btn-back-to-cameras')!.setAttribute('href', 'cameras.html');
  elements.get('detail-open-live-link')!.setAttribute('href', 'cameras.html?cameraId=cam_shared_b');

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
    navigatedTo: '',
    location: {
      pathname: '/pages/camera-details.html',
      search: '?cameraId=cam_shared_b',
      replacedTo: '',
      replace(url: string) { this.replacedTo = url; },
      assign(url: string) { mockWin.navigatedTo = url; }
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
      let prevented = false;
      const eventObj = {
        preventDefault() { prevented = true; },
        returnValue: undefined as any,
        ...ev
      };
      const arr = winListeners.get(type) || [];
      arr.forEach((cb) => cb(eventObj));
      return { prevented, eventObj };
    }
  };

  return { elements, mockDoc, mockWin };
}

function installConfigDbMock(seed: {
  users: Map<string, any>;
  devices: Map<string, any>;
  credentials: Map<string, any>;
  claims: Map<string, any>;
  cameras: Map<string, any>;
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
    findUnique: async ({ where }: any) => {
      for (const item of map.values()) {
        if (matches(item, where)) {
          const clone = { ...item };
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
      Array.from(map.values()).filter((i) => matches(i, where)).map((i) => ({ ...i })),
    count: async ({ where }: any = {}) =>
      Array.from(map.values()).filter((i) => matches(i, where)).length,
    update: async ({ where, data }: any) => {
      const existing = map.get(where.id);
      if (!existing) throw new Error(`Missing record ${where.id}`);
      const updated = { ...existing, ...data, updatedAt: new Date() };
      map.set(where.id, updated);
      return { ...updated };
    }
  });

  const camDel = makeDelegate(seed.cameras);
  const devDel = makeDelegate(seed.devices);
  const claimDel = makeDelegate(seed.claims);
  const usrDel = makeDelegate(seed.users);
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
    cameraInstance: camDel,
    device: devDel,
    cameraAccessAuditEvent: auditDel
  };

  mock.method(prisma as any, '$transaction', async (fn: any) => fn(txProxy));
  mock.method(prisma as any, '$queryRaw', async () => [{ id: 'locked' }]);
  mock.method(prisma.user as any, 'findUnique', usrDel.findUnique);
  mock.method(prisma.cameraInstance as any, 'findUnique', camDel.findUnique);
  mock.method(prisma.cameraInstance as any, 'update', camDel.update);
  mock.method(prisma.deviceInstallationClaim as any, 'findMany', claimDel.findMany);
  mock.method(prisma.userSession as any, 'findFirst', userSessDel.findFirst);
  mock.method(prisma.cameraAccessAuditEvent as any, 'create', auditDel.create);
}

describe('Phase 23.8 — Camera Configuration and Settings Interface [NOT RUN — DEFERRED TO PHASE 28]', () => {
  afterEach(() => {
    mock.restoreAll();
    EntitlementService.clearTestUserPlans?.();
  });

  it('1. Enforces ownership isolation, integer FPS/enum validation, metadata secret blocking, and row-locked saves without claiming Android confirmation', async () => {
    const now = new Date();
    const cameras = new Map<string, any>([
      [
        'cam_shared_a',
        {
          id: 'cam_shared_a',
          userId: 'usr_owner',
          deviceId: 'dev_shared',
          cameraName: 'Lobby Camera A',
          status: CameraStatus.STREAMING,
          resolution: '720p',
          fps: 30,
          audioEnabled: false,
          lensFacing: 'BACK',
          lastSeenAt: now,
          metadata: {
            pairingChallenge: { challengeHash: 'secret_hash_keep', expiresAt: now.toISOString() },
            pendingCommand: { action: 'START', commandId: 'cmd_keep_1', requestedAt: now.toISOString() }
          },
          createdAt: now,
          updatedAt: now
        }
      ],
      [
        'cam_shared_b',
        {
          id: 'cam_shared_b',
          userId: 'usr_owner',
          deviceId: 'dev_shared',
          cameraName: 'Rear Hall Camera B',
          status: CameraStatus.ONLINE,
          resolution: '480p',
          fps: 15,
          audioEnabled: false,
          lensFacing: 'FRONT',
          lastSeenAt: now,
          metadata: { customTag: 'hall-b' },
          createdAt: now,
          updatedAt: now
        }
      ],
      [
        'cam_other_tenant',
        {
          id: 'cam_other_tenant',
          userId: 'usr_other',
          deviceId: 'dev_other',
          cameraName: 'Tenant Beta Cam',
          status: CameraStatus.ONLINE,
          resolution: '720p',
          fps: 15,
          audioEnabled: false,
          lensFacing: 'BACK',
          lastSeenAt: now,
          metadata: {},
          createdAt: now,
          updatedAt: now
        }
      ]
    ]);
    const devices = new Map<string, any>([
      ['dev_shared', { id: 'dev_shared', userId: 'usr_owner', deviceName: 'Pixel Shared Host', platform: 'Android', status: DeviceStatus.ONLINE, installationId: 'inst-shared-1', lastSeenAt: now }],
      ['dev_other', { id: 'dev_other', userId: 'usr_other', deviceName: 'Other Device', platform: 'Android', status: DeviceStatus.ONLINE, installationId: 'inst-other-1', lastSeenAt: now }]
    ]);
    const credentials = new Map<string, any>([
      ['cred_shared', { id: 'cred_shared', deviceId: 'dev_shared', revokedAt: null, expiresAt: new Date(now.getTime() + 3600_000) }]
    ]);
    const claims = new Map<string, any>([
      ['inst-shared-1', { installationId: 'inst-shared-1', userId: 'usr_owner', status: 'ACTIVE' }]
    ]);
    const storageServers = new Map<string, any>([
      ['srv_shared_storage', { id: 'srv_shared_storage', deviceId: 'dev_shared', status: 'RUNNING' }]
    ]);
    const auditEvents: any[] = [];
    const rowLocks: number[] = [];

    installConfigDbMock({
      users: new Map([['usr_owner', { id: 'usr_owner', status: UserStatus.ACTIVE }]]),
      devices,
      credentials,
      claims,
      cameras,
      storageServers,
      auditEvents,
      rowLocks
    });

    // Tenant isolation: fail closed with 404 NotFoundError
    await assert.rejects(
      () => CameraService.updateCameraConfig('usr_owner', 'cam_other_tenant', { cameraName: 'Hijacked' }),
      (err: any) => err instanceof NotFoundError
    );

    // Rejects invalid values (non-integer FPS, out-of-range FPS, unsupported resolution, audioEnabled=true, empty)
    await assert.rejects(
      () => CameraService.updateCameraConfig('usr_owner', 'cam_shared_b', { fps: 15.5 }),
      (err: any) => err instanceof ValidationError
    );
    await assert.rejects(
      () => CameraService.updateCameraConfig('usr_owner', 'cam_shared_b', { fps: 60 }),
      (err: any) => err instanceof ValidationError
    );
    await assert.rejects(
      () => CameraService.updateCameraConfig('usr_owner', 'cam_shared_b', { resolution: '4k' }),
      (err: any) => err instanceof ValidationError
    );
    await assert.rejects(
      () => CameraService.updateCameraConfig('usr_owner', 'cam_shared_b', { audioEnabled: true }),
      (err: any) => err instanceof ValidationError
    );
    await assert.rejects(
      () => CameraService.updateCameraConfig('usr_owner', 'cam_shared_b', {}),
      (err: any) => err instanceof ValidationError
    );

    // Rejects metadata containing only reserved / spoofed Android-confirmation keys
    const sanitizedMeta = sanitizeCustomerMetadataInput({
      customTag: 'hall-edited',
      reportedConfig: { resolution: '1080p' },
      appliedConfig: { fps: 30 },
      hardwareCapabilities: { authoritative: true },
      configSync: { deviceConfirmed: true },
      pendingCommand: { action: 'STOP' },
      pairingChallenge: { challengeHash: 'forged' },
      secret: 'forged'
    });
    assert.deepEqual(sanitizedMeta, { customTag: 'hall-edited' });

    // Valid update targets ONLY cam_shared_b, uses FOR UPDATE lock, leaves sibling cam_shared_a & Storage intact
    const result = await CameraService.updateCameraConfig('usr_owner', 'cam_shared_b', {
      cameraName: '  Rear Hall Updated  ',
      resolution: '1080p',
      fps: 30,
      lensFacing: 'back',
      metadata: {
        zone: 'entry',
        reportedConfig: { resolution: '1080p', fps: 30 },
        hardwareCapabilities: { authoritative: true }
      }
    });

    assert.equal(rowLocks.length >= 1, true, 'Must acquire transactional FOR UPDATE row lock');
    assert.equal(result.camera.cameraName, 'Rear Hall Updated');
    assert.equal(result.camera.resolution, '1080p');
    assert.equal(result.camera.fps, 30);
    assert.equal(result.camera.lensFacing, 'BACK');
    assert.equal(result.configurationAppliedToDevice, false);
    assert.equal(result.configurationConfirmedByDevice, false);
    assert.equal(result.configuration.hasDeviceReportedConfig, false);
    assert.equal(result.configuration.deviceReported, null);
    assert.equal(result.configuration.capabilities.authoritative, false);
    assert.equal(result.configuration.capabilities.audioCaptureSupported, false);
    assert.equal((result.camera.metadata as any).zone, 'entry');
    assert.equal((result.camera.metadata as any).reportedConfig, undefined);

    // Sibling Camera A and Storage remain completely unmodified
    const siblingA = cameras.get('cam_shared_a');
    assert.equal(siblingA.cameraName, 'Lobby Camera A');
    assert.equal(siblingA.resolution, '720p');
    assert.equal(siblingA.fps, 30);
    assert.equal(siblingA.lensFacing, 'BACK');
    assert.equal(storageServers.get('srv_shared_storage').status, 'RUNNING');

    const cfgAudit = auditEvents.find((a) => a.eventType === CameraAuditEventType.CAMERA_CONFIG_UPDATED);
    assert.ok(cfgAudit);
    assert.equal(cfgAudit.metadata.configurationAppliedToDevice, false);
  });

  it('2. Fastify PATCH /api/v1/cameras/:cameraId validates auth, strict top-level keys, non-owner 404, and GET projection invariants', async () => {
    const now = new Date();
    const rawToken = 'sess_tok_cfg_238';
    const tokenHash = hashSessionToken(rawToken);
    const cameras = new Map<string, any>([
      [
        'cam_route_1',
        {
          id: 'cam_route_1',
          userId: 'usr_cfg_1',
          deviceId: 'dev_cfg_1',
          cameraName: 'Patio Cam',
          status: CameraStatus.ONLINE,
          resolution: '720p',
          fps: 20,
          audioEnabled: false,
          lensFacing: 'BACK',
          lastSeenAt: now,
          metadata: { pairingChallenge: { challengeHash: 'do_not_leak' } },
          createdAt: now,
          updatedAt: now
        }
      ]
    ]);
    const devices = new Map<string, any>([
      ['dev_cfg_1', { id: 'dev_cfg_1', userId: 'usr_cfg_1', deviceName: 'Pixel 8', platform: 'Android', status: DeviceStatus.ONLINE, installationId: 'inst-cfg-1', lastSeenAt: now }]
    ]);
    const credentials = new Map<string, any>([
      ['cred_1', { id: 'cred_1', deviceId: 'dev_cfg_1', revokedAt: null, expiresAt: new Date(now.getTime() + 3600_000) }]
    ]);

    installConfigDbMock({
      users: new Map([['usr_cfg_1', { id: 'usr_cfg_1', status: UserStatus.ACTIVE, emailVerified: true, email: 'cfg@test.local' }]]),
      devices,
      credentials,
      claims: new Map([['inst-cfg-1', { installationId: 'inst-cfg-1', userId: 'usr_cfg_1', status: 'ACTIVE' }]]),
      cameras,
      storageServers: new Map(),
      userSessions: new Map([
        ['us_1', { id: 'us_1', userId: 'usr_cfg_1', tokenHash, isRevoked: false, expiresAt: new Date(now.getTime() + 3600_000) }]
      ]),
      auditEvents: [],
      rowLocks: []
    });
    EntitlementService.setTestUserPlan('usr_cfg_1', 'CAMERA_PRO');

    const app = Fastify({ logger: false });
    app.setErrorHandler(globalErrorHandler);
    await app.register(cameraRoutes, { prefix: '/api/v1' });

    // Unauthenticated PATCH fails 401
    const unauth = await app.inject({
      method: 'PATCH',
      url: '/api/v1/cameras/cam_route_1',
      payload: { cameraName: 'No Auth' }
    });
    assert.equal(unauth.statusCode, 401);

    // Rejects unknown protected mass-assignment top-level fields with 400
    const massAssign = await app.inject({
      method: 'PATCH',
      url: '/api/v1/cameras/cam_route_1',
      headers: { authorization: `Bearer ${rawToken}` },
      payload: { cameraName: 'Good', status: 'STREAMING', deviceId: 'dev_hijack' }
    });
    assert.equal(massAssign.statusCode, 400);

    // Rejects empty PATCH payload with 400
    const emptyPatch = await app.inject({
      method: 'PATCH',
      url: '/api/v1/cameras/cam_route_1',
      headers: { authorization: `Bearer ${rawToken}` },
      payload: {}
    });
    assert.equal(emptyPatch.statusCode, 400);

    // Rejects invalid float fps with 400
    const badFps = await app.inject({
      method: 'PATCH',
      url: '/api/v1/cameras/cam_route_1',
      headers: { authorization: `Bearer ${rawToken}` },
      payload: { fps: 29.5 }
    });
    assert.equal(badFps.statusCode, 400);

    // Valid authenticated PATCH saves preferences without secret exposure or Android confirmation fabrication
    const validRes = await app.inject({
      method: 'PATCH',
      url: '/api/v1/cameras/cam_route_1',
      headers: { authorization: `Bearer ${rawToken}` },
      payload: { resolution: '1080p', fps: 30, lensFacing: 'front' }
    });
    assert.equal(validRes.statusCode, 200);
    const validJson = validRes.json();
    assert.equal(validJson.success, true);
    assert.equal(validJson.data.configurationAppliedToDevice, false);
    assert.equal(validJson.data.configurationConfirmedByDevice, false);
    assert.equal(validJson.data.camera.resolution, '1080p');
    assert.equal(validJson.data.camera.lensFacing, 'FRONT');
    assert.equal(JSON.stringify(validJson).includes('do_not_leak'), false);

    // Authoritative GET detail response preserves configuration separation and zero signalingUrl
    const getRes = await app.inject({
      method: 'GET',
      url: '/api/v1/cameras/cam_route_1',
      headers: { authorization: `Bearer ${rawToken}` }
    });
    assert.equal(getRes.statusCode, 200);
    const getJson = getRes.json();
    assert.equal(getJson.data.camera.configuration.saved.resolution, '1080p');
    assert.equal(getJson.data.camera.configuration.hasDeviceReportedConfig, false);
    assert.equal(getJson.data.camera.configuration.capabilities.authoritative, false);
    assert.equal(getJson.data.camera.configuration.capabilities.audioCaptureSupported, false);
    assert.equal(JSON.stringify(getJson).includes('signalingUrl'), false);

    await app.close();
  });

  it('3. DeriveCameraSettingsPresentation truthfully distinguishes saved, unsaved, unbound, offline/revoked, and device-reported states', () => {
    const nowIso = new Date().toISOString();

    // Case A: Saved but Android never reported config
    const savedOnly = CameraDetails.deriveCameraSettingsPresentation(
      {
        id: 'cam_1',
        deviceId: 'dev_1',
        cameraName: 'Driveway',
        status: 'ONLINE',
        resolution: '720p',
        fps: 30,
        lensFacing: 'BACK',
        updatedAt: nowIso,
        device: { id: 'dev_1', deviceName: 'Pixel 9', isCredentialRevoked: false }
      },
      { status: 'ONLINE', isHeartbeatStale: false },
      { dirty: false, saving: false }
    );
    assert.equal(savedOnly.statusBadge.label, 'Saved (Unconfirmed by Device)');
    assert.equal(savedOnly.deviceReported.available, false);
    assert.equal(savedOnly.deviceReported.resolutionText, 'Device applied: Not reported by Android');
    assert.equal(savedOnly.capabilities.authoritative, false);
    assert.equal(savedOnly.capabilities.audioSupported, false);

    // Case B: Unbound & modified draft
    const unboundDraft = CameraDetails.deriveCameraSettingsPresentation(
      {
        id: 'cam_2',
        deviceId: null,
        cameraName: 'Unbound Slot',
        status: 'OFFLINE',
        resolution: '480p',
        fps: 15,
        lensFacing: 'BACK'
      },
      { status: 'OFFLINE' },
      { draft: { cameraName: 'Unbound Slot', resolution: '1080p', fps: 30, lensFacing: 'FRONT' } }
    );
    assert.equal(unboundDraft.dirty, true);
    assert.deepEqual(unboundDraft.dirtyFields, ['resolution', 'fps', 'lensFacing']);
    assert.equal(unboundDraft.statusBadge.label, 'Unsaved Changes');
    assert.equal(unboundDraft.availabilityNotice.includes('No Android device is linked'), true);

    // Case C: Explicit runtime reportedConfig shown separately if present
    const deviceConfirmed = CameraDetails.deriveCameraSettingsPresentation(
      {
        id: 'cam_3',
        deviceId: 'dev_1',
        cameraName: 'Hall',
        status: 'STREAMING',
        resolution: '1080p',
        fps: 30,
        lensFacing: 'BACK',
        configuration: {
          hasDeviceReportedConfig: true,
          deviceReported: { resolution: '720p', fps: 15, lensFacing: 'BACK', reportedAt: nowIso }
        },
        device: { id: 'dev_1', isCredentialRevoked: false }
      },
      { status: 'STREAMING', pendingCommand: { action: 'START', commandId: 'cmd_9' } },
      { dirty: false }
    );
    assert.equal(deviceConfirmed.statusBadge.label, 'Confirmed by Device');
    assert.equal(deviceConfirmed.deviceReported.resolutionText, 'Device applied: 720p');
    assert.equal(deviceConfirmed.saved.resolution, '1080p');
    assert.equal(deviceConfirmed.availabilityNotice.includes('Pending START command is in flight'), true);
  });

  it('4. Frontend detail settings handle validation, unsaved-change protection, cancel, duplicate-save blocking, stale camera switch, and mid-flight 404 unlink', async () => {
    const { elements, mockDoc, mockWin } = createDetailSettingsDom();
    let patchCalls = 0;
    let resolvePatch!: (val: any) => void;
    let camRecord = {
      id: 'cam_shared_b',
      deviceId: 'dev_shared',
      cameraName: 'Rear Hall Camera B',
      status: 'ONLINE',
      resolution: '480p',
      fps: 15,
      audioEnabled: false,
      lensFacing: 'FRONT',
      lastSeenAt: new Date().toISOString(),
      device: { id: 'dev_shared', deviceName: 'Pixel Shared', isCredentialRevoked: false, isEligibleForCamera: true }
    };

    const mockReq = async (endpoint: string, method: string, body?: any) => {
      if (endpoint === '/cameras/cam_shared_b' && method === 'GET') {
        return { ok: true, status: 200, data: { success: true, data: { camera: camRecord } } };
      }
      if (endpoint === '/cameras/cam_shared_b/status' && method === 'GET') {
        return { ok: true, status: 200, data: { success: true, data: { cameraId: 'cam_shared_b', status: 'ONLINE', isHeartbeatStale: false } } };
      }
      if (endpoint === '/cameras/cam_shared_b/signaling' && method === 'GET') {
        return { ok: true, status: 200, data: { success: true, data: { signaling: { cameraConnected: false } } } };
      }
      if (endpoint === '/cameras/cam_shared_b' && method === 'PATCH') {
        patchCalls += 1;
        return new Promise((resolve) => { resolvePatch = resolve; });
      }
      return { ok: false, status: 404, data: { success: false, error: { code: 'NOT_FOUND', message: 'Camera unavailable' } } };
    };

    const ctrl = CameraDetails.createCameraDetailsController({
      document: mockDoc,
      window: mockWin,
      search: '?cameraId=cam_shared_b',
      skipAuthRedirect: true,
      requestApi: mockReq,
      AuthService: { initSession: async () => ({ authenticated: true, user: { id: 'usr_owner' } }) },
      CameraAPI,
      CameraDashboard
    });

    await ctrl.init();
    assert.equal(elements.get('detail-setting-camera-name')?.value, 'Rear Hall Camera B');
    assert.equal(elements.get('btn-detail-settings-save')?.disabled, true);
    assert.equal(elements.get('btn-detail-settings-cancel')?.disabled, true);

    // Inline validation blocks invalid float fps without calling PATCH
    ctrl.setSettingsDraftField('fps', 22.5);
    assert.equal(elements.get('btn-detail-settings-save')?.disabled, false);
    const invalidSave = await ctrl.saveSettings();
    assert.equal(invalidSave.ok, false);
    assert.equal(invalidSave.reason, 'validation_error');
    assert.equal(elements.get('detail-setting-fps-error')?.hidden, false);
    assert.equal(patchCalls, 0);

    // Unsaved-change guard prompts on navigation & beforeunload without discarding edits
    const beforeUnloadRes = mockWin.trigger('beforeunload');
    assert.equal(beforeUnloadRes.prevented, true);
    const navBlocked = ctrl.attemptNavigate({ preventDefault() {} }, 'cameras.html');
    assert.equal(navBlocked, false);
    assert.equal(elements.get('detail-settings-leave-confirm')?.hidden, false);

    // Background silent poll preserves user's unsaved draft & surfaces external change notice
    camRecord = { ...camRecord, resolution: '720p' };
    await ctrl.refresh({ silent: true });
    assert.equal(elements.get('detail-setting-fps')?.value, '22.5');
    assert.equal(ctrl.getState().settingsState.externalUpdateNotice.length > 0, true);

    // Cancel reverts draft & clears errors cleanly
    ctrl.cancelSettings();
    assert.equal(ctrl.getState().settingsState.dirty, false);
    assert.equal(elements.get('detail-setting-resolution')?.value, '720p');
    assert.equal(elements.get('detail-setting-fps')?.value, '15');

    // Valid edit -> duplicate save blocked while in-flight -> authoritative refresh after save
    ctrl.setSettingsDraftField('resolution', '1080p');
    elements.get('btn-detail-fps-30')?.click();
    assert.equal(elements.get('detail-setting-fps')?.value, '30');

    const saveP1 = ctrl.saveSettings();
    const saveP2 = ctrl.saveSettings();
    const resDup = await saveP2;
    assert.equal(resDup.reason, 'already_in_flight');
    assert.equal(patchCalls, 1);

    camRecord = { ...camRecord, resolution: '1080p', fps: 30 };
    resolvePatch({
      ok: true,
      status: 200,
      data: {
        success: true,
        data: {
          camera: camRecord,
          configurationAppliedToDevice: false,
          configurationConfirmedByDevice: false
        }
      }
    });
    const savedDone = await saveP1;
    assert.equal(savedDone.ok, true);
    assert.equal(elements.get('detail-settings-feedback')?.textContent.includes('has not confirmed applying'), true);
    assert.equal(elements.get('detail-setting-reported-resolution')?.textContent.includes('Not reported'), true);

    // Mid-flight 404 (camera deleted/unowned while saving) transitions to fail-closed not_found panel
    ctrl.setSettingsDraftField('cameraName', 'Renamed Before Delete');
    const delSaveP = ctrl.saveSettings();
    resolvePatch({
      ok: false,
      status: 404,
      data: { success: false, error: { code: 'NOT_FOUND', message: 'Camera unavailable' } }
    });
    const delRes = await delSaveP;
    assert.equal(delRes.fatal, true);
    assert.equal(ctrl.getState().status, 'not_found');

    ctrl.dispose();
  });

  it('5. Enforces CSP, Web Storage, non-placeholder audio, and overview/detail static security invariants', () => {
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
      if (filePath.endsWith('.html')) {
        assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(raw), false, `${filePath} must have zero inline scripts`);
        assert.equal(/\son[a-z]+\s*=/i.test(raw), false, `${filePath} must have zero inline event handlers`);
      }
    }

    const detailHtml = fs.readFileSync(path.join(PAGES_DIR, 'camera-details.html'), 'utf8');
    assert.equal(detailHtml.includes('id="detail-settings-section"'), true);
    assert.equal(detailHtml.includes('id="detail-setting-audio-readonly"'), true);
    assert.equal(/type=["']checkbox["'][^>]*audio/i.test(detailHtml), false, 'Must not expose interactive audio checkbox');

    // Existing Phase 23.1–23.7 CameraAPI sanitization strips audioEnabled & protected fields
    const formCheck = CameraAPI.validateCameraConfigForm({
      cameraName: '  Garage  ',
      resolution: '720p',
      fps: 30,
      lensFacing: 'front',
      audioEnabled: true
    });
    assert.equal(formCheck.valid, true);
    assert.deepEqual(formCheck.patch, {
      cameraName: 'Garage',
      resolution: '720p',
      fps: 30,
      lensFacing: 'FRONT'
    });
    assert.equal('audioEnabled' in formCheck.patch, false);
  });
});
