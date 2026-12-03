/**
 * ZDEXCLOUD CAMERA DASHBOARD CONTROLLER & TRUTHFUL VIEWER STATE MACHINE
 * Phase 23.1: Browser Camera Dashboard & Viewer UX
 *
 * Manages:
 * - Camera inventory, entitlement capacity meter, and multi-camera grid state
 * - Strict 4-dimension status separation (Device, Signaling, WebRTC/ICE, Video Frame Rendered)
 * - Single-active live WebRTC player modal with real getStats() polling
 * - Camera registration, settings update, pairing token issuance, device binding, and deletion
 * - Clean session/WebSocket/peer teardown on close, logout, pagehide, and beforeunload
 *
 * Security & CSP invariants:
 * - Strict `script-src 'self'` compliance (zero inline handlers or eval)
 * - Zero credential/token persistence in browser Web Storage
 * - Escapes all server/user strings prior to HTML interpolation
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ZdexCameraDashboard = factory();
  }
}(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this), function () {
  'use strict';

  var STATS_POLL_INTERVAL_MS = 1000;
  var MONITOR_POLL_INTERVAL_MS = 20000;
  var MONITOR_MAX_BACKOFF_MS = 120000;
  var MONITOR_JITTER_MAX_MS = 1500;
  var INVENTORY_POLL_INTERVAL_MS = MONITOR_POLL_INTERVAL_MS;

  var PLAYER_STATES = Object.freeze({
    IDLE: 'IDLE',
    PREPARING: 'PREPARING',
    CONNECTING: 'CONNECTING',
    WAITING_FOR_VIDEO: 'WAITING_FOR_VIDEO',
    LIVE: 'LIVE',
    RECONNECTING: 'RECONNECTING',
    FAILED: 'FAILED',
    ENDED: 'ENDED'
  });

  var ERROR_MESSAGES = {
    UNAUTHENTICATED: 'Sign in again to access your Camera dashboard.',
    UNAUTHORIZED: 'Your session expired or could not be verified. Please sign in again.',
    FORBIDDEN: 'You do not have permission to access this camera resource.',
    CAMERA_SUBSCRIPTION_REQUIRED: 'An active ZdexCloud Camera entitlement is required before registering or viewing cameras.',
    CAMERA_STREAMING_NOT_ENTITLED: 'Live camera viewing requires an active Camera or Unified Pro entitlement.',
    MAX_CAMERAS_REACHED: 'Your account has reached the maximum registered cameras allowed by your plan.',
    VIEWER_CAPACITY_EXCEEDED: 'Maximum concurrent viewers are already connected to this camera.',
    CAMERA_NOT_LINKED_TO_DEVICE: 'Bind this camera to a paired Android host device before starting playback.',
    DEVICE_REVOKED: 'The bound Android device credential was revoked. Re-enroll the Android host before streaming.',
    ENTITLEMENT_REQUIRED: 'Your active plan does not currently include live camera streaming.',
    CAMERA_LIMIT_REACHED: 'You have reached the maximum registered cameras allowed by your plan.',
    CAMERA_NOT_FOUND: 'This camera could not be found or is no longer registered.',
    NOT_FOUND: 'This camera could not be found or is unavailable for your account.',
    CAMERA_OFFLINE: 'Camera host is offline. Open ZdexCloud on Android in the foreground and start Camera Mode.',
    CAMERA_SIGNALING_OFFLINE: 'Android camera host is not currently connected to live signaling.',
    SIGNALING_CONNECT_FAILED: 'Could not establish a secure signaling connection to ZdexCloud.',
    INSECURE_SIGNALING_URL: 'A secure WSS control-plane signaling endpoint is required.',
    DEVICE_NOT_BOUND: 'Bind this camera to a paired Android host device before starting playback.',
    DEVICE_INACTIVE: 'The bound Android device must be active in your ZdexCloud account before streaming.',
    CAMERA_DEVICE_NOT_ELIGIBLE: 'The selected Android device lacks active Camera credentials or verified installation identity.',
    CREDENTIAL_EXPIRED: 'The bound Android device credential expired. Re-register or refresh it from the Android app.',
    OWNERSHIP_CONFLICT: 'This Android installation is registered to another ZdexCloud account.',
    VIEW_TOKEN_REJECTED: 'Viewing authorization was rejected by the control plane.',
    INVALID_VIEW_TOKEN_RESPONSE: 'Received an invalid or expired viewing authorization response.',
    TURN_UNAVAILABLE: 'TURN relay credentials are temporarily unavailable. Direct connections require reachable networks.',
    TURN_CONFIG_INVALID: 'Relay infrastructure configuration is incomplete for remote viewing.',
    TURN_CREDENTIALS_EXPIRED: 'Relay credentials expired before playback negotiation completed.',
    TURN_CREDENTIALS_MISSING: 'Relay credentials were missing from server configuration.',
    ICE_CONFIG_UNAVAILABLE: 'No valid STUN/TURN configuration was returned for this session.',
    ICE_THIRD_PARTY_FORBIDDEN: 'Rejected unapproved relay server configuration.',
    SESSION_EXPIRED: 'Your viewing authorization expired. Click Start Viewing or Retry Viewing for a fresh session.',
    SESSION_REVOKED: 'This viewing session was terminated on the server or host device.',
    SESSION_REJECTED: 'Signaling authentication was rejected for this viewing session.',
    HEARTBEAT_TIMEOUT: 'Signaling connection timed out before receiving a keepalive response.',
    HOST_SIGNALING_TIMEOUT: 'Timed out waiting for signaling setup from the Android host.',
    HOST_SDP_TIMEOUT: 'Timed out waiting for the Android host SDP offer or answer.',
    HOST_NO_MEDIA_RECEIVED: 'Connection opened but no H.264 video frames arrived before timeout.',
    SDP_H264_PROFILE_INCOMPATIBLE: 'Remote video stream codec profile is incompatible with browser H.264 Baseline playback.',
    SDP_MISSING_DTLS_FINGERPRINT: 'Encrypted WebRTC DTLS-SRTP security fingerprint was missing.',
    SDP_MISSING_VIDEO: 'The remote session did not offer a video stream.',
    SDP_CODEC_MISMATCH_NO_H264: 'An H.264 video stream is required for live playback.',
    SDP_NEGOTIATION_ERROR: 'WebRTC offer/answer negotiation failed in the browser.',
    ICE_FAILED: 'Direct peer and relay network paths failed to establish a media connection.',
    PEER_CONNECTION_FAILED: 'WebRTC peer connection failed during media transport.',
    PEER_CONNECTION_CLOSED: 'WebRTC peer connection closed unexpectedly.',
    RECONNECT_EXHAUSTED: 'Automatic ICE recovery attempts were exhausted.',
    AUTOPLAY_BLOCKED: 'Browser blocked automatic video playback. Click Play Stream inside the player.',
    WEBRTC_UNSUPPORTED: 'This browser does not support required WebRTC or secure WebSocket playback APIs.',
    MEDIA_NOT_READY: 'WebRTC video stream is negotiating. Waiting for remote video frames.',
    CONCURRENT_VIEWER_LIMIT: 'Maximum simultaneous viewers reached for your current plan or device.',
    STORAGE_ONLY_PLAN: 'Your active plan covers Storage Nodes only. Live Camera streaming requires a Camera entitlement.',
    HOST_BUSY: 'Camera host rejected viewing because capture is unavailable or paused.',
    VALIDATION_ERROR: 'Check the submitted camera settings and try again.',
    NETWORK_ERROR: 'Could not reach the ZdexCloud control plane.'
  };

  function selectFocusedCameraFromSearch(searchString) {
    if (typeof searchString !== 'string' || !searchString) return '';
    try {
      var params = new URLSearchParams(searchString.charAt(0) === '?' ? searchString.slice(1) : searchString);
      var cid = params.get('cameraId');
      if (!cid) return '';
      var trimmed = String(cid).trim();
      return /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(trimmed) ? trimmed : '';
    } catch (_) {
      return '';
    }
  }

  function escapeHtml(value) {
    if (value === null || value === undefined) return '';
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeTrim(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  function formatRelativeTime(isoString, nowMs) {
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

  function formatCountdownSeconds(expiresAtIso, nowMs) {
    if (!expiresAtIso) return '';
    var target = Date.parse(expiresAtIso);
    if (!Number.isFinite(target)) return '';
    var now = typeof nowMs === 'number' ? nowMs : Date.now();
    var remainingSec = Math.max(0, Math.ceil((target - now) / 1000));
    var mins = Math.floor(remainingSec / 60);
    var secs = remainingSec % 60;
    return mins > 0
      ? mins + 'm ' + (secs < 10 ? '0' + secs : secs) + 's'
      : secs + 's';
  }

  function formatPlanLabel(entitlements) {
    if (!entitlements || !entitlements.planCode) return 'Free / Storage Only';
    var raw = String(entitlements.planCode).trim();
    if (!raw) return 'Free / Storage Only';
    if (raw.toLowerCase() === 'free') return 'Free Plan';
    return raw
      .split(/[_-]+/)
      .filter(Boolean)
      .map(function (part) {
        return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
      })
      .join(' ');
  }

  function mapErrorMessage(code, fallbackMessage) {
    if (code && ERROR_MESSAGES[code]) return ERROR_MESSAGES[code];
    if (fallbackMessage && typeof fallbackMessage === 'string') return fallbackMessage;
    return 'Camera operation failed.';
  }

  function maskSafeRef(value) {
    var s = safeTrim(value);
    if (!s) return '--';
    if (s.length <= 10) return s.slice(0, 2) + '***';
    return s.slice(0, 4) + '...' + s.slice(-4);
  }

  function buildCameraDetailHref(cameraId) {
    var cid = safeTrim(cameraId);
    if (!cid) return '';
    return 'camera-details.html?cameraId=' + encodeURIComponent(cid);
  }

  function extractPendingCommandLabel(pendingCommand) {
    if (!pendingCommand) return null;
    if (typeof pendingCommand === 'string') {
      var trimmed = pendingCommand.trim();
      return trimmed ? trimmed.toUpperCase() : null;
    }
    if (typeof pendingCommand === 'object' && pendingCommand.action) {
      return String(pendingCommand.action).trim().toUpperCase();
    }
    return null;
  }

  function isDeviceOperational(camera) {
    if (!camera || camera.isHeartbeatStale === true) return false;
    var status = String(camera.status || '').toUpperCase();
    return status === 'ONLINE' || status === 'STREAMING' || status === 'RECONNECTING' || status === 'CONNECTING';
  }

  function summarizeMultiCameraTopology(cameras) {
    var list = Array.isArray(cameras) ? cameras : [];
    var deviceShareCounts = {};
    var boundCount = 0;
    var unboundCount = 0;
    for (var i = 0; i < list.length; i += 1) {
      var cam = list[i];
      if (!cam) continue;
      if (cam.deviceId) {
        boundCount += 1;
        deviceShareCounts[cam.deviceId] = (deviceShareCounts[cam.deviceId] || 0) + 1;
      } else {
        unboundCount += 1;
      }
    }
    return {
      deviceShareCounts: deviceShareCounts,
      boundCount: boundCount,
      unboundCount: unboundCount,
      uniqueHostCount: Object.keys(deviceShareCounts).length
    };
  }

  function filterCamerasList(cameras, filterStatus, searchQuery, deviceFilter) {
    var list = Array.isArray(cameras) ? cameras.slice() : [];
    var filter = safeTrim(filterStatus || 'ALL').toUpperCase();
    var query = safeTrim(searchQuery || '').toLowerCase();
    var devFilter = safeTrim(deviceFilter || 'ALL');

    return list.filter(function (camera) {
      if (!camera) return false;

      if (devFilter && devFilter.toUpperCase() !== 'ALL') {
        if (devFilter.toUpperCase() === 'UNBOUND') {
          if (camera.deviceId) return false;
        } else if (camera.deviceId !== devFilter) {
          return false;
        }
      }

      if (filter && filter !== 'ALL') {
        var camStatus = String(camera.status || 'OFFLINE').toUpperCase();
        var stale = camera.isHeartbeatStale === true;
        if (filter === 'ONLINE') {
          if (stale || (camStatus !== 'ONLINE' && camStatus !== 'STREAMING' && camStatus !== 'CONNECTING' && camStatus !== 'RECONNECTING')) {
            return false;
          }
        } else if (filter === 'STREAMING') {
          if (stale || camStatus !== 'STREAMING') return false;
        } else if (filter === 'OFFLINE') {
          if (!stale && camStatus !== 'OFFLINE' && camStatus !== 'ERROR') return false;
        }
      }

      if (query) {
        var haystack = [
          camera.cameraName || '',
          camera.id || '',
          camera.deviceId || '',
          camera.resolution || '',
          camera.lensFacing || '',
          camera.device && camera.device.deviceName ? camera.device.deviceName : ''
        ].join(' ').toLowerCase();
        if (haystack.indexOf(query) === -1) return false;
      }

      return true;
    });
  }

  function computeDashboardSummary(cameras, entitlements, totalCountOverride) {
    var list = Array.isArray(cameras) ? cameras : [];
    var registeredCount = typeof totalCountOverride === 'number' && Number.isFinite(totalCountOverride)
      ? Math.max(list.length, totalCountOverride)
      : list.length;

    var maxCameras = entitlements && typeof entitlements.maxCameras === 'number' && Number.isFinite(entitlements.maxCameras)
      ? Math.max(0, entitlements.maxCameras)
      : 0;
    var liveStreamingEnabled = Boolean(entitlements && entitlements.liveStreamingEnabled);

    var onlineCount = 0;
    var streamingCount = 0;
    var offlineCount = 0;

    for (var i = 0; i < list.length; i += 1) {
      var cam = list[i];
      if (!cam) continue;
      var status = String(cam.status || 'OFFLINE').toUpperCase();
      if (!cam.isHeartbeatStale && (status === 'ONLINE' || status === 'STREAMING' || status === 'RECONNECTING' || status === 'CONNECTING')) {
        onlineCount += 1;
        if (status === 'STREAMING') {
          streamingCount += 1;
        }
      } else {
        offlineCount += 1;
      }
    }

    var monStale = 0;
    var monOffline = 0;
    var monUnknown = 0;
    var monUnverified = 0;
    for (var j = 0; j < list.length; j += 1) {
      var cMon = list[j];
      if (!cMon) continue;
      var m = deriveCameraMonitoringSummary(cMon, null);
      if (m.monitoringStatus.code === 'DEGRADED_STALE') monStale += 1;
      else if (m.monitoringStatus.code === 'OFFLINE' || m.monitoringStatus.code === 'UNAVAILABLE') monOffline += 1;
      else if (m.monitoringStatus.code === 'UNKNOWN') monUnknown += 1;
      if (m.signalingConnectivity.code === 'UNVERIFIED_OFF_INSTANCE') monUnverified += 1;
    }

    return {
      registeredCount: registeredCount,
      maxCameras: maxCameras,
      slotsRemaining: Math.max(0, maxCameras - registeredCount),
      canRegisterMore: maxCameras > 0 && registeredCount < maxCameras,
      liveStreamingEnabled: liveStreamingEnabled,
      planLabel: formatPlanLabel(entitlements),
      capacityText: registeredCount + ' / ' + maxCameras,
      onlineCount: onlineCount,
      streamingCount: streamingCount,
      offlineCount: offlineCount,
      monitoringCounts: {
        staleOrDegraded: monStale,
        offlineOrUnavailable: monOffline,
        unknown: monUnknown,
        unverifiedSignaling: monUnverified
      }
    };
  }

  /**
   * Computes strictly separated 5-signal customer monitoring view without conflating:
   * 1) Device connectivity, 2) Heartbeat freshness, 3) Camera lifecycle,
   * 4) Signaling connectivity (disclosing process-local scope), and 5) Browser playback.
   */
  function deriveCameraMonitoringSummary(camera, liveContext, nowMs) {
    var cam = camera || {};
    var now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    var mon = cam.monitoring && typeof cam.monitoring === 'object' ? cam.monitoring : {};
    var rawStatus = String(cam.status || 'OFFLINE').toUpperCase();
    var bound = Boolean(cam.deviceId);
    var dev = cam.device && typeof cam.device === 'object' ? cam.device : null;
    var revoked = Boolean(dev && (dev.isCredentialRevoked === true || String(dev.claimStatus || '').toUpperCase() === 'REVOKED'));
    var timeoutMs = typeof cam.heartbeatTimeoutMs === 'number' && cam.heartbeatTimeoutMs > 0
      ? cam.heartbeatTimeoutMs
      : 90000;
    var timeoutSec = Math.round(timeoutMs / 1000);

    // 1. Device Connectivity
    var devConnRaw = mon.deviceConnectivityState
      ? String(mon.deviceConnectivityState).toUpperCase()
      : (dev && dev.connection && dev.connection.status
        ? String(dev.connection.status).toUpperCase()
        : (dev && dev.status ? String(dev.status).toUpperCase() : (!bound ? 'UNBOUND' : 'UNKNOWN')));
    var devLastSeenIso = (dev && dev.lastSeenAt) || (dev && dev.connection && dev.connection.lastHeartbeatAt) || null;
    var devLastSeenText = devLastSeenIso ? formatRelativeTime(devLastSeenIso, now) : 'Never reported';
    var deviceConnectivity;
    if (!bound) {
      deviceConnectivity = { code: 'UNBOUND', label: 'No Device Bound', badgeClass: 'camera-state-badge--neutral', lastSeenText: 'Unbound', detail: 'Bind an eligible Android device to monitor host connectivity.' };
    } else if (revoked) {
      deviceConnectivity = { code: 'REVOKED', label: 'Credential Revoked', badgeClass: 'camera-state-badge--danger', lastSeenText: devLastSeenText, detail: 'Device authorization was revoked and requires re-enrollment.' };
    } else if (devConnRaw === 'CONNECTED' || devConnRaw === 'ONLINE') {
      deviceConnectivity = { code: devConnRaw, label: 'Device Online', badgeClass: 'camera-state-badge--live', lastSeenText: devLastSeenText, detail: 'Android host communicated with backend control plane (' + devLastSeenText + ').' };
    } else if (devConnRaw === 'RECONNECTING' || devConnRaw === 'CONNECTING') {
      deviceConnectivity = { code: devConnRaw, label: 'Device Reconnecting', badgeClass: 'camera-state-badge--warn', lastSeenText: devLastSeenText, detail: 'Android host device is transitioning connectivity.' };
    } else if (devConnRaw === 'DISCONNECTED' || devConnRaw === 'OFFLINE') {
      deviceConnectivity = { code: 'OFFLINE', label: 'Device Offline', badgeClass: 'camera-state-badge--neutral', lastSeenText: devLastSeenText, detail: 'Android host is currently disconnected from control plane.' };
    } else {
      deviceConnectivity = { code: 'UNKNOWN', label: 'Unknown', badgeClass: 'camera-state-badge--neutral', lastSeenText: devLastSeenText, detail: 'Device connectivity has not been confirmed.' };
    }

    // 2. Heartbeat Freshness (strictly derived from cam.lastSeenAt, never updatedAt or STALE guess)
    var lastHbIso = cam.lastSeenAt || null;
    var parsedHbMs = lastHbMsOrNaN(lastHbIso);
    var hbAgeMs = Number.isFinite(parsedHbMs) ? Math.max(0, now - parsedHbMs) : null;
    var isActiveLifecycle = rawStatus === 'ONLINE' || rawStatus === 'STREAMING' || rawStatus === 'RECONNECTING';
    var computedStale = Boolean(
      cam.isHeartbeatStale === true ||
      (isActiveLifecycle && hbAgeMs !== null && hbAgeMs > timeoutMs)
    );
    var hbCode = mon.heartbeatStatus
      ? String(mon.heartbeatStatus).toUpperCase()
      : (!lastHbIso
        ? 'MISSING'
        : (computedStale
          ? 'STALE'
          : (isActiveLifecycle || rawStatus === 'CONNECTING' ? 'FRESH' : 'OFFLINE')));

    var lastHbText = lastHbIso ? formatRelativeTime(lastHbIso, now) : 'Never reported';
    var heartbeatFreshness;
    if (hbCode === 'STALE') {
      heartbeatFreshness = {
        code: 'STALE',
        label: 'Stale (' + lastHbText + ')',
        badgeClass: 'camera-state-badge--warn',
        lastHeartbeatText: lastHbText,
        thresholdText: timeoutSec + 's window',
        detail: 'Last heartbeat exceeded ' + timeoutSec + 's freshness threshold. Host may be suspended or unreachable.'
      };
    } else if (hbCode === 'MISSING') {
      heartbeatFreshness = {
        code: 'MISSING',
        label: 'Missing / Unverified',
        badgeClass: 'camera-state-badge--neutral',
        lastHeartbeatText: 'Never reported',
        thresholdText: timeoutSec + 's window',
        detail: 'No camera heartbeat timestamp has been received yet.'
      };
    } else if (hbCode === 'FRESH') {
      heartbeatFreshness = {
        code: 'FRESH',
        label: 'Fresh (' + lastHbText + ')',
        badgeClass: 'camera-state-badge--live',
        lastHeartbeatText: lastHbText,
        thresholdText: timeoutSec + 's window',
        detail: 'Camera heartbeat arrived within the ' + timeoutSec + 's control-plane threshold.'
      };
    } else {
      heartbeatFreshness = {
        code: 'OFFLINE',
        label: 'Last Seen ' + lastHbText,
        badgeClass: 'camera-state-badge--neutral',
        lastHeartbeatText: lastHbText,
        thresholdText: timeoutSec + 's window',
        detail: 'Camera is offline; showing last recorded heartbeat.'
      };
    }

    // 3. Backend Camera Lifecycle State (never equated with reachability or playback)
    var pendingCmd = extractPendingCommandLabel(cam.pendingCommand);
    var lifecycleLabel = rawStatus + (pendingCmd ? ' (Pending ' + pendingCmd + ')' : '');
    var lifecycleBadgeClass = rawStatus === 'ERROR'
      ? 'camera-state-badge--danger'
      : ((rawStatus === 'ONLINE' || rawStatus === 'STREAMING') && hbCode === 'FRESH'
        ? 'camera-state-badge--live'
        : (rawStatus === 'CONNECTING' || rawStatus === 'RECONNECTING' || hbCode === 'STALE'
          ? 'camera-state-badge--warn'
          : 'camera-state-badge--neutral'));
    var lifecycleState = {
      code: rawStatus,
      label: lifecycleLabel,
      badgeClass: lifecycleBadgeClass,
      detail: rawStatus === 'STREAMING'
        ? 'Backend lifecycle reports STREAMING; verify device heartbeat, signaling, and browser playback separately.'
        : 'Backend persisted CameraInstance lifecycle state.'
    };

    // 4. Signaling Connectivity (truthful process-local visibility limitation)
    var sig = cam.signaling && typeof cam.signaling === 'object' ? cam.signaling : null;
    var sigConnected = Boolean(sig && sig.cameraConnected === true);
    var sigScope = (sig && sig.scope) || mon.signalingScope || 'LOCAL_PROCESS';
    var sigViewers = sig && typeof sig.activeViewerConnections === 'number' ? sig.activeViewerConnections : 0;
    var sigMaxViewers = sig && typeof sig.maxViewersPerCamera === 'number' ? sig.maxViewersPerCamera : null;
    var signalingConnectivity;
    if (sigConnected) {
      signalingConnectivity = {
        code: 'CONNECTED',
        label: 'Connected (This Node)',
        badgeClass: 'camera-state-badge--live',
        scope: sigScope,
        scopeNote: 'Camera WebSocket verified on handling API node (' + sigViewers + (sigMaxViewers !== null ? ' / ' + sigMaxViewers : '') + ' WS slots).',
        detail: 'Signaling channel is attached to the handling API process.'
      };
    } else if (!sig) {
      signalingConnectivity = {
        code: 'UNKNOWN',
        label: 'Unknown',
        badgeClass: 'camera-state-badge--neutral',
        scope: sigScope,
        scopeNote: 'Signaling availability data was unavailable on this refresh.',
        detail: 'Could not verify signaling connectivity.'
      };
    } else if (bound && !revoked && (isActiveLifecycle || rawStatus === 'CONNECTING') && hbCode !== 'STALE' && hbCode !== 'MISSING') {
      signalingConnectivity = {
        code: 'UNVERIFIED_OFF_INSTANCE',
        label: 'Unverified (Local Check)',
        badgeClass: 'camera-state-badge--warn',
        scope: sigScope,
        scopeNote: 'Not connected on this API instance; in multi-instance deployments another replica may hold the signaling socket.',
        detail: 'Process-local signaling map shows no attachment on this API node.'
      };
    } else {
      signalingConnectivity = {
        code: 'NOT_CONNECTED',
        label: 'Not Connected',
        badgeClass: 'camera-state-badge--neutral',
        scope: sigScope,
        scopeNote: 'No signaling socket attached on handling API node.',
        detail: 'Camera signaling socket is disconnected or camera host is offline.'
      };
    }

    // 5. Browser Playback (strictly decoupled)
    var truth = liveContext ? deriveTruthfulViewerState(cam, liveContext) : null;
    var isLiveRendered = Boolean(truth && truth.playbackDimension && truth.playbackDimension.isLiveRendered);
    var browserPlayback = {
      code: truth ? truth.playbackDimension.playerState : 'NOT_ACTIVE',
      label: truth ? truth.playbackDimension.label : 'Not Playing',
      badgeClass: isLiveRendered ? 'camera-state-badge--live' : 'camera-state-badge--neutral',
      isLiveRendered: isLiveRendered,
      detail: truth ? truth.playbackDimension.description : 'Browser playback activates only after user Start Viewing and rendered video frames.'
    };

    // Last Successful Contact (from real contact timestamps only; never fabricated)
    var contactRaw = mon.lastSuccessfulContactAt ||
      maxIsoDateString([lastHbIso, devLastSeenIso, cam.endpoint && cam.endpoint.lastHeartbeatAt, sig && sig.lastHeartbeatAt]);
    var lastContactText = contactRaw ? formatRelativeTime(contactRaw, now) : 'Never contacted';

    // Overall Monitoring Classification
    var monitoringStatus;
    if (!bound || revoked || rawStatus === 'ERROR') {
      monitoringStatus = { code: 'UNAVAILABLE', label: 'Unavailable', badgeClass: 'camera-state-badge--danger' };
    } else if (hbCode === 'STALE' || rawStatus === 'RECONNECTING' || rawStatus === 'CONNECTING') {
      monitoringStatus = {
        code: 'DEGRADED_STALE',
        label: hbCode === 'STALE' ? 'Degraded (Stale)' : 'Transitioning',
        badgeClass: 'camera-state-badge--warn'
      };
    } else if (hbCode === 'FRESH' && (rawStatus === 'ONLINE' || rawStatus === 'STREAMING')) {
      monitoringStatus = { code: 'ONLINE_MONITORED', label: 'Online', badgeClass: 'camera-state-badge--live' };
    } else if (rawStatus === 'OFFLINE' && lastHbIso) {
      monitoringStatus = { code: 'OFFLINE', label: 'Offline', badgeClass: 'camera-state-badge--neutral' };
    } else {
      monitoringStatus = { code: 'UNKNOWN', label: 'Unknown', badgeClass: 'camera-state-badge--neutral' };
    }

    return {
      cameraId: cam.id || '',
      deviceConnectivity: deviceConnectivity,
      heartbeatFreshness: heartbeatFreshness,
      lifecycleState: lifecycleState,
      signalingConnectivity: signalingConnectivity,
      browserPlayback: browserPlayback,
      lastContactText: lastContactText,
      lastContactIso: contactRaw || null,
      monitoringStatus: monitoringStatus
    };
  }

  function lastHbMsOrNaN(isoStr) {
    if (!isoStr) return NaN;
    return Date.parse(isoStr);
  }

  function maxIsoDateString(candidates) {
    var bestMs = null;
    var bestIso = null;
    var list = Array.isArray(candidates) ? candidates : [];
    for (var i = 0; i < list.length; i += 1) {
      if (!list[i]) continue;
      var ms = Date.parse(list[i]);
      if (Number.isFinite(ms) && (bestMs === null || ms > bestMs)) {
        bestMs = ms;
        bestIso = new Date(ms).toISOString();
      }
    }
    return bestIso;
  }

  /**
   * Reusable bounded, non-overlapping monitor poller:
   * - Single-flight mutex prevents overlapping requests
   * - Pauses when document.hidden is true; resumes immediately on visibility restore
   * - Bounded exponential backoff on transient failures; stops cleanly on fatal auth/not-found
   * - Cancels active AbortController and timers on stop/dispose/logout
   */
  function createBoundedMonitorPoller(options) {
    var opts = options || {};
    var doc = opts.document || (typeof document !== 'undefined' ? document : null);
    var baseIntervalMs = typeof opts.baseIntervalMs === 'number' && opts.baseIntervalMs >= 1000
      ? opts.baseIntervalMs
      : MONITOR_POLL_INTERVAL_MS;
    var maxBackoffMs = typeof opts.maxBackoffMs === 'number' && opts.maxBackoffMs >= baseIntervalMs
      ? opts.maxBackoffMs
      : MONITOR_MAX_BACKOFF_MS;
    var maxJitterMs = typeof opts.maxJitterMs === 'number' && opts.maxJitterMs >= 0
      ? opts.maxJitterMs
      : MONITOR_JITTER_MAX_MS;
    var jitterFn = typeof opts.jitterFn === 'function'
      ? opts.jitterFn
      : function (cap) { return cap > 0 ? Math.floor(Math.random() * (cap + 1)) : 0; };
    var onPoll = typeof opts.onPoll === 'function' ? opts.onPoll : async function () { return { ok: true }; };
    var onStateChange = typeof opts.onStateChange === 'function' ? opts.onStateChange : function () {};

    var pState = {
      started: false,
      disposed: false,
      inFlight: false,
      pausedHidden: false,
      stoppedFatal: false,
      consecutiveFailures: 0,
      lastSyncedAt: null,
      lastErrorAt: null,
      lastDelayMs: 0,
      timerId: null,
      activeAbortController: null,
      generation: 0
    };

    var visHandler = null;

    function emit() {
      try { onStateChange(Object.assign({}, pState)); } catch (_) {}
    }

    function clearTimer() {
      if (pState.timerId !== null) {
        clearTimeout(pState.timerId);
        pState.timerId = null;
      }
    }

    function abortCurrent() {
      if (pState.activeAbortController && typeof pState.activeAbortController.abort === 'function') {
        try { pState.activeAbortController.abort(); } catch (_) {}
      }
      pState.activeAbortController = null;
    }

    function computeNextDelayMs() {
      var jitter = Math.max(0, Math.min(maxJitterMs, Math.floor(Number(jitterFn(maxJitterMs)) || 0)));
      if (pState.consecutiveFailures <= 0) {
        return baseIntervalMs + jitter;
      }
      var exponent = Math.min(6, pState.consecutiveFailures);
      var backoff = Math.min(maxBackoffMs, baseIntervalMs * Math.pow(2, exponent));
      return backoff + jitter;
    }

    function scheduleNext() {
      clearTimer();
      if (pState.disposed || !pState.started || pState.stoppedFatal) return;
      if (doc && doc.hidden) {
        pState.pausedHidden = true;
        pState.lastDelayMs = 0;
        emit();
        return;
      }
      pState.pausedHidden = false;
      var delay = computeNextDelayMs();
      pState.lastDelayMs = delay;
      var scheduledGen = pState.generation;
      pState.timerId = setTimeout(function () {
        pState.timerId = null;
        if (pState.disposed || !pState.started || pState.stoppedFatal || scheduledGen !== pState.generation) return;
        void runCycle('interval');
      }, delay);
      if (pState.timerId && typeof pState.timerId.unref === 'function') {
        pState.timerId.unref();
      }
      emit();
    }

    async function runCycle(reason) {
      if (pState.disposed || (!pState.started && reason !== 'manual')) {
        return { executed: false, reason: 'not_running' };
      }
      if (pState.stoppedFatal && reason !== 'manual') {
        return { executed: false, reason: 'fatal_stopped' };
      }
      if (reason !== 'manual' && doc && doc.hidden) {
        clearTimer();
        pState.pausedHidden = true;
        emit();
        return { executed: false, reason: 'hidden_paused' };
      }
      if (pState.inFlight && reason !== 'manual') {
        return { executed: false, reason: 'overlap_skipped' };
      }

      if (pState.inFlight && reason === 'manual') {
        abortCurrent();
      }

      clearTimer();
      pState.pausedHidden = false;
      pState.inFlight = true;
      pState.generation += 1;
      var myGen = pState.generation;
      var ac = typeof AbortController === 'function' ? new AbortController() : null;
      pState.activeAbortController = ac;
      emit();

      var res;
      try {
        res = await onPoll(ac ? ac.signal : null, { reason: reason || 'interval', generation: myGen });
      } catch (err) {
        res = { ok: false, aborted: Boolean(err && err.name === 'AbortError') };
      }

      if (pState.disposed || myGen !== pState.generation) {
        return { executed: true, stale: true };
      }

      pState.inFlight = false;
      pState.activeAbortController = null;

      if (res && res.aborted) {
        scheduleNext();
        return { executed: true, aborted: true };
      }

      if (res && res.fatal) {
        pState.stoppedFatal = true;
        clearTimer();
        emit();
        return { executed: true, fatal: true };
      }

      if (res && res.ok) {
        pState.consecutiveFailures = 0;
        pState.stoppedFatal = false;
        pState.lastSyncedAt = new Date().toISOString();
      } else {
        pState.consecutiveFailures += 1;
        pState.lastErrorAt = new Date().toISOString();
      }

      scheduleNext();
      return { executed: true, ok: Boolean(res && res.ok), consecutiveFailures: pState.consecutiveFailures };
    }

    function bindVisibility() {
      if (!doc || typeof doc.addEventListener !== 'function' || visHandler) return;
      visHandler = function () {
        if (pState.disposed || !pState.started) return;
        if (doc.hidden) {
          clearTimer();
          pState.pausedHidden = true;
          emit();
        } else if (!pState.stoppedFatal) {
          pState.pausedHidden = false;
          void runCycle('visibility_resumed');
        }
      };
      doc.addEventListener('visibilitychange', visHandler);
    }

    function unbindVisibility() {
      if (doc && typeof doc.removeEventListener === 'function' && visHandler) {
        try { doc.removeEventListener('visibilitychange', visHandler); } catch (_) {}
      }
      visHandler = null;
    }

    function start() {
      if (pState.disposed) return;
      pState.started = true;
      pState.stoppedFatal = false;
      bindVisibility();
      scheduleNext();
    }

    function triggerNow() {
      if (pState.disposed) return Promise.resolve({ executed: false, reason: 'disposed' });
      return runCycle('manual');
    }

    function stop() {
      pState.started = false;
      pState.inFlight = false;
      clearTimer();
      abortCurrent();
      unbindVisibility();
      emit();
    }

    function dispose() {
      pState.disposed = true;
      pState.generation += 1;
      stop();
    }

    return {
      start: start,
      triggerNow: triggerNow,
      stop: stop,
      dispose: dispose,
      getState: function () { return Object.assign({}, pState); }
    };
  }

  function canAttemptLiveView(camera, entitlements, actionInFlight) {
    if (!camera) {
      return { allowed: false, reasonCode: 'CAMERA_NOT_FOUND', message: ERROR_MESSAGES.CAMERA_NOT_FOUND };
    }
    if (actionInFlight) {
      return { allowed: false, reasonCode: 'OPERATION_IN_PROGRESS', message: 'A camera operation is currently in progress.' };
    }
    if (!entitlements || entitlements.liveStreamingEnabled !== true) {
      return {
        allowed: false,
        reasonCode: 'ENTITLEMENT_REQUIRED',
        message: ERROR_MESSAGES.ENTITLEMENT_REQUIRED
      };
    }
    if (!camera.deviceId) {
      return {
        allowed: false,
        reasonCode: 'DEVICE_NOT_BOUND',
        message: ERROR_MESSAGES.DEVICE_NOT_BOUND
      };
    }
    if (camera.device && (camera.device.isCredentialRevoked === true || String(camera.device.claimStatus || '').toUpperCase() === 'REVOKED')) {
      return {
        allowed: false,
        reasonCode: 'DEVICE_REVOKED',
        message: ERROR_MESSAGES.DEVICE_REVOKED
      };
    }
    if (camera.device && camera.device.isEligibleForCamera === false) {
      return {
        allowed: false,
        reasonCode: camera.device.eligibilityStatus || 'CAMERA_DEVICE_NOT_ELIGIBLE',
        message: camera.device.eligibilityReason || ERROR_MESSAGES.CAMERA_DEVICE_NOT_ELIGIBLE
      };
    }
    if (camera.device && camera.device.status) {
      var devStatusUpper = String(camera.device.status).toUpperCase();
      if (devStatusUpper === 'REVOKED' || devStatusUpper === 'INACTIVE') {
        return {
          allowed: false,
          reasonCode: devStatusUpper === 'REVOKED' ? 'DEVICE_REVOKED' : 'DEVICE_INACTIVE',
          message: devStatusUpper === 'REVOKED' ? ERROR_MESSAGES.DEVICE_REVOKED : ERROR_MESSAGES.DEVICE_INACTIVE
        };
      }
    }
    var status = String(camera.status || 'OFFLINE').toUpperCase();
    if (camera.isHeartbeatStale === true || status === 'OFFLINE' || status === 'ERROR') {
      return {
        allowed: false,
        reasonCode: status === 'ERROR' ? 'HOST_BUSY' : 'CAMERA_OFFLINE',
        message: ERROR_MESSAGES.CAMERA_OFFLINE
      };
    }
    return { allowed: true, reasonCode: null, message: '' };
  }

  /**
   * Derives strictly separated 4-dimension state for cards and player modal.
   * NEVER elevates control-plane STREAMING or REMOTE_VIDEO_TRACK_RECEIVED to live playback.
   */
  function deriveTruthfulViewerState(camera, liveContext) {
    var cam = camera || {};
    var ctx = liveContext || {};
    var isViewingThisCamera = Boolean(cam.id && ctx.activeCameraId && ctx.activeCameraId === cam.id);
    var snapshot = isViewingThisCamera ? (ctx.snapshot || null) : null;
    var milestones = snapshot && snapshot.milestones ? snapshot.milestones : {};
    var rawStatus = String(cam.status || 'OFFLINE').toUpperCase();
    var stale = cam.isHeartbeatStale === true;
    var unbound = !cam.deviceId;

    // Dimension 1: Device / Control-Plane Status
    var deviceDimension;
    if (unbound) {
      deviceDimension = {
        code: 'UNBOUND',
        label: 'No Device Bound',
        pillClass: 'status-offline',
        detail: 'Bind a paired Android device via pairing challenge before viewing.'
      };
    } else if (stale && rawStatus !== 'OFFLINE') {
      deviceDimension = {
        code: 'STALE_HEARTBEAT',
        label: 'Heartbeat Stale',
        pillClass: 'status-warning',
        detail: 'Device heartbeat timed out. Confirm Android foreground status.'
      };
    } else if (rawStatus === 'STREAMING') {
      deviceDimension = {
        code: 'STREAMING',
        label: 'Capture Active',
        pillClass: 'status-streaming-control',
        detail: 'Android capture is running. Browser playback activates only after WebRTC frame verification.'
      };
    } else if (rawStatus === 'ONLINE') {
      deviceDimension = {
        code: 'ONLINE',
        label: 'Ready (Standby)',
        pillClass: 'status-online',
        detail: 'Android host reported camera readiness on control plane.'
      };
    } else if (rawStatus === 'CONNECTING' || rawStatus === 'RECONNECTING') {
      deviceDimension = {
        code: rawStatus,
        label: rawStatus === 'CONNECTING' ? 'Starting' : 'Reconnecting',
        pillClass: 'status-warning',
        detail: 'Android host reported a camera transition state.'
      };
    } else if (rawStatus === 'ERROR') {
      deviceDimension = {
        code: 'ERROR',
        label: 'Host Error',
        pillClass: 'status-error',
        detail: 'Android camera host reported an error state.'
      };
    } else {
      deviceDimension = {
        code: 'OFFLINE',
        label: 'Host Offline',
        pillClass: 'status-offline',
        detail: 'Open ZdexCloud Android app in foreground and start Camera Mode.'
      };
    }

    // Dimension 2: Signaling State
    var signalingDimension;
    var stage = snapshot && snapshot.stage ? String(snapshot.stage) : 'IDLE';
    var errCode = (ctx.errorCode || (snapshot && snapshot.lastErrorCode) || null);
    var errMsg = (ctx.errorMessage || (snapshot && snapshot.lastErrorMessage) || '');

    if (!isViewingThisCamera) {
      if (cam.signaling && cam.signaling.cameraConnected === true) {
        signalingDimension = { code: 'CONNECTED', label: 'Connected (This Node)', tone: 'live' };
      } else if (cam.signaling && cam.signaling.cameraConnected === false) {
        var sigActiveHost = Boolean(!unbound && !stale && (rawStatus === 'ONLINE' || rawStatus === 'STREAMING' || rawStatus === 'CONNECTING' || rawStatus === 'RECONNECTING'));
        signalingDimension = sigActiveHost
          ? { code: 'UNVERIFIED_OFF_INSTANCE', label: 'Unverified (Local Check)', tone: 'warn' }
          : { code: 'UNAVAILABLE', label: 'Not Connected', tone: 'muted' };
      } else if (unbound || rawStatus === 'OFFLINE' || stale) {
        signalingDimension = { code: 'UNAVAILABLE', label: 'Host Not Connected', tone: 'muted' };
      } else {
        signalingDimension = { code: 'IDLE', label: 'Ready on Demand', tone: 'neutral' };
      }
    } else if (errCode === 'CAMERA_SIGNALING_OFFLINE' || errCode === 'HOST_SIGNALING_TIMEOUT') {
      signalingDimension = { code: errCode, label: 'Host Signaling Offline', tone: 'danger' };
    } else if (errCode === 'SESSION_EXPIRED' || errCode === 'SESSION_REVOKED') {
      signalingDimension = { code: errCode, label: errCode === 'SESSION_EXPIRED' ? 'Session Expired' : 'Session Revoked', tone: 'danger' };
    } else if (milestones.signalingAuthenticated || (snapshot && snapshot.signalingConnected)) {
      signalingDimension = { code: 'SIGNALING_AUTH_OK', label: 'Signaling Connected', tone: 'live' };
    } else if (stage === 'AUTHORIZATION_OBTAINED') {
      signalingDimension = { code: 'AUTHORIZATION_OBTAINED', label: 'Connecting Signaling', tone: 'warn' };
    } else if (stage === 'RECONNECTING') {
      signalingDimension = { code: 'RECONNECTING', label: 'Reconnecting Signaling', tone: 'warn' };
    } else if (stage === 'FAILED') {
      signalingDimension = { code: errCode || 'SIGNALING_FAILED', label: 'Signaling Failed', tone: 'danger' };
    } else {
      signalingDimension = { code: 'REQUESTING_CVT', label: 'Requesting Viewing Token', tone: 'warn' };
    }

    // Dimension 3: WebRTC / ICE Transport Path & DTLS-SRTP Encryption
    var transportDimension;
    if (!isViewingThisCamera || !snapshot) {
      transportDimension = {
        code: 'IDLE',
        label: 'Not Connected',
        encryptionLabel: 'DTLS-SRTP Pending',
        tone: 'muted'
      };
    } else {
      var path = snapshot.transportPath || 'UNKNOWN';
      var hasIceOrTrack = Boolean(milestones.iceConnectedOrCompleted || milestones.remoteTrackReceived);
      var encLabel = hasIceOrTrack
        ? 'DTLS-SRTP Active'
        : 'DTLS-SRTP Negotiating';
      if (path === 'DIRECT_P2P') {
        transportDimension = { code: 'DIRECT_P2P', label: 'Direct P2P (WebRTC)', encryptionLabel: encLabel, tone: 'live' };
      } else if (path === 'TURN_RELAY') {
        transportDimension = { code: 'TURN_RELAY', label: 'TURN Relay Fallback', encryptionLabel: encLabel, tone: 'warn' };
      } else if (stage === 'FAILED') {
        transportDimension = { code: 'FAILED', label: 'ICE Disconnected', encryptionLabel: 'No Media Session', tone: 'danger' };
      } else if (milestones.peerConnectionCreated || milestones.sdpNegotiationCompleted) {
        transportDimension = { code: 'NEGOTIATING', label: 'Negotiating ICE Path', encryptionLabel: encLabel, tone: 'warn' };
      } else {
        transportDimension = { code: 'IDLE', label: 'Pending Peer Setup', encryptionLabel: 'DTLS-SRTP Pending', tone: 'muted' };
      }
    }

    // Dimension 4: Video Frame Rendered Verification (THE ONLY LIVE PLAYBACK GATE)
    var playbackDimension;
    var isLiveRendered = Boolean(
      isViewingThisCamera &&
      snapshot &&
      snapshot.isStreamingRendered === true &&
      milestones.remoteFramesRendered === true
    );

    if (isLiveRendered) {
      playbackDimension = {
        playerState: PLAYER_STATES.LIVE,
        code: 'LIVE_RENDERED',
        label: 'Live Video Verified',
        pillClass: 'status-live-rendered',
        isLiveRendered: true,
        canRetryPlay: false,
        canStartViewing: false,
        isConnecting: false,
        isRecovering: false,
        isEnded: false,
        isFailed: false,
        headline: 'Live H.264 Stream Active',
        description: 'Remote video frames are actively decoding in your browser over encrypted WebRTC (' +
          transportDimension.label + ').'
      };
    } else if (isViewingThisCamera && snapshot && stage === 'AUTOPLAY_BLOCKED') {
      playbackDimension = {
        playerState: PLAYER_STATES.WAITING_FOR_VIDEO,
        code: 'AUTOPLAY_BLOCKED',
        label: 'Playback Blocked',
        pillClass: 'status-warning',
        isLiveRendered: false,
        canRetryPlay: true,
        canStartViewing: false,
        isConnecting: false,
        isRecovering: false,
        isEnded: false,
        isFailed: false,
        headline: 'Click Play Stream to Start Video',
        description: mapErrorMessage('AUTOPLAY_BLOCKED')
      };
    } else if (isViewingThisCamera && ((snapshot && stage === 'CLOSED') || ctx.playerEnded === true)) {
      playbackDimension = {
        playerState: PLAYER_STATES.ENDED,
        code: 'ENDED',
        label: 'Ended',
        pillClass: 'status-offline',
        isLiveRendered: false,
        canRetryPlay: false,
        canStartViewing: true,
        isConnecting: false,
        isRecovering: false,
        isEnded: true,
        isFailed: false,
        headline: 'Viewing Session Ended',
        description: errCode
          ? mapErrorMessage(errCode, errMsg)
          : 'Live playback stopped and temporary WebRTC/signaling credentials were cleared. Click Start Viewing to connect again.'
      };
    } else if (isViewingThisCamera && ((snapshot && stage === 'FAILED') || errCode)) {
      playbackDimension = {
        playerState: PLAYER_STATES.FAILED,
        code: errCode || 'FAILED',
        label: 'Failed',
        pillClass: 'status-error',
        isLiveRendered: false,
        canRetryPlay: false,
        canStartViewing: true,
        isConnecting: false,
        isRecovering: false,
        isEnded: false,
        isFailed: true,
        headline: 'Live Stream Unavailable',
        description: mapErrorMessage(errCode, errMsg)
      };
    } else if (isViewingThisCamera && snapshot && stage === 'RECONNECTING') {
      var attemptCount = typeof snapshot.reconnectAttempt === 'number'
        ? snapshot.reconnectAttempt
        : (typeof snapshot.iceRestartAttempts === 'number' ? snapshot.iceRestartAttempts : 0);
      var maxAttemptCount = typeof snapshot.maxIceRestartAttempts === 'number' ? snapshot.maxIceRestartAttempts : 6;
      playbackDimension = {
        playerState: PLAYER_STATES.RECONNECTING,
        code: 'RECONNECTING',
        label: 'Reconnecting',
        pillClass: 'status-warning',
        isLiveRendered: false,
        canRetryPlay: false,
        canStartViewing: false,
        isConnecting: false,
        isRecovering: true,
        isEnded: false,
        isFailed: false,
        headline: 'Reconnecting Media Transport',
        description: 'Attempting recovery (' + attemptCount + '/' + maxAttemptCount + ').'
      };
    } else if (isViewingThisCamera && (milestones.iceConnectedOrCompleted || milestones.remoteTrackReceived || stage === 'ICE_CONNECTED' || stage === 'REMOTE_VIDEO_TRACK_RECEIVED')) {
      playbackDimension = {
        playerState: PLAYER_STATES.WAITING_FOR_VIDEO,
        code: milestones.remoteTrackReceived || stage === 'REMOTE_VIDEO_TRACK_RECEIVED'
          ? 'TRACK_AWAITING_FIRST_FRAME'
          : 'WAITING_FOR_VIDEO',
        label: 'Waiting for video',
        pillClass: 'status-streaming-control',
        isLiveRendered: false,
        canRetryPlay: false,
        canStartViewing: false,
        isConnecting: true,
        isRecovering: false,
        isEnded: false,
        isFailed: false,
        headline: milestones.remoteTrackReceived ? 'Video Track Attached' : 'Peer Connection Established',
        description: 'Peer connection ready. Waiting for decoded H.264 frames before marking Live.'
      };
    } else if (isViewingThisCamera && (!snapshot || stage === 'PREPARING' || stage === 'IDLE')) {
      playbackDimension = {
        playerState: PLAYER_STATES.PREPARING,
        code: 'PREPARING',
        label: 'Preparing',
        pillClass: 'status-streaming-control',
        isLiveRendered: false,
        canRetryPlay: false,
        canStartViewing: false,
        isConnecting: true,
        isRecovering: false,
        isEnded: false,
        isFailed: false,
        headline: 'Preparing Viewing Session',
        description: 'Confirming camera readiness, account entitlement, and viewing authorization.'
      };
    } else if (isViewingThisCamera) {
      playbackDimension = {
        playerState: PLAYER_STATES.CONNECTING,
        code: stage || 'CONNECTING',
        label: 'Connecting',
        pillClass: 'status-streaming-control',
        isLiveRendered: false,
        canRetryPlay: false,
        canStartViewing: false,
        isConnecting: true,
        isRecovering: false,
        isEnded: false,
        isFailed: false,
        headline: 'Connecting Encrypted Stream',
        description: 'Authenticating signaling WebSocket and negotiating H.264 SDP and ICE paths.'
      };
    } else {
      playbackDimension = {
        playerState: PLAYER_STATES.IDLE,
        code: 'IDLE',
        label: 'Idle',
        pillClass: 'status-offline',
        isLiveRendered: false,
        canRetryPlay: false,
        canStartViewing: true,
        isConnecting: false,
        isRecovering: false,
        isEnded: false,
        isFailed: false,
        headline: 'Player Idle',
        description: 'Click Start Viewing or View Live Stream to start a browser playback session.'
      };
    }

    return {
      cameraId: cam.id || null,
      isViewingThisCamera: isViewingThisCamera,
      deviceDimension: deviceDimension,
      signalingDimension: signalingDimension,
      transportDimension: transportDimension,
      playbackDimension: playbackDimension
    };
  }

  function formatMediaStatsSummary(stats, transportPath) {
    var pathLabel = transportPath === 'DIRECT_P2P'
      ? 'Direct P2P'
      : (transportPath === 'TURN_RELAY' ? 'TURN Relay' : 'Negotiating');

    if (!stats || stats.available !== true) {
      return {
        available: false,
        bitrateText: '--',
        fpsText: '--',
        resolutionText: '--',
        packetsLostText: '--',
        jitterText: '--',
        framesDecodedText: '--',
        transportText: pathLabel
      };
    }

    return {
      available: true,
      bitrateText: typeof stats.bitrateKbps === 'number' && Number.isFinite(stats.bitrateKbps)
        ? stats.bitrateKbps + ' kbps'
        : '--',
      fpsText: typeof stats.framesPerSecond === 'number' && Number.isFinite(stats.framesPerSecond)
        ? Math.round(stats.framesPerSecond * 10) / 10 + ' fps'
        : '--',
      resolutionText: stats.frameWidth && stats.frameHeight
        ? stats.frameWidth + 'x' + stats.frameHeight
        : '--',
      packetsLostText: typeof stats.packetsLost === 'number' ? String(stats.packetsLost) : '0',
      jitterText: typeof stats.jitterMs === 'number' && Number.isFinite(stats.jitterMs)
        ? stats.jitterMs + ' ms'
        : '--',
      framesDecodedText: typeof stats.framesDecoded === 'number' ? String(stats.framesDecoded) : '0',
      transportText: stats.transportPath === 'DIRECT_P2P'
        ? 'Direct P2P'
        : (stats.transportPath === 'TURN_RELAY' ? 'TURN Relay' : pathLabel)
    };
  }

  /**
   * Maps session inspection DTO truthfully without inferring a live video viewer from DB state alone.
   */
  function classifySessionTruthfulState(session) {
    var s = session || {};
    var eff = safeTrim(s.effectiveState || s.dbStatus || '').toUpperCase();
    var expired = s.isExpired === true || eff === 'EXPIRED' || eff === 'TIMED_OUT';
    var revoked = eff === 'REVOKED' || s.dbStatus === 'REVOKED';

    if (revoked) {
      return {
        code: 'REVOKED',
        label: 'Revoked',
        badgeClass: 'camera-state-badge--danger',
        hint: s.terminationReason || 'Session was revoked before natural expiry.',
        canRevoke: false
      };
    }
    if (expired) {
      return {
        code: 'EXPIRED',
        label: 'Expired',
        badgeClass: 'camera-state-badge--warn',
        hint: 'Viewing authorization window elapsed.',
        canRevoke: false
      };
    }
    if (eff === 'DISCONNECTED' || s.dbStatus === 'ENDED' || s.dbStatus === 'FAILED') {
      return {
        code: 'DISCONNECTED',
        label: s.dbStatus === 'FAILED' ? 'Failed' : 'Ended',
        badgeClass: 'camera-state-badge--neutral',
        hint: s.terminationReason || 'Session ended cleanly.',
        canRevoke: false
      };
    }
    if (eff === 'ACTIVE_SIGNALING_CONNECTED' || (s.signalingConnected === true && s.dbStatus === 'ACTIVE')) {
      return {
        code: 'ACTIVE_SIGNALING_CONNECTED',
        label: 'Signaling Connected',
        badgeClass: 'camera-state-badge--live',
        hint: 'Viewer WebSocket signaling attached; rendered frames verify in viewer client.',
        canRevoke: true
      };
    }
    if (eff === 'NEGOTIATING_SIGNALING_CONNECTED' || s.signalingConnected === true) {
      return {
        code: 'NEGOTIATING_SIGNALING_CONNECTED',
        label: 'Negotiating (WS Connected)',
        badgeClass: 'camera-state-badge--warn',
        hint: 'Viewer signaling WebSocket open; media handshake pending.',
        canRevoke: true
      };
    }
    return {
      code: 'PENDING_OR_DISCONNECTED',
      label: 'Authorized (No Live Socket)',
      badgeClass: 'camera-state-badge--neutral',
      hint: 'Unexpired authorization issued in DB without an attached signaling WebSocket.',
      canRevoke: s.isRevocable !== false
    };
  }

  /**
   * Formats metered usage records strictly from CameraUsageRecord totals without inventing playback duration.
   */
  function computeUsagePresentation(usageData, filterMeta) {
    var payload = usageData || {};
    var records = Array.isArray(payload.usageRecords) ? payload.usageRecords : [];
    var totalCount = typeof payload.totalCount === 'number' ? payload.totalCount : records.length;
    var summary = payload.summary || {};
    var categoryTotals = summary.categoryTotals && typeof summary.categoryTotals === 'object'
      ? summary.categoryTotals
      : {};

    var streamingSecRaw = summary.meteredStreamingSeconds !== undefined
      ? summary.meteredStreamingSeconds
      : (Object.prototype.hasOwnProperty.call(categoryTotals, 'STREAMING_SECONDS')
        ? categoryTotals.STREAMING_SECONDS
        : null);
    var activeHoursRaw = summary.meteredActiveCameraHours !== undefined
      ? summary.meteredActiveCameraHours
      : (Object.prototype.hasOwnProperty.call(categoryTotals, 'ACTIVE_CAMERA_HOURS')
        ? categoryTotals.ACTIVE_CAMERA_HOURS
        : null);
    var turnBytesRaw = summary.meteredTurnRelayBytes !== undefined
      ? summary.meteredTurnRelayBytes
      : (Object.prototype.hasOwnProperty.call(categoryTotals, 'TURN_RELAY_BYTES')
        ? categoryTotals.TURN_RELAY_BYTES
        : null);
    var sessionCountRaw = summary.meteredSessionCount !== undefined
      ? summary.meteredSessionCount
      : (Object.prototype.hasOwnProperty.call(categoryTotals, 'STREAM_SESSION_COUNT')
        ? categoryTotals.STREAM_SESSION_COUNT
        : null);

    var streamingMinutesText = 'Not Metered';
    if (streamingSecRaw !== null && streamingSecRaw !== undefined && streamingSecRaw !== '') {
      var mins = typeof summary.meteredStreamingMinutes === 'number'
        ? summary.meteredStreamingMinutes
        : Math.round((Number(streamingSecRaw) / 60) * 100) / 100;
      streamingMinutesText = Number.isFinite(mins) ? mins + ' min' : 'Not Metered';
    }

    var meta = filterMeta || {};
    var periodFilter = payload.periodFilter || {};
    var windowText = meta.windowLabel || 'Selected UTC Window';
    if (periodFilter.from || periodFilter.to) {
      windowText += ' (' + (periodFilter.from ? String(periodFilter.from).slice(0, 10) : 'Start') +
        ' to ' + (periodFilter.to ? String(periodFilter.to).slice(0, 10) : 'Now') + ' UTC)';
    }

    var hasRecords = totalCount > 0;
    var noticeText = payload.meteringNotice
      ? String(payload.meteringNotice)
      : (hasRecords
        ? 'Displaying persisted CameraUsageRecord telemetry for the selected UTC period.'
        : 'No metered CameraUsageRecord entries found for this period. Unpopulated telemetry is shown distinctly from zero.');

    return {
      hasRecords: hasRecords,
      totalCount: totalCount,
      streamingMinutesText: streamingMinutesText,
      streamingSecondsSub: streamingSecRaw !== null && streamingSecRaw !== undefined
        ? streamingSecRaw + ' metered seconds'
        : 'Awaiting STREAMING_SECONDS records',
      activeHoursText: activeHoursRaw !== null && activeHoursRaw !== undefined ? activeHoursRaw + ' hr' : 'Not Metered',
      turnBytesText: turnBytesRaw !== null && turnBytesRaw !== undefined ? turnBytesRaw + ' B' : 'Not Metered',
      sessionsText: sessionCountRaw !== null && sessionCountRaw !== undefined ? String(sessionCountRaw) : 'Not Metered',
      periodText: 'Measurement Period: ' + windowText,
      noticeText: noticeText,
      entitlementSummaryText: payload.entitlements
        ? formatPlanLabel(payload.entitlements) + (payload.entitlements.liveStreamingEnabled ? ' | Live Enabled' : ' | No Live Quota')
        : 'Account Plan Checked'
    };
  }

  /**
   * Builds strictly non-secret diagnostics separating Host Health, Signaling Connectivity, and Viewer Slots.
   */
  function summarizeCameraDiagnostics(camera, statusPayload, signalingPayload) {
    var cam = camera || {};
    var st = statusPayload || {};
    var sigWrap = signalingPayload || {};
    var sig = sigWrap.signaling || sigWrap;
    var media = sigWrap.mediaFoundation || {};

    var rawStatus = String(st.status || cam.status || 'OFFLINE').toUpperCase();
    var stale = st.isHeartbeatStale !== undefined ? Boolean(st.isHeartbeatStale) : Boolean(cam.isHeartbeatStale);
    var hostLabel = !cam.deviceId
      ? 'Unbound Camera Entry'
      : (stale && rawStatus !== 'OFFLINE' ? 'Heartbeat Stale' : rawStatus);
    var hostTone = (!cam.deviceId || rawStatus === 'OFFLINE' || rawStatus === 'ERROR')
      ? (rawStatus === 'ERROR' ? 'camera-state-badge--danger' : 'camera-state-badge--neutral')
      : (stale ? 'camera-state-badge--warn' : 'camera-state-badge--live');

    var sigConnected = Boolean(sig && sig.cameraConnected === true);
    var sigTone = sigConnected ? 'camera-state-badge--live' : 'camera-state-badge--neutral';
    var sigLabel = sigConnected ? 'Host WS Attached' : 'Host WS Disconnected';
    var sigViewers = typeof sig.activeViewerConnections === 'number' ? sig.activeViewerConnections : 0;
    var maxViewers = typeof sig.maxViewersPerCamera === 'number' ? sig.maxViewersPerCamera : 1;
    var dbActiveCount = typeof st.activeViewerCount === 'number' ? st.activeViewerCount : 0;

    var cmdPending = st.pendingCommand || cam.pendingCommand || null;
    var cmdLast = st.lastCommandResolution || null;
    var commandText = cmdPending && cmdPending.action
      ? 'Pending command: ' + cmdPending.action + ' (awaiting foreground Android host)'
      : (cmdLast && cmdLast.action
        ? 'Last command ' + cmdLast.action + ': ' + (cmdLast.status || cmdLast.outcome || 'resolved')
        : 'No pending control commands');

    return {
      cameraId: cam.id || st.cameraId || '',
      cameraName: cam.cameraName || 'Camera',
      deviceName: cam.device && cam.device.deviceName ? cam.device.deviceName : (cam.deviceId ? 'Bound Android Device' : 'Unbound'),
      deviceHealth: {
        statusLabel: hostLabel,
        toneClass: hostTone,
        lastSeenText: formatRelativeTime(st.lastSeenAt || cam.lastSeenAt),
        heartbeatTimeoutSec: typeof st.heartbeatTimeoutMs === 'number' ? Math.round(st.heartbeatTimeoutMs / 1000) : null,
        commandText: commandText
      },
      signalingHealth: {
        label: sigLabel,
        toneClass: sigTone,
        lastHeartbeatText: formatRelativeTime(sig.lastHeartbeatAt),
        connectedText: formatRelativeTime(sig.connectedAt),
        protocolVersion: sig.protocolVersion || '1.0'
      },
      viewerSlots: {
        signalingViewers: sigViewers,
        maxViewers: maxViewers,
        dbActiveCount: dbActiveCount,
        slotsText: sigViewers + ' / ' + maxViewers + ' live WS slots (' + dbActiveCount + ' active DB)'
      },
      mediaContract: {
        codecLabel: (media.videoCodecContract && media.videoCodecContract.primaryCodec) || 'H264',
        encryptionLabel: (media.encryption && media.encryption.mode) || 'DTLS_SRTP_TRANSPORT',
        audioLabel: media.audioSupportedInV1 === true ? 'Audio Enabled' : 'Video Only'
      }
    };
  }

  var COMMAND_STATES = Object.freeze({
    READY_TO_START: 'READY_TO_START',
    READY_TO_STOP: 'READY_TO_STOP',
    SUBMITTING: 'SUBMITTING',
    COMMAND_PENDING: 'COMMAND_PENDING',
    COMMAND_ACCEPTED: 'COMMAND_ACCEPTED',
    CAMERA_STARTING: 'CAMERA_STARTING',
    CAMERA_RUNNING: 'CAMERA_RUNNING',
    CAMERA_STOPPING: 'CAMERA_STOPPING',
    CAMERA_STOPPED: 'CAMERA_STOPPED',
    COMMAND_REJECTED: 'COMMAND_REJECTED',
    COMMAND_TIMED_OUT: 'COMMAND_TIMED_OUT',
    DEVICE_UNAVAILABLE: 'DEVICE_UNAVAILABLE',
    STATE_UNKNOWN: 'STATE_UNKNOWN'
  });

  function deriveCameraCommandState(camera, entitlements, cmdUiCtx, nowMs) {
    var cam = camera && typeof camera === 'object' ? camera : {};
    var ent = entitlements && typeof entitlements === 'object' ? entitlements : {};
    var ctx = cmdUiCtx && typeof cmdUiCtx === 'object' ? cmdUiCtx : {};
    var now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();

    var rawStatus = cam.status ? String(cam.status).toUpperCase() : '';
    var bound = Boolean(cam.deviceId);
    var dev = cam.device && typeof cam.device === 'object' ? cam.device : null;
    var revoked = Boolean(dev && (dev.isCredentialRevoked === true || String(dev.claimStatus || '').toUpperCase() === 'REVOKED'));
    var eligStatus = dev && dev.eligibilityStatus ? String(dev.eligibilityStatus).toUpperCase() : '';
    var credInvalid = Boolean(
      revoked ||
      eligStatus === 'CREDENTIAL_EXPIRED' ||
      eligStatus === 'MISSING_CAMERA_CREDENTIAL' ||
      eligStatus === 'UNVERIFIED_INSTALLATION' ||
      eligStatus === 'OWNERSHIP_CONFLICT'
    );
    var devStatusUpper = dev && dev.status ? String(dev.status).toUpperCase() : '';
    var devConnUpper = dev && dev.connection && dev.connection.status ? String(dev.connection.status).toUpperCase() : '';
    var deviceOffline = Boolean(bound && devStatusUpper === 'OFFLINE' && devConnUpper !== 'CONNECTED');
    var stale = cam.isHeartbeatStale === true;
    var mon = cam.monitoring && typeof cam.monitoring === 'object' ? cam.monitoring : {};
    var cmdTimeoutMs = typeof cam.commandTimeoutMs === 'number' && cam.commandTimeoutMs > 0
      ? cam.commandTimeoutMs
      : (typeof mon.commandTimeoutMs === 'number' && mon.commandTimeoutMs > 0 ? mon.commandTimeoutMs : 120000);
    var cmdTimeoutSec = Math.round(cmdTimeoutMs / 1000);

    var pendingCmd = cam.pendingCommand && typeof cam.pendingCommand === 'object' && cam.pendingCommand.action
      ? cam.pendingCommand
      : null;
    var pendingAction = pendingCmd && pendingCmd.action ? String(pendingCmd.action).toUpperCase() : null;
    var pendingCmdId = pendingCmd && pendingCmd.commandId ? String(pendingCmd.commandId) : null;
    var pendingReqMs = pendingCmd && pendingCmd.requestedAt ? Date.parse(pendingCmd.requestedAt) : NaN;
    var pendingElapsedMs = Number.isFinite(pendingReqMs) ? Math.max(0, now - pendingReqMs) : 0;
    var isPendingTimedOut = Boolean(pendingCmd && Number.isFinite(pendingReqMs) && pendingElapsedMs >= cmdTimeoutMs);

    var lastRes = cam.lastCommandResolution && typeof cam.lastCommandResolution === 'object' ? cam.lastCommandResolution : null;
    var lastResAction = lastRes && lastRes.action ? String(lastRes.action).toUpperCase() : null;
    var lastResStatus = lastRes && (lastRes.status || lastRes.outcome)
      ? String(lastRes.status || lastRes.outcome).toUpperCase()
      : null;
    var lastResolutionSummary = lastRes && (lastResAction || lastResStatus)
      ? (lastResAction || 'COMMAND') + ' -> ' + (lastResStatus || 'RESOLVED')
      : 'None recorded';

    var liveEntitled = Boolean(ent && ent.liveStreamingEnabled === true);
    var inFlightAction = ctx.inFlightAction ? String(ctx.inFlightAction).toUpperCase() : null;
    var lastSubmit = ctx.lastSubmitResult && typeof ctx.lastSubmitResult === 'object' ? ctx.lastSubmitResult : null;
    var hasRecentRejection = Boolean(lastSubmit && lastSubmit.ok === false);
    var acceptedMatchesPending = Boolean(
      lastSubmit &&
      lastSubmit.ok === true &&
      lastSubmit.accepted === true &&
      pendingCmd &&
      (!lastSubmit.commandId || !pendingCmdId || lastSubmit.commandId === pendingCmdId)
    );

    var startPendingActive = Boolean(pendingAction === 'START' && !isPendingTimedOut);
    var stopPendingActive = Boolean(pendingAction === 'STOP' && !isPendingTimedOut);
    var alreadyActiveConfirmed = Boolean((rawStatus === 'ONLINE' || rawStatus === 'STREAMING') && pendingAction !== 'STOP');

    var canStart = Boolean(
      !inFlightAction &&
      bound &&
      !credInvalid &&
      liveEntitled &&
      !startPendingActive &&
      !alreadyActiveConfirmed &&
      !(deviceOffline && (rawStatus === 'OFFLINE' || rawStatus === 'ERROR' || !rawStatus))
    );

    var canStop = Boolean(
      !inFlightAction &&
      bound &&
      !stopPendingActive &&
      (rawStatus !== 'OFFLINE' || pendingAction === 'START')
    );

    var code = COMMAND_STATES.STATE_UNKNOWN;
    var label = 'State unknown';
    var badgeClass = 'camera-state-badge--neutral';
    var detail = 'Inspecting persisted control-plane lifecycle and command state.';
    var canRetry = false;
    var retryAction = null;

    if (inFlightAction === 'START' || inFlightAction === 'STOP') {
      code = COMMAND_STATES.SUBMITTING;
      label = 'Submitting command';
      badgeClass = 'camera-state-badge--warn';
      detail = 'Sending ' + inFlightAction + ' command to ZdexCloud control plane...';
    } else if (!bound || credInvalid || (!liveEntitled && rawStatus === 'OFFLINE') || (deviceOffline && (rawStatus === 'OFFLINE' || rawStatus === 'ERROR') && !pendingCmd && !hasRecentRejection)) {
      code = COMMAND_STATES.DEVICE_UNAVAILABLE;
      label = 'Device unavailable';
      badgeClass = !bound ? 'camera-state-badge--neutral' : 'camera-state-badge--danger';
      if (!bound) {
        detail = 'No Android host device is bound to this camera slot yet.';
      } else if (revoked) {
        detail = 'Bound Android host credential is revoked. Re-enroll the device before issuing start commands.';
      } else if (credInvalid) {
        detail = 'Bound Android host device is missing an active eligible camera credential.';
      } else if (!liveEntitled) {
        detail = 'Active Camera or Unified Pro plan entitlement is required before starting this camera.';
      } else {
        detail = 'Bound Android host appears offline. Open ZdexCloud Android app in foreground before starting Camera Mode.';
      }
    } else if (hasRecentRejection && !pendingCmd) {
      code = COMMAND_STATES.COMMAND_REJECTED;
      label = 'Command rejected';
      badgeClass = 'camera-state-badge--danger';
      detail = lastSubmit.rejectedMessage || 'Backend rejected the camera lifecycle command.';
      retryAction = lastSubmit.action || null;
      canRetry = retryAction === 'STOP' ? canStop : canStart;
    } else if (isPendingTimedOut) {
      code = COMMAND_STATES.COMMAND_TIMED_OUT;
      label = 'Command timed out';
      badgeClass = 'camera-state-badge--warn';
      detail = 'Pending ' + pendingAction + ' command (' + maskSafeRef(pendingCmdId) + ') exceeded ' + cmdTimeoutSec + 's without Android host confirmation.';
      retryAction = pendingAction;
      canRetry = retryAction === 'STOP' ? canStop : canStart;
    } else if (pendingAction === 'STOP') {
      code = acceptedMatchesPending ? COMMAND_STATES.COMMAND_ACCEPTED : COMMAND_STATES.CAMERA_STOPPING;
      label = acceptedMatchesPending ? 'Command accepted' : 'Camera stopping';
      badgeClass = 'camera-state-badge--warn';
      detail = 'Stop intent queued (' + maskSafeRef(pendingCmdId) + '). Camera stays ' + (rawStatus || 'ACTIVE') + ' until Android confirms shutdown.';
    } else if (pendingAction === 'START') {
      code = acceptedMatchesPending
        ? COMMAND_STATES.COMMAND_ACCEPTED
        : (rawStatus === 'CONNECTING' ? COMMAND_STATES.CAMERA_STARTING : COMMAND_STATES.COMMAND_PENDING);
      label = acceptedMatchesPending
        ? 'Command accepted'
        : (rawStatus === 'CONNECTING' ? 'Camera starting' : 'Command pending');
      badgeClass = 'camera-state-badge--warn';
      detail = 'Start command queued (' + maskSafeRef(pendingCmdId) + '). Open ZdexCloud Android Camera Mode in foreground to confirm.';
    } else if (rawStatus === 'CONNECTING') {
      code = COMMAND_STATES.CAMERA_STARTING;
      label = 'Camera starting';
      badgeClass = 'camera-state-badge--warn';
      detail = 'Control plane is in CONNECTING state awaiting Android device capture readiness.';
    } else if (lastResStatus === 'TIMED_OUT' && (rawStatus === 'OFFLINE' || rawStatus === 'ERROR' || rawStatus === 'RECONNECTING')) {
      code = COMMAND_STATES.COMMAND_TIMED_OUT;
      label = 'Command timed out';
      badgeClass = 'camera-state-badge--warn';
      retryAction = lastResAction || 'START';
      canRetry = retryAction === 'STOP' ? canStop : canStart;
      detail = (lastResAction || 'START') + ' command timed out waiting for Android confirmation. Retry safely once Android host is ready.';
    } else if (lastResStatus === 'FAILED' || lastResStatus === 'REJECTED' || rawStatus === 'ERROR') {
      code = COMMAND_STATES.COMMAND_REJECTED;
      label = 'Command rejected';
      badgeClass = 'camera-state-badge--danger';
      retryAction = lastResAction || (canStart ? 'START' : (canStop ? 'STOP' : null));
      canRetry = retryAction === 'STOP' ? canStop : canStart;
      detail = (lastRes && (lastRes.errorMessage || lastRes.errorCode)) || 'Camera reported a command failure or error state.';
    } else if (rawStatus === 'ONLINE' || rawStatus === 'STREAMING') {
      code = COMMAND_STATES.CAMERA_RUNNING;
      label = 'Camera running';
      badgeClass = stale ? 'camera-state-badge--warn' : 'camera-state-badge--live';
      detail = stale
        ? 'Backend reports ' + rawStatus + ' with stale heartbeat. Stop Camera can queue shutdown intent until the phone checks in.'
        : 'Android host confirmed ' + rawStatus + '. Ready to stop independently of browser playback.';
    } else if (rawStatus === 'RECONNECTING') {
      code = COMMAND_STATES.READY_TO_STOP;
      label = 'Ready to stop';
      badgeClass = 'camera-state-badge--warn';
      detail = 'Host heartbeat interrupted (RECONNECTING). You may stop camera or retry start once reachable.';
    } else if (rawStatus === 'OFFLINE') {
      if (canStart) {
        code = COMMAND_STATES.READY_TO_START;
        label = 'Ready to start';
        badgeClass = 'camera-state-badge--neutral';
        detail = lastResStatus === 'CONFIRMED' && lastResAction === 'STOP'
          ? 'Camera stopped cleanly by Android confirmation. Ready to start.'
          : 'Camera is offline and ready to receive a remote Start Camera request.';
      } else {
        code = COMMAND_STATES.CAMERA_STOPPED;
        label = 'Camera stopped';
        badgeClass = 'camera-state-badge--neutral';
        detail = 'Camera is stopped (OFFLINE).';
      }
    }

    var primaryAction = canStop && (rawStatus === 'ONLINE' || rawStatus === 'STREAMING' || rawStatus === 'CONNECTING' || rawStatus === 'RECONNECTING' || pendingAction === 'START')
      ? 'STOP'
      : (canStart ? 'START' : null);

    return {
      code: code,
      label: label,
      badgeClass: badgeClass,
      detail: detail,
      canStart: canStart,
      canStop: canStop,
      canRetry: Boolean(canRetry && retryAction),
      retryAction: retryAction,
      primaryAction: primaryAction,
      pendingAction: pendingAction,
      pendingCommandId: pendingCmdId,
      isPendingTimedOut: isPendingTimedOut,
      lastResolutionSummary: lastResolutionSummary,
      commandTimeoutSec: cmdTimeoutSec
    };
  }

  function buildCommandConfirmationContext(camera, action, entitlements, cmdUiCtx) {
    var cam = camera && typeof camera === 'object' ? camera : {};
    var act = String(action || 'START').toUpperCase() === 'STOP' ? 'STOP' : 'START';
    var cmdState = deriveCameraCommandState(cam, entitlements, cmdUiCtx);
    var safeName = cam.cameraName || 'Unnamed Camera';
    var safeRef = maskSafeRef(cam.id || '');
    var devName = cam.device && cam.device.deviceName
      ? cam.device.deviceName
      : (cam.deviceId ? 'Bound Android Device' : 'Unbound Slot');
    var rawStatus = String(cam.status || 'OFFLINE').toUpperCase();
    var stale = cam.isHeartbeatStale === true;
    var activeViewers = typeof cam.activeViewerCount === 'number' ? cam.activeViewerCount : 0;

    if (act === 'STOP') {
      var stopNotes = ['Stops Android Camera capture once the host confirms shutdown. Storage server services remain unaffected.'];
      if (rawStatus === 'STREAMING' || activeViewers > 0) {
        stopNotes.push('Warning: Active browser viewing sessions will terminate when Android stops the camera.');
      }
      if (stale) {
        stopNotes.push('Note: Camera heartbeat is currently stale; the stop command will wait on the control plane until the phone reconnects or times out.');
      }
      return {
        action: 'STOP',
        title: 'Confirm Stop Camera',
        description: 'Request Android host shutdown for "' + safeName + '". Stopping browser playback alone does not stop the camera.',
        cameraName: safeName,
        safeRef: safeRef,
        deviceName: devName,
        statusText: rawStatus + (stale ? ' (Heartbeat Stale)' : ''),
        warningText: stopNotes.join(' '),
        isDanger: true,
        confirmLabel: 'Confirm Stop Camera',
        allowed: cmdState.canStop
      };
    }

    var startNotes = ['Queues a remote start intent for Android Camera Mode only (Storage server services remain unaffected). Acceptance is not proof of capture; ZdexCloud awaits confirmation from your Android host.'];
    if (stale) {
      startNotes.push('Note: Heartbeat is currently stale. Ensure ZdexCloud Android app is open in the foreground (Android 14+ foreground rule).');
    }
    return {
      action: 'START',
      title: 'Confirm Start Camera',
      description: 'Request remote startup for "' + safeName + '". This does not automatically open browser live video playback.',
      cameraName: safeName,
      safeRef: safeRef,
      deviceName: devName,
      statusText: rawStatus + (cmdState.pendingAction ? ' (Pending ' + cmdState.pendingAction + ')' : ''),
      warningText: startNotes.join(' '),
      isDanger: false,
      confirmLabel: 'Confirm Start Camera',
      allowed: cmdState.canStart
    };
  }

  /**
   * Builds non-secret Phase 23.2 Camera Overview metadata from authoritative backend payloads.
   * Explicitly separates availability (Unavailable / Unknown / Disconnected / Confirmed),
   * registration, host/device connection, signaling, and browser rendered playback.
   */
  function deriveCameraOverviewInfo(camera, entitlements, liveContext) {
    var cam = camera || {};
    var ent = entitlements || {};
    var truth = deriveTruthfulViewerState(cam, liveContext || {});
    var ov = cam.overviewState && typeof cam.overviewState === 'object' ? cam.overviewState : null;
    var bound = Boolean(cam.deviceId);
    var rawStatus = String(cam.status || 'OFFLINE').toUpperCase();
    var stale = cam.isHeartbeatStale === true;
    var revoked = Boolean(cam.device && (cam.device.isCredentialRevoked === true || String(cam.device.claimStatus || '').toUpperCase() === 'REVOKED'));

    var registrationLabel = bound
      ? (revoked ? 'Bound (Host Revoked)' : 'Bound to Host')
      : 'Unbound Slot';

    var availabilityCode = ov && ov.availabilityState ? String(ov.availabilityState).toUpperCase() : null;
    if (!availabilityCode) {
      if (revoked || !bound || rawStatus === 'ERROR' || (ent && ent.liveStreamingEnabled === false && !bound)) {
        availabilityCode = 'UNAVAILABLE';
      } else if (stale || rawStatus === 'OFFLINE' || rawStatus === 'CONNECTING' || rawStatus === 'RECONNECTING') {
        availabilityCode = (rawStatus === 'OFFLINE' && !cam.lastSeenAt) ? 'UNKNOWN' : 'DISCONNECTED';
      } else if (!cam.lastSeenAt) {
        availabilityCode = 'UNKNOWN';
      } else {
        availabilityCode = 'CONFIRMED';
      }
    }

    var availabilityMap = {
      UNAVAILABLE: { label: 'Unavailable', badgeClass: 'camera-state-badge--danger' },
      DISCONNECTED: { label: stale ? 'Disconnected (Stale)' : 'Disconnected', badgeClass: 'camera-state-badge--warn' },
      UNKNOWN: { label: 'Unknown', badgeClass: 'camera-state-badge--neutral' },
      CONFIRMED: { label: 'Confirmed', badgeClass: 'camera-state-badge--live' }
    };
    var availabilityMeta = availabilityMap[availabilityCode] || availabilityMap.UNKNOWN;

    var hostConnRaw = ov && ov.hostConnectionState
      ? String(ov.hostConnectionState).toUpperCase()
      : (cam.device && cam.device.connection && cam.device.connection.status
        ? String(cam.device.connection.status).toUpperCase()
        : (cam.device && cam.device.status ? String(cam.device.status).toUpperCase() : (!bound ? 'UNBOUND' : 'UNKNOWN')));

    var endpointStatus = cam.endpoint && cam.endpoint.status ? String(cam.endpoint.status).toUpperCase() : null;
    var signalingAttached = Boolean(cam.signaling && cam.signaling.cameraConnected === true);
    var hostConnSummary;
    if (!bound) {
      hostConnSummary = 'Not Bound';
    } else if (revoked) {
      hostConnSummary = 'Credential Revoked';
    } else if (signalingAttached) {
      hostConnSummary = 'WS Attached' + (hostConnRaw !== 'UNKNOWN' ? ' (' + hostConnRaw + ')' : '');
    } else if (endpointStatus && endpointStatus !== 'INACTIVE') {
      hostConnSummary = hostConnRaw + ' | EP ' + endpointStatus;
    } else {
      hostConnSummary = hostConnRaw;
    }

    var lastHeartbeatIso = cam.lastSeenAt || (cam.endpoint && cam.endpoint.lastHeartbeatAt) || null;
    var deviceLastSeenIso = cam.device && cam.device.lastSeenAt ? cam.device.lastSeenAt : null;
    var heartbeatText = lastHeartbeatIso
      ? formatRelativeTime(lastHeartbeatIso) + (stale ? ' (Stale)' : '')
      : 'Never reported';

    var pendingCmdLabel = extractPendingCommandLabel(cam.pendingCommand);
    var lifecycleLabel = rawStatus + (pendingCmdLabel ? ' (Pending ' + pendingCmdLabel + ')' : '');

    var osLabel = cam.device && cam.device.osVersion ? 'Android ' + cam.device.osVersion : (cam.device && cam.device.platform ? cam.device.platform : '');
    var appVerLabel = cam.device && cam.device.appVersion ? 'v' + cam.device.appVersion : '';
    var deviceSubLabel = [osLabel, appVerLabel].filter(Boolean).join(' | ');

    return {
      cameraId: cam.id || '',
      cameraName: cam.cameraName || 'Unnamed Camera',
      shortCameraId: cam.id ? String(cam.id).slice(0, 14) : '--',
      detailHref: buildCameraDetailHref(cam.id),
      registrationLabel: registrationLabel,
      availabilityCode: availabilityCode,
      availabilityLabel: availabilityMeta.label,
      availabilityBadgeClass: availabilityMeta.badgeClass,
      availabilityReason: (ov && ov.availabilityReason) || truth.deviceDimension.detail,
      lifecycleLabel: lifecycleLabel,
      hostConnSummary: hostConnSummary,
      heartbeatText: heartbeatText,
      deviceLastSeenText: deviceLastSeenIso ? formatRelativeTime(deviceLastSeenIso) : 'Unknown',
      deviceName: cam.device && cam.device.deviceName
        ? cam.device.deviceName
        : (bound ? 'Bound Android Device' : 'Unbound Camera Entry'),
      deviceSubLabel: deviceSubLabel,
      isDeviceRevoked: revoked,
      configSummaryText: [
        cam.resolution || '720p',
        (typeof cam.fps === 'number' ? cam.fps + ' fps' : '20 fps'),
        cam.lensFacing === 'FRONT' ? 'Front Lens' : 'Back Lens',
        cam.audioEnabled === true ? 'Video Only V1' : 'H.264 Video Only'
      ].join(' | '),
      truth: truth
    };
  }

  /**
   * Normalizes owned Android devices cleanly from either /api/v1/cameras/devices or
   * legacy fallback payloads without exposing raw installation secrets or assuming
   * every Storage device is Camera-ready.
   */
  function summarizeOwnedAndroidDevices(devices, cameras) {
    var devList = Array.isArray(devices) ? devices : [];
    var camList = Array.isArray(cameras) ? cameras : [];
    var camerasByDeviceId = {};

    for (var c = 0; c < camList.length; c += 1) {
      var cam = camList[c];
      if (!cam || !cam.deviceId) continue;
      if (!camerasByDeviceId[cam.deviceId]) camerasByDeviceId[cam.deviceId] = [];
      camerasByDeviceId[cam.deviceId].push({
        id: cam.id,
        cameraName: cam.cameraName || 'Unnamed Camera',
        status: String(cam.status || 'OFFLINE').toUpperCase(),
        detailHref: buildCameraDetailHref(cam.id)
      });
    }

    var eligibleCount = 0;
    var associatedCount = 0;
    var ineligibleCount = 0;

    var normalized = devList.map(function (dev) {
      var d = dev || {};
      var associated = Array.isArray(d.associatedCameras)
        ? d.associatedCameras.map(function (ac) {
            return {
              id: ac.id,
              cameraName: ac.cameraName || 'Unnamed Camera',
              status: String(ac.status || 'OFFLINE').toUpperCase(),
              detailHref: buildCameraDetailHref(ac.id)
            };
          })
        : (camerasByDeviceId[d.id] || []);

      var hasServer = d.hasStorageServer !== undefined ? Boolean(d.hasStorageServer) : Boolean(d.server);
      var storageStatus = d.storageServerStatus || (d.server && d.server.status) || null;
      var connState = d.connectionState || (d.connection && d.connection.status) || 'NO_ACTIVE_CONNECTION';
      var deviceStatus = String(d.deviceStatus || d.status || 'UNKNOWN').toUpperCase();
      var lastSeenIso = d.lastSeenAt || d.effectiveLastSeenAt || null;

      var isEligible;
      var eligibilityStatus;
      var eligibilityReason;

      if (typeof d.isEligibleForCamera === 'boolean') {
        isEligible = d.isEligibleForCamera;
        eligibilityStatus = String(d.eligibilityStatus || (isEligible ? 'ELIGIBLE' : 'INELIGIBLE')).toUpperCase();
        eligibilityReason = d.eligibilityReason || '';
      } else {
        // Fallback path when minimal legacy /devices payload is supplied without camera-devices projection
        var platformLower = String(d.platform || '').toLowerCase();
        var hasInstall = d.hasInstallationIdentity !== undefined ? Boolean(d.hasInstallationIdentity) : Boolean(d.installationId || d.installationRef);
        if (d.isCredentialRevoked) {
          isEligible = false;
          eligibilityStatus = 'REVOKED';
          eligibilityReason = 'Device credential has been revoked. Re-enrollment required.';
        } else if (platformLower && platformLower.indexOf('android') === -1) {
          isEligible = false;
          eligibilityStatus = 'UNSUPPORTED_PLATFORM';
          eligibilityReason = 'Requires an Android device.';
        } else if (d.hasCameraCredential === false) {
          isEligible = false;
          eligibilityStatus = 'MISSING_CAMERA_CREDENTIAL';
          eligibilityReason = 'Storage-only or credential-less device requires Android pairing/enrollment for Camera mode.';
        } else if (!hasInstall) {
          isEligible = false;
          eligibilityStatus = 'UNVERIFIED_INSTALLATION';
          eligibilityReason = 'Legacy Storage device lacks verified Android installation identity.';
        } else if (d.hasCameraCredential === true) {
          isEligible = true;
          eligibilityStatus = 'ELIGIBLE';
          eligibilityReason = 'Verified Android device eligible for Camera association.';
        } else {
          // Legacy fallback lacks explicit credential status -> cannot assume Storage device is Camera-ready
          isEligible = false;
          eligibilityStatus = hasServer ? 'UNVERIFIED_STORAGE_HOST' : 'MISSING_CAMERA_CREDENTIAL';
          eligibilityReason = 'Camera credential readiness unconfirmed on legacy device response. Use Camera Pairing or refresh via /cameras/devices.';
        }
      }

      if (isEligible) eligibleCount += 1;
      else ineligibleCount += 1;
      if (associated.length > 0) associatedCount += 1;

      var eligibilityBadge = { label: 'Camera-Ready', toneClass: 'camera-state-badge--live' };
      if (!isEligible) {
        if (eligibilityStatus === 'REVOKED' || eligibilityStatus === 'OWNERSHIP_CONFLICT') {
          eligibilityBadge = { label: 'Revoked / Blocked', toneClass: 'camera-state-badge--danger' };
        } else if (eligibilityStatus === 'CREDENTIAL_EXPIRED') {
          eligibilityBadge = { label: 'Credential Expired', toneClass: 'camera-state-badge--warn' };
        } else {
          eligibilityBadge = {
            label: hasServer ? 'Storage-Only / Pair First' : 'Ineligible Host',
            toneClass: 'camera-state-badge--warn'
          };
        }
      }

      var regStatus = d.registrationStatus || (eligibilityStatus === 'REVOKED' ? 'REVOKED' : 'REGISTERED');
      var safeId = d.installationRef || d.deviceRef || (d.installationId ? maskSafeRef(d.installationId) : maskSafeRef(d.id));

      return {
        id: d.id,
        deviceName: d.deviceName || 'Unnamed Android Device',
        safeIdentifier: safeId,
        platformLabel: [d.platform || 'Android', d.osVersion ? 'OS ' + d.osVersion : '', d.appVersion ? 'v' + d.appVersion : ''].filter(Boolean).join(' | '),
        ownershipStatus: d.ownershipStatus || 'VERIFIED_OWNER',
        registrationStatus: String(regStatus).toUpperCase(),
        deviceStatus: deviceStatus,
        connectionState: String(connState).toUpperCase(),
        lastSeenText: lastSeenIso ? formatRelativeTime(lastSeenIso) : 'Never seen',
        hasStorageServer: hasServer,
        storageServerStatus: storageStatus ? String(storageStatus).toUpperCase() : null,
        isEligibleForCamera: isEligible,
        eligibilityStatus: eligibilityStatus,
        eligibilityReason: eligibilityReason,
        eligibilityBadge: eligibilityBadge,
        associationState: associated.length > 0 ? 'ASSOCIATED' : 'UNBOUND',
        associatedCameras: associated
      };
    });

    return {
      devices: normalized,
      summary: {
        totalDevices: normalized.length,
        eligibleCount: eligibleCount,
        associatedCount: associatedCount,
        ineligibleCount: ineligibleCount
      }
    };
  }

  function filterDevicesList(normalizedDevices, filterMode, searchQuery) {
    var list = Array.isArray(normalizedDevices) ? normalizedDevices : [];
    var mode = safeTrim(filterMode || 'ALL').toUpperCase();
    var q = safeTrim(searchQuery || '').toLowerCase();

    return list.filter(function (item) {
      if (!item) return false;
      if (mode === 'ELIGIBLE' && !item.isEligibleForCamera) return false;
      if (mode === 'ASSOCIATED' && item.associationState !== 'ASSOCIATED') return false;
      if (mode === 'INELIGIBLE' && item.isEligibleForCamera) return false;
      if (q) {
        var assocText = (item.associatedCameras || []).map(function (c) { return c.cameraName || ''; }).join(' ');
        var hay = [
          item.deviceName,
          item.safeIdentifier,
          item.platformLabel,
          item.eligibilityStatus,
          item.eligibilityReason,
          item.deviceStatus,
          item.connectionState,
          assocText
        ].join(' ').toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
  }

  function createCameraDashboardController(deps) {
    var d = deps || {};
    var doc = d.document || (typeof document !== 'undefined' ? document : null);
    var win = d.window || (typeof window !== 'undefined' ? window : null);
    var cameraApi = d.cameraApi || (win && win.CameraAPI) || null;
    var receiverNamespace = d.receiverNamespace || (win && win.ZdexCameraWebRtcReceiver) || null;
    var mountHelper = d.mountHelper || (win && win.ZdexCameraReceiverMount) || null;
    var authService = d.authService || (win && win.AuthService) || null;

    var state = {
      initialized: false,
      loading: true,
      cameras: [],
      devices: [],
      entitlements: {
        productType: 'CAMERA',
        planCode: 'free',
        status: 'ACTIVE',
        maxCameras: 0,
        liveStreamingEnabled: false,
        recordingEnabled: false
      },
      totalCount: 0,
      cameraLoadError: '',
      filterStatus: 'ALL',
      filterDevice: 'ALL',
      cameraPage: 1,
      cameraLimit: 50,
      cameraHasMore: false,
      searchQuery: '',
      actionInFlight: {},
      registerInFlight: false,
      pairingActionInFlight: false,
      pairingOpGen: 0,
      deleteInFlight: false,
      deleteOpGen: 0,
      openMenuCameraId: null,
      selectedFocusCameraId: selectFocusedCameraFromSearch(
        typeof d.search === 'string'
          ? d.search
          : (win && win.location && typeof win.location.search === 'string' ? win.location.search : '')
      ),
      activeCameraId: null,
      lastViewedCameraId: null,
      liveViewerOpGen: 0,
      preFlightAbortController: null,
      playerEnded: false,
      activeMount: null,
      activeReceiver: null,
      receiverSnapshot: null,
      mediaStats: null,
      liveErrorCode: null,
      liveErrorMessage: '',
      disposed: false,
      statsTimer: null,
      pollTimer: null,
      refreshCamerasGen: 0,
      camerasAbortController: null,
      monitorPoller: null,
      monitorState: {
        stoppedFatal: false,
        pausedHidden: false,
        consecutiveFailures: 0,
        lastSyncedAt: null,
        lastErrorAt: null,
        lastDelayMs: 0,
        inFlight: false
      },
      pairingTimer: null,
      pairingState: {
        cameraId: null,
        token: '',
        expiresAt: null
      },
      deleteTargetCameraId: null,
      settingsCameraId: null,
      settingsInFlight: false,
      settingsOpGen: 0,
      settingsAbortController: null,
      commandTarget: null,
      commandUiByCameraId: {},
      commandOpGenByCameraId: {},
      commandAbortByCameraId: {},
      devicesState: {
        loading: true,
        errorMessage: '',
        filterMode: 'ALL',
        searchQuery: '',
        lastCheckedAt: null,
        summary: {
          totalDevices: 0,
          eligibleCount: 0,
          associatedCount: 0,
          ineligibleCount: 0
        }
      },
      sessionsState: {
        loading: false,
        sessions: [],
        totalCount: 0,
        activeSessionCount: 0,
        signalingConnectedCount: 0,
        page: 1,
        limit: 10,
        hasMore: false,
        evaluatedAt: null,
        cameraId: '',
        status: '',
        includeInactive: false,
        errorMessage: ''
      },
      revokeSessionTarget: null,
      revokingSessionId: null,
      sessionsOpGen: 0,
      sessionsMutationSeq: 0,
      sessionsAbortController: null,
      revokeOpGen: 0,
      revokeAbortController: null,
      usageState: {
        loading: false,
        data: null,
        page: 1,
        limit: 20,
        cameraId: '',
        category: 'ALL',
        windowPreset: '30d',
        fromDate: '',
        toDate: '',
        errorMessage: ''
      },
      diagnosticsState: {
        loading: false,
        items: [],
        lastCheckedAt: null,
        errorMessage: ''
      }
    };

    function el(id) {
      return doc ? doc.getElementById(id) : null;
    }

    function findCameraById(cameraId) {
      if (!cameraId) return null;
      for (var i = 0; i < state.cameras.length; i += 1) {
        if (state.cameras[i] && state.cameras[i].id === cameraId) return state.cameras[i];
      }
      return null;
    }

    function showToast(message, variant) {
      var container = el('camera-toast-container');
      if (!container || !doc) return;
      var toast = doc.createElement('div');
      toast.className = 'camera-toast ' + (variant === 'error' ? 'camera-toast--error' : 'camera-toast--success');
      toast.setAttribute('role', 'status');
      toast.textContent = String(message || '');
      container.appendChild(toast);
      setTimeout(function () {
        if (toast.parentNode) toast.parentNode.removeChild(toast);
      }, 4500);
    }

    function updateMonitoringBar(summary) {
      var bar = el('camera-monitoring-status-bar');
      if (!bar) return;
      var s = summary || computeDashboardSummary(state.cameras, state.entitlements, state.totalCount);
      var counts = s.monitoringCounts || { staleOrDegraded: 0, offlineOrUnavailable: 0, unknown: 0, unverifiedSignaling: 0 };
      var ms = state.monitorState || {};

      var syncBadge = el('monitoring-sync-badge');
      var syncText = el('monitoring-sync-text');
      var staleEl = el('monitoring-stale-count');
      var offlineEl = el('monitoring-offline-count');
      var unknownEl = el('monitoring-unknown-count');
      var sigNoteEl = el('monitoring-signaling-note');

      if (syncBadge) {
        if (ms.stoppedFatal) {
          syncBadge.className = 'camera-state-badge camera-state-badge--danger';
          syncBadge.textContent = 'Monitoring Stopped';
        } else if (ms.pausedHidden) {
          syncBadge.className = 'camera-state-badge camera-state-badge--warn';
          syncBadge.textContent = 'Paused (Tab Hidden)';
        } else if (ms.consecutiveFailures > 0) {
          var retrySec = Math.round((ms.lastDelayMs || MONITOR_POLL_INTERVAL_MS) / 1000);
          syncBadge.className = 'camera-state-badge camera-state-badge--warn';
          syncBadge.textContent = 'Retrying (' + retrySec + 's backoff)';
        } else if (ms.inFlight) {
          syncBadge.className = 'camera-state-badge camera-state-badge--neutral';
          syncBadge.textContent = 'Syncing...';
        } else if (ms.lastSyncedAt) {
          syncBadge.className = 'camera-state-badge camera-state-badge--live';
          syncBadge.textContent = 'Monitoring Active (20s)';
        } else {
          syncBadge.className = 'camera-state-badge camera-state-badge--neutral';
          syncBadge.textContent = 'Monitoring Standby';
        }
      }

      if (syncText) {
        if (ms.stoppedFatal) {
          syncText.textContent = 'Background polling stopped after authentication or permission failure.';
        } else if (ms.pausedHidden) {
          syncText.textContent = 'Background availability checks are paused while this tab is hidden.';
        } else if (ms.consecutiveFailures > 0) {
          syncText.textContent = 'Availability check delayed after failure. Exponential backoff active.';
        } else if (ms.lastSyncedAt) {
          syncText.textContent = 'Last checked ' + formatRelativeTime(ms.lastSyncedAt) + '.';
        } else {
          syncText.textContent = 'Checking control-plane availability.';
        }
      }

      if (staleEl) {
        staleEl.textContent = counts.staleOrDegraded + ' Stale / Degraded';
        staleEl.className = 'camera-monitoring-pill ' + (counts.staleOrDegraded > 0 ? 'camera-state-badge--warn' : 'camera-state-badge--neutral');
      }
      if (offlineEl) {
        offlineEl.textContent = counts.offlineOrUnavailable + ' Offline / Unavail';
      }
      if (unknownEl) {
        unknownEl.textContent = counts.unknown + ' Unknown';
      }
      if (sigNoteEl) {
        sigNoteEl.textContent = counts.unverifiedSignaling > 0
          ? 'Signaling check reflects this API node only; in multi-instance setups another node may hold the host socket.'
          : 'Control-plane status uses device heartbeats; signaling checks reflect this API instance only.';
      }
    }

    function updateSummaryCards() {
      var summary = computeDashboardSummary(state.cameras, state.entitlements, state.totalCount);
      var elRegistered = el('stat-cameras-registered');
      var elSlots = el('stat-cameras-capacity');
      var elOnline = el('stat-cameras-online');
      var elStreaming = el('stat-cameras-streaming');
      var elPlanSub = el('stat-cameras-plan-sub');

      if (elRegistered) elRegistered.textContent = String(summary.registeredCount);
      if (elSlots) elSlots.textContent = summary.capacityText;
      if (elOnline) elOnline.textContent = String(summary.onlineCount);
      if (elStreaming) elStreaming.textContent = String(summary.streamingCount);
      if (elPlanSub) {
        elPlanSub.textContent = summary.planLabel + (summary.liveStreamingEnabled ? ' | Live Enabled' : ' | No Live Quota');
      }

      var entitlementBanner = el('camera-entitlement-banner');
      var entitlementTitle = el('camera-entitlement-title');
      var entitlementDesc = el('camera-entitlement-desc');
      if (entitlementBanner) {
        if (!summary.liveStreamingEnabled || summary.maxCameras <= 0) {
          entitlementBanner.hidden = false;
          if (entitlementTitle) {
            entitlementTitle.textContent = summary.maxCameras <= 0
              ? 'Camera Quota Not Included on Current Plan (' + summary.planLabel + ')'
              : 'Live Streaming Not Active on Current Plan';
          }
          if (entitlementDesc) {
            entitlementDesc.textContent = 'Your storage account remains unaffected. Upgrade to an eligible camera plan to add cameras or unlock live WebRTC playback.';
          }
        } else if (!summary.canRegisterMore) {
          entitlementBanner.hidden = false;
          if (entitlementTitle) {
            entitlementTitle.textContent = 'Camera Slot Limit Reached (' + summary.capacityText + ')';
          }
          if (entitlementDesc) {
            entitlementDesc.textContent = 'Remove an existing camera or upgrade your plan before registering another device.';
          }
        } else {
          entitlementBanner.hidden = true;
        }
      }

      var btnOpenRegister = el('btn-open-register-modal');
      if (btnOpenRegister) {
        btnOpenRegister.disabled = !summary.canRegisterMore;
        btnOpenRegister.title = summary.canRegisterMore
          ? 'Register a new camera entry (' + summary.slotsRemaining + ' slots remaining)'
          : 'Camera capacity limit reached (' + summary.capacityText + ')';
      }

      updateMonitoringBar(summary);
    }

    function renderFilterCounts() {
      var buttons = doc ? doc.querySelectorAll('[data-camera-filter]') : [];
      for (var i = 0; i < buttons.length; i += 1) {
        var btn = buttons[i];
        var filterKey = (btn.getAttribute('data-camera-filter') || 'ALL').toUpperCase();
        var active = filterKey === state.filterStatus;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
    }

    function closeAllCardMenus() {
      state.openMenuCameraId = null;
      if (!doc) return;
      var menus = doc.querySelectorAll('.camera-menu-dropdown');
      for (var i = 0; i < menus.length; i += 1) {
        menus[i].hidden = true;
      }
      var triggers = doc.querySelectorAll('.camera-menu-trigger');
      for (var j = 0; j < triggers.length; j += 1) {
        triggers[j].setAttribute('aria-expanded', 'false');
      }
    }

    function buildCameraCardHtml(camera) {
      var overview = deriveCameraOverviewInfo(camera, state.entitlements, {
        activeCameraId: state.activeCameraId,
        snapshot: state.receiverSnapshot,
        errorCode: state.liveErrorCode,
        errorMessage: state.liveErrorMessage
      });
      var truth = overview.truth;
      var mon = deriveCameraMonitoringSummary(camera, {
        activeCameraId: state.activeCameraId,
        snapshot: state.receiverSnapshot,
        errorCode: state.liveErrorCode,
        errorMessage: state.liveErrorMessage
      });
      var cmdState = deriveCameraCommandState(camera, state.entitlements, state.commandUiByCameraId[camera.id]);
      var canView = canAttemptLiveView(camera, state.entitlements, Boolean(state.actionInFlight[camera.id]));
      var inFlight = Boolean(state.actionInFlight[camera.id]);
      var deviceName = overview.deviceName;
      var resolution = camera.resolution || '720p';
      var fps = typeof camera.fps === 'number' ? camera.fps + ' fps' : '15 fps';
      var lens = camera.lensFacing === 'FRONT' ? 'Front Lens' : 'Back Lens';
      var pendingCmd = extractPendingCommandLabel(camera.pendingCommand);
      var devStatus = String(camera.status || 'OFFLINE').toUpperCase();
      var startStopAction = cmdState.primaryAction === 'STOP' || (!cmdState.canStart && cmdState.canStop)
        ? 'stop-camera'
        : 'start-camera';
      var startStopLabel = cmdState.canRetry && cmdState.retryAction
        ? (cmdState.retryAction === 'STOP' ? 'Retry Stop Command' : 'Retry Start Command')
        : (startStopAction === 'stop-camera' ? 'Stop Camera' : 'Start Camera');
      var cmdDisabled = startStopAction === 'stop-camera' ? !cmdState.canStop : !cmdState.canStart;
      var cmdDisabledAttr = cmdDisabled ? ' disabled title="' + escapeHtml(cmdState.detail) + '"' : '';
      var cmdToneClass = cmdState.badgeClass === 'camera-state-badge--live'
        ? 'camera-truth-value--live'
        : (cmdState.badgeClass === 'camera-state-badge--danger' ? 'camera-truth-value--danger' : (cmdState.badgeClass === 'camera-state-badge--warn' ? 'camera-truth-value--warn' : ''));
      var playbackToneClass = truth.playbackDimension.isLiveRendered
        ? 'camera-truth-value--live'
        : (truth.playbackDimension.isFailed ? 'camera-truth-value--danger' : (truth.playbackDimension.isRecovering ? 'camera-truth-value--warn' : ''));
      var deviceToneClass = truth.deviceDimension.pillClass === 'status-online' || truth.deviceDimension.pillClass === 'status-streaming-control'
        ? 'camera-truth-value--live'
        : (truth.deviceDimension.pillClass === 'status-warning' ? 'camera-truth-value--warn' : '');
      var hbToneClass = mon.heartbeatFreshness.code === 'FRESH'
        ? 'camera-truth-value--live'
        : (mon.heartbeatFreshness.code === 'STALE' ? 'camera-truth-value--warn' : '');
      var sigToneClass = truth.signalingDimension.tone === 'live'
        ? 'camera-truth-value--live'
        : (truth.signalingDimension.tone === 'danger' ? 'camera-truth-value--danger' : (truth.signalingDimension.tone === 'warn' ? 'camera-truth-value--warn' : ''));
      var transToneClass = truth.transportDimension.tone === 'live'
        ? 'camera-truth-value--live'
        : (truth.transportDimension.tone === 'danger' ? 'camera-truth-value--danger' : (truth.transportDimension.tone === 'warn' ? 'camera-truth-value--warn' : ''));

      var contextNote = '';
      if (overview.isDeviceRevoked) {
        contextNote = '<div class="camera-context-note camera-context-note--warn">Bound Android host credential is revoked. Re-enroll the phone or bind an active eligible Android host before streaming.</div>';
      } else if (!camera.deviceId) {
        contextNote = '<div class="camera-context-note camera-context-note--warn">Pair an Android host device with a one-time challenge token before this camera can stream.</div>';
      } else if (pendingCmd) {
        contextNote = '<div class="camera-context-note">Control command queued: ' + escapeHtml(pendingCmd) + '. Requires ZdexCloud Android app open in foreground to execute.</div>';
      } else if (camera.isHeartbeatStale) {
        contextNote = '<div class="camera-context-note camera-context-note--warn">Camera heartbeat is stale. Confirm Camera Mode is running on your Android phone.</div>';
      }

      var primaryCtaLabel = truth.playbackDimension.isLiveRendered
        ? 'Viewing Live Video'
        : (inFlight ? 'Working...' : 'View Live Stream');

      var viewDisabledAttr = (!canView.allowed && !truth.playbackDimension.isLiveRendered) ? ' disabled title="' + escapeHtml(canView.message) + '"' : '';
      var detailHrefAttr = overview.detailHref ? ' href="' + escapeHtml(overview.detailHref) + '"' : '';
      var selectedCardClass = state.selectedFocusCameraId && state.selectedFocusCameraId === camera.id
        ? ' camera-card--selected'
        : '';
      var topology = summarizeMultiCameraTopology(state.cameras);
      var sharedCount = camera.deviceId ? (topology.deviceShareCounts[camera.deviceId] || 1) : 0;
      var sharedHostHtml = sharedCount > 1
        ? '<div class="camera-shared-host-note">Shares Android host (' + escapeHtml(maskSafeRef(camera.deviceId)) + ') with ' + String(sharedCount - 1) + ' other camera(s)</div>'
        : (camera.deviceId ? '<div class="camera-shared-host-note">Host Ref: ' + escapeHtml(maskSafeRef(camera.deviceId)) + '</div>' : '');

      return (
        '<article class="camera-card' + selectedCardClass + '" data-camera-card-id="' + escapeHtml(camera.id) + '">' +
          '<div>' +
            '<div class="camera-card-header">' +
              '<div class="camera-card-identity">' +
                '<div class="camera-card-icon-wrap" aria-hidden="true">' +
                  '<svg class="icon icon-md" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
                    '<path d="M23 7l-7 5 7 5V7z"></path>' +
                    '<rect x="1" y="5" width="15" height="14" rx="2" ry="2"></rect>' +
                  '</svg>' +
                '</div>' +
                '<div>' +
                  '<h3 class="camera-card-title">' + escapeHtml(overview.cameraName) + '</h3>' +
                  '<div class="camera-card-device-meta">' +
                    '<span class="camera-card-device-name">' + escapeHtml(deviceName) + (overview.deviceSubLabel ? ' (' + escapeHtml(overview.deviceSubLabel) + ')' : '') + '</span>' +
                    sharedHostHtml +
                  '</div>' +
                '</div>' +
              '</div>' +
              '<div class="camera-card-header-actions">' +
                '<span class="camera-status-pill ' + escapeHtml(truth.playbackDimension.isLiveRendered ? truth.playbackDimension.pillClass : truth.deviceDimension.pillClass) + '">' +
                  '<span class="status-dot"></span>' +
                  '<span>' + escapeHtml(truth.playbackDimension.isLiveRendered ? truth.playbackDimension.label : truth.deviceDimension.label) + '</span>' +
                '</span>' +
                '<div class="camera-menu-wrap">' +
                  '<button type="button" class="camera-menu-trigger" data-action="toggle-menu" data-camera-id="' + escapeHtml(camera.id) + '" aria-haspopup="true" aria-expanded="false" aria-label="Camera actions">' +
                    '<svg class="icon icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="1"></circle><circle cx="12" cy="5" r="1"></circle><circle cx="12" cy="19" r="1"></circle></svg>' +
                  '</button>' +
                  '<div class="camera-menu-dropdown" data-menu-camera-id="' + escapeHtml(camera.id) + '" hidden>' +
                    '<a class="camera-menu-item"' + detailHrefAttr + ' data-camera-detail-link="true" data-camera-id="' + escapeHtml(camera.id) + '">Camera Details</a>' +
                    '<button type="button" class="camera-menu-item" data-action="open-settings" data-camera-id="' + escapeHtml(camera.id) + '">Stream Settings</button>' +
                    '<button type="button" class="camera-menu-item" data-action="open-pairing" data-camera-id="' + escapeHtml(camera.id) + '">Pairing &amp; Host Binding</button>' +
                    '<button type="button" class="camera-menu-item" data-action="' + escapeHtml(startStopAction) + '" data-camera-id="' + escapeHtml(camera.id) + '"' + cmdDisabledAttr + '>' + escapeHtml(startStopLabel) + '</button>' +
                    '<div class="camera-menu-divider"></div>' +
                    '<button type="button" class="camera-menu-item camera-menu-item--danger" data-action="open-delete" data-camera-id="' + escapeHtml(camera.id) + '">Unregister Camera</button>' +
                  '</div>' +
                '</div>' +
              '</div>' +
            '</div>' +

            '<div class="camera-card-meta-row">' +
              '<span class="camera-id-mono" title="' + escapeHtml(String(camera.id || '')) + '">ID: ' + escapeHtml(overview.shortCameraId) + '</span>' +
              '<span class="camera-state-badge ' + escapeHtml(overview.availabilityBadgeClass) + '">' + escapeHtml(overview.availabilityLabel) + '</span>' +
            '</div>' +

            '<div class="camera-specs-pills">' +
              '<span class="camera-spec-chip">' + escapeHtml(resolution) + '</span>' +
              '<span class="camera-spec-chip">' + escapeHtml(fps) + '</span>' +
              '<span class="camera-spec-chip">' + escapeHtml(lens) + '</span>' +
              '<span class="camera-spec-chip">H.264 Video Only</span>' +
            '</div>' +

            '<div class="camera-truth-panel">' +
              '<div class="camera-truth-row">' +
                '<span class="camera-truth-label">Registration</span>' +
                '<span class="camera-truth-value">' + escapeHtml(overview.registrationLabel) + '</span>' +
              '</div>' +
              '<div class="camera-truth-row">' +
                '<span class="camera-truth-label">Device Connectivity</span>' +
                '<span class="camera-truth-value ' + escapeHtml(deviceToneClass) + '">' + escapeHtml(mon.deviceConnectivity.label) + '</span>' +
              '</div>' +
              '<div class="camera-truth-row">' +
                '<span class="camera-truth-label">Lifecycle State</span>' +
                '<span class="camera-truth-value ' + escapeHtml(deviceToneClass) + '">' + escapeHtml(overview.lifecycleLabel) + '</span>' +
              '</div>' +
              '<div class="camera-truth-row">' +
                '<span class="camera-truth-label">Command State</span>' +
                '<span class="camera-truth-value ' + escapeHtml(cmdToneClass) + '" title="' + escapeHtml(cmdState.detail) + '">' + escapeHtml(cmdState.label) + '</span>' +
              '</div>' +
              '<div class="camera-truth-row">' +
                '<span class="camera-truth-label">Heartbeat Freshness</span>' +
                '<span class="camera-truth-value ' + escapeHtml(hbToneClass) + '">' + escapeHtml(mon.heartbeatFreshness.label) + '</span>' +
              '</div>' +
              '<div class="camera-truth-row">' +
                '<span class="camera-truth-label">Last Contact</span>' +
                '<span class="camera-truth-value">' + escapeHtml(mon.lastContactText) + '</span>' +
              '</div>' +
              '<div class="camera-truth-row">' +
                '<span class="camera-truth-label">Signaling</span>' +
                '<span class="camera-truth-value ' + escapeHtml(sigToneClass) + '">' + escapeHtml(truth.signalingDimension.label) + '</span>' +
              '</div>' +
              '<div class="camera-truth-row">' +
                '<span class="camera-truth-label">Transport Path</span>' +
                '<span class="camera-truth-value ' + escapeHtml(transToneClass) + '">' + escapeHtml(truth.transportDimension.label) + '</span>' +
              '</div>' +
              '<div class="camera-truth-row">' +
                '<span class="camera-truth-label">Browser Playback</span>' +
                '<span class="camera-truth-value ' + escapeHtml(playbackToneClass) + '">' + escapeHtml(truth.playbackDimension.label) + '</span>' +
              '</div>' +
            '</div>' +
            contextNote +
          '</div>' +

          '<div class="camera-card-actions">' +
            '<button type="button" class="btn btn-primary btn-sm camera-card-cta" data-action="view-live" data-camera-id="' + escapeHtml(camera.id) + '"' + viewDisabledAttr + '>' +
              escapeHtml(primaryCtaLabel) +
            '</button>' +
            '<button type="button" class="btn btn-secondary btn-sm camera-btn-icon-min" data-action="' + escapeHtml(startStopAction) + '" data-camera-id="' + escapeHtml(camera.id) + '"' + cmdDisabledAttr + '>' +
              escapeHtml(startStopLabel) +
            '</button>' +
            '<a class="btn btn-secondary btn-sm camera-btn-icon-min"' + detailHrefAttr + ' data-camera-detail-link="true" data-camera-id="' + escapeHtml(camera.id) + '" aria-label="Open camera detail page">' +
              'Details' +
            '</a>' +
            '<button type="button" class="btn btn-secondary btn-sm camera-btn-icon-min" data-action="open-settings" data-camera-id="' + escapeHtml(camera.id) + '" aria-label="Configure camera">' +
              'Settings' +
            '</button>' +
          '</div>' +
        '</article>'
      );
    }

    function renderCameraPaginationBar() {
      var bar = el('camera-inventory-pagination');
      if (!bar) return;
      var total = typeof state.totalCount === 'number' ? Math.max(state.totalCount, state.cameras.length) : state.cameras.length;
      var showBar = total > state.cameras.length || state.cameraPage > 1 || state.cameraHasMore;
      bar.hidden = !showBar;
      var sumEl = el('camera-inventory-summary-text');
      var indEl = el('cameras-page-indicator');
      var prevBtn = el('btn-cameras-prev');
      var nextBtn = el('btn-cameras-next');
      if (sumEl) {
        sumEl.textContent = 'Showing ' + state.cameras.length + ' of ' + total + ' registered camera(s)';
      }
      if (indEl) {
        indEl.textContent = 'Page ' + String(state.cameraPage || 1);
      }
      if (prevBtn) {
        prevBtn.disabled = state.loading || (state.cameraPage || 1) <= 1;
      }
      if (nextBtn) {
        nextBtn.disabled = state.loading || !state.cameraHasMore;
      }
    }

    function renderGrid() {
      var grid = el('camera-grid');
      if (!grid) return;

      updateSummaryCards();
      renderFilterCounts();
      renderCameraPaginationBar();

      if (state.loading) {
        grid.innerHTML =
          '<div class="camera-empty-card">' +
            '<p class="camera-callout-title">Loading your registered cameras...</p>' +
            '<p class="camera-callout-desc">Fetching camera inventory and account entitlements from the control plane.</p>' +
          '</div>';
        return;
      }

      if (state.cameraLoadError && state.cameras.length === 0) {
        grid.innerHTML =
          '<div class="camera-error-card">' +
            '<h3 class="camera-callout-title" style="color: #991B1B;">Unable to Load Camera Overview</h3>' +
            '<p class="camera-callout-desc" style="color: #7F1D1D; max-width: 480px;">' + escapeHtml(state.cameraLoadError) + '</p>' +
            '<button type="button" class="btn btn-secondary btn-sm" data-action="retry-cameras">Retry Loading Cameras</button>' +
          '</div>';
        return;
      }

      var filtered = filterCamerasList(state.cameras, state.filterStatus, state.searchQuery, state.filterDevice);
      var summary = computeDashboardSummary(state.cameras, state.entitlements, state.totalCount);

      if (state.cameras.length === 0) {
        var registerCta = summary.canRegisterMore
          ? '<button type="button" class="btn btn-primary" data-action="open-register">Register First Camera</button>'
          : '<a href="subscription.html" class="btn btn-primary">Review Subscription Plan</a>';
        grid.innerHTML =
          '<div class="camera-empty-card">' +
            '<h3 class="camera-callout-title">No Cameras Registered Yet</h3>' +
            '<p class="camera-callout-desc" style="max-width: 480px; margin: 8px 0 20px;">' +
              'Register an Android device camera entry here, generate a one-time pairing challenge, and open Camera Mode in the ZdexCloud Android app to begin live P2P or TURN-relayed video viewing.' +
            '</p>' +
            '<div style="display: flex; gap: 10px; flex-wrap: wrap; justify-content: center;">' +
              registerCta +
              '<button type="button" class="btn btn-secondary" data-action="open-onboarding">Open Setup Guide</button>' +
            '</div>' +
          '</div>';
        return;
      }

      var errorStripHtml = state.cameraLoadError
        ? '<div class="camera-error-box" style="grid-column: 1 / -1;">' +
            '<span>Could not refresh latest camera overview: ' + escapeHtml(state.cameraLoadError) + '</span>' +
            '<button type="button" class="btn btn-secondary btn-sm" data-action="retry-cameras">Retry</button>' +
          '</div>'
        : '';

      if (filtered.length === 0) {
        grid.innerHTML =
          errorStripHtml +
          '<div class="camera-empty-card">' +
            '<h3 class="camera-callout-title">No Cameras Match Current Filter</h3>' +
            '<p class="camera-callout-desc" style="margin: 8px 0 16px;">Clear your search term or reset the status filter to inspect all registered cameras.</p>' +
            '<button type="button" class="btn btn-secondary" data-action="reset-filters">Show All Cameras</button>' +
          '</div>';
        return;
      }

      var focusCam = state.selectedFocusCameraId ? findCameraById(state.selectedFocusCameraId) : null;
      var focusBannerHtml = focusCam
        ? '<div class="camera-focus-banner">' +
            '<span>Selected camera: <strong>' + escapeHtml(focusCam.cameraName || 'Camera') + '</strong>. Click View Live Stream on its card when ready to start playback.</span>' +
            '<button type="button" class="btn btn-primary btn-sm" data-action="view-live" data-camera-id="' + escapeHtml(focusCam.id) + '">View Live Stream</button>' +
          '</div>'
        : '';

      var cardsHtml = focusBannerHtml + errorStripHtml + filtered.map(buildCameraCardHtml).join('');
      if (summary.canRegisterMore) {
        cardsHtml +=
          '<div class="camera-add-card">' +
            '<h3 class="camera-callout-title">Add Another Camera</h3>' +
            '<p class="camera-callout-desc" style="margin: 6px 0 16px;">' + escapeHtml(summary.slotsRemaining + ' of ' + summary.maxCameras + ' plan slots available.') + '</p>' +
            '<button type="button" class="btn btn-secondary" data-action="open-register">Register Camera</button>' +
          '</div>';
      }

      grid.innerHTML = cardsHtml;
    }

    function updatePlayerModalUi() {
      var modal = el('camera-player-modal');
      if (!modal || modal.hidden) return;
      var targetCamId = state.activeCameraId || state.lastViewedCameraId;
      var camera = findCameraById(targetCamId);
      if (!camera) return;

      var truth = deriveTruthfulViewerState(camera, {
        activeCameraId: state.activeCameraId,
        snapshot: state.receiverSnapshot,
        playerEnded: state.playerEnded,
        errorCode: state.liveErrorCode,
        errorMessage: state.liveErrorMessage
      });
      var statsSummary = formatMediaStatsSummary(state.mediaStats, truth.transportDimension.code);
      var milestones = state.receiverSnapshot && state.receiverSnapshot.milestones
        ? state.receiverSnapshot.milestones
        : {};

      var titleEl = el('player-modal-camera-name');
      var subEl = el('player-modal-camera-meta');
      var pillEl = el('player-modal-live-pill');
      var overlayEl = el('player-viewport-overlay');
      var overlayTitle = el('player-overlay-title');
      var overlayDesc = el('player-overlay-desc');
      var btnStartView = el('btn-player-start');
      var btnStopView = el('btn-player-stop');
      var btnPlayUnblock = el('btn-player-unblock-play');
      var btnRetryView = el('btn-player-retry');
      var btnIceRestart = el('btn-player-reconnect');

      if (titleEl) titleEl.textContent = camera.cameraName || 'Camera Feed';
      if (subEl) {
        subEl.textContent = (camera.resolution || '720p') + ' | ' +
          (camera.fps || 15) + ' fps | ' +
          (camera.lensFacing === 'FRONT' ? 'Front Lens' : 'Back Lens') +
          ' | H.264 Video Only';
      }
      if (pillEl) {
        pillEl.className = 'camera-status-pill ' + truth.playbackDimension.pillClass;
        pillEl.textContent = truth.playbackDimension.label;
      }

      if (overlayEl) {
        overlayEl.hidden = truth.playbackDimension.isLiveRendered;
      }
      if (overlayTitle) overlayTitle.textContent = truth.playbackDimension.headline;
      if (overlayDesc) overlayDesc.textContent = truth.playbackDimension.description;
      if (btnPlayUnblock) btnPlayUnblock.hidden = !truth.playbackDimension.canRetryPlay;
      if (btnRetryView) btnRetryView.hidden = !truth.playbackDimension.isFailed;
      if (btnStartView) {
        var showStart = Boolean(truth.playbackDimension.isEnded || truth.playbackDimension.playerState === PLAYER_STATES.IDLE);
        btnStartView.hidden = !showStart;
        btnStartView.disabled = !showStart;
      }
      if (btnStopView) {
        var canStop = Boolean(
          state.activeReceiver ||
          truth.playbackDimension.playerState === PLAYER_STATES.PREPARING ||
          truth.playbackDimension.playerState === PLAYER_STATES.CONNECTING ||
          truth.playbackDimension.playerState === PLAYER_STATES.WAITING_FOR_VIDEO ||
          truth.playbackDimension.playerState === PLAYER_STATES.LIVE ||
          truth.playbackDimension.playerState === PLAYER_STATES.RECONNECTING
        );
        btnStopView.disabled = !canStop;
      }
      if (btnIceRestart) {
        btnIceRestart.disabled = !state.activeReceiver || truth.playbackDimension.isConnecting || truth.playbackDimension.isEnded || truth.playbackDimension.isFailed;
      }

      // 4-Dimension Telemetry Rows
      var d1 = el('player-truth-device');
      var d2 = el('player-truth-signaling');
      var d3 = el('player-truth-transport');
      var d4 = el('player-truth-encryption');
      var d5 = el('player-truth-playback');
      if (d1) d1.textContent = truth.deviceDimension.label;
      if (d2) d2.textContent = truth.signalingDimension.label;
      if (d3) d3.textContent = truth.transportDimension.label;
      if (d4) d4.textContent = truth.transportDimension.encryptionLabel;
      if (d5) d5.textContent = truth.playbackDimension.label;

      // Media Stats Tiles
      var sBitrate = el('stat-media-bitrate');
      var sFps = el('stat-media-fps');
      var sRes = el('stat-media-resolution');
      var sLoss = el('stat-media-loss');
      var sJitter = el('stat-media-jitter');
      var sFrames = el('stat-media-frames');
      if (sBitrate) sBitrate.textContent = statsSummary.bitrateText;
      if (sFps) sFps.textContent = statsSummary.fpsText;
      if (sRes) sRes.textContent = statsSummary.resolutionText;
      if (sLoss) sLoss.textContent = statsSummary.packetsLostText;
      if (sJitter) sJitter.textContent = statsSummary.jitterText;
      if (sFrames) sFrames.textContent = statsSummary.framesDecodedText;

      // Handshake Milestones
      var milestoneMap = {
        'ms-auth': Boolean(milestones.authorizationObtained),
        'ms-sig': Boolean(milestones.signalingAuthenticated),
        'ms-sdp': Boolean(milestones.sdpNegotiationCompleted),
        'ms-ice': Boolean(milestones.iceConnectedOrCompleted || milestones.iceConnected),
        'ms-track': Boolean(milestones.remoteTrackReceived || milestones.remoteVideoTrackReceived),
        'ms-frames': Boolean(milestones.remoteFramesRendered)
      };
      Object.keys(milestoneMap).forEach(function (id) {
        var badge = el(id);
        if (!badge) return;
        var done = milestoneMap[id];
        badge.classList.toggle('is-done', done);
        badge.textContent = done ? 'Verified' : 'Pending';
      });
    }

    function stopStatsPolling() {
      if (state.statsTimer) {
        clearInterval(state.statsTimer);
        state.statsTimer = null;
      }
    }

    function startStatsPolling() {
      stopStatsPolling();
      state.statsTimer = setInterval(function () {
        if (!state.activeReceiver || !state.activeCameraId || state.playerEnded) return;
        Promise.resolve(state.activeReceiver.getMediaStats())
          .then(function (stats) {
            if (!state.activeReceiver || state.playerEnded) return;
            state.mediaStats = stats || null;
            updatePlayerModalUi();
          })
          .catch(function () {});
      }, STATS_POLL_INTERVAL_MS);
    }

    function abortPreFlight() {
      if (state.preFlightAbortController && typeof state.preFlightAbortController.abort === 'function') {
        try { state.preFlightAbortController.abort(); } catch (_) {}
      }
      state.preFlightAbortController = null;
    }

    async function stopActiveStream(reason, opts) {
      var o = opts || {};
      if (!o.skipGenBump) {
        state.liveViewerOpGen += 1;
      }
      abortPreFlight();
      stopStatsPolling();

      var mounted = state.activeMount;
      var receiver = state.activeReceiver;
      var previousCameraId = state.activeCameraId || state.lastViewedCameraId;
      state.activeMount = null;
      state.activeReceiver = null;
      state.mediaStats = null;
      state.liveErrorCode = null;
      state.liveErrorMessage = '';

      if (o.markEnded && previousCameraId) {
        state.lastViewedCameraId = previousCameraId;
        state.activeCameraId = previousCameraId;
        state.playerEnded = true;
        state.receiverSnapshot = {
          cameraId: previousCameraId,
          stage: 'CLOSED',
          transportPath: 'UNKNOWN',
          isStreamingRendered: false,
          milestones: {}
        };
      } else {
        state.activeCameraId = null;
        state.playerEnded = false;
        state.receiverSnapshot = null;
      }

      var videoEl = el('camera-player-video');
      if (videoEl) {
        try {
          videoEl.pause();
        } catch (_) {}
        videoEl.srcObject = null;
      }

      if (receiver && typeof receiver.stop === 'function') {
        try {
          var stopResult = await receiver.stop(reason || 'viewer_stopped');
          if (
            stopResult &&
            stopResult.sessionIdToRevoke &&
            !stopResult.terminatedOverSignaling &&
            cameraApi &&
            typeof cameraApi.revokeViewingSession === 'function' &&
            previousCameraId
          ) {
            cameraApi.revokeViewingSession(previousCameraId, stopResult.sessionIdToRevoke, reason || 'viewer_aborted')
              .catch(function () {});
          }
        } catch (_) {}
      }

      if (mounted && typeof mounted.unmount === 'function') {
        try {
          mounted.unmount();
        } catch (_) {}
      }

      if (o.markEnded) {
        updatePlayerModalUi();
        renderGrid();
      }
    }

    async function closePlayerModal(reason) {
      var modal = el('camera-player-modal');
      if (modal) modal.hidden = true;
      await stopActiveStream(reason || 'viewer_closed_modal');
      renderGrid();
    }

    function buildReceiverOptions(targetCameraId, opGen) {
      var requestApi = typeof d.requestApi === 'function'
        ? d.requestApi
        : ((win && typeof win.requestApi === 'function')
          ? win.requestApi
          : (authService && typeof authService.apiRequest === 'function'
            ? function (ep, method, body, reqOpts) { return authService.apiRequest(ep, method, body, reqOpts); }
            : null));

      var ensureAuth = typeof d.ensureAuthSession === 'function'
        ? d.ensureAuthSession
        : (authService && typeof authService.initSession === 'function'
          ? function () { return authService.initSession(); }
          : null);

      var receiverOpts = {
        getApiBaseUrl: typeof d.getApiBaseUrl === 'function'
          ? d.getApiBaseUrl
          : function () {
            if (win && win.API_BASE_URL) return win.API_BASE_URL;
            if (win && win.ZdexConfig && win.ZdexConfig.API_BASE_URL) return win.ZdexConfig.API_BASE_URL;
            var host = win && win.location && win.location.hostname ? win.location.hostname : '';
            if (host === 'localhost' || host === '127.0.0.1') {
              return 'http://localhost:4000/api/v1';
            }
            return 'https://api.zdexcloud.com/api/v1';
          },
        onOrphanedSessionCreated: function (orphanCamId, orphanSessionId) {
          if (cameraApi && typeof cameraApi.revokeViewingSession === 'function' && orphanCamId && orphanSessionId) {
            cameraApi.revokeViewingSession(orphanCamId, orphanSessionId, 'viewer_aborted_during_setup').catch(function () {});
          }
        },
        onStateChange: function (snapshot) {
          if (state.disposed || opGen !== state.liveViewerOpGen || state.activeCameraId !== targetCameraId) {
            return;
          }
          state.receiverSnapshot = snapshot;
          if (snapshot && snapshot.lastErrorCode) {
            state.liveErrorCode = snapshot.lastErrorCode;
            state.liveErrorMessage = snapshot.lastErrorMessage || '';
          }
          if (snapshot && snapshot.stage === 'CLOSED') {
            state.playerEnded = true;
            state.lastViewedCameraId = targetCameraId;
            stopStatsPolling();
          }
          updatePlayerModalUi();
          renderGrid();
        }
      };
      if (requestApi) receiverOpts.requestApi = requestApi;
      if (ensureAuth) receiverOpts.ensureAuthSession = ensureAuth;
      if (typeof d.webSocketFactory === 'function') receiverOpts.webSocketFactory = d.webSocketFactory;
      if (typeof d.peerConnectionFactory === 'function') receiverOpts.peerConnectionFactory = d.peerConnectionFactory;
      return receiverOpts;
    }

    function createMountedReceiver(cameraId, videoEl, opGen) {
      var receiverOpts = buildReceiverOptions(cameraId, opGen);
      if (mountHelper && typeof mountHelper.mountMinimalCameraReceiver === 'function') {
        var mounted = mountHelper.mountMinimalCameraReceiver({
          cameraId: cameraId,
          videoElement: videoEl,
          playbackButton: el('btn-player-unblock-play'),
          receiverOptions: receiverOpts
        });
        return {
          mounted: mounted,
          receiver: mounted && mounted.receiver ? mounted.receiver : null
        };
      }

      if (!receiverNamespace || typeof receiverNamespace.CameraWebRtcReceiver !== 'function') {
        return null;
      }
      var receiver = new receiverNamespace.CameraWebRtcReceiver(receiverOpts);
      receiver.attachVideoElement(videoEl);
      return { mounted: null, receiver: receiver };
    }

    function applyPreFlightFailure(cameraId, errorCode, errorMessage) {
      state.activeCameraId = cameraId;
      state.lastViewedCameraId = cameraId;
      state.playerEnded = false;
      state.liveErrorCode = errorCode || 'NETWORK_ERROR';
      state.liveErrorMessage = errorMessage || '';
      state.receiverSnapshot = {
        cameraId: cameraId,
        stage: 'FAILED',
        transportPath: 'UNKNOWN',
        isStreamingRendered: false,
        milestones: {},
        lastErrorCode: state.liveErrorCode,
        lastErrorMessage: state.liveErrorMessage
      };
      updatePlayerModalUi();
      renderGrid();
    }

    async function openLiveViewer(cameraId) {
      var camera = findCameraById(cameraId);
      var gate = canAttemptLiveView(camera, state.entitlements, Boolean(state.actionInFlight[cameraId]));
      if (!gate.allowed) {
        showToast(gate.message, 'error');
        return;
      }

      state.liveViewerOpGen += 1;
      var myOpGen = state.liveViewerOpGen;

      await stopActiveStream('switch_camera', { skipGenBump: true });
      if (state.disposed || myOpGen !== state.liveViewerOpGen) return;

      var modal = el('camera-player-modal');
      var videoEl = el('camera-player-video');
      if (!modal || !videoEl) return;

      state.activeCameraId = cameraId;
      state.lastViewedCameraId = cameraId;
      state.playerEnded = false;
      state.mediaStats = null;
      state.liveErrorCode = null;
      state.liveErrorMessage = '';
      state.receiverSnapshot = {
        cameraId: cameraId,
        stage: 'PREPARING',
        transportPath: 'UNKNOWN',
        isStreamingRendered: false,
        milestones: {}
      };
      modal.hidden = false;
      updatePlayerModalUi();
      renderGrid();

      if (!d.mountHelper && !d.peerConnectionFactory && !d.webSocketFactory && receiverNamespace && typeof receiverNamespace.checkBrowserMediaSupport === 'function') {
        var cap = receiverNamespace.checkBrowserMediaSupport();
        if (!cap.supported) {
          applyPreFlightFailure(cameraId, cap.errorCode, cap.errorMessage);
          return;
        }
      }

      // Live control-plane pre-flight verification before requesting viewing tokens or TURN secrets
      if (cameraApi && typeof cameraApi.getCameraDetails === 'function' && typeof cameraApi.getCameraStatus === 'function') {
        var preAbort = typeof AbortController === 'function' ? new AbortController() : null;
        state.preFlightAbortController = preAbort;
        var sigOpt = preAbort ? { signal: preAbort.signal } : {};
        var sigPromise = typeof cameraApi.getCameraSignalingState === 'function'
          ? cameraApi.getCameraSignalingState(cameraId, sigOpt)
          : Promise.resolve(null);

        var preResults = await Promise.all([
          cameraApi.getCameraDetails(cameraId, sigOpt),
          cameraApi.getCameraStatus(cameraId, sigOpt),
          sigPromise
        ]);

        if (state.disposed || myOpGen !== state.liveViewerOpGen || state.activeCameraId !== cameraId) {
          return;
        }
        state.preFlightAbortController = null;

        var detRes = preResults[0];
        var stRes = preResults[1];
        var sgRes = preResults[2];

        if (detRes && detRes.aborted) return;

        if (!detRes || !detRes.ok || !detRes.data || !detRes.data.success || !detRes.data.data || !detRes.data.data.camera) {
          var detErr = cameraApi.normalizeCameraError(detRes);
          if ((detRes && detRes.status === 401) || detErr.code === 'UNAUTHORIZED') {
            await closePlayerModal('auth_expired');
            if (authService && typeof authService.handleSessionExpired === 'function' && !d.skipAuthRedirect) {
              authService.handleSessionExpired(detErr.message);
            }
            return;
          }
          applyPreFlightFailure(cameraId, (detRes && detRes.status === 404) ? 'CAMERA_NOT_FOUND' : detErr.code, detErr.message);
          return;
        }

        if (stRes && !stRes.ok && !stRes.aborted) {
          var stErr = cameraApi.normalizeCameraError(stRes);
          if (stRes.status === 401 || stErr.code === 'UNAUTHORIZED') {
            await closePlayerModal('auth_expired');
            if (authService && typeof authService.handleSessionExpired === 'function' && !d.skipAuthRedirect) {
              authService.handleSessionExpired(stErr.message);
            }
            return;
          }
          if (stRes.status === 404 || stRes.status === 403) {
            applyPreFlightFailure(cameraId, stRes.status === 404 ? 'CAMERA_NOT_FOUND' : 'FORBIDDEN', stErr.message);
            return;
          }
        }

        var freshCam = detRes.data.data.camera;
        if (stRes && stRes.ok && stRes.data && stRes.data.data) {
          freshCam = Object.assign({}, freshCam, {
            status: stRes.data.data.status || freshCam.status,
            isHeartbeatStale: stRes.data.data.isHeartbeatStale !== undefined
              ? stRes.data.data.isHeartbeatStale
              : freshCam.isHeartbeatStale
          });
        }
        for (var idx = 0; idx < state.cameras.length; idx += 1) {
          if (state.cameras[idx] && state.cameras[idx].id === cameraId) {
            state.cameras[idx] = freshCam;
            break;
          }
        }

        var freshEnt = freshCam.entitlements || state.entitlements;
        var freshGate = canAttemptLiveView(freshCam, freshEnt, false);
        if (!freshGate.allowed) {
          applyPreFlightFailure(cameraId, freshGate.reasonCode || 'CAMERA_OFFLINE', freshGate.message);
          return;
        }

        if (sgRes && sgRes.ok && sgRes.data && sgRes.data.data && sgRes.data.data.signaling) {
          if (sgRes.data.data.signaling.cameraConnected === false) {
            applyPreFlightFailure(cameraId, 'CAMERA_SIGNALING_OFFLINE', mapErrorMessage('CAMERA_SIGNALING_OFFLINE'));
            return;
          }
        }
      }

      var created = createMountedReceiver(cameraId, videoEl, myOpGen);
      if (!created || !created.receiver) {
        applyPreFlightFailure(cameraId, 'WEBRTC_UNSUPPORTED', 'WebRTC receiver runtime could not initialize in this browser.');
        return;
      }

      var mounted = created.mounted;
      var receiver = created.receiver;

      if (state.disposed || myOpGen !== state.liveViewerOpGen || state.activeCameraId !== cameraId) {
        if (mounted && typeof mounted.unmount === 'function') { try { mounted.unmount(); } catch (_) {} }
        else if (typeof receiver.dispose === 'function') { try { receiver.dispose(); } catch (_) {} }
        return;
      }

      state.activeMount = mounted;
      state.activeReceiver = receiver;
      state.receiverSnapshot = receiver.getStateSnapshot();
      updatePlayerModalUi();
      renderGrid();

      startStatsPolling();

      var result = mounted && typeof mounted.start === 'function'
        ? await mounted.start()
        : await receiver.startViewing(cameraId);
      if (state.disposed || myOpGen !== state.liveViewerOpGen || state.activeCameraId !== cameraId) {
        if (mounted && typeof mounted.unmount === 'function') { try { mounted.unmount(); } catch (_) {} }
        else if (typeof receiver.stop === 'function') { try { receiver.stop('superseded_start'); } catch (_) {} }
        return;
      }

      state.receiverSnapshot = receiver.getStateSnapshot();
      var startedOk = Boolean(result && (result.started === true || result.ok === true));
      if (!startedOk) {
        state.liveErrorCode = (result && (result.errorCode || result.code)) || 'FAILED';
        state.liveErrorMessage = (result && (result.errorMessage || result.message)) || '';
      }
      updatePlayerModalUi();
      renderGrid();
    }

    function renderDeviceFilterCounts() {
      var buttons = doc ? doc.querySelectorAll('[data-device-filter]') : [];
      for (var i = 0; i < buttons.length; i += 1) {
        var btn = buttons[i];
        var filterKey = (btn.getAttribute('data-device-filter') || 'ALL').toUpperCase();
        var active = filterKey === state.devicesState.filterMode;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
    }

    function renderDevicesPanel() {
      renderDeviceFilterCounts();
      var checkedEl = el('devices-last-checked');
      if (checkedEl) {
        checkedEl.textContent = state.devicesState.lastCheckedAt
          ? 'Checked ' + formatRelativeTime(state.devicesState.lastCheckedAt)
          : 'Not refreshed yet';
      }

      var normalizedResult = summarizeOwnedAndroidDevices(state.devices, state.cameras);
      var summary = normalizedResult.summary;
      state.devicesState.summary = summary;

      var totalEl = el('devices-total-count');
      var eligibleEl = el('devices-eligible-count');
      var assocEl = el('devices-associated-count');
      var ineligEl = el('devices-ineligible-count');
      if (totalEl) totalEl.textContent = String(summary.totalDevices);
      if (eligibleEl) eligibleEl.textContent = String(summary.eligibleCount);
      if (assocEl) assocEl.textContent = String(summary.associatedCount);
      if (ineligEl) ineligEl.textContent = String(summary.ineligibleCount);

      var body = el('camera-devices-body');
      if (!body) return;

      if (state.devicesState.loading && state.devices.length === 0) {
        body.innerHTML = '<div class="camera-empty-box">Loading Android devices and verifying Camera eligibility...</div>';
        return;
      }

      if (state.devicesState.errorMessage && state.devices.length === 0) {
        body.innerHTML =
          '<div class="camera-error-box">' +
            '<span>' + escapeHtml(state.devicesState.errorMessage) + '</span>' +
            '<button type="button" class="btn btn-secondary btn-sm" data-action="retry-devices">Retry Devices</button>' +
          '</div>';
        return;
      }

      var errorStrip = state.devicesState.errorMessage
        ? '<div class="camera-error-box" style="margin-bottom: var(--space-md);">' +
            '<span>Could not refresh Android device list: ' + escapeHtml(state.devicesState.errorMessage) + '</span>' +
            '<button type="button" class="btn btn-secondary btn-sm" data-action="retry-devices">Retry</button>' +
          '</div>'
        : '';

      if (normalizedResult.devices.length === 0) {
        body.innerHTML =
          errorStrip +
          '<div class="camera-empty-box">' +
            'No Android devices are enrolled on this account yet. Sign in to the ZdexCloud Android app or open Setup Guide to pair a device.' +
          '</div>';
        return;
      }

      var filtered = filterDevicesList(
        normalizedResult.devices,
        state.devicesState.filterMode,
        state.devicesState.searchQuery
      );

      if (filtered.length === 0) {
        body.innerHTML =
          errorStrip +
          '<div class="camera-empty-box">' +
            '<p style="margin: 0 0 12px;">No Android devices match the active device filter or search query.</p>' +
            '<button type="button" class="btn btn-secondary btn-sm" data-action="reset-device-filters">Show All Devices</button>' +
          '</div>';
        return;
      }

      var canRegisterMore = computeDashboardSummary(state.cameras, state.entitlements, state.totalCount).canRegisterMore;
      var rowsHtml = filtered.map(function (dev) {
        var connTone = dev.connectionState === 'CONNECTED' || dev.deviceStatus === 'ONLINE'
          ? 'camera-state-badge--live'
          : (dev.connectionState === 'FAILED' ? 'camera-state-badge--danger' : 'camera-state-badge--neutral');
        var regTone = dev.registrationStatus === 'REVOKED'
          ? 'camera-state-badge--danger'
          : 'camera-state-badge--neutral';

        var assocHtml;
        if (dev.associatedCameras.length > 0) {
          assocHtml = '<div class="camera-device-assoc-list">' +
            dev.associatedCameras.map(function (cam) {
              var hrefAttr = cam.detailHref ? ' href="' + escapeHtml(cam.detailHref) + '"' : '';
              return '<a class="camera-device-assoc-link"' + hrefAttr + ' data-camera-detail-link="true" data-camera-id="' + escapeHtml(cam.id) + '">' +
                escapeHtml(cam.cameraName) + ' (' + escapeHtml(cam.status) + ')' +
              '</a>';
            }).join('') +
          '</div>';
        } else {
          assocHtml = '<span class="camera-id-mono">Unbound</span>';
        }

        var storageNote = dev.hasStorageServer
          ? '<div class="camera-id-mono" style="margin-top: 4px;">Storage Node: ' + escapeHtml(dev.storageServerStatus || 'PRESENT') + ' (Separate)</div>'
          : '<div class="camera-id-mono" style="margin-top: 4px;">Camera-Only Host</div>';

        var actionHtml;
        if (dev.isEligibleForCamera && canRegisterMore) {
          actionHtml = '<button type="button" class="btn btn-secondary btn-sm" data-action="open-register-for-device" data-device-id="' + escapeHtml(dev.id) + '">Register Camera</button>';
        } else if (dev.associatedCameras.length > 0 && dev.associatedCameras[0].detailHref) {
          actionHtml = '<a class="btn btn-secondary btn-sm camera-btn-icon-min" href="' + escapeHtml(dev.associatedCameras[0].detailHref) + '" data-camera-detail-link="true" data-camera-id="' + escapeHtml(dev.associatedCameras[0].id) + '">Open Detail</a>';
        } else if (!dev.isEligibleForCamera) {
          actionHtml = '<span class="camera-id-mono">Pair / Re-enroll in App</span>';
        } else {
          actionHtml = '<span class="camera-id-mono">Plan Slot Full</span>';
        }

        return (
          '<tr data-device-row-id="' + escapeHtml(dev.id) + '">' +
            '<td data-label="Android Device">' +
              '<strong>' + escapeHtml(dev.deviceName) + '</strong>' +
              '<div class="camera-id-mono">' + escapeHtml(dev.platformLabel) + '</div>' +
              '<div class="camera-id-mono">Ref: ' + escapeHtml(dev.safeIdentifier) + '</div>' +
            '</td>' +
            '<td data-label="Ownership &amp; Registration">' +
              '<div><span class="camera-state-badge ' + escapeHtml(regTone) + '">' + escapeHtml(dev.registrationStatus) + '</span></div>' +
              '<div class="camera-id-mono" style="margin-top: 4px;">Owner Verified</div>' +
            '</td>' +
            '<td data-label="Connection &amp; Last Seen">' +
              '<div><span class="camera-state-badge ' + escapeHtml(connTone) + '">' + escapeHtml(dev.connectionState + ' | ' + dev.deviceStatus) + '</span></div>' +
              '<div class="camera-id-mono" style="margin-top: 4px;">Last seen: ' + escapeHtml(dev.lastSeenText) + '</div>' +
            '</td>' +
            '<td data-label="Camera Association">' + assocHtml + storageNote + '</td>' +
            '<td data-label="Camera Eligibility">' +
              '<div><span class="camera-state-badge ' + escapeHtml(dev.eligibilityBadge.toneClass) + '">' + escapeHtml(dev.eligibilityBadge.label) + '</span></div>' +
              '<div class="camera-table-eligibility-note" style="font-size: 11px; color: var(--color-text-secondary); margin-top: 4px; max-width: 260px; line-height: 1.4;">' + escapeHtml(dev.eligibilityReason) + '</div>' +
            '</td>' +
            '<td data-label="Action" class="camera-table-action-cell">' + actionHtml + '</td>' +
          '</tr>'
        );
      }).join('');

      body.innerHTML =
        errorStrip +
        '<div class="camera-table-wrap">' +
          '<table class="camera-data-table">' +
            '<thead>' +
              '<tr>' +
                '<th>Android Device</th>' +
                '<th>Ownership &amp; Registration</th>' +
                '<th>Connection &amp; Last Seen</th>' +
                '<th>Camera Association</th>' +
                '<th>Camera Eligibility</th>' +
                '<th>Action</th>' +
              '</tr>' +
            '</thead>' +
            '<tbody>' + rowsHtml + '</tbody>' +
          '</table>' +
        '</div>';
    }

    async function refreshDevices(silent) {
      if (!cameraApi) return;
      if (!silent) {
        state.devicesState.loading = true;
        renderDevicesPanel();
      }

      var res;
      if (typeof cameraApi.listCameraDevices === 'function') {
        res = await cameraApi.listCameraDevices();
      } else if (typeof cameraApi.listOwnedDevices === 'function') {
        res = await cameraApi.listOwnedDevices();
      } else {
        state.devicesState.loading = false;
        renderDevicesPanel();
        return;
      }

      state.devicesState.loading = false;
      if (res && res.ok && res.data && res.data.data && Array.isArray(res.data.data.devices)) {
        state.devices = res.data.data.devices;
        state.devicesState.errorMessage = '';
        state.devicesState.lastCheckedAt = (res.data.data.summary && res.data.data.summary.evaluatedAt) || new Date().toISOString();
        renderDevicesPanel();
        return;
      }

      var err = cameraApi.normalizeCameraError(res, 'NETWORK_ERROR');
      state.devicesState.errorMessage = err.message;
      if (!silent) {
        showToast(err.message, 'error');
      }
      renderDevicesPanel();
    }

    function abortCamerasRequest() {
      if (state.camerasAbortController && typeof state.camerasAbortController.abort === 'function') {
        try { state.camerasAbortController.abort(); } catch (_) {}
      }
      state.camerasAbortController = null;
    }

    async function refreshCameras(silent, opts) {
      if (!cameraApi || state.disposed) return { ok: false, fatal: false };
      var reqOpts = opts || {};
      var externalSignal = reqOpts.signal || null;
      if (!externalSignal) {
        abortCamerasRequest();
        if (typeof AbortController === 'function') {
          state.camerasAbortController = new AbortController();
        }
      }
      var activeSignal = externalSignal || (state.camerasAbortController ? state.camerasAbortController.signal : null);
      state.refreshCamerasGen += 1;
      var myGen = state.refreshCamerasGen;

      if (!silent) {
        state.loading = true;
        state.cameraLoadError = '';
        renderGrid();
      }
      var res;
      try {
        res = await cameraApi.listCameras(
          { limit: state.cameraLimit, page: state.cameraPage },
          activeSignal ? { signal: activeSignal } : undefined
        );
      } catch (err) {
        var isErrAborted = Boolean(err && err.name === 'AbortError');
        res = {
          ok: false,
          aborted: isErrAborted,
          status: 0,
          data: {
            success: false,
            error: {
              code: isErrAborted ? 'REQUEST_ABORTED' : 'NETWORK_ERROR',
              message: err && err.message ? err.message : 'Unable to reach control plane.'
            }
          }
        };
      }

      if (state.disposed || myGen !== state.refreshCamerasGen) {
        return { ok: false, aborted: true, stale: true };
      }
      if (!externalSignal) {
        state.camerasAbortController = null;
      }

      var isResAborted = Boolean(res && (res.aborted || (res.data && res.data.error && res.data.error.code === 'REQUEST_ABORTED')));
      if (isResAborted) {
        if (!silent) {
          state.loading = false;
          renderGrid();
        }
        return { ok: false, aborted: true };
      }

      state.loading = false;

      if (res && res.ok && res.data && res.data.success && res.data.data) {
        var payload = res.data.data;
        state.cameraLoadError = '';
        state.cameras = Array.isArray(payload.cameras) ? payload.cameras : [];
        state.totalCount = typeof payload.totalCount === 'number' ? payload.totalCount : state.cameras.length;
        state.cameraHasMore = Boolean(payload.hasMore);
        if (typeof payload.page === 'number' && payload.page >= 1) {
          state.cameraPage = payload.page;
        }
        if (payload.entitlements) {
          state.entitlements = payload.entitlements;
        }
        if (!state.monitorPoller) {
          state.monitorState.lastSyncedAt = new Date().toISOString();
          state.monitorState.consecutiveFailures = 0;
        }
        populateHostFilterSelect();
        populateCameraFilterSelects();
        renderGrid();
        renderDevicesPanel();
        updatePlayerModalUi();
        return { ok: true };
      }

      var statusCode = res && typeof res.status === 'number' ? res.status : 0;
      var errNorm = cameraApi.normalizeCameraError(res, 'NETWORK_ERROR');
      var errCode = errNorm && errNorm.code ? String(errNorm.code).toUpperCase() : '';
      var isFatal = statusCode === 401 || statusCode === 403 || errCode === 'UNAUTHORIZED' || errCode === 'UNAUTHENTICATED' || errCode === 'FORBIDDEN';

      if (statusCode === 401 || errCode === 'UNAUTHORIZED' || errCode === 'UNAUTHENTICATED') {
        if (state.monitorPoller && typeof state.monitorPoller.stop === 'function') {
          state.monitorPoller.stop();
        }
        state.monitorState.stoppedFatal = true;
        if (authService && typeof authService.handleSessionExpired === 'function' && !d.skipAuthRedirect) {
          authService.handleSessionExpired(errNorm.message);
        }
      }

      state.cameraLoadError = errNorm.message;
      if (!silent) {
        showToast(errNorm.message, 'error');
      }
      renderGrid();
      return { ok: false, fatal: isFatal, status: statusCode, code: errCode };
    }

    function populateHostFilterSelect() {
      var sel = el('camera-device-filter');
      if (!sel || !doc) return;
      var currentVal = state.filterDevice || 'ALL';
      sel.innerHTML = '';

      var allOpt = doc.createElement('option');
      allOpt.value = 'ALL';
      allOpt.textContent = 'All Android Hosts';
      sel.appendChild(allOpt);

      var unboundOpt = doc.createElement('option');
      unboundOpt.value = 'UNBOUND';
      unboundOpt.textContent = 'Unbound Slots';
      if (currentVal === 'UNBOUND') unboundOpt.selected = true;
      sel.appendChild(unboundOpt);

      var seenHosts = {};
      for (var i = 0; i < state.cameras.length; i += 1) {
        var cam = state.cameras[i];
        if (!cam || !cam.deviceId || seenHosts[cam.deviceId]) continue;
        seenHosts[cam.deviceId] = true;
        var opt = doc.createElement('option');
        opt.value = cam.deviceId;
        var hostName = cam.device && cam.device.deviceName ? cam.device.deviceName : 'Android Device';
        opt.textContent = hostName + ' (' + maskSafeRef(cam.deviceId) + ')';
        if (currentVal === cam.deviceId) opt.selected = true;
        sel.appendChild(opt);
      }

      if (currentVal !== 'ALL' && currentVal !== 'UNBOUND' && !seenHosts[currentVal]) {
        state.filterDevice = 'ALL';
      }
    }

    function populateCameraFilterSelects() {
      var selectIds = ['sessions-camera-filter', 'usage-camera-filter'];
      for (var s = 0; s < selectIds.length; s += 1) {
        var sel = el(selectIds[s]);
        if (!sel || !doc) continue;
        var currentVal = sel.value || '';
        sel.innerHTML = '';
        var allOpt = doc.createElement('option');
        allOpt.value = '';
        allOpt.textContent = 'All Cameras';
        sel.appendChild(allOpt);
        for (var i = 0; i < state.cameras.length; i += 1) {
          var cam = state.cameras[i];
          if (!cam || !cam.id) continue;
          var opt = doc.createElement('option');
          opt.value = cam.id;
          opt.textContent = cam.cameraName || cam.id;
          if (currentVal && currentVal === cam.id) opt.selected = true;
          sel.appendChild(opt);
        }
      }
    }

    function populateDeviceSelect(selectEl, selectedDeviceId) {
      if (!selectEl || !doc) return;
      selectEl.innerHTML = '';
      var noneOption = doc.createElement('option');
      noneOption.value = '';
      noneOption.textContent = 'Do not bind a host device yet';
      selectEl.appendChild(noneOption);

      var normalized = summarizeOwnedAndroidDevices(state.devices, state.cameras).devices;
      normalized.sort(function (a, b) {
        return Number(b.isEligibleForCamera) - Number(a.isEligibleForCamera);
      });

      for (var i = 0; i < normalized.length; i += 1) {
        var dev = normalized[i];
        if (!dev) continue;
        var rawDev = state.devices.find ? state.devices.find(function (x) { return x && x.id === dev.id; }) : null;
        var explicitElig = rawDev && typeof rawDev.isEligibleForCamera === 'boolean' ? rawDev.isEligibleForCamera : null;
        var opt = doc.createElement('option');
        opt.value = dev.id;
        var suffix = explicitElig === false
          ? ('Ineligible: ' + dev.eligibilityStatus)
          : (dev.isEligibleForCamera ? 'Camera-Ready' : 'Legacy / Check App');
        opt.textContent = dev.deviceName + ' (' + dev.deviceStatus + ' - ' + suffix + ')';
        if (explicitElig === false && (!selectedDeviceId || dev.id !== selectedDeviceId)) {
          opt.disabled = true;
        }
        if (selectedDeviceId && dev.id === selectedDeviceId) opt.selected = true;
        selectEl.appendChild(opt);
      }
    }

    function openRegisterModal(preselectedDeviceId) {
      var targetDeviceId = typeof preselectedDeviceId === 'string' ? preselectedDeviceId : '';
      var modal = el('camera-register-modal');
      var form = el('camera-register-form');
      var errBox = el('camera-register-error');
      if (!modal || !form) return;
      form.reset();
      if (errBox) errBox.hidden = true;
      populateDeviceSelect(el('register-camera-device'), targetDeviceId);
      modal.hidden = false;
      refreshDevices(true).then(function () {
        if (!state.disposed && modal && !modal.hidden) {
          populateDeviceSelect(el('register-camera-device'), targetDeviceId);
        }
      });
    }

    function closeRegisterModal() {
      var modal = el('camera-register-modal');
      if (modal) modal.hidden = true;
      var form = el('camera-register-form');
      var submitBtn = form && form.querySelector ? form.querySelector('[type="submit"]') : null;
      if (submitBtn) submitBtn.disabled = false;
    }

    function abortSettingsRequest() {
      if (state.settingsAbortController && typeof state.settingsAbortController.abort === 'function') {
        try { state.settingsAbortController.abort(); } catch (_) {}
      }
      state.settingsAbortController = null;
      state.settingsInFlight = false;
    }

    function openSettingsModal(cameraId) {
      var camera = findCameraById(cameraId);
      var modal = el('camera-settings-modal');
      if (!camera || !modal) return;
      state.settingsOpGen += 1;
      abortSettingsRequest();
      state.settingsCameraId = cameraId;
      var nameInput = el('settings-camera-name');
      var resSelect = el('settings-camera-resolution');
      var fpsInput = el('settings-camera-fps');
      var lensSelect = el('settings-camera-lens');
      var truthNote = el('camera-settings-truth-note');
      var errBox = el('camera-settings-error');
      var submitBtn = el('btn-submit-camera-settings');

      if (nameInput) nameInput.value = camera.cameraName || '';
      if (resSelect) resSelect.value = camera.resolution || '720p';
      if (fpsInput) fpsInput.value = String(typeof camera.fps === 'number' ? camera.fps : 15);
      if (lensSelect) lensSelect.value = camera.lensFacing || 'BACK';
      if (truthNote) {
        var devNote = !camera.deviceId
          ? 'Unbound camera slot: updates save control-plane preferences only until linked to an Android host.'
          : 'Control-plane preferences only: Android verifies Camera2 HAL capabilities locally and has not confirmed these settings remotely. V1 transport is video-only (audio disabled).';
        truthNote.textContent = devNote;
      }
      if (errBox) {
        errBox.hidden = true;
        errBox.textContent = '';
      }
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Save Settings';
      }

      modal.hidden = false;
    }

    function closeSettingsModal() {
      var modal = el('camera-settings-modal');
      state.settingsOpGen += 1;
      abortSettingsRequest();
      state.settingsCameraId = null;
      var errBox = el('camera-settings-error');
      if (errBox) {
        errBox.hidden = true;
        errBox.textContent = '';
      }
      var submitBtn = el('btn-submit-camera-settings');
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Save Settings';
      }
      if (modal) modal.hidden = true;
    }

    function stopPairingTimer() {
      if (state.pairingTimer) {
        clearInterval(state.pairingTimer);
        state.pairingTimer = null;
      }
    }

    function scrubPairingState() {
      stopPairingTimer();
      state.pairingState.token = '';
      state.pairingState.expiresAt = null;
      var box = el('pairing-token-box');
      var expEl = el('pairing-token-expiry');
      var panel = el('pairing-token-result');
      if (box) box.textContent = '';
      if (expEl) expEl.textContent = '';
      if (panel) panel.hidden = true;
    }

    function hideDissociateConfirmPanel() {
      var confirmPanel = el('pairing-dissociate-confirm');
      if (confirmPanel) confirmPanel.hidden = true;
      var confirmBtn = el('btn-confirm-dissociate-device');
      if (confirmBtn) {
        confirmBtn.disabled = false;
        confirmBtn.textContent = 'Confirm Unlink Host';
      }
    }

    function openPairingModal(cameraId) {
      var camera = findCameraById(cameraId);
      var modal = el('camera-pairing-modal');
      if (!camera || !modal) return;
      scrubPairingState();
      hideDissociateConfirmPanel();
      state.pairingOpGen += 1;
      var myPairingGen = state.pairingOpGen;
      state.pairingState.cameraId = cameraId;

      var titleEl = el('pairing-modal-camera-name');
      var boundEl = el('pairing-current-device');
      var assocBtn = el('btn-pairing-associate');
      var dissociateBtn = el('btn-pairing-dissociate');
      var statusBanner = el('pairing-status-banner');
      var errBox = el('pairing-error-box');
      if (errBox) {
        errBox.hidden = true;
        errBox.textContent = '';
      }
      if (titleEl) {
        titleEl.textContent = (camera.cameraName || camera.id) + ' (' + maskSafeRef(camera.id) + ')';
      }
      if (boundEl) {
        boundEl.textContent = camera.device && camera.device.deviceName
          ? camera.device.deviceName + ' (' + (camera.device.status || 'ACTIVE') + ' | ' + maskSafeRef(camera.deviceId) + ')'
          : (camera.deviceId ? maskSafeRef(camera.deviceId) : 'Not bound to any Android host');
      }
      if (assocBtn) assocBtn.disabled = Boolean(state.pairingActionInFlight);
      if (dissociateBtn) {
        dissociateBtn.hidden = !camera.deviceId;
        dissociateBtn.disabled = Boolean(state.pairingActionInFlight);
      }
      if (statusBanner) {
        var challengeMeta = camera.metadata && camera.metadata.pairingChallengeStatus
          ? camera.metadata.pairingChallengeStatus
          : null;
        if (challengeMeta && challengeMeta.pending && challengeMeta.expiresAt) {
          var left = formatCountdownSeconds(challengeMeta.expiresAt);
          if (left) {
            statusBanner.className = 'camera-context-note';
            statusBanner.textContent = 'An active single-use pairing token already exists (expires in ' + left + '). Generating another replaces the earlier token.';
            statusBanner.hidden = false;
          } else {
            statusBanner.className = 'camera-context-note camera-context-note--warn';
            statusBanner.textContent = 'Earlier pairing challenge expired. Generate a fresh 10-minute challenge token to pair Android.';
            statusBanner.hidden = false;
          }
        } else {
          statusBanner.hidden = true;
          statusBanner.textContent = '';
        }
      }

      populateDeviceSelect(el('pairing-associate-device-select'), camera.deviceId || '');
      modal.hidden = false;
      refreshDevices(true).then(function () {
        if (state.disposed || myPairingGen !== state.pairingOpGen || state.pairingState.cameraId !== cameraId || modal.hidden) {
          return;
        }
        populateDeviceSelect(el('pairing-associate-device-select'), camera.deviceId || '');
      });
    }

    function openOnboardingModal() {
      var modal = el('camera-onboarding-modal');
      if (modal) modal.hidden = false;
    }

    function closeOnboardingModal() {
      var modal = el('camera-onboarding-modal');
      if (modal) modal.hidden = true;
    }

    function closePairingModal() {
      scrubPairingState();
      hideDissociateConfirmPanel();
      state.pairingOpGen += 1;
      state.pairingState.cameraId = null;
      var modal = el('camera-pairing-modal');
      if (modal) modal.hidden = true;
    }

    function openDeleteModal(cameraId) {
      var camera = findCameraById(cameraId);
      var modal = el('camera-delete-modal');
      if (!camera || !modal) return;
      state.deleteOpGen += 1;
      state.deleteTargetCameraId = cameraId;
      var expected = (camera.cameraName || '') + ' DELETE';
      var nameEl = el('delete-camera-name');
      var phraseEl = el('delete-camera-expected-phrase');
      var inputEl = el('delete-camera-confirm-input');
      var submitBtn = el('btn-confirm-delete-camera');
      var noteEl = el('delete-camera-consequence-note');
      var errBox = el('camera-delete-error');

      if (nameEl) nameEl.textContent = (camera.cameraName || camera.id) + ' (' + maskSafeRef(camera.id) + ')';
      if (phraseEl) phraseEl.textContent = expected;
      if (inputEl) {
        inputEl.value = '';
        inputEl.disabled = false;
      }
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'Unregister Camera';
      }
      if (noteEl) {
        var rawStat = String(camera.status || 'OFFLINE').toUpperCase();
        var pendingAct = extractPendingCommandLabel(camera.pendingCommand);
        var topology = summarizeMultiCameraTopology(state.cameras);
        var sharedHosts = camera.deviceId ? (topology.deviceShareCounts[camera.deviceId] || 1) : 0;
        var notes = ['Removing this camera permanently revokes its active viewing tokens and deletes only this CameraInstance entry.'];
        if (rawStat !== 'OFFLINE' || pendingAct) {
          notes.push('Active state (' + rawStat + (pendingAct ? ', pending ' + pendingAct : '') + ') and live viewers on this camera will terminate immediately.');
        }
        if (sharedHosts > 1) {
          notes.push(String(sharedHosts - 1) + ' other camera entry/entries bound to the same Android device remain untouched.');
        }
        notes.push('Your Android Device record, installation claim, and Storage servers remain completely unaffected.');
        noteEl.textContent = notes.join(' ');
      }
      if (errBox) errBox.hidden = true;
      modal.hidden = false;
    }

    function closeDeleteModal() {
      var modal = el('camera-delete-modal');
      state.deleteOpGen += 1;
      state.deleteTargetCameraId = null;
      var inputEl = el('delete-camera-confirm-input');
      if (inputEl) {
        inputEl.value = '';
        inputEl.disabled = false;
      }
      var submitBtn = el('btn-confirm-delete-camera');
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'Unregister Camera';
      }
      if (modal) modal.hidden = true;
    }

    async function handleRegisterSubmit(ev) {
      if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      if (!cameraApi || state.disposed || state.registerInFlight) return { ok: false };
      var nameVal = safeTrim(el('register-camera-name') ? el('register-camera-name').value : '');
      var resVal = el('register-camera-resolution') ? el('register-camera-resolution').value : '720p';
      var fpsVal = Number(el('register-camera-fps') ? el('register-camera-fps').value : 15);
      var lensVal = el('register-camera-lens') ? el('register-camera-lens').value : 'BACK';
      var devVal = el('register-camera-device') ? safeTrim(el('register-camera-device').value) : '';
      var errBox = el('camera-register-error');
      var form = el('camera-register-form');
      var submitBtn = form && form.querySelector ? form.querySelector('[type="submit"]') : null;

      if (!nameVal) {
        if (errBox) {
          errBox.textContent = 'Enter a camera name before registering.';
          errBox.hidden = false;
        }
        return { ok: false };
      }

      state.registerInFlight = true;
      if (submitBtn) submitBtn.disabled = true;
      if (errBox) {
        errBox.hidden = true;
        errBox.textContent = '';
      }

      var payload = {
        cameraName: nameVal,
        resolution: resVal,
        fps: fpsVal,
        lensFacing: lensVal
      };
      if (devVal) payload.deviceId = devVal;

      var res;
      try {
        res = await cameraApi.registerCamera(payload);
      } finally {
        state.registerInFlight = false;
        if (submitBtn) submitBtn.disabled = false;
      }
      if (state.disposed) return { ok: false };

      if (res && res.ok && res.data && res.data.success) {
        closeRegisterModal();
        showToast('Camera registered successfully.', 'success');
        await Promise.all([refreshCameras(true), refreshDevices(true)]);
        return { ok: true, data: res.data.data };
      }

      var err = cameraApi.normalizeCameraError(res, 'VALIDATION_ERROR');
      if (errBox) {
        errBox.textContent = err.message;
        errBox.hidden = false;
      }
      return { ok: false, code: err.code, message: err.message };
    }

    async function handleSettingsSubmit(ev) {
      if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      if (!cameraApi || !state.settingsCameraId || state.settingsInFlight || state.disposed) {
        return { ok: false, reason: 'busy_or_unready' };
      }
      var cameraId = state.settingsCameraId;
      var errBox = el('camera-settings-error');
      var submitBtn = el('btn-submit-camera-settings');
      var rawInput = {
        cameraName: safeTrim(el('settings-camera-name') ? el('settings-camera-name').value : ''),
        resolution: el('settings-camera-resolution') ? el('settings-camera-resolution').value : '720p',
        fps: Number(el('settings-camera-fps') ? el('settings-camera-fps').value : 15),
        lensFacing: el('settings-camera-lens') ? el('settings-camera-lens').value : 'BACK'
      };

      if (typeof cameraApi.validateCameraConfigForm === 'function') {
        var check = cameraApi.validateCameraConfigForm(rawInput);
        if (!check.valid) {
          var firstErr = check.errors.cameraName || check.errors.resolution || check.errors.fps || check.errors.lensFacing || check.errors.form || 'Invalid camera configuration.';
          if (errBox) {
            errBox.textContent = firstErr;
            errBox.hidden = false;
          }
          return { ok: false, reason: 'validation_error', errors: check.errors };
        }
      }

      state.settingsOpGen += 1;
      var mySettingsGen = state.settingsOpGen;
      var ac = typeof AbortController === 'function' ? new AbortController() : null;
      state.settingsAbortController = ac;
      state.settingsInFlight = true;
      if (errBox) {
        errBox.hidden = true;
        errBox.textContent = '';
      }
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'Saving...';
      }

      var res;
      try {
        res = await cameraApi.updateCameraConfig(
          cameraId,
          rawInput,
          ac ? { signal: ac.signal } : undefined
        );
      } catch (caught) {
        res = {
          ok: false,
          aborted: Boolean(caught && caught.name === 'AbortError'),
          status: 0,
          data: { success: false, error: { code: caught && caught.name === 'AbortError' ? 'REQUEST_ABORTED' : 'NETWORK_ERROR', message: caught && caught.message ? caught.message : 'Network error updating settings.' } }
        };
      } finally {
        if (state.settingsOpGen === mySettingsGen) {
          state.settingsInFlight = false;
          state.settingsAbortController = null;
        }
      }

      if (state.disposed || mySettingsGen !== state.settingsOpGen || state.settingsCameraId !== cameraId) {
        return { ok: false, stale: true };
      }

      if (res && res.aborted) {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = 'Save Settings';
        }
        return { ok: false, aborted: true };
      }

      if (res && res.ok && res.data && res.data.success) {
        closeSettingsModal();
        var dataPayload = res.data.data || {};
        var confirmed = dataPayload.configurationAppliedToDevice === true && dataPayload.configurationConfirmedByDevice === true;
        showToast(
          confirmed
            ? 'Camera settings saved and confirmed by Android device.'
            : 'Camera settings saved on control plane. Android has not confirmed applying these settings.',
          'success'
        );
        await refreshCameras(true);
        return { ok: true, data: dataPayload };
      }

      var err = cameraApi.normalizeCameraError(res, 'VALIDATION_ERROR');
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Save Settings';
      }
      if (errBox) {
        errBox.textContent = err.message;
        errBox.hidden = false;
      }
      return { ok: false, code: err.code, message: err.message };
    }

    function abortCameraCommandRequest(cameraId) {
      var ac = state.commandAbortByCameraId && state.commandAbortByCameraId[cameraId];
      if (ac && typeof ac.abort === 'function') {
        try { ac.abort(); } catch (_) {}
      }
      if (state.commandAbortByCameraId) {
        delete state.commandAbortByCameraId[cameraId];
      }
    }

    function abortAllCameraCommands() {
      if (state.commandAbortByCameraId) {
        var ids = Object.keys(state.commandAbortByCameraId);
        for (var i = 0; i < ids.length; i += 1) {
          abortCameraCommandRequest(ids[i]);
        }
      }
      if (state.commandOpGenByCameraId) {
        var genIds = Object.keys(state.commandOpGenByCameraId);
        for (var j = 0; j < genIds.length; j += 1) {
          state.commandOpGenByCameraId[genIds[j]] = (state.commandOpGenByCameraId[genIds[j]] || 0) + 1;
        }
      }
      if (state.commandUiByCameraId) {
        var uiIds = Object.keys(state.commandUiByCameraId);
        for (var k = 0; k < uiIds.length; k += 1) {
          if (state.commandUiByCameraId[uiIds[k]]) {
            state.commandUiByCameraId[uiIds[k]].inFlightAction = null;
          }
          delete state.actionInFlight[uiIds[k]];
        }
      }
      closeCommandModal();
    }

    function closeCommandModal() {
      var modal = el('camera-command-modal');
      if (modal) modal.hidden = true;
      state.commandTarget = null;
      var errBox = el('camera-command-error');
      if (errBox) {
        errBox.hidden = true;
        errBox.textContent = '';
      }
      var confirmBtn = el('btn-confirm-camera-command');
      if (confirmBtn) {
        confirmBtn.disabled = false;
      }
    }

    function openCommandModal(cameraId, requestedAction) {
      closeAllCardMenus();
      var cam = findCameraById(cameraId);
      if (!cam) return;
      var act = String(requestedAction || '').toLowerCase() === 'stop-camera' || String(requestedAction || '').toUpperCase() === 'STOP'
        ? 'STOP'
        : 'START';
      var cmdState = deriveCameraCommandState(cam, state.entitlements, state.commandUiByCameraId[cameraId]);
      var ctx = buildCommandConfirmationContext(cam, act, state.entitlements, state.commandUiByCameraId[cameraId]);
      if (!ctx.allowed) {
        showToast(cmdState.detail, 'error');
        return;
      }
      state.commandTarget = { cameraId: cameraId, action: act };

      var titleEl = el('command-modal-title');
      var descEl = el('command-modal-desc');
      var nameEl = el('command-modal-camera-name');
      var refEl = el('command-modal-camera-ref');
      var devEl = el('command-modal-device-name');
      var statusEl = el('command-modal-current-status');
      var warnEl = el('command-modal-warning');
      var errBox = el('camera-command-error');
      var confirmBtn = el('btn-confirm-camera-command');

      if (titleEl) titleEl.textContent = ctx.title;
      if (descEl) descEl.textContent = ctx.description;
      if (nameEl) nameEl.textContent = ctx.cameraName;
      if (refEl) refEl.textContent = ctx.safeRef;
      if (devEl) devEl.textContent = ctx.deviceName;
      if (statusEl) statusEl.textContent = ctx.statusText;
      if (warnEl) {
        warnEl.textContent = ctx.warningText;
        warnEl.className = 'alert ' + (ctx.isDanger ? 'alert-warning' : 'alert-info');
      }
      if (errBox) {
        errBox.hidden = true;
        errBox.textContent = '';
      }
      if (confirmBtn) {
        confirmBtn.disabled = false;
        confirmBtn.textContent = ctx.confirmLabel;
        confirmBtn.className = ctx.isDanger ? 'btn btn-sm camera-btn-danger' : 'btn btn-primary';
      }
      var modal = el('camera-command-modal');
      if (modal) modal.hidden = false;
    }

    async function executeCameraCommand(cameraId, requestedAction) {
      if (!cameraApi || state.disposed || !cameraId) return { ok: false };
      var cmdAction = String(requestedAction || '').toLowerCase() === 'stop-camera' || String(requestedAction || '').toUpperCase() === 'STOP'
        ? 'STOP'
        : 'START';
      var currentUi = state.commandUiByCameraId[cameraId] || {};
      if (state.actionInFlight[cameraId] || currentUi.inFlightAction) {
        return { ok: false, reason: 'already_in_flight' };
      }

      var currentCam = findCameraById(cameraId);
      if (currentCam) {
        var preState = deriveCameraCommandState(currentCam, state.entitlements, currentUi);
        if ((cmdAction === 'START' && !preState.canStart) || (cmdAction === 'STOP' && !preState.canStop)) {
          showToast(preState.detail, 'error');
          return { ok: false, reason: 'not_eligible' };
        }
      }

      state.actionInFlight[cameraId] = true;
      state.commandUiByCameraId[cameraId] = Object.assign({}, currentUi, { inFlightAction: cmdAction });
      state.commandOpGenByCameraId[cameraId] = (state.commandOpGenByCameraId[cameraId] || 0) + 1;
      var myGen = state.commandOpGenByCameraId[cameraId];

      abortCameraCommandRequest(cameraId);
      var ac = typeof AbortController === 'function' ? new AbortController() : null;
      if (ac) state.commandAbortByCameraId[cameraId] = ac;

      var confirmBtn = el('btn-confirm-camera-command');
      var errBox = el('camera-command-error');
      if (confirmBtn) {
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Submitting...';
      }
      if (errBox) {
        errBox.hidden = true;
        errBox.textContent = '';
      }
      renderGrid();

      var reqOpts = ac ? { signal: ac.signal } : undefined;
      var res;
      try {
        res = cmdAction === 'STOP'
          ? await cameraApi.stopCamera(cameraId, reqOpts)
          : await cameraApi.startCamera(cameraId, reqOpts);
      } catch (err) {
        var abortedErr = Boolean(err && err.name === 'AbortError');
        res = {
          ok: false,
          aborted: abortedErr,
          status: 0,
          data: {
            success: false,
            error: {
              code: abortedErr ? 'REQUEST_ABORTED' : 'NETWORK_ERROR',
              message: err && err.message ? err.message : 'Unable to reach control plane.'
            }
          }
        };
      }

      if (state.disposed || myGen !== state.commandOpGenByCameraId[cameraId]) {
        return { ok: false, stale: true };
      }
      delete state.actionInFlight[cameraId];
      delete state.commandAbortByCameraId[cameraId];

      var isAborted = Boolean(res && (res.aborted || (res.data && res.data.error && res.data.error.code === 'REQUEST_ABORTED')));
      if (isAborted) {
        state.commandUiByCameraId[cameraId] = Object.assign({}, state.commandUiByCameraId[cameraId] || {}, { inFlightAction: null });
        if (confirmBtn) confirmBtn.disabled = false;
        renderGrid();
        return { ok: false, aborted: true };
      }

      if (res && res.ok && res.data && res.data.success) {
        var payload = res.data.data || {};
        var serverCam = payload.camera && typeof payload.camera === 'object' ? payload.camera : null;
        var pendingObj = payload.pendingCommand || (serverCam && serverCam.metadata && serverCam.metadata.pendingCommand) || null;
        state.commandUiByCameraId[cameraId] = {
          inFlightAction: null,
          lastSubmitResult: {
            ok: true,
            accepted: payload.commandAccepted !== false,
            confirmed: payload.stateConfirmedByDevice === true,
            action: cmdAction,
            commandId: pendingObj && pendingObj.commandId ? pendingObj.commandId : null,
            timestamp: new Date().toISOString()
          }
        };
        if (serverCam && currentCam) {
          Object.assign(currentCam, {
            status: serverCam.status || currentCam.status,
            startedAt: serverCam.startedAt !== undefined ? serverCam.startedAt : currentCam.startedAt,
            stoppedAt: serverCam.stoppedAt !== undefined ? serverCam.stoppedAt : currentCam.stoppedAt,
            pendingCommand: pendingObj,
            lastCommandResolution: payload.lastCommandResolution !== undefined
              ? payload.lastCommandResolution
              : (serverCam.metadata && serverCam.metadata.lastCommandResolution ? serverCam.metadata.lastCommandResolution : currentCam.lastCommandResolution)
          });
        }
        closeCommandModal();
        showToast(
          payload.message || (cmdAction === 'STOP'
            ? 'Stop command accepted. Waiting for Android host confirmation.'
            : 'Start command accepted. Open ZdexCloud Android Camera Mode in foreground to confirm.'),
          'success'
        );
        await refreshCameras(true);
        return { ok: true, data: payload };
      }

      var statusCode = res && typeof res.status === 'number' ? res.status : 0;
      var normErr = cameraApi.normalizeCameraError(res, 'NETWORK_ERROR');
      var errCode = normErr && normErr.code ? String(normErr.code).toUpperCase() : 'NETWORK_ERROR';

      state.commandUiByCameraId[cameraId] = {
        inFlightAction: null,
        lastSubmitResult: {
          ok: false,
          accepted: false,
          confirmed: false,
          action: cmdAction,
          rejectedCode: errCode,
          rejectedMessage: normErr.message,
          timestamp: new Date().toISOString()
        }
      };

      if (statusCode === 401 || errCode === 'UNAUTHORIZED' || errCode === 'UNAUTHENTICATED') {
        if (state.monitorPoller && typeof state.monitorPoller.stop === 'function') {
          state.monitorPoller.stop();
        }
        state.monitorState.stoppedFatal = true;
        closeCommandModal();
        if (authService && typeof authService.handleSessionExpired === 'function' && !d.skipAuthRedirect) {
          authService.handleSessionExpired(normErr.message);
        }
      } else {
        if (errBox) {
          errBox.textContent = normErr.message;
          errBox.hidden = false;
        }
        if (confirmBtn) {
          confirmBtn.disabled = false;
          confirmBtn.textContent = 'Retry ' + (cmdAction === 'STOP' ? 'Stop' : 'Start') + ' Command';
        }
      }

      showToast(normErr.message, 'error');
      await refreshCameras(true);
      return { ok: false, code: errCode, message: normErr.message };
    }

    async function confirmAndExecuteCameraCommand() {
      if (!state.commandTarget || !state.commandTarget.cameraId) return { ok: false };
      return executeCameraCommand(state.commandTarget.cameraId, state.commandTarget.action);
    }

    async function handleGeneratePairingChallenge() {
      if (!cameraApi || !state.pairingState.cameraId) return;
      var errBox = el('pairing-error-box');
      if (errBox) {
        errBox.hidden = true;
        errBox.textContent = '';
      }
      var res = await cameraApi.createPairingChallenge(state.pairingState.cameraId);
      if (res && res.ok && res.data && res.data.success && res.data.data) {
        var data = res.data.data;
        state.pairingState.token = data.pairingChallengeToken || '';
        state.pairingState.expiresAt = data.expiresAt || null;

        var box = el('pairing-token-box');
        var expEl = el('pairing-token-expiry');
        var panel = el('pairing-token-result');
        if (box) box.textContent = state.pairingState.token;
        if (panel) panel.hidden = false;
        stopPairingTimer();
        var updateCountdown = function () {
          if (!expEl) return;
          var left = formatCountdownSeconds(state.pairingState.expiresAt);
          if (left) {
            expEl.textContent = 'Expires in ' + left + '. Single-use display-once token clears when modal closes.';
          } else {
            expEl.textContent = 'Challenge token expired. Generate a fresh pairing token.';
            stopPairingTimer();
          }
        };
        updateCountdown();
        state.pairingTimer = setInterval(updateCountdown, 1000);
        await refreshCameras(true);
        return;
      }

      var err = cameraApi.normalizeCameraError(res);
      if (errBox) {
        errBox.textContent = err.message;
        errBox.hidden = false;
      }
      showToast(err.message, 'error');
    }

    async function handleAssociateDevice() {
      if (!cameraApi || state.disposed || !state.pairingState.cameraId || state.pairingActionInFlight) {
        return { ok: false };
      }
      var targetCamId = state.pairingState.cameraId;
      var targetCam = findCameraById(targetCamId);
      var myGen = state.pairingOpGen;
      var errBox = el('pairing-error-box');
      if (errBox) {
        errBox.hidden = true;
        errBox.textContent = '';
      }
      var selectEl = el('pairing-associate-device-select');
      var deviceId = selectEl ? safeTrim(selectEl.value) : '';
      if (!deviceId) {
        var msg = 'Select an owned Android host device first.';
        if (errBox) {
          errBox.textContent = msg;
          errBox.hidden = false;
        }
        showToast(msg, 'error');
        return { ok: false };
      }

      var assocBtn = el('btn-pairing-associate');
      var dissocBtn = el('btn-pairing-dissociate');
      state.pairingActionInFlight = true;
      if (assocBtn) assocBtn.disabled = true;
      if (dissocBtn) dissocBtn.disabled = true;

      var res;
      try {
        res = await cameraApi.associateDevice(targetCamId, { deviceId: deviceId });
      } finally {
        state.pairingActionInFlight = false;
        if (assocBtn) assocBtn.disabled = false;
        if (dissocBtn) dissocBtn.disabled = false;
      }
      if (state.disposed) return { ok: false, stale: true };

      if (res && res.ok && res.data && res.data.success) {
        var switchingHost = Boolean(targetCam && targetCam.deviceId && targetCam.deviceId !== deviceId);
        if (switchingHost) {
          abortCameraCommandRequest(targetCamId);
          delete state.commandUiByCameraId[targetCamId];
          if (state.activeCameraId === targetCamId) {
            await closePlayerModal('device_binding_changed');
          }
        }
        showToast('Camera bound to selected Android device.', 'success');
        await Promise.all([refreshCameras(true), refreshDevices(true)]);
        if (!state.disposed && myGen === state.pairingOpGen && state.pairingState.cameraId === targetCamId) {
          openPairingModal(targetCamId);
        }
        return { ok: true };
      }
      var err = cameraApi.normalizeCameraError(res);
      if (errBox && state.pairingState.cameraId === targetCamId) {
        errBox.textContent = err.message;
        errBox.hidden = false;
      }
      showToast(err.message, 'error');
      return { ok: false, code: err.code, message: err.message };
    }

    function openDissociateConfirm() {
      var targetCamId = state.pairingState.cameraId;
      if (!targetCamId) return;
      var cam = findCameraById(targetCamId);
      if (!cam || !cam.deviceId) return;
      var confirmPanel = el('pairing-dissociate-confirm');
      var textEl = el('pairing-dissociate-confirm-text');
      if (textEl) {
        var devName = (cam.device && cam.device.deviceName) || maskSafeRef(cam.deviceId);
        var topology = summarizeMultiCameraTopology(state.cameras);
        var sharedCount = topology.deviceShareCounts[cam.deviceId] || 1;
        var extra = sharedCount > 1
          ? ' Other cameras bound to ' + devName + ' remain connected.'
          : '';
        textEl.textContent =
          'Confirm unlinking "' + (cam.cameraName || cam.id) + '" from "' + devName + '". This sets only this camera Offline, cancels its pending commands, closes its active viewer sessions, and preserves the Android phone and Storage servers.' + extra;
      }
      if (confirmPanel) {
        confirmPanel.hidden = false;
      } else {
        void confirmDissociateDevice();
      }
    }

    async function confirmDissociateDevice() {
      if (!cameraApi || state.disposed || !state.pairingState.cameraId || state.pairingActionInFlight) {
        return { ok: false };
      }
      var targetCamId = state.pairingState.cameraId;
      var myGen = state.pairingOpGen;
      var errBox = el('pairing-error-box');
      if (errBox) {
        errBox.hidden = true;
        errBox.textContent = '';
      }

      var assocBtn = el('btn-pairing-associate');
      var dissocBtn = el('btn-pairing-dissociate');
      var confirmBtn = el('btn-confirm-dissociate-device');
      state.pairingActionInFlight = true;
      if (assocBtn) assocBtn.disabled = true;
      if (dissocBtn) dissocBtn.disabled = true;
      if (confirmBtn) {
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Unlinking...';
      }

      var res;
      try {
        res = await cameraApi.dissociateDevice(targetCamId);
      } finally {
        state.pairingActionInFlight = false;
        if (assocBtn) assocBtn.disabled = false;
        if (dissocBtn) dissocBtn.disabled = false;
        if (confirmBtn) {
          confirmBtn.disabled = false;
          confirmBtn.textContent = 'Confirm Unlink Host';
        }
      }
      if (state.disposed) return { ok: false, stale: true };

      if (res && res.ok && res.data && res.data.success) {
        abortCameraCommandRequest(targetCamId);
        delete state.commandUiByCameraId[targetCamId];
        if (state.activeCameraId === targetCamId) {
          await closePlayerModal('device_dissociated');
        }
        hideDissociateConfirmPanel();
        showToast('Device binding removed from camera.', 'success');
        await Promise.all([refreshCameras(true), refreshDevices(true)]);
        if (!state.disposed && myGen === state.pairingOpGen && state.pairingState.cameraId === targetCamId) {
          openPairingModal(targetCamId);
        }
        return { ok: true };
      }
      var err = cameraApi.normalizeCameraError(res);
      if (errBox && state.pairingState.cameraId === targetCamId) {
        errBox.textContent = err.message;
        errBox.hidden = false;
      }
      showToast(err.message, 'error');
      return { ok: false, code: err.code, message: err.message };
    }

    async function handleConfirmDeleteCamera() {
      if (!cameraApi || state.disposed || !state.deleteTargetCameraId || state.deleteInFlight) {
        return { ok: false };
      }
      var targetId = state.deleteTargetCameraId;
      var myDeleteGen = state.deleteOpGen;
      var submitBtn = el('btn-confirm-delete-camera');
      var inputEl = el('delete-camera-confirm-input');
      var errBox = el('camera-delete-error');
      if (errBox) {
        errBox.hidden = true;
        errBox.textContent = '';
      }

      state.deleteInFlight = true;
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'Unregistering...';
      }
      if (inputEl) inputEl.disabled = true;

      var res;
      try {
        res = await cameraApi.unregisterCamera(targetId);
      } finally {
        state.deleteInFlight = false;
        if (inputEl) inputEl.disabled = false;
      }

      if (state.disposed) return { ok: false, stale: true };

      if (res && res.ok && res.data && res.data.success) {
        abortCameraCommandRequest(targetId);
        delete state.commandUiByCameraId[targetId];
        delete state.actionInFlight[targetId];
        if (state.selectedFocusCameraId === targetId) state.selectedFocusCameraId = null;
        if (state.lastViewedCameraId === targetId) state.lastViewedCameraId = null;
        if (state.activeCameraId === targetId) {
          await closePlayerModal('camera_unregistered');
        }
        if (state.cameras.length <= 1 && state.cameraPage > 1) {
          state.cameraPage -= 1;
        }
        closeDeleteModal();
        showToast('Camera unregistered cleanly.', 'success');
        await Promise.all([refreshCameras(true), refreshDevices(true)]);
        return { ok: true };
      }

      var msg = cameraApi.normalizeCameraError(res).message;
      if (myDeleteGen === state.deleteOpGen && state.deleteTargetCameraId === targetId) {
        var cam = findCameraById(targetId);
        var expected = cam ? ((cam.cameraName || '') + ' DELETE') : '';
        if (submitBtn) {
          submitBtn.textContent = 'Unregister Camera';
          submitBtn.disabled = !inputEl || !expected || inputEl.value !== expected;
        }
        if (errBox) {
          errBox.textContent = msg;
          errBox.hidden = false;
        }
      }
      return { ok: false, message: msg };
    }

    // -----------------------------------------------------------------------
    // PHASE 23.2 (A): MULTI-CAMERA HEALTH & SIGNALING DIAGNOSTICS
    // -----------------------------------------------------------------------
    function renderDiagnosticsGrid() {
      var grid = el('camera-diagnostics-grid');
      var checkedEl = el('diagnostics-last-checked');
      if (checkedEl) {
        checkedEl.textContent = state.diagnosticsState.lastCheckedAt
          ? 'Checked ' + formatRelativeTime(state.diagnosticsState.lastCheckedAt)
          : 'Not refreshed yet';
      }
      if (!grid) return;

      if (state.diagnosticsState.loading && state.diagnosticsState.items.length === 0) {
        grid.innerHTML = '<div class="camera-empty-box">Running non-secret status and signaling diagnostics...</div>';
        return;
      }
      if (state.diagnosticsState.errorMessage) {
        grid.innerHTML = '<div class="alert alert-error">' + escapeHtml(state.diagnosticsState.errorMessage) + '</div>';
        return;
      }
      if (state.cameras.length === 0) {
        grid.innerHTML = '<div class="camera-empty-box">Register a camera to inspect host heartbeat health and signaling connectivity.</div>';
        return;
      }
      if (state.diagnosticsState.items.length === 0) {
        grid.innerHTML = '<div class="camera-empty-box">Click Run Diagnostics to query per-camera host and signaling health.</div>';
        return;
      }

      grid.innerHTML = state.diagnosticsState.items.map(function (item) {
        return (
          '<article class="camera-diag-card">' +
            '<div class="camera-diag-card-head">' +
              '<div>' +
                '<strong style="font-size: var(--font-size-body-sm); color: var(--color-text-primary);">' + escapeHtml(item.cameraName) + '</strong>' +
                '<div class="camera-id-mono">' + escapeHtml(item.deviceName) + '</div>' +
              '</div>' +
              '<span class="camera-state-badge ' + escapeHtml(item.deviceHealth.toneClass) + '">' + escapeHtml(item.deviceHealth.statusLabel) + '</span>' +
            '</div>' +
            '<div class="camera-truth-panel" style="margin-bottom: 0; background: #FFFFFF;">' +
              '<div class="camera-truth-row">' +
                '<span class="camera-truth-label">Host Heartbeat</span>' +
                '<span class="camera-truth-value">' + escapeHtml(item.deviceHealth.lastSeenText) + '</span>' +
              '</div>' +
              '<div class="camera-truth-row">' +
                '<span class="camera-truth-label">Signaling WS</span>' +
                '<span class="camera-truth-value">' + escapeHtml(item.signalingHealth.label) + '</span>' +
              '</div>' +
              '<div class="camera-truth-row">' +
                '<span class="camera-truth-label">Viewer Occupancy</span>' +
                '<span class="camera-truth-value">' + escapeHtml(item.viewerSlots.slotsText) + '</span>' +
              '</div>' +
              '<div class="camera-truth-row">' +
                '<span class="camera-truth-label">Media Contract</span>' +
                '<span class="camera-truth-value">' + escapeHtml(item.mediaContract.codecLabel + ' | ' + item.mediaContract.audioLabel) + '</span>' +
              '</div>' +
              '<div class="camera-truth-row">' +
                '<span class="camera-truth-label">Control Intent</span>' +
                '<span class="camera-truth-value">' + escapeHtml(item.deviceHealth.commandText) + '</span>' +
              '</div>' +
            '</div>' +
          '</article>'
        );
      }).join('');
    }

    async function refreshDiagnostics() {
      if (!cameraApi || typeof cameraApi.getCameraStatus !== 'function' || typeof cameraApi.getCameraSignalingState !== 'function') {
        return;
      }
      if (state.cameras.length === 0) {
        state.diagnosticsState.items = [];
        state.diagnosticsState.loading = false;
        state.diagnosticsState.errorMessage = '';
        renderDiagnosticsGrid();
        return;
      }

      state.diagnosticsState.loading = true;
      state.diagnosticsState.errorMessage = '';
      renderDiagnosticsGrid();

      try {
        var targets = state.cameras.slice(0, 12);
        var results = await Promise.all(targets.map(async function (cam) {
          var statusRes = await cameraApi.getCameraStatus(cam.id);
          var sigRes = await cameraApi.getCameraSignalingState(cam.id);
          var stPayload = (statusRes && statusRes.ok && statusRes.data && statusRes.data.data) ? statusRes.data.data : {};
          var sigPayload = (sigRes && sigRes.ok && sigRes.data && sigRes.data.data) ? sigRes.data.data : {};
          return summarizeCameraDiagnostics(cam, stPayload, sigPayload);
        }));
        state.diagnosticsState.items = results;
        state.diagnosticsState.lastCheckedAt = new Date().toISOString();
      } catch (err) {
        state.diagnosticsState.errorMessage = (err && err.message) ? err.message : 'Diagnostics refresh failed.';
      } finally {
        state.diagnosticsState.loading = false;
        renderDiagnosticsGrid();
      }
    }

    // -----------------------------------------------------------------------
    // PHASE 23.2 (B): ACTIVE & RECENT VIEWER SESSIONS + SAFE REVOCATION
    // -----------------------------------------------------------------------
    function formatTimestampShort(isoStr) {
      if (!isoStr) return '--';
      var ms = Date.parse(isoStr);
      if (!Number.isFinite(ms)) return '--';
      return new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
    }

    function findSessionById(sessionId) {
      var list = state.sessionsState.sessions || [];
      for (var i = 0; i < list.length; i += 1) {
        if (list[i] && list[i].sessionId === sessionId) return list[i];
      }
      return null;
    }

    function renderSessionsPanel() {
      var body = el('camera-sessions-body');
      var activeCountEl = el('sessions-active-count');
      var sigCountEl = el('sessions-signaling-count');
      var evalEl = el('sessions-evaluated-at');
      var pageEl = el('sessions-page-indicator');
      var prevBtn = el('btn-sessions-prev');
      var nextBtn = el('btn-sessions-next');

      if (activeCountEl) activeCountEl.textContent = String(state.sessionsState.activeSessionCount || 0);
      if (sigCountEl) sigCountEl.textContent = String(state.sessionsState.signalingConnectedCount || 0);
      if (evalEl) {
        evalEl.textContent = state.sessionsState.evaluatedAt
          ? 'Checked: ' + formatRelativeTime(state.sessionsState.evaluatedAt)
          : 'Checked: --';
      }
      if (pageEl) pageEl.textContent = 'Page ' + String(state.sessionsState.page || 1);
      if (prevBtn) prevBtn.disabled = (state.sessionsState.page || 1) <= 1 || state.sessionsState.loading;
      if (nextBtn) nextBtn.disabled = !state.sessionsState.hasMore || state.sessionsState.loading;

      if (!body) return;

      if (state.sessionsState.loading && state.sessionsState.sessions.length === 0) {
        body.innerHTML = '<div class="camera-empty-box">Loading viewer session records...</div>';
        return;
      }

      if (state.sessionsState.errorMessage) {
        body.innerHTML = '<div class="alert alert-error">' + escapeHtml(state.sessionsState.errorMessage) + '</div>';
        return;
      }

      var sessions = state.sessionsState.sessions || [];
      if (sessions.length === 0) {
        body.innerHTML =
          '<div class="camera-empty-box">' +
            'No viewer sessions match the current filter. Start a live view or enable Include Expired, Revoked &amp; Ended to review historical authorizations.' +
          '</div>';
        return;
      }

      var rowsHtml = sessions.map(function (sess) {
        var classified = classifySessionTruthfulState(sess);
        var isRevokingThis = state.revokingSessionId === sess.sessionId;
        var actionCell = classified.canRevoke
          ? '<button type="button" class="btn btn-sm camera-btn-danger" data-action="open-revoke-session" data-session-id="' + escapeHtml(sess.sessionId) + '"' + (isRevokingThis ? ' disabled' : '') + '>' +
              (isRevokingThis ? 'Revoking...' : 'Revoke') +
            '</button>'
          : '<span class="camera-id-mono">' + escapeHtml(classified.label) + '</span>';

        return (
          '<tr>' +
            '<td data-label="Camera"><strong>' + escapeHtml(sess.cameraName || sess.cameraId) + '</strong></td>' +
            '<td data-label="Session Ref"><span class="camera-id-mono">' + escapeHtml(sess.sessionRef || sess.sessionId) + '</span></td>' +
            '<td data-label="Session &amp; Signaling State">' +
              '<span class="camera-state-badge ' + escapeHtml(classified.badgeClass) + '">' + escapeHtml(classified.label) + '</span>' +
              '<div class="form-helper" style="margin-top: 3px;">' + escapeHtml(classified.hint) + '</div>' +
            '</td>' +
            '<td data-label="Transport"><span class="camera-id-mono">' + escapeHtml(sess.transportType || 'P2P') + '</span></td>' +
            '<td data-label="Created"><span class="camera-id-mono">' + escapeHtml(formatTimestampShort(sess.createdAt || sess.startedAt)) + '</span></td>' +
            '<td data-label="Expires"><span class="camera-id-mono">' + escapeHtml(formatTimestampShort(sess.expiresAt)) + '</span></td>' +
            '<td data-label="Action" class="camera-table-action-cell camera-session-action-cell">' + actionCell + '</td>' +
          '</tr>'
        );
      }).join('');

      body.innerHTML =
        '<div class="camera-table-wrap">' +
          '<table class="camera-data-table">' +
            '<thead>' +
              '<tr>' +
                '<th>Camera</th>' +
                '<th>Session Ref</th>' +
                '<th>Session &amp; Signaling State</th>' +
                '<th>Transport</th>' +
                '<th>Created</th>' +
                '<th>Expires</th>' +
                '<th>Action</th>' +
              '</tr>' +
            '</thead>' +
            '<tbody>' + rowsHtml + '</tbody>' +
          '</table>' +
        '</div>';
    }

    function abortSessionsRequests() {
      state.sessionsOpGen += 1;
      state.revokeOpGen += 1;
      if (state.sessionsAbortController && typeof state.sessionsAbortController.abort === 'function') {
        try { state.sessionsAbortController.abort(); } catch (_) {}
      }
      state.sessionsAbortController = null;
      if (state.revokeAbortController && typeof state.revokeAbortController.abort === 'function') {
        try { state.revokeAbortController.abort(); } catch (_) {}
      }
      state.revokeAbortController = null;
      state.sessionsState.loading = false;
      state.revokingSessionId = null;
    }

    async function refreshSessions(silent) {
      if (!cameraApi || typeof cameraApi.listViewingSessions !== 'function' || state.disposed) return;
      state.sessionsOpGen += 1;
      var mySessionsGen = state.sessionsOpGen;
      var myMutationSeq = state.sessionsMutationSeq;
      if (state.sessionsAbortController && typeof state.sessionsAbortController.abort === 'function') {
        try { state.sessionsAbortController.abort(); } catch (_) {}
      }
      var ac = typeof AbortController === 'function' ? new AbortController() : null;
      state.sessionsAbortController = ac;

      if (!silent) {
        state.sessionsState.loading = true;
        renderSessionsPanel();
      }
      state.sessionsState.errorMessage = '';

      var query = {
        cameraId: state.sessionsState.cameraId || undefined,
        status: state.sessionsState.status || undefined,
        includeInactive: state.sessionsState.includeInactive,
        page: state.sessionsState.page,
        limit: state.sessionsState.limit
      };
      var res;
      try {
        res = await cameraApi.listViewingSessions(query, ac ? { signal: ac.signal } : undefined);
      } catch (err) {
        res = {
          ok: false,
          aborted: Boolean(err && err.name === 'AbortError'),
          status: 0,
          data: { success: false, error: { code: err && err.name === 'AbortError' ? 'REQUEST_ABORTED' : 'NETWORK_ERROR', message: err && err.message ? err.message : 'Unable to load viewer sessions.' } }
        };
      }

      if (state.disposed || mySessionsGen !== state.sessionsOpGen || myMutationSeq < state.sessionsMutationSeq) {
        return;
      }
      state.sessionsAbortController = null;
      state.sessionsState.loading = false;
      if (res && res.aborted) return;

      if (res && res.ok && res.data && res.data.success && res.data.data) {
        var dPayload = res.data.data;
        state.sessionsState.sessions = Array.isArray(dPayload.sessions) ? dPayload.sessions : [];
        state.sessionsState.totalCount = typeof dPayload.totalCount === 'number' ? dPayload.totalCount : state.sessionsState.sessions.length;
        state.sessionsState.activeSessionCount = typeof dPayload.activeSessionCount === 'number' ? dPayload.activeSessionCount : 0;
        state.sessionsState.signalingConnectedCount = typeof dPayload.signalingConnectedCount === 'number' ? dPayload.signalingConnectedCount : 0;
        state.sessionsState.hasMore = Boolean(dPayload.hasMore);
        state.sessionsState.evaluatedAt = dPayload.evaluatedAt || new Date().toISOString();
        renderSessionsPanel();
        return;
      }

      var err = cameraApi.normalizeCameraError(res);
      state.sessionsState.errorMessage = err.message;
      renderSessionsPanel();
    }

    function openRevokeSessionModal(sessionId) {
      var session = findSessionById(sessionId);
      var modal = el('camera-revoke-session-modal');
      if (!session || !modal) return;
      state.revokeOpGen += 1;
      state.revokeSessionTarget = session;
      var classified = classifySessionTruthfulState(session);

      var camEl = el('revoke-session-camera-name');
      var refEl = el('revoke-session-ref');
      var stEl = el('revoke-session-state');
      var expEl = el('revoke-session-expires');
      var reasonEl = el('revoke-session-reason-input');
      var errEl = el('camera-revoke-session-error');
      var confirmBtn = el('btn-confirm-revoke-session');

      if (camEl) camEl.textContent = session.cameraName || session.cameraId;
      if (refEl) refEl.textContent = session.sessionRef || session.sessionId;
      if (stEl) stEl.textContent = classified.label;
      if (expEl) expEl.textContent = formatTimestampShort(session.expiresAt);
      if (reasonEl) reasonEl.value = 'REVOKED_BY_OWNER';
      if (errEl) {
        errEl.hidden = true;
        errEl.textContent = '';
      }
      if (confirmBtn) confirmBtn.disabled = false;
      modal.hidden = false;
    }

    function closeRevokeSessionModal() {
      state.revokeOpGen += 1;
      if (state.revokeAbortController && typeof state.revokeAbortController.abort === 'function') {
        try { state.revokeAbortController.abort(); } catch (_) {}
      }
      state.revokeAbortController = null;
      state.revokeSessionTarget = null;
      var modal = el('camera-revoke-session-modal');
      if (modal) modal.hidden = true;
    }

    async function handleConfirmRevokeSession() {
      var target = state.revokeSessionTarget;
      if (!cameraApi || !target || state.revokingSessionId || state.disposed) return;
      var confirmBtn = el('btn-confirm-revoke-session');
      var errEl = el('camera-revoke-session-error');
      var reasonEl = el('revoke-session-reason-input');
      var reason = reasonEl && safeTrim(reasonEl.value) ? safeTrim(reasonEl.value) : 'REVOKED_BY_OWNER';

      state.revokeOpGen += 1;
      var myRevokeGen = state.revokeOpGen;
      var ac = typeof AbortController === 'function' ? new AbortController() : null;
      state.revokeAbortController = ac;
      state.revokingSessionId = target.sessionId;
      if (confirmBtn) confirmBtn.disabled = true;
      if (errEl) errEl.hidden = true;

      try {
        var res = await cameraApi.revokeViewingSession(
          target.cameraId,
          target.sessionId,
          reason,
          ac ? { signal: ac.signal } : undefined
        );
        if (state.disposed || myRevokeGen !== state.revokeOpGen) return;
        if (res && res.ok && res.data && res.data.success) {
          state.sessionsMutationSeq += 1;
          var payload = res.data.data || {};
          closeRevokeSessionModal();
          if (payload.alreadyRevoked) {
            showToast('Viewing session was already revoked on server.', 'success');
          } else if (payload.alreadyEnded) {
            showToast('Viewing session had already ended or expired (' + (payload.status || 'ENDED') + ').', 'success');
          } else {
            showToast('Viewing session revoked cleanly. Camera host capture unaffected.', 'success');
          }
          await Promise.all([refreshSessions(true), refreshCameras(true)]);
          return;
        }
        var err = cameraApi.normalizeCameraError(res);
        if (errEl) {
          errEl.textContent = err.message;
          errEl.hidden = false;
        }
      } finally {
        if (myRevokeGen === state.revokeOpGen) {
          state.revokingSessionId = null;
          state.revokeAbortController = null;
          if (confirmBtn) confirmBtn.disabled = false;
        }
      }
    }

    // -----------------------------------------------------------------------
    // PHASE 23.2 (C): HISTORICAL USAGE & STREAMING MINUTES ANALYTICS
    // -----------------------------------------------------------------------
    function computeUsageWindowDates() {
      var preset = state.usageState.windowPreset || '30d';
      if (preset === 'all') {
        return { from: undefined, to: undefined, windowLabel: 'All Recorded Time' };
      }
      if (preset === 'custom') {
        return {
          from: safeTrim(state.usageState.fromDate) || undefined,
          to: safeTrim(state.usageState.toDate) || undefined,
          windowLabel: 'Custom UTC Range'
        };
      }
      var days = preset === '7d' ? 7 : 30;
      var now = new Date();
      var start = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
      return {
        from: start.toISOString(),
        to: now.toISOString(),
        windowLabel: preset === '7d' ? 'Last 7 Days' : 'Last 30 Days'
      };
    }

    function renderUsagePanel() {
      var periodEl = el('usage-period-label');
      var noticeEl = el('usage-metering-notice');
      var bannerEl = el('usage-metering-banner');
      var minEl = el('stat-usage-minutes');
      var minSubEl = el('stat-usage-minutes-sub');
      var hrsEl = el('stat-usage-hours');
      var bytesEl = el('stat-usage-turn-bytes');
      var sessEl = el('stat-usage-sessions');
      var entSubEl = el('stat-usage-entitlement-sub');
      var bodyEl = el('camera-usage-body');
      var pageEl = el('usage-page-indicator');
      var prevBtn = el('btn-usage-prev');
      var nextBtn = el('btn-usage-next');

      var winDates = computeUsageWindowDates();
      var pres = computeUsagePresentation(state.usageState.data, { windowLabel: winDates.windowLabel });

      if (periodEl) periodEl.textContent = pres.periodText;
      if (noticeEl) noticeEl.textContent = state.usageState.errorMessage || pres.noticeText;
      if (bannerEl) {
        bannerEl.className = state.usageState.errorMessage ? 'alert alert-error' : 'alert alert-info';
      }
      if (minEl) minEl.textContent = pres.streamingMinutesText;
      if (minSubEl) minSubEl.textContent = pres.streamingSecondsSub;
      if (hrsEl) hrsEl.textContent = pres.activeHoursText;
      if (bytesEl) bytesEl.textContent = pres.turnBytesText;
      if (sessEl) sessEl.textContent = pres.sessionsText;
      if (entSubEl) entSubEl.textContent = pres.entitlementSummaryText;

      var hasMore = Boolean(state.usageState.data && state.usageState.data.hasMore);
      if (pageEl) pageEl.textContent = 'Page ' + String(state.usageState.page || 1);
      if (prevBtn) prevBtn.disabled = (state.usageState.page || 1) <= 1 || state.usageState.loading;
      if (nextBtn) nextBtn.disabled = !hasMore || state.usageState.loading;

      if (!bodyEl) return;

      if (state.usageState.loading && !state.usageState.data) {
        bodyEl.innerHTML = '<div class="camera-empty-box">Loading metered usage records...</div>';
        return;
      }

      if (state.usageState.errorMessage) {
        bodyEl.innerHTML = '<div class="alert alert-error">' + escapeHtml(state.usageState.errorMessage) + '</div>';
        return;
      }

      var records = state.usageState.data && Array.isArray(state.usageState.data.usageRecords)
        ? state.usageState.data.usageRecords
        : [];
      if (records.length === 0) {
        bodyEl.innerHTML =
          '<div class="camera-empty-box">' +
            'No CameraUsageRecord rows were returned for this period. Unpopulated metering is not reported as zero playback minutes.' +
          '</div>';
        return;
      }

      var rowsHtml = records.map(function (rec) {
        var displayVal = rec.quantity !== undefined && rec.quantity !== null ? String(rec.quantity) : '0';
        if (rec.category === 'STREAMING_SECONDS') {
          var recMins = Math.round((Number(displayVal) / 60) * 100) / 100;
          displayVal = displayVal + ' s (' + recMins + ' min)';
        }
        return (
          '<tr>' +
            '<td data-label="Measurement Period (UTC)"><span class="camera-id-mono">' + escapeHtml(formatTimestampShort(rec.periodStart)) + ' to ' + escapeHtml(formatTimestampShort(rec.periodEnd)) + '</span></td>' +
            '<td data-label="Camera Scope">' + escapeHtml(rec.cameraName || rec.cameraInstanceId || 'Account Level') + '</td>' +
            '<td data-label="Category"><span class="camera-state-badge camera-state-badge--neutral">' + escapeHtml(rec.category) + '</span></td>' +
            '<td data-label="Metered Quantity"><span class="camera-id-mono">' + escapeHtml(displayVal) + '</span></td>' +
            '<td data-label="Unit"><span class="camera-id-mono">' + escapeHtml(rec.unit || '--') + '</span></td>' +
          '</tr>'
        );
      }).join('');

      bodyEl.innerHTML =
        '<div class="camera-table-wrap">' +
          '<table class="camera-data-table">' +
            '<thead>' +
              '<tr>' +
                '<th>Measurement Period (UTC)</th>' +
                '<th>Camera Scope</th>' +
                '<th>Category</th>' +
                '<th>Metered Quantity</th>' +
                '<th>Unit</th>' +
              '</tr>' +
            '</thead>' +
            '<tbody>' + rowsHtml + '</tbody>' +
          '</table>' +
        '</div>';
    }

    async function refreshUsage() {
      if (!cameraApi || typeof cameraApi.getUsageRecords !== 'function') return;
      state.usageState.loading = true;
      state.usageState.errorMessage = '';
      renderUsagePanel();

      var winDates = computeUsageWindowDates();
      var res = await cameraApi.getUsageRecords({
        cameraId: state.usageState.cameraId || undefined,
        category: state.usageState.category || 'ALL',
        from: winDates.from,
        to: winDates.to,
        page: state.usageState.page,
        limit: state.usageState.limit
      });
      state.usageState.loading = false;

      if (res && res.ok && res.data && res.data.success && res.data.data) {
        state.usageState.data = res.data.data;
        renderUsagePanel();
        return;
      }

      var err = cameraApi.normalizeCameraError(res);
      state.usageState.errorMessage = err.message;
      renderUsagePanel();
    }

    function handleAuthSessionEnded() {
      state.refreshCamerasGen += 1;
      state.pairingOpGen += 1;
      state.deleteOpGen += 1;
      state.settingsOpGen += 1;
      state.registerInFlight = false;
      state.pairingActionInFlight = false;
      state.deleteInFlight = false;
      abortCamerasRequest();
      abortSettingsRequest();
      abortSessionsRequests();
      abortAllCameraCommands();
      closeRegisterModal();
      closeSettingsModal();
      closeRevokeSessionModal();
      closePairingModal();
      closeDeleteModal();
      if (state.monitorPoller && typeof state.monitorPoller.stop === 'function') {
        state.monitorPoller.stop();
      }
      state.monitorState.stoppedFatal = true;
      if (state.pollTimer) {
        clearTimeout(state.pollTimer);
        clearInterval(state.pollTimer);
        state.pollTimer = null;
      }
      var modal = el('camera-player-modal');
      if (modal) modal.hidden = true;
      void stopActiveStream('auth_session_ended');
      renderGrid();
    }

    function cleanupOnExit() {
      state.disposed = true;
      state.liveViewerOpGen += 1;
      state.refreshCamerasGen += 1;
      state.pairingOpGen += 1;
      state.deleteOpGen += 1;
      state.settingsOpGen += 1;
      state.registerInFlight = false;
      state.pairingActionInFlight = false;
      state.deleteInFlight = false;
      abortPreFlight();
      abortCamerasRequest();
      abortSettingsRequest();
      abortSessionsRequests();
      abortAllCameraCommands();
      scrubPairingState();
      closeRegisterModal();
      closeSettingsModal();
      closeRevokeSessionModal();
      closePairingModal();
      closeDeleteModal();
      if (state.monitorPoller && typeof state.monitorPoller.dispose === 'function') {
        state.monitorPoller.dispose();
        state.monitorPoller = null;
      }
      if (state.pollTimer) {
        clearTimeout(state.pollTimer);
        clearInterval(state.pollTimer);
        state.pollTimer = null;
      }
      stopStatsPolling();
      if (state.activeReceiver && typeof state.activeReceiver.stop === 'function') {
        try {
          var prevCam = state.activeCameraId || state.lastViewedCameraId;
          var exitStop = state.activeReceiver.stop('page_exit');
          if (exitStop && exitStop.sessionIdToRevoke && !exitStop.terminatedOverSignaling && cameraApi && typeof cameraApi.revokeViewingSession === 'function' && prevCam) {
            cameraApi.revokeViewingSession(prevCam, exitStop.sessionIdToRevoke, 'page_exit').catch(function () {});
          }
        } catch (_) {}
      }
      if (state.activeMount && typeof state.activeMount.unmount === 'function') {
        try {
          state.activeMount.unmount();
        } catch (_) {}
      } else if (state.activeReceiver && typeof state.activeReceiver.dispose === 'function') {
        state.activeReceiver.dispose();
      }
      if (win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('pagehide', cleanupOnExit);
        win.removeEventListener('beforeunload', cleanupOnExit);
        win.removeEventListener('zdex:auth-session-ended', handleAuthSessionEnded);
      }
      state.activeMount = null;
      state.activeReceiver = null;
      state.activeCameraId = null;
      state.playerEnded = false;
    }

    function bindEvents() {
      if (!doc) return;

      // Global delegated click handling (CSP script-src 'self' safe)
      doc.addEventListener('click', function (ev) {
        var target = ev.target && ev.target.closest ? ev.target.closest('[data-action], [data-camera-filter], [data-device-filter]') : null;
        if (!target) {
          if (state.openMenuCameraId) closeAllCardMenus();
          return;
        }

        var filterAttr = target.getAttribute('data-camera-filter');
        if (filterAttr) {
          state.filterStatus = filterAttr.toUpperCase();
          renderGrid();
          return;
        }

        var deviceFilterAttr = target.getAttribute('data-device-filter');
        if (deviceFilterAttr) {
          state.devicesState.filterMode = deviceFilterAttr.toUpperCase();
          renderDevicesPanel();
          return;
        }

        var action = target.getAttribute('data-action');
        var cameraId = target.getAttribute('data-camera-id');
        var deviceId = target.getAttribute('data-device-id');

        if (action === 'toggle-menu') {
          ev.stopPropagation();
          var menus = doc.querySelectorAll('.camera-menu-dropdown');
          var menu = null;
          for (var mIdx = 0; mIdx < menus.length; mIdx += 1) {
            if (menus[mIdx] && menus[mIdx].getAttribute('data-menu-camera-id') === cameraId) {
              menu = menus[mIdx];
              break;
            }
          }
          var wasHidden = menu ? menu.hidden : true;
          closeAllCardMenus();
          if (menu && wasHidden) {
            menu.hidden = false;
            target.setAttribute('aria-expanded', 'true');
            state.openMenuCameraId = cameraId;
          }
          return;
        }

        closeAllCardMenus();

        if (action === 'open-register') openRegisterModal('');
        else if (action === 'open-register-for-device' && deviceId) openRegisterModal(deviceId);
        else if (action === 'close-register') closeRegisterModal();
        else if (action === 'retry-cameras') refreshCameras(false);
        else if (action === 'retry-devices') refreshDevices(false);
        else if (action === 'open-onboarding') openOnboardingModal();
        else if (action === 'close-onboarding') closeOnboardingModal();
        else if (action === 'open-register-from-guide') {
          closeOnboardingModal();
          openRegisterModal('');
        } else if (action === 'view-live' && cameraId) openLiveViewer(cameraId);
        else if (action === 'open-settings' && cameraId) openSettingsModal(cameraId);
        else if (action === 'close-settings') closeSettingsModal();
        else if (action === 'open-pairing' && cameraId) openPairingModal(cameraId);
        else if (action === 'close-pairing') closePairingModal();
        else if (action === 'open-delete' && cameraId) openDeleteModal(cameraId);
        else if (action === 'close-delete') closeDeleteModal();
        else if (action === 'open-revoke-session') {
          var sid = target.getAttribute('data-session-id');
          if (sid) openRevokeSessionModal(sid);
        } else if (action === 'close-revoke-session') {
          closeRevokeSessionModal();
        } else if (action === 'close-command-modal') {
          closeCommandModal();
        } else if ((action === 'start-camera' || action === 'stop-camera') && cameraId) {
          openCommandModal(cameraId, action);
        } else if (action === 'reset-filters') {
          state.filterStatus = 'ALL';
          state.filterDevice = 'ALL';
          state.searchQuery = '';
          var searchEl = el('camera-search-input');
          if (searchEl) searchEl.value = '';
          var hostFilterEl = el('camera-device-filter');
          if (hostFilterEl) hostFilterEl.value = 'ALL';
          renderGrid();
        } else if (action === 'reset-device-filters') {
          state.devicesState.filterMode = 'ALL';
          state.devicesState.searchQuery = '';
          var devSearchEl = el('device-search-input');
          if (devSearchEl) devSearchEl.value = '';
          renderDevicesPanel();
        }
      });

      var searchInput = el('camera-search-input');
      if (searchInput) {
        searchInput.addEventListener('input', function () {
          state.searchQuery = searchInput.value || '';
          renderGrid();
        });
      }

      var hostFilterSel = el('camera-device-filter');
      if (hostFilterSel) {
        hostFilterSel.addEventListener('change', function () {
          state.filterDevice = hostFilterSel.value || 'ALL';
          renderGrid();
        });
      }

      var btnCamPrev = el('btn-cameras-prev');
      if (btnCamPrev) {
        btnCamPrev.addEventListener('click', function () {
          if ((state.cameraPage || 1) > 1 && !state.loading) {
            state.cameraPage -= 1;
            void refreshCameras(false);
          }
        });
      }

      var btnCamNext = el('btn-cameras-next');
      if (btnCamNext) {
        btnCamNext.addEventListener('click', function () {
          if (state.cameraHasMore && !state.loading) {
            state.cameraPage += 1;
            void refreshCameras(false);
          }
        });
      }

      var deviceSearchInput = el('device-search-input');
      if (deviceSearchInput) {
        deviceSearchInput.addEventListener('input', function () {
          state.devicesState.searchQuery = deviceSearchInput.value || '';
          renderDevicesPanel();
        });
      }

      var btnRefresh = el('btn-refresh-cameras');
      if (btnRefresh) {
        btnRefresh.addEventListener('click', function () {
          if (state.monitorPoller && state.initialized) {
            void state.monitorPoller.triggerNow();
          } else {
            void refreshCameras(false);
          }
        });
      }

      var btnRefreshDevices = el('btn-refresh-devices');
      if (btnRefreshDevices) {
        btnRefreshDevices.addEventListener('click', function () {
          refreshDevices(false);
        });
      }

      var btnOpenGuide = el('btn-open-onboarding-modal');
      if (btnOpenGuide) btnOpenGuide.addEventListener('click', openOnboardingModal);

      var btnOpenReg = el('btn-open-register-modal');
      if (btnOpenReg) {
        btnOpenReg.addEventListener('click', function () {
          openRegisterModal('');
        });
      }

      var regForm = el('camera-register-form');
      if (regForm) regForm.addEventListener('submit', handleRegisterSubmit);

      var settingsForm = el('camera-settings-form');
      if (settingsForm) settingsForm.addEventListener('submit', handleSettingsSubmit);

      var btnGenPairing = el('btn-generate-pairing-challenge');
      if (btnGenPairing) btnGenPairing.addEventListener('click', handleGeneratePairingChallenge);

      var btnCopyPairing = el('btn-copy-pairing-token');
      if (btnCopyPairing) {
        btnCopyPairing.addEventListener('click', function () {
          if (!state.pairingState.token || !win || !win.navigator || !win.navigator.clipboard) return;
          win.navigator.clipboard.writeText(state.pairingState.token).then(function () {
            showToast('Pairing token copied to clipboard.', 'success');
          }).catch(function () {});
        });
      }

      var btnClearPairing = el('btn-clear-pairing-token');
      if (btnClearPairing) btnClearPairing.addEventListener('click', scrubPairingState);

      var btnAssoc = el('btn-pairing-associate');
      if (btnAssoc) btnAssoc.addEventListener('click', function () { void handleAssociateDevice(); });

      var btnDissoc = el('btn-pairing-dissociate');
      if (btnDissoc) btnDissoc.addEventListener('click', openDissociateConfirm);

      var btnConfirmDissoc = el('btn-confirm-dissociate-device');
      if (btnConfirmDissoc) btnConfirmDissoc.addEventListener('click', function () { void confirmDissociateDevice(); });

      var btnCancelDissoc = el('btn-cancel-dissociate-device');
      if (btnCancelDissoc) btnCancelDissoc.addEventListener('click', hideDissociateConfirmPanel);

      var deleteInput = el('delete-camera-confirm-input');
      if (deleteInput) {
        deleteInput.addEventListener('input', function () {
          var camera = findCameraById(state.deleteTargetCameraId);
          var expected = camera ? ((camera.cameraName || '') + ' DELETE') : '';
          var submitBtn = el('btn-confirm-delete-camera');
          if (submitBtn) submitBtn.disabled = !expected || deleteInput.value !== expected;
        });
      }

      var btnConfirmDelete = el('btn-confirm-delete-camera');
      if (btnConfirmDelete) btnConfirmDelete.addEventListener('click', handleConfirmDeleteCamera);

      // Phase 23.2 Diagnostics, Sessions, Revocation & Usage controls
      var btnRefreshDiag = el('btn-refresh-diagnostics');
      if (btnRefreshDiag) btnRefreshDiag.addEventListener('click', refreshDiagnostics);

      var btnRefreshSessions = el('btn-refresh-sessions');
      if (btnRefreshSessions) {
        btnRefreshSessions.addEventListener('click', function () {
          refreshSessions(false);
        });
      }

      var sessCamSel = el('sessions-camera-filter');
      if (sessCamSel) {
        sessCamSel.addEventListener('change', function () {
          state.sessionsState.cameraId = sessCamSel.value || '';
          state.sessionsState.page = 1;
          refreshSessions(false);
        });
      }

      var sessStatusSel = el('sessions-status-filter');
      if (sessStatusSel) {
        sessStatusSel.addEventListener('change', function () {
          state.sessionsState.status = sessStatusSel.value || '';
          state.sessionsState.page = 1;
          refreshSessions(false);
        });
      }

      var sessIncCheck = el('sessions-include-inactive');
      if (sessIncCheck) {
        sessIncCheck.addEventListener('change', function () {
          state.sessionsState.includeInactive = Boolean(sessIncCheck.checked);
          state.sessionsState.page = 1;
          refreshSessions(false);
        });
      }

      var btnSessPrev = el('btn-sessions-prev');
      if (btnSessPrev) {
        btnSessPrev.addEventListener('click', function () {
          if (state.sessionsState.page > 1) {
            state.sessionsState.page -= 1;
            refreshSessions(false);
          }
        });
      }

      var btnSessNext = el('btn-sessions-next');
      if (btnSessNext) {
        btnSessNext.addEventListener('click', function () {
          if (state.sessionsState.hasMore) {
            state.sessionsState.page += 1;
            refreshSessions(false);
          }
        });
      }

      var btnConfirmRevoke = el('btn-confirm-revoke-session');
      if (btnConfirmRevoke) btnConfirmRevoke.addEventListener('click', handleConfirmRevokeSession);

      var btnConfirmCommand = el('btn-confirm-camera-command');
      if (btnConfirmCommand) {
        btnConfirmCommand.addEventListener('click', function () {
          void confirmAndExecuteCameraCommand();
        });
      }

      var btnRefreshUsage = el('btn-refresh-usage');
      if (btnRefreshUsage) {
        btnRefreshUsage.addEventListener('click', function () {
          state.usageState.page = 1;
          refreshUsage();
        });
      }

      var usageCamSel = el('usage-camera-filter');
      if (usageCamSel) {
        usageCamSel.addEventListener('change', function () {
          state.usageState.cameraId = usageCamSel.value || '';
          state.usageState.page = 1;
          refreshUsage();
        });
      }

      var usageCatSel = el('usage-category-filter');
      if (usageCatSel) {
        usageCatSel.addEventListener('change', function () {
          state.usageState.category = usageCatSel.value || 'ALL';
          state.usageState.page = 1;
          refreshUsage();
        });
      }

      var usageWindowSel = el('usage-window-select');
      if (usageWindowSel) {
        usageWindowSel.addEventListener('change', function () {
          state.usageState.windowPreset = usageWindowSel.value || '30d';
          var isCustom = state.usageState.windowPreset === 'custom';
          var fromWrap = el('usage-custom-from-wrap');
          var toWrap = el('usage-custom-to-wrap');
          if (fromWrap) fromWrap.hidden = !isCustom;
          if (toWrap) toWrap.hidden = !isCustom;
          if (!isCustom) {
            state.usageState.page = 1;
            refreshUsage();
          }
        });
      }

      var usageFromInput = el('usage-from-date');
      if (usageFromInput) {
        usageFromInput.addEventListener('change', function () {
          state.usageState.fromDate = usageFromInput.value || '';
        });
      }

      var usageToInput = el('usage-to-date');
      if (usageToInput) {
        usageToInput.addEventListener('change', function () {
          state.usageState.toDate = usageToInput.value || '';
        });
      }

      var btnUsagePrev = el('btn-usage-prev');
      if (btnUsagePrev) {
        btnUsagePrev.addEventListener('click', function () {
          if (state.usageState.page > 1) {
            state.usageState.page -= 1;
            refreshUsage();
          }
        });
      }

      var btnUsageNext = el('btn-usage-next');
      if (btnUsageNext) {
        btnUsageNext.addEventListener('click', function () {
          if (state.usageState.data && state.usageState.data.hasMore) {
            state.usageState.page += 1;
            refreshUsage();
          }
        });
      }

      // Player modal controls
      var btnClosePlayer = el('btn-close-player-modal');
      if (btnClosePlayer) {
        btnClosePlayer.addEventListener('click', function () {
          closePlayerModal('viewer_closed_modal');
        });
      }

      var btnStartPlayer = el('btn-player-start');
      if (btnStartPlayer) {
        btnStartPlayer.addEventListener('click', function () {
          var targetId = state.lastViewedCameraId || state.activeCameraId;
          if (targetId) {
            openLiveViewer(targetId);
          }
        });
      }

      var btnStopPlayer = el('btn-player-stop');
      if (btnStopPlayer) {
        btnStopPlayer.addEventListener('click', function () {
          stopActiveStream('viewer_clicked_stop', { markEnded: true });
        });
      }

      var btnPlayUnblock = el('btn-player-unblock-play');
      if (btnPlayUnblock) {
        btnPlayUnblock.addEventListener('click', function () {
          if (!state.activeMount && state.activeReceiver) {
            state.activeReceiver.retryPlayback();
          }
        });
      }

      var btnRetry = el('btn-player-retry');
      if (btnRetry) {
        btnRetry.addEventListener('click', function () {
          var retryTargetId = state.activeCameraId || state.lastViewedCameraId;
          if (retryTargetId) {
            openLiveViewer(retryTargetId);
          }
        });
      }

      var btnReconnect = el('btn-player-reconnect');
      if (btnReconnect) {
        btnReconnect.addEventListener('click', function () {
          if (state.activeReceiver) {
            state.activeReceiver.requestIceRestart('user_requested_ice_restart');
          }
        });
      }

      var btnFullscreen = el('btn-player-fullscreen');
      if (btnFullscreen) {
        btnFullscreen.addEventListener('click', function () {
          var frame = el('camera-viewport-frame');
          if (!frame) return;
          if (doc.fullscreenElement) {
            if (doc.exitFullscreen) doc.exitFullscreen().catch(function () {});
          } else if (frame.requestFullscreen) {
            frame.requestFullscreen().catch(function () {});
          }
        });
      }

      var drawerLogoutBtn = el('btn-drawer-logout');
      if (drawerLogoutBtn) {
        drawerLogoutBtn.addEventListener('click', function () {
          cleanupOnExit();
          var headerLogout = el('btn-logout');
          if (headerLogout) headerLogout.click();
        });
      }

      var headerLogoutBtn = el('btn-logout');
      if (headerLogoutBtn) {
        headerLogoutBtn.addEventListener('click', function () {
          cleanupOnExit();
        });
      }

      doc.addEventListener('keydown', function (ev) {
        if (ev.key !== 'Escape') return;
        if (state.openMenuCameraId) closeAllCardMenus();
        var playerModal = el('camera-player-modal');
        if (playerModal && !playerModal.hidden) closePlayerModal('viewer_pressed_escape');
        else if (el('camera-revoke-session-modal') && !el('camera-revoke-session-modal').hidden) closeRevokeSessionModal();
        else if (el('camera-command-modal') && !el('camera-command-modal').hidden) closeCommandModal();
        else if (el('camera-onboarding-modal') && !el('camera-onboarding-modal').hidden) closeOnboardingModal();
        else if (el('camera-register-modal') && !el('camera-register-modal').hidden) closeRegisterModal();
        else if (el('camera-settings-modal') && !el('camera-settings-modal').hidden) closeSettingsModal();
        else if (el('camera-pairing-modal') && !el('camera-pairing-modal').hidden) closePairingModal();
        else if (el('camera-delete-modal') && !el('camera-delete-modal').hidden) closeDeleteModal();
      });

      doc.addEventListener('visibilitychange', function () {
        if (!doc.hidden && state.initialized && !state.monitorPoller) {
          void refreshCameras(true);
        }
      });

      if (win && typeof win.addEventListener === 'function') {
        win.addEventListener('pagehide', cleanupOnExit);
        win.addEventListener('beforeunload', cleanupOnExit);
        win.addEventListener('zdex:auth-session-ended', handleAuthSessionEnded);
      }
    }

    async function init() {
      if (state.initialized) return;
      state.initialized = true;
      bindEvents();

      if (authService && typeof authService.initSession === 'function') {
        var session = await authService.initSession({ requireAuth: true });
        if (state.disposed) return;
        if (!session || !session.authenticated) {
          if (!d.skipAuthRedirect && win && win.location && typeof win.location.replace === 'function') {
            win.location.replace('login.html');
          }
          return;
        }
      }

      var initCamRes = null;
      await Promise.all([
        refreshCameras(false).then(function (r) { initCamRes = r; }),
        refreshDevices(false)
      ]);
      if (state.disposed) return;
      await Promise.all([refreshSessions(false), refreshUsage(), refreshDiagnostics()]);
      if (state.disposed) return;

      if (state.monitorPoller && typeof state.monitorPoller.dispose === 'function') {
        state.monitorPoller.dispose();
        state.monitorPoller = null;
      }
      if (state.pollTimer) {
        clearTimeout(state.pollTimer);
        clearInterval(state.pollTimer);
        state.pollTimer = null;
      }

      if (initCamRes && initCamRes.fatal) {
        state.monitorState.stoppedFatal = true;
        updateMonitoringBar(computeDashboardSummary(state.cameras, state.entitlements, state.totalCount));
        return;
      }

      if (initCamRes && initCamRes.ok && !state.monitorState.lastSyncedAt) {
        state.monitorState.lastSyncedAt = new Date().toISOString();
      }

      state.monitorPoller = createBoundedMonitorPoller({
        document: doc,
        baseIntervalMs: MONITOR_POLL_INTERVAL_MS,
        maxBackoffMs: MONITOR_MAX_BACKOFF_MS,
        onPoll: function (signal, meta) {
          var isManual = Boolean(meta && meta.reason === 'manual');
          return refreshCameras(!isManual, { signal: signal, reason: meta && meta.reason });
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
          updateMonitoringBar(computeDashboardSummary(state.cameras, state.entitlements, state.totalCount));
        }
      });
      state.monitorPoller.start();
    }

    return {
      init: init,
      refreshCameras: refreshCameras,
      refreshDevices: refreshDevices,
      refreshSessions: refreshSessions,
      refreshUsage: refreshUsage,
      refreshDiagnostics: refreshDiagnostics,
      openRevokeSessionModal: openRevokeSessionModal,
      closeRevokeSessionModal: closeRevokeSessionModal,
      handleConfirmRevokeSession: handleConfirmRevokeSession,
      openCommandModal: openCommandModal,
      closeCommandModal: closeCommandModal,
      confirmCameraCommand: confirmAndExecuteCameraCommand,
      openPairingModal: openPairingModal,
      closePairingModal: closePairingModal,
      associateDevice: handleAssociateDevice,
      openDissociateConfirm: openDissociateConfirm,
      confirmDissociateDevice: confirmDissociateDevice,
      openDeleteModal: openDeleteModal,
      closeDeleteModal: closeDeleteModal,
      confirmDeleteCamera: handleConfirmDeleteCamera,
      openOnboardingModal: openOnboardingModal,
      closeOnboardingModal: closeOnboardingModal,
      openRegisterModal: openRegisterModal,
      openLiveViewer: openLiveViewer,
      stopLiveViewer: function (reason, opts) { return stopActiveStream(reason, opts || { markEnded: true }); },
      closePlayerModal: closePlayerModal,
      dispose: cleanupOnExit,
      getState: function () { return state; }
    };
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('DOMContentLoaded', function () {
      if (!document.getElementById('camera-grid')) return;
      var controller = createCameraDashboardController({});
      if (typeof window !== 'undefined') {
        window.__zdexCameraDashboardController = controller;
      }
      controller.init();
    });
  }

  return {
    PLAYER_STATES: PLAYER_STATES,
    COMMAND_STATES: COMMAND_STATES,
    ERROR_MESSAGES: ERROR_MESSAGES,
    MONITOR_POLL_INTERVAL_MS: MONITOR_POLL_INTERVAL_MS,
    MONITOR_MAX_BACKOFF_MS: MONITOR_MAX_BACKOFF_MS,
    selectFocusedCameraFromSearch: selectFocusedCameraFromSearch,
    escapeHtml: escapeHtml,
    formatRelativeTime: formatRelativeTime,
    formatCountdownSeconds: formatCountdownSeconds,
    formatPlanLabel: formatPlanLabel,
    maskSafeRef: maskSafeRef,
    buildCameraDetailHref: buildCameraDetailHref,
    extractPendingCommandLabel: extractPendingCommandLabel,
    deriveCameraCommandState: deriveCameraCommandState,
    buildCommandConfirmationContext: buildCommandConfirmationContext,
    isDeviceOperational: isDeviceOperational,
    summarizeMultiCameraTopology: summarizeMultiCameraTopology,
    filterCamerasList: filterCamerasList,
    computeDashboardSummary: computeDashboardSummary,
    deriveCameraMonitoringSummary: deriveCameraMonitoringSummary,
    createBoundedMonitorPoller: createBoundedMonitorPoller,
    canAttemptLiveView: canAttemptLiveView,
    deriveTruthfulViewerState: deriveTruthfulViewerState,
    deriveCameraOverviewInfo: deriveCameraOverviewInfo,
    summarizeOwnedAndroidDevices: summarizeOwnedAndroidDevices,
    filterDevicesList: filterDevicesList,
    formatMediaStatsSummary: formatMediaStatsSummary,
    classifySessionTruthfulState: classifySessionTruthfulState,
    computeUsagePresentation: computeUsagePresentation,
    summarizeCameraDiagnostics: summarizeCameraDiagnostics,
    createCameraDashboardController: createCameraDashboardController
  };
}));
