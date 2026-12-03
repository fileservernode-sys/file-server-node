/**
 * ZDEXCLOUD — PHASE 22.3 TEST SUITE
 * STUN/TURN INFRASTRUCTURE & EPHEMERAL CREDENTIAL ISSUANCE
 *
 * Execution Policy: WRITE-ONLY. ZERO TESTS EXECUTED.
 * Test Execution Status: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28.
 */

process.env.NODE_ENV ??= 'test';
process.env.DATABASE_URL ??= 'mysql://test:test@localhost:3306/zdexcloud_test';

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import Fastify, { FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import {
  CameraAuditEventType,
  CameraStatus,
  CameraStreamSessionStatus,
  CameraTransportType,
  DeviceStatus,
  UserStatus
} from '@prisma/client';

import { prisma } from '../src/config/database.js';
import { config } from '../src/config/env.js';
import { validateEnvironment } from '../src/config/env_validator.js';
import { validateTurnConfiguration } from '../src/config/turn_config.js';
import { globalErrorHandler } from '../src/middleware/error-handler.js';
import { cameraTurnCredentialRateLimitConfig } from '../src/middleware/rate_limit_presets.js';
import { cameraRoutes } from '../src/routes/camera.js';
import { EntitlementService } from '../src/services/billing/entitlement_service.js';
import {
  TurnCredentialService,
  computeCoturnHmacSha1Credential
} from '../src/services/turn_credential_service.js';
import { sanitizeLogMetadata } from '../src/observability/logger.js';
import { ErrorSanitizer } from '../src/utils/error_sanitizer.js';
import { hashSessionToken } from '../src/utils/crypto.js';
import { GatewayService } from '../src/gateway/gateway_service.js';

interface TurnTestDbState {
  users: Map<string, any>;
  userSessions: Map<string, any>;
  devices: Map<string, any>;
  deviceAuthCredentials: Map<string, any>;
  deviceInstallationClaims: Map<string, any>;
  cameras: Map<string, any>;
  streamSessions: Map<string, any>;
  auditEvents: any[];
}

describe('Phase 22.3 — STUN/TURN Infrastructure & Ephemeral Credential Issuance [STATUS: NOT RUN — DEFERRED UNTIL FINAL CONSOLIDATED TESTING IN PHASE 28]', () => {
  const TEST_SHARED_SECRET = '9d4f7b2c8e1a6053d9b4f1c2e7a80359d4f7b2c8e1a6053d9b4f1c2e7a80359';
  const ORIGINAL_CFG = {
    TURN_ENABLED: config.TURN_ENABLED,
    TURN_SHARED_SECRET: config.TURN_SHARED_SECRET,
    TURN_REALM: config.TURN_REALM,
    TURN_PUBLIC_HOSTS: config.TURN_PUBLIC_HOSTS,
    TURN_UDP_PORT: config.TURN_UDP_PORT,
    TURN_TCP_PORT: config.TURN_TCP_PORT,
    TURN_TLS_ENABLED: config.TURN_TLS_ENABLED,
    TURN_TLS_HOST: config.TURN_TLS_HOST,
    TURN_TLS_PORT: config.TURN_TLS_PORT,
    TURN_TLS_CERT_CONFIGURED: config.TURN_TLS_CERT_CONFIGURED,
    TURN_RELAY_MIN_PORT: config.TURN_RELAY_MIN_PORT,
    TURN_RELAY_MAX_PORT: config.TURN_RELAY_MAX_PORT,
    TURN_CREDENTIAL_TTL_SECONDS: config.TURN_CREDENTIAL_TTL_SECONDS
  };

  let db: TurnTestDbState;
  let originalPrismaRefs: Record<string, any>;
  let originalEntitlementFn: any;
  let hasEntitlement = true;
  let app: FastifyInstance | null = null;

  const userA = { id: 'usr_alpha', email: 'alpha@example.com', status: UserStatus.ACTIVE };
  const userB = { id: 'usr_beta', email: 'beta@example.com', status: UserStatus.ACTIVE };
  const tokenA = 'user_alpha_bearer_token_64_chars_000000000000000000000000000000';
  const tokenB = 'user_beta_bearer_token_64_chars_0000000000000000000000000000000';
  const devCredA = 'dst_dev_alpha_device_credential_secret_001';
  const deviceA = { id: 'dev_alpha', userId: 'usr_alpha', installationId: 'inst_alpha_001', status: DeviceStatus.ONLINE };

  beforeEach(async () => {
    db = {
      users: new Map([[userA.id, userA], [userB.id, userB]]),
      userSessions: new Map([
        [hashSessionToken(tokenA), { id: 'usess_a', userId: userA.id, tokenHash: hashSessionToken(tokenA), expiresAt: new Date(Date.now() + 3600_000), createdAt: new Date(), user: userA }],
        [hashSessionToken(tokenB), { id: 'usess_b', userId: userB.id, tokenHash: hashSessionToken(tokenB), expiresAt: new Date(Date.now() + 3600_000), createdAt: new Date(), user: userB }]
      ]),
      devices: new Map([[deviceA.id, deviceA]]),
      deviceAuthCredentials: new Map([
        [hashSessionToken(devCredA), { id: 'dcred_a', deviceId: deviceA.id, userId: userA.id, credentialHash: hashSessionToken(devCredA), revokedAt: null, expiresAt: null, device: { ...deviceA, user: userA } }]
      ]),
      deviceInstallationClaims: new Map([
        ['inst_alpha_001', { installationId: 'inst_alpha_001', userId: userA.id, deviceId: deviceA.id, status: 'ACTIVE' }]
      ]),
      cameras: new Map([
        ['cam_a1', { id: 'cam_a1', userId: userA.id, deviceId: deviceA.id, status: CameraStatus.ONLINE }],
        ['cam_a2', { id: 'cam_a2', userId: userA.id, deviceId: deviceA.id, status: CameraStatus.OFFLINE }],
        ['cam_b1', { id: 'cam_b1', userId: userB.id, deviceId: 'dev_beta', status: CameraStatus.ONLINE }]
      ]),
      streamSessions: new Map([
        ['cvs_valid_a1', {
          id: 'cvs_valid_a1',
          cameraInstanceId: 'cam_a1',
          viewerUserId: userA.id,
          sessionTokenHash: hashSessionToken('cvt_valid_a1'),
          status: CameraStreamSessionStatus.NEGOTIATING,
          transportType: CameraTransportType.P2P,
          expiresAt: new Date(Date.now() + 900_000),
          endedAt: null,
          terminationReason: null
        }],
        ['cvs_short_a1', {
          id: 'cvs_short_a1',
          cameraInstanceId: 'cam_a1',
          viewerUserId: userA.id,
          sessionTokenHash: hashSessionToken('cvt_short_a1'),
          status: CameraStreamSessionStatus.INITIATED,
          transportType: CameraTransportType.P2P,
          expiresAt: new Date(Date.now() + 120_000),
          endedAt: null,
          terminationReason: null
        }],
        ['cvs_revoked_a1', {
          id: 'cvs_revoked_a1',
          cameraInstanceId: 'cam_a1',
          viewerUserId: userA.id,
          sessionTokenHash: hashSessionToken('cvt_revoked_a1'),
          status: CameraStreamSessionStatus.REVOKED,
          transportType: CameraTransportType.P2P,
          expiresAt: new Date(Date.now() + 900_000),
          endedAt: new Date(),
          terminationReason: 'REVOKED_BY_USER'
        }],
        ['cvs_expired_a1', {
          id: 'cvs_expired_a1',
          cameraInstanceId: 'cam_a1',
          viewerUserId: userA.id,
          sessionTokenHash: hashSessionToken('cvt_expired_a1'),
          status: CameraStreamSessionStatus.INITIATED,
          transportType: CameraTransportType.P2P,
          expiresAt: new Date(Date.now() - 10_000),
          endedAt: null,
          terminationReason: null
        }],
        ['cvs_b1', {
          id: 'cvs_b1',
          cameraInstanceId: 'cam_b1',
          viewerUserId: userB.id,
          sessionTokenHash: hashSessionToken('cvt_b1'),
          status: CameraStreamSessionStatus.ACTIVE,
          transportType: CameraTransportType.TURN_RELAY,
          expiresAt: new Date(Date.now() + 900_000),
          endedAt: null,
          terminationReason: null
        }]
      ]),
      auditEvents: []
    };

    hasEntitlement = true;
    Object.assign(config as any, {
      TURN_ENABLED: true,
      TURN_SHARED_SECRET: TEST_SHARED_SECRET,
      TURN_REALM: 'turn.zdexcloud.example',
      TURN_PUBLIC_HOSTS: 'turn.zdexcloud.example',
      TURN_UDP_PORT: 3478,
      TURN_TCP_PORT: 3478,
      TURN_TLS_ENABLED: true,
      TURN_TLS_HOST: 'turn.zdexcloud.example',
      TURN_TLS_PORT: 5349,
      TURN_TLS_CERT_CONFIGURED: true,
      TURN_RELAY_MIN_PORT: 49152,
      TURN_RELAY_MAX_PORT: 65535,
      TURN_CREDENTIAL_TTL_SECONDS: 600
    });

    originalPrismaRefs = {
      userSession: prisma.userSession,
      deviceAuthCredential: prisma.deviceAuthCredential,
      deviceInstallationClaim: prisma.deviceInstallationClaim,
      cameraInstance: prisma.cameraInstance,
      cameraStreamSession: prisma.cameraStreamSession,
      cameraAccessAuditEvent: prisma.cameraAccessAuditEvent
    };
    originalEntitlementFn = EntitlementService.resolveUserEntitlements;
    (EntitlementService as any).resolveUserEntitlements = async () => ({
      camera: { liveStreamingEnabled: hasEntitlement },
      cameraStreaming: hasEntitlement
    });

    (prisma as any).userSession = {
      findFirst: async ({ where }: any) => {
        const row = db.userSessions.get(where.tokenHash);
        if (!row) return null;
        if (where.expiresAt?.gt && row.expiresAt <= where.expiresAt.gt) return null;
        return row;
      }
    };
    (prisma as any).deviceAuthCredential = {
      findUnique: async ({ where }: any) => {
        if (where.credentialHash) return db.deviceAuthCredentials.get(where.credentialHash) || null;
        if (where.deviceId) {
          return Array.from(db.deviceAuthCredentials.values()).find((c) => c.deviceId === where.deviceId) || null;
        }
        return null;
      }
    };
    (prisma as any).deviceInstallationClaim = {
      findUnique: async ({ where }: any) => db.deviceInstallationClaims.get(where.installationId) || null
    };
    (prisma as any).cameraInstance = {
      findUnique: async ({ where }: any) => db.cameras.get(where.id) || null
    };
    (prisma as any).cameraStreamSession = {
      findUnique: async ({ where }: any) => db.streamSessions.get(where.id) || null,
      update: async ({ where, data }: any) => {
        const cur = db.streamSessions.get(where.id);
        if (!cur) return null;
        const next = { ...cur, ...data };
        db.streamSessions.set(where.id, next);
        return next;
      },
      count: async ({ where }: any) => {
        let total = 0;
        for (const sess of db.streamSessions.values()) {
          const camOk = !where.cameraInstanceId || sess.cameraInstanceId === where.cameraInstanceId;
          const statusOk = !where.status?.in || where.status.in.includes(sess.status);
          const expOk = !where.expiresAt?.gt || (sess.expiresAt && sess.expiresAt > where.expiresAt.gt);
          if (camOk && statusOk && expOk) total++;
        }
        return total;
      }
    };
    (prisma as any).cameraAccessAuditEvent = {
      create: async ({ data }: any) => {
        const rec = { id: `audit_${db.auditEvents.length + 1}`, ...data };
        db.auditEvents.push(rec);
        return rec;
      }
    };

    app = Fastify();
    app.setErrorHandler(globalErrorHandler);
    await app.register(cookie);
    await app.register(rateLimit, { global: false });
    await app.register(cameraRoutes, { prefix: '/api/v1' });
  });

  afterEach(async () => {
    if (app) {
      await app.close();
      app = null;
    }
    Object.assign(prisma, originalPrismaRefs);
    (EntitlementService as any).resolveUserEntitlements = originalEntitlementFn;
    Object.assign(config as any, ORIGINAL_CFG);
  });

  it('1. Validates Coturn template & entrypoint hardening without embedded secrets or public admin interfaces', () => {
    const repoRoot = path.resolve(process.cwd(), '../..');
    const confTemplate = fs.readFileSync(path.join(repoRoot, 'infra/coturn/turnserver.conf.template'), 'utf8');
    const entrypoint = fs.readFileSync(path.join(repoRoot, 'infra/coturn/entrypoint.sh'), 'utf8');

    assert.ok(confTemplate.includes('use-auth-secret'));
    assert.ok(confTemplate.includes('static-auth-secret=__TURN_SHARED_SECRET__'));
    assert.ok(confTemplate.includes('no-cli'));
    assert.ok(confTemplate.includes('no-multicast-peers'));
    assert.ok(confTemplate.includes('no-loopback-peers'));
    assert.ok(confTemplate.includes('denied-peer-ip=10.0.0.0-10.255.255.255'));
    assert.ok(confTemplate.includes('denied-peer-ip=169.254.0.0-169.254.255.255'));
    assert.ok(confTemplate.includes('min-port=__TURN_RELAY_MIN_PORT__'));
    assert.ok(confTemplate.includes('max-port=__TURN_RELAY_MAX_PORT__'));
    assert.equal(confTemplate.includes('no-auth'), false);
    assert.equal(confTemplate.includes('web-admin'), false);
    assert.ok(entrypoint.includes('chmod 600 "$RUNTIME_CONF"'));
  });

  it('2. Produces standard Coturn RFC 5766 HMAC-SHA1 ephemeral credentials bounded by session expiry', async () => {
    const now = new Date('2026-12-02T10:00:00.000Z');
    const result = await TurnCredentialService.issueCredentialsForAuthorizedSession({
      cameraId: 'cam_a1',
      sessionId: 'cvs_valid_a1',
      actor: { actorType: 'USER', userId: userA.id },
      context: { now }
    });

    assert.equal(result.ttlSeconds, 600);
    assert.equal(result.realm, 'turn.zdexcloud.example');
    assert.equal(result.iceServers.length, 2);
    assert.deepEqual(result.iceServers[0].urls, ['stun:turn.zdexcloud.example:3478']);
    const turnEntry = result.iceServers[1];
    assert.equal(turnEntry.hasEphemeralCredentials, true);
    assert.ok(turnEntry.urls.includes('turn:turn.zdexcloud.example:3478?transport=udp'));
    assert.ok(turnEntry.urls.includes('turn:turn.zdexcloud.example:3478?transport=tcp'));
    assert.ok(turnEntry.urls.includes('turns:turn.zdexcloud.example:5349?transport=tcp'));

    const expectedTimestamp = Math.floor(now.getTime() / 1000) + 600;
    assert.equal(turnEntry.username, `${expectedTimestamp}:${userA.id}:cvs_valid_a1:VIEWER`);
    assert.equal(turnEntry.expiresAtEpochSec, expectedTimestamp);

    const recomputed = crypto.createHmac('sha1', TEST_SHARED_SECRET).update(turnEntry.username!).digest('base64');
    assert.equal(turnEntry.credential, recomputed);
    assert.equal(computeCoturnHmacSha1Credential(TEST_SHARED_SECRET, turnEntry.username!), recomputed);
    assert.ok(!JSON.stringify(result).includes(TEST_SHARED_SECRET));
  });

  it('3. Clamps TURN credential TTL to shorter session expiration window and rejects expired sessions', async () => {
    const shortRes = await TurnCredentialService.issueCredentialsForAuthorizedSession({
      cameraId: 'cam_a1',
      sessionId: 'cvs_short_a1',
      actor: { actorType: 'USER', userId: userA.id }
    });
    assert.ok(shortRes.ttlSeconds <= 120 && shortRes.ttlSeconds > 0);

    await assert.rejects(
      TurnCredentialService.issueCredentialsForAuthorizedSession({
        cameraId: 'cam_a1',
        sessionId: 'cvs_expired_a1',
        actor: { actorType: 'USER', userId: userA.id }
      }),
      (err: any) => err.code === 'SESSION_EXPIRED' && err.statusCode === 403
    );
    assert.equal(db.streamSessions.get('cvs_expired_a1')!.status, CameraStreamSessionStatus.TIMED_OUT);
  });

  it('4. Rejects missing TURN shared secret and invalid production config fail-closed without public fallback', async () => {
    (config as any).TURN_SHARED_SECRET = '';
    const res = await app!.inject({
      method: 'POST',
      url: '/api/v1/cameras/cam_a1/turn-credentials',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { sessionId: 'cvs_valid_a1' }
    });
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().error.code, 'TURN_UNAVAILABLE');

    const prodMissing = validateTurnConfiguration({
      NODE_ENV: 'production',
      TURN_SHARED_SECRET: '',
      TURN_REALM: '',
      TURN_PUBLIC_HOSTS: ''
    });
    assert.equal(prodMissing.valid, false);
    assert.ok(prodMissing.errors.length >= 3);

    const thirdPartyRejected = validateTurnConfiguration({
      NODE_ENV: 'production',
      TURN_SHARED_SECRET: TEST_SHARED_SECRET,
      TURN_REALM: 'turn.zdexcloud.com',
      TURN_PUBLIC_HOSTS: 'stun.l.google.com,openrelay.metered.ca'
    });
    assert.equal(thirdPartyRejected.valid, false);
    assert.ok(thirdPartyRejected.errors.some((e) => e.includes('Third-party public STUN/TURN host is forbidden')));

    const tlsCertRequired = validateTurnConfiguration({
      NODE_ENV: 'production',
      TURN_SHARED_SECRET: TEST_SHARED_SECRET,
      TURN_REALM: 'turn.zdexcloud.com',
      TURN_PUBLIC_HOSTS: 'turn.zdexcloud.com',
      TURN_TLS_ENABLED: true,
      TURN_TLS_CERT_CONFIGURED: false
    });
    assert.equal(tlsCertRequired.valid, false);

    const envRes = validateEnvironment({
      NODE_ENV: 'production',
      DATABASE_URL: 'mysql://u:p@db.internal:3306/prod',
      CORS_ORIGIN: 'https://zdexcloud.com',
      API_BASE_URL: 'https://api.zdexcloud.com/api/v1',
      TURN_ENABLED: true,
      TURN_SHARED_SECRET: 'placeholder_secret',
      TURN_REALM: 'localhost',
      TURN_PUBLIC_HOSTS: '127.0.0.1'
    });
    assert.equal(envRes.valid, false);
  });

  it('5. Enforces strict viewer, ownership, revocation, entitlement, and device-camera authentication boundaries', async () => {
    // Unauthenticated rejected 401
    const unauth = await app!.inject({
      method: 'POST',
      url: '/api/v1/cameras/cam_a1/turn-credentials',
      payload: { sessionId: 'cvs_valid_a1' }
    });
    assert.equal(unauth.statusCode, 401);

    // Cross-account access fails closed 404
    const crossUser = await app!.inject({
      method: 'POST',
      url: '/api/v1/cameras/cam_a1/turn-credentials',
      headers: { authorization: `Bearer ${tokenB}` },
      payload: { sessionId: 'cvs_valid_a1' }
    });
    assert.equal(crossUser.statusCode, 404);

    // Session bound to wrong camera rejected
    const crossSession = await app!.inject({
      method: 'POST',
      url: '/api/v1/cameras/cam_a1/turn-credentials',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { sessionId: 'cvs_b1' }
    });
    assert.equal(crossSession.statusCode, 403);
    assert.equal(crossSession.json().error.code, 'SESSION_OWNERSHIP_MISMATCH');

    // Revoked session rejected
    const revoked = await app!.inject({
      method: 'POST',
      url: '/api/v1/cameras/cam_a1/turn-credentials',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { sessionId: 'cvs_revoked_a1' }
    });
    assert.equal(revoked.statusCode, 403);
    assert.equal(revoked.json().error.code, 'SESSION_REVOKED');

    // Subscription entitlement required
    hasEntitlement = false;
    const noEnt = await app!.inject({
      method: 'POST',
      url: '/api/v1/cameras/cam_a1/turn-credentials',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { sessionId: 'cvs_valid_a1' }
    });
    assert.equal(noEnt.statusCode, 403);
    assert.equal(noEnt.json().error.code, 'CAMERA_STREAMING_NOT_ENTITLED');
    hasEntitlement = true;

    // Linked Android device credential succeeds with CAMERA role + Cache-Control no-store
    const devRes = await app!.inject({
      method: 'POST',
      url: '/api/v1/cameras/cam_a1/turn-credentials',
      headers: { 'x-device-credential': devCredA },
      payload: { sessionId: 'cvs_valid_a1' }
    });
    assert.equal(devRes.statusCode, 200);
    assert.ok(devRes.headers['cache-control']?.toString().includes('no-store'));
    assert.ok(devRes.json().data.iceServers[1].username.endsWith(':CAMERA'));
  });

  it('6. Enforces 5 requests/minute rate limit on TURN credentials and never leaks secrets in logs, errors, or Storage', async () => {
    assert.equal(cameraTurnCredentialRateLimitConfig.max, 5);

    for (let i = 0; i < 5; i++) {
      const ok = await app!.inject({
        method: 'POST',
        url: '/api/v1/cameras/cam_a1/turn-credentials',
        headers: { authorization: `Bearer ${tokenA}` },
        payload: { sessionId: 'cvs_valid_a1' }
      });
      assert.equal(ok.statusCode, 200);
    }

    const throttled = await app!.inject({
      method: 'POST',
      url: '/api/v1/cameras/cam_a1/turn-credentials',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { sessionId: 'cvs_valid_a1' }
    });
    assert.equal(throttled.statusCode, 429);
    assert.equal(throttled.json().error.code, 'RATE_LIMITED');

    // Audit records never include shared secrets, HMAC credentials, or ICE URLs
    const turnAudits = db.auditEvents.filter((e) => e.eventType === CameraAuditEventType.TURN_CREDENTIALS_ISSUED);
    assert.equal(turnAudits.length, 5);
    const serializedAudits = JSON.stringify(turnAudits);
    assert.equal(serializedAudits.includes(TEST_SHARED_SECRET), false);
    assert.equal(serializedAudits.includes('iceServers'), false);

    // Log and error sanitizers redact TURN secrets and ICE structures
    const sanitized = sanitizeLogMetadata({
      TURN_SHARED_SECRET: TEST_SHARED_SECRET,
      credential: 'hmac_output_value',
      iceServers: [{ urls: ['turn:turn.zdexcloud.example:3478'] }]
    });
    assert.equal(sanitized.TURN_SHARED_SECRET, '[REDACTED]');
    assert.equal(sanitized.credential, '[REDACTED]');
    assert.equal(sanitized.iceServers, '[REDACTED]');
    assert.ok(!ErrorSanitizer.sanitizeMessage(`turn://user:${TEST_SHARED_SECRET}@turn.zdexcloud.example`).includes(TEST_SHARED_SECRET));

    // Storage gateway service surface remains untouched and decoupled
    assert.equal(typeof GatewayService, 'function');
  });
});
