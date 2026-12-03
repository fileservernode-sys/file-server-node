/**
 * ZdexCloud Browser WebRTC Receiver Engine (Phase 22.4)
 *
 * Implements real native RTCPeerConnection H.264 video reception connected to Android Camera
 * (`WebRtcNativePeerAdapter`) via Backend `/api/v1/cameras/:cameraId/view-token`,
 * `/api/v1/cameras/:cameraId/turn-credentials`, and `/ws/camera-signaling`.
 *
 * Truthfulness & Security Invariants:
 * - Explicitly distinguishes all 7 evidence stages up to rendered video frames.
 * - Never logs SDP bodies, ICE candidates, viewingTokens (`cvt_`), CSRF tokens, or TURN passwords.
 * - Never stores credentials in URL query parameters, history, localStorage, or sessionStorage.
 * - Fails closed on missing DTLS fingerprint, missing H.264 Baseline/Constrained Baseline codecs,
 *   third-party STUN/TURN relays, or expired session/TURN credentials.
 * - Does not unlock Phase 22 gate certification.
 */
(function(root, factory) {
  'use strict';
  let signalingDep = null;
  if (typeof module === 'object' && module.exports) {
    signalingDep = require('./camera-signaling-client.js');
  } else if (root && root.ZdexCameraSignaling) {
    signalingDep = root.ZdexCameraSignaling;
  }
  const api = factory(signalingDep);
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.ZdexCameraWebRtcReceiver = api;
  }
  if (typeof window !== 'undefined' && window !== root) {
    window.ZdexCameraWebRtcReceiver = api;
  }
}(typeof self !== 'undefined' ? self : this, function(Signaling) {
  'use strict';

  const ReceiverStage = Object.freeze({
    IDLE: 'IDLE',
    PREPARING: 'PREPARING',
    AUTHORIZATION_OBTAINED: 'AUTHORIZATION_OBTAINED',
    SIGNALING_AUTHENTICATED: 'SIGNALING_AUTHENTICATED',
    PEER_CONNECTION_CREATED: 'PEER_CONNECTION_CREATED',
    SDP_NEGOTIATION_COMPLETED: 'SDP_NEGOTIATION_COMPLETED',
    ICE_CONNECTED: 'ICE_CONNECTED',
    REMOTE_VIDEO_TRACK_RECEIVED: 'REMOTE_VIDEO_TRACK_RECEIVED',
    REMOTE_FRAMES_RENDERED: 'REMOTE_FRAMES_RENDERED',
    RECONNECTING: 'RECONNECTING',
    AUTOPLAY_BLOCKED: 'AUTOPLAY_BLOCKED',
    FAILED: 'FAILED',
    CLOSED: 'CLOSED'
  });

  const DEFAULT_SIGNALING_TIMEOUT_MS = 15000;
  const DEFAULT_SDP_TIMEOUT_MS = 15000;
  const DEFAULT_MEDIA_FRAME_TIMEOUT_MS = 20000;

  function checkBrowserMediaSupport(options) {
    const opts = options || {};
    const hasPc = typeof opts.peerConnectionFactory === 'function' || typeof RTCPeerConnection === 'function';
    const hasWs = typeof opts.webSocketFactory === 'function' || typeof WebSocket === 'function';
    if (!hasPc || !hasWs) {
      return {
        supported: false,
        errorCode: 'WEBRTC_UNSUPPORTED',
        errorMessage: 'This browser does not support WebRTC live video playback or secure WebSocket signaling.'
      };
    }
    return { supported: true };
  }

  const TransportPath = Object.freeze({
    UNKNOWN: 'UNKNOWN',
    DIRECT_P2P: 'DIRECT_P2P',
    TURN_RELAY: 'TURN_RELAY'
  });

  const MAX_BUFFERED_ICE_CANDIDATES = 64;
  const MAX_RECONNECT_ATTEMPTS = 6;
  const MAX_BACKOFF_MS = 30000;
  const MAX_RECONNECT_JITTER_MS = 1000;

  function computeReconnectDelayMs(attemptZeroIndexed, jitterMs) {
    const idx = Math.max(0, Math.min(5, Math.floor(Number(attemptZeroIndexed) || 0)));
    const baseDelayMs = Math.min(MAX_BACKOFF_MS, 1000 * Math.pow(2, idx));
    const rawJitter = typeof jitterMs === 'number' && Number.isFinite(jitterMs)
      ? jitterMs
      : Math.floor(Math.random() * (MAX_RECONNECT_JITTER_MS + 1));
    const boundedJitterMs = Math.max(0, Math.min(MAX_RECONNECT_JITTER_MS, Math.floor(rawJitter)));
    return baseDelayMs + boundedJitterMs;
  }
  const PUBLIC_THIRD_PARTY_FALLBACK_HOSTS = new Set([
    'stun.l.google.com',
    'stun1.l.google.com',
    'stun2.l.google.com',
    'stun3.l.google.com',
    'stun4.l.google.com',
    'openrelay.metered.ca',
    'relay.metered.ca',
    'global.stun.twilio.com',
    'numb.viagenie.ca',
    'turn.bistri.com',
    'stun.stunprotocol.org'
  ]);

  function extractHostFromIceUrl(url) {
    if (typeof url !== 'string') return '';
    const afterColon = url.slice(url.indexOf(':') + 1);
    const beforeQuery = afterColon.split('?')[0];
    const lastColon = beforeQuery.lastIndexOf(':');
    const hostPart = lastColon >= 0 ? beforeQuery.slice(0, lastColon) : beforeQuery;
    return hostPart.trim().toLowerCase();
  }

  /**
   * Validates Phase 22.3 `/turn-credentials` payload strictly fail-closed:
   * rejects empty configs, third-party relays, expired timestamps, or missing TURN credentials.
   */
  function validateTurnIceResponse(turnData, opts) {
    const nowMs = (opts && typeof opts.nowMs === 'number') ? opts.nowMs : Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const expectedCameraId = opts && opts.expectedCameraId;
    const expectedSessionId = opts && opts.expectedSessionId;

    if (!turnData || typeof turnData !== 'object') {
      return { valid: false, errorCode: 'ICE_CONFIG_UNAVAILABLE', errorMessage: 'Missing TURN credential payload' };
    }
    if (expectedCameraId && turnData.cameraId !== expectedCameraId) {
      return { valid: false, errorCode: 'TURN_CAMERA_MISMATCH', errorMessage: 'TURN credentials belong to a different camera' };
    }
    if (expectedSessionId && turnData.sessionId !== expectedSessionId) {
      return { valid: false, errorCode: 'TURN_SESSION_MISMATCH', errorMessage: 'TURN credentials belong to a different session' };
    }
    if (typeof turnData.expiresAtEpochSec !== 'number' || turnData.expiresAtEpochSec <= nowSec) {
      return { valid: false, errorCode: 'TURN_CREDENTIALS_EXPIRED', errorMessage: 'TURN credentials are missing or already expired' };
    }
    const list = Array.isArray(turnData.iceServers) ? turnData.iceServers : [];
    if (list.length === 0) {
      return { valid: false, errorCode: 'ICE_CONFIG_UNAVAILABLE', errorMessage: 'No ICE servers returned by backend' };
    }

    const sanitizedIceServers = [];
    for (const entry of list) {
      const urls = Array.isArray(entry && entry.urls)
        ? entry.urls.filter((u) => typeof u === 'string' && u.trim())
        : (typeof (entry && entry.urls) === 'string' && entry.urls.trim() ? [entry.urls.trim()] : []);
      if (urls.length === 0) {
        return { valid: false, errorCode: 'ICE_URL_EMPTY', errorMessage: 'ICE server entry defines zero URLs' };
      }
      let requiresCreds = false;
      for (const u of urls) {
        const lower = u.trim().toLowerCase();
        if (!lower.startsWith('stun:') && !lower.startsWith('turn:') && !lower.startsWith('turns:')) {
          return { valid: false, errorCode: 'ICE_URL_SCHEME_INVALID', errorMessage: 'Invalid ICE URL scheme' };
        }
        if (lower.startsWith('turn:') || lower.startsWith('turns:')) {
          requiresCreds = true;
        }
        const host = extractHostFromIceUrl(lower);
        if (PUBLIC_THIRD_PARTY_FALLBACK_HOSTS.has(host)) {
          return { valid: false, errorCode: 'ICE_THIRD_PARTY_FORBIDDEN', errorMessage: 'Public third-party relays are forbidden' };
        }
      }
      if (requiresCreds) {
        if (!entry.username || !entry.credential) {
          return { valid: false, errorCode: 'TURN_CREDENTIALS_MISSING', errorMessage: 'TURN entries require ephemeral HMAC credentials' };
        }
        const exp = typeof entry.expiresAtEpochSec === 'number' ? entry.expiresAtEpochSec : turnData.expiresAtEpochSec;
        if (!exp || exp <= nowSec) {
          return { valid: false, errorCode: 'TURN_CREDENTIALS_EXPIRED', errorMessage: 'TURN entry credential has expired' };
        }
        sanitizedIceServers.push({
          urls,
          username: entry.username,
          credential: entry.credential
        });
      } else {
        sanitizedIceServers.push({ urls });
      }
    }

    return {
      valid: true,
      expiresAtEpochSec: turnData.expiresAtEpochSec,
      iceServers: sanitizedIceServers
    };
  }

  /**
   * Validates remote SDP (`WEBRTC_OFFER` or local `WEBRTC_ANSWER`) matching Android `H264SdpNegotiationGuard`:
   * requires active `m=video`, `a=fingerprint:`, `H264/90000`, and compatible Baseline/Constrained Baseline profile.
   */
  function validateH264VideoSdp(sdp) {
    if (typeof sdp !== 'string' || !sdp.trim()) {
      return { valid: false, errorCode: 'SDP_EMPTY', errorMessage: 'SDP payload is empty' };
    }
    const maxBytes = Signaling ? Signaling.MAX_SDP_BYTES : 32768;
    if (sdp.length > maxBytes) {
      return { valid: false, errorCode: 'SDP_TOO_LARGE', errorMessage: 'SDP exceeds signaling size limit' };
    }

    const lines = sdp.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const hasFingerprint = lines.some((l) => /^a=fingerprint:/i.test(l));
    if (!hasFingerprint) {
      return { valid: false, errorCode: 'SDP_MISSING_DTLS_FINGERPRINT', errorMessage: 'DTLS-SRTP a=fingerprint is mandatory' };
    }

    const videoStart = lines.findIndex((l) => l.startsWith('m=video '));
    if (videoStart < 0) {
      return { valid: false, errorCode: 'SDP_MISSING_VIDEO', errorMessage: 'SDP must include m=video' };
    }
    const videoParts = lines[videoStart].split(/\s+/);
    const videoPort = parseInt(videoParts[1] || '0', 10);
    if (!Number.isFinite(videoPort) || videoPort <= 0) {
      return { valid: false, errorCode: 'SDP_VIDEO_REJECTED', errorMessage: 'm=video port is 0' };
    }

    const videoSection = [];
    for (let i = videoStart; i < lines.length; i++) {
      if (i > videoStart && lines[i].startsWith('m=')) break;
      videoSection.push(lines[i]);
    }

    const h264Pts = new Set();
    for (const line of videoSection) {
      const m = /^a=rtpmap:(\d+)\s+H264\/\d+/i.exec(line);
      if (m && m[1]) h264Pts.add(m[1]);
    }
    if (h264Pts.size === 0) {
      return { valid: false, errorCode: 'SDP_CODEC_MISMATCH_NO_H264', errorMessage: 'H264 video codec is required' };
    }

    const compatibleProfiles = [];
    let sawIncompatibleProfile = false;
    for (const line of videoSection) {
      const fm = /^a=fmtp:(\d+)\s+(.+)$/i.exec(line);
      if (!fm || !h264Pts.has(fm[1])) continue;
      const pm = /profile-level-id=([0-9a-fA-F]{6})/i.exec(fm[2]);
      if (pm && pm[1]) {
        const hex = pm[1].toLowerCase();
        if (hex.startsWith('42e0') || hex.startsWith('4200')) {
          compatibleProfiles.push(hex);
        } else {
          sawIncompatibleProfile = true;
        }
      }
    }

    if (compatibleProfiles.length === 0 && sawIncompatibleProfile) {
      return {
        valid: false,
        errorCode: 'SDP_H264_PROFILE_INCOMPATIBLE',
        errorMessage: 'Remote H264 profile-level-id is incompatible with Baseline/Constrained Baseline'
      };
    }

    return { valid: true, matchedProfileLevelIds: compatibleProfiles };
  }

  class CameraWebRtcReceiver {
    constructor(options) {
      const opts = options || {};
      this._requestApi = opts.requestApi || ((endpoint, method, body, requestOptions) => {
        if (typeof window !== 'undefined' && window.AuthService && typeof window.AuthService.apiRequest === 'function') {
          return window.AuthService.apiRequest(endpoint, method, body, requestOptions);
        }
        throw new Error('AuthService.apiRequest is unavailable');
      });
      this._ensureAuthSession = opts.ensureAuthSession || (async () => {
        if (typeof window !== 'undefined' && window.AuthService && typeof window.AuthService.initSession === 'function') {
          return window.AuthService.initSession();
        }
        return { authenticated: true };
      });
      this._getApiBaseUrl = opts.getApiBaseUrl || (() => {
        if (typeof window !== 'undefined' && window.API_BASE_URL) return window.API_BASE_URL;
        return 'https://api.zdexcloud.com/api/v1';
      });
      this._hasCustomPcFactory = typeof opts.peerConnectionFactory === 'function';
      this._hasCustomWsFactory = typeof opts.webSocketFactory === 'function';
      this._peerConnectionFactory = opts.peerConnectionFactory ||
        ((cfg) => new RTCPeerConnection(cfg));
      this._getVideoCapabilities = opts.getVideoCapabilities ||
        (() => (typeof RTCRtpReceiver !== 'undefined' && typeof RTCRtpReceiver.getCapabilities === 'function'
          ? RTCRtpReceiver.getCapabilities('video')
          : null));
      this._webSocketFactory = opts.webSocketFactory || ((url) => new WebSocket(url));
      this._nowMs = opts.nowMs || (() => Date.now());
      this._jitterProvider = opts.jitterProvider || (() => Math.floor(Math.random() * (MAX_RECONNECT_JITTER_MS + 1)));
      this._onStateChange = opts.onStateChange || (() => {});
      this._onOrphanedSessionCreated = typeof opts.onOrphanedSessionCreated === 'function'
        ? opts.onOrphanedSessionCreated
        : null;
      this._signalingTimeoutMs = typeof opts.signalingTimeoutMs === 'number' && opts.signalingTimeoutMs > 0
        ? opts.signalingTimeoutMs
        : DEFAULT_SIGNALING_TIMEOUT_MS;
      this._sdpTimeoutMs = typeof opts.sdpTimeoutMs === 'number' && opts.sdpTimeoutMs > 0
        ? opts.sdpTimeoutMs
        : DEFAULT_SDP_TIMEOUT_MS;
      this._mediaFrameTimeoutMs = typeof opts.mediaFrameTimeoutMs === 'number' && opts.mediaFrameTimeoutMs > 0
        ? opts.mediaFrameTimeoutMs
        : DEFAULT_MEDIA_FRAME_TIMEOUT_MS;

      this._epoch = 0;
      this._disposed = false;
      this._reconnectAttempt = 0;
      this._lastReconnectDelayMs = null;
      this._renegotiationCount = 0;
      this._reconnectTimer = null;
      this._expiryTimer = null;
      this._signalingTimer = null;
      this._sdpTimer = null;
      this._mediaFrameTimer = null;
      this._requestAbortController = null;
      this._frameCheckTimer = null;
      this._rvfcHandle = null;

      this._cameraId = null;
      this._sessionId = null;
      this._videoElement = null;
      this._remoteStream = null;
      this._remoteTracks = [];
      this._pc = null;
      this._signalingClient = null;
      this._bufferedIceCandidates = [];
      this._remoteDescriptionSet = false;
      this._iceServersVolatile = null;
      this._sessionExpiresAtMs = null;
      this._prevMediaStatsSample = null;

      this._resetStateFlags();
    }

    _resetStateFlags() {
      this._stage = ReceiverStage.IDLE;
      this._transportPath = TransportPath.UNKNOWN;
      this._autoplayBlocked = false;
      this._renderedFrameCount = 0;
      this._videoWidth = 0;
      this._videoHeight = 0;
      this._renegotiationCount = 0;
      this._lastErrorCode = null;
      this._lastErrorMessage = null;
      this._milestones = {
        authorizationObtained: false,
        signalingAuthenticated: false,
        peerConnectionCreated: false,
        sdpNegotiationCompleted: false,
        iceConnectedOrCompleted: false,
        remoteTrackReceived: false,
        remoteFramesRendered: false
      };
    }

    getStateSnapshot() {
      return {
        cameraId: this._cameraId,
        sessionId: this._sessionId,
        stage: this._stage,
        milestones: { ...this._milestones },
        isStreamingRendered: Boolean(
          !this._disposed &&
          this._milestones.remoteFramesRendered &&
          !this._autoplayBlocked &&
          this._stage !== ReceiverStage.FAILED &&
          this._stage !== ReceiverStage.CLOSED
        ),
        transportPath: this._transportPath,
        encryptionClassification: 'DTLS_SRTP_TRANSPORT',
        autoplayBlocked: this._autoplayBlocked,
        renderedFrameCount: this._renderedFrameCount,
        videoWidth: this._videoWidth,
        videoHeight: this._videoHeight,
        renegotiationCount: this._renegotiationCount,
        reconnectAttempt: this._reconnectAttempt,
        lastReconnectDelayMs: this._lastReconnectDelayMs,
        lastErrorCode: this._lastErrorCode,
        lastErrorMessage: this._lastErrorMessage
      };
    }

    _emitState() {
      try {
        this._onStateChange(this.getStateSnapshot());
      } catch (_) {}
    }

    _setStage(nextStage) {
      this._stage = nextStage;
      this._emitState();
    }

    attachVideoElement(videoEl) {
      this._videoElement = videoEl || null;
      if (this._videoElement && this._remoteStream) {
        this._bindStreamToVideoElement(this._epoch);
      }
    }

    detachVideoElement() {
      this._cancelFrameVerification();
      if (this._videoElement) {
        try { this._videoElement.pause(); } catch (_) {}
        try { this._videoElement.srcObject = null; } catch (_) {}
      }
      this._videoElement = null;
    }

    /**
     * Authorizes viewer session, obtains ephemeral TURN credentials, opens WSS signaling,
     * and initiates negotiation with the remote Android Camera peer.
     */
    async startViewing(cameraId) {
      return this._startViewingInternal(cameraId, false);
    }

    async _startViewingInternal(cameraId, isReconnect) {
      if (this._disposed) {
        return { started: false, errorCode: 'RECEIVER_DISPOSED' };
      }
      if (!cameraId || typeof cameraId !== 'string') {
        return { started: false, errorCode: 'INVALID_CAMERA_ID' };
      }

      const cap = checkBrowserMediaSupport({
        peerConnectionFactory: this._hasCustomPcFactory ? this._peerConnectionFactory : null,
        webSocketFactory: this._hasCustomWsFactory ? this._webSocketFactory : null
      });
      if (!cap.supported) {
        this._teardownActiveTransportOnly();
        this._resetStateFlags();
        const unsupEpoch = ++this._epoch;
        this._cameraId = cameraId.trim();
        return this._fail(unsupEpoch, cap.errorCode, cap.errorMessage);
      }

      if (this._reconnectTimer) {
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = null;
      }
      if (!isReconnect) {
        this._reconnectAttempt = 0;
      }
      this._teardownActiveTransportOnly();
      this._resetStateFlags();
      const opEpoch = ++this._epoch;
      this._cameraId = cameraId.trim();
      const reqAbort = typeof AbortController === 'function' ? new AbortController() : null;
      this._requestAbortController = reqAbort;
      const reqOpts = reqAbort ? { signal: reqAbort.signal } : undefined;
      this._setStage(ReceiverStage.PREPARING);

      // 1. Verify existing account session cookie & in-memory CSRF token
      const authState = await this._ensureAuthSession();
      if (this._disposed || this._epoch !== opEpoch) {
        return { started: false, errorCode: 'CANCELLED_BY_NEWER_SESSION' };
      }
      if (!authState || !authState.authenticated) {
        return this._fail(opEpoch, 'UNAUTHORIZED', 'Please sign in before viewing this camera.');
      }

      // 2. Request short-lived viewing authorization token (POST /cameras/:cameraId/view-token)
      const tokenRes = await this._requestApi(`/cameras/${encodeURIComponent(this._cameraId)}/view-token`, 'POST', null, reqOpts);
      const tokenData = (tokenRes && tokenRes.data && tokenRes.data.data) ? tokenRes.data.data : {};
      if (this._disposed || this._epoch !== opEpoch) {
        if (tokenData && tokenData.sessionId && this._onOrphanedSessionCreated) {
          try { this._onOrphanedSessionCreated(cameraId.trim(), tokenData.sessionId); } catch (_) {}
        }
        return { started: false, errorCode: 'CANCELLED_BY_NEWER_SESSION' };
      }
      if (!tokenRes || !tokenRes.ok || !tokenRes.data || !tokenRes.data.success) {
        const errObj = tokenRes && tokenRes.data && tokenRes.data.error;
        return this._fail(
          opEpoch,
          (errObj && errObj.code) || 'VIEW_TOKEN_REJECTED',
          (errObj && errObj.message) || 'Viewing authorization denied.'
        );
      }

      const viewingToken = tokenData.viewingToken;
      const sessionId = tokenData.sessionId;
      const tokenCameraId = tokenData.cameraId;
      const viewExpMs = tokenData.expiresAt ? new Date(tokenData.expiresAt).getTime() : 0;

      if (!viewingToken || !sessionId || tokenCameraId !== this._cameraId || !Number.isFinite(viewExpMs) || viewExpMs <= this._nowMs()) {
        return this._fail(opEpoch, 'INVALID_VIEW_TOKEN_RESPONSE', 'Received invalid or expired viewing authorization.');
      }
      this._sessionId = sessionId;

      // 3. Request session-bound ephemeral TURN credentials (POST /cameras/:cameraId/turn-credentials)
      const turnRes = await this._requestApi(`/cameras/${encodeURIComponent(this._cameraId)}/turn-credentials`, 'POST', {
        sessionId
      }, reqOpts);
      if (this._disposed || this._epoch !== opEpoch) {
        return { started: false, errorCode: 'CANCELLED_BY_NEWER_SESSION' };
      }
      if (!turnRes || !turnRes.ok || !turnRes.data || !turnRes.data.success) {
        const errObj = turnRes && turnRes.data && turnRes.data.error;
        return this._fail(
          opEpoch,
          (errObj && errObj.code) || 'TURN_UNAVAILABLE',
          (errObj && errObj.message) || 'TURN relay configuration is unavailable.'
        );
      }

      const iceCheck = validateTurnIceResponse(turnRes.data.data, {
        expectedCameraId: this._cameraId,
        expectedSessionId: sessionId,
        nowMs: this._nowMs()
      });
      if (!iceCheck.valid) {
        return this._fail(opEpoch, iceCheck.errorCode, iceCheck.errorMessage);
      }

      const turnExpMs = iceCheck.expiresAtEpochSec * 1000;
      this._sessionExpiresAtMs = Math.min(viewExpMs, turnExpMs);
      if (this._sessionExpiresAtMs <= this._nowMs()) {
        return this._fail(opEpoch, 'SESSION_EXPIRED', 'Session or TURN credential deadline already passed.');
      }
      this._iceServersVolatile = iceCheck.iceServers;
      this._scheduleExpiryTimer(opEpoch, this._sessionExpiresAtMs);

      this._milestones.authorizationObtained = true;
      this._setStage(ReceiverStage.AUTHORIZATION_OBTAINED);

      // 4. Derive signaling WSS URL & authenticate VIEWER WebSocket
      const wsUrl = Signaling
        ? Signaling.deriveSignalingWebSocketUrl(this._getApiBaseUrl(), tokenData.signalingPath)
        : null;
      if (!wsUrl) {
        return this._fail(opEpoch, 'INSECURE_SIGNALING_URL', 'Secure WSS camera signaling URL is required.');
      }

      const client = new Signaling.CameraSignalingSocketClient({
        webSocketFactory: this._webSocketFactory,
        onEvent: (event) => this._handleSignalingEvent(opEpoch, event),
        onProtocolViolation: (err) => this._handleProtocolViolation(opEpoch, err),
        onClose: (closeEvt) => this._handleSignalingClose(opEpoch, closeEvt)
      });
      this._signalingClient = client;

      const connected = client.connect({
        url: wsUrl,
        cameraId: this._cameraId,
        sessionId,
        viewingToken
      });
      if (!connected) {
        return this._fail(opEpoch, 'SIGNALING_CONNECT_FAILED', 'Unable to open camera signaling channel.');
      }

      this._armSignalingTimeout(opEpoch);
      return { started: true, sessionId };
    }

    _armSignalingTimeout(opEpoch) {
      if (this._signalingTimer) {
        clearTimeout(this._signalingTimer);
        this._signalingTimer = null;
      }
      this._signalingTimer = setTimeout(() => {
        if (this._disposed || this._epoch !== opEpoch || this._milestones.signalingAuthenticated) return;
        this._fail(opEpoch, 'HOST_SIGNALING_TIMEOUT', 'Timed out waiting for signaling setup from server.');
      }, this._signalingTimeoutMs);
      if (this._signalingTimer && typeof this._signalingTimer.unref === 'function') {
        this._signalingTimer.unref();
      }
    }

    _armSdpTimeout(opEpoch) {
      if (this._sdpTimer) {
        clearTimeout(this._sdpTimer);
        this._sdpTimer = null;
      }
      this._sdpTimer = setTimeout(() => {
        if (this._disposed || this._epoch !== opEpoch || this._milestones.sdpNegotiationCompleted) return;
        this._fail(opEpoch, 'HOST_SDP_TIMEOUT', 'Timed out waiting for Android host WebRTC offer.');
      }, this._sdpTimeoutMs);
      if (this._sdpTimer && typeof this._sdpTimer.unref === 'function') {
        this._sdpTimer.unref();
      }
    }

    _armMediaFrameTimeout(opEpoch) {
      if (this._mediaFrameTimer) {
        clearTimeout(this._mediaFrameTimer);
        this._mediaFrameTimer = null;
      }
      this._mediaFrameTimer = setTimeout(() => {
        if (this._disposed || this._epoch !== opEpoch || this._milestones.remoteFramesRendered || this._autoplayBlocked) return;
        this._sendNegotiationFailedAndFail(opEpoch, 'HOST_NO_MEDIA_RECEIVED', 'Timed out waiting for decoded video frames from host.');
      }, this._mediaFrameTimeoutMs);
      if (this._mediaFrameTimer && typeof this._mediaFrameTimer.unref === 'function') {
        this._mediaFrameTimer.unref();
      }
    }

    _clearPhaseTimers() {
      if (this._signalingTimer) { clearTimeout(this._signalingTimer); this._signalingTimer = null; }
      if (this._sdpTimer) { clearTimeout(this._sdpTimer); this._sdpTimer = null; }
      if (this._mediaFrameTimer) { clearTimeout(this._mediaFrameTimer); this._mediaFrameTimer = null; }
    }

    _handleProtocolViolation(opEpoch, err) {
      if (this._disposed || this._epoch !== opEpoch) return;
      this._fail(opEpoch, err.code || 'PROTOCOL_VIOLATION', err.message || 'Signaling protocol rejected');
    }

    _handleSignalingEvent(opEpoch, event) {
      if (this._disposed || this._epoch !== opEpoch || !event) return;

      switch (event.type) {
        case 'SIGNALING_AUTH_OK': {
          if (this._signalingTimer) { clearTimeout(this._signalingTimer); this._signalingTimer = null; }
          this._milestones.signalingAuthenticated = true;
          this._reconnectAttempt = 0;
          this._setStage(ReceiverStage.SIGNALING_AUTHENTICATED);
          if (!event.cameraConnected) {
            this._fail(opEpoch, 'CAMERA_SIGNALING_OFFLINE', 'Camera device is not currently connected.');
            return;
          }
          // Pre-create RTCPeerConnection before SESSION_INITIATE so candidate/offer arrival races never drop candidates
          const pcReady = this._ensurePeerConnectionCreated(opEpoch);
          if (!pcReady) return;

          this._signalingClient.sendRawJson(
            Signaling.buildSessionInitiatePayload({
              cameraId: this._cameraId,
              sessionId: this._sessionId
            })
          );
          this._armSdpTimeout(opEpoch);
          break;
        }
        case 'WEBRTC_OFFER': {
          if (this._sdpTimer) { clearTimeout(this._sdpTimer); this._sdpTimer = null; }
          if (event.fromRole === 'VIEWER') {
            this._sendNegotiationFailedAndFail(opEpoch, 'INVALID_SIGNALING_ROLE', 'Viewer cannot consume its own offer');
            return;
          }
          void this._handleIncomingOffer(opEpoch, event.sdp, Boolean(event.renegotiation));
          break;
        }
        case 'ICE_CANDIDATE': {
          if (event.fromRole === 'VIEWER') return;
          void this._handleIncomingIceCandidate(opEpoch, event);
          break;
        }
        case 'SESSION_RESTART': {
          if (!this._pc || this._pc.connectionState === 'failed' || this._pc.connectionState === 'closed') {
            this._fail(opEpoch, 'STALE_PEER_CONNECTION', 'Cannot restart failed peer connection; fresh session required.');
            return;
          }
          this._bufferedIceCandidates = [];
          this._setStage(ReceiverStage.RECONNECTING);
          break;
        }
        case 'PEER_DISCONNECTED': {
          if (event.temporary) {
            this._setStage(ReceiverStage.RECONNECTING);
          } else {
            this._terminateCleanly(opEpoch, ReceiverStage.CLOSED, event.reason || 'Camera peer disconnected.');
          }
          break;
        }
        case 'SESSION_TERMINATE':
        case 'NEGOTIATION_FAILED':
        case 'SIGNALING_DISCONNECTED': {
          const targetStage = event.type === 'NEGOTIATION_FAILED' ? ReceiverStage.FAILED : ReceiverStage.CLOSED;
          const code = event.errorCode || event.code || (targetStage === ReceiverStage.FAILED ? 'NEGOTIATION_FAILED' : null);
          this._terminateCleanly(opEpoch, targetStage, event.reason || 'Streaming session ended.', code);
          break;
        }
        case 'SIGNALING_ERROR': {
          if (event.code === 'SESSION_EXPIRED' || event.code === 'SESSION_REVOKED' || event.code === 'CAMERA_SIGNALING_OFFLINE') {
            this._fail(opEpoch, event.code, event.message);
          } else {
            this._fail(opEpoch, event.code || 'SIGNALING_ERROR', event.message || 'Signaling error');
          }
          break;
        }
        default:
          break;
      }
    }

    _handleSignalingClose(opEpoch, closeEvt) {
      if (this._disposed || this._epoch !== opEpoch) return;
      if (this._stage === ReceiverStage.CLOSED || this._stage === ReceiverStage.FAILED) return;

      const code = (closeEvt && closeEvt.code) || 1006;
      // Do not auto-reconnect on terminal auth/revocation/expiry close codes
      if (code === 4401 || code === 4403 || code === 4409 || code === 4500) {
        this._terminateCleanly(opEpoch, ReceiverStage.FAILED, (closeEvt && closeEvt.reason) || 'Session rejected by server', 'SESSION_REJECTED');
        return;
      }
      this._attemptBoundedReconnect(opEpoch, (closeEvt && closeEvt.reason) || 'Signaling connection dropped');
    }

    _ensurePeerConnectionCreated(opEpoch) {
      if (this._disposed || this._epoch !== opEpoch) return false;
      if (this._pc) return true;
      if (!this._iceServersVolatile || !this._sessionExpiresAtMs || this._sessionExpiresAtMs <= this._nowMs()) {
        this._fail(opEpoch, 'TURN_CREDENTIALS_EXPIRED', 'ICE/TURN credentials expired before PeerConnection creation.');
        return false;
      }

      let pc;
      try {
        pc = this._peerConnectionFactory({
          iceServers: this._iceServersVolatile,
          bundlePolicy: 'max-bundle',
          rtcpMuxPolicy: 'require'
        });
      } catch (err) {
        this._fail(opEpoch, 'PEER_CONNECTION_CREATE_FAILED', err && err.message ? err.message : 'Failed to create RTCPeerConnection');
        return false;
      }

      if (typeof pc.addTransceiver === 'function') {
        try {
          const transceiver = pc.addTransceiver('video', { direction: 'recvonly' });
          this._applyH264CodecPreferences(transceiver);
        } catch (_) {}
      }

      pc.onicecandidate = (evt) => {
        if (this._disposed || this._epoch !== opEpoch || this._pc !== pc) return;
        if (!evt || !evt.candidate || !evt.candidate.candidate) return;
        try {
          const json = Signaling.buildIceCandidatePayload({
            cameraId: this._cameraId,
            sessionId: this._sessionId,
            candidate: evt.candidate.candidate,
            sdpMid: evt.candidate.sdpMid !== undefined ? evt.candidate.sdpMid : null,
            sdpMLineIndex: evt.candidate.sdpMLineIndex !== undefined ? evt.candidate.sdpMLineIndex : 0,
            usernameFragment: evt.candidate.usernameFragment || null
          });
          this._signalingClient && this._signalingClient.sendRawJson(json);
        } catch (_) {}
      };

      pc.ontrack = (evt) => {
        if (this._disposed || this._epoch !== opEpoch || this._pc !== pc) return;
        if (!evt || !evt.track || evt.track.kind !== 'video') return;
        this._remoteTracks.push(evt.track);
        const stream = (evt.streams && evt.streams[0]) || (typeof MediaStream !== 'undefined' ? new MediaStream([evt.track]) : { getVideoTracks: () => [evt.track], getTracks: () => [evt.track] });
        this._remoteStream = stream;
        this._milestones.remoteTrackReceived = true;
        if (this._stage !== ReceiverStage.REMOTE_FRAMES_RENDERED) {
          this._setStage(ReceiverStage.REMOTE_VIDEO_TRACK_RECEIVED);
        }
        this._bindStreamToVideoElement(opEpoch);
      };

      pc.oniceconnectionstatechange = () => {
        if (this._disposed || this._epoch !== opEpoch || this._pc !== pc) return;
        const st = pc.iceConnectionState;
        if (st === 'connected' || st === 'completed') {
          this._milestones.iceConnectedOrCompleted = true;
          void this._inspectCandidatePairStats(opEpoch, pc);
          if ((!this._milestones.remoteTrackReceived && !this._milestones.remoteFramesRendered) ||
              this._stage === ReceiverStage.RECONNECTING) {
            this._restoreConnectedStageAfterRecovery();
          }
        } else if (st === 'disconnected') {
          this._setStage(ReceiverStage.RECONNECTING);
        } else if (st === 'failed') {
          this._sendNegotiationFailedAndFail(opEpoch, 'ICE_FAILED', 'ICE connectivity check failed.');
        } else if (st === 'closed') {
          if (this._stage !== ReceiverStage.FAILED) {
            this._terminateCleanly(opEpoch, ReceiverStage.CLOSED, 'PeerConnection ICE closed');
          }
        }
      };

      pc.onconnectionstatechange = () => {
        if (this._disposed || this._epoch !== opEpoch || this._pc !== pc) return;
        const st = pc.connectionState;
        if (st === 'connected') {
          this._milestones.iceConnectedOrCompleted = true;
          void this._inspectCandidatePairStats(opEpoch, pc);
          if ((!this._milestones.remoteTrackReceived && !this._milestones.remoteFramesRendered) ||
              this._stage === ReceiverStage.RECONNECTING) {
            this._restoreConnectedStageAfterRecovery();
          }
        } else if (st === 'disconnected') {
          this._setStage(ReceiverStage.RECONNECTING);
        } else if (st === 'failed') {
          this._sendNegotiationFailedAndFail(opEpoch, 'PEER_CONNECTION_FAILED', 'WebRTC PeerConnection failed.');
        } else if (st === 'closed') {
          if (this._stage !== ReceiverStage.FAILED) {
            this._terminateCleanly(opEpoch, ReceiverStage.CLOSED, 'PeerConnection closed');
          }
        }
      };

      pc.onsignalingstatechange = () => {
        if (this._disposed || this._epoch !== opEpoch || this._pc !== pc) return;
      };

      this._pc = pc;
      this._remoteDescriptionSet = false;
      this._milestones.peerConnectionCreated = true;
      this._setStage(ReceiverStage.PEER_CONNECTION_CREATED);
      return true;
    }

    _applyH264CodecPreferences(transceiver) {
      if (!transceiver || typeof transceiver.setCodecPreferences !== 'function') return;
      const caps = this._getVideoCapabilities();
      if (!caps || !Array.isArray(caps.codecs)) return;
      const h264Codecs = caps.codecs.filter((c) => c && typeof c.mimeType === 'string' && c.mimeType.toLowerCase() === 'video/h264');
      if (h264Codecs.length === 0) return;

      // Prioritize Constrained Baseline (42e0) then Baseline (4200), keeping non-rejected H264 only
      const preferred = h264Codecs.filter((c) => {
        const fmtp = (c.sdpFmtpLine || '').toLowerCase();
        return fmtp.includes('profile-level-id=42e0') || fmtp.includes('profile-level-id=4200');
      });
      const ordered = preferred.length > 0 ? preferred : h264Codecs;
      transceiver.setCodecPreferences(ordered);
    }

    _restoreConnectedStageAfterRecovery() {
      if (this._autoplayBlocked) {
        this._setStage(ReceiverStage.AUTOPLAY_BLOCKED);
      } else if (this._milestones.remoteFramesRendered) {
        this._setStage(ReceiverStage.REMOTE_FRAMES_RENDERED);
      } else if (this._milestones.remoteTrackReceived) {
        this._setStage(ReceiverStage.REMOTE_VIDEO_TRACK_RECEIVED);
      } else {
        this._setStage(ReceiverStage.ICE_CONNECTED);
      }
    }

    async _handleIncomingOffer(opEpoch, offerSdp, isRenegotiation) {
      if (this._disposed || this._epoch !== opEpoch) return;

      const sdpCheck = validateH264VideoSdp(offerSdp);
      if (!sdpCheck.valid) {
        this._sendNegotiationFailedAndFail(opEpoch, sdpCheck.errorCode, sdpCheck.errorMessage);
        return;
      }

      if (!this._ensurePeerConnectionCreated(opEpoch)) return;
      const pc = this._pc;
      if (isRenegotiation) {
        this._renegotiationCount++;
      }

      try {
        await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
        if (this._disposed || this._epoch !== opEpoch || this._pc !== pc) return;
        this._remoteDescriptionSet = true;

        // Re-apply codec preference to server-added m=video transceiver if needed
        if (typeof pc.getTransceivers === 'function') {
          for (const t of pc.getTransceivers()) {
            if (t && t.receiver && t.receiver.track && t.receiver.track.kind === 'video') {
              try { this._applyH264CodecPreferences(t); } catch (_) {}
            }
          }
        }

        await this._flushBufferedIceCandidates(opEpoch, pc);
        if (this._disposed || this._epoch !== opEpoch || this._pc !== pc) return;

        const answer = await pc.createAnswer();
        if (this._disposed || this._epoch !== opEpoch || this._pc !== pc) return;

        const answerCheck = validateH264VideoSdp(answer && answer.sdp);
        if (!answerCheck.valid) {
          this._sendNegotiationFailedAndFail(opEpoch, answerCheck.errorCode, answerCheck.errorMessage);
          return;
        }

        await pc.setLocalDescription(answer);
        if (this._disposed || this._epoch !== opEpoch || this._pc !== pc) return;

        this._signalingClient.sendRawJson(
          Signaling.buildAnswerPayload({
            cameraId: this._cameraId,
            sessionId: this._sessionId,
            sdp: answer.sdp
          })
        );
        this._milestones.sdpNegotiationCompleted = true;
        if (!this._milestones.remoteFramesRendered) {
          this._armMediaFrameTimeout(opEpoch);
        }
        if (!this._milestones.iceConnectedOrCompleted && !this._milestones.remoteTrackReceived) {
          this._setStage(ReceiverStage.SDP_NEGOTIATION_COMPLETED);
        } else if (
          isRenegotiation &&
          this._stage === ReceiverStage.RECONNECTING &&
          (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed' || pc.connectionState === 'connected')
        ) {
          this._restoreConnectedStageAfterRecovery();
        } else {
          this._emitState();
        }
      } catch (err) {
        if (this._disposed || this._epoch !== opEpoch) return;
        this._sendNegotiationFailedAndFail(
          opEpoch,
          'SDP_NEGOTIATION_ERROR',
          err && err.message ? err.message : 'Failed negotiating WebRTC SDP offer/answer'
        );
      }
    }

    async _handleIncomingIceCandidate(opEpoch, event) {
      if (this._disposed || this._epoch !== opEpoch) return;
      const init = {
        candidate: event.candidate,
        sdpMid: event.sdpMid,
        sdpMLineIndex: event.sdpMLineIndex
      };

      if (!this._pc || !this._remoteDescriptionSet) {
        if (this._bufferedIceCandidates.length >= MAX_BUFFERED_ICE_CANDIDATES) {
          this._bufferedIceCandidates.shift();
        }
        this._bufferedIceCandidates.push(init);
        return;
      }

      try {
        await this._pc.addIceCandidate(init);
      } catch (_) {}
    }

    async _flushBufferedIceCandidates(opEpoch, pc) {
      while (this._bufferedIceCandidates.length > 0) {
        if (this._disposed || this._epoch !== opEpoch || this._pc !== pc) return;
        const cand = this._bufferedIceCandidates.shift();
        try {
          await pc.addIceCandidate(cand);
        } catch (_) {}
      }
    }

    _bindStreamToVideoElement(opEpoch) {
      if (this._disposed || this._epoch !== opEpoch || !this._videoElement || !this._remoteStream) return;
      const el = this._videoElement;
      try {
        if (el.srcObject !== this._remoteStream) {
          el.srcObject = this._remoteStream;
        }
      } catch (_) {}

      this._startFrameVerification(opEpoch, el);

      if (typeof el.play === 'function') {
        try {
          const playPromise = el.play();
          if (playPromise && typeof playPromise.then === 'function') {
            playPromise.then(() => {
              if (this._disposed || this._epoch !== opEpoch) return;
              this._autoplayBlocked = false;
              this._emitState();
            }).catch((err) => {
              if (this._disposed || this._epoch !== opEpoch) return;
              if (err && (err.name === 'NotAllowedError' || String(err.message || '').toLowerCase().includes('autoplay'))) {
                this._autoplayBlocked = true;
                if (this._mediaFrameTimer) { clearTimeout(this._mediaFrameTimer); this._mediaFrameTimer = null; }
                this._setStage(ReceiverStage.AUTOPLAY_BLOCKED);
              }
            });
          }
        } catch (err) {
          if (err && err.name === 'NotAllowedError') {
            this._autoplayBlocked = true;
            if (this._mediaFrameTimer) { clearTimeout(this._mediaFrameTimer); this._mediaFrameTimer = null; }
            this._setStage(ReceiverStage.AUTOPLAY_BLOCKED);
          }
        }
      }
    }

    async retryPlayback() {
      if (this._disposed || !this._videoElement || typeof this._videoElement.play !== 'function') {
        return false;
      }
      const opEpoch = this._epoch;
      try {
        await this._videoElement.play();
        if (this._disposed || this._epoch !== opEpoch) return false;
        this._autoplayBlocked = false;
        if (this._milestones.remoteFramesRendered) {
          if (this._mediaFrameTimer) { clearTimeout(this._mediaFrameTimer); this._mediaFrameTimer = null; }
          this._setStage(ReceiverStage.REMOTE_FRAMES_RENDERED);
        } else if (this._milestones.remoteTrackReceived) {
          this._armMediaFrameTimeout(opEpoch);
          this._setStage(ReceiverStage.REMOTE_VIDEO_TRACK_RECEIVED);
        } else {
          this._emitState();
        }
        return true;
      } catch (err) {
        if (err && err.name === 'NotAllowedError') {
          this._autoplayBlocked = true;
          if (this._mediaFrameTimer) { clearTimeout(this._mediaFrameTimer); this._mediaFrameTimer = null; }
          this._setStage(ReceiverStage.AUTOPLAY_BLOCKED);
        }
        return false;
      }
    }

    _startFrameVerification(opEpoch, videoEl) {
      this._cancelFrameVerification();
      if (!videoEl || this._disposed || this._epoch !== opEpoch) return;

      if (typeof videoEl.requestVideoFrameCallback === 'function') {
        const onFrame = (_now, metadata) => {
          if (this._disposed || this._epoch !== opEpoch || this._videoElement !== videoEl) return;
          const width = (metadata && metadata.width) || videoEl.videoWidth || 0;
          const height = (metadata && metadata.height) || videoEl.videoHeight || 0;
          const presented = metadata && typeof metadata.presentedFrames === 'number' ? metadata.presentedFrames : 1;
          if (width > 0 && height > 0 && presented > 0) {
            this._renderedFrameCount = Math.max(this._renderedFrameCount + 1, presented);
            this._videoWidth = width;
            this._videoHeight = height;
            this._autoplayBlocked = false;
            this._milestones.remoteFramesRendered = true;
            if (this._mediaFrameTimer) { clearTimeout(this._mediaFrameTimer); this._mediaFrameTimer = null; }
            this._setStage(ReceiverStage.REMOTE_FRAMES_RENDERED);
          }
          if (!this._disposed && this._epoch === opEpoch) {
            this._rvfcHandle = videoEl.requestVideoFrameCallback(onFrame);
          }
        };
        this._rvfcHandle = videoEl.requestVideoFrameCallback(onFrame);
        return;
      }

      // Fallback probe for browsers lacking requestVideoFrameCallback
      this._frameCheckTimer = setInterval(async () => {
        if (this._disposed || this._epoch !== opEpoch || this._videoElement !== videoEl) {
          this._cancelFrameVerification();
          return;
        }
        const hasDims = (videoEl.videoWidth || 0) > 0 && (videoEl.videoHeight || 0) > 0;
        const decodedViaEl = (videoEl.webkitDecodedFrameCount || 0) > 0 || (videoEl.currentTime || 0) > 0;
        let statsDecoded = false;
        if (this._pc && typeof this._pc.getStats === 'function') {
          try {
            const report = await this._pc.getStats();
            report.forEach((stat) => {
              if (stat && stat.type === 'inbound-rtp' && (stat.kind === 'video' || stat.mediaType === 'video')) {
                if ((stat.framesDecoded || 0) > 0 || (stat.bytesReceived || 0) > 0) {
                  statsDecoded = true;
                }
              }
            });
          } catch (_) {}
        }
        if (this._disposed || this._epoch !== opEpoch) return;
        if (hasDims && (decodedViaEl || statsDecoded)) {
          this._renderedFrameCount = Math.max(this._renderedFrameCount + 1, 1);
          this._videoWidth = videoEl.videoWidth;
          this._videoHeight = videoEl.videoHeight;
          this._autoplayBlocked = false;
          this._milestones.remoteFramesRendered = true;
          if (this._mediaFrameTimer) { clearTimeout(this._mediaFrameTimer); this._mediaFrameTimer = null; }
          this._setStage(ReceiverStage.REMOTE_FRAMES_RENDERED);
        }
      }, 500);
      if (this._frameCheckTimer && typeof this._frameCheckTimer.unref === 'function') {
        this._frameCheckTimer.unref();
      }
    }

    _cancelFrameVerification() {
      if (this._frameCheckTimer) {
        clearInterval(this._frameCheckTimer);
        this._frameCheckTimer = null;
      }
      if (this._rvfcHandle !== null && this._videoElement && typeof this._videoElement.cancelVideoFrameCallback === 'function') {
        try { this._videoElement.cancelVideoFrameCallback(this._rvfcHandle); } catch (_) {}
      }
      this._rvfcHandle = null;
    }

    async _inspectCandidatePairStats(opEpoch, pc) {
      if (!pc || typeof pc.getStats !== 'function') return;
      try {
        const stats = await pc.getStats();
        if (this._disposed || this._epoch !== opEpoch || this._pc !== pc) return;
        let selectedPair = null;
        const localCandidates = new Map();
        const remoteCandidates = new Map();

        stats.forEach((item) => {
          if (!item) return;
          if (item.type === 'local-candidate') localCandidates.set(item.id, item);
          if (item.type === 'remote-candidate') remoteCandidates.set(item.id, item);
          if (item.type === 'transport' && item.selectedCandidatePairId) {
            selectedPair = item.selectedCandidatePairId;
          }
        });

        let activePair = null;
        stats.forEach((item) => {
          if (!item || item.type !== 'candidate-pair') return;
          if (selectedPair && item.id === selectedPair) {
            activePair = item;
          } else if (!activePair && (item.nominated || item.selected) && item.state === 'succeeded') {
            activePair = item;
          }
        });

        if (activePair) {
          const lc = localCandidates.get(activePair.localCandidateId);
          const rc = remoteCandidates.get(activePair.remoteCandidateId);
          const usesRelay = (lc && lc.candidateType === 'relay') || (rc && rc.candidateType === 'relay');
          this._transportPath = usesRelay ? TransportPath.TURN_RELAY : TransportPath.DIRECT_P2P;
          this._emitState();
        }
      } catch (_) {}
    }

    /**
     * Collects non-secret real-time WebRTC video statistics from `RTCPeerConnection.getStats()`.
     * Never returns raw IP addresses, ICE candidate strings, SDP bodies, or TURN credentials.
     * Computes instantaneous bitrate and decoded FPS strictly from delta samples over real bytes/frames.
     */
    async getMediaStats() {
      const empty = {
        available: false,
        transportPath: this._transportPath,
        candidatePairState: null,
        bytesReceived: null,
        bitrateKbps: null,
        framesDecoded: null,
        framesDropped: null,
        framesPerSecond: null,
        packetsLost: null,
        jitterMs: null,
        frameWidth: this._videoWidth > 0 ? this._videoWidth : null,
        frameHeight: this._videoHeight > 0 ? this._videoHeight : null,
        collectedAtMs: this._nowMs()
      };

      const pc = this._pc;
      if (this._disposed || !pc || typeof pc.getStats !== 'function') {
        return empty;
      }

      const opEpoch = this._epoch;
      try {
        const stats = await pc.getStats();
        if (this._disposed || this._epoch !== opEpoch || this._pc !== pc || !stats || typeof stats.forEach !== 'function') {
          return empty;
        }

        let selectedPairId = null;
        const localCandidates = new Map();
        const remoteCandidates = new Map();
        const candidatePairs = [];
        let inboundVideo = null;

        stats.forEach((item) => {
          if (!item) return;
          if (item.type === 'local-candidate') localCandidates.set(item.id, item);
          if (item.type === 'remote-candidate') remoteCandidates.set(item.id, item);
          if (item.type === 'transport' && item.selectedCandidatePairId) {
            selectedPairId = item.selectedCandidatePairId;
          }
          if (item.type === 'candidate-pair') {
            candidatePairs.push(item);
          }
          if (item.type === 'inbound-rtp' && (item.kind === 'video' || item.mediaType === 'video')) {
            inboundVideo = item;
          }
        });

        let activePair = null;
        for (const pair of candidatePairs) {
          if (selectedPairId && pair.id === selectedPairId) {
            activePair = pair;
            break;
          }
          if (!activePair && (pair.nominated || pair.selected) && pair.state === 'succeeded') {
            activePair = pair;
          }
        }

        if (activePair) {
          const lc = localCandidates.get(activePair.localCandidateId);
          const rc = remoteCandidates.get(activePair.remoteCandidateId);
          const usesRelay = (lc && lc.candidateType === 'relay') || (rc && rc.candidateType === 'relay');
          this._transportPath = usesRelay ? TransportPath.TURN_RELAY : TransportPath.DIRECT_P2P;
        }

        const nowMs = this._nowMs();
        const bytesReceived = inboundVideo && typeof inboundVideo.bytesReceived === 'number' && Number.isFinite(inboundVideo.bytesReceived)
          ? inboundVideo.bytesReceived
          : null;
        const framesDecoded = inboundVideo && typeof inboundVideo.framesDecoded === 'number' && Number.isFinite(inboundVideo.framesDecoded)
          ? inboundVideo.framesDecoded
          : null;
        const framesDropped = inboundVideo && typeof inboundVideo.framesDropped === 'number' && Number.isFinite(inboundVideo.framesDropped)
          ? inboundVideo.framesDropped
          : null;
        const packetsLost = inboundVideo && typeof inboundVideo.packetsLost === 'number' && Number.isFinite(inboundVideo.packetsLost)
          ? inboundVideo.packetsLost
          : null;
        const jitterMs = inboundVideo && typeof inboundVideo.jitter === 'number' && Number.isFinite(inboundVideo.jitter)
          ? Math.round(inboundVideo.jitter * 1000 * 10) / 10
          : null;

        let framesPerSecond = inboundVideo && typeof inboundVideo.framesPerSecond === 'number' && Number.isFinite(inboundVideo.framesPerSecond)
          ? Math.round(inboundVideo.framesPerSecond * 10) / 10
          : null;
        let bitrateKbps = null;

        const prev = this._prevMediaStatsSample;
        if (prev && prev.epoch === opEpoch) {
          const elapsedMs = nowMs - prev.timestampMs;
          if (elapsedMs >= 250) {
            if (bytesReceived !== null && prev.bytesReceived !== null && bytesReceived >= prev.bytesReceived) {
              bitrateKbps = Math.round(((bytesReceived - prev.bytesReceived) * 8) / elapsedMs);
            }
            if (framesPerSecond === null && framesDecoded !== null && prev.framesDecoded !== null && framesDecoded >= prev.framesDecoded) {
              framesPerSecond = Math.round((((framesDecoded - prev.framesDecoded) * 1000) / elapsedMs) * 10) / 10;
            }
          }
        }

        this._prevMediaStatsSample = {
          epoch: opEpoch,
          timestampMs: nowMs,
          bytesReceived,
          framesDecoded
        };

        const frameWidth = (inboundVideo && typeof inboundVideo.frameWidth === 'number' && inboundVideo.frameWidth > 0)
          ? inboundVideo.frameWidth
          : (this._videoWidth > 0 ? this._videoWidth : null);
        const frameHeight = (inboundVideo && typeof inboundVideo.frameHeight === 'number' && inboundVideo.frameHeight > 0)
          ? inboundVideo.frameHeight
          : (this._videoHeight > 0 ? this._videoHeight : null);

        return {
          available: Boolean(inboundVideo || activePair),
          transportPath: this._transportPath,
          candidatePairState: activePair && typeof activePair.state === 'string' ? activePair.state : null,
          bytesReceived,
          bitrateKbps,
          framesDecoded,
          framesDropped,
          framesPerSecond,
          packetsLost,
          jitterMs,
          frameWidth,
          frameHeight,
          collectedAtMs: nowMs
        };
      } catch (_) {
        return empty;
      }
    }

    requestIceRestart(reason) {
      if (this._disposed || !this._pc || !this._signalingClient || !this._signalingClient.isAuthenticated) {
        return false;
      }
      if (this._pc.connectionState === 'failed' || this._pc.connectionState === 'closed') {
        return false;
      }
      if (this._sessionExpiresAtMs && this._sessionExpiresAtMs <= this._nowMs()) {
        this._fail(this._epoch, 'SESSION_EXPIRED', 'Cannot restart expired session.');
        return false;
      }
      return this._signalingClient.sendRawJson(
        Signaling.buildSessionRestartPayload({
          cameraId: this._cameraId,
          sessionId: this._sessionId,
          reason: reason || 'Browser requested ICE restart'
        })
      );
    }

    _scheduleExpiryTimer(opEpoch, expiresAtMs) {
      if (this._expiryTimer) {
        clearTimeout(this._expiryTimer);
        this._expiryTimer = null;
      }
      const delay = Math.max(0, expiresAtMs - this._nowMs());
      this._expiryTimer = setTimeout(() => {
        if (this._disposed || this._epoch !== opEpoch) return;
        this._fail(opEpoch, 'SESSION_EXPIRED', 'Viewing session or TURN credentials expired.');
      }, delay);
      if (this._expiryTimer && typeof this._expiryTimer.unref === 'function') {
        this._expiryTimer.unref();
      }
    }

    _attemptBoundedReconnect(opEpoch, reason) {
      if (this._disposed || this._epoch !== opEpoch || !this._cameraId) return;
      if (this._reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
        this._fail(opEpoch, 'RECONNECT_EXHAUSTED', reason || 'Reconnect attempts exhausted.');
        return;
      }
      const attemptZeroIdx = this._reconnectAttempt;
      this._reconnectAttempt++;
      const delayMs = computeReconnectDelayMs(attemptZeroIdx, this._jitterProvider());
      this._lastReconnectDelayMs = delayMs;
      this._teardownActiveTransportOnly();
      this._setStage(ReceiverStage.RECONNECTING);
      const camId = this._cameraId;
      this._reconnectTimer = setTimeout(() => {
        if (this._disposed || this._epoch !== opEpoch) return;
        void this._startViewingInternal(camId, true);
      }, delayMs);
      if (this._reconnectTimer && typeof this._reconnectTimer.unref === 'function') {
        this._reconnectTimer.unref();
      }
    }

    _sendNegotiationFailedAndFail(opEpoch, errorCode, errorMessage) {
      if (this._signalingClient && this._signalingClient.isAuthenticated && this._cameraId && this._sessionId) {
        this._signalingClient.sendRawJson(
          Signaling.buildNegotiationFailedPayload({
            cameraId: this._cameraId,
            sessionId: this._sessionId,
            errorCode,
            reason: errorMessage
          })
        );
      }
      this._fail(opEpoch, errorCode, errorMessage);
    }

    _fail(opEpoch, errorCode, errorMessage) {
      if (this._epoch !== opEpoch && !this._disposed) return { started: false, errorCode };
      if (this._reconnectTimer) {
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = null;
      }
      this._lastErrorCode = errorCode || 'WEBRTC_FAILED';
      this._lastErrorMessage = errorMessage || 'Live camera stream unavailable.';
      this._teardownActiveTransportOnly();
      this._setStage(ReceiverStage.FAILED);
      return { started: false, errorCode: this._lastErrorCode, errorMessage: this._lastErrorMessage };
    }

    _terminateCleanly(opEpoch, finalStage, reason, errorCode) {
      if (this._epoch !== opEpoch && !this._disposed) return;
      if (this._reconnectTimer) {
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = null;
      }
      if (errorCode) this._lastErrorCode = errorCode;
      if (reason && finalStage === ReceiverStage.FAILED) this._lastErrorMessage = reason;
      this._teardownActiveTransportOnly();
      this._setStage(finalStage || ReceiverStage.CLOSED);
    }

    stop(reason) {
      if (this._reconnectTimer) {
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = null;
      }
      const stoppedCameraId = this._cameraId;
      const activeSessionId = this._sessionId;
      let terminatedOverSignaling = false;
      if (this._signalingClient && this._signalingClient.isAuthenticated && this._cameraId && this._sessionId) {
        terminatedOverSignaling = Boolean(
          this._signalingClient.sendRawJson(
            Signaling.buildSessionTerminatePayload({
              cameraId: this._cameraId,
              sessionId: this._sessionId,
              reason: reason || 'Viewer stopped playback'
            })
          )
        );
      }
      const alreadyClosed = this._stage === ReceiverStage.CLOSED && !this._pc && !this._signalingClient;
      this._epoch++;
      this._reconnectAttempt = 0;
      this._teardownActiveTransportOnly();
      if (!alreadyClosed) {
        this._setStage(ReceiverStage.CLOSED);
      }
      return {
        stopped: true,
        cameraId: stoppedCameraId,
        terminatedOverSignaling,
        sessionIdToRevoke: (!terminatedOverSignaling && activeSessionId) ? activeSessionId : null
      };
    }

    _teardownActiveTransportOnly() {
      this._clearPhaseTimers();
      if (this._requestAbortController && typeof this._requestAbortController.abort === 'function') {
        try { this._requestAbortController.abort(); } catch (_) {}
      }
      this._requestAbortController = null;
      if (this._expiryTimer) {
        clearTimeout(this._expiryTimer);
        this._expiryTimer = null;
      }
      this._cancelFrameVerification();
      this._bufferedIceCandidates = [];
      this._remoteDescriptionSet = false;
      this._prevMediaStatsSample = null;
      // Scrub volatile ICE/TURN credentials & deadline from memory immediately
      this._iceServersVolatile = null;
      this._sessionExpiresAtMs = null;
      this._sessionId = null;

      for (const track of this._remoteTracks) {
        try { track.stop(); } catch (_) {}
      }
      this._remoteTracks = [];
      this._remoteStream = null;
      if (this._videoElement) {
        try { this._videoElement.pause(); } catch (_) {}
        try { this._videoElement.srcObject = null; } catch (_) {}
      }

      const pc = this._pc;
      this._pc = null;
      if (pc) {
        try {
          pc.onicecandidate = null;
          pc.ontrack = null;
          pc.oniceconnectionstatechange = null;
          pc.onconnectionstatechange = null;
          pc.onsignalingstatechange = null;
          pc.close();
        } catch (_) {}
      }

      const sig = this._signalingClient;
      this._signalingClient = null;
      if (sig) {
        try { sig.dispose(); } catch (_) {}
      }
    }

    dispose() {
      this._disposed = true;
      this.stop('Receiver disposed');
      this.detachVideoElement();
    }
  }

  return {
    ReceiverStage,
    TransportPath,
    DEFAULT_SIGNALING_TIMEOUT_MS,
    DEFAULT_SDP_TIMEOUT_MS,
    DEFAULT_MEDIA_FRAME_TIMEOUT_MS,
    checkBrowserMediaSupport,
    MAX_BUFFERED_ICE_CANDIDATES,
    MAX_RECONNECT_ATTEMPTS,
    MAX_BACKOFF_MS,
    MAX_RECONNECT_JITTER_MS,
    computeReconnectDelayMs,
    validateTurnIceResponse,
    validateH264VideoSdp,
    CameraWebRtcReceiver
  };
}));
