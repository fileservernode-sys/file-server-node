/**
 * ZdexCloud Browser Camera Signaling Client (Phase 22.4)
 *
 * Strictly aligns with Backend `main website/Backend/src/services/camera_signaling_service.ts`
 * (`version: "1.0"`, `/ws/camera-signaling`).
 *
 * Security & Privacy Invariants:
 * - Zero viewing tokens, SDP bodies, or ICE candidates written to logs or Web Storage.
 * - Rejects binary frames, oversized payloads, wrong versions, forbidden media keys,
 *   and mismatched cameraId / sessionId messages fail-closed.
 * - Enforces wss:// TLS everywhere except explicit loopback localhost / 127.0.0.1 development.
 */
(function(root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.ZdexCameraSignaling = api;
  }
  if (typeof window !== 'undefined' && window !== root) {
    window.ZdexCameraSignaling = api;
  }
}(typeof self !== 'undefined' ? self : this, function() {
  'use strict';

  const PROTOCOL_VERSION = '1.0';
  const MAX_SDP_BYTES = 32768;
  const MAX_ICE_BYTES = 4096;
  const MAX_PAYLOAD_BYTES = 65536;
  const HEARTBEAT_INTERVAL_MS = 10000;

  const FORBIDDEN_MEDIA_KEYS = new Set([
    'dataBase64',
    'binaryPayload',
    'chunk',
    'chunkIndex',
    'totalChunks',
    'fileData',
    'filePath',
    'mediaFrame',
    'videoFrame',
    'audioFrame'
  ]);

  function getUtf8ByteLength(str) {
    if (typeof str !== 'string') return 0;
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(str).length;
    }
    if (typeof Buffer !== 'undefined') {
      return Buffer.byteLength(str, 'utf8');
    }
    return str.length;
  }

  /**
   * Derives the WebSocket URL for `/ws/camera-signaling` from the API control-plane origin
   * (never connects to Storage gateway port 4001). Enforces wss:// off-localhost.
   */
  function deriveSignalingWebSocketUrl(apiBaseUrl, signalingPath) {
    const rawPath = typeof signalingPath === 'string' && signalingPath.trim()
      ? signalingPath.trim()
      : '/ws/camera-signaling';
    if (!rawPath.endsWith('/ws/camera-signaling')) {
      return null;
    }

    let parsed;
    try {
      const fallbackOrigin = (typeof window !== 'undefined' && window.location && window.location.origin)
        ? window.location.origin
        : 'https://api.zdexcloud.com';
      parsed = new URL(apiBaseUrl || fallbackOrigin, fallbackOrigin);
    } catch (_) {
      return null;
    }

    const host = (parsed.hostname || '').toLowerCase();
    const isLocalLoopback = host === 'localhost' || host === '127.0.0.1';
    if (parsed.protocol === 'http:' && !isLocalLoopback) {
      return null;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
      return null;
    }
    if (parsed.protocol === 'ws:' && !isLocalLoopback) {
      return null;
    }

    const wsProtocol = (parsed.protocol === 'http:' || parsed.protocol === 'ws:') ? 'ws:' : 'wss:';
    return `${wsProtocol}//${parsed.host}${rawPath}`;
  }

  function buildViewerAuthPayload(params) {
    if (!params || !params.cameraId || !params.sessionId || !params.viewingToken) {
      throw new Error('cameraId, sessionId, and viewingToken are required for SIGNALING_AUTH');
    }
    return JSON.stringify({
      version: PROTOCOL_VERSION,
      type: 'SIGNALING_AUTH',
      role: 'VIEWER',
      cameraId: String(params.cameraId),
      sessionId: String(params.sessionId),
      viewingToken: String(params.viewingToken)
    });
  }

  function buildSessionInitiatePayload(params) {
    if (!params || !params.cameraId || !params.sessionId) {
      throw new Error('cameraId and sessionId are required for SESSION_INITIATE');
    }
    const payload = {
      version: PROTOCOL_VERSION,
      type: 'SESSION_INITIATE',
      cameraId: String(params.cameraId),
      sessionId: String(params.sessionId)
    };
    if (params.requestId) {
      payload.requestId = String(params.requestId).slice(0, 128);
    }
    return JSON.stringify(payload);
  }

  function buildAnswerPayload(params) {
    if (!params || !params.cameraId || !params.sessionId || !params.sdp) {
      throw new Error('cameraId, sessionId, and sdp are required for WEBRTC_ANSWER');
    }
    if (getUtf8ByteLength(params.sdp) > MAX_SDP_BYTES || params.sdp.length === 0) {
      throw new Error('WEBRTC_ANSWER SDP exceeds protocol bounds');
    }
    return JSON.stringify({
      version: PROTOCOL_VERSION,
      type: 'WEBRTC_ANSWER',
      cameraId: String(params.cameraId),
      sessionId: String(params.sessionId),
      sdpType: 'answer',
      sdp: params.sdp
    });
  }

  function buildOfferPayload(params) {
    if (!params || !params.cameraId || !params.sessionId || !params.sdp) {
      throw new Error('cameraId, sessionId, and sdp are required for WEBRTC_OFFER');
    }
    if (getUtf8ByteLength(params.sdp) > MAX_SDP_BYTES || params.sdp.length === 0) {
      throw new Error('WEBRTC_OFFER SDP exceeds protocol bounds');
    }
    const obj = {
      version: PROTOCOL_VERSION,
      type: 'WEBRTC_OFFER',
      cameraId: String(params.cameraId),
      sessionId: String(params.sessionId),
      sdpType: 'offer',
      sdp: params.sdp
    };
    if (typeof params.renegotiation === 'boolean') {
      obj.renegotiation = params.renegotiation;
    }
    return JSON.stringify(obj);
  }

  function buildIceCandidatePayload(params) {
    if (!params || !params.cameraId || !params.sessionId || typeof params.candidate !== 'string') {
      throw new Error('cameraId, sessionId, and candidate are required for ICE_CANDIDATE');
    }
    if (getUtf8ByteLength(params.candidate) > MAX_ICE_BYTES) {
      throw new Error('ICE_CANDIDATE exceeds maximum allowed length');
    }
    const obj = {
      version: PROTOCOL_VERSION,
      type: 'ICE_CANDIDATE',
      cameraId: String(params.cameraId),
      sessionId: String(params.sessionId),
      candidate: params.candidate
    };
    if (params.sdpMid !== undefined) obj.sdpMid = params.sdpMid;
    if (params.sdpMLineIndex !== undefined) obj.sdpMLineIndex = params.sdpMLineIndex;
    if (params.usernameFragment !== undefined && params.usernameFragment !== null) {
      obj.usernameFragment = String(params.usernameFragment).slice(0, 256);
    }
    return JSON.stringify(obj);
  }

  function buildSessionRestartPayload(params) {
    if (!params || !params.cameraId || !params.sessionId) {
      throw new Error('cameraId and sessionId are required for SESSION_RESTART');
    }
    return JSON.stringify({
      version: PROTOCOL_VERSION,
      type: 'SESSION_RESTART',
      cameraId: String(params.cameraId),
      sessionId: String(params.sessionId),
      ...(params.reason ? { reason: String(params.reason).slice(0, 256) } : {})
    });
  }

  function buildNegotiationFailedPayload(params) {
    if (!params || !params.cameraId || !params.sessionId) {
      throw new Error('cameraId and sessionId are required for NEGOTIATION_FAILED');
    }
    return JSON.stringify({
      version: PROTOCOL_VERSION,
      type: 'NEGOTIATION_FAILED',
      cameraId: String(params.cameraId),
      sessionId: String(params.sessionId),
      ...(params.errorCode ? { errorCode: String(params.errorCode).slice(0, 64) } : {}),
      ...(params.reason ? { reason: String(params.reason).slice(0, 256) } : {})
    });
  }

  function buildSessionTerminatePayload(params) {
    if (!params || !params.cameraId || !params.sessionId) {
      throw new Error('cameraId and sessionId are required for SESSION_TERMINATE');
    }
    return JSON.stringify({
      version: PROTOCOL_VERSION,
      type: 'SESSION_TERMINATE',
      cameraId: String(params.cameraId),
      sessionId: String(params.sessionId),
      ...(params.reason ? { reason: String(params.reason).slice(0, 256) } : {})
    });
  }

  function buildPingPayload(params) {
    return JSON.stringify({
      version: PROTOCOL_VERSION,
      type: 'PING',
      ...(params && params.cameraId ? { cameraId: String(params.cameraId) } : {}),
      ...(params && params.sessionId ? { sessionId: String(params.sessionId) } : {}),
      timestamp: new Date().toISOString()
    });
  }

  function containsForbiddenMediaKey(obj) {
    if (!obj || typeof obj !== 'object') return false;
    for (const key of Object.keys(obj)) {
      if (FORBIDDEN_MEDIA_KEYS.has(key)) return true;
    }
    return false;
  }

  /**
   * Fail-closed parser for server -> viewer messages over `/ws/camera-signaling`.
   */
  function parseServerSignalingMessage(rawData, expected) {
    if (typeof rawData !== 'string') {
      return { ok: false, code: 'BINARY_FRAMES_NOT_SUPPORTED', message: 'Binary signaling frames are forbidden' };
    }
    if (getUtf8ByteLength(rawData) > MAX_PAYLOAD_BYTES) {
      return { ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Signaling payload exceeds maximum size' };
    }

    let msg;
    try {
      msg = JSON.parse(rawData);
    } catch (_) {
      return { ok: false, code: 'INVALID_JSON', message: 'Malformed JSON signaling frame' };
    }

    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return { ok: false, code: 'INVALID_SIGNALING_PAYLOAD', message: 'Signaling payload must be a JSON object' };
    }

    if (containsForbiddenMediaKey(msg)) {
      return { ok: false, code: 'MEDIA_PAYLOAD_FORBIDDEN', message: 'Media payload fields forbidden on signaling' };
    }

    if (msg.version !== PROTOCOL_VERSION) {
      return { ok: false, code: 'PROTOCOL_VERSION_UNSUPPORTED', message: 'Unsupported protocol version' };
    }

    if (typeof msg.type !== 'string' || !msg.type) {
      return { ok: false, code: 'INVALID_SIGNALING_PAYLOAD', message: 'Missing signaling type' };
    }

    if (msg.type === 'SIGNALING_ERROR') {
      return {
        ok: true,
        event: {
          type: 'SIGNALING_ERROR',
          code: typeof msg.code === 'string' ? msg.code : 'SIGNALING_ERROR',
          message: typeof msg.message === 'string' ? msg.message : 'Signaling error'
        }
      };
    }

    const expectedCameraId = expected && expected.expectedCameraId;
    const expectedSessionId = expected && expected.expectedSessionId;

    if (!msg.cameraId || (expectedCameraId && msg.cameraId !== expectedCameraId)) {
      return { ok: false, code: 'CAMERA_MISMATCH', message: 'Mismatched or missing cameraId' };
    }

    if (msg.type === 'SIGNALING_AUTH_OK') {
      if (!msg.sessionId || (expectedSessionId && msg.sessionId !== expectedSessionId)) {
        return { ok: false, code: 'SESSION_MISMATCH', message: 'Mismatched sessionId in SIGNALING_AUTH_OK' };
      }
      return {
        ok: true,
        event: {
          type: 'SIGNALING_AUTH_OK',
          role: msg.role || 'VIEWER',
          cameraId: msg.cameraId,
          sessionId: msg.sessionId,
          connectionId: msg.connectionId || null,
          epoch: typeof msg.epoch === 'number' ? msg.epoch : 0,
          expiresAt: typeof msg.expiresAt === 'string' ? msg.expiresAt : null,
          cameraConnected: Boolean(msg.cameraConnected)
        }
      };
    }

    if (msg.type === 'PONG' || msg.type === 'PING') {
      return { ok: true, event: { type: msg.type, cameraId: msg.cameraId } };
    }

    if (msg.type === 'SIGNALING_DISCONNECTED') {
      if (msg.sessionId && expectedSessionId && msg.sessionId !== expectedSessionId) {
        return { ok: false, code: 'SESSION_MISMATCH', message: 'Mismatched sessionId in SIGNALING_DISCONNECTED' };
      }
      return {
        ok: true,
        event: {
          type: 'SIGNALING_DISCONNECTED',
          cameraId: msg.cameraId,
          sessionId: msg.sessionId || null,
          code: msg.code || 'SESSION_SUPERSEDED',
          reason: msg.reason || 'Signaling disconnected'
        }
      };
    }

    if (!msg.sessionId || (expectedSessionId && msg.sessionId !== expectedSessionId)) {
      return { ok: false, code: 'SESSION_MISMATCH', message: 'Mismatched or missing sessionId' };
    }

    switch (msg.type) {
      case 'WEBRTC_OFFER': {
        if (msg.sdpType !== 'offer' || typeof msg.sdp !== 'string' || !msg.sdp || getUtf8ByteLength(msg.sdp) > MAX_SDP_BYTES) {
          return { ok: false, code: 'INVALID_SDP_OFFER', message: 'Malformed WEBRTC_OFFER payload' };
        }
        return {
          ok: true,
          event: {
            type: 'WEBRTC_OFFER',
            cameraId: msg.cameraId,
            sessionId: msg.sessionId,
            sdp: msg.sdp,
            renegotiation: Boolean(msg.renegotiation),
            fromRole: msg.fromRole || null
          }
        };
      }
      case 'WEBRTC_ANSWER': {
        if (msg.sdpType !== 'answer' || typeof msg.sdp !== 'string' || !msg.sdp || getUtf8ByteLength(msg.sdp) > MAX_SDP_BYTES) {
          return { ok: false, code: 'INVALID_SDP_ANSWER', message: 'Malformed WEBRTC_ANSWER payload' };
        }
        return {
          ok: true,
          event: {
            type: 'WEBRTC_ANSWER',
            cameraId: msg.cameraId,
            sessionId: msg.sessionId,
            sdp: msg.sdp,
            fromRole: msg.fromRole || null
          }
        };
      }
      case 'ICE_CANDIDATE': {
        if (typeof msg.candidate !== 'string' || getUtf8ByteLength(msg.candidate) > MAX_ICE_BYTES) {
          return { ok: false, code: 'INVALID_ICE_CANDIDATE', message: 'Malformed ICE_CANDIDATE payload' };
        }
        return {
          ok: true,
          event: {
            type: 'ICE_CANDIDATE',
            cameraId: msg.cameraId,
            sessionId: msg.sessionId,
            candidate: msg.candidate,
            sdpMid: msg.sdpMid !== undefined ? msg.sdpMid : null,
            sdpMLineIndex: typeof msg.sdpMLineIndex === 'number' ? msg.sdpMLineIndex : null,
            usernameFragment: typeof msg.usernameFragment === 'string' ? msg.usernameFragment : null,
            fromRole: msg.fromRole || null
          }
        };
      }
      case 'SESSION_RESTART':
        return {
          ok: true,
          event: {
            type: 'SESSION_RESTART',
            cameraId: msg.cameraId,
            sessionId: msg.sessionId,
            reason: typeof msg.reason === 'string' ? msg.reason : 'ICE restart requested',
            fromRole: msg.fromRole || null
          }
        };
      case 'NEGOTIATION_FAILED':
        return {
          ok: true,
          event: {
            type: 'NEGOTIATION_FAILED',
            cameraId: msg.cameraId,
            sessionId: msg.sessionId,
            errorCode: typeof msg.errorCode === 'string' ? msg.errorCode : 'NEGOTIATION_FAILED',
            reason: typeof msg.reason === 'string' ? msg.reason : 'Peer negotiation failed',
            fromRole: msg.fromRole || null
          }
        };
      case 'SESSION_TERMINATE':
        return {
          ok: true,
          event: {
            type: 'SESSION_TERMINATE',
            cameraId: msg.cameraId,
            sessionId: msg.sessionId,
            reason: typeof msg.reason === 'string' ? msg.reason : 'Session terminated',
            fromRole: msg.fromRole || null
          }
        };
      case 'PEER_DISCONNECTED':
        return {
          ok: true,
          event: {
            type: 'PEER_DISCONNECTED',
            cameraId: msg.cameraId,
            sessionId: msg.sessionId,
            role: msg.role || 'CAMERA',
            temporary: Boolean(msg.temporary),
            reason: typeof msg.reason === 'string' ? msg.reason : 'Peer disconnected'
          }
        };
      default:
        return { ok: false, code: 'UNSUPPORTED_MESSAGE_TYPE', message: 'Unsupported signaling message type' };
    }
  }

  class CameraSignalingSocketClient {
    constructor(options) {
      this._webSocketFactory = (options && options.webSocketFactory) ||
        ((url) => new WebSocket(url));
      this._onEvent = (options && options.onEvent) || (() => {});
      this._onClose = (options && options.onClose) || (() => {});
      this._onProtocolViolation = (options && options.onProtocolViolation) || (() => {});

      this._ws = null;
      this._generation = 0;
      this._heartbeatTimer = null;
      this._isAuthenticated = false;
      this._isDisposed = false;
      this._cameraId = null;
      this._sessionId = null;
      this._pendingViewingToken = null;
    }

    get isAuthenticated() {
      return this._isAuthenticated && !this._isDisposed;
    }

    get isOpen() {
      return Boolean(this._ws && this._ws.readyState === 1 && !this._isDisposed);
    }

    connect(params) {
      if (this._isDisposed) return false;
      const { url, cameraId, sessionId, viewingToken } = params || {};
      if (!url || !cameraId || !sessionId || !viewingToken) {
        return false;
      }

      this.disconnect('Replaced by new signaling connection');
      const gen = ++this._generation;
      this._cameraId = cameraId;
      this._sessionId = sessionId;
      this._pendingViewingToken = viewingToken;
      this._isAuthenticated = false;

      let ws;
      try {
        ws = this._webSocketFactory(url);
      } catch (err) {
        this._pendingViewingToken = null;
        this._onClose({ code: 4000, reason: 'WebSocket construction failed', generation: gen });
        return false;
      }
      this._ws = ws;

      ws.onopen = () => {
        if (this._isDisposed || this._generation !== gen) {
          try { ws.close(1000, 'Stale socket'); } catch (_) {}
          return;
        }
        const tok = this._pendingViewingToken;
        // Clear viewingToken immediately once dispatched over TLS WebSocket
        this._pendingViewingToken = null;
        if (!tok) {
          try { ws.close(4401, 'Missing viewing token'); } catch (_) {}
          return;
        }
        try {
          ws.send(buildViewerAuthPayload({
            cameraId: this._cameraId,
            sessionId: this._sessionId,
            viewingToken: tok
          }));
        } catch (_) {
          try { ws.close(4000, 'Failed sending SIGNALING_AUTH'); } catch (_) {}
        }
      };

      ws.onmessage = (evt) => {
        if (this._isDisposed || this._generation !== gen) return;
        const parsed = parseServerSignalingMessage(evt && evt.data, {
          expectedCameraId: this._cameraId,
          expectedSessionId: this._sessionId
        });
        if (!parsed.ok) {
          this._onProtocolViolation(parsed);
          return;
        }
        const event = parsed.event;
        if (event.type === 'SIGNALING_AUTH_OK') {
          this._isAuthenticated = true;
          this._startHeartbeat(gen);
        }
        this._onEvent(event);
      };

      ws.onerror = () => {
        if (this._isDisposed || this._generation !== gen) return;
      };

      ws.onclose = (evt) => {
        if (this._generation !== gen) return;
        this._stopHeartbeat();
        this._isAuthenticated = false;
        this._pendingViewingToken = null;
        this._ws = null;
        this._onClose({
          code: (evt && typeof evt.code === 'number') ? evt.code : 1006,
          reason: (evt && typeof evt.reason === 'string') ? evt.reason : 'Connection closed',
          generation: gen
        });
      };

      return true;
    }

    _startHeartbeat(expectedGen) {
      this._stopHeartbeat();
      if (this._isDisposed || this._generation !== expectedGen) return;
      this._heartbeatTimer = setInterval(() => {
        if (this._isDisposed || this._generation !== expectedGen || !this.isAuthenticated) {
          this._stopHeartbeat();
          return;
        }
        this.sendRawJson(buildPingPayload({ cameraId: this._cameraId, sessionId: this._sessionId }));
      }, HEARTBEAT_INTERVAL_MS);
      if (this._heartbeatTimer && typeof this._heartbeatTimer.unref === 'function') {
        this._heartbeatTimer.unref();
      }
    }

    _stopHeartbeat() {
      if (this._heartbeatTimer) {
        clearInterval(this._heartbeatTimer);
        this._heartbeatTimer = null;
      }
    }

    sendRawJson(jsonText) {
      if (this._isDisposed || !this._ws || this._ws.readyState !== 1) return false;
      try {
        this._ws.send(jsonText);
        return true;
      } catch (_) {
        return false;
      }
    }

    disconnect(reason) {
      this._generation++;
      this._stopHeartbeat();
      this._isAuthenticated = false;
      this._pendingViewingToken = null;
      const ws = this._ws;
      this._ws = null;
      if (ws) {
        try {
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null;
          if (ws.readyState === 0 || ws.readyState === 1) {
            ws.close(1000, reason || 'Viewer disconnected');
          }
        } catch (_) {}
      }
    }

    dispose() {
      this._isDisposed = true;
      this.disconnect('Disposed');
    }
  }

  return {
    PROTOCOL_VERSION,
    MAX_SDP_BYTES,
    MAX_ICE_BYTES,
    MAX_PAYLOAD_BYTES,
    HEARTBEAT_INTERVAL_MS,
    FORBIDDEN_MEDIA_KEYS,
    deriveSignalingWebSocketUrl,
    buildViewerAuthPayload,
    buildSessionInitiatePayload,
    buildOfferPayload,
    buildAnswerPayload,
    buildIceCandidatePayload,
    buildSessionRestartPayload,
    buildNegotiationFailedPayload,
    buildSessionTerminatePayload,
    buildPingPayload,
    parseServerSignalingMessage,
    CameraSignalingSocketClient
  };
}));
