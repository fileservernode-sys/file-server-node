/**
 * ZDEXCLOUD — PHASE 23.2 TEST SUITE
 * CAMERA OVERVIEW & ANDROID DEVICE LISTING (WITH EXISTING WORK RECONCILIATION)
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
import { CameraEndpointStatus, CameraStatus, ConnectionStatus, DeviceStatus, ServerInstanceStatus } from '@prisma/client';

import { buildApp } from '../src/app.js';
import { prisma } from '../src/config/database.js';
import { ForbiddenError } from '../src/errors/app-error.js';
import { EntitlementService } from '../src/services/billing/entitlement_service.js';
import { CameraService } from '../src/services/camera_service.js';
import { CameraDeviceIdentityService, maskSafeIdentifier } from '../src/services/camera_device_identity_service.js';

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
    setAttribute(k: string, v: string) { this.attributes.set(k, String(v)); },
    getAttribute(k: string) { return this.attributes.get(k) ?? null; },
    addEventListener(type: string, cb: (ev: any) => void) {
      const arr = listeners.get(type) || [];
      arr.push(cb);
      listeners.set(type, arr);
    },
    appendChild(child: any) { this.children.push(child); return child; },
    pause() {},
    reset() {}
  };
}

describe('Phase 23.2 — Camera Overview & Android Device Listing [NOT RUN — DEFERRED TO PHASE 28]', () => {
  it('1. CameraService.listCameras returns non-secret overview, endpoint/device connection state, stale heartbeats, and distinct availability states', async () => {
    const now = Date.now();
    const originalFindManyCam = prisma.cameraInstance.findMany;
    const originalCountCam = prisma.cameraInstance.count;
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

    (prisma.cameraInstance as any).findMany = async () => [
      {
        id: 'cam_confirmed_1',
        userId: 'usr_owner',
        deviceId: 'dev_active_1',
        cameraName: 'Front Door Pixel',
        status: CameraStatus.STREAMING,
        resolution: '720p',
        fps: 20,
        audioEnabled: false,
        lensFacing: 'BACK',
        lastSeenAt: new Date(now - 5_000),
        startedAt: new Date(now - 60_000),
        stoppedAt: null,
        createdAt: new Date(now - 86_400_000),
        updatedAt: new Date(now - 5_000),
        device: {
          id: 'dev_active_1',
          deviceName: 'Pixel 8 Pro',
          platform: 'Android',
          osVersion: '14',
          appVersion: '2.4.0',
          status: DeviceStatus.ONLINE,
          lastSeenAt: new Date(now - 4_000),
          installationId: 'inst-super-secret-full-id-9988',
          credential: { revokedAt: null, expiresAt: null },
          connections: [
            {
              id: 'conn_1',
              status: ConnectionStatus.CONNECTED,
              connectedAt: new Date(now - 120_000),
              disconnectedAt: null,
              lastHeartbeatAt: new Date(now - 4_000),
              connectionToken: 'conn_must_never_leak'
            }
          ]
        },
        endpoints: [
          {
            id: 'ep_1',
            status: CameraEndpointStatus.CONNECTED,
            connectedAt: new Date(now - 50_000),
            disconnectedAt: null,
            lastHeartbeatAt: new Date(now - 4_000),
            connectionToken: 'ep_secret_must_never_leak',
            ipAddress: '203.0.113.10'
          }
        ],
        subscription: { status: 'ACTIVE', allocatedAt: new Date(now - 86_400_000), revokedAt: null },
        metadata: {
          pairingChallenge: { challengeHash: 'hash_must_never_leak', expiresAt: '2026-12-03T12:00:00.000Z' },
          pendingCommand: { commandId: 'cmd_1', action: 'START', requestedAt: '2026-12-03T11:55:00.000Z', requestedBy: 'usr_owner' }
        }
      },
      {
        id: 'cam_unknown_never_reported',
        userId: 'usr_owner',
        deviceId: 'dev_active_1',
        cameraName: 'Patio Standby',
        status: CameraStatus.OFFLINE,
        resolution: '480p',
        fps: 15,
        audioEnabled: false,
        lensFacing: 'BACK',
        lastSeenAt: null,
        updatedAt: new Date(now - 500_000),
        device: {
          id: 'dev_active_1',
          deviceName: 'Pixel 8 Pro',
          platform: 'Android',
          osVersion: '14',
          appVersion: '2.4.0',
          status: DeviceStatus.ONLINE,
          lastSeenAt: new Date(now - 4_000),
          installationId: 'inst-super-secret-full-id-9988',
          credential: { revokedAt: null, expiresAt: null },
          connections: []
        },
        endpoints: [],
        subscription: null,
        metadata: {}
      },
      {
        id: 'cam_stale_disconnected',
        userId: 'usr_owner',
        deviceId: 'dev_active_1',
        cameraName: 'Garage Cam',
        status: CameraStatus.ONLINE,
        resolution: '720p',
        fps: 15,
        audioEnabled: false,
        lensFacing: 'FRONT',
        lastSeenAt: new Date(now - 600_000),
        updatedAt: new Date(now - 600_000),
        device: {
          id: 'dev_active_1',
          deviceName: 'Pixel 8 Pro',
          platform: 'Android',
          osVersion: '14',
          appVersion: '2.4.0',
          status: DeviceStatus.OFFLINE,
          lastSeenAt: new Date(now - 600_000),
          installationId: 'inst-super-secret-full-id-9988',
          credential: { revokedAt: null, expiresAt: null },
          connections: []
        },
        endpoints: [],
        subscription: null,
        metadata: {}
      },
      {
        id: 'cam_unbound_unavailable',
        userId: 'usr_owner',
        deviceId: null,
        cameraName: 'Unbound Slot',
        status: CameraStatus.OFFLINE,
        resolution: '720p',
        fps: 20,
        audioEnabled: false,
        lensFacing: 'BACK',
        lastSeenAt: null,
        updatedAt: new Date(now - 10_000),
        device: null,
        endpoints: [],
        subscription: null,
        metadata: {}
      }
    ];
    (prisma.cameraInstance as any).count = async () => 4;
    (prisma.deviceInstallationClaim as any).findMany = async () => [
      { installationId: 'inst-super-secret-full-id-9988', userId: 'usr_owner', status: 'ACTIVE' }
    ];

    try {
      const result = await CameraService.listCameras('usr_owner', { page: 1, limit: 20 });
      assert.equal(result.totalCount, 4);

      const serialized = JSON.stringify(result.cameras);
      assert.equal(serialized.includes('inst-super-secret-full-id-9988'), false, 'Raw installationId must never leak');
      assert.equal(serialized.includes('conn_must_never_leak'), false, 'Connection token must never leak');
      assert.equal(serialized.includes('ep_secret_must_never_leak'), false, 'Endpoint connection token must never leak');
      assert.equal(serialized.includes('203.0.113.10'), false, 'Endpoint IP address must never leak');
      assert.equal(serialized.includes('hash_must_never_leak'), false, 'Pairing hash must never leak');

      const [c1, c2, c3, c4] = result.cameras;
      assert.equal(c1.device.installationRef, maskSafeIdentifier('inst-super-secret-full-id-9988'));
      assert.equal(c1.isHeartbeatStale, false);
      assert.equal(c1.overviewState.availabilityState, 'CONFIRMED');
      assert.equal(c1.endpoint.status, CameraEndpointStatus.CONNECTED);
      assert.equal(c1.pendingCommand.action, 'START');

      assert.equal(c2.overviewState.availabilityState, 'UNKNOWN');
      assert.equal(c2.overviewState.hasReportedHeartbeat, false);

      assert.equal(c3.isHeartbeatStale, true);
      assert.equal(c3.overviewState.availabilityState, 'DISCONNECTED');

      assert.equal(c4.overviewState.registrationState, 'REGISTERED_UNBOUND');
      assert.equal(c4.overviewState.availabilityState, 'UNAVAILABLE');
    } finally {
      (prisma.cameraInstance as any).findMany = originalFindManyCam;
      (prisma.cameraInstance as any).count = originalCountCam;
      (prisma.deviceInstallationClaim as any).findMany = originalFindManyClaims;
      entMock.mock.restore();
    }
  });

  it('2. CameraService.listCameraDevices distinguishes eligible hosts from Storage-only, legacy, expired, and revoked devices without assuming Storage readiness', async () => {
    const now = new Date();
    const originalFindManyDev = prisma.device.findMany;
    const originalFindManyClaims = prisma.deviceInstallationClaim.findMany;

    let capturedSelect: any = null;
    (prisma.device as any).findMany = async (args: any) => {
      capturedSelect = args.select;
      assert.equal(args.where.userId, 'usr_owner');
      return [
        {
          id: 'dev_cam_and_storage',
          userId: 'usr_owner',
          installationId: 'inst-camera-eligible-0001',
          deviceName: 'Pixel 8 Coexistent',
          platform: 'Android',
          osVersion: '14',
          appVersion: '2.5.0',
          status: DeviceStatus.ONLINE,
          lastSeenAt: new Date(now.getTime() - 15_000),
          createdAt: new Date(now.getTime() - 86_400_000),
          credential: { id: 'cred_1', revokedAt: null, expiresAt: null },
          cameraInstances: [{ id: 'cam_1', cameraName: 'Living Room', status: CameraStatus.ONLINE, resolution: '720p', fps: 20, lensFacing: 'BACK', lastSeenAt: new Date() }],
          servers: [{ id: 'srv_1', status: ServerInstanceStatus.RUNNING }],
          connections: [{ id: 'conn_1', status: ConnectionStatus.CONNECTED, connectedAt: new Date(), lastHeartbeatAt: new Date() }]
        },
        {
          id: 'dev_storage_only_no_cred',
          userId: 'usr_owner',
          installationId: 'inst-storage-legacy-0002',
          deviceName: 'Redmi Storage Only',
          platform: 'Android',
          osVersion: '12',
          appVersion: '1.0.0',
          status: DeviceStatus.ONLINE,
          lastSeenAt: new Date(now.getTime() - 30_000),
          createdAt: new Date(now.getTime() - 86_400_000),
          credential: null,
          cameraInstances: [],
          servers: [{ id: 'srv_2', status: ServerInstanceStatus.RUNNING }],
          connections: [{ id: 'conn_2', status: ConnectionStatus.CONNECTED, connectedAt: new Date(), lastHeartbeatAt: new Date() }]
        },
        {
          id: 'dev_legacy_null_install',
          userId: 'usr_owner',
          installationId: null,
          deviceName: 'Legacy Null Install Phone',
          platform: 'Android',
          osVersion: '11',
          appVersion: '1.0.1',
          status: DeviceStatus.OFFLINE,
          lastSeenAt: null,
          createdAt: new Date(now.getTime() - 86_400_000),
          credential: { id: 'cred_3', revokedAt: null, expiresAt: null },
          cameraInstances: [],
          servers: [{ id: 'srv_3', status: ServerInstanceStatus.STOPPED }],
          connections: []
        },
        {
          id: 'dev_revoked_claim',
          userId: 'usr_owner',
          installationId: 'inst-revoked-claim-0004',
          deviceName: 'Revoked Pixel',
          platform: 'Android',
          osVersion: '13',
          appVersion: '2.0.0',
          status: DeviceStatus.OFFLINE,
          lastSeenAt: new Date(now.getTime() - 300_000),
          createdAt: new Date(now.getTime() - 86_400_000),
          credential: { id: 'cred_4', revokedAt: new Date(now.getTime() - 60_000), expiresAt: null },
          cameraInstances: [],
          servers: [],
          connections: []
        },
        {
          id: 'dev_expired_cred',
          userId: 'usr_owner',
          installationId: 'inst-expired-cred-0005',
          deviceName: 'Expired Cred Android',
          platform: 'Android',
          osVersion: '13',
          appVersion: '2.1.0',
          status: DeviceStatus.OFFLINE,
          lastSeenAt: null,
          createdAt: new Date(now.getTime() - 86_400_000),
          credential: { id: 'cred_5', revokedAt: null, expiresAt: new Date(now.getTime() - 10_000) },
          cameraInstances: [],
          servers: [],
          connections: []
        }
      ];
    };

    (prisma.deviceInstallationClaim as any).findMany = async () => [
      { installationId: 'inst-camera-eligible-0001', userId: 'usr_owner', status: 'ACTIVE' },
      { installationId: 'inst-storage-legacy-0002', userId: 'usr_owner', status: 'ACTIVE' },
      { installationId: 'inst-revoked-claim-0004', userId: 'usr_owner', status: 'REVOKED' },
      { installationId: 'inst-expired-cred-0005', userId: 'usr_owner', status: 'ACTIVE' }
    ];

    try {
      const res = await CameraService.listCameraDevices('usr_owner');

      // Ensure Prisma select never requests credentialHash, connectionToken, adminPasswordHash, or hostname
      assert.equal(Boolean(capturedSelect.credential.select.credentialHash), false);
      assert.equal(Boolean(capturedSelect.connections.select.connectionToken), false);
      assert.equal(Boolean(capturedSelect.servers.select.adminPasswordHash), false);
      assert.equal(Boolean(capturedSelect.servers.select.adminUsername), false);

      const serialized = JSON.stringify(res.devices);
      assert.equal(serialized.includes('inst-camera-eligible-0001'), false, 'Must mask installationId');
      assert.equal(serialized.includes('inst-storage-legacy-0002'), false, 'Must mask installationId');
      assert.equal(serialized.includes('inst-revoked-claim-0004'), false, 'Must mask installationId');

      assert.equal(res.summary.totalDevices, 5);
      assert.equal(res.summary.eligibleCount, 1);
      assert.equal(res.summary.associatedCount, 1);
      assert.equal(res.summary.unavailableOrRevokedCount, 4);
      assert.equal(res.summary.storageOnlyIneligibleCount, 2);

      const byId = new Map(res.devices.map((d) => [d.id, d]));
      assert.equal(byId.get('dev_cam_and_storage')?.isEligibleForCamera, true);
      assert.equal(byId.get('dev_cam_and_storage')?.associationState, 'ASSOCIATED');
      assert.equal(byId.get('dev_cam_and_storage')?.hasStorageServer, true);

      assert.equal(byId.get('dev_storage_only_no_cred')?.isEligibleForCamera, false);
      assert.equal(byId.get('dev_storage_only_no_cred')?.eligibilityStatus, 'MISSING_CAMERA_CREDENTIAL');
      assert.equal(byId.get('dev_storage_only_no_cred')?.hasStorageServer, true);

      assert.equal(byId.get('dev_legacy_null_install')?.isEligibleForCamera, false);
      assert.equal(byId.get('dev_legacy_null_install')?.eligibilityStatus, 'UNVERIFIED_INSTALLATION');

      assert.equal(byId.get('dev_revoked_claim')?.isEligibleForCamera, false);
      assert.equal(byId.get('dev_revoked_claim')?.isCredentialRevoked, true);
      assert.equal(byId.get('dev_revoked_claim')?.eligibilityStatus, 'REVOKED');

      assert.equal(byId.get('dev_expired_cred')?.isEligibleForCamera, false);
      assert.equal(byId.get('dev_expired_cred')?.eligibilityStatus, 'CREDENTIAL_EXPIRED');
    } finally {
      (prisma.device as any).findMany = originalFindManyDev;
      (prisma.deviceInstallationClaim as any).findMany = originalFindManyClaims;
    }

    // Backend association enforces the exact same eligibility rules (rejects credential-less Storage devices)
    const originalFindCam = prisma.cameraInstance.findUnique;
    const originalFindDev = prisma.device.findUnique;
    const originalFindClaim = prisma.deviceInstallationClaim.findUnique;
    const auditMock = mock.method(CameraService, 'recordAuditEvent', async () => {});

    (prisma.cameraInstance as any).findUnique = async () => ({ id: 'cam_bind', userId: 'usr_owner', deviceId: null });
    (prisma.device as any).findUnique = async () => ({
      id: 'dev_storage_only_no_cred',
      userId: 'usr_owner',
      platform: 'Android',
      installationId: 'inst-storage-legacy-0002',
      credential: null
    });
    (prisma.deviceInstallationClaim as any).findUnique = async () => ({ userId: 'usr_owner', status: 'ACTIVE' });

    try {
      await assert.rejects(
        () => CameraDeviceIdentityService.associateCameraWithDevice({
          userId: 'usr_owner',
          cameraId: 'cam_bind',
          deviceId: 'dev_storage_only_no_cred'
        }),
        (err: any) => err instanceof ForbiddenError && err.errorCode === 'CAMERA_DEVICE_NOT_ELIGIBLE'
      );
    } finally {
      (prisma.cameraInstance as any).findUnique = originalFindCam;
      (prisma.device as any).findUnique = originalFindDev;
      (prisma.deviceInstallationClaim as any).findUnique = originalFindClaim;
      auditMock.mock.restore();
    }
  });

  it('3. Registers GET /cameras/devices before /cameras/:cameraId, enforces auth & strict Camera CSP, and leaves Storage untouched', async () => {
    const camRoutesSrc = fs.readFileSync(path.resolve(__dirname, '../src/routes/camera.ts'), 'utf8');
    const devicesPos = camRoutesSrc.indexOf("'/cameras/devices'");
    const paramPos = camRoutesSrc.indexOf("'/cameras/:cameraId'");
    assert.equal(devicesPos > 0 && paramPos > devicesPos, true, '/cameras/devices must precede /cameras/:cameraId');

    const app = await buildApp();
    try {
      const unauthRes = await app.inject({ method: 'GET', url: '/api/v1/cameras/devices' });
      assert.equal(unauthRes.statusCode, 401);
      assert.equal(String(unauthRes.headers['content-security-policy']).includes("script-src 'self'"), true);
      assert.equal(String(unauthRes.headers['content-security-policy']).includes("frame-ancestors 'none'"), true);
      assert.equal(unauthRes.headers['x-frame-options'], 'DENY');
      assert.equal(unauthRes.headers['referrer-policy'], 'no-referrer');
    } finally {
      await app.close();
    }
  });

  it('4. CameraAPI wraps GET /cameras/devices and normalizes eligibility & credential error codes', async () => {
    const calls: string[] = [];
    const mockReq = async (ep: string, method: string) => {
      calls.push(`${method} ${ep}`);
      return { ok: true, status: 200, data: { success: true, data: { devices: [] } } };
    };

    await CameraAPI.listCameraDevices({ requestApi: mockReq });
    await CameraAPI.listOwnedDevices({ requestApi: mockReq });
    assert.deepEqual(calls, ['GET /cameras/devices', 'GET /devices']);

    const ineligErr = CameraAPI.normalizeCameraError({
      data: { error: { code: 'CAMERA_DEVICE_NOT_ELIGIBLE' } }
    });
    assert.equal(ineligErr.code, 'CAMERA_DEVICE_NOT_ELIGIBLE');
    assert.equal(ineligErr.retryable, false);

    const expCredErr = CameraAPI.normalizeCameraError({
      data: { error: { code: 'CREDENTIAL_EXPIRED' } }
    });
    assert.equal(expCredErr.code, 'CREDENTIAL_EXPIRED');
  });

  it('5. Overview & Android device helpers handle Phase 23.3 links, real DeviceStatus ONLINE, pendingCommand objects, and Storage non-readiness', () => {
    assert.equal(CameraDashboard.buildCameraDetailHref('cam 123'), 'camera-details.html?cameraId=cam%20123');
    assert.equal(CameraDashboard.buildCameraDetailHref(''), '');

    // Phase 23.3 created canonical camera-details.html; singular alias must not exist
    assert.equal(fs.existsSync(path.join(PAGES_DIR, 'camera-details.html')), true);
    assert.equal(fs.existsSync(path.join(PAGES_DIR, 'camera-detail.html')), false);

    // pendingCommand object must never stringify to [object Object]
    assert.equal(CameraDashboard.extractPendingCommandLabel({ commandId: 'cmd_1', action: 'START' }), 'START');
    assert.equal(CameraDashboard.extractPendingCommandLabel('stop'), 'STOP');
    assert.equal(CameraDashboard.extractPendingCommandLabel(null), null);

    // canAttemptLiveView supports real Prisma DeviceStatus.ONLINE and rejects revoked credentials
    assert.equal(
      CameraDashboard.canAttemptLiveView(
        { id: 'c1', status: 'ONLINE', deviceId: 'd1', isHeartbeatStale: false, device: { id: 'd1', status: 'ONLINE', isEligibleForCamera: true } },
        { liveStreamingEnabled: true },
        false
      ).allowed,
      true
    );
    assert.equal(
      CameraDashboard.canAttemptLiveView(
        { id: 'c1', status: 'ONLINE', deviceId: 'd1', isHeartbeatStale: false, device: { id: 'd1', status: 'ONLINE', isCredentialRevoked: true } },
        { liveStreamingEnabled: true },
        false
      ).reasonCode,
      'DEVICE_REVOKED'
    );

    const overviewConfirmed = CameraDashboard.deriveCameraOverviewInfo({
      id: 'cam_alpha',
      cameraName: 'Studio Angle',
      status: 'STREAMING',
      lastSeenAt: new Date(Date.now() - 3_000).toISOString(),
      resolution: '720p',
      fps: 20,
      lensFacing: 'BACK',
      deviceId: 'dev_1',
      device: { id: 'dev_1', deviceName: 'Pixel 8', osVersion: '14', appVersion: '2.4.0', status: 'ONLINE', connection: { status: 'CONNECTED' } },
      endpoint: { status: 'CONNECTED' },
      signaling: { cameraConnected: true },
      overviewState: { registrationState: 'REGISTERED_BOUND', availabilityState: 'CONFIRMED', hostConnectionState: 'CONNECTED' },
      pendingCommand: { commandId: 'cmd_x', action: 'START' }
    }, { liveStreamingEnabled: true }, { activeCameraId: null, snapshot: null });

    assert.equal(overviewConfirmed.availabilityCode, 'CONFIRMED');
    assert.equal(overviewConfirmed.truth.playbackDimension.isLiveRendered, false, 'Confirmed heartbeat must never imply live video playback');
    assert.equal(overviewConfirmed.lifecycleLabel, 'STREAMING (Pending START)');
    assert.equal(overviewConfirmed.hostConnSummary.includes('WS Attached'), true);
    assert.equal(overviewConfirmed.detailHref, 'camera-details.html?cameraId=cam_alpha');

    // Legacy fallback /devices payload must mask installationId and never treat Storage-only device without credentials as Camera-ready
    const devSummary = CameraDashboard.summarizeOwnedAndroidDevices([
      {
        id: 'dev_storage_fallback',
        deviceName: 'Storage Phone',
        platform: 'Android',
        status: 'ONLINE',
        installationId: 'inst-secret-raw-id-8888',
        server: { id: 'srv_1', status: 'RUNNING' }
      },
      {
        id: 'dev_camera_ready',
        deviceName: 'Camera Pixel',
        platform: 'Android',
        status: 'ONLINE',
        installationRef: 'inst...7777',
        isEligibleForCamera: true,
        eligibilityStatus: 'ELIGIBLE',
        eligibilityReason: 'Ready for Camera',
        hasStorageServer: true,
        storageServerStatus: 'RUNNING',
        associatedCameras: [{ id: 'cam_alpha', cameraName: 'Studio Angle', status: 'ONLINE' }]
      }
    ], []);

    assert.equal(devSummary.summary.totalDevices, 2);
    assert.equal(devSummary.summary.eligibleCount, 1);
    assert.equal(devSummary.summary.ineligibleCount, 1);
    assert.equal(devSummary.summary.associatedCount, 1);
    assert.equal(JSON.stringify(devSummary.devices).includes('inst-secret-raw-id-8888'), false);
    assert.equal(devSummary.devices[0].isEligibleForCamera, false);
    assert.equal(devSummary.devices[1].associatedCameras[0].detailHref, 'camera-details.html?cameraId=cam_alpha');

    assert.equal(CameraDashboard.filterDevicesList(devSummary.devices, 'ELIGIBLE', '').length, 1);
    assert.equal(CameraDashboard.filterDevicesList(devSummary.devices, 'ASSOCIATED', '').length, 1);
    assert.equal(CameraDashboard.filterDevicesList(devSummary.devices, 'INELIGIBLE', '').length, 1);
    assert.equal(CameraDashboard.filterDevicesList(devSummary.devices, 'ALL', 'Storage Phone').length, 1);
  });

  it('6. Controller renders enriched overview cards with Phase 23.3 detail actions, Android device listing, retry/error states & strict CSP/UI invariants', async () => {
    const ids = [
      'camera-grid', 'stat-cameras-registered', 'stat-cameras-capacity', 'stat-cameras-online',
      'stat-cameras-streaming', 'stat-cameras-plan-sub', 'camera-entitlement-banner',
      'camera-entitlement-title', 'camera-entitlement-desc', 'btn-open-register-modal',
      'camera-devices-body', 'devices-total-count', 'devices-eligible-count',
      'devices-associated-count', 'devices-ineligible-count', 'devices-last-checked',
      'camera-register-modal', 'camera-register-form', 'register-camera-device', 'camera-register-error',
      'camera-diagnostics-grid', 'camera-sessions-body', 'camera-usage-body', 'camera-toast-container'
    ];
    const domMap = new Map<string, any>();
    for (const id of ids) domMap.set(id, createMockElement(id));

    const docMock: any = {
      hidden: false,
      getElementById: (id: string) => domMap.get(id) || null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      createElement: (tag: string) => createMockElement(tag)
    };

    let shouldFailFirstLoad = true;
    const apiMock = {
      listCameras: async () => {
        if (shouldFailFirstLoad) {
          return { ok: false, status: 503, data: { error: { code: 'NETWORK_ERROR', message: 'Backend temporarily unavailable' } } };
        }
        return {
          ok: true,
          status: 200,
          data: {
            success: true,
            data: {
              cameras: [
                {
                  id: 'cam_ov_1',
                  cameraName: 'Driveway Overview',
                  status: 'ONLINE',
                  resolution: '720p',
                  fps: 20,
                  lensFacing: 'BACK',
                  deviceId: 'dev_elig_1',
                  lastSeenAt: new Date(Date.now() - 4_000).toISOString(),
                  isHeartbeatStale: false,
                  pendingCommand: { commandId: 'cmd_9', action: 'START' },
                  device: { id: 'dev_elig_1', deviceName: 'Pixel 9 Pro', osVersion: '14', status: 'ONLINE', isEligibleForCamera: true },
                  overviewState: { registrationState: 'REGISTERED_BOUND', availabilityState: 'CONFIRMED', hostConnectionState: 'CONNECTED' }
                }
              ],
              totalCount: 1,
              entitlements: { productType: 'CAMERA', planCode: 'camera_basic', status: 'ACTIVE', maxCameras: 3, liveStreamingEnabled: true, recordingEnabled: false }
            }
          }
        };
      },
      listCameraDevices: async () => {
        if (shouldFailFirstLoad) {
          return { ok: false, status: 503, data: { error: { code: 'NETWORK_ERROR', message: 'Devices endpoint error' } } };
        }
        return {
          ok: true,
          status: 200,
          data: {
            success: true,
            data: {
              devices: [
                {
                  id: 'dev_elig_1',
                  deviceRef: 'dev_...ig_1',
                  installationRef: 'inst...1111',
                  deviceName: 'Pixel 9 Pro',
                  platform: 'Android',
                  osVersion: '14',
                  ownershipStatus: 'VERIFIED_OWNER',
                  registrationStatus: 'ACTIVE',
                  deviceStatus: 'ONLINE',
                  connectionState: 'CONNECTED',
                  lastSeenAt: new Date().toISOString(),
                  hasStorageServer: false,
                  isEligibleForCamera: true,
                  eligibilityStatus: 'ELIGIBLE',
                  eligibilityReason: 'Camera-ready device.',
                  associatedCameras: [{ id: 'cam_ov_1', cameraName: 'Driveway Overview', status: 'ONLINE' }]
                },
                {
                  id: 'dev_stor_2',
                  deviceRef: 'dev_...or_2',
                  installationRef: 'inst...2222',
                  deviceName: 'Old Storage Tablet',
                  platform: 'Android',
                  osVersion: '12',
                  ownershipStatus: 'VERIFIED_OWNER',
                  registrationStatus: 'ACTIVE',
                  deviceStatus: 'ONLINE',
                  connectionState: 'CONNECTED',
                  lastSeenAt: new Date().toISOString(),
                  hasStorageServer: true,
                  storageServerStatus: 'RUNNING',
                  isEligibleForCamera: false,
                  eligibilityStatus: 'MISSING_CAMERA_CREDENTIAL',
                  eligibilityReason: 'Storage-only host missing Camera credential.',
                  associatedCameras: []
                }
              ],
              summary: { evaluatedAt: new Date().toISOString() }
            }
          }
        };
      },
      listViewingSessions: async () => ({ ok: true, status: 200, data: { success: true, data: { sessions: [], totalCount: 0, activeSessionCount: 0, signalingConnectedCount: 0 } } }),
      getUsageRecords: async () => ({ ok: true, status: 200, data: { success: true, data: { usageRecords: [], totalCount: 0, summary: { categoryTotals: {} } } } }),
      getCameraStatus: async () => ({ ok: true, status: 200, data: { success: true, data: { status: 'ONLINE', activeViewerCount: 0 } } }),
      getCameraSignalingState: async () => ({ ok: true, status: 200, data: { success: true, data: { signaling: { cameraConnected: false, activeViewerConnections: 0, maxViewersPerCamera: 2 } } } }),
      normalizeCameraError: CameraAPI.normalizeCameraError
    };

    const controller = CameraDashboard.createCameraDashboardController({
      document: docMock,
      window: { addEventListener: () => {} },
      cameraApi: apiMock,
      authService: { initSession: async () => ({ authenticated: true }) },
      skipAuthRedirect: true
    });

    // 1. Initial error renders explicit Retry state (never fake empty state)
    await controller.init();
    assert.equal(domMap.get('camera-grid').innerHTML.includes('retry-cameras'), true);
    assert.equal(domMap.get('camera-devices-body').innerHTML.includes('retry-devices'), true);

    // 2. Retry succeeds and renders enriched overview card + Android device table
    shouldFailFirstLoad = false;
    await Promise.all([controller.refreshCameras(false), controller.refreshDevices(false)]);

    const gridHtml = domMap.get('camera-grid').innerHTML;
    assert.equal(gridHtml.includes('Driveway Overview'), true);
    assert.equal(gridHtml.includes('camera-details.html?cameraId=cam_ov_1'), true);
    assert.equal(gridHtml.includes('[object Object]'), false);

    const devicesHtml = domMap.get('camera-devices-body').innerHTML;
    assert.equal(devicesHtml.includes('Pixel 9 Pro'), true);
    assert.equal(devicesHtml.includes('Old Storage Tablet'), true);
    assert.equal(devicesHtml.includes('Storage-Only / Pair First'), true);
    assert.equal(domMap.get('devices-total-count').textContent, '2');
    assert.equal(domMap.get('devices-eligible-count').textContent, '1');
    assert.equal(domMap.get('devices-associated-count').textContent, '1');
    assert.equal(domMap.get('devices-ineligible-count').textContent, '1');

    // Ineligible Storage-only device is disabled in registration select dropdown
    controller.openRegisterModal('dev_elig_1');
    const selectChildren = domMap.get('register-camera-device').children;
    const ineligibleOpt = selectChildren.find((c: any) => c.value === 'dev_stor_2');
    const eligibleOpt = selectChildren.find((c: any) => c.value === 'dev_elig_1');
    assert.equal(ineligibleOpt?.disabled, true);
    assert.equal(eligibleOpt?.selected, true);

    controller.dispose();

    // Preserve existing HTML/JS/CSS security & formatting invariants
    const html = fs.readFileSync(path.join(PAGES_DIR, 'cameras.html'), 'utf8');
    const dashJs = fs.readFileSync(path.join(JS_DIR, 'camera-dashboard.js'), 'utf8');
    const apiJs = fs.readFileSync(path.join(JS_DIR, 'camera-api.js'), 'utf8');
    const dashCss = fs.readFileSync(path.join(CSS_DIR, 'camera-dashboard.css'), 'utf8');
    assert.equal(html.includes('camera-devices-section'), true);
    assert.equal(html.includes('camera-sessions-section'), true);
    assert.equal(html.includes('camera-usage-section'), true);
    assert.equal(html.includes('camera-diagnostics-section'), true);
    assert.equal(/\u2014/.test(html), false);
    assert.equal(/\u2014/.test(dashJs), false);
    assert.equal(/[\u2190-\u21FF]/.test(html), false);
    assert.equal(/[\u2190-\u21FF]/.test(dashJs), false);
    assert.equal(/\son[a-z]+\s*=/i.test(html), false);
    assert.equal(/\son[a-z]+\s*=/i.test(dashJs), false);
    assert.equal(dashJs.includes('localStorage') || dashJs.includes('sessionStorage'), false);
    assert.equal(apiJs.includes('localStorage') || apiJs.includes('sessionStorage'), false);
    assert.equal(dashCss.includes('.camera-dashboard-page .camera-device-assoc-link') && dashCss.includes('min-height: 44px'), true);
  });
});
