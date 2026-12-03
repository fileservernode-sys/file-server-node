import Fastify, { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config/env.js';
import { registerSecurityPlugins } from './middleware/security.js';
import { globalErrorHandler } from './middleware/error-handler.js';
import { createErrorResponse, createSuccessResponse } from './schemas/response.js';
import { apiV1Routes } from './routes/index.js';
import { defaultGatewayService } from './gateway/gateway_service.js';
import { getAdminCspHeader, getCameraDashboardCspHeader } from './utils/security.js';
import { metricsCollector } from './observability/metrics.js';
import { checkDatabaseReadiness } from './config/database.js';
import { RequestContextStore } from './observability/request_context.js';


import { extractCustomerToken, resolveCustomerSession } from './middleware/customer-auth.js';


const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.apk': 'application/vnd.android.package-archive'
};

function getWebDir(): string {
  const candidates = [
    path.resolve(__dirname, 'gateway/web'),
    path.resolve(process.cwd(), 'dist/gateway/web'),
    path.resolve(process.cwd(), 'src/gateway/web'),
    path.resolve(__dirname, '../src/gateway/web')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

function getFrontendDir(): string {
  const candidates = [
    path.resolve(__dirname, '../../Frontend'),
    path.resolve(process.cwd(), '../Frontend'),
    path.resolve(process.cwd(), 'Frontend'),
    path.resolve(__dirname, '../../../main website/Frontend')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

function parseTrustProxyConfig(val: string): boolean | string | string[] {
  const trimmed = (val || '').trim().toLowerCase();
  if (trimmed === 'false') return false;
  if (trimmed === 'true') return true;
  const items = val.split(',').map(s => s.trim()).filter(Boolean);
  return items.length > 0 ? items : ['loopback', 'linklocal', 'uniquelocal'];
}

export async function buildApp(): Promise<FastifyInstance> {
  const trustProxyConfig = parseTrustProxyConfig(config.TRUST_PROXY);

  const app = Fastify({
    trustProxy: trustProxyConfig,
    bodyLimit: 104857600, // 100 MB body limit for file uploads
    genReqId: (req) => {
      const headerId = req.headers['x-request-id'];
      if (typeof headerId === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(headerId)) {
        return headerId;
      }
      return crypto.randomUUID();
    },
    requestIdHeader: 'x-request-id',
    logger: {
      level: config.LOG_LEVEL,
      redact: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["set-cookie"]',
        'res.headers["set-cookie"]',
        'req.headers["x-razorpay-signature"]',
        'req.headers["x-brevo-webhook-secret"]',
        'req.headers["x-webhook-secret"]',
        'req.headers["x-zdex-csrf-token"]',
        'req.headers["x-zdex-admin-csrf-token"]',
        'req.headers["x-device-credential"]',
        'req.headers["x-viewing-token"]',
        'req.headers["x-admin-session"]',
        'req.headers["x-csrf-token"]',
        'req.headers["x-api-key"]',
        'body.password',
        'body.passwordHash',
        'body.currentPassword',
        'body.newPassword',
        'body.confirmPassword',
        'body.otp',
        'body.code',
        'body.otpCode',
        'body.keySecret',
        'body.webhookSecret',
        'body.deviceCredential',
        'body.viewingToken',
        'body.pairingChallengeToken',
        'body.connectionToken',
        'body.sessionToken',
        'body.sessionTokenHash',
        'body.credentialHash',
        'body.sdp',
        'body.ice',
        'body.iceCandidate',
        'body.candidate',
        'body.offer',
        'body.answer',
        'query.token',
        'query.viewingToken',
        'query.pairingChallengeToken',
        'query.connectionToken',
        'sdp',
        'ice',
        'iceCandidate',
        'candidate',
        'offer',
        'answer',
        'viewingToken',
        'pairingChallengeToken',
        'connectionToken',
        'sessionTokenHash',
        'credentialHash',
        '*.sdp',
        '*.ice',
        '*.iceCandidate',
        '*.candidate',
        '*.offer',
        '*.answer',
        '*.viewingToken',
        '*.pairingChallengeToken',
        '*.connectionToken',
        '*.sessionTokenHash',
        '*.credentialHash',
        '*.credential',
        '*.iceServers',
        'TURN_SHARED_SECRET',
        'turnSharedSecret',
        'data.iceServers'
      ]
    }
  });

  // Attach Content-Type parser that preserves exact raw payload Buffer on request.rawBody
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    try {
      (req as any).rawBody = body;
      const json = body.length === 0 ? {} : JSON.parse(body.toString('utf8'));
      done(null, json);
    } catch (err: any) {
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  // Metrics and Request Correlation Hooks
  app.addHook('onRequest', (request, _reply, done) => {
    (request.raw as any).__startTime = Date.now();
    RequestContextStore.run({ requestId: request.id }, () => {
      done();
    });
  });


  app.addHook('onResponse', async (request, reply) => {
    const start = (request.raw as any).__startTime || Date.now();
    const duration = Date.now() - start;
    metricsCollector.recordHttpRequest(request.method, reply.statusCode, duration);

    try {
      const rawUrl = request.raw.url || request.url || '';
      const urlPath = rawUrl.split('?')[0];
      if (urlPath === '/api/v1/cameras' || urlPath.startsWith('/api/v1/cameras/')) {
        metricsCollector.recordCameraHttpRequest(reply.statusCode, duration);
      }
    } catch {
      // Never allow metrics aggregation to impact HTTP response completion
    }
  });

  // 1. Security & CORS
  await registerSecurityPlugins(app);

  // 2. Attach Content-Security-Policy, Frame Protection, and Request-ID Hook
  app.addHook('onSend', async (request, reply) => {
    if (request.id) {
      reply.header('x-request-id', request.id);
    }

    const rawUrl = request.raw.url || request.url || '';
    const urlPath = rawUrl.split('?')[0];

    if (urlPath === '/admin' || urlPath.startsWith('/admin/') || urlPath.startsWith('/api/v1/admin/')) {
      reply.header('Content-Security-Policy', getAdminCspHeader());
      reply.header('X-Frame-Options', 'DENY');
    } else if (
      urlPath === '/cameras' ||
      urlPath === '/cameras/' ||
      urlPath === '/cameras.html' ||
      urlPath === '/pages/cameras.html' ||
      urlPath === '/camera-details' ||
      urlPath === '/camera-details/' ||
      urlPath === '/camera-details.html' ||
      urlPath === '/pages/camera-details.html' ||
      urlPath === '/api/v1/cameras' ||
      urlPath.startsWith('/api/v1/cameras/')
    ) {
      const allowLocalDev = config.NODE_ENV === 'development' || config.NODE_ENV === 'test';
      reply.header(
        'Content-Security-Policy',
        getCameraDashboardCspHeader({
          allowLocalDev,
          extraConnectOrigins: [config.API_BASE_URL]
        })
      );
      reply.header('X-Frame-Options', 'DENY');
      reply.header('Referrer-Policy', 'no-referrer');
    }
  });

  // 3. Global Error Handler
  app.setErrorHandler(globalErrorHandler);

  // 4. Root Health & Readiness Probes (For Cloud LB & Kubernetes)
  app.get('/health', async () => ({
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: process.uptime()
  }));

  app.get('/health/live', async () => ({
    status: 'live',
    timestamp: new Date().toISOString()
  }));

  app.get('/health/ready', async (_req, reply) => {
    const isReady = await checkDatabaseReadiness();
    if (isReady) {
      return reply.status(200).send({
        status: 'ready',
        database: 'connected',
        timestamp: new Date().toISOString()
      });
    }
    return reply.status(503).send({
      status: 'unavailable',
      database: 'disconnected',
      timestamp: new Date().toISOString()
    });
  });

  // 5. API Versioning Router (/api/v1)
  await app.register(apiV1Routes, { prefix: '/api/v1' });

  // 5. Subdomain File Manager & Frontend Static File Serving Router
  app.setNotFoundHandler(async (request, reply) => {
    const rawUrl = request.raw.url || request.url || '';
    const urlPath = rawUrl.split('?')[0];

    // If it's a non-existent /api/ route, return standard 404 JSON
    if (urlPath.startsWith('/api/')) {
      return reply.status(404).send(createErrorResponse('NOT_FOUND', `Route ${request.method}:${request.url} not found`, request.id));
    }


    // Storage proxy API routes for phone file server
    if (
      urlPath.startsWith('/api/files') ||
      urlPath.startsWith('/api/storage') ||
      urlPath.startsWith('/api/folders') ||
      urlPath.startsWith('/api/rename') ||
      urlPath.startsWith('/api/upload') ||
      urlPath.startsWith('/api/download')
    ) {
      return defaultGatewayService.handleFastifyStorageRequest(request, reply);
    }

    // Protected APK / App Download Route
    // Access strictly restricted to authenticated customers with an active platform session
    if (urlPath.startsWith('/downloads/') || urlPath === '/api/v1/download/app' || urlPath.endsWith('.apk')) {
      const authCtx = extractCustomerToken(request);
      if (!authCtx.token) {
        const acceptsHtml = String(request.headers.accept || '').includes('text/html');
        if (acceptsHtml) {
          return reply.redirect('/pages/get-started.html?auth=required&target=download');
        }
        return reply.status(401).send(createErrorResponse('UNAUTHORIZED', 'Authentication required to download the ZdexCloud application', request.id));
      }

      const session = await resolveCustomerSession(authCtx.token);
      if (!session || !session.user) {
        const acceptsHtml = String(request.headers.accept || '').includes('text/html');
        if (acceptsHtml) {
          return reply.redirect('/pages/login.html?session=expired&target=download');
        }
        return reply.status(401).send(createErrorResponse('UNAUTHORIZED', 'Session expired. Please log in to download the application.', request.id));
      }

      // Candidate file paths for the compiled release APK
      const candidatePaths = [
        path.resolve(getFrontendDir(), 'downloads/zdexcloud-latest.apk'),
        path.resolve(process.cwd(), 'main website/Frontend/downloads/zdexcloud-latest.apk'),
        path.resolve(process.cwd(), 'Frontend/downloads/zdexcloud-latest.apk'),
        path.resolve(process.cwd(), '../Frontend/downloads/zdexcloud-latest.apk'),
        path.resolve(process.cwd(), 'Android App APK/app-release.apk'),
        path.resolve(process.cwd(), '../Android App APK/app-release.apk')
      ];

      let apkFile: string | null = null;
      for (const p of candidatePaths) {
        if (fs.existsSync(p) && fs.statSync(p).isFile()) {
          apkFile = p;
          break;
        }
      }

      if (!apkFile) {
        return reply.status(404).send(createErrorResponse('NOT_FOUND', 'Application package temporarily unavailable', request.id));
      }

      const stat = fs.statSync(apkFile);
      reply.header('Content-Type', 'application/vnd.android.package-archive');
      reply.header('Content-Disposition', 'attachment; filename="zdexcloud-latest.apk"');
      reply.header('Content-Length', stat.size);
      reply.header('Cache-Control', 'private, no-cache, no-store, must-revalidate');
      reply.header('Pragma', 'no-cache');
      return reply.send(fs.createReadStream(apkFile));
    }

    const hostHeader = (request.headers.host || '').split(':')[0].toLowerCase();
    const query = request.query as Record<string, any> | undefined;

    // Exact hostnames that serve the main marketing landing website & dashboard
    const mainWebsiteHosts = new Set([
      'zdexcloud.com',
      'www.zdexcloud.com',
      'app.zdexcloud.com',
      'localhost',
      '127.0.0.1'
    ]);

    // Detect if this request is targeting a Personal File Manager subdomain or endpoint
    const isSubdomain =
      urlPath.startsWith('/file-manager') ||
      !!query?.['endpoint'] ||
      !!query?.['deviceId'] ||
      hostHeader.startsWith('srv-') ||
      hostHeader.startsWith('node-') ||
      (!mainWebsiteHosts.has(hostHeader) && hostHeader.includes('.'));

    const baseDir = isSubdomain ? getWebDir() : getFrontendDir();
    let relativePath = urlPath === '/' ? '/index.html' : urlPath;
    if (relativePath.startsWith('/file-manager')) {
      relativePath = relativePath.replace(/^\/file-manager/, '') || '/index.html';
    }

    let filePath = path.normalize(path.join(baseDir, relativePath));
    const isAdminRoute = urlPath === '/admin' || urlPath.startsWith('/admin/');

    const applyCacheHeaders = (isHtml: boolean, isAsset: boolean, ext: string = '') => {
      if (isHtml) {
        if (isAdminRoute || filePath.includes(`${path.sep}admin`)) {
          reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');
          reply.header('Pragma', 'no-cache');
          reply.header('Expires', '0');
        } else {
          reply.header('Cache-Control', 'no-cache, must-revalidate');
        }
      } else if (ext === '.js' || ext === '.css') {
        reply.header('Cache-Control', 'no-cache, must-revalidate');
        reply.header('Pragma', 'no-cache');
      } else if (isAsset) {
        if (isAdminRoute || filePath.includes(`${path.sep}admin`)) {
          reply.header('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
        } else {
          reply.header('Cache-Control', 'public, max-age=86400');
        }
      }
    };

    // 1. Direct file match
    if (filePath.startsWith(baseDir) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const isHtml = ext === '.html';
      const isAsset = ext === '.css' || ext === '.js' || ext === '.svg' || ext === '.png' || ext === '.jpg' || ext === '.woff' || ext === '.woff2' || ext === '.ico';
      applyCacheHeaders(isHtml, isAsset, ext);
      reply.type(contentType);
      return reply.send(fs.createReadStream(filePath));
    }

    // 2. Clean SEO slug match (e.g. /product -> /product.html or /pages/product.html or /admin/login -> /admin/login.html)
    if (!path.extname(relativePath)) {
      const candidates = [
        path.normalize(path.join(baseDir, `${relativePath}.html`)),
        path.normalize(path.join(baseDir, relativePath, 'index.html')),
        path.normalize(path.join(baseDir, 'pages', `${relativePath}.html`)),
        path.normalize(path.join(baseDir, 'pages', relativePath))
      ];

      for (const candidate of candidates) {
        if (candidate.startsWith(baseDir) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          applyCacheHeaders(true, false);
          reply.type('text/html; charset=utf-8');
          return reply.send(fs.createReadStream(candidate));
        }
      }
    }

    // 3. Direct /pages/ route match with .html fallback
    if (relativePath.startsWith('/pages/')) {
      const pageFile = path.normalize(path.join(baseDir, relativePath));
      if (pageFile.startsWith(baseDir) && fs.existsSync(pageFile) && fs.statSync(pageFile).isFile()) {
        applyCacheHeaders(true, false);
        reply.type('text/html; charset=utf-8');
        return reply.send(fs.createReadStream(pageFile));
      }
    }

    // 4. Fallback to index.html for SPA routes (non-admin root)
    if (!isAdminRoute) {
      const indexPath = path.join(baseDir, 'index.html');
      if (fs.existsSync(indexPath) && fs.statSync(indexPath).isFile()) {
        applyCacheHeaders(true, false);
        reply.type('text/html; charset=utf-8');
        return reply.send(fs.createReadStream(indexPath));
      }
    }

    // Fallback 404
    const acceptsHtml = String(request.headers.accept || '').includes('text/html');
    if (acceptsHtml) {
      reply.type('text/html; charset=utf-8');
      return reply.status(404).send('<!DOCTYPE html><html><head><meta charset="utf-8"><title>404 Not Found - ZdexCloud</title><style>body{font-family:sans-serif;background:#0B0F19;color:#F9FAFB;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;}</style></head><body><div style="text-align:center;"><h1>404</h1><p>Resource not found</p><a href="/" style="color:#3B82F6;">Return Home</a></div></body></html>');
    }

    return reply.status(404).send(createErrorResponse('NOT_FOUND', `Resource not found`, request.id));
  });


  return app;
}
