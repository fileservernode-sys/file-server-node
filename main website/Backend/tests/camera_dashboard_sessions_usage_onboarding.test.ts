/**
 * ZDEXCLOUD — PHASE 23.2 TEST SUITE
 * ACTIVE VIEWER SESSIONS, REMOTE REVOCATION, HISTORICAL USAGE ANALYTICS,
 * CAMERA ONBOARDING GUIDANCE & MULTI-CAMERA DIAGNOSTICS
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
import { CameraStatus, CameraStreamSessionStatus, CameraUsageCategory } from '@prisma/client';

import { buildApp } from '../src/app.js';
import { prisma } from '../src/config/database.js';
import { NotFoundError } from '../src/errors/app-error.js';
import { EntitlementService } from '../src/services/billing/entitlement_service.js';
import { CameraService } from '../src/services/camera_service.js';
import { defaultCameraSignalingService } from '../src/services/camera_signaling_service.js';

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
    title: '',
    className: '',
    classList: { toggle: () => {}, add: () => {}, remove: () => {} },
    children: [] as any[],
    appendChild(c: any) { this.children.push(c); return c; },
    addEventListener(type: string, cb: (ev: any) => void) {
      const arr = listeners.get(type) || [];
      arr.push(cb);
      listeners.set(type, arr);
    },
    pause() {},
    reset() {}
  };
}

describe('Phase 23.2 — Viewer Sessions, Revocation, Usage Analytics, Onboarding & Diagnostics', () => {
  it('1. CameraService.listViewingSessions enforces ownership, hides sessionTokenHash/metadata, and separates DB state from live signaling', async () => {
    const now = Date.now();
    const originalFindUniqueCam = prisma.cameraInstance.findUnique;
    const originalFindManySess = prisma.cameraStreamSession.findMany;
    const originalCountSess = prisma.cameraStreamSession.count;

    // Cross-user camera fails closed with 404 NotFoundError
    (prisma.cameraInstance as any).findUnique = async () => ({ id: 'cam_other', userId: 'usr_attacker' });
    await assert.rejects(
      () => CameraService.listViewingSessions('usr_owner', { cameraId: 'cam_other' }),
      (err: any) => err instanceof NotFoundError
    );

    let capturedSelect: any = null;
    (prisma.cameraInstance as any).findUnique = async () => ({ id: 'cam_1', userId: 'usr_owner' });
    (prisma.cameraStreamSession as any).findMany = async (args: any) => {
      capturedSelect = args.select;
      return [
        {
          id: 'cses_live_ws_123456',
          cameraInstanceId: 'cam_1',
          status: CameraStreamSessionStatus.ACTIVE,
          transportType: 'P2P',
          protocol: 'WEBRTC',
          startedAt: new Date(now - 20_000),
          endedAt: null,
          expiresAt: new Date(now + 600_000),
          durationSeconds: 0,
          terminationReason: null,
          createdAt: new Date(now - 25_000),
          updatedAt: new Date(now - 5_000),
          cameraInstance: { id: 'cam_1', cameraName: 'Front Porch', status: CameraStatus.STREAMING }
        },
        {
          id: 'cses_db_only_789012',
          cameraInstanceId: 'cam_1',
          status: CameraStreamSessionStatus.ACTIVE,
          transportType: 'TURN_RELAY',
          protocol: 'WEBRTC',
          startedAt: new Date(now - 30_000),
          endedAt: null,
          expiresAt: new Date(now + 500_000),
          durationSeconds: 0,
          terminationReason: null,
          createdAt: new Date(now - 30_000),
          updatedAt: new Date(now - 30_000),
          cameraInstance: { id: 'cam_1', cameraName: 'Front Porch', status: CameraStatus.ONLINE }
        },
        {
          id: 'cses_expired_000001',
          cameraInstanceId: 'cam_1',
          status: CameraStreamSessionStatus.ACTIVE,
          transportType: 'P2P',
          protocol: 'WEBRTC',
          startedAt: new Date(now - 900_000),
          endedAt: null,
          expiresAt: new Date(now - 5_000),
          durationSeconds: 0,
          terminationReason: null,
          createdAt: new Date(now - 900_000),
          updatedAt: new Date(now - 900_000),
          cameraInstance: { id: 'cam_1', cameraName: 'Front Porch', status: CameraStatus.ONLINE }
        }
      ];
    };
    (prisma.cameraStreamSession as any).count = async () => 3;

    const sigMock = mock.method(
      defaultCameraSignalingService,
      'getViewerSessionRuntimeState',
      (sessionId: string) => ({
        signalingConnected: sessionId === 'cses_live_ws_123456',
        connectedAt: sessionId === 'cses_live_ws_123456' ? new Date(now - 18_000).toISOString() : null,
        lastHeartbeatAt: sessionId === 'cses_live_ws_123456' ? new Date(now - 2_000).toISOString() : null
      })
    );

    try {
      const res = await CameraService.listViewingSessions('usr_owner', {
        cameraId: 'cam_1',
        includeInactive: true,
        page: 1,
        limit: 20
      });

      assert.equal(capturedSelect.sessionTokenHash, undefined);
      assert.equal(capturedSelect.metadata, undefined);
      assert.equal(capturedSelect.viewerUserId, undefined);

      assert.equal(res.sessions.length, 3);
      assert.equal(res.signalingConnectedCount, 1);

      const sLive = res.sessions[0];
      assert.equal(sLive.effectiveState, 'ACTIVE_SIGNALING_CONNECTED');
      assert.equal(sLive.signalingConnected, true);
      assert.equal(sLive.isRevocable, true);

      // Database ACTIVE without WebSocket must NOT appear as live-connected
      const sDbOnly = res.sessions[1];
      assert.equal(sDbOnly.dbStatus, 'ACTIVE');
      assert.equal(sDbOnly.signalingConnected, false);
      assert.equal(sDbOnly.effectiveState, 'PENDING_OR_DISCONNECTED');

      // Expired non-reconciled row reports EXPIRED truthfully
      const sExp = res.sessions[2];
      assert.equal(sExp.isExpired, true);
      assert.equal(sExp.effectiveState, 'EXPIRED');
      assert.equal(sExp.isRevocable, false);
    } finally {
      (prisma.cameraInstance as any).findUnique = originalFindUniqueCam;
      (prisma.cameraStreamSession as any).findMany = originalFindManySess;
      (prisma.cameraStreamSession as any).count = originalCountSess;
      sigMock.mock.restore();
    }
  });

  it('2. CameraService.revokeViewingSession handles active, already-revoked, ended, expired, and unauthorized sessions truthfully', async () => {
    const now = Date.now();
    const originalFindUniqueSess = prisma.cameraStreamSession.findUnique;
    const originalTx = prisma.$transaction;

    const notifyMock = mock.method(defaultCameraSignalingService, 'notifySessionRevoked', () => {});
    const auditMock = mock.method(CameraService as any, 'recordAuditEventWithTx', async () => {});

    let currentMockRow: any = null;
    (prisma.cameraStreamSession as any).findUnique = async () => currentMockRow;
    (prisma as any).$transaction = async (fn: any) => {
      const tx = {
        cameraStreamSession: {
          update: async (args: any) => {
            currentMockRow = { ...currentMockRow, ...args.data };
            return currentMockRow;
          },
          count: async () => 0
        },
        cameraInstance: {
          findUnique: async () => ({ id: 'cam_1', userId: 'usr_owner', status: CameraStatus.ONLINE }),
          update: async () => ({})
        },
        cameraAccessAuditEvent: {
          create: async () => ({})
        }
      };
      return fn(tx);
    };

    try {
      // Unowned session -> NotFoundError (anti-enumeration 404)
      currentMockRow = {
        id: 'cses_x',
        cameraInstanceId: 'cam_x',
        viewerUserId: 'usr_other',
        status: CameraStreamSessionStatus.ACTIVE,
        expiresAt: new Date(now + 60_000),
        cameraInstance: { id: 'cam_x', userId: 'usr_other' }
      };
      await assert.rejects(
        () => CameraService.revokeViewingSession('usr_owner', 'cses_x'),
        (e: any) => e instanceof NotFoundError
      );

      // Already REVOKED -> idempotent without rewriting history
      currentMockRow = {
        id: 'cses_rev',
        cameraInstanceId: 'cam_1',
        viewerUserId: 'usr_owner',
        status: CameraStreamSessionStatus.REVOKED,
        endedAt: new Date(now - 10_000),
        expiresAt: new Date(now + 60_000),
        cameraInstance: { id: 'cam_1', userId: 'usr_owner' }
      };
      const alreadyRevRes = await CameraService.revokeViewingSession('usr_owner', 'cses_rev');
      assert.equal(alreadyRevRes.alreadyRevoked, true);
      assert.equal(alreadyRevRes.status, CameraStreamSessionStatus.REVOKED);

      // Already ENDED -> preserved as ENDED
      currentMockRow = {
        id: 'cses_ended',
        cameraInstanceId: 'cam_1',
        viewerUserId: 'usr_owner',
        status: CameraStreamSessionStatus.ENDED,
        endedAt: new Date(now - 5_000),
        expiresAt: new Date(now + 60_000),
        cameraInstance: { id: 'cam_1', userId: 'usr_owner' }
      };
      const alreadyEndedRes = await CameraService.revokeViewingSession('usr_owner', 'cses_ended');
      assert.equal(alreadyEndedRes.alreadyEnded, true);
      assert.equal(alreadyEndedRes.status, CameraStreamSessionStatus.ENDED);

      // Expired but un-reconciled -> marked TIMED_OUT (not falsely REVOKED)
      currentMockRow = {
        id: 'cses_exp',
        cameraInstanceId: 'cam_1',
        viewerUserId: 'usr_owner',
        status: CameraStreamSessionStatus.ACTIVE,
        expiresAt: new Date(now - 1_000),
        cameraInstance: { id: 'cam_1', userId: 'usr_owner' }
      };
      const expRes = await CameraService.revokeViewingSession('usr_owner', 'cses_exp');
      assert.equal(expRes.alreadyEnded, true);
      assert.equal(expRes.status, CameraStreamSessionStatus.TIMED_OUT);
    } finally {
      (prisma.cameraStreamSession as any).findUnique = originalFindUniqueSess;
      (prisma as any).$transaction = originalTx;
      notifyMock.mock.restore();
      auditMock.mock.restore();
    }
  });

  it('3. CameraService.getUsageRecords respects UTC date bounds, formats metered streaming minutes cleanly, and distinguishes unpopulated usage', async () => {
    const originalFindMany = prisma.cameraUsageRecord.findMany;
    const originalCount = prisma.cameraUsageRecord.count;
    const originalGroupBy = (prisma.cameraUsageRecord as any).groupBy;
    const entMock = mock.method(EntitlementService, 'resolveUserEntitlements', async () => ({
      camera: {
        productType: 'CAMERA',
        planCode: 'camera_basic',
        status: 'ACTIVE',
        liveStreamingEnabled: true,
        recordingEnabled: false
      }
    }));

    let capturedWhere: any = null;
    (prisma.cameraUsageRecord as any).findMany = async (args: any) => {
      capturedWhere = args.where;
      return [];
    };
    (prisma.cameraUsageRecord as any).count = async () => 0;
    (prisma.cameraUsageRecord as any).groupBy = async () => [];

    try {
      const emptyRes = await CameraService.getUsageRecords('usr_owner', {
        from: '2026-12-01',
        to: '2026-12-03',
        category: CameraUsageCategory.STREAMING_SECONDS
      });
      assert.equal(capturedWhere.periodStart.gte.toISOString(), '2026-12-01T00:00:00.000Z');
      assert.equal(capturedWhere.periodStart.lte.toISOString(), '2026-12-03T23:59:59.999Z');
      assert.equal(emptyRes.meteringAvailable, false);
      assert.equal(emptyRes.summary.meteredStreamingSeconds, null);
      assert.equal(emptyRes.summary.meteredStreamingMinutes, null);

      (prisma.cameraUsageRecord as any).findMany = async () => [
        {
          id: 'cur_1',
          cameraInstanceId: 'cam_1',
          cameraInstance: { id: 'cam_1', cameraName: 'Porch' },
          category: CameraUsageCategory.STREAMING_SECONDS,
          quantity: 180n,
          unit: 'SECONDS',
          periodStart: new Date('2026-12-02T00:00:00.000Z'),
          periodEnd: new Date('2026-12-02T23:59:59.000Z'),
          createdAt: new Date('2026-12-03T00:00:00.000Z')
        }
      ];
      (prisma.cameraUsageRecord as any).count = async () => 1;
      (prisma.cameraUsageRecord as any).groupBy = async () => [
        { category: CameraUsageCategory.STREAMING_SECONDS, _sum: { quantity: 180n } }
      ];

      const populatedRes = await CameraService.getUsageRecords('usr_owner', {});
      assert.equal(populatedRes.meteringAvailable, true);
      assert.equal(populatedRes.summary.meteredStreamingSeconds, '180');
      assert.equal(populatedRes.summary.meteredStreamingMinutes, 3);
      assert.equal(populatedRes.usageRecords[0].cameraName, 'Porch');
    } finally {
      (prisma.cameraUsageRecord as any).findMany = originalFindMany;
      (prisma.cameraUsageRecord as any).count = originalCount;
      (prisma.cameraUsageRecord as any).groupBy = originalGroupBy;
      entMock.mock.restore();
    }
  });

  it('4. Routes register /cameras/sessions before /cameras/:cameraId and preserve strict Camera CSP headers', async () => {
    const routesSrc = fs.readFileSync(path.resolve(__dirname, '../src/routes/camera.ts'), 'utf8');
    const sessionsRoutePos = routesSrc.indexOf("'/cameras/sessions'");
    const cameraParamPos = routesSrc.indexOf("'/cameras/:cameraId'");
    assert.equal(sessionsRoutePos > 0 && cameraParamPos > sessionsRoutePos, true, '/cameras/sessions must be registered before /cameras/:cameraId');
    assert.equal(routesSrc.includes("'/cameras/:cameraId/sessions'"), true);

    const app = await buildApp();
    try {
      const sessRes = await app.inject({ method: 'GET', url: '/api/v1/cameras/sessions' });
      assert.equal(sessRes.statusCode, 401);
      assert.equal(String(sessRes.headers['content-security-policy']).includes("script-src 'self'"), true);
      assert.equal(sessRes.headers['x-frame-options'], 'DENY');
      assert.equal(sessRes.headers['referrer-policy'], 'no-referrer');

      const usageRes = await app.inject({ method: 'GET', url: '/api/v1/cameras/usage' });
      assert.equal(usageRes.statusCode, 401);
      assert.equal(String(usageRes.headers['content-security-policy']).includes("frame-ancestors 'none'"), true);
    } finally {
      await app.close();
    }
  });

  it('5. CameraAPI Phase 23.2 wrappers handle session queries, usage routes, single-flight revocation dedupe, and pairing errors', async () => {
    const calls: Array<{ ep: string; method: string }> = [];
    const mockReq = async (ep: string, method: string) => {
      calls.push({ ep, method });
      await new Promise((r) => setTimeout(r, 15));
      return { ok: true, status: 200, data: { success: true, data: {} } };
    };

    await CameraAPI.listViewingSessions({ includeInactive: true, page: 2, limit: 10 }, { requestApi: mockReq });
    await CameraAPI.listViewingSessions({ cameraId: 'cam_abc', status: 'ACTIVE' }, { requestApi: mockReq });
    await CameraAPI.getUsageRecords({ cameraId: 'cam_abc', category: 'ALL', from: '2026-12-01' }, { requestApi: mockReq });

    // Concurrent identical revoke requests deduplicate via single-flight map
    await Promise.all([
      CameraAPI.revokeViewingSession('cam_abc', 'cses_999', 'OWNER_STOP', { requestApi: mockReq }),
      CameraAPI.revokeViewingSession('cam_abc', 'cses_999', 'OWNER_STOP', { requestApi: mockReq })
    ]);

    assert.equal(calls[0].ep, '/cameras/sessions?includeInactive=true&limit=10&page=2');
    assert.equal(calls[1].ep, '/cameras/cam_abc/sessions?status=ACTIVE');
    assert.equal(calls[2].ep, '/cameras/cam_abc/usage?from=2026-12-01');
    const revokeCalls = calls.filter((c) => c.ep === '/cameras/cam_abc/sessions/cses_999/revoke');
    assert.equal(revokeCalls.length, 1);

    const expPairingErr = CameraAPI.normalizeCameraError({
      data: { error: { code: 'PAIRING_TOKEN_EXPIRED' } }
    });
    assert.equal(expPairingErr.code, 'PAIRING_TOKEN_EXPIRED');
    assert.equal(expPairingErr.retryable, true);
  });

  it('6. Dashboard pure helpers & controller flows render sessions, safe revocation confirmation, usage honesty, diagnostics & onboarding', async () => {
    // (a) Truthful session classifier never equates DB ACTIVE alone with signaling connected
    assert.equal(
      CameraDashboard.classifySessionTruthfulState({ dbStatus: 'ACTIVE', signalingConnected: false, effectiveState: 'PENDING_OR_DISCONNECTED' }).label,
      'Authorized (No Live Socket)'
    );
    assert.equal(
      CameraDashboard.classifySessionTruthfulState({ dbStatus: 'ACTIVE', signalingConnected: true, effectiveState: 'ACTIVE_SIGNALING_CONNECTED' }).canRevoke,
      true
    );
    assert.equal(
      CameraDashboard.classifySessionTruthfulState({ dbStatus: 'REVOKED', effectiveState: 'REVOKED' }).canRevoke,
      false
    );

    // (b) Usage presentation distinguishes Not Metered from explicit zero
    const notMetered = CameraDashboard.computeUsagePresentation(
      { usageRecords: [], totalCount: 0, summary: { meteredStreamingSeconds: null, categoryTotals: {} } },
      { windowLabel: 'Last 30 Days' }
    );
    assert.equal(notMetered.hasRecords, false);
    assert.equal(notMetered.streamingMinutesText, 'Not Metered');

    const explicitZero = CameraDashboard.computeUsagePresentation(
      { usageRecords: [{ id: 'u0' }], totalCount: 1, summary: { meteredStreamingSeconds: '0', meteredStreamingMinutes: 0, categoryTotals: { STREAMING_SECONDS: '0' } } },
      { windowLabel: 'Last 30 Days' }
    );
    assert.equal(explicitZero.hasRecords, true);
    assert.equal(explicitZero.streamingMinutesText, '0 min');

    // (c) Diagnostics summary keeps host health, signaling WS, and occupancy strictly separate
    const diag = CameraDashboard.summarizeCameraDiagnostics(
      { id: 'cam_1', cameraName: 'Side Gate', status: 'ONLINE', deviceId: 'dev_1', device: { deviceName: 'Pixel 8' } },
      { status: 'ONLINE', isHeartbeatStale: false, activeViewerCount: 1, heartbeatTimeoutMs: 60000 },
      { signaling: { cameraConnected: true, activeViewerConnections: 1, maxViewersPerCamera: 2 }, mediaFoundation: { videoCodecContract: { primaryCodec: 'H264' }, audioSupportedInV1: false } }
    );
    assert.equal(diag.deviceHealth.statusLabel, 'ONLINE');
    assert.equal(diag.signalingHealth.label, 'Host WS Attached');
    assert.equal(diag.viewerSlots.slotsText, '1 / 2 live WS slots (1 active DB)');
    assert.equal(diag.mediaContract.audioLabel, 'Video Only');

    // (d) Controller integration: revoke updates UI only after backend confirms without interrupting live player
    const ids = [
      'camera-grid', 'camera-diagnostics-grid', 'diagnostics-last-checked',
      'camera-sessions-body', 'sessions-active-count', 'sessions-signaling-count', 'sessions-evaluated-at',
      'sessions-page-indicator', 'btn-sessions-prev', 'btn-sessions-next',
      'camera-revoke-session-modal', 'revoke-session-camera-name', 'revoke-session-ref',
      'revoke-session-state', 'revoke-session-expires', 'revoke-session-reason-input',
      'camera-revoke-session-error', 'btn-confirm-revoke-session',
      'camera-usage-body', 'usage-period-label', 'usage-metering-notice', 'usage-metering-banner',
      'stat-usage-minutes', 'stat-usage-minutes-sub', 'stat-usage-hours', 'stat-usage-turn-bytes',
      'stat-usage-sessions', 'stat-usage-entitlement-sub', 'usage-page-indicator', 'btn-usage-prev', 'btn-usage-next',
      'camera-toast-container'
    ];
    const domMap = new Map<string, any>();
    for (const id of ids) domMap.set(id, createMockElement(id));

    let sessionRevokedOnBackend = false;
    const docMock: any = {
      hidden: false,
      getElementById: (id: string) => domMap.get(id) || null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      createElement: (tag: string) => createMockElement(tag)
    };

    const apiMock = {
      listCameras: async () => ({
        ok: true,
        status: 200,
        data: {
          success: true,
          data: {
            cameras: [{ id: 'cam_1', cameraName: 'Side Gate', status: 'ONLINE', deviceId: 'dev_1', device: { id: 'dev_1', deviceName: 'Pixel 8', status: 'ACTIVE' } }],
            totalCount: 1,
            entitlements: { productType: 'CAMERA', planCode: 'camera_basic', status: 'ACTIVE', maxCameras: 2, liveStreamingEnabled: true, recordingEnabled: false }
          }
        }
      }),
      listOwnedDevices: async () => ({ ok: true, status: 200, data: { success: true, data: { devices: [] } } }),
      listViewingSessions: async () => ({
        ok: true,
        status: 200,
        data: {
          success: true,
          data: {
            sessions: sessionRevokedOnBackend
              ? []
              : [{
                  sessionId: 'cses_target_1',
                  sessionRef: 'cses_t...et_1',
                  cameraId: 'cam_1',
                  cameraName: 'Side Gate',
                  dbStatus: 'ACTIVE',
                  effectiveState: 'ACTIVE_SIGNALING_CONNECTED',
                  signalingConnected: true,
                  transportType: 'P2P',
                  isRevocable: true,
                  createdAt: new Date().toISOString(),
                  expiresAt: new Date(Date.now() + 300_000).toISOString()
                }],
            totalCount: sessionRevokedOnBackend ? 0 : 1,
            activeSessionCount: sessionRevokedOnBackend ? 0 : 1,
            signalingConnectedCount: sessionRevokedOnBackend ? 0 : 1,
            hasMore: false
          }
        }
      }),
      revokeViewingSession: async () => {
        sessionRevokedOnBackend = true;
        return { ok: true, status: 200, data: { success: true, data: { success: true, sessionId: 'cses_target_1', status: 'REVOKED' } } };
      },
      getUsageRecords: async () => ({
        ok: true,
        status: 200,
        data: {
          success: true,
          data: {
            usageRecords: [],
            totalCount: 0,
            hasMore: false,
            meteringAvailable: false,
            summary: { meteredStreamingSeconds: null, meteredStreamingMinutes: null, categoryTotals: {} }
          }
        }
      }),
      getCameraStatus: async () => ({ ok: true, status: 200, data: { success: true, data: { status: 'ONLINE', activeViewerCount: 1, isHeartbeatStale: false } } }),
      getCameraSignalingState: async () => ({ ok: true, status: 200, data: { success: true, data: { signaling: { cameraConnected: true, activeViewerConnections: 1, maxViewersPerCamera: 2 } } } }),
      normalizeCameraError: CameraAPI.normalizeCameraError
    };

    const controller = CameraDashboard.createCameraDashboardController({
      document: docMock,
      window: { addEventListener: () => {} },
      cameraApi: apiMock,
      authService: { initSession: async () => ({ authenticated: true }) },
      skipAuthRedirect: true
    });

    await controller.init();
    assert.equal(domMap.get('camera-sessions-body').innerHTML.includes('cses_target_1'), true);
    assert.equal(domMap.get('stat-usage-minutes').textContent, 'Not Metered');
    assert.equal(domMap.get('camera-diagnostics-grid').innerHTML.includes('Side Gate'), true);

    controller.openRevokeSessionModal('cses_target_1');
    assert.equal(domMap.get('camera-revoke-session-modal').hidden, false);
    assert.equal(domMap.get('revoke-session-ref').textContent, 'cses_t...et_1');

    await controller.handleConfirmRevokeSession();
    assert.equal(sessionRevokedOnBackend, true);
    assert.equal(domMap.get('camera-revoke-session-modal').hidden, true);
    assert.equal(domMap.get('sessions-active-count').textContent, '0');

    controller.dispose();

    // Verify zero forbidden HTML/JS invariants in updated dashboard files
    const html = fs.readFileSync(path.join(PAGES_DIR, 'cameras.html'), 'utf8');
    const js = fs.readFileSync(path.join(JS_DIR, 'camera-dashboard.js'), 'utf8');
    const css = fs.readFileSync(path.join(CSS_DIR, 'camera-dashboard.css'), 'utf8');
    assert.equal(/\u2014/.test(html), false);
    assert.equal(/[\u2190-\u21FF]/.test(html), false);
    assert.equal(/\son[a-z]+\s*=/i.test(html), false);
    assert.equal(/\son[a-z]+\s*=/i.test(js), false);
    assert.equal(js.includes('localStorage'), false);
    assert.equal(js.includes('sessionStorage'), false);
    assert.equal(css.includes('.camera-panel-section'), true);
    assert.equal(html.includes('camera-onboarding-modal'), true);
  });
});
