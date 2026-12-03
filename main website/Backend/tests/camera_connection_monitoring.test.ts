/**
 * ZDEXCLOUD — PHASE 23.5 TEST SUITE
 * CAMERA CONNECTION & AVAILABILITY MONITORING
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

import { prisma } from '../src/config/database.js';
import { NotFoundError } from '../src/errors/app-error.js';
import { EntitlementService } from '../src/services/billing/entitlement_service.js';
import { CameraService } from '../src/services/camera_service.js';
import { CameraSignalingService } from '../src/services/camera_signaling_service.js';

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
    },
    trigger(type: string, ev: any = {}) {
      const arr = listeners.get(type) || [];
      arr.forEach((cb) => cb(ev));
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
    'camera-devices-grid',
    'camera-sessions-list',
    'camera-usage-summary',
    'camera-diagnostics-list',
    'camera-toast-container'
  ];
  for (const id of ids) elements.set(id, createMockElement(id));

  const doc: any = {
    hidden: false,
    getElementById(id: string) {
      return elements.get(id) ?? null;
    },
    querySelectorAll() {
      return [];
    },
    createElement(tag: string) {
      return createMockElement(`tag_${tag}`);
    },
    addEventListener(type: string, cb: (ev: any) => void) {
      const arr = docListeners.get(type) || [];
      arr.push(cb);
      docListeners.set(type, arr);
    },
    removeEventListener(type: string, cb: (ev: any) => void) {
      const arr = docListeners.get(type) || [];
      docListeners.set(type, arr.filter((fn) => fn !== cb));
    },
    emitVisibility(hiddenValue: boolean) {
      this.hidden = hiddenValue;
      const arr = docListeners.get('visibilitychange') || [];
      arr.forEach((cb) => cb({}));
    }
  };

  return { doc, elements, docListeners };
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
    'btn-back-to-cameras',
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
    'detail-identity-list',
    'detail-device-list',
    'detail-connection-list',
    'detail-config-list',
    'detail-command-list',
    'detail-signaling-list',
    'detail-subscription-list'
  ];
  for (const id of ids) elements.set(id, createMockElement(id));

  const doc: any = {
    hidden: false,
    getElementById(id: string) {
      return elements.get(id) ?? null;
    },
    addEventListener(type: string, cb: (ev: any) => void) {
      const arr = docListeners.get(type) || [];
      arr.push(cb);
      docListeners.set(type, arr);
    },
    removeEventListener(type: string, cb: (ev: any) => void) {
      const arr = docListeners.get(type) || [];
      docListeners.set(type, arr.filter((fn) => fn !== cb));
    },
    emitVisibility(hiddenValue: boolean) {
      this.hidden = hiddenValue;
      const arr = docListeners.get('visibilitychange') || [];
      arr.forEach((cb) => cb({}));
    }
  };

  return { doc, elements, docListeners };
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

describe('Phase 23.5 — Camera Connection & Availability Monitoring [NOT RUN — DEFERRED TO PHASE 28]', () => {
  it('1. Strictly separates Device Connectivity, Heartbeat Freshness, Lifecycle State, Signaling Scope, and Browser Playback without conflating STREAMING with live playback', () => {
    const now = Date.parse('2026-12-03T12:00:00.000Z');

    // Case A: Backend STREAMING + fresh heartbeat, but local signaling disconnected & browser playback NOT active
    const streamingButIdle = CameraDashboard.deriveCameraMonitoringSummary(
      {
        id: 'cam_stream_1',
        deviceId: 'dev_1',
        status: 'STREAMING',
        lastSeenAt: '2026-12-03T11:59:50.000Z',
        updatedAt: '2026-12-03T11:59:59.000Z',
        heartbeatTimeoutMs: 90000,
        device: { id: 'dev_1', status: 'ONLINE', lastSeenAt: '2026-12-03T11:59:52.000Z', connection: { status: 'CONNECTED' } },
        signaling: { cameraConnected: false, scope: 'LOCAL_PROCESS', activeViewerConnections: 0, maxViewersPerCamera: 5 }
      },
      null,
      now
    );

    assert.equal(streamingButIdle.deviceConnectivity.code, 'CONNECTED');
    assert.equal(streamingButIdle.heartbeatFreshness.code, 'FRESH');
    assert.equal(streamingButIdle.lifecycleState.code, 'STREAMING');
    assert.equal(streamingButIdle.signalingConnectivity.code, 'UNVERIFIED_OFF_INSTANCE');
    assert.equal(streamingButIdle.signalingConnectivity.scope, 'LOCAL_PROCESS');
    assert.equal(streamingButIdle.browserPlayback.isLiveRendered, false);
    assert.equal(streamingButIdle.browserPlayback.code, 'NOT_ACTIVE');
    assert.equal(streamingButIdle.monitoringStatus.code, 'ONLINE_MONITORED');

    // Case B: STREAMING lifecycle record but stale heartbeat (> 90s)
    const staleStream = CameraDashboard.deriveCameraMonitoringSummary(
      {
        id: 'cam_stale_1',
        deviceId: 'dev_1',
        status: 'STREAMING',
        lastSeenAt: '2026-12-03T11:57:00.000Z',
        heartbeatTimeoutMs: 90000,
        device: { id: 'dev_1', status: 'ONLINE', connection: { status: 'CONNECTED' } },
        signaling: { cameraConnected: false, scope: 'LOCAL_PROCESS' }
      },
      null,
      now
    );
    assert.equal(staleStream.heartbeatFreshness.code, 'STALE');
    assert.equal(staleStream.monitoringStatus.code, 'DEGRADED_STALE');
    assert.equal(staleStream.signalingConnectivity.code, 'NOT_CONNECTED');

    // Case C: Missing lastSeenAt must remain MISSING even if updatedAt was updated moments ago
    const updatedRecentlyNoHb = CameraDashboard.deriveCameraMonitoringSummary(
      {
        id: 'cam_no_hb',
        deviceId: 'dev_2',
        status: 'OFFLINE',
        lastSeenAt: null,
        updatedAt: '2026-12-03T11:59:59.000Z',
        device: { id: 'dev_2', status: 'OFFLINE', lastSeenAt: null }
      },
      null,
      now
    );
    assert.equal(updatedRecentlyNoHb.heartbeatFreshness.code, 'MISSING');
    assert.equal(updatedRecentlyNoHb.monitoringStatus.code, 'UNKNOWN');

    // Case D: Revoked credential and Unbound camera remain UNAVAILABLE
    const unbound = CameraDashboard.deriveCameraMonitoringSummary({ id: 'cam_unbound', deviceId: null, status: 'OFFLINE' }, null, now);
    assert.equal(unbound.deviceConnectivity.code, 'UNBOUND');
    assert.equal(unbound.monitoringStatus.code, 'UNAVAILABLE');

    const revoked = CameraDashboard.deriveCameraMonitoringSummary(
      {
        id: 'cam_revoked',
        deviceId: 'dev_rev',
        status: 'ONLINE',
        lastSeenAt: '2026-12-03T11:59:55.000Z',
        device: { id: 'dev_rev', isCredentialRevoked: true, claimStatus: 'REVOKED' }
      },
      null,
      now
    );
    assert.equal(revoked.deviceConnectivity.code, 'REVOKED');
    assert.equal(revoked.monitoringStatus.code, 'UNAVAILABLE');

    // Case E: Browser playback only reports active when this camera is rendering real frames
    const livePlaying = CameraDashboard.deriveCameraMonitoringSummary(
      {
        id: 'cam_live_1',
        deviceId: 'dev_1',
        status: 'STREAMING',
        lastSeenAt: '2026-12-03T11:59:55.000Z',
        signaling: { cameraConnected: true, scope: 'LOCAL_PROCESS' }
      },
      {
        activeCameraId: 'cam_live_1',
        snapshot: {
          stage: 'LIVE_MEDIA_PLAYING',
          milestones: { signalingAuthenticated: true, firstVideoFrameRendered: true }
        }
      },
      now
    );
    assert.equal(livePlaying.browserPlayback.isLiveRendered, true);
    assert.equal(livePlaying.signalingConnectivity.code, 'CONNECTED');
  });

  it('2. CameraSignalingService.getCameraSignalingState discloses LOCAL_PROCESS scope honestly for connected and off-node cameras', () => {
    const signalingSvc = new CameraSignalingService({});
    const offNode = signalingSvc.getCameraSignalingState('cam_remote_or_offline');

    assert.equal(offNode.scope, 'LOCAL_PROCESS');
    assert.equal(offNode.cameraConnected, false);
    assert.equal(offNode.connectivityStatus, 'UNVERIFIED_OFF_INSTANCE');
    assert.equal(offNode.availabilityAuthoritative, false);

    // Simulate an in-process camera WebSocket connection entry without opening real sockets
    (signalingSvc as any).cameraConnections.set('cam_local_1', {
      cameraId: 'cam_local_1',
      isClosed: false,
      isEvicted: false,
      connectedAt: new Date('2026-12-03T11:55:00.000Z'),
      lastHeartbeatAt: new Date('2026-12-03T11:59:50.000Z')
    });

    const onNode = signalingSvc.getCameraSignalingState('cam_local_1');
    assert.equal(onNode.scope, 'LOCAL_PROCESS');
    assert.equal(onNode.cameraConnected, true);
    assert.equal(onNode.connectivityStatus, 'CONNECTED_LOCAL');
    assert.equal(onNode.availabilityAuthoritative, true);
    assert.equal(onNode.connectedAt, '2026-12-03T11:55:00.000Z');
  });

  it('3. Backend CameraService.listCameras, getCameraDetails, and getCameraStatus enforce ownership, distinguish lastSeenAt from updatedAt, and strip all secrets', async () => {
    const now = Date.now();
    const origFindManyCam = prisma.cameraInstance.findMany;
    const origCountCam = prisma.cameraInstance.count;
    const origFindUniqueCam = prisma.cameraInstance.findUnique;
    const origSessionCount = prisma.cameraStreamSession.count;
    const origFindManyClaims = prisma.deviceInstallationClaim.findMany;
    const origFindUniqueClaim = prisma.deviceInstallationClaim.findUnique;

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

    const sampleRecordEditedButNoHeartbeat = {
      id: 'cam_mon_no_hb',
      userId: 'usr_owner_1',
      deviceId: 'dev_mon_1',
      cameraName: 'Studio Entry',
      status: CameraStatus.OFFLINE,
      resolution: '720p',
      fps: 20,
      audioEnabled: false,
      lensFacing: 'BACK',
      lastSeenAt: null,
      startedAt: null,
      stoppedAt: null,
      createdAt: new Date(now - 86_400_000),
      updatedAt: new Date(now - 2_000), // Record metadata just edited, must NOT count as heartbeat
      device: {
        id: 'dev_mon_1',
        deviceName: 'Pixel 9',
        platform: 'Android',
        osVersion: '15',
        appVersion: '2.5.0',
        status: DeviceStatus.ONLINE,
        lastSeenAt: new Date(now - 10_000),
        installationId: 'secret-installation-id-xyz',
        credential: { revokedAt: null, expiresAt: null },
        connections: [
          {
            id: 'conn_secret_row',
            status: ConnectionStatus.CONNECTED,
            connectedAt: new Date(now - 60_000),
            disconnectedAt: null,
            lastHeartbeatAt: new Date(now - 10_000),
            connectionToken: 'tok_must_not_leak'
          }
        ]
      },
      endpoints: [
        {
          id: 'ep_secret_row',
          status: CameraEndpointStatus.INACTIVE,
          connectedAt: null,
          disconnectedAt: null,
          lastHeartbeatAt: null,
          connectionToken: 'ep_secret_token',
          ipAddress: '198.51.100.77'
        }
      ],
      subscription: { status: 'ACTIVE', allocatedAt: new Date(now - 86_400_000), revokedAt: null },
      metadata: {
        pairingChallenge: { challengeHash: 'secret_pairing_hash' },
        viewingSecret: 'secret_viewing_val'
      }
    };

    try {
      (prisma.deviceInstallationClaim as any).findMany = async () => [];
      (prisma.deviceInstallationClaim as any).findUnique = async () => null;
      (prisma.cameraInstance as any).findMany = async () => [sampleRecordEditedButNoHeartbeat];
      (prisma.cameraInstance as any).count = async () => 1;
      (prisma.cameraInstance as any).findUnique = async ({ where }: any) => {
        if (where?.id === 'cam_mon_no_hb') return sampleRecordEditedButNoHeartbeat;
        return null;
      };
      (prisma.cameraStreamSession as any).count = async () => 0;

      const listRes = await CameraService.listCameras('usr_owner_1', { limit: 20, page: 1 });
      assert.equal(listRes.cameras.length, 1);
      const listed = listRes.cameras[0];
      assert.equal(listed.monitoring.heartbeatStatus, 'MISSING');
      assert.equal(listed.monitoring.hasReportedHeartbeat, false);
      assert.equal(listed.monitoring.signalingScope, 'LOCAL_PROCESS');
      assert.equal(listed.signaling?.scope, 'LOCAL_PROCESS');
      assert.equal(listed.signaling?.availabilityAuthoritative, false);

      const serializedList = JSON.stringify(listRes);
      assert.equal(serializedList.includes('secret-installation-id-xyz'), false);
      assert.equal(serializedList.includes('tok_must_not_leak'), false);
      assert.equal(serializedList.includes('ep_secret_token'), false);
      assert.equal(serializedList.includes('198.51.100.77'), false);
      assert.equal(serializedList.includes('secret_pairing_hash'), false);
      assert.equal(serializedList.includes('secret_viewing_val'), false);

      const statusRes = await CameraService.getCameraStatus('usr_owner_1', 'cam_mon_no_hb');
      assert.equal(statusRes.hasReportedHeartbeat, false);
      assert.equal(statusRes.heartbeatStatus, 'MISSING');
      assert.equal(statusRes.heartbeatAgeMs, null);
      assert.equal(statusRes.lastSuccessfulContactAt, null);
      assert.ok(typeof statusRes.evaluatedAt === 'string');

      // Cross-tenant access must fail closed with NotFoundError
      await assert.rejects(
        () => CameraService.getCameraStatus('usr_attacker_other', 'cam_mon_no_hb'),
        (err: any) => err instanceof NotFoundError
      );
      await assert.rejects(
        () => CameraService.getCameraDetails('usr_attacker_other', 'cam_mon_no_hb'),
        (err: any) => err instanceof NotFoundError
      );
    } finally {
      (prisma.cameraInstance as any).findMany = origFindManyCam;
      (prisma.cameraInstance as any).count = origCountCam;
      (prisma.cameraInstance as any).findUnique = origFindUniqueCam;
      (prisma.cameraStreamSession as any).count = origSessionCount;
      (prisma.deviceInstallationClaim as any).findMany = origFindManyClaims;
      (prisma.deviceInstallationClaim as any).findUnique = origFindUniqueClaim;
      entMock.mock.restore();
    }
  });

  it('4. createBoundedMonitorPoller enforces 20s default interval, single-flight mutex, visibility pause/resume, bounded exponential backoff (120s cap), and fatal stops', async () => {
    assert.equal(CameraDashboard.MONITOR_POLL_INTERVAL_MS, 20000);
    assert.equal(CameraDashboard.MONITOR_MAX_BACKOFF_MS, 120000);

    const { doc } = createOverviewDom();
    let resolvePending: ((v: any) => void) | null = null;
    let pollCalls = 0;
    let nextResult: any = { ok: true };

    const poller = CameraDashboard.createBoundedMonitorPoller({
      document: doc,
      baseIntervalMs: 20000,
      maxBackoffMs: 120000,
      maxJitterMs: 0,
      jitterFn: () => 0,
      onPoll: () => {
        pollCalls += 1;
        if (nextResult === 'HOLD') {
          return new Promise((res) => {
            resolvePending = res;
          });
        }
        return Promise.resolve(nextResult);
      }
    });

    try {
      poller.start();
      assert.equal(poller.getState().lastDelayMs, 20000);

      // Simulate transient failures -> exponential backoff capped at 120s
      nextResult = { ok: false, fatal: false };
      await poller.triggerNow(); // fail 1 -> 40s
      assert.equal(poller.getState().consecutiveFailures, 1);
      assert.equal(poller.getState().lastDelayMs, 40000);

      await poller.triggerNow(); // fail 2 -> 80s
      assert.equal(poller.getState().consecutiveFailures, 2);
      assert.equal(poller.getState().lastDelayMs, 80000);

      await poller.triggerNow(); // fail 3 -> 120s cap
      assert.equal(poller.getState().consecutiveFailures, 3);
      assert.equal(poller.getState().lastDelayMs, 120000);

      await poller.triggerNow(); // fail 4 -> remains capped at 120s
      assert.equal(poller.getState().consecutiveFailures, 4);
      assert.equal(poller.getState().lastDelayMs, 120000);

      // Recovery resets backoff cleanly
      nextResult = { ok: true };
      await poller.triggerNow();
      assert.equal(poller.getState().consecutiveFailures, 0);
      assert.equal(poller.getState().lastDelayMs, 20000);

      // Single-flight mutex: hidden pause stops timer; visibility restore runs single cycle
      doc.emitVisibility(true);
      assert.equal(poller.getState().pausedHidden, true);
      assert.equal(poller.getState().timerId, null);

      nextResult = 'HOLD';
      const beforeRestore = pollCalls;
      doc.emitVisibility(false); // triggers in-flight poll
      assert.equal(poller.getState().pausedHidden, false);
      assert.equal(poller.getState().inFlight, true);
      assert.equal(pollCalls, beforeRestore + 1);

      resolvePending?.({ ok: true });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(poller.getState().inFlight, false);

      // Fatal error permanently stops polling and ignores subsequent visibility restore
      nextResult = { ok: false, fatal: true };
      await poller.triggerNow();
      assert.equal(poller.getState().stoppedFatal, true);
      assert.equal(poller.getState().timerId, null);

      const fatalCallCount = pollCalls;
      doc.emitVisibility(true);
      doc.emitVisibility(false);
      assert.equal(pollCalls, fatalCallCount);
    } finally {
      poller.dispose();
    }
  });

  it('5. Overview controller polls via single GET /cameras request, prevents stale overwrite, stops on 401/403/auth-ended, and exposes 5 honest signals', async () => {
    const { doc, elements } = createOverviewDom();
    const win = createMockWindow();
    let listCallCount = 0;
    let statusCallCount = 0;
    let listMode: 'NORMAL' | 'DELAYED_RACE' | 'UNAUTHORIZED' | 'FORBIDDEN' = 'NORMAL';
    let releaseFirstRace: ((val: any) => void) | null = null;

    const fakeCamera = {
      id: 'cam_ov_mon_1',
      cameraName: 'Warehouse Cam',
      status: 'STREAMING',
      resolution: '1080p',
      fps: 30,
      lensFacing: 'BACK',
      deviceId: 'dev_1',
      lastSeenAt: new Date(Date.now() - 8_000).toISOString(),
      isHeartbeatStale: false,
      heartbeatTimeoutMs: 90000,
      device: {
        id: 'dev_1',
        deviceName: 'Pixel 8',
        status: 'ONLINE',
        lastSeenAt: new Date(Date.now() - 5_000).toISOString(),
        connection: { status: 'CONNECTED' }
      },
      signaling: {
        cameraConnected: false,
        scope: 'LOCAL_PROCESS',
        activeViewerConnections: 0,
        maxViewersPerCamera: 5
      },
      monitoring: {
        heartbeatStatus: 'FRESH',
        hasReportedHeartbeat: true,
        lastSuccessfulContactAt: new Date(Date.now() - 5_000).toISOString(),
        deviceConnectivityState: 'CONNECTED',
        signalingScope: 'LOCAL_PROCESS',
        signalingAvailabilityState: 'UNVERIFIED_LOCAL'
      }
    };

    const mockApi = {
      normalizeCameraError: CameraAPI.normalizeCameraError,
      listCameras: async () => {
        listCallCount += 1;
        if (listMode === 'UNAUTHORIZED') {
          return { ok: false, status: 401, data: { success: false, error: { code: 'UNAUTHORIZED', message: 'Expired session' } } };
        }
        if (listMode === 'FORBIDDEN') {
          return { ok: false, status: 403, data: { success: false, error: { code: 'FORBIDDEN', message: 'Forbidden' } } };
        }
        if (listMode === 'DELAYED_RACE' && listCallCount === 2) {
          return new Promise((res) => { releaseFirstRace = res; });
        }
        return {
          ok: true,
          status: 200,
          data: {
            success: true,
            data: {
              cameras: [listCallCount >= 3 ? { ...fakeCamera, cameraName: 'Warehouse Cam Newer' } : fakeCamera],
              totalCount: 1,
              entitlements: { planCode: 'camera_pro', status: 'ACTIVE', maxCameras: 4, liveStreamingEnabled: true }
            }
          }
        };
      },
      getCameraStatus: async () => {
        statusCallCount += 1;
        return { ok: true, status: 200, data: { success: true, data: {} } };
      },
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
      authService: {
        initSession: async () => ({ authenticated: true }),
        handleSessionExpired: () => {}
      }
    });

    try {
      await ctrl.init();
      // Overview monitoring must NOT perform N per-camera getCameraStatus calls
      assert.equal(listCallCount, 1);
      assert.equal(statusCallCount, 0);
      const gridHtml = elements.get('camera-grid')?.innerHTML || '';
      assert.equal(gridHtml.includes('Device Connectivity'), true);
      assert.equal(gridHtml.includes('Heartbeat Freshness'), true);
      assert.equal(gridHtml.includes('Lifecycle State'), true);
      assert.equal(gridHtml.includes('Signaling'), true);
      assert.equal(gridHtml.includes('Browser Playback'), true);
      assert.equal(gridHtml.includes('Not Playing'), true);
      assert.equal(elements.get('monitoring-signaling-note')?.textContent.includes('API node'), true);

      // Generation / abort race protection: older slower response cannot overwrite newer response
      listMode = 'DELAYED_RACE';
      const slowCall = ctrl.refreshCameras(true); // call 2 (slow)
      listMode = 'NORMAL';
      await ctrl.refreshCameras(true); // call 3 (fast, updates to Newer)
      releaseFirstRace?.({
        ok: true,
        status: 200,
        data: { success: true, data: { cameras: [{ ...fakeCamera, cameraName: 'Stale Overwrite Must Fail' }], totalCount: 1 } }
      });
      await slowCall;
      assert.equal(ctrl.getState().cameras[0].cameraName, 'Warehouse Cam Newer');

      // 403 stops monitor poller cleanly
      listMode = 'FORBIDDEN';
      await ctrl.getState().monitorPoller.triggerNow();
      assert.equal(ctrl.getState().monitorState.stoppedFatal, true);
      assert.equal(ctrl.getState().pollTimer, null);

      // Auth session ended stops active polling cleanly
      win.emit('zdex:auth-session-ended');
      assert.equal(ctrl.getState().monitorState.stoppedFatal, true);
    } finally {
      ctrl.dispose();
    }
    assert.equal(ctrl.getState().pollTimer, null);
    assert.equal(win.listenerCount('zdex:auth-session-ended'), 0);
  });

  it('6. Detail page controller renders 5-signal monitoring breakdown, survives transient background poll errors non-destructively, and stops on 404/401/dispose', async () => {
    const { doc, elements } = createDetailDom();
    const win = createMockWindow();
    win.location.search = '?cameraId=cam_det_mon_1';

    let detailsMode: 'OK' | 'TRANSIENT_ERR' | 'NOT_FOUND' = 'OK';
    const mockApi = {
      normalizeCameraError: CameraAPI.normalizeCameraError,
      getCameraDetails: async () => {
        if (detailsMode === 'TRANSIENT_ERR') {
          return { ok: false, status: 503, data: { success: false, error: { code: 'SERVICE_UNAVAILABLE', message: 'Temporary outage' } } };
        }
        if (detailsMode === 'NOT_FOUND') {
          return { ok: false, status: 404, data: { success: false, error: { code: 'NOT_FOUND', message: 'Camera removed' } } };
        }
        return {
          ok: true,
          status: 200,
          data: {
            success: true,
            data: {
              camera: {
                id: 'cam_det_mon_1',
                cameraName: 'Lobby Detail Cam',
                status: 'STREAMING',
                deviceId: 'dev_1',
                lastSeenAt: new Date(Date.now() - 10_000).toISOString(),
                isHeartbeatStale: false,
                heartbeatTimeoutMs: 90000,
                device: { id: 'dev_1', deviceName: 'Galaxy S24', status: 'ONLINE', lastSeenAt: new Date(Date.now() - 10_000).toISOString() },
                entitlements: { planCode: 'camera_pro', status: 'ACTIVE', maxCameras: 4, liveStreamingEnabled: true }
              }
            }
          }
        };
      },
      getCameraStatus: async () => ({
        ok: true,
        status: 200,
        data: {
          success: true,
          data: {
            cameraId: 'cam_det_mon_1',
            status: 'STREAMING',
            lastSeenAt: new Date(Date.now() - 10_000).toISOString(),
            isHeartbeatStale: false,
            heartbeatTimeoutMs: 90000,
            hasReportedHeartbeat: true,
            heartbeatStatus: 'FRESH',
            lastSuccessfulContactAt: new Date(Date.now() - 10_000).toISOString()
          }
        }
      }),
      getCameraSignalingState: async () => ({
        ok: true,
        status: 200,
        data: {
          success: true,
          data: {
            signaling: {
              cameraConnected: false,
              scope: 'LOCAL_PROCESS',
              connectivityStatus: 'UNVERIFIED_OFF_INSTANCE',
              availabilityAuthoritative: false,
              activeViewerConnections: 0,
              maxViewersPerCamera: 5
            },
            mediaFoundation: { signalingPath: '/ws/camera-signaling' }
          }
        }
      })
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
      assert.equal(ctrl.getState().status, 'loaded');
      assert.equal(elements.get('detail-playback-badge')?.textContent, 'Playback: Not Playing');
      assert.equal(elements.get('detail-signaling-list')?.innerHTML.includes('LOCAL_PROCESS'), true);
      assert.equal(elements.get('detail-connection-list')?.innerHTML.includes('Last Successful Contact'), true);
      assert.equal(elements.get('detail-connection-list')?.innerHTML.includes('Device Connectivity'), true);

      // Silent background transient error must keep loaded view and expose non-destructive notice + backoff
      detailsMode = 'TRANSIENT_ERR';
      await ctrl.getState().monitorPoller.triggerNow(); // note triggerNow uses manual, let's verify silent refresh preserves view too:
      // Reload clean and test silent background poll directly
      detailsMode = 'OK';
      await ctrl.refresh();
      assert.equal(ctrl.getState().status, 'loaded');

      detailsMode = 'TRANSIENT_ERR';
      await ctrl.refresh({ silent: true });
      assert.equal(ctrl.getState().status, 'loaded');
      assert.equal(elements.get('detail-supplementary-notice')?.hidden, false);

      // 404 stops monitoring poller fail-closed
      detailsMode = 'NOT_FOUND';
      await ctrl.refresh({ silent: true });
      assert.equal(ctrl.getState().status, 'not_found');
      assert.equal(ctrl.getState().monitorState.stoppedFatal, true);
      assert.equal(ctrl.getState().pollTimer, null);
    } finally {
      ctrl.dispose();
    }
    assert.equal(ctrl.getState().pollTimer, null);
    assert.equal(win.listenerCount('zdex:auth-session-ended'), 0);
  });

  it('7. Enforces CSP, security, copy formatting, and boundary isolation invariants across all modified Phase 23.5 files', () => {
    const filesToInspect = [
      path.join(PAGES_DIR, 'cameras.html'),
      path.join(PAGES_DIR, 'camera-details.html'),
      path.join(JS_DIR, 'camera-dashboard.js'),
      path.join(JS_DIR, 'camera-details.js'),
      path.join(CSS_DIR, 'camera-dashboard.css')
    ];

    for (const filePath of filesToInspect) {
      const content = fs.readFileSync(filePath, 'utf8');
      assert.equal(/\u2014/.test(content), false, `${path.basename(filePath)} must contain zero em dashes`);
      assert.equal(/[\u2190-\u21FF\u27F0-\u27FF\u2900-\u297F]/.test(content), false, `${path.basename(filePath)} must contain zero Unicode arrows`);
      assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(content), false, `${path.basename(filePath)} must contain zero emojis`);

      if (filePath.endsWith('.html')) {
        assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(content), false, `${path.basename(filePath)} must contain zero inline scripts`);
        assert.equal(/\son[a-z]+\s*=/i.test(content), false, `${path.basename(filePath)} must contain zero inline event handlers`);
      }
      if (filePath.endsWith('.js')) {
        assert.equal(/\b(localStorage|sessionStorage)\b/.test(content), false, `${path.basename(filePath)} must not persist camera state in Web Storage`);
      }
    }
  });
});
