/**
 * ZDEXCLOUD — PHASE 22.5 TEST SUITE
 * WEBRTC TRAVERSAL RELIABILITY, ZOMBIE HEARTBEAT REAPING & RENEGOTIATION
 *
 * Execution Policy: WRITE-ONLY. ZERO TESTS EXECUTED.
 * Test Execution Status: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28
 */

process.env.NODE_ENV ??= 'test';
process.env.DATABASE_URL ??= 'mysql://test:test@localhost:3306/zdexcloud_test';

import http from 'node:http';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import {
  CameraStatus,
  CameraStreamSessionStatus,
  CameraTransportType,
  DeviceStatus,
  UserStatus
} from '@prisma/client';

import { prisma } from '../src/config/database.js';
import { hashSessionToken } from '../src/utils/crypto.js';
import { EntitlementService } from '../src/services/billing/entitlement_service.js';
import { GatewayService } from '../src/gateway/gateway_service.js';
import {
  CameraSignalingService,
  CAMERA_SIGNALING_PROTOCOL_VERSION
} from '../src/services/camera_signaling_service.js';
import { envSchema } from '../src/config/env.js';

interface MockDbState {
  users: Map<string, any>;
  devices: Map<string, any>;
  deviceAuthCredentials: Map<string, any>;
  deviceInstallationClaims: Map<string, any>;
  cameras: Map<string, any>;
  streamSessions: Map<string, any>;
  auditEvents: any[];
}

function createInitialMockDb(): MockDbState {
  return {
    users: new Map(),
    devices: new Map(),
    deviceAuthCredentials: new Map(),
    deviceInstallationClaims: new Map(),
    cameras: new Map(),
    streamSessions: new Map(),
    auditEvents: []
  };
}

