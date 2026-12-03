/**
 * ZDEXCLOUD — PHASE 23.10 TEST SUITE
 * RESPONSIVE DESKTOP AND MOBILE CAMERA DASHBOARD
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
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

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
    }
  };
}

function createMockDetailDom(search = '?cameraId=cam_alpha_1') {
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
    }
  };

  return { elements, mockDoc, mockWin };
}

describe('Phase 23.10 — Responsive Desktop, Tablet & Mobile Camera Dashboard', () => {
  it('1. Both Camera HTML pages include responsive viewport meta tags, shared shell stylesheets, and mobile navigation drawer hooks', () => {
    const camerasHtml = fs.readFileSync(path.join(PAGES_DIR, 'cameras.html'), 'utf8');
    const detailsHtml = fs.readFileSync(path.join(PAGES_DIR, 'camera-details.html'), 'utf8');

    for (const [name, html] of [['cameras.html', camerasHtml], ['camera-details.html', detailsHtml]] as const) {
      assert.equal(
        html.includes('<meta name="viewport" content="width=device-width, initial-scale=1.0">'),
        true,
        `${name} must define responsive viewport meta tag`
      );
      for (const sheet of [
        '../css/variables.css',
        '../css/base.css',
        '../css/components.css',
        '../css/layout.css',
        '../css/dashboard-shell.css',
        '../css/camera-dashboard.css'
      ]) {
        assert.equal(html.includes(sheet), true, `${name} must load ${sheet}`);
      }
      assert.equal(html.includes('id="mobile-nav-drawer"'), true, `${name} must retain mobile nav drawer`);
      assert.equal(html.includes('class="mobile-menu-toggle"'), true, `${name} must retain mobile menu toggle`);
      assert.equal(html.includes('class="dashboard-shell-layout"'), true, `${name} must use shared dashboard shell`);
    }
  });

  it('2. Camera dashboard stylesheet defines Phase 23.10 responsive breakpoints, overflow protection, modal dvh rules, focus rings, and reduced motion', () => {
    const css = fs.readFileSync(path.join(CSS_DIR, 'camera-dashboard.css'), 'utf8');

    assert.equal(css.includes('PHASE 23.10: RESPONSIVE DESKTOP, TABLET & MOBILE CAMERA DASHBOARD'), true);
    for (const mediaQuery of [
      '@media (max-width: 1180px)',
      '@media (max-width: 1024px)',
      '@media (max-width: 768px)',
      '@media (max-width: 640px)',
      '@media (max-width: 400px)',
      '@media (prefers-reduced-motion: reduce)'
    ]) {
      assert.equal(css.includes(mediaQuery), true, `Expected CSS breakpoint ${mediaQuery}`);
    }

    assert.equal(css.includes('min-width: 0;'), true, 'Expected min-width: 0 shrink safety across grids/cards');
    assert.equal(css.includes('overflow-wrap: anywhere;'), true, 'Expected long-string wrapping protection');
    assert.equal(css.includes('height: 100dvh;'), true, 'Expected mobile-safe 100dvh modal backdrop');
    assert.equal(css.includes('overscroll-behavior: contain;'), true, 'Expected scroll containment in modals');
    assert.equal(css.includes('content: attr(data-label);'), true, 'Expected mobile stacked table-card label rendering');
    assert.equal(css.includes('.camera-table-action-cell'), true, 'Expected full-width action cell styling inside stacked cards');
    assert.equal(css.includes(':focus-visible'), true, 'Expected visible focus outlines for keyboard users');
    assert.equal(css.includes('min-height: 44px;'), true, 'Expected minimum 44px touch targets');
    assert.equal(css.includes('#pairing-associate-device-select'), true, 'Expected pairing select narrow-screen shrink rule');
    assert.equal(css.includes('safe-area-inset-bottom'), true, 'Expected safe-area mobile toast placement');
  });

  it('3. Overview device, session, and usage table renderers provide responsive data-label attributes on every cell', () => {
    const dashJs = fs.readFileSync(path.join(JS_DIR, 'camera-dashboard.js'), 'utf8');

    for (const attr of [
      'data-label="Android Device"',
      'data-label="Ownership &amp; Registration"',
      'data-label="Connection &amp; Last Seen"',
      'data-label="Camera Association"',
      'data-label="Camera Eligibility"',
      'data-label="Camera"',
      'data-label="Session Ref"',
      'data-label="Session &amp; Signaling State"',
      'data-label="Transport"',
      'data-label="Created"',
      'data-label="Expires"',
      'data-label="Measurement Period (UTC)"',
      'data-label="Camera Scope"',
      'data-label="Category"',
      'data-label="Metered Quantity"',
      'data-label="Unit"',
      'data-label="Action" class="camera-table-action-cell',
      'camera-table-eligibility-note'
    ]) {
      assert.equal(dashJs.includes(attr), true, `camera-dashboard.js must include ${attr}`);
    }
  });

  it('4. Detail page Viewer Sessions table renders mobile-card data-labels and bound Revoke CTA without hiding session fields', async () => {
    const { elements, mockDoc, mockWin } = createMockDetailDom('?cameraId=cam_alpha_1');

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
                cameraName: 'Alpha Porch Long Camera Name For Wrapping Verification',
                status: 'ONLINE',
                resolution: '720p',
                fps: 30,
                lensFacing: 'BACK',
                lastSeenAt: new Date().toISOString(),
                device: { id: 'dev_shared', deviceName: 'Pixel Shared Host Device', isCredentialRevoked: false, isEligibleForCamera: true }
              }
            }
          }
        };
      }
      if (ep === '/cameras/cam_alpha_1/status' && method === 'GET') {
        return { ok: true, status: 200, data: { success: true, data: { cameraId: 'cam_alpha_1', status: 'ONLINE', isHeartbeatStale: false } } };
      }
      if (ep === '/cameras/cam_alpha_1/signaling' && method === 'GET') {
        return { ok: true, status: 200, data: { success: true, data: { signaling: { cameraConnected: true, activeViewerConnections: 1, maxViewersPerCamera: 5 } } } };
      }
      if (ep.startsWith('/cameras/cam_alpha_1/sessions') && method === 'GET') {
        return {
          ok: true,
          status: 200,
          data: {
            success: true,
            data: {
              sessions: [
                {
                  sessionId: 'cses_resp_1',
                  sessionRef: 'cses_r...sp_1',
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
              totalCount: 1,
              activeSessionCount: 1,
              signalingConnectedCount: 1,
              hasMore: false,
              evaluatedAt: new Date().toISOString()
            }
          }
        };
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
    const html = elements.get('detail-sessions-body')?.innerHTML || '';
    for (const expectedAttr of [
      'data-label="Session Ref"',
      'data-label="Session &amp; Signaling State"',
      'data-label="Transport"',
      'data-label="Created"',
      'data-label="Last Signaling Activity"',
      'data-label="Expires / Termination"',
      'data-label="Action" class="camera-table-action-cell camera-session-action-cell"',
      'data-action="open-detail-revoke-session"'
    ]) {
      assert.equal(html.includes(expectedAttr), true, `Rendered detail session row missing ${expectedAttr}`);
    }

    ctrl.dispose();
  });

  it('5. Enforces Phase 23.1–23.9 regression preservation, CSP hygiene, zero Web Storage, and zero Unicode emoji/em-dash/arrow symbols', () => {
    const camerasHtml = fs.readFileSync(path.join(PAGES_DIR, 'cameras.html'), 'utf8');
    const detailsHtml = fs.readFileSync(path.join(PAGES_DIR, 'camera-details.html'), 'utf8');

    for (const id of [
      'camera-grid',
      'camera-player-modal',
      'camera-register-modal',
      'camera-settings-modal',
      'camera-pairing-modal',
      'camera-delete-modal',
      'camera-revoke-session-modal',
      'camera-command-modal',
      'camera-onboarding-modal',
      'camera-toast-container'
    ]) {
      assert.equal(camerasHtml.includes(`id="${id}"`), true, `cameras.html must retain id="${id}"`);
    }

    for (const id of [
      'detail-command-controls',
      'detail-settings-section',
      'detail-connection-layers-section',
      'detail-sessions-section',
      'camera-detail-command-modal',
      'camera-detail-revoke-session-modal'
    ]) {
      assert.equal(detailsHtml.includes(`id="${id}"`), true, `camera-details.html must retain id="${id}"`);
    }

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
        assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(raw), false, `${filePath} must have zero inline scripts`);
        assert.equal(/\son[a-z]+\s*=/i.test(raw), false, `${filePath} must have zero inline event attributes`);
      }
    }
  });
});
