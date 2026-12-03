/**
 * ZdexCloud Frontend Camera API Client (Phase 23.1)
 *
 * Wraps only verified Backend Camera REST endpoints via the authenticated session client
 * (`window.apiRequest` with HttpOnly `__Host-zdex_session` cookie and in-memory `x-zdex-csrf-token`).
 *
 * Security & Architecture Invariants:
 * - Zero secrets, viewing tokens (`cvt_`), pairing tokens (`pct_`), or TURN passwords stored in Web Storage.
 * - Single-flight deduplication on mutating requests to avoid accidental duplicate submissions.
 * - Fail-closed client validation preserving backend ownership & entitlement enforcement.
 */
(function(root, factory) {
  'use strict';
  const instance = factory();
  if (typeof define === 'function' && define.amd) {
    define([], function() { return instance; });
  } else if (typeof module === 'object' && module.exports) {
    module.exports = instance;
  }
  if (root) {
    root.CameraAPI = root.CameraAPI ? Object.assign(root.CameraAPI, instance) : instance;
  }
  if (typeof window !== 'undefined' && window !== root) {
    window.CameraAPI = window.CameraAPI ? Object.assign(window.CameraAPI, instance) : instance;
  }
}(typeof self !== 'undefined' ? self : this, function() {
  'use strict';

  const _inFlightMutations = new Map();

  const ALLOWED_RESOLUTIONS = ['360p', '480p', '720p', '1080p'];
  const ALLOWED_LENS_FACINGS = ['BACK', 'FRONT'];

  const ERROR_COPY = {
    UNAUTHORIZED: {
      title: 'Session Expired',
      message: 'Your platform session has expired. Please sign in again.',
      retryable: false
    },
    CAMERA_SUBSCRIPTION_REQUIRED: {
      title: 'Camera Subscription Required',
      message: 'An active ZdexCloud Camera or Unified Pro plan is required to register or view cameras.',
      retryable: false
    },
    CAMERA_STREAMING_NOT_ENTITLED: {
      title: 'Streaming Not Entitled',
      message: 'Live camera viewing requires an active Camera or Unified Pro entitlement.',
      retryable: false
    },
    MAX_CAMERAS_REACHED: {
      title: 'Camera Limit Reached',
      message: 'Your account has reached its maximum entitled camera slot limit.',
      retryable: false
    },
    TURN_UNAVAILABLE: {
      title: 'Relay Traversal Unavailable',
      message: 'Session TURN relay credentials could not be provisioned right now. Direct LAN connections may require TURN fallback.',
      retryable: true
    },
    CAMERA_SIGNALING_OFFLINE: {
      title: 'Camera Device Offline',
      message: 'The Android camera device is not connected to the signaling channel. Open ZdexCloud on the phone and start Camera Mode.',
      retryable: true
    },
    VIEWER_CAPACITY_EXCEEDED: {
      title: 'Viewer Limit Reached',
      message: 'Maximum concurrent browser viewers are already connected to this camera.',
      retryable: true
    },
    SESSION_EXPIRED: {
      title: 'Viewing Session Expired',
      message: 'The short-lived viewing authorization or TURN credential window expired. Start a fresh viewing session to resume.',
      retryable: true
    },
    SESSION_REVOKED: {
      title: 'Viewing Session Revoked',
      message: 'This viewing session was terminated or revoked.',
      retryable: false
    },
    SESSION_REJECTED: {
      title: 'Authorization Rejected',
      message: 'Signaling authorization was rejected by the control plane.',
      retryable: false
    },
    RECONNECT_EXHAUSTED: {
      title: 'Connection Interrupted',
      message: 'Automatic reconnection reached the 6-attempt ceiling without restoring the media stream.',
      retryable: true
    },
    SDP_H264_PROFILE_INCOMPATIBLE: {
      title: 'Video Codec Incompatible',
      message: 'No compatible H.264 Baseline or Constrained Baseline stream profile was negotiated.',
      retryable: false
    },
    SDP_MISSING_DTLS_FINGERPRINT: {
      title: 'Media Encryption Required',
      message: 'WebRTC DTLS-SRTP security fingerprint was missing from session negotiation.',
      retryable: false
    },
    DEVICE_REVOKED: {
      title: 'Device Credential Revoked',
      message: 'This Android device credential has been revoked and must re-enroll before streaming.',
      retryable: false
    },
    CAMERA_NOT_LINKED_TO_DEVICE: {
      title: 'No Physical Phone Linked',
      message: 'Link this camera slot to an Android device before starting capture or live viewing.',
      retryable: false
    },
    NOT_FOUND: {
      title: 'Camera Not Found',
      message: 'The requested camera instance is unavailable or no longer belongs to this account.',
      retryable: false
    },
    RATE_LIMITED: {
      title: 'Too Many Requests',
      message: 'Please wait a moment before sending more camera requests.',
      retryable: true
    },
    INVALID_PAIRING_TOKEN: {
      title: 'Invalid Pairing Token',
      message: 'This pairing token is invalid or has already been used. Generate a new pairing challenge if needed.',
      retryable: false
    },
    PAIRING_TOKEN_EXPIRED: {
      title: 'Pairing Challenge Expired',
      message: 'The 10-minute pairing challenge expired before your Android device consumed it. Generate a fresh challenge token.',
      retryable: true
    },
    FORBIDDEN: {
      title: 'Permission Denied',
      message: 'You do not have permission to perform this action on the selected camera or device.',
      retryable: false
    },
    CAMERA_DEVICE_NOT_ELIGIBLE: {
      title: 'Device Not Eligible for Camera',
      message: 'This Android device is missing an active Camera credential or verified installation identity. Pair or enroll from the Android app first.',
      retryable: false
    },
    CREDENTIAL_EXPIRED: {
      title: 'Device Credential Expired',
      message: 'This Android device authentication credential has expired. Re-register or refresh the device in the Android app.',
      retryable: false
    },
    OWNERSHIP_CONFLICT: {
      title: 'Device Ownership Conflict',
      message: 'This device installation is claimed by another ZdexCloud account.',
      retryable: false
    },
    REQUEST_ABORTED: {
      title: 'Request Cancelled',
      message: 'The pending camera request was cancelled before completion.',
      retryable: false
    },
    NETWORK_ERROR: {
      title: 'Control Plane Unreachable',
      message: 'Unable to communicate with the ZdexCloud backend API.',
      retryable: true
    }
  };

  function isValidCameraId(cameraId) {
    if (typeof cameraId !== 'string') return false;
    const trimmed = cameraId.trim();
    return /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(trimmed);
  }

  function isSafePathSegmentId(value) {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 128) return false;
    return !/[\\/?#\s]/.test(trimmed) && !trimmed.includes('..');
  }

  function resolveRequestFn(overrideRequestApi) {
    if (typeof overrideRequestApi === 'function') {
      return overrideRequestApi;
    }
    if (typeof window !== 'undefined') {
      if (typeof window.apiRequest === 'function') {
        return window.apiRequest;
      }
      if (window.AuthService && typeof window.AuthService.apiRequest === 'function') {
        return window.AuthService.apiRequest.bind(window.AuthService);
      }
    }
    if (typeof globalThis !== 'undefined' && typeof globalThis.apiRequest === 'function') {
      return globalThis.apiRequest;
    }
    return null;
  }

  async function executeRequest(endpoint, method, body, deduplicate, requestApiOverride, requestOptions) {
    const signal = requestOptions && requestOptions.signal ? requestOptions.signal : null;
    if (signal && signal.aborted) {
      return {
        ok: false,
        aborted: true,
        status: 0,
        data: {
          success: false,
          error: {
            code: 'REQUEST_ABORTED',
            message: 'Request cancelled.'
          }
        }
      };
    }

    const requestFn = resolveRequestFn(requestApiOverride);
    if (!requestFn) {
      return {
        ok: false,
        status: 0,
        data: {
          success: false,
          error: {
            code: 'CLIENT_CONFIGURATION_ERROR',
            message: 'ZdexCloud API client is unavailable.'
          }
        }
      };
    }

    const upperMethod = (method || 'GET').toUpperCase();
    const dedupeKey = deduplicate
      ? `${upperMethod}:${endpoint}:${body ? JSON.stringify(body) : ''}`
      : null;

    if (dedupeKey && _inFlightMutations.has(dedupeKey)) {
      return _inFlightMutations.get(dedupeKey);
    }

    const promise = (async () => {
      try {
        if (signal) {
          return await requestFn(endpoint, upperMethod, body, { signal });
        }
        return await requestFn(endpoint, upperMethod, body);
      } catch (err) {
        if ((err && err.name === 'AbortError') || (signal && signal.aborted)) {
          return {
            ok: false,
            aborted: true,
            status: 0,
            data: {
              success: false,
              error: {
                code: 'REQUEST_ABORTED',
                message: 'Request cancelled.'
              }
            }
          };
        }
        return {
          ok: false,
          status: 0,
          data: {
            success: false,
            error: {
              code: 'NETWORK_ERROR',
              message: err && err.message ? err.message : 'Network error communicating with control plane.'
            }
          }
        };
      } finally {
        if (dedupeKey) {
          _inFlightMutations.delete(dedupeKey);
        }
      }
    })();

    if (dedupeKey) {
      _inFlightMutations.set(dedupeKey, promise);
    }

    return promise;
  }

  function normalizeCameraError(errorOrResponse, fallbackCode) {
    let code = fallbackCode || 'NETWORK_ERROR';
    let rawMessage = '';

    if (errorOrResponse && errorOrResponse.data && errorOrResponse.data.error) {
      code = errorOrResponse.data.error.code || code;
      rawMessage = errorOrResponse.data.error.message || '';
    } else if (errorOrResponse && errorOrResponse.error) {
      code = errorOrResponse.error.code || code;
      rawMessage = errorOrResponse.error.message || '';
    } else if (errorOrResponse && typeof errorOrResponse === 'object') {
      code = errorOrResponse.errorCode || errorOrResponse.code || code;
      rawMessage = errorOrResponse.errorMessage || errorOrResponse.message || '';
    } else if (typeof errorOrResponse === 'string') {
      rawMessage = errorOrResponse;
    }

    const mapped = ERROR_COPY[code];
    if (mapped) {
      return {
        code,
        title: mapped.title,
        message: rawMessage && rawMessage.length <= 200 && code !== 'UNAUTHORIZED'
          ? rawMessage
          : mapped.message,
        retryable: mapped.retryable
      };
    }

    return {
      code,
      title: 'Camera Operation Failed',
      message: rawMessage && rawMessage.length <= 200
        ? rawMessage
        : 'An unexpected camera control-plane error occurred.',
      retryable: true
    };
  }

  function sanitizeConfigPatch(input) {
    const patch = {};
    if (!input || typeof input !== 'object') {
      return patch;
    }

    if (typeof input.cameraName === 'string') {
      const trimmed = input.cameraName.trim();
      if (trimmed.length >= 1 && trimmed.length <= 64) {
        patch.cameraName = trimmed;
      }
    }
    if (typeof input.resolution === 'string' && ALLOWED_RESOLUTIONS.includes(input.resolution)) {
      patch.resolution = input.resolution;
    }
    if (input.fps !== undefined && input.fps !== null) {
      const numericFps = Number(input.fps);
      if (Number.isInteger(numericFps) && numericFps >= 5 && numericFps <= 30) {
        patch.fps = numericFps;
      }
    }
    if (typeof input.lensFacing === 'string') {
      const upperLens = input.lensFacing.trim().toUpperCase();
      if (ALLOWED_LENS_FACINGS.includes(upperLens)) {
        patch.lensFacing = upperLens;
      }
    }

    return patch;
  }

  function validateCameraConfigForm(input) {
    const errors = {};
    const patch = {};
    const src = input && typeof input === 'object' ? input : {};

    if (src.cameraName !== undefined) {
      const trimmedName = typeof src.cameraName === 'string' ? src.cameraName.trim() : '';
      if (trimmedName.length < 1 || trimmedName.length > 64) {
        errors.cameraName = 'Camera name must be between 1 and 64 characters.';
      } else {
        patch.cameraName = trimmedName;
      }
    }

    if (src.resolution !== undefined) {
      const resVal = typeof src.resolution === 'string' ? src.resolution.trim() : '';
      if (!ALLOWED_RESOLUTIONS.includes(resVal)) {
        errors.resolution = 'Resolution must be one of 360p, 480p, 720p, or 1080p.';
      } else {
        patch.resolution = resVal;
      }
    }

    if (src.fps !== undefined && src.fps !== null && src.fps !== '') {
      const numericFps = Number(src.fps);
      if (!Number.isInteger(numericFps) || numericFps < 5 || numericFps > 30) {
        errors.fps = 'Frame rate must be a whole number between 5 and 30 FPS.';
      } else {
        patch.fps = numericFps;
      }
    } else if (src.fps === '') {
      errors.fps = 'Frame rate must be a whole number between 5 and 30 FPS.';
    }

    if (src.lensFacing !== undefined) {
      const upperLens = typeof src.lensFacing === 'string' ? src.lensFacing.trim().toUpperCase() : '';
      if (!ALLOWED_LENS_FACINGS.includes(upperLens)) {
        errors.lensFacing = 'Camera lens selection must be BACK or FRONT.';
      } else {
        patch.lensFacing = upperLens;
      }
    }

    if (Object.keys(patch).length === 0 && Object.keys(errors).length === 0) {
      errors.form = 'Modify at least one camera setting before saving.';
    }

    return {
      valid: Object.keys(errors).length === 0,
      patch,
      errors
    };
  }

  const CameraAPI = {
    ALLOWED_RESOLUTIONS,
    ALLOWED_LENS_FACINGS,
    isValidCameraId,
    normalizeCameraError,
    sanitizeConfigPatch,
    validateCameraConfigForm,

    async listCameras(query, opts) {
      const params = new URLSearchParams();
      if (query && typeof query === 'object') {
        if (query.status) params.set('status', String(query.status));
        if (query.deviceId) params.set('deviceId', String(query.deviceId));
        if (query.limit) params.set('limit', String(query.limit));
        if (query.page) params.set('page', String(query.page));
      }
      const qs = params.toString();
      return executeRequest(`/cameras${qs ? `?${qs}` : ''}`, 'GET', null, false, opts && opts.requestApi, opts);
    },

    async getCameraDetails(cameraId, opts) {
      if (!isSafePathSegmentId(cameraId)) {
        return { ok: false, status: 400, data: { success: false, error: { code: 'VALIDATION_ERROR', message: 'Valid cameraId is required' } } };
      }
      return executeRequest(`/cameras/${encodeURIComponent(String(cameraId).trim())}`, 'GET', null, false, opts && opts.requestApi, opts);
    },

    async getCameraStatus(cameraId, opts) {
      if (!isSafePathSegmentId(cameraId)) {
        return { ok: false, status: 400, data: { success: false, error: { code: 'VALIDATION_ERROR', message: 'Valid cameraId is required' } } };
      }
      return executeRequest(`/cameras/${encodeURIComponent(String(cameraId).trim())}/status`, 'GET', null, false, opts && opts.requestApi, opts);
    },

    async getCameraSignalingState(cameraId, opts) {
      if (!isSafePathSegmentId(cameraId)) {
        return { ok: false, status: 400, data: { success: false, error: { code: 'VALIDATION_ERROR', message: 'Valid cameraId is required' } } };
      }
      return executeRequest(`/cameras/${encodeURIComponent(String(cameraId).trim())}/signaling`, 'GET', null, false, opts && opts.requestApi, opts);
    },

    async registerCamera(payload, opts) {
      const clean = sanitizeConfigPatch(payload);
      if (payload && typeof payload.deviceId === 'string' && payload.deviceId.trim()) {
        clean.deviceId = payload.deviceId.trim();
      }
      if (Object.keys(clean).length === 0 && !(payload && payload.cameraName)) {
        return { ok: false, status: 400, data: { success: false, error: { code: 'VALIDATION_ERROR', message: 'Camera configuration details are required' } } };
      }
      return executeRequest('/cameras', 'POST', clean, true, opts && opts.requestApi, opts);
    },

    async updateCameraConfig(cameraId, payload, opts) {
      if (!isValidCameraId(cameraId)) {
        return { ok: false, status: 400, data: { success: false, error: { code: 'VALIDATION_ERROR', message: 'Valid cameraId is required' } } };
      }
      const patch = sanitizeConfigPatch(payload);
      if (Object.keys(patch).length === 0) {
        return { ok: false, status: 400, data: { success: false, error: { code: 'VALIDATION_ERROR', message: 'No valid editable camera fields provided' } } };
      }
      return executeRequest(`/cameras/${encodeURIComponent(String(cameraId).trim())}`, 'PATCH', patch, true, opts && opts.requestApi, opts);
    },

    async startCamera(cameraId, opts) {
      if (!isSafePathSegmentId(cameraId)) {
        return { ok: false, status: 400, data: { success: false, error: { code: 'VALIDATION_ERROR', message: 'Valid cameraId is required' } } };
      }
      return executeRequest(`/cameras/${encodeURIComponent(String(cameraId).trim())}/start`, 'POST', {}, true, opts && opts.requestApi, opts);
    },

    async stopCamera(cameraId, opts) {
      if (!isSafePathSegmentId(cameraId)) {
        return { ok: false, status: 400, data: { success: false, error: { code: 'VALIDATION_ERROR', message: 'Valid cameraId is required' } } };
      }
      return executeRequest(`/cameras/${encodeURIComponent(String(cameraId).trim())}/stop`, 'POST', {}, true, opts && opts.requestApi, opts);
    },

    async unregisterCamera(cameraId, opts) {
      if (!isSafePathSegmentId(cameraId)) {
        return { ok: false, status: 400, data: { success: false, error: { code: 'VALIDATION_ERROR', message: 'Valid cameraId is required' } } };
      }
      return executeRequest(`/cameras/${encodeURIComponent(String(cameraId).trim())}`, 'DELETE', null, true, opts && opts.requestApi, opts);
    },

    async createPairingChallenge(cameraId, opts) {
      if (!isSafePathSegmentId(cameraId)) {
        return { ok: false, status: 400, data: { success: false, error: { code: 'VALIDATION_ERROR', message: 'Valid cameraId is required' } } };
      }
      return executeRequest(`/cameras/${encodeURIComponent(String(cameraId).trim())}/pairing-challenge`, 'POST', {}, true, opts && opts.requestApi, opts);
    },

    async associateDevice(cameraId, payload, opts) {
      if (!isSafePathSegmentId(cameraId) || !payload || (!payload.deviceId && !payload.installationId)) {
        return { ok: false, status: 400, data: { success: false, error: { code: 'VALIDATION_ERROR', message: 'Valid cameraId and deviceId or installationId are required' } } };
      }
      const body = payload.deviceId
        ? { deviceId: String(payload.deviceId).trim() }
        : { installationId: String(payload.installationId).trim() };
      return executeRequest(`/cameras/${encodeURIComponent(String(cameraId).trim())}/device`, 'PUT', body, true, opts && opts.requestApi, opts);
    },

    async dissociateDevice(cameraId, opts) {
      if (!isSafePathSegmentId(cameraId)) {
        return { ok: false, status: 400, data: { success: false, error: { code: 'VALIDATION_ERROR', message: 'Valid cameraId is required' } } };
      }
      return executeRequest(`/cameras/${encodeURIComponent(String(cameraId).trim())}/device`, 'DELETE', null, true, opts && opts.requestApi, opts);
    },

    async revokeViewingSession(cameraId, sessionId, reason, opts) {
      if (!isValidCameraId(cameraId) || !isValidCameraId(sessionId)) {
        return { ok: false, status: 400, data: { success: false, error: { code: 'VALIDATION_ERROR', message: 'Valid cameraId and sessionId are required' } } };
      }
      const cleanCam = encodeURIComponent(String(cameraId).trim());
      const cleanSess = encodeURIComponent(String(sessionId).trim());
      return executeRequest(
        `/cameras/${cleanCam}/sessions/${cleanSess}/revoke`,
        'POST',
        { reason: reason || 'VIEWER_SESSION_TERMINATED' },
        true,
        opts && opts.requestApi,
        opts
      );
    },

    async listViewingSessions(query, opts) {
      const q = query && typeof query === 'object' ? query : {};
      const params = new URLSearchParams();
      if (q.status) params.set('status', String(q.status));
      if (q.includeInactive !== undefined) params.set('includeInactive', q.includeInactive ? 'true' : 'false');
      if (q.limit) params.set('limit', String(q.limit));
      if (q.page) params.set('page', String(q.page));
      const qs = params.toString();

      if (q.cameraId !== undefined && q.cameraId !== null && String(q.cameraId).trim() !== '') {
        if (!isValidCameraId(q.cameraId)) {
          return { ok: false, status: 400, data: { success: false, error: { code: 'VALIDATION_ERROR', message: 'Valid cameraId is required' } } };
        }
        const cid = encodeURIComponent(String(q.cameraId).trim());
        return executeRequest(`/cameras/${cid}/sessions${qs ? `?${qs}` : ''}`, 'GET', null, false, opts && opts.requestApi, opts);
      }
      return executeRequest(`/cameras/sessions${qs ? `?${qs}` : ''}`, 'GET', null, false, opts && opts.requestApi, opts);
    },

    async getUsageRecords(query, opts) {
      const q = query && typeof query === 'object' ? query : {};
      const params = new URLSearchParams();
      if (q.category && String(q.category).toUpperCase() !== 'ALL') params.set('category', String(q.category));
      if (q.from) params.set('from', String(q.from));
      if (q.to) params.set('to', String(q.to));
      if (q.limit) params.set('limit', String(q.limit));
      if (q.page) params.set('page', String(q.page));
      const qs = params.toString();

      if (q.cameraId && String(q.cameraId).trim()) {
        const cid = encodeURIComponent(String(q.cameraId).trim());
        return executeRequest(`/cameras/${cid}/usage${qs ? `?${qs}` : ''}`, 'GET', null, false, opts && opts.requestApi, opts);
      }
      return executeRequest(`/cameras/usage${qs ? `?${qs}` : ''}`, 'GET', null, false, opts && opts.requestApi, opts);
    },

    async listCameraDevices(opts) {
      return executeRequest('/cameras/devices', 'GET', null, false, opts && opts.requestApi, opts);
    },

    async listOwnedDevices(opts) {
      return executeRequest('/devices', 'GET', null, false, opts && opts.requestApi, opts);
    }
  };

  return CameraAPI;
}));