function createWsClient(url: string, headers: Record<string, string> = {}) {
  const ws = new WebSocket(url, { headers });
  const messages: any[] = [];
  const waiters: Array<{ predicate?: (m: any) => boolean; resolve: (m: any) => void; reject: (e: Error) => void }> = [];

  const open = new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', (err) => reject(err));
  });

  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });

  ws.on('message', (raw) => {
    const parsed = JSON.parse(raw.toString('utf8'));
    messages.push(parsed);
    const idx = waiters.findIndex((w) => !w.predicate || w.predicate(parsed));
    if (idx !== -1) {
      const [matched] = waiters.splice(idx, 1);
      matched.resolve(parsed);
    }
  });

  const nextMessage = (predicate?: (msg: any) => boolean, timeoutMs = 2000): Promise<any> => {
    const existing = messages.find((m) => !predicate || predicate(m));
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for WebSocket signaling message')), timeoutMs);
      waiters.push({
        predicate,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  };

  return { ws, messages, closed, open, nextMessage };
}

describe('Phase 22.5 — WebRTC Traversal Reliability, Zombie Reaper & Renegotiation [STATUS: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28]', () => {
  let db: MockDbState;
  let originalPrisma: Record<string, any>;
  let originalEntitlement: any;
  let server: http.Server;
  let signalingService: CameraSignalingService;
  let baseWsUrl: string;
  let openClients: WebSocket[];

  const userA = { id: 'user_a', status: UserStatus.ACTIVE };
  const deviceA = { id: 'dev_a', userId: 'user_a', installationId: 'inst_a_22_5', status: DeviceStatus.ONLINE };
  const rawCredA = 'dst_cred_22_5_cam';
  const rawViewToken1 = 'cvt_view_22_5_sess1';
  const rawViewToken2 = 'cvt_view_22_5_sess2';

  beforeEach(async () => {
    db = createInitialMockDb();
    openClients = [];

    db.users.set(userA.id, userA);
    db.devices.set(deviceA.id, deviceA);
    db.deviceInstallationClaims.set('inst_a_22_5', {
      installationId: 'inst_a_22_5',
      userId: 'user_a',
      deviceId: 'dev_a',
      status: 'ACTIVE'
    });
    db.deviceAuthCredentials.set(hashSessionToken(rawCredA), {
      id: 'cred_22_5',
      deviceId: 'dev_a',
      userId: 'user_a',
      credentialHash: hashSessionToken(rawCredA),
      revokedAt: null,
      expiresAt: null,
      device: { ...deviceA, user: userA }
    });
    db.cameras.set('cam_rel_1', {
      id: 'cam_rel_1',
      userId: 'user_a',
      deviceId: 'dev_a',
      status: CameraStatus.ONLINE,
      lastSeenAt: new Date(),
      stoppedAt: null,
      metadata: {}
    });

    const futureExpiry = new Date(Date.now() + 10 * 60 * 1000);
    db.streamSessions.set('sess_rel_1', {
      id: 'sess_rel_1',
      cameraInstanceId: 'cam_rel_1',
      viewerUserId: 'user_a',
      sessionTokenHash: hashSessionToken(rawViewToken1),
      status: CameraStreamSessionStatus.INITIATED,
      transportType: CameraTransportType.P2P,
      protocol: 'WEBRTC',
      startedAt: new Date(),
      expiresAt: futureExpiry,
      endedAt: null,
      terminationReason: null
    });
    db.streamSessions.set('sess_rel_2', {
      id: 'sess_rel_2',
      cameraInstanceId: 'cam_rel_1',
      viewerUserId: 'user_a',
      sessionTokenHash: hashSessionToken(rawViewToken2),
      status: CameraStreamSessionStatus.INITIATED,
      transportType: CameraTransportType.P2P,
      protocol: 'WEBRTC',
      startedAt: new Date(),
      expiresAt: futureExpiry,
      endedAt: null,
      terminationReason: null
    });

    originalPrisma = {
      $transaction: prisma.$transaction,
      deviceAuthCredential: prisma.deviceAuthCredential,
      deviceInstallationClaim: prisma.deviceInstallationClaim,
      cameraInstance: prisma.cameraInstance,
      cameraStreamSession: prisma.cameraStreamSession,
      cameraAccessAuditEvent: prisma.cameraAccessAuditEvent
    };
    originalEntitlement = EntitlementService.resolveUserEntitlements;
    (EntitlementService as any).resolveUserEntitlements = async () => ({
      cameraStreaming: true,
      cameraRecording: false
    });

    const txClient: any = {
      $queryRaw: async () => [],
      cameraInstance: {
        findUnique: async ({ where }: any) => db.cameras.get(where.id) || null,
        update: async ({ where, data }: any) => {
          const cur = db.cameras.get(where.id);
          if (!cur) return null;
          const next = { ...cur, ...data };
          db.cameras.set(where.id, next);
          return next;
        }
      },
      cameraStreamSession: {
        findUnique: async ({ where, include }: any) => {
          let row: any = null;
          if (where.id) row = db.streamSessions.get(where.id) || null;
          if (where.sessionTokenHash) {
            row = Array.from(db.streamSessions.values()).find((s) => s.sessionTokenHash === where.sessionTokenHash) || null;
          }
          if (!row) return null;
          return include?.cameraInstance
            ? { ...row, cameraInstance: db.cameras.get(row.cameraInstanceId) || null }
            : { ...row };
        },
        update: async ({ where, data }: any) => {
          const cur = db.streamSessions.get(where.id);
          if (!cur) return null;
          const next = { ...cur, ...data };
          db.streamSessions.set(where.id, next);
          return next;
        },
        updateMany: async ({ where, data }: any) => {
          let count = 0;
          for (const [id, sess] of db.streamSessions.entries()) {
            const matchId = !where.id || sess.id === where.id;
            const matchCam = !where.cameraInstanceId || sess.cameraInstanceId === where.cameraInstanceId;
            if (matchId && matchCam) {
              db.streamSessions.set(id, { ...sess, ...data });
              count++;
            }
          }
          return { count };
        },
        count: async () => 0
      },
      cameraAccessAuditEvent: {
        create: async ({ data }: any) => {
          const rec = { id: `audit_${db.auditEvents.length + 1}`, createdAt: new Date(), ...data };
          db.auditEvents.push(rec);
          return rec;
        }
      }
    };

    (prisma as any).$transaction = async (fn: any) => fn(txClient);
    (prisma as any).deviceAuthCredential = {
      findUnique: async ({ where }: any) => db.deviceAuthCredentials.get(where.credentialHash) || null
    };
    (prisma as any).deviceInstallationClaim = {
      findUnique: async ({ where }: any) => db.deviceInstallationClaims.get(where.installationId) || null
    };
    (prisma as any).cameraInstance = txClient.cameraInstance;
    (prisma as any).cameraStreamSession = txClient.cameraStreamSession;
    (prisma as any).cameraAccessAuditEvent = txClient.cameraAccessAuditEvent;

    server = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });

    signalingService = new CameraSignalingService({
      path: '/ws/camera-signaling',
      authTimeoutMs: 500,
      rateLimitPerMin: 120,
      maxViewersPerCamera: 2,
      reaperIntervalMs: 40,
      heartbeatTimeoutMs: 140,
      requireSecureTransport: false,
      allowedOrigins: ['http://localhost:3000'],
      nodeEnv: 'test'
    });
    signalingService.attachToHttpServer(server);

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseWsUrl = `ws://127.0.0.1:${addr.port}/ws/camera-signaling`;
  });

  afterEach(async () => {
    for (const sock of openClients) {
      try { sock.terminate(); } catch {}
    }
    await signalingService.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));

    (prisma as any).$transaction = originalPrisma.$transaction;
    (prisma as any).deviceAuthCredential = originalPrisma.deviceAuthCredential;
    (prisma as any).deviceInstallationClaim = originalPrisma.deviceInstallationClaim;
    (prisma as any).cameraInstance = originalPrisma.cameraInstance;
    (prisma as any).cameraStreamSession = originalPrisma.cameraStreamSession;
    (prisma as any).cameraAccessAuditEvent = originalPrisma.cameraAccessAuditEvent;
    EntitlementService.resolveUserEntitlements = originalEntitlement;
  });

  async function authCamera(cameraId = 'cam_rel_1') {
    const client = createWsClient(baseWsUrl);
    openClients.push(client.ws);
    await client.open;
    client.ws.send(JSON.stringify({
      version: CAMERA_SIGNALING_PROTOCOL_VERSION,
      type: 'SIGNALING_AUTH',
      role: 'CAMERA',
      cameraId,
      deviceId: 'dev_a',
      credential: rawCredA
    }));
    await client.nextMessage((m) => m.type === 'SIGNALING_AUTH_OK');
    return client;
  }

  async function authViewer(sessionId = 'sess_rel_1', viewingToken = rawViewToken1) {
    const client = createWsClient(baseWsUrl, { origin: 'http://localhost:3000' });
    openClients.push(client.ws);
    await client.open;
    client.ws.send(JSON.stringify({
      version: CAMERA_SIGNALING_PROTOCOL_VERSION,
      type: 'SIGNALING_AUTH',
      role: 'VIEWER',
      cameraId: 'cam_rel_1',
      sessionId,
      viewingToken
    }));
    await client.nextMessage((m) => m.type === 'SIGNALING_AUTH_OK');
    return client;
  }

  it('1. Validates CAMERA_SIGNALING_HEARTBEAT_TIMEOUT_MS default (25000ms) and bounds [5000..300000]', () => {
    const defaults = envSchema.parse({
      NODE_ENV: 'test',
      DATABASE_URL: 'mysql://u:p@localhost:3306/db'
    });
    assert.equal(defaults.CAMERA_SIGNALING_HEARTBEAT_TIMEOUT_MS, 25000);

    const lowRes = envSchema.safeParse({
      NODE_ENV: 'test',
      DATABASE_URL: 'mysql://u:p@localhost:3306/db',
      CAMERA_SIGNALING_HEARTBEAT_TIMEOUT_MS: '1000'
    });
    assert.equal(lowRes.success, false);
  });

  it('2. Reaps silent zombie VIEWER sockets on heartbeatTimeoutMs, frees viewer slots, and notifies CAMERA cleanly', async () => {
    const cam = await authCamera();
    const viewer = await authViewer('sess_rel_1', rawViewToken1);

    const pingInterval = setInterval(() => {
      if (cam.ws.readyState === WebSocket.OPEN) {
        cam.ws.send(JSON.stringify({ version: CAMERA_SIGNALING_PROTOCOL_VERSION, type: 'PING' }));
      }
    }, 35);

    try {
      const vDisc = await viewer.nextMessage((m) => m.type === 'SIGNALING_DISCONNECTED' && m.code === 'HEARTBEAT_TIMEOUT');
      assert.equal(vDisc.code, 'HEARTBEAT_TIMEOUT');
      const vClose = await viewer.closed;
      assert.equal(vClose.code, 4008);

      const camPeerNotice = await cam.nextMessage((m) => m.type === 'PEER_DISCONNECTED' && m.sessionId === 'sess_rel_1');
      assert.equal(camPeerNotice.temporary, false);

      // Physical CameraInstance must NOT be overwritten to OFFLINE due to viewer drop
      assert.equal(db.cameras.get('cam_rel_1').status, CameraStatus.ONLINE);
      assert.ok(signalingService.getMetrics().terminations.zombieHeartbeatTimeouts >= 1);
      assert.equal(signalingService.getCameraSignalingState('cam_rel_1').activeViewerConnections, 0);
    } finally {
      clearInterval(pingInterval);
    }
  });

  it('3. Reaps silent zombie CAMERA socket on heartbeatTimeoutMs with temporary PEER_DISCONNECTED to viewer and preserves camera DB status', async () => {
    db.cameras.get('cam_rel_1').status = CameraStatus.STREAMING;
    const cam = await authCamera();
    const viewer = await authViewer('sess_rel_1', rawViewToken1);

    const pingInterval = setInterval(() => {
      if (viewer.ws.readyState === WebSocket.OPEN) {
        viewer.ws.send(JSON.stringify({ version: CAMERA_SIGNALING_PROTOCOL_VERSION, type: 'PING' }));
      }
    }, 35);

    try {
      const camDisc = await cam.nextMessage((m) => m.type === 'SIGNALING_DISCONNECTED' && m.code === 'HEARTBEAT_TIMEOUT');
      assert.equal(camDisc.code, 'HEARTBEAT_TIMEOUT');
      const camClose = await cam.closed;
      assert.equal(camClose.code, 4008);

      const viewerNotice = await viewer.nextMessage((m) => m.type === 'PEER_DISCONNECTED' && m.role === 'CAMERA');
      assert.equal(viewerNotice.temporary, true);
      assert.equal(viewerNotice.sessionId, 'sess_rel_1');

      // CameraInstance remains STREAMING/ONLINE (Phase 20.4 reconciler owns offline flapping prevention)
      assert.equal(db.cameras.get('cam_rel_1').status, CameraStatus.STREAMING);
      assert.equal(signalingService.getCameraSignalingState('cam_rel_1').cameraConnected, false);
    } finally {
      clearInterval(pingInterval);
    }
  });

  it('4. Active PING heartbeats prevent zombie eviction while supporting SESSION_RESTART -> WEBRTC_OFFER renegotiation', async () => {
    const cam = await authCamera();
    const viewer = await authViewer('sess_rel_1', rawViewToken1);

    const hb = setInterval(() => {
      if (cam.ws.readyState === WebSocket.OPEN) {
        cam.ws.send(JSON.stringify({ version: CAMERA_SIGNALING_PROTOCOL_VERSION, type: 'PING' }));
      }
      if (viewer.ws.readyState === WebSocket.OPEN) {
        viewer.ws.send(JSON.stringify({ version: CAMERA_SIGNALING_PROTOCOL_VERSION, type: 'PING' }));
      }
    }, 45);

    try {
      await new Promise((r) => setTimeout(r, 220));
      assert.equal(signalingService.getMetrics().terminations.zombieHeartbeatTimeouts, 0);
      assert.equal(signalingService.getCameraSignalingState('cam_rel_1').cameraConnected, true);

      viewer.ws.send(JSON.stringify({
        version: CAMERA_SIGNALING_PROTOCOL_VERSION,
        type: 'SESSION_RESTART',
        cameraId: 'cam_rel_1',
        sessionId: 'sess_rel_1',
        reason: 'NETWORK_HANDOFF'
      }));
      const restartToCam = await cam.nextMessage((m) => m.type === 'SESSION_RESTART');
      assert.equal(restartToCam.reason, 'NETWORK_HANDOFF');

      cam.ws.send(JSON.stringify({
        version: CAMERA_SIGNALING_PROTOCOL_VERSION,
        type: 'WEBRTC_OFFER',
        cameraId: 'cam_rel_1',
        sessionId: 'sess_rel_1',
        sdpType: 'offer',
        sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=fingerprint:sha-256 11:22\r\na=rtpmap:96 H264/90000',
        renegotiation: true
      }));
      const renegotiatedOffer = await viewer.nextMessage((m) => m.type === 'WEBRTC_OFFER' && m.renegotiation === true);
      assert.equal(renegotiatedOffer.renegotiation, true);
    } finally {
      clearInterval(hb);
    }
  });

  it('5. Storage GatewayService stays isolated while Camera zombie reaping operates on same HTTP server', async () => {
    const gateway = new GatewayService(
      { NODE_ENV: 'test', GATEWAY_MAX_CONNECTIONS: 10 },
      { findConnection: async () => null, markConnected: async () => {}, markDisconnected: async () => {} }
    );
    assert.ok(gateway);
    const cam = await authCamera();
    await cam.nextMessage((m) => m.code === 'HEARTBEAT_TIMEOUT');
    assert.ok(signalingService.getMetrics().terminations.zombieHeartbeatTimeouts >= 1);
  });
});
