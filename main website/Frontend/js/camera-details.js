/**
 * ZDEXCLOUD INDIVIDUAL CAMERA DETAIL CONTROLLER
 * Phase 23.3: Dedicated Camera Detail Inspection Page (camera-details.html)
 *
 * Responsibilities:
 * - Parses and validates `?cameraId=<cameraId>` strictly as an opaque lookup parameter
 * - Enforces authenticated session checks and fail-closed backend ownership responses (401/403/404)
 * - Coordinates parallel non-secret reads from GET /cameras/:cameraId, /status, and /signaling
 * - Protects against stale responses and rapid navigation races with AbortController + generation fencing
 * - Separates host lifecycle, signaling connectivity, command state, config, and truthful playback boundaries
 *
 * Security & CSP Invariants:
 * - Zero inline scripts or inline `on*` event attributes (`script-src 'self'`)
 * - Zero secrets, session tokens, TURN credentials, raw installationIds, or Web Storage persistence
 * - Escapes all API strings prior to HTML rendering
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    var apiDep = null;
    var dashDep = null;
    try { apiDep = require('./camera-api.js'); } catch (_) {}
    try { dashDep = require('./camera-dashboard.js'); } catch (_) {}
    module.exports = factory(apiDep, dashDep);
  } else {
    root.ZdexCameraDetails = factory(root.CameraAPI || null, root.ZdexCameraDashboard || null);
  }
}(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this), function (defaultApi, defaultDash) {
  'use strict';

  var CAMERA_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

  function escapeHtmlFallback(value) {
    if (value === null || value === undefined) return '';
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatRelativeFallback(isoString, nowMs) {
    if (!isoString) return 'Never';
    var parsed = Date.parse(isoString);
    if (!Number.isFinite(parsed)) return 'Unknown';
    var now = typeof nowMs === 'number' ? nowMs : Date.now();
    var diffSec = Math.max(0, Math.floor((now - parsed) / 1000));
    if (diffSec < 60) return 'Just now';
    if (diffSec < 3600) return Math.floor(diffSec / 60) + 'm ago';
    if (diffSec < 86400) return Math.floor(diffSec / 3600) + 'h ago';
    return Math.floor(diffSec / 86400) + 'd ago';
  }

  function maskSafeRefFallback(value) {
    var s = typeof value === 'string' ? value.trim() : '';
    if (!s) return '--';
    if (s.length <= 10) return s.slice(0, 2) + '***';
    return s.slice(0, 4) + '...' + s.slice(-4);
  }

  function formatIsoTimestamp(isoString, dash) {
    if (!isoString) return 'Never reported';
    var parsed = Date.parse(isoString);
    if (!Number.isFinite(parsed)) return 'Unknown timestamp';
    var relFn = dash && typeof dash.formatRelativeTime === 'function'
      ? dash.formatRelativeTime
      : formatRelativeFallback;
    var isoUtc = new Date(parsed).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
    return relFn(isoString) + ' (' + isoUtc + ')';
  }

  /**
   * Validates the `?cameraId=<id>` query parameter strictly as a safe lookup identifier.
   * Never treats URL parameters as proof of ownership or renders raw unsafe URL input.
   */
  function parseCameraIdFromSearch(searchString) {
    var rawSearch = typeof searchString === 'string' ? searchString : '';
    var params;
    try {
      params = new URLSearchParams(rawSearch.charAt(0) === '?' ? rawSearch.slice(1) : rawSearch);
    } catch (_) {
      return { valid: false, reason: 'MALFORMED', cameraId: '' };
    }

    var rawId = params.get('cameraId');
    if (rawId === null) {
      return { valid: false, reason: 'MISSING', cameraId: '' };
    }

    var trimmed = String(rawId).trim();
    if (!trimmed) {
      return { valid: false, reason: 'MISSING', cameraId: '' };
    }

    if (!CAMERA_ID_REGEX.test(trimmed)) {
      return { valid: false, reason: 'MALFORMED', cameraId: '' };
    }

    return { valid: true, reason: 'VALID', cameraId: trimmed };
  }

  /**
   * Maps HTTP/control-plane error responses into fail-closed non-enumerating customer messages.
   */
  function classifyDetailApiFailure(response, cameraApi) {
    var res = response || {};
    var api = cameraApi || defaultApi;
    var errObj = res.data && res.data.error ? res.data.error : (res.error || {});
    var code = errObj && errObj.code ? String(errObj.code).toUpperCase() : '';
    var status = typeof res.status === 'number' ? res.status : 0;

    if (res.aborted === true || code === 'REQUEST_ABORTED') {
      return {
        kind: 'ABORTED',
        code: 'REQUEST_ABORTED',
        title: 'Request Cancelled',
        message: 'Previous camera request was superseded.',
        retryable: false
      };
    }

    if (status === 401 || code === 'UNAUTHORIZED' || code === 'UNAUTHENTICATED') {
      return {
        kind: 'UNAUTHENTICATED',
        code: 'UNAUTHORIZED',
        title: 'Authentication Required',
        message: 'Your ZdexCloud session has expired or is missing. Sign in again to view this camera.',
        retryable: false
      };
    }

    if (status === 404 || code === 'NOT_FOUND' || code === 'CAMERA_NOT_FOUND') {
      return {
        kind: 'NOT_FOUND',
        code: 'NOT_FOUND',
        title: 'Camera Unavailable',
        message: 'The requested camera could not be found or is unavailable for your account.',
        retryable: false
      };
    }

    if (status === 403 || code === 'FORBIDDEN') {
      return {
        kind: 'FORBIDDEN',
        code: 'FORBIDDEN',
        title: 'Access Restricted',
        message: 'Your account does not have permission to inspect this camera resource.',
        retryable: false
      };
    }

    if (status === 400 || code === 'VALIDATION_ERROR') {
      return {
        kind: 'INVALID_CAMERA_ID',
        code: 'VALIDATION_ERROR',
        title: 'Invalid Camera Identifier',
        message: 'The camera identifier in the URL is not in a valid format.',
        retryable: false
      };
    }

    var normalized = api && typeof api.normalizeCameraError === 'function'
      ? api.normalizeCameraError(res, 'NETWORK_ERROR')
      : {
          code: code || 'NETWORK_ERROR',
          title: 'Unable to Load Camera Details',
          message: 'Could not retrieve camera details from the control plane.',
          retryable: true
        };

    return {
      kind: 'API_ERROR',
      code: normalized.code || 'NETWORK_ERROR',
      title: normalized.title || 'Unable to Load Camera Details',
      message: normalized.message || 'Could not retrieve camera details from the control plane.',
      retryable: normalized.retryable !== false
    };
  }

  /**
   * Builds strictly non-secret presentation view models for every Phase 23.3 section.
   */
  function deriveCameraDetailPresentation(cameraPayload, statusPayload, signalingPayload, dashOverride, cmdUiCtxOverride) {
    var dash = dashOverride || defaultDash || {};
    var cam = cameraPayload && typeof cameraPayload === 'object' ? cameraPayload : {};
    var st = statusPayload && typeof statusPayload === 'object' ? statusPayload : {};
    var sigWrap = signalingPayload && typeof signalingPayload === 'object' ? signalingPayload : {};
    var sig = sigWrap.signaling || cam.signaling || {};
    var media = sigWrap.mediaFoundation || {};

    var ent = cam.entitlements && typeof cam.entitlements === 'object' ? cam.entitlements : null;
    var mergedCam = Object.assign({}, cam, {
      status: st.status || cam.status || 'OFFLINE',
      lastSeenAt: st.lastSeenAt !== undefined ? st.lastSeenAt : cam.lastSeenAt,
      startedAt: st.startedAt !== undefined ? st.startedAt : cam.startedAt,
      stoppedAt: st.stoppedAt !== undefined ? st.stoppedAt : cam.stoppedAt,
      isHeartbeatStale: st.isHeartbeatStale !== undefined ? st.isHeartbeatStale : cam.isHeartbeatStale,
      heartbeatTimeoutMs: st.heartbeatTimeoutMs !== undefined ? st.heartbeatTimeoutMs : cam.heartbeatTimeoutMs,
      commandTimeoutMs: st.commandTimeoutMs !== undefined ? st.commandTimeoutMs : cam.commandTimeoutMs,
      activeViewerCount: typeof st.activeViewerCount === 'number' ? st.activeViewerCount : cam.activeViewerCount,
      pendingCommand: st.pendingCommand !== undefined ? st.pendingCommand : cam.pendingCommand,
      lastCommandResolution: st.lastCommandResolution !== undefined ? st.lastCommandResolution : cam.lastCommandResolution,
      signaling: Object.keys(sig).length > 0 ? sig : cam.signaling,
      monitoring: st.monitoring !== undefined ? st.monitoring : cam.monitoring,
      hasReportedHeartbeat: st.hasReportedHeartbeat !== undefined ? st.hasReportedHeartbeat : cam.hasReportedHeartbeat,
      heartbeatStatus: st.heartbeatStatus !== undefined ? st.heartbeatStatus : cam.heartbeatStatus,
      heartbeatAgeMs: st.heartbeatAgeMs !== undefined ? st.heartbeatAgeMs : cam.heartbeatAgeMs,
      lastSuccessfulContactAt: st.lastSuccessfulContactAt !== undefined ? st.lastSuccessfulContactAt : cam.lastSuccessfulContactAt,
      evaluatedAt: st.evaluatedAt || cam.evaluatedAt || sigWrap.evaluatedAt || null
    });

    var overview = typeof dash.deriveCameraOverviewInfo === 'function'
      ? dash.deriveCameraOverviewInfo(mergedCam, ent, {
          activeStream: null,
          activeCameraId: null,
          streamState: 'IDLE',
          framesRendered: false
        })
      : {
          cameraId: mergedCam.id || '',
          cameraName: mergedCam.cameraName || 'Unnamed Camera',
          shortCameraId: mergedCam.id ? String(mergedCam.id).slice(0, 14) : '--',
          registrationLabel: mergedCam.deviceId ? 'Bound to Host' : 'Unbound Slot',
          availabilityCode: 'UNKNOWN',
          availabilityLabel: 'Unknown',
          availabilityBadgeClass: 'camera-state-badge--neutral',
          availabilityReason: 'Inspecting persisted control-plane state.',
          lifecycleLabel: String(mergedCam.status || 'OFFLINE').toUpperCase(),
          hostConnSummary: mergedCam.deviceId ? 'Unknown' : 'Not Bound',
          heartbeatText: formatRelativeFallback(mergedCam.lastSeenAt),
          deviceLastSeenText: mergedCam.device && mergedCam.device.lastSeenAt
            ? formatRelativeFallback(mergedCam.device.lastSeenAt)
            : 'Unknown',
          deviceName: mergedCam.device && mergedCam.device.deviceName
            ? mergedCam.device.deviceName
            : (mergedCam.deviceId ? 'Bound Android Device' : 'Unbound Camera Entry'),
          deviceSubLabel: '',
          isDeviceRevoked: Boolean(mergedCam.device && mergedCam.device.isCredentialRevoked),
          configSummaryText: (mergedCam.resolution || '720p') + ' | ' + (mergedCam.fps || 20) + ' fps',
          truth: {
            deviceDimension: { detail: 'No verified media frame yet.' },
            playbackDimension: { code: 'PLAYBACK_NOT_STARTED', detail: 'Video frames are not rendered on this detail view.' }
          }
        };

    var monSummary = typeof dash.deriveCameraMonitoringSummary === 'function'
      ? dash.deriveCameraMonitoringSummary(mergedCam, {
          activeStream: null,
          activeCameraId: null,
          streamState: 'IDLE',
          framesRendered: false
        })
      : (defaultDash && typeof defaultDash.deriveCameraMonitoringSummary === 'function'
        ? defaultDash.deriveCameraMonitoringSummary(mergedCam, {
            activeStream: null,
            activeCameraId: null,
            streamState: 'IDLE',
            framesRendered: false
          })
        : null);

    var maskFn = typeof dash.maskSafeRef === 'function' ? dash.maskSafeRef : maskSafeRefFallback;
    var planFn = typeof dash.formatPlanLabel === 'function'
      ? dash.formatPlanLabel
      : function (e) { return e && e.planCode ? String(e.planCode) : 'Free / Storage Only'; };
    var cmdLabelFn = typeof dash.extractPendingCommandLabel === 'function'
      ? dash.extractPendingCommandLabel
      : function (c) { return c && c.action ? String(c.action).toUpperCase() : null; };

    var dev = mergedCam.device && typeof mergedCam.device === 'object' ? mergedCam.device : null;
    var isBound = Boolean(mergedCam.deviceId && dev);
    var deviceCredText = 'Not Bound';
    if (isBound) {
      if (dev.isCredentialRevoked === true || String(dev.claimStatus || '').toUpperCase() === 'REVOKED') {
        deviceCredText = 'Revoked (Re-enrollment Required)';
      } else if (dev.eligibilityStatus === 'CREDENTIAL_EXPIRED') {
        deviceCredText = 'Expired (Refresh in Android App)';
      } else if (dev.eligibilityStatus === 'MISSING_CAMERA_CREDENTIAL' || dev.eligibilityStatus === 'UNVERIFIED_INSTALLATION') {
        deviceCredText = 'Ineligible (Storage-Only or Missing Credential)';
      } else if (dev.isEligibleForCamera === true) {
        deviceCredText = 'Eligible & Verified';
      } else if (dev.hasCredential === true) {
        deviceCredText = 'Credential Present';
      } else {
        deviceCredText = 'Unverified Legacy Binding';
      }
    }

    var rawStatus = String(mergedCam.status || 'OFFLINE').toUpperCase();
    var isStale = mergedCam.isHeartbeatStale === true;
    var lifecycleBadgeClass = rawStatus === 'ERROR' || isStale
      ? 'camera-state-badge--danger'
      : (rawStatus === 'STREAMING' || rawStatus === 'ONLINE'
        ? 'camera-state-badge--live'
        : (rawStatus === 'CONNECTING' || rawStatus === 'RECONNECTING'
          ? 'camera-state-badge--warn'
          : 'camera-state-badge--neutral'));

    var pendingCmdObj = mergedCam.pendingCommand && typeof mergedCam.pendingCommand === 'object'
      ? mergedCam.pendingCommand
      : null;
    var pendingCmdLabel = cmdLabelFn(mergedCam.pendingCommand);
    var lastResObj = mergedCam.lastCommandResolution && typeof mergedCam.lastCommandResolution === 'object'
      ? mergedCam.lastCommandResolution
      : null;

    var ep = mergedCam.endpoint && typeof mergedCam.endpoint === 'object' ? mergedCam.endpoint : null;
    var sigConnected = Boolean(sig && sig.cameraConnected === true);
    var sigActiveViewers = typeof sig.activeViewerConnections === 'number' ? sig.activeViewerConnections : 0;
    var sigMaxViewers = typeof sig.maxViewersPerCamera === 'number' ? sig.maxViewersPerCamera : 1;
    var dbActiveViewers = typeof st.activeViewerCount === 'number' ? st.activeViewerCount : 0;

    var subObj = mergedCam.subscription && typeof mergedCam.subscription === 'object'
      ? mergedCam.subscription
      : null;
    var videoContract = media.videoCodecContract || {};
    var encryptionContract = media.encryption || {};

    var sigScope = (sig && sig.scope) || (monSummary && monSummary.signalingConnectivity ? monSummary.signalingConnectivity.scope : 'LOCAL_PROCESS');
    var sigScopeNote = monSummary && monSummary.signalingConnectivity
      ? monSummary.signalingConnectivity.scopeNote
      : (sigConnected
        ? 'Host WebSocket attached on this handling API instance.'
        : 'Signaling map is process-local to this API instance; in multi-instance deployments another node may hold an active host socket.');
    var sigChannelText = sigConnected
      ? 'Host WebSocket Attached (This Node)'
      : (monSummary && monSummary.signalingConnectivity && monSummary.signalingConnectivity.code === 'UNVERIFIED_OFF_INSTANCE'
        ? 'Unverified on This Node (Host WebSocket Disconnected Locally)'
        : 'Host WebSocket Disconnected');
    var lastContactIso = (monSummary && monSummary.lastContactIso) || mergedCam.lastSuccessfulContactAt || mergedCam.lastSeenAt || (dev && dev.lastSeenAt) || null;
    var hbFreshValue = mergedCam.lastSeenAt
      ? (isStale ? 'STALE (Exceeded timeout threshold)' : 'Fresh (' + (monSummary ? monSummary.heartbeatFreshness.code : 'FRESH') + ')')
      : 'No heartbeat recorded yet (MISSING)';

    var cmdStateFn = typeof dash.deriveCameraCommandState === 'function'
      ? dash.deriveCameraCommandState
      : (defaultDash && typeof defaultDash.deriveCameraCommandState === 'function' ? defaultDash.deriveCameraCommandState : null);
    var commandState = cmdStateFn ? cmdStateFn(mergedCam, ent, cmdUiCtxOverride || {}) : {
      code: pendingCmdLabel ? 'COMMAND_PENDING' : (rawStatus === 'OFFLINE' ? 'CAMERA_STOPPED' : 'CAMERA_RUNNING'),
      label: pendingCmdLabel ? 'Command pending' : (rawStatus === 'OFFLINE' ? 'Camera stopped' : 'Camera running'),
      badgeClass: pendingCmdLabel ? 'camera-state-badge--warn' : (rawStatus === 'ONLINE' || rawStatus === 'STREAMING' ? 'camera-state-badge--live' : 'camera-state-badge--neutral'),
      detail: 'Remote lifecycle command status.',
      canStart: Boolean(isBound && rawStatus === 'OFFLINE' && !pendingCmdLabel),
      canStop: Boolean(isBound && rawStatus !== 'OFFLINE' && pendingCmdLabel !== 'STOP'),
      canRetry: false,
      retryAction: null,
      primaryAction: rawStatus === 'OFFLINE' ? 'START' : 'STOP',
      pendingAction: pendingCmdLabel
    };

    return {
      cameraId: mergedCam.id || '',
      safeCameraRef: maskFn(mergedCam.id || ''),
      mergedCamera: mergedCam,
      entitlements: ent,
      commandState: commandState,
      cameraName: overview.cameraName,
      registrationLabel: overview.registrationLabel,
      availabilityCode: overview.availabilityCode,
      availabilityLabel: overview.availabilityLabel,
      availabilityBadgeClass: overview.availabilityBadgeClass,
      availabilityReason: overview.availabilityReason,
      lifecycleStatus: rawStatus,
      lifecycleLabel: overview.lifecycleLabel,
      lifecycleBadgeClass: lifecycleBadgeClass,
      isHeartbeatStale: isStale,
      hostConnSummary: overview.hostConnSummary,
      hostConnBadgeClass: sigConnected ? 'camera-state-badge--live' : (isStale ? 'camera-state-badge--warn' : 'camera-state-badge--neutral'),
      playbackBadgeLabel: monSummary && monSummary.browserPlayback ? ('Playback: ' + monSummary.browserPlayback.label) : 'Playback: Not Active',
      playbackBadgeClass: monSummary && monSummary.browserPlayback ? monSummary.browserPlayback.badgeClass : 'camera-state-badge--neutral',
      monitoring: monSummary,
      signalingScopeNote: sigScopeNote,
      playbackTruthNotice:
        rawStatus === 'STREAMING' && !isStale
          ? 'Database telemetry reports Android encoder capture (STREAMING). This detail page does not establish or verify live browser video playback; use the Cameras overview Live Player to view video.'
          : 'Inspect control-plane state, host eligibility, heartbeat health, and remote Android camera lifecycle controls without opening a browser media session.',
      identity: [
        { label: 'Camera Name', value: overview.cameraName },
        { label: 'Safe Camera ID', value: mergedCam.id || '--' },
        { label: 'Short Reference', value: maskFn(mergedCam.id || '') },
        { label: 'Registration Association', value: overview.registrationLabel },
        { label: 'Created At', value: formatIsoTimestamp(mergedCam.createdAt, dash) },
        { label: 'Last Record Update', value: formatIsoTimestamp(mergedCam.updatedAt, dash) }
      ],
      deviceRows: isBound
        ? [
            { label: 'Device Name', value: dev.deviceName || 'Unnamed Android Device' },
            { label: 'Safe Device Reference', value: maskFn(dev.id || mergedCam.deviceId) },
            { label: 'Installation Reference', value: dev.installationRef || '--' },
            { label: 'Platform / OS', value: [dev.platform || 'Android', dev.osVersion ? 'OS ' + dev.osVersion : ''].filter(Boolean).join(' ') },
            { label: 'App Version', value: dev.appVersion || 'Not reported' },
            { label: 'Device Status', value: String(dev.status || 'UNKNOWN').toUpperCase() },
            { label: 'Credential & Claim Eligibility', value: deviceCredText },
            { label: 'Device Last Seen', value: formatIsoTimestamp(dev.lastSeenAt, dash) }
          ]
        : [
            { label: 'Binding Status', value: 'Unbound Camera Entry' },
            { label: 'Eligible Android Host', value: 'None linked yet' },
            { label: 'Next Step', value: 'Pair or associate an eligible Android host from Cameras Overview.' }
          ],
      connectionRows: [
        { label: 'Persisted Lifecycle Status', value: rawStatus },
        {
          label: 'Monitoring Assessment',
          value: monSummary ? (monSummary.monitoringStatus.label + ' (' + monSummary.monitoringStatus.code + ')') : (overview.availabilityLabel + ' (' + overview.availabilityCode + ')')
        },
        { label: 'Availability Assessment', value: overview.availabilityLabel + ' (' + overview.availabilityCode + ')' },
        { label: 'Availability Detail', value: overview.availabilityReason },
        {
          label: 'Device Connectivity',
          value: monSummary && monSummary.deviceConnectivity ? (monSummary.deviceConnectivity.label + ' - ' + monSummary.deviceConnectivity.detail) : overview.hostConnSummary
        },
        { label: 'Host / Device Connection', value: overview.hostConnSummary },
        { label: 'Last Successful Contact', value: formatIsoTimestamp(lastContactIso, dash) },
        { label: 'Last Camera Heartbeat', value: formatIsoTimestamp(mergedCam.lastSeenAt, dash) },
        { label: 'Heartbeat Freshness', value: hbFreshValue },
        {
          label: 'Heartbeat Timeout Window',
          value: typeof mergedCam.heartbeatTimeoutMs === 'number'
            ? Math.round(mergedCam.heartbeatTimeoutMs / 1000) + 's'
            : 'Default control-plane window'
        },
        { label: 'Capture Started At', value: formatIsoTimestamp(mergedCam.startedAt, dash) },
        { label: 'Capture Stopped At', value: formatIsoTimestamp(mergedCam.stoppedAt, dash) },
        { label: 'Browser Video Playback', value: 'Not Active (Read-only inspection view)' }
      ],
      configRows: [
        { label: 'Configured Resolution', value: mergedCam.resolution || '720p' },
        { label: 'Target Frame Rate', value: (typeof mergedCam.fps === 'number' ? mergedCam.fps : 20) + ' fps' },
        { label: 'Lens Facing', value: String(mergedCam.lensFacing || 'BACK').toUpperCase() },
        { label: 'Audio Capture (V1)', value: 'Disabled (Video-Only V1 Transport)' },
        {
          label: 'Video Codec Contract',
          value: (videoContract.primaryCodec || 'H264') + ' (' + (videoContract.androidMimeType || 'video/avc') + ')'
        },
        {
          label: 'Negotiated Profiles',
          value: Array.isArray(videoContract.preferredProfileLevelIds) && videoContract.preferredProfileLevelIds.length > 0
            ? videoContract.preferredProfileLevelIds.join(', ')
            : '42e01f, 42001f'
        }
      ],
      commandRows: [
        { label: 'Command Lifecycle Status', value: commandState.label },
        { label: 'Pending Command', value: pendingCmdLabel || 'None pending' },
        {
          label: 'Pending Command Reference',
          value: pendingCmdObj && pendingCmdObj.commandId ? maskFn(pendingCmdObj.commandId) : '--'
        },
        {
          label: 'Pending Command Requested',
          value: pendingCmdObj && pendingCmdObj.requestedAt ? formatIsoTimestamp(pendingCmdObj.requestedAt, dash) : 'No pending command'
        },
        {
          label: 'Last Command Resolution',
          value: lastResObj && (lastResObj.action || lastResObj.status || lastResObj.outcome)
            ? [lastResObj.action || 'COMMAND', lastResObj.status || lastResObj.outcome || 'RESOLVED'].join(' -> ')
            : 'No resolved command recorded'
        },
        {
          label: 'Last Resolution Timestamp',
          value: lastResObj && lastResObj.resolvedAt ? formatIsoTimestamp(lastResObj.resolvedAt, dash) : '--'
        }
      ],
      signalingRows: [
        { label: 'Endpoint Record Status', value: ep && ep.status ? String(ep.status).toUpperCase() : 'NO_ENDPOINT_RECORD' },
        { label: 'Endpoint Last Heartbeat', value: ep ? formatIsoTimestamp(ep.lastHeartbeatAt, dash) : 'Not connected' },
        { label: 'Signaling Channel State', value: sigChannelText },
        { label: 'Signaling Visibility Scope', value: sigScope + ' - ' + sigScopeNote },
        { label: 'Signaling Path', value: sig.signalingPath || media.signalingPath || '/ws/camera-signaling' },
        { label: 'Protocol Version', value: sig.protocolVersion || '1.0' },
        { label: 'Host WS Connected At', value: formatIsoTimestamp(sig.connectedAt, dash) },
        { label: 'Host WS Last Heartbeat', value: formatIsoTimestamp(sig.lastHeartbeatAt, dash) },
        {
          label: 'Viewer Signaling Slots',
          value: sigActiveViewers + ' / ' + sigMaxViewers + ' live WS slots (' + dbActiveViewers + ' active DB)'
        },
        { label: 'Media Encryption Contract', value: encryptionContract.mode || 'DTLS_SRTP_TRANSPORT' }
      ],
      subscriptionRows: [
        { label: 'Account Plan', value: ent ? planFn(ent) : 'Account Entitlement Unavailable' },
        { label: 'Entitlement Status', value: ent && ent.status ? String(ent.status).toUpperCase() : 'UNKNOWN' },
        {
          label: 'Live Streaming Quota',
          value: ent ? (ent.liveStreamingEnabled === true ? 'Enabled' : 'Not Entitled') : 'Unknown'
        },
        {
          label: 'Max Camera Slots',
          value: ent && typeof ent.maxCameras === 'number' ? String(ent.maxCameras) : '--'
        },
        { label: 'Camera Slot Allocation', value: subObj && subObj.status ? String(subObj.status).toUpperCase() : 'ACTIVE_ACCOUNT_QUOTA' },
        { label: 'Cloud / Local Recording', value: ent && ent.recordingEnabled === true ? 'Enabled' : 'Disabled in V1' },
        { label: 'Subscription Allocated At', value: subObj && subObj.allocatedAt ? formatIsoTimestamp(subObj.allocatedAt, dash) : '--' }
      ]
    };
  }

  function renderKvListHtml(rows, dash) {
    var esc = dash && typeof dash.escapeHtml === 'function' ? dash.escapeHtml : escapeHtmlFallback;
    var items = Array.isArray(rows) ? rows : [];
    return items.map(function (item) {
      return (
        '<div class="camera-detail-kv-row">' +
          '<dt class="camera-detail-kv-label">' + esc(item.label) + '</dt>' +
          '<dd class="camera-detail-kv-value">' + esc(item.value) + '</dd>' +
        '</div>'
      );
    }).join('');
  }

  function createCameraDetailsController(deps) {
    var d = deps || {};
    var doc = d.document || (typeof document !== 'undefined' ? document : null);
    var win = d.window || (typeof window !== 'undefined' ? window : null);
    var cameraApi = d.CameraAPI || defaultApi;
    var dash = d.CameraDashboard || defaultDash;
    var authService = d.AuthService || (win && win.AuthService ? win.AuthService : null);
    var esc = dash && typeof dash.escapeHtml === 'function' ? dash.escapeHtml : escapeHtmlFallback;

    var pollerFactory = (dash && typeof dash.createBoundedMonitorPoller === 'function')
      ? dash.createBoundedMonitorPoller
      : (defaultDash && typeof defaultDash.createBoundedMonitorPoller === 'function' ? defaultDash.createBoundedMonitorPoller : null);
    var defaultIntervalMs = typeof d.monitorIntervalMs === 'number' && d.monitorIntervalMs >= 1000
      ? d.monitorIntervalMs
      : (dash && typeof dash.MONITOR_POLL_INTERVAL_MS === 'number' ? dash.MONITOR_POLL_INTERVAL_MS : 20000);
    var defaultMaxBackoffMs = typeof d.monitorMaxBackoffMs === 'number' && d.monitorMaxBackoffMs >= defaultIntervalMs
      ? d.monitorMaxBackoffMs
      : (dash && typeof dash.MONITOR_MAX_BACKOFF_MS === 'number' ? dash.MONITOR_MAX_BACKOFF_MS : 120000);

    var state = {
      cameraId: '',
      status: 'idle',
      errorInfo: null,
      camera: null,
      statusData: null,
      signalingData: null,
      supplementaryNotices: [],
      requestGeneration: 0,
      activeAbortController: null,
      monitorPoller: null,
      pollTimer: null,
      lastPollOutcome: { ok: false, fatal: false },
      monitorState: {
        stoppedFatal: false,
        pausedHidden: false,
        consecutiveFailures: 0,
        lastSyncedAt: null,
        lastErrorAt: null,
        lastDelayMs: 0,
        inFlight: false
      },
      commandState: {
        inFlightAction: null,
        lastSubmitResult: null,
        pendingTargetAction: null,
        generation: 0,
        abortController: null
      },
      initialized: false,
      disposed: false
    };

    var unbindCallbacks = [];

    function byId(id) {
      return doc && typeof doc.getElementById === 'function' ? doc.getElementById(id) : null;
    }

    function setHidden(id, hidden) {
      var el = byId(id);
      if (el) el.hidden = Boolean(hidden);
    }

    function setText(id, value) {
      var el = byId(id);
      if (el) el.textContent = value === null || value === undefined ? '' : String(value);
    }

    function setBadge(id, text, badgeClass) {
      var el = byId(id);
      if (!el) return;
      el.textContent = text;
      el.className = 'camera-state-badge ' + (badgeClass || 'camera-state-badge--neutral');
    }

    function cancelActiveRequests() {
      if (state.activeAbortController && typeof state.activeAbortController.abort === 'function') {
        try { state.activeAbortController.abort(); } catch (_) {}
      }
      state.activeAbortController = null;
    }

    function stopDetailPolling(markFatal) {
      if (markFatal) {
        state.monitorState.stoppedFatal = true;
      }
      if (state.monitorPoller && typeof state.monitorPoller.dispose === 'function') {
        try { state.monitorPoller.dispose(); } catch (_) {}
      }
      state.monitorPoller = null;
      if (state.pollTimer) {
        clearTimeout(state.pollTimer);
        state.pollTimer = null;
      }
    }

    function abortDetailCommand() {
      if (state.commandState.abortController && typeof state.commandState.abortController.abort === 'function') {
        try { state.commandState.abortController.abort(); } catch (_) {}
      }
      state.commandState.abortController = null;
      state.commandState.inFlightAction = null;
      state.commandState.generation += 1;
    }

    function closeDetailCommandModal() {
      setHidden('camera-detail-command-modal', true);
      state.commandState.pendingTargetAction = null;
      var errEl = byId('detail-cmd-modal-error');
      if (errEl) {
        errEl.hidden = true;
        errEl.textContent = '';
      }
      var confirmBtn = byId('btn-detail-cmd-confirm');
      if (confirmBtn) {
        confirmBtn.disabled = false;
      }
    }

    function getCurrentPresentation() {
      return deriveCameraDetailPresentation(state.camera, state.statusData, state.signalingData, dash, state.commandState);
    }

    function renderDetailCommandControls(pres) {
      var p = pres || (state.camera ? getCurrentPresentation() : null);
      if (!p || !p.commandState) return;
      var cmd = p.commandState;
      setBadge('detail-command-status-badge', cmd.label, cmd.badgeClass);
      setText('detail-command-status-text', cmd.detail);

      var startBtn = byId('btn-detail-start-camera');
      var stopBtn = byId('btn-detail-stop-camera');
      var retryBtn = byId('btn-detail-retry-command');
      if (startBtn) {
        startBtn.disabled = !cmd.canStart;
        startBtn.title = cmd.canStart ? 'Request Android Camera engine startup' : cmd.detail;
      }
      if (stopBtn) {
        stopBtn.disabled = !cmd.canStop;
        stopBtn.title = cmd.canStop ? 'Request Android Camera engine shutdown' : cmd.detail;
      }
      if (retryBtn) {
        retryBtn.hidden = !cmd.canRetry;
        retryBtn.disabled = Boolean(state.commandState.inFlightAction);
        if (cmd.canRetry && cmd.retryAction) {
          retryBtn.textContent = cmd.retryAction === 'STOP' ? 'Retry Stop Command' : 'Retry Start Command';
        }
      }
    }

    function openDetailCommandModal(requestedAction) {
      if (state.disposed || state.status !== 'loaded' || !state.camera) return false;
      var act = String(requestedAction || 'START').toUpperCase() === 'STOP' ? 'STOP' : 'START';
      var pres = getCurrentPresentation();
      var confirmCtxFn = (dash && typeof dash.buildCommandConfirmationContext === 'function')
        ? dash.buildCommandConfirmationContext
        : (defaultDash && typeof defaultDash.buildCommandConfirmationContext === 'function' ? defaultDash.buildCommandConfirmationContext : null);
      var ctx = confirmCtxFn
        ? confirmCtxFn(pres.mergedCamera, act, pres.entitlements, state.commandState)
        : {
            action: act,
            title: act === 'STOP' ? 'Confirm Stop Camera' : 'Confirm Start Camera',
            description: 'Request remote Android Camera lifecycle action.',
            cameraName: pres.cameraName,
            safeRef: pres.safeCameraRef,
            deviceName: pres.hostConnSummary,
            statusText: pres.lifecycleStatus,
            warningText: 'Remote commands affect Android Camera capture only.',
            isDanger: act === 'STOP',
            confirmLabel: act === 'STOP' ? 'Confirm Stop Camera' : 'Confirm Start Camera',
            allowed: act === 'STOP' ? pres.commandState.canStop : pres.commandState.canStart
          };

      if (!ctx.allowed) {
        renderDetailCommandControls(pres);
        return false;
      }

      state.commandState.pendingTargetAction = act;
      setText('detail-cmd-modal-title', ctx.title);
      setText('detail-cmd-modal-desc', ctx.description);
      setText('detail-cmd-modal-camera', ctx.cameraName);
      setText('detail-cmd-modal-ref', ctx.safeRef);
      setText('detail-cmd-modal-device', ctx.deviceName);
      setText('detail-cmd-modal-status', ctx.statusText);
      var warnEl = byId('detail-cmd-modal-warning');
      if (warnEl) {
        warnEl.textContent = ctx.warningText;
        warnEl.className = 'alert ' + (ctx.isDanger ? 'alert-warning' : 'alert-info');
      }
      var errEl = byId('detail-cmd-modal-error');
      if (errEl) {
        errEl.hidden = true;
        errEl.textContent = '';
      }
      var confirmBtn = byId('btn-detail-cmd-confirm');
      if (confirmBtn) {
        confirmBtn.disabled = false;
        confirmBtn.textContent = ctx.confirmLabel;
        confirmBtn.className = ctx.isDanger ? 'btn btn-sm camera-btn-danger' : 'btn btn-primary';
      }
      setHidden('camera-detail-command-modal', false);
      return true;
    }

    async function confirmDetailCameraCommand() {
      var act = state.commandState.pendingTargetAction;
      if (state.disposed || !act || !state.cameraId || !cameraApi) {
        return { ok: false, reason: 'not_ready' };
      }
      if (state.commandState.inFlightAction) {
        return { ok: false, reason: 'already_in_flight' };
      }

      var presBefore = getCurrentPresentation();
      var allowedBefore = act === 'STOP' ? presBefore.commandState.canStop : presBefore.commandState.canStart;
      if (!allowedBefore) {
        return { ok: false, reason: 'not_eligible' };
      }

      abortDetailCommand();
      state.commandState.inFlightAction = act;
      var myGen = state.commandState.generation;
      var ac = typeof AbortController === 'function' ? new AbortController() : null;
      state.commandState.abortController = ac;

      var confirmBtn = byId('btn-detail-cmd-confirm');
      var errEl = byId('detail-cmd-modal-error');
      if (confirmBtn) {
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Submitting...';
      }
      if (errEl) {
        errEl.hidden = true;
        errEl.textContent = '';
      }
      renderDetailCommandControls(getCurrentPresentation());

      var reqOpts = Object.assign(
        {},
        d.requestApi ? { requestApi: d.requestApi } : {},
        ac ? { signal: ac.signal } : {}
      );
      var res;
      try {
        res = act === 'STOP'
          ? await cameraApi.stopCamera(state.cameraId, reqOpts)
          : await cameraApi.startCamera(state.cameraId, reqOpts);
      } catch (err) {
        var isAbortedErr = Boolean(err && err.name === 'AbortError');
        res = {
          ok: false,
          aborted: isAbortedErr,
          status: 0,
          data: {
            success: false,
            error: {
              code: isAbortedErr ? 'REQUEST_ABORTED' : 'NETWORK_ERROR',
              message: err && err.message ? err.message : 'Unable to reach control plane.'
            }
          }
        };
      }

      if (state.disposed || myGen !== state.commandState.generation) {
        return { ok: false, stale: true };
      }

      state.commandState.inFlightAction = null;
      state.commandState.abortController = null;

      var isResAborted = Boolean(res && (res.aborted || (res.data && res.data.error && res.data.error.code === 'REQUEST_ABORTED')));
      if (isResAborted) {
        if (confirmBtn) confirmBtn.disabled = false;
        renderLoaded();
        return { ok: false, aborted: true };
      }

      if (res && res.ok && res.data && res.data.success) {
        var payload = res.data.data || {};
        var serverCam = payload.camera && typeof payload.camera === 'object' ? payload.camera : null;
        var pendingObj = payload.pendingCommand || (serverCam && serverCam.metadata && serverCam.metadata.pendingCommand) || null;
        var lastResObj = payload.lastCommandResolution !== undefined
          ? payload.lastCommandResolution
          : (serverCam && serverCam.metadata && serverCam.metadata.lastCommandResolution ? serverCam.metadata.lastCommandResolution : undefined);

        state.commandState.lastSubmitResult = {
          ok: true,
          accepted: payload.commandAccepted !== false,
          confirmed: payload.stateConfirmedByDevice === true,
          action: act,
          commandId: pendingObj && pendingObj.commandId ? pendingObj.commandId : null,
          timestamp: new Date().toISOString()
        };

        if (serverCam && state.camera) {
          state.camera = Object.assign({}, state.camera, {
            status: serverCam.status || state.camera.status,
            startedAt: serverCam.startedAt !== undefined ? serverCam.startedAt : state.camera.startedAt,
            stoppedAt: serverCam.stoppedAt !== undefined ? serverCam.stoppedAt : state.camera.stoppedAt,
            pendingCommand: pendingObj,
            lastCommandResolution: lastResObj !== undefined ? lastResObj : state.camera.lastCommandResolution
          });
        }
        if (state.statusData) {
          state.statusData = Object.assign({}, state.statusData, {
            status: (serverCam && serverCam.status) || state.statusData.status,
            pendingCommand: pendingObj,
            lastCommandResolution: lastResObj !== undefined ? lastResObj : state.statusData.lastCommandResolution
          });
        }

        closeDetailCommandModal();
        renderLoaded();
        await loadCameraDetails({ silent: true });
        return { ok: true, data: payload };
      }

      var failure = classifyDetailApiFailure(res, cameraApi);
      state.commandState.lastSubmitResult = {
        ok: false,
        accepted: false,
        confirmed: false,
        action: act,
        rejectedCode: failure.code,
        rejectedMessage: failure.message,
        timestamp: new Date().toISOString()
      };

      if (failure.kind === 'UNAUTHENTICATED') {
        stopDetailPolling(true);
        closeDetailCommandModal();
        state.status = 'unauthenticated';
        state.errorInfo = failure;
        if (authService && typeof authService.handleSessionExpired === 'function' && !d.skipAuthRedirect) {
          authService.handleSessionExpired(failure.message);
        } else if (!d.skipAuthRedirect && win && win.location && typeof win.location.replace === 'function') {
          win.location.replace('login.html');
        }
        renderStatePanel('unauthenticated', failure);
        return { ok: false, fatal: true, code: failure.code };
      }

      if (failure.kind === 'NOT_FOUND') {
        stopDetailPolling(true);
        closeDetailCommandModal();
        state.status = 'not_found';
        state.errorInfo = failure;
        renderStatePanel('not_found', failure);
        return { ok: false, fatal: true, code: failure.code };
      }

      if (errEl) {
        errEl.textContent = failure.message;
        errEl.hidden = false;
      }
      if (confirmBtn) {
        confirmBtn.disabled = false;
        confirmBtn.textContent = act === 'STOP' ? 'Retry Stop Command' : 'Retry Start Command';
      }
      renderLoaded();
      await loadCameraDetails({ silent: true });
      return { ok: false, code: failure.code, message: failure.message };
    }

    function updateDetailMonitoringBar(pres) {
      var bar = byId('detail-monitoring-bar');
      if (!bar) return;
      var ms = state.monitorState || {};
      var syncText;
      if (ms.stoppedFatal) {
        syncText = 'Background monitoring stopped after authentication, permission, or camera state change.';
      } else if (ms.pausedHidden) {
        syncText = 'Background monitoring paused while tab is hidden.';
      } else if (ms.consecutiveFailures > 0) {
        var backoffSec = Math.round((ms.lastDelayMs || defaultIntervalMs) / 1000);
        syncText = 'Monitoring refresh retrying with ' + backoffSec + 's backoff.';
      } else if (ms.inFlight) {
        syncText = 'Refreshing camera connection monitoring...';
      } else if (ms.lastSyncedAt) {
        syncText = 'Auto-refresh (20s) | Last synced ' + formatRelativeFallback(ms.lastSyncedAt) + '.';
      } else {
        syncText = 'Auto-refresh standby (20s bounded poll).';
      }
      setText('detail-monitoring-sync', syncText);

      var scopeText = pres && pres.signalingScopeNote
        ? pres.signalingScopeNote
        : 'Signaling availability reflects this handling API instance only.';
      setText('detail-signaling-scope-note', scopeText);
    }

    function ensureDetailPollerStarted() {
      if (state.disposed || !state.initialized || state.monitorPoller || !pollerFactory || state.status !== 'loaded') {
        return;
      }
      state.monitorPoller = pollerFactory({
        document: doc,
        baseIntervalMs: defaultIntervalMs,
        maxBackoffMs: defaultMaxBackoffMs,
        onPoll: function (signal, meta) {
          var isManual = Boolean(meta && meta.reason === 'manual');
          return loadCameraDetails({ silent: !isManual, signal: signal }).then(function () {
            return state.lastPollOutcome || { ok: false, fatal: false };
          });
        },
        onStateChange: function (pState) {
          state.monitorState = {
            stoppedFatal: pState.stoppedFatal,
            pausedHidden: pState.pausedHidden,
            consecutiveFailures: pState.consecutiveFailures,
            lastSyncedAt: pState.lastSyncedAt || state.monitorState.lastSyncedAt,
            lastErrorAt: pState.lastErrorAt,
            lastDelayMs: pState.lastDelayMs,
            inFlight: pState.inFlight
          };
          state.pollTimer = pState.timerId;
          updateDetailMonitoringBar(state.camera ? deriveCameraDetailPresentation(state.camera, state.statusData, state.signalingData, dash) : null);
        }
      });
      state.monitorPoller.start();
    }

    function renderLoading() {
      setHidden('camera-detail-loading', false);
      setHidden('camera-detail-state-box', true);
      setHidden('camera-detail-content', true);
      setText('detail-page-title', 'Camera Details');
      setText('detail-page-subtitle', 'Loading authenticated control-plane state and device diagnostics.');
    }

    function renderStatePanel(kind, info) {
      setHidden('camera-detail-loading', true);
      setHidden('camera-detail-content', true);
      setHidden('camera-detail-state-box', false);

      var box = byId('camera-detail-state-box');
      if (box) {
        box.className = 'camera-detail-state-panel ' +
          (kind === 'missing_id' || kind === 'not_found'
            ? 'camera-detail-state-panel--warn'
            : 'camera-detail-state-panel--error');
      }

      setText('detail-page-title', info.title || 'Camera Details Unavailable');
      setText('detail-page-subtitle', 'Inspect camera configuration, host binding, heartbeat health, and signaling status.');
      setText('detail-state-title', info.title || 'Camera Details Unavailable');
      setText('detail-state-message', info.message || 'Unable to inspect this camera.');

      var retryBtn = byId('btn-retry-detail');
      if (retryBtn) {
        retryBtn.hidden = !info.retryable;
        retryBtn.disabled = false;
      }
    }

    function renderLoaded() {
      var pres = getCurrentPresentation();
      setHidden('camera-detail-loading', true);
      setHidden('camera-detail-state-box', true);
      setHidden('camera-detail-content', false);

      setText('detail-page-title', pres.cameraName);
      setText('detail-page-subtitle', 'Camera lifecycle control and diagnostic inspection for ' + pres.safeCameraRef + '.');
      setText('detail-camera-name', pres.cameraName);
      setText('detail-camera-ref', 'Camera Ref: ' + pres.safeCameraRef + ' | ' + pres.registrationLabel);

      setBadge('detail-lifecycle-badge', 'Lifecycle: ' + pres.lifecycleLabel, pres.lifecycleBadgeClass);
      setBadge('detail-availability-badge', 'Availability: ' + pres.availabilityLabel, pres.availabilityBadgeClass);
      setBadge('detail-host-conn-badge', 'Host: ' + pres.hostConnSummary, pres.hostConnBadgeClass);
      setBadge('detail-playback-badge', pres.playbackBadgeLabel, pres.playbackBadgeClass);

      var staleEl = byId('detail-stale-badge');
      if (staleEl) {
        staleEl.hidden = !pres.isHeartbeatStale;
        staleEl.textContent = 'Heartbeat Stale';
      }

      setText('detail-truth-text', pres.playbackTruthNotice);
      updateDetailMonitoringBar(pres);
      renderDetailCommandControls(pres);

      var openLiveLink = byId('detail-open-live-link');
      if (openLiveLink && pres.cameraId) {
        var detailTargetHref = typeof dash.buildCameraDetailHref === 'function'
          ? 'cameras.html?cameraId=' + encodeURIComponent(String(pres.cameraId))
          : 'cameras.html?cameraId=' + encodeURIComponent(String(pres.cameraId));
        openLiveLink.setAttribute('href', detailTargetHref);
      }

      var noticeEl = byId('detail-supplementary-notice');
      if (noticeEl) {
        if (state.supplementaryNotices.length > 0) {
          noticeEl.hidden = false;
          noticeEl.textContent = state.supplementaryNotices.join(' ');
        } else {
          noticeEl.hidden = true;
          noticeEl.textContent = '';
        }
      }

      var map = [
        ['detail-identity-list', pres.identity],
        ['detail-device-list', pres.deviceRows],
        ['detail-connection-list', pres.connectionRows],
        ['detail-config-list', pres.configRows],
        ['detail-command-list', pres.commandRows],
        ['detail-signaling-list', pres.signalingRows],
        ['detail-subscription-list', pres.subscriptionRows]
      ];

      for (var i = 0; i < map.length; i += 1) {
        var el = byId(map[i][0]);
        if (el) {
          el.innerHTML = renderKvListHtml(map[i][1], { escapeHtml: esc });
        }
      }
    }

    async function loadCameraDetails(loadOpts) {
      if (state.disposed) return state;

      var opts = loadOpts || {};
      var silent = Boolean(opts.silent && state.status === 'loaded' && state.camera);
      var externalSignal = opts.signal || null;

      cancelActiveRequests();
      state.requestGeneration += 1;
      var generation = state.requestGeneration;

      var searchStr = typeof d.search === 'string'
        ? d.search
        : (win && win.location && typeof win.location.search === 'string' ? win.location.search : '');

      var parsed = parseCameraIdFromSearch(searchStr);
      state.cameraId = parsed.cameraId;
      if (!silent) {
        state.camera = null;
        state.statusData = null;
        state.signalingData = null;
        state.supplementaryNotices = [];
      }

      if (!parsed.valid) {
        stopDetailPolling(true);
        state.lastPollOutcome = { ok: false, fatal: true, code: parsed.reason };
        if (parsed.reason === 'MISSING') {
          state.status = 'missing_id';
          state.errorInfo = {
            kind: 'MISSING_ID',
            title: 'No Camera Selected',
            message: 'Select a registered camera from the Cameras overview page to inspect its details and diagnostics.',
            retryable: false
          };
          renderStatePanel('missing_id', state.errorInfo);
        } else {
          state.status = 'invalid_id';
          state.errorInfo = {
            kind: 'INVALID_CAMERA_ID',
            title: 'Invalid Camera Identifier',
            message: 'The cameraId parameter in this URL is malformed. Return to the Cameras overview page and select a valid camera.',
            retryable: false
          };
          renderStatePanel('invalid_id', state.errorInfo);
        }
        return state;
      }

      if (!cameraApi || typeof cameraApi.getCameraDetails !== 'function') {
        stopDetailPolling(true);
        state.lastPollOutcome = { ok: false, fatal: true, code: 'CLIENT_CONFIGURATION_ERROR' };
        state.status = 'error';
        state.errorInfo = {
          kind: 'CLIENT_CONFIGURATION_ERROR',
          title: 'Camera API Unavailable',
          message: 'The ZdexCloud camera API client is not loaded on this page.',
          retryable: false
        };
        renderStatePanel('error', state.errorInfo);
        return state;
      }

      if (!silent) {
        state.status = 'loading';
        state.errorInfo = null;
        renderLoading();
      }

      var abortController = !externalSignal && typeof AbortController === 'function' ? new AbortController() : null;
      state.activeAbortController = abortController;
      var activeSignal = externalSignal || (abortController ? abortController.signal : null);
      var reqOpts = Object.assign(
        {},
        d.requestApi ? { requestApi: d.requestApi } : {},
        activeSignal ? { signal: activeSignal } : {}
      );

      var statusPromise = typeof cameraApi.getCameraStatus === 'function'
        ? cameraApi.getCameraStatus(parsed.cameraId, reqOpts)
        : Promise.resolve(null);
      var signalingPromise = typeof cameraApi.getCameraSignalingState === 'function'
        ? cameraApi.getCameraSignalingState(parsed.cameraId, reqOpts)
        : Promise.resolve(null);

      var results = await Promise.all([
        cameraApi.getCameraDetails(parsed.cameraId, reqOpts),
        statusPromise,
        signalingPromise
      ]);

      if (state.disposed || generation !== state.requestGeneration) {
        state.lastPollOutcome = { ok: false, aborted: true };
        return state;
      }
      state.activeAbortController = null;

      var detailsRes = results[0];
      var statusRes = results[1];
      var signalingRes = results[2];

      if (!detailsRes || !detailsRes.ok || !detailsRes.data || !detailsRes.data.success || !detailsRes.data.data || !detailsRes.data.data.camera) {
        var failure = classifyDetailApiFailure(detailsRes, cameraApi);
        if (failure.kind === 'ABORTED') {
          state.lastPollOutcome = { ok: false, aborted: true };
          return state;
        }
        if (failure.kind === 'UNAUTHENTICATED') {
          stopDetailPolling(true);
          state.lastPollOutcome = { ok: false, fatal: true, code: failure.code };
          state.status = 'unauthenticated';
          state.errorInfo = failure;
          if (authService && typeof authService.handleSessionExpired === 'function' && !d.skipAuthRedirect) {
            authService.handleSessionExpired(failure.message);
          } else if (!d.skipAuthRedirect && win && win.location && typeof win.location.replace === 'function') {
            win.location.replace('login.html');
          }
          renderStatePanel('unauthenticated', failure);
          return state;
        }
        var isFatalDetailErr = failure.kind === 'NOT_FOUND' || failure.kind === 'FORBIDDEN' || failure.kind === 'INVALID_CAMERA_ID';
        if (isFatalDetailErr) {
          stopDetailPolling(true);
          state.lastPollOutcome = { ok: false, fatal: true, code: failure.code };
        } else if (silent) {
          state.lastPollOutcome = { ok: false, fatal: false, code: failure.code };
          state.supplementaryNotices = [
            'Background monitoring refresh delayed (' + failure.message + '). Retrying with backoff.'
          ];
          renderLoaded();
          return state;
        } else {
          state.lastPollOutcome = { ok: false, fatal: false, code: failure.code };
        }
        state.status = failure.kind === 'NOT_FOUND'
          ? 'not_found'
          : (failure.kind === 'FORBIDDEN'
            ? 'forbidden'
            : (failure.kind === 'INVALID_CAMERA_ID' ? 'invalid_id' : 'error'));
        state.errorInfo = failure;
        renderStatePanel(state.status, failure);
        return state;
      }

      if (statusRes && !statusRes.ok && (statusRes.status === 401 || statusRes.status === 403 || statusRes.status === 404)) {
        stopDetailPolling(true);
        var statusFailure = classifyDetailApiFailure(statusRes, cameraApi);
        state.lastPollOutcome = { ok: false, fatal: true, code: statusFailure.code };
        state.status = statusRes.status === 401 ? 'unauthenticated' : (statusRes.status === 403 ? 'forbidden' : 'not_found');
        state.errorInfo = statusFailure;
        renderStatePanel(state.status, statusFailure);
        return state;
      }

      if (signalingRes && !signalingRes.ok && (signalingRes.status === 401 || signalingRes.status === 403 || signalingRes.status === 404)) {
        stopDetailPolling(true);
        var sigFailure = classifyDetailApiFailure(signalingRes, cameraApi);
        state.lastPollOutcome = { ok: false, fatal: true, code: sigFailure.code };
        state.status = signalingRes.status === 401 ? 'unauthenticated' : (signalingRes.status === 403 ? 'forbidden' : 'not_found');
        state.errorInfo = sigFailure;
        renderStatePanel(state.status, sigFailure);
        return state;
      }

      var notices = [];
      if (statusRes && statusRes.ok && statusRes.data && statusRes.data.success && statusRes.data.data) {
        state.statusData = statusRes.data.data;
      } else if (statusRes && !statusRes.aborted) {
        notices.push('Latest heartbeat status endpoint returned a temporary warning; showing primary camera record.');
      }

      if (signalingRes && signalingRes.ok && signalingRes.data && signalingRes.data.success && signalingRes.data.data) {
        state.signalingData = signalingRes.data.data;
      } else if (signalingRes && !signalingRes.aborted) {
        notices.push('Live signaling summary is temporarily unavailable.');
      }

      state.camera = detailsRes.data.data.camera;
      state.supplementaryNotices = notices;
      state.status = 'loaded';
      state.errorInfo = null;
      state.lastPollOutcome = { ok: true, fatal: false };
      if (!state.monitorPoller) {
        state.monitorState.lastSyncedAt = new Date().toISOString();
        state.monitorState.consecutiveFailures = 0;
      }
      renderLoaded();
      if (!silent) {
        ensureDetailPollerStarted();
      }
      return state;
    }

    function bindEvents() {
      function on(el, eventName, handler) {
        if (!el || typeof el.addEventListener !== 'function') return;
        el.addEventListener(eventName, handler);
        unbindCallbacks.push(function () {
          if (typeof el.removeEventListener === 'function') {
            el.removeEventListener(eventName, handler);
          }
        });
      }

      on(byId('btn-refresh-detail'), 'click', function () {
        if (state.monitorPoller && state.status === 'loaded') {
          void state.monitorPoller.triggerNow();
        } else {
          void loadCameraDetails();
        }
      });

      on(byId('btn-retry-detail'), 'click', function () {
        void loadCameraDetails();
      });

      var doLogout = function () {
        dispose();
        if (authService && typeof authService.logoutUser === 'function') {
          authService.logoutUser();
        }
      };

      on(byId('btn-logout'), 'click', doLogout);
      on(byId('btn-drawer-logout'), 'click', doLogout);

      on(byId('btn-detail-start-camera'), 'click', function () {
        openDetailCommandModal('START');
      });

      on(byId('btn-detail-stop-camera'), 'click', function () {
        openDetailCommandModal('STOP');
      });

      on(byId('btn-detail-retry-command'), 'click', function () {
        if (!state.camera) return;
        var p = getCurrentPresentation();
        if (p && p.commandState && p.commandState.retryAction) {
          openDetailCommandModal(p.commandState.retryAction);
        }
      });

      on(byId('btn-detail-cmd-confirm'), 'click', function () {
        void confirmDetailCameraCommand();
      });

      on(byId('btn-detail-cmd-cancel'), 'click', closeDetailCommandModal);
      on(byId('btn-detail-cmd-close'), 'click', closeDetailCommandModal);

      on(doc, 'keydown', function (ev) {
        if (ev && ev.key === 'Escape') {
          var modalEl = byId('camera-detail-command-modal');
          if (modalEl && !modalEl.hidden) {
            closeDetailCommandModal();
          }
        }
      });

      if (win && typeof win.addEventListener === 'function') {
        on(win, 'pagehide', dispose);
        on(win, 'beforeunload', dispose);
        on(win, 'zdex:auth-session-ended', function () {
          stopDetailPolling(true);
          abortDetailCommand();
          closeDetailCommandModal();
          state.requestGeneration += 1;
          cancelActiveRequests();
          updateDetailMonitoringBar(state.camera ? getCurrentPresentation() : null);
          if (state.camera) {
            renderDetailCommandControls(getCurrentPresentation());
          }
        });
      }
    }

    function dispose() {
      if (state.disposed) return;
      state.disposed = true;
      state.requestGeneration += 1;
      stopDetailPolling(false);
      abortDetailCommand();
      closeDetailCommandModal();
      cancelActiveRequests();
      while (unbindCallbacks.length > 0) {
        var fn = unbindCallbacks.pop();
        try { fn(); } catch (_) {}
      }
    }

    async function init() {
      if (state.initialized || state.disposed) return state;
      state.initialized = true;
      bindEvents();

      if (authService && typeof authService.initSession === 'function') {
        var session = await authService.initSession({ requireAuth: true });
        if (state.disposed) return state;
        if (!session || !session.authenticated) {
          state.status = 'unauthenticated';
          state.errorInfo = {
            kind: 'UNAUTHENTICATED',
            title: 'Authentication Required',
            message: 'Sign in to inspect your ZdexCloud cameras.',
            retryable: false
          };
          if (!d.skipAuthRedirect && win && win.location && typeof win.location.replace === 'function') {
            win.location.replace('login.html');
          }
          renderStatePanel('unauthenticated', state.errorInfo);
          return state;
        }
      }

      return loadCameraDetails();
    }

    return {
      init: init,
      refresh: loadCameraDetails,
      dispose: dispose,
      openCommandModal: openDetailCommandModal,
      closeCommandModal: closeDetailCommandModal,
      confirmCommand: confirmDetailCameraCommand,
      getState: function () { return state; }
    };
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('DOMContentLoaded', function () {
      if (!document.getElementById('camera-detail-root')) return;
      var controller = createCameraDetailsController({});
      if (typeof window !== 'undefined') {
        window.__zdexCameraDetailsController = controller;
      }
      controller.init();
    });
  }

  return {
    CAMERA_ID_REGEX: CAMERA_ID_REGEX,
    parseCameraIdFromSearch: parseCameraIdFromSearch,
    classifyDetailApiFailure: classifyDetailApiFailure,
    formatIsoTimestamp: formatIsoTimestamp,
    deriveCameraDetailPresentation: deriveCameraDetailPresentation,
    renderKvListHtml: renderKvListHtml,
    createCameraDetailsController: createCameraDetailsController
  };
}));
