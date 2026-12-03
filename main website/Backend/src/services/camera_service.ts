import crypto from 'node:crypto';
import {
  CameraInstance,
  CameraStatus,
  CameraEndpointStatus,
  CameraStreamSessionStatus,
  CameraTransportType,
  CameraAuditEventType,
  CameraUsageCategory,
  BillingStatus
} from '@prisma/client';
import { prisma } from '../config/database.js';
import {
  ValidationError,
  ForbiddenError,
  NotFoundError,
  ConflictError,
  SecurityAuditPersistenceError
} from '../errors/app-error.js';
import { hashSessionToken } from '../utils/crypto.js';
import { EntitlementService } from './billing/entitlement_service.js';
import {
  CameraDeviceIdentityService,
  maskSafeIdentifier,
  sanitizeCameraMetadataRecord,
  sanitizeCustomerMetadataInput
} from './camera_device_identity_service.js';
import { CameraLifecycleService } from './camera_lifecycle_service.js';
import { config } from '../config/env.js';
import { sanitizeLogString, sanitizeLogMetadata, auditLogger } from '../observability/logger.js';
import { RequestContextStore } from '../observability/request_context.js';

export enum AuditEventSeverity {
  CRITICAL = 'CRITICAL',
  OPERATIONAL = 'OPERATIONAL'
}

/**
 * Classifies an audit event by importance:
 * - Critical: denied access, viewing-token issuance, authorization failures, security-sensitive permission changes/unlinking.
 * - Operational: configuration updates, ordinary lifecycle requests, and status-related telemetry.
 */
export function classifyAuditEvent(eventType: CameraAuditEventType, result?: string): AuditEventSeverity {
  if (result === 'DENIED' || result === 'FAILED') {
    return AuditEventSeverity.CRITICAL;
  }

  switch (eventType) {
    case CameraAuditEventType.VIEWING_ACCESS_DENIED:
    case CameraAuditEventType.SIGNALING_AUTH_FAILED:
    case CameraAuditEventType.VIEWING_SESSION_REQUESTED:
    case CameraAuditEventType.CAMERA_UNLINKED:
      return AuditEventSeverity.CRITICAL;

    case CameraAuditEventType.CAMERA_CONFIG_UPDATED:
    case CameraAuditEventType.CAMERA_STARTED:
    case CameraAuditEventType.CAMERA_STOPPED:
    case CameraAuditEventType.CAMERA_REGISTERED:
    case CameraAuditEventType.VIEWING_SESSION_STARTED:
    case CameraAuditEventType.VIEWING_SESSION_ENDED:
    case CameraAuditEventType.TURN_CREDENTIALS_ISSUED:
    case CameraAuditEventType.SIGNALING_AUTHENTICATED:
    default:
      return AuditEventSeverity.OPERATIONAL;
  }
}

export interface RegisterCameraInput {
  cameraName?: string;
  deviceId?: string;
  installationId?: string;
  resolution?: string;
  fps?: number;
  audioEnabled?: boolean;
  lensFacing?: string;
  metadata?: Record<string, any>;
}

export interface ListCamerasQuery {
  status?: CameraStatus;
  deviceId?: string;
  limit?: number;
  page?: number;
  cursor?: string;
}

export interface UpdateCameraConfigInput {
  cameraName?: string;
  resolution?: string;
  fps?: number;
  audioEnabled?: boolean;
  lensFacing?: string;
  metadata?: Record<string, any>;
}

export interface GetUsageQuery {
  cameraId?: string;
  category?: CameraUsageCategory;
  from?: string;
  to?: string;
  limit?: number;
  page?: number;
}

export interface ListViewingSessionsQuery {
  cameraId?: string;
  status?: CameraStreamSessionStatus;
  includeInactive?: boolean;
  limit?: number;
  page?: number;
}

export interface ViewingTokenResult {
  viewingToken: string;
  tokenType: string;
  expiresIn: number;
  expiresAt: string;
  sessionId: string;
  cameraId: string;
  transportType: CameraTransportType;
  signalingPath: string;
}

export interface ValidateViewingTokenResult {
  valid: boolean;
  reason?:
    | 'TOKEN_INVALID'
    | 'TOKEN_EXPIRY_MISSING'
    | 'TOKEN_EXPIRED'
    | 'SESSION_ENDED'
    | 'SESSION_REVOKED'
    | 'SESSION_INVALID'
    | 'CAMERA_NOT_FOUND'
    | 'UNAUTHORIZED_VIEWER'
    | 'CAMERA_MISMATCH'
    | 'STREAMING_NOT_ENTITLED';
  session?: any;
  camera?: any;
  userId?: string;
  expiresAt?: Date | null;
}

function sanitizeCameraMetadataForViewer<T extends Record<string, any>>(camera: T): T {
  return sanitizeCameraMetadataRecord(camera);
}

/**
 * Safely narrows Prisma `JsonValue` camera metadata to extract command tracking fields.
 */
function extractCommandMetadataFields(metadata: unknown): {
  pendingCommand: Record<string, any> | null;
  lastCommandResolution: Record<string, any> | null;
} {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return { pendingCommand: null, lastCommandResolution: null };
  }
  const record = metadata as Record<string, any>;
  return {
    pendingCommand: (record.pendingCommand as Record<string, any> | undefined) || null,
    lastCommandResolution: (record.lastCommandResolution as Record<string, any> | undefined) || null
  };
}

/**
 * CameraService
 * Core business logic, authorization, entitlement evaluation, and audit logging
 * for ZdexCloud Camera (Phase 20.2 API Foundation & Corrective Hardening).
 */
export class CameraService {

  /**
   * Internal helper: Records a structured CameraAccessAuditEvent inside an existing Prisma transaction.
   * Guarantees transactional consistency for critical business operations (e.g. token issuance, deletion).
   */
  public static async recordAuditEventWithTx(
    tx: any,
    params: {
      cameraInstanceId?: string | null;
      userId?: string | null;
      actorType?: string;
      eventType: CameraAuditEventType;
      action: string;
      result?: string;
      ipAddress?: string | null;
      userAgent?: string | null;
      metadata?: Record<string, any>;
    }
  ): Promise<void> {
    const sanitizedMeta = params.metadata ? sanitizeLogMetadata(params.metadata) : {};

    await tx.cameraAccessAuditEvent.create({
      data: {
        cameraInstanceId: params.cameraInstanceId || null,
        userId: params.userId || null,
        actorType: params.actorType || 'USER',
        eventType: params.eventType,
        action: params.action,
        result: params.result || 'SUCCESS',
        ipAddress: params.ipAddress ? sanitizeLogString(params.ipAddress, 64) : null,
        userAgent: params.userAgent ? sanitizeLogString(params.userAgent, 512) : null,
        metadata: sanitizedMeta
      }
    });

    auditLogger.log({
      level: params.result === 'FAILED' || params.result === 'DENIED' ? 'warn' : 'info',
      event: params.eventType,
      action: params.action,
      userId: params.userId || undefined,
      cameraId: params.cameraInstanceId || undefined,
      requestId: RequestContextStore.getRequestId() || 'req_untracked',
      result: params.result || 'SUCCESS'
    });
  }

  /**
   * Internal helper: Records a structured CameraAccessAuditEvent in the database and audit logger.
   * Enforces privacy by stripping sensitive tokens, credentials, and payloads.
   *
   * Reliability Guarantee:
   * - CRITICAL events (access denied, token issuance, unlinking): Retries up to 3 times with exponential backoff.
   *   If all retries fail, logs a fatal alert to auditLogger and throws SecurityAuditPersistenceError so security events
   *   are never silently erased.
   * - OPERATIONAL events: Best-effort database persistence with warning log on failure.
   */
  public static async recordAuditEvent(params: {
    cameraInstanceId?: string | null;
    userId?: string | null;
    actorType?: string;
    eventType: CameraAuditEventType;
    action: string;
    result?: string;
    ipAddress?: string | null;
    userAgent?: string | null;
    metadata?: Record<string, any>;
  }): Promise<void> {
    const severity = classifyAuditEvent(params.eventType, params.result);
    const sanitizedMeta = params.metadata ? sanitizeLogMetadata(params.metadata) : {};

    // Always log to persistent application audit logger first
    auditLogger.log({
      level: params.result === 'FAILED' || params.result === 'DENIED' ? 'warn' : 'info',
      event: params.eventType,
      action: params.action,
      userId: params.userId || undefined,
      cameraId: params.cameraInstanceId || undefined,
      requestId: RequestContextStore.getRequestId() || 'req_untracked',
      result: params.result || 'SUCCESS',
      severity
    });

    if (severity === AuditEventSeverity.CRITICAL) {
      // Reliable retry loop for critical security audit records
      const maxRetries = 3;
      let lastError: any = null;

      for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
          await prisma.cameraAccessAuditEvent.create({
            data: {
              cameraInstanceId: params.cameraInstanceId || null,
              userId: params.userId || null,
              actorType: params.actorType || 'USER',
              eventType: params.eventType,
              action: params.action,
              result: params.result || 'SUCCESS',
              ipAddress: params.ipAddress ? sanitizeLogString(params.ipAddress, 64) : null,
              userAgent: params.userAgent ? sanitizeLogString(params.userAgent, 512) : null,
              metadata: sanitizedMeta
            }
          });
          return; // Successfully persisted
        } catch (err) {
          lastError = err;
          if (attempt < maxRetries) {
            await new Promise((r) => setTimeout(r, attempt * 50));
          }
        }
      }

      // If critical audit persistence failed after all retries, do NOT silently swallow
      auditLogger.log({
        level: 'fatal',
        event: 'SECURITY_AUDIT_PERSISTENCE_FAILED',
        targetEventType: params.eventType,
        targetAction: params.action,
        userId: params.userId || undefined,
        cameraId: params.cameraInstanceId || undefined,
        requestId: RequestContextStore.getRequestId() || 'req_untracked',
        error: lastError?.message || 'Database write failed'
      });

      throw new SecurityAuditPersistenceError(
        `Critical security audit event (${params.eventType}) could not be reliably persisted.`
      );
    } else {
      // Operational event: best-effort database write
      try {
        await prisma.cameraAccessAuditEvent.create({
          data: {
            cameraInstanceId: params.cameraInstanceId || null,
            userId: params.userId || null,
            actorType: params.actorType || 'USER',
            eventType: params.eventType,
            action: params.action,
            result: params.result || 'SUCCESS',
            ipAddress: params.ipAddress ? sanitizeLogString(params.ipAddress, 64) : null,
            userAgent: params.userAgent ? sanitizeLogString(params.userAgent, 512) : null,
            metadata: sanitizedMeta
          }
        });
      } catch (err: any) {
        auditLogger.log({
          level: 'warn',
          event: 'OPERATIONAL_AUDIT_WRITE_FAILED',
          targetEventType: params.eventType,
          error: err?.message || 'Database write failed'
        });
      }
    }
  }

  /**
   * Registers a new CameraInstance for the authenticated user.
   * Validates device ownership, checks Camera entitlements, enforces quota,
   * prevents duplicate registration, and records audit trail.
   */
  public static async registerCamera(
    userId: string,
    input: RegisterCameraInput,
    context?: { ip?: string; userAgent?: string }
  ): Promise<CameraInstance> {
    if (input.audioEnabled === true) {
      throw new ValidationError('Audio capture is disabled in V1 video-only camera transport');
    }

    // 1. Verify user status and email verification
    const user = await prisma.user.findUnique({
      where: { id: userId }
    });

    if (!user) {
      throw new NotFoundError('User account not found');
    }

    CameraDeviceIdentityService.assertVerifiedUser(user);

    let targetDeviceId = input.deviceId || null;

    // 2. If installationId is supplied and no deviceId, resolve or register device
    if (input.installationId && !targetDeviceId) {
      const resolved = await CameraDeviceIdentityService.registerOrResolveCameraDevice({
        userId,
        installationId: input.installationId,
        deviceName: input.cameraName || 'Android Camera Device',
        context
      });
      targetDeviceId = resolved.device.id;
    } else if (targetDeviceId) {
      // If deviceId is supplied, verify physical device ownership and full Camera eligibility
      const device = await prisma.device.findUnique({
        where: { id: targetDeviceId },
        include: { credential: true }
      });

      if (!device) {
        throw new NotFoundError('Associated device node not found');
      }

      if (device.userId !== userId) {
        await this.recordAuditEvent({
          userId,
          eventType: CameraAuditEventType.CAMERA_REGISTERED,
          action: 'REGISTER_CAMERA',
          result: 'DENIED',
          ipAddress: context?.ip,
          userAgent: context?.userAgent,
          metadata: { attemptedDeviceId: targetDeviceId, reason: 'device_ownership_mismatch' }
        });
        throw new ForbiddenError('You do not have permission to register cameras for this device');
      }

      let claim: { userId: string; status: string } | null = null;
      if (device.installationId && typeof (prisma as any)?.deviceInstallationClaim?.findUnique === 'function') {
        claim = await prisma.deviceInstallationClaim.findUnique({
          where: { installationId: device.installationId },
          select: { userId: true, status: true }
        });
      }

      const eligibility = CameraDeviceIdentityService.evaluateDeviceCameraEligibility({
        userId,
        device,
        claim
      });

      if (!eligibility.isEligibleForCamera) {
        const errorCode =
          eligibility.eligibilityStatus === 'REVOKED'
            ? 'DEVICE_REVOKED'
            : eligibility.eligibilityStatus === 'CREDENTIAL_EXPIRED'
              ? 'CREDENTIAL_EXPIRED'
              : 'CAMERA_DEVICE_NOT_ELIGIBLE';

        await this.recordAuditEvent({
          userId,
          eventType: CameraAuditEventType.CAMERA_REGISTERED,
          action: 'REGISTER_CAMERA',
          result: 'DENIED',
          ipAddress: context?.ip,
          userAgent: context?.userAgent,
          metadata: {
            attemptedDeviceId: targetDeviceId,
            eligibilityStatus: eligibility.eligibilityStatus,
            reason: eligibility.eligibilityStatus.toLowerCase()
          }
        });

        throw new ForbiddenError(eligibility.eligibilityReason, errorCode);
      }
    }

    // 3. Resolve authoritative Camera entitlements
    const entitlements = await EntitlementService.resolveUserEntitlements(userId);

    const maxCameras = entitlements.camera?.maxCameras ?? entitlements.maxCameras ?? 0;
    // If account has 0 camera entitlements (e.g. Storage Free or Storage Pro), require Camera subscription
    if (maxCameras <= 0) {
      await this.recordAuditEvent({
        userId,
        eventType: CameraAuditEventType.CAMERA_REGISTERED,
        action: 'REGISTER_CAMERA',
        result: 'DENIED',
        ipAddress: context?.ip,
        userAgent: context?.userAgent,
        metadata: { reason: 'no_camera_entitlement' }
      });
      throw new ForbiddenError(
        'An active ZdexCloud Camera or Unified Pro subscription is required to register camera instances.',
        'CAMERA_SUBSCRIPTION_REQUIRED'
      );
    }

    // 3. Atomically enforce max camera quota and check for duplicate registration
    const newCamera = await prisma.$transaction(async (tx) => {
      // User row write-lock to serialize concurrent camera creations
      await tx.$executeRawUnsafe('SELECT id FROM `User` WHERE id = ? FOR UPDATE', userId);

      // Check current owned camera count
      const cameraCount = await tx.cameraInstance.count({
        where: { userId }
      });

      if (cameraCount >= maxCameras) {
        throw new ConflictError(
          `Your account has reached the maximum limit of ${maxCameras} active camera instances.`,
          'MAX_CAMERAS_REACHED'
        );
      }

      // Check for duplicate registration on same device with identical name
      if (targetDeviceId && input.cameraName) {
        const existingDuplicate = await tx.cameraInstance.findFirst({
          where: {
            userId,
            deviceId: targetDeviceId,
            cameraName: input.cameraName
          }
        });
        if (existingDuplicate) {
          return existingDuplicate;
        }
      }

      const safeCustomMetadata = sanitizeCustomerMetadataInput(input.metadata);
      const camera = await tx.cameraInstance.create({
        data: {
          userId,
          deviceId: targetDeviceId || null,
          cameraName: input.cameraName?.trim() || `Camera ${cameraCount + 1}`,
          status: CameraStatus.OFFLINE,
          resolution: input.resolution || '720p',
          fps: input.fps ?? 20,
          audioEnabled: false,
          lensFacing: input.lensFacing || 'BACK',
          metadata: safeCustomMetadata
        }
      });

      // Create initial inactive endpoint metadata
      await tx.cameraEndpoint.create({
        data: {
          cameraInstanceId: camera.id,
          status: CameraEndpointStatus.INACTIVE
        }
      });

      // Link to multi-product AccountProductSubscription if available
      const activeSlot = await tx.accountProductSubscription.findFirst({
        where: {
          userId,
          productType: { in: ['CAMERA', 'UNIFIED_PRO'] },
          status: BillingStatus.ACTIVE
        }
      });

      if (activeSlot) {
        await tx.cameraSubscription.create({
          data: {
            cameraInstanceId: camera.id,
            userId,
            accountProductSubscriptionId: activeSlot.id,
            subscriptionId: activeSlot.subscriptionId,
            status: BillingStatus.ACTIVE
          }
        });
      }

      // Commit audit record atomically within the same database transaction
      await this.recordAuditEventWithTx(tx, {
        cameraInstanceId: camera.id,
        userId,
        eventType: CameraAuditEventType.CAMERA_REGISTERED,
        action: 'REGISTER_CAMERA',
        result: 'SUCCESS',
        ipAddress: context?.ip,
        userAgent: context?.userAgent,
        metadata: {
          cameraName: camera.cameraName,
          deviceId: camera.deviceId,
          resolution: camera.resolution
        }
      });

      return camera;
    }, { maxWait: 15000, timeout: 30000 });

    return sanitizeCameraMetadataForViewer(newCamera);
  }

  private static async safeLoadInstallationClaimsMap(
    installationIds: Array<string | null | undefined>
  ): Promise<Map<string, { installationId: string; userId: string; status: string }>> {
    const map = new Map<string, { installationId: string; userId: string; status: string }>();
    const unique = Array.from(
      new Set(
        installationIds
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
          .map((id) => id.trim())
      )
    );
    if (unique.length === 0 || typeof (prisma as any)?.deviceInstallationClaim?.findMany !== 'function') {
      return map;
    }

    try {
      const claims = await prisma.deviceInstallationClaim.findMany({
        where: { installationId: { in: unique } },
        select: { installationId: true, userId: true, status: true }
      });
      if (Array.isArray(claims)) {
        for (const c of claims) {
          if (c?.installationId) {
            map.set(c.installationId, c);
          }
        }
      }
    } catch {
      // Preserve test resilience when minimal Prisma delegates omit deviceInstallationClaim mocks
    }
    return map;
  }

  private static async getSafeSignalingService(): Promise<{
    getCameraSignalingState?: (cameraId: string) => {
      cameraId: string;
      signalingPath: string;
      protocolVersion: string;
      cameraConnected: boolean;
      connectedAt: string | null;
      lastHeartbeatAt: string | null;
      activeViewerConnections: number;
      maxViewersPerCamera: number;
    };
  } | null> {
    try {
      const mod = await import('./camera_signaling_service.js');
      return mod.defaultCameraSignalingService || null;
    } catch {
      return null;
    }
  }

  private static deriveCameraOverviewAvailability(params: {
    camera: any;
    isHeartbeatStale: boolean;
    isCredentialRevoked: boolean;
    hasEntitlement: boolean;
  }): {
    registrationState: 'REGISTERED_BOUND' | 'REGISTERED_UNBOUND';
    availabilityState: 'UNAVAILABLE' | 'DISCONNECTED' | 'UNKNOWN' | 'CONFIRMED';
    availabilityReason: string;
    hostConnectionState: string;
    hasReportedHeartbeat: boolean;
  } {
    const cam = params.camera;
    const rawStatus = String(cam.status || CameraStatus.OFFLINE).toUpperCase();
    const boundDevice = Boolean(cam.deviceId);
    const hasReportedHeartbeat = Boolean(cam.lastSeenAt);
    const registrationState = boundDevice ? 'REGISTERED_BOUND' : 'REGISTERED_UNBOUND';

    const latestConnStatus = cam.device?.connections?.[0]?.status || cam.device?.connection?.status || null;
    let hostConnectionState = 'UNKNOWN';
    if (!boundDevice) {
      hostConnectionState = 'UNBOUND';
    } else if (params.isCredentialRevoked) {
      hostConnectionState = 'REVOKED';
    } else if (latestConnStatus) {
      hostConnectionState = String(latestConnStatus).toUpperCase();
    } else if (cam.device?.status) {
      const ds = String(cam.device.status).toUpperCase();
      hostConnectionState = ds === 'OFFLINE' ? 'DISCONNECTED' : ds;
    }

    if (params.isCredentialRevoked) {
      return {
        registrationState,
        availabilityState: 'UNAVAILABLE',
        availabilityReason: 'Bound Android device credential has been revoked. Re-enrollment required.',
        hostConnectionState,
        hasReportedHeartbeat
      };
    }

    if (!boundDevice) {
      return {
        registrationState,
        availabilityState: 'UNAVAILABLE',
        availabilityReason: 'Registered camera is not bound to an Android host device yet.',
        hostConnectionState,
        hasReportedHeartbeat
      };
    }

    if (!params.hasEntitlement) {
      return {
        registrationState,
        availabilityState: 'UNAVAILABLE',
        availabilityReason: 'Live camera streaming entitlement is inactive on the current plan.',
        hostConnectionState,
        hasReportedHeartbeat
      };
    }

    if (rawStatus === CameraStatus.ERROR) {
      return {
        registrationState,
        availabilityState: 'UNAVAILABLE',
        availabilityReason: 'Android host reported a camera hardware or capture error.',
        hostConnectionState,
        hasReportedHeartbeat
      };
    }

    if (params.isHeartbeatStale) {
      return {
        registrationState,
        availabilityState: 'DISCONNECTED',
        availabilityReason: 'Camera heartbeat expired without recent host confirmation.',
        hostConnectionState,
        hasReportedHeartbeat
      };
    }

    if (rawStatus === CameraStatus.CONNECTING || rawStatus === CameraStatus.RECONNECTING) {
      return {
        registrationState,
        availabilityState: 'DISCONNECTED',
        availabilityReason: 'Camera host is transitioning or reconnecting.',
        hostConnectionState,
        hasReportedHeartbeat
      };
    }

    if (rawStatus === CameraStatus.OFFLINE) {
      return {
        registrationState,
        availabilityState: hasReportedHeartbeat ? 'DISCONNECTED' : 'UNKNOWN',
        availabilityReason: hasReportedHeartbeat
          ? 'Camera host is offline.'
          : 'No camera heartbeat recorded yet.',
        hostConnectionState,
        hasReportedHeartbeat
      };
    }

    if ((rawStatus === CameraStatus.ONLINE || rawStatus === CameraStatus.STREAMING) && !hasReportedHeartbeat) {
      return {
        registrationState,
        availabilityState: 'UNKNOWN',
        availabilityReason: 'Lifecycle status set without confirmed heartbeat timestamp.',
        hostConnectionState,
        hasReportedHeartbeat
      };
    }

    return {
      registrationState,
      availabilityState: 'CONFIRMED',
      availabilityReason:
        rawStatus === CameraStatus.STREAMING
          ? 'Host confirmed active camera capture (browser playback verified separately).'
          : 'Host confirmed camera standby readiness.',
      hostConnectionState,
      hasReportedHeartbeat
    };
  }

  private static buildCustomerEntitlementSummary(resolvedEntitlements: any) {
    return {
      productType: resolvedEntitlements?.camera?.productType || 'CAMERA',
      planCode: resolvedEntitlements?.camera?.planCode || 'free',
      status: resolvedEntitlements?.camera?.status || 'INACTIVE',
      maxCameras:
        typeof resolvedEntitlements?.camera?.maxCameras === 'number'
          ? resolvedEntitlements.camera.maxCameras
          : 0,
      liveStreamingEnabled: Boolean(resolvedEntitlements?.camera?.liveStreamingEnabled),
      recordingEnabled: Boolean(resolvedEntitlements?.camera?.recordingEnabled)
    };
  }

  private static computeHeartbeatMonitoring(params: {
    status: string;
    lastSeenAt: Date | string | null | undefined;
    nowMs: number;
    heartbeatTimeoutMs: number;
    deviceLastSeenAt?: Date | string | null;
    deviceConnectionHeartbeatAt?: Date | string | null;
    endpointHeartbeatAt?: Date | string | null;
    signalingHeartbeatAt?: Date | string | null;
  }) {
    const rawStatus = String(params.status || CameraStatus.OFFLINE).toUpperCase();
    const isActiveState =
      rawStatus === CameraStatus.ONLINE ||
      rawStatus === CameraStatus.STREAMING ||
      rawStatus === CameraStatus.RECONNECTING;
    const isConnectingState = rawStatus === CameraStatus.CONNECTING;

    const lastSeenMs = params.lastSeenAt ? new Date(params.lastSeenAt).getTime() : NaN;
    const hasReportedHeartbeat = Boolean(params.lastSeenAt && Number.isFinite(lastSeenMs));
    const heartbeatAgeMs = hasReportedHeartbeat ? Math.max(0, params.nowMs - lastSeenMs) : null;
    const isHeartbeatStale = Boolean(
      isActiveState && hasReportedHeartbeat && heartbeatAgeMs !== null && heartbeatAgeMs > params.heartbeatTimeoutMs
    );

    let heartbeatStatus: 'FRESH' | 'STALE' | 'MISSING' | 'OFFLINE';
    if (!hasReportedHeartbeat) {
      heartbeatStatus = 'MISSING';
    } else if (isHeartbeatStale || (isConnectingState && heartbeatAgeMs !== null && heartbeatAgeMs > config.CAMERA_CONNECTING_TIMEOUT_MS)) {
      heartbeatStatus = 'STALE';
    } else if (isActiveState || isConnectingState) {
      heartbeatStatus = 'FRESH';
    } else {
      heartbeatStatus = 'OFFLINE';
    }

    const contactCandidates = [
      params.lastSeenAt,
      params.deviceLastSeenAt,
      params.deviceConnectionHeartbeatAt,
      params.endpointHeartbeatAt,
      params.signalingHeartbeatAt
    ];
    let latestContactMs: number | null = null;
    for (const candidate of contactCandidates) {
      if (!candidate) continue;
      const ms = new Date(candidate).getTime();
      if (Number.isFinite(ms) && (latestContactMs === null || ms > latestContactMs)) {
        latestContactMs = ms;
      }
    }

    return {
      rawStatus,
      hasReportedHeartbeat,
      heartbeatAgeMs,
      isHeartbeatStale,
      heartbeatStatus,
      lastSuccessfulContactAt: latestContactMs !== null ? new Date(latestContactMs).toISOString() : null
    };
  }

  private static buildCameraConfigurationSummary(
    rawCam: any,
    params?: { isCredentialRevoked?: boolean; isHeartbeatStale?: boolean }
  ) {
    const rawMeta =
      rawCam?.metadata && typeof rawCam.metadata === 'object'
        ? (rawCam.metadata as Record<string, any>)
        : {};
    const configSync =
      rawMeta?.configSync && typeof rawMeta.configSync === 'object'
        ? (rawMeta.configSync as Record<string, any>)
        : null;
    const rawReported =
      rawMeta?.reportedConfig && typeof rawMeta.reportedConfig === 'object'
        ? (rawMeta.reportedConfig as Record<string, any>)
        : null;
    const hasDeviceReportedConfig = Boolean(
      rawReported &&
        (typeof rawReported.resolution === 'string' ||
          typeof rawReported.fps === 'number' ||
          typeof rawReported.lensFacing === 'string')
    );

    const rawStatus = String(rawCam?.status || CameraStatus.OFFLINE).toUpperCase();
    let syncState: 'UNBOUND' | 'DEVICE_REVOKED' | 'DEVICE_UNAVAILABLE' | 'CONFIRMED_BY_DEVICE' | 'AWAITING_DEVICE_CONFIRMATION';
    if (!rawCam?.deviceId) {
      syncState = 'UNBOUND';
    } else if (params?.isCredentialRevoked) {
      syncState = 'DEVICE_REVOKED';
    } else if (
      rawStatus === CameraStatus.OFFLINE ||
      rawStatus === CameraStatus.ERROR ||
      params?.isHeartbeatStale
    ) {
      syncState = 'DEVICE_UNAVAILABLE';
    } else if (hasDeviceReportedConfig) {
      syncState = 'CONFIRMED_BY_DEVICE';
    } else {
      syncState = 'AWAITING_DEVICE_CONFIRMATION';
    }

    return {
      saved: {
        cameraName: rawCam?.cameraName ?? null,
        resolution: rawCam?.resolution || '720p',
        fps: typeof rawCam?.fps === 'number' ? rawCam.fps : 20,
        lensFacing: String(rawCam?.lensFacing || 'BACK').toUpperCase(),
        audioEnabled: false,
        updatedAt: rawCam?.updatedAt ? new Date(rawCam.updatedAt).toISOString() : null
      },
      deviceReported: hasDeviceReportedConfig
        ? {
            resolution: typeof rawReported?.resolution === 'string' ? rawReported.resolution : null,
            fps: typeof rawReported?.fps === 'number' ? rawReported.fps : null,
            lensFacing: typeof rawReported?.lensFacing === 'string' ? rawReported.lensFacing : null,
            reportedAt: typeof rawReported?.reportedAt === 'string' ? rawReported.reportedAt : null
          }
        : null,
      hasDeviceReportedConfig,
      capabilities: {
        authoritative: false,
        status: 'UNVERIFIED_REMOTE' as const,
        source: 'NONE' as const,
        supportedResolutions: null,
        supportedFpsPresets: null,
        supportedLenses: null,
        audioCaptureSupported: false,
        audioStatusReason:
          'Audio capture pipeline is not implemented in Android CameraCaptureEngine or V1 WebRTC transport.'
      },
      syncState,
      configurationAppliedToDevice: false,
      configurationConfirmedByDevice: false,
      pendingDeviceConfirmation: configSync
        ? Boolean(configSync.pendingDeviceConfirmation)
        : !hasDeviceReportedConfig,
      lastRequestedAt: typeof configSync?.requestedAt === 'string' ? configSync.requestedAt : null,
      hostConfigScope: 'DEVICE_LOCAL_SHARED' as const
    };
  }

  private static projectCameraForCustomer(params: {
    userId: string;
    rawCam: any;
    claimMap: Map<string, { installationId: string; userId: string; status: string }>;
    signalingService: any;
    nowMs: number;
    heartbeatTimeoutMs: number;
    hasEntitlement: boolean;
  }): CameraInstance & Record<string, any> {
    const { userId, rawCam, claimMap, signalingService, nowMs, heartbeatTimeoutMs, hasEntitlement } = params;
    const sanitized = sanitizeCameraMetadataForViewer(rawCam) as any;
    const rawMeta =
      rawCam?.metadata && typeof rawCam.metadata === 'object'
        ? (rawCam.metadata as Record<string, any>)
        : {};

    const sigState =
      signalingService && typeof signalingService.getCameraSignalingState === 'function'
        ? signalingService.getCameraSignalingState(rawCam.id)
        : null;

    const latestRawConn = Array.isArray(rawCam?.device?.connections) && rawCam.device.connections.length > 0
      ? rawCam.device.connections[0]
      : null;
    const rawEp = Array.isArray(rawCam?.endpoints) && rawCam.endpoints.length > 0 ? rawCam.endpoints[0] : null;

    const hb = this.computeHeartbeatMonitoring({
      status: rawCam?.status,
      lastSeenAt: rawCam?.lastSeenAt,
      nowMs,
      heartbeatTimeoutMs,
      deviceLastSeenAt: rawCam?.device?.lastSeenAt,
      deviceConnectionHeartbeatAt: latestRawConn?.lastHeartbeatAt,
      endpointHeartbeatAt: rawEp?.lastHeartbeatAt,
      signalingHeartbeatAt: sigState?.lastHeartbeatAt
    });
    const isHeartbeatStale = hb.isHeartbeatStale;

    let safeDevice: Record<string, any> | null = null;
    let isCredentialRevoked = false;
    let eligibilitySummary: { isEligibleForCamera?: boolean; eligibilityStatus?: string; eligibilityReason?: string } = {};

    if (rawCam?.device) {
      const dev = rawCam.device;
      const claim = dev.installationId ? claimMap.get(dev.installationId) || null : null;
      const latestConn = latestRawConn;
      const hasCredMeta = dev.credential !== undefined || claim !== null || dev.installationId !== undefined;

      if (hasCredMeta) {
        const eligibility = CameraDeviceIdentityService.evaluateDeviceCameraEligibility({
          userId,
          device: dev,
          claim,
          now: new Date(nowMs)
        });
        isCredentialRevoked = eligibility.isCredentialRevoked;
        eligibilitySummary = {
          isEligibleForCamera: eligibility.isEligibleForCamera,
          eligibilityStatus: eligibility.eligibilityStatus,
          eligibilityReason: eligibility.eligibilityReason
        };
      }

      safeDevice = {
        id: dev.id,
        deviceName: dev.deviceName,
        platform: dev.platform,
        status: dev.status,
        lastSeenAt: dev.lastSeenAt ?? null,
        ...(dev.osVersion !== undefined ? { osVersion: dev.osVersion ?? null } : {}),
        ...(dev.appVersion !== undefined ? { appVersion: dev.appVersion ?? null } : {}),
        ...(dev.installationId !== undefined
          ? { installationRef: maskSafeIdentifier(dev.installationId) }
          : {}),
        ...(hasCredMeta
          ? {
              hasCredential: Boolean(dev.credential),
              isCredentialRevoked,
              claimStatus: claim?.status ?? null,
              ...eligibilitySummary
            }
          : {}),
        ...(latestConn
          ? {
              connection: {
                status: latestConn.status,
                connectedAt: latestConn.connectedAt ?? null,
                disconnectedAt: latestConn.disconnectedAt ?? null,
                lastHeartbeatAt: latestConn.lastHeartbeatAt ?? null
              }
            }
          : {})
      };
    }

    const safeEndpoint = rawEp
      ? {
          id: rawEp.id,
          status: rawEp.status,
          connectedAt: rawEp.connectedAt ?? null,
          disconnectedAt: rawEp.disconnectedAt ?? null,
          lastHeartbeatAt: rawEp.lastHeartbeatAt ?? null
        }
      : null;

    const overviewState = this.deriveCameraOverviewAvailability({
      camera: rawCam,
      isHeartbeatStale,
      isCredentialRevoked,
      hasEntitlement
    });

    const isExpectingOffline =
      !rawCam?.deviceId ||
      isCredentialRevoked ||
      hb.rawStatus === CameraStatus.OFFLINE ||
      hb.rawStatus === CameraStatus.ERROR ||
      isHeartbeatStale;

    const signalingAvailabilityState = !sigState
      ? 'UNKNOWN'
      : sigState.cameraConnected
      ? 'CONNECTED'
      : isExpectingOffline
      ? 'OFFLINE_EXPECTED'
      : 'UNVERIFIED_LOCAL';

    const { endpoints: _omitEndpoints, ...rest } = sanitized;

    return {
      ...rest,
      device: safeDevice,
      endpoint: safeEndpoint,
      signaling: sigState
        ? {
            cameraConnected: Boolean(sigState.cameraConnected),
            connectedAt: sigState.connectedAt,
            lastHeartbeatAt: sigState.lastHeartbeatAt,
            activeViewerConnections: sigState.activeViewerConnections,
            maxViewersPerCamera: sigState.maxViewersPerCamera,
            scope: sigState.scope || 'LOCAL_PROCESS',
            availabilityAuthoritative: Boolean(sigState.cameraConnected)
          }
        : null,
      subscription: rawCam?.subscription
        ? {
            status: rawCam.subscription.status,
            allocatedAt: rawCam.subscription.allocatedAt ?? null,
            revokedAt: rawCam.subscription.revokedAt ?? null
          }
        : null,
      isHeartbeatStale,
      heartbeatTimeoutMs,
      pendingCommand: rawMeta.pendingCommand || null,
      lastCommandResolution: rawMeta.lastCommandResolution || null,
      overviewState,
      configuration: this.buildCameraConfigurationSummary(rawCam, {
        isCredentialRevoked,
        isHeartbeatStale
      }),
      monitoring: {
        heartbeatStatus: hb.heartbeatStatus,
        heartbeatAgeMs: hb.heartbeatAgeMs,
        hasReportedHeartbeat: hb.hasReportedHeartbeat,
        lastSuccessfulContactAt: hb.lastSuccessfulContactAt,
        deviceConnectivityState: overviewState.hostConnectionState,
        signalingScope: 'LOCAL_PROCESS' as const,
        signalingAvailabilityState,
        commandTimeoutMs: config.CAMERA_CONNECTING_TIMEOUT_MS,
        evaluatedAt: new Date(nowMs).toISOString()
      }
    };
  }

  /**
   * Lists cameras owned by the authenticated user with optional filtering and pagination.
   * Strictly scopes all queries to userId to prevent cross-account leakage and strips all secret tokens.
   */
  public static async listCameras(
    userId: string,
    query: ListCamerasQuery
  ): Promise<{
    cameras: Array<CameraInstance & Record<string, any>>;
    totalCount: number;
    page: number;
    limit: number;
    hasMore: boolean;
    entitlements: {
      productType: string;
      planCode: string;
      status: string;
      maxCameras: number;
      liveStreamingEnabled: boolean;
      recordingEnabled: boolean;
    };
  }> {
    const page = Math.max(1, query.page || 1);
    const limit = Math.min(100, Math.max(1, query.limit || 20));
    const skip = (page - 1) * limit;

    const whereClause: any = { userId };

    if (query.status) {
      whereClause.status = query.status;
    }

    if (query.deviceId) {
      whereClause.deviceId = query.deviceId;
    }

    const [cameras, totalCount, resolvedEntitlements] = await Promise.all([
      prisma.cameraInstance.findMany({
        where: whereClause,
        include: {
          device: {
            select: {
              id: true,
              deviceName: true,
              platform: true,
              osVersion: true,
              appVersion: true,
              status: true,
              lastSeenAt: true,
              installationId: true,
              credential: {
                select: {
                  revokedAt: true,
                  expiresAt: true
                }
              },
              connections: {
                select: {
                  id: true,
                  status: true,
                  connectedAt: true,
                  disconnectedAt: true,
                  lastHeartbeatAt: true
                },
                orderBy: { createdAt: 'desc' },
                take: 1
              }
            }
          },
          endpoints: {
            select: {
              id: true,
              status: true,
              connectedAt: true,
              disconnectedAt: true,
              lastHeartbeatAt: true
            },
            orderBy: { updatedAt: 'desc' },
            take: 1
          },
          subscription: {
            select: {
              status: true,
              allocatedAt: true,
              revokedAt: true
            }
          }
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit
      }),
      prisma.cameraInstance.count({
        where: whereClause
      }),
      EntitlementService.resolveUserEntitlements(userId)
    ]);

    const claimMap = await this.safeLoadInstallationClaimsMap(
      cameras.map((cam: any) => cam?.device?.installationId)
    );
    const signalingService = await this.getSafeSignalingService();

    const nowMs = Date.now();
    const heartbeatTimeoutMs = config.CAMERA_HEARTBEAT_TIMEOUT_MS;
    const hasEntitlement = Boolean(resolvedEntitlements?.camera?.liveStreamingEnabled);

    const formattedCameras = cameras.map((rawCam: any) =>
      this.projectCameraForCustomer({
        userId,
        rawCam,
        claimMap,
        signalingService,
        nowMs,
        heartbeatTimeoutMs,
        hasEntitlement
      })
    );

    return {
      cameras: formattedCameras,
      totalCount,
      page,
      limit,
      hasMore: skip + cameras.length < totalCount,
      entitlements: this.buildCustomerEntitlementSummary(resolvedEntitlements)
    };
  }

  /**
   * Retrieves detailed non-secret camera record by ID.
   * Throws NotFoundError if camera does not exist or belongs to another user.
   */
  public static async getCameraDetails(
    userId: string,
    cameraId: string
  ): Promise<CameraInstance & Record<string, any>> {
    const [camera, resolvedEntitlements] = await Promise.all([
      prisma.cameraInstance.findUnique({
        where: { id: cameraId },
        include: {
          device: {
            select: {
              id: true,
              deviceName: true,
              platform: true,
              osVersion: true,
              appVersion: true,
              status: true,
              lastSeenAt: true,
              installationId: true,
              credential: {
                select: {
                  revokedAt: true,
                  expiresAt: true
                }
              },
              connections: {
                select: {
                  id: true,
                  status: true,
                  connectedAt: true,
                  disconnectedAt: true,
                  lastHeartbeatAt: true
                },
                orderBy: { createdAt: 'desc' },
                take: 1
              }
            }
          },
          endpoints: {
            select: {
              id: true,
              status: true,
              connectedAt: true,
              disconnectedAt: true,
              lastHeartbeatAt: true
            },
            orderBy: { updatedAt: 'desc' },
            take: 1
          },
          subscription: {
            select: {
              status: true,
              allocatedAt: true,
              revokedAt: true
            }
          }
        }
      }),
      EntitlementService.resolveUserEntitlements(userId)
    ]);

    if (!camera || camera.userId !== userId) {
      throw new NotFoundError('Camera instance not found');
    }

    const claimMap = await this.safeLoadInstallationClaimsMap([(camera as any)?.device?.installationId]);
    const signalingService = await this.getSafeSignalingService();
    const entitlements = this.buildCustomerEntitlementSummary(resolvedEntitlements);

    const projected = this.projectCameraForCustomer({
      userId,
      rawCam: camera,
      claimMap,
      signalingService,
      nowMs: Date.now(),
      heartbeatTimeoutMs: config.CAMERA_HEARTBEAT_TIMEOUT_MS,
      hasEntitlement: entitlements.liveStreamingEnabled
    });

    return {
      ...projected,
      entitlements
    };
  }

  /**
   * Updates supported camera configuration preferences.
   * Validates values against technical boundaries, prevents mass-assignment of protected fields,
   * and acquires a transactional row lock without claiming Android device confirmation.
   */
  public static async updateCameraConfig(
    userId: string,
    cameraId: string,
    input: UpdateCameraConfigInput,
    context?: { ip?: string; userAgent?: string }
  ): Promise<{
    camera: CameraInstance;
    configuration: ReturnType<typeof CameraService.buildCameraConfigurationSummary>;
    configurationAppliedToDevice: boolean;
    configurationConfirmedByDevice: boolean;
    message: string;
  }> {
    if (!input || typeof input !== 'object') {
      throw new ValidationError('Camera configuration payload is required');
    }

    const validatedFields: Record<string, any> = {};

    if (input.cameraName !== undefined) {
      if (typeof input.cameraName !== 'string') {
        throw new ValidationError('Camera name must be a string');
      }
      const trimmed = input.cameraName.trim();
      if (trimmed.length < 1 || trimmed.length > 64) {
        throw new ValidationError('Camera name must be between 1 and 64 characters');
      }
      validatedFields.cameraName = trimmed;
    }

    if (input.resolution !== undefined) {
      const validResolutions = ['360p', '480p', '720p', '1080p'];
      if (typeof input.resolution !== 'string' || !validResolutions.includes(input.resolution)) {
        throw new ValidationError(`Invalid resolution. Allowed values: ${validResolutions.join(', ')}`);
      }
      validatedFields.resolution = input.resolution;
    }

    if (input.fps !== undefined) {
      if (typeof input.fps !== 'number' || !Number.isInteger(input.fps) || input.fps < 5 || input.fps > 30) {
        throw new ValidationError('FPS must be an integer between 5 and 30');
      }
      validatedFields.fps = input.fps;
    }

    if (input.audioEnabled !== undefined) {
      if (input.audioEnabled === true) {
        throw new ValidationError('Audio capture is disabled in V1 video-only camera transport');
      }
      validatedFields.audioEnabled = false;
    }

    if (input.lensFacing !== undefined) {
      const validLenses = ['BACK', 'FRONT'];
      if (typeof input.lensFacing !== 'string' || !validLenses.includes(input.lensFacing.toUpperCase())) {
        throw new ValidationError('lensFacing must be either BACK or FRONT');
      }
      validatedFields.lensFacing = input.lensFacing.toUpperCase();
    }

    const safeCustomPatch =
      input.metadata !== undefined ? sanitizeCustomerMetadataInput(input.metadata) || {} : null;
    const hasCustomMetaKeys = Boolean(safeCustomPatch && Object.keys(safeCustomPatch).length > 0);
    const updatedFieldsList = Object.keys(validatedFields);
    if (hasCustomMetaKeys) {
      updatedFieldsList.push('metadata');
    }

    if (updatedFieldsList.length === 0) {
      throw new ValidationError('At least one valid editable camera setting must be provided');
    }

    const nowIso = new Date().toISOString();

    const updatedCamera = await prisma.$transaction(
      async (tx) => {
        if (typeof (tx as any).$queryRaw === 'function') {
          await (tx as any).$queryRaw`SELECT id FROM CameraInstance WHERE id = ${cameraId} FOR UPDATE`;
        }

        const existing = await tx.cameraInstance.findUnique({
          where: { id: cameraId }
        });

        if (!existing || existing.userId !== userId) {
          throw new NotFoundError('Camera instance not found');
        }

        const existingMeta =
          existing.metadata && typeof existing.metadata === 'object'
            ? { ...(existing.metadata as Record<string, any>) }
            : {};

        const nextMeta: Record<string, any> = {
          ...existingMeta,
          ...(safeCustomPatch || {}),
          configSync: {
            pendingDeviceConfirmation: true,
            requestedAt: nowIso,
            updatedFields: updatedFieldsList,
            deviceConfirmed: false
          }
        };

        const updateData: any = {
          ...validatedFields,
          metadata: nextMeta
        };

        const saved = await tx.cameraInstance.update({
          where: { id: cameraId },
          data: updateData
        });

        await this.recordAuditEventWithTx(tx, {
          cameraInstanceId: cameraId,
          userId,
          eventType: CameraAuditEventType.CAMERA_CONFIG_UPDATED,
          action: 'UPDATE_CONFIG',
          result: 'SUCCESS',
          ipAddress: context?.ip,
          userAgent: context?.userAgent,
          metadata: {
            updatedFields: updatedFieldsList,
            configurationAppliedToDevice: false
          }
        });

        return saved;
      },
      { maxWait: 15000, timeout: 30000 }
    );

    const sanitizedCamera = sanitizeCameraMetadataForViewer(updatedCamera);

    return {
      camera: sanitizedCamera,
      configuration: this.buildCameraConfigurationSummary(sanitizedCamera),
      configurationAppliedToDevice: false,
      configurationConfirmedByDevice: false,
      message: 'Camera configuration saved on control plane. Android device has not confirmed applying these settings.'
    };
  }

  /**
   * Requests camera streaming startup.
   * Records requested intent without falsely confirming Android capture state.
   */
  public static async requestStartCamera(
    userId: string,
    cameraId: string,
    context?: { ip?: string; userAgent?: string }
  ): Promise<{
    camera: CameraInstance;
    commandAccepted: boolean;
    stateConfirmedByDevice: boolean;
    idempotent: boolean;
    pendingCommand: Record<string, any> | null;
    lastCommandResolution: Record<string, any> | null;
    commandTimeoutMs: number;
    message: string;
  }> {
    const commandTimeoutMs = config.CAMERA_CONNECTING_TIMEOUT_MS;
    const entitlements = await EntitlementService.resolveUserEntitlements(userId);
    const hasStreaming = entitlements.camera?.liveStreamingEnabled ?? entitlements.cameraStreaming ?? false;

    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM CameraInstance WHERE id = ${cameraId} FOR UPDATE`;

      const camera = await tx.cameraInstance.findUnique({
        where: { id: cameraId }
      });

      if (!camera || camera.userId !== userId) {
        throw new NotFoundError('Camera instance not found');
      }

      if (!hasStreaming) {
        throw new ForbiddenError(
          'Live camera streaming requires an active Camera or Unified Pro subscription.',
          'CAMERA_STREAMING_NOT_ENTITLED'
        );
      }

      if (!camera.deviceId) {
        throw new ForbiddenError(
          'Bind this camera to a paired Android host device before requesting camera start.',
          'CAMERA_NOT_LINKED_TO_DEVICE'
        );
      }

      const device = typeof (tx as any).device?.findUnique === 'function'
        ? await (tx as any).device.findUnique({ where: { id: camera.deviceId } })
        : null;

      if (!device || (device.userId && device.userId !== userId)) {
        throw new ForbiddenError(
          'Bound Android host device is missing or not owned by your account.',
          'CAMERA_NOT_LINKED_TO_DEVICE'
        );
      }

      const cred = typeof (tx as any).deviceAuthCredential?.findFirst === 'function'
        ? await (tx as any).deviceAuthCredential.findFirst({ where: { deviceId: camera.deviceId } })
        : (device.credential || null);

      let claim: { userId: string; status: string } | null = null;
      if (device.installationId && typeof (prisma as any)?.deviceInstallationClaim?.findUnique === 'function') {
        claim = await prisma.deviceInstallationClaim.findUnique({
          where: { installationId: device.installationId },
          select: { userId: true, status: true }
        });
      }

      const eligibility = CameraDeviceIdentityService.evaluateDeviceCameraEligibility({
        userId,
        device: {
          ...device,
          credential: cred
        },
        claim
      });

      if (!eligibility.isEligibleForCamera) {
        const errorCode =
          eligibility.eligibilityStatus === 'REVOKED'
            ? 'DEVICE_REVOKED'
            : eligibility.eligibilityStatus === 'CREDENTIAL_EXPIRED'
              ? 'CREDENTIAL_EXPIRED'
              : eligibility.eligibilityStatus === 'OWNERSHIP_CONFLICT'
                ? 'OWNERSHIP_CONFLICT'
                : 'CAMERA_DEVICE_NOT_ELIGIBLE';

        await this.recordAuditEventWithTx(tx, {
          cameraInstanceId: cameraId,
          userId,
          eventType: CameraAuditEventType.CAMERA_STARTED,
          action: 'START_CAMERA_DENIED',
          result: 'DENIED',
          ipAddress: context?.ip,
          userAgent: context?.userAgent,
          metadata: { reason: eligibility.eligibilityStatus, errorCode }
        });

        throw new ForbiddenError(eligibility.eligibilityReason, errorCode);
      }

      const existingMeta = (camera.metadata as Record<string, any>) || {};
      const pending = existingMeta.pendingCommand as Record<string, any> | undefined;
      const pendingAction = pending?.action;
      const requestedAtMs = pending?.requestedAt ? Date.parse(String(pending.requestedAt)) : NaN;
      const isPendingTimedOut = Boolean(
        pending && Number.isFinite(requestedAtMs) && Date.now() - requestedAtMs >= commandTimeoutMs
      );

      // If already active and no STOP command needs to be superseded, return current confirmed state idempotently
      if ((camera.status === CameraStatus.ONLINE || camera.status === CameraStatus.STREAMING) && pendingAction !== 'STOP') {
        const safeCam = sanitizeCameraMetadataForViewer(camera);
        const cmdFields = extractCommandMetadataFields(safeCam.metadata);
        return {
          camera: safeCam,
          commandAccepted: true,
          stateConfirmedByDevice: true,
          idempotent: true,
          pendingCommand: cmdFields.pendingCommand,
          lastCommandResolution: cmdFields.lastCommandResolution,
          commandTimeoutMs,
          message: `Camera is already ${camera.status.toLowerCase()}.`
        };
      }

      // If an unexpired START command is already pending confirmation, return idempotently without duplicate commandId
      if (
        (camera.status === CameraStatus.CONNECTING || camera.status === CameraStatus.RECONNECTING) &&
        pendingAction === 'START' &&
        !isPendingTimedOut
      ) {
        const safeCam = sanitizeCameraMetadataForViewer(camera);
        const cmdFields = extractCommandMetadataFields(safeCam.metadata);
        return {
          camera: safeCam,
          commandAccepted: true,
          stateConfirmedByDevice: false,
          idempotent: true,
          pendingCommand: cmdFields.pendingCommand,
          lastCommandResolution: cmdFields.lastCommandResolution,
          commandTimeoutMs,
          message: 'Camera start command is already in progress. Awaiting Android device capture confirmation.'
        };
      }

      const commandId = `cmd_${crypto.randomBytes(12).toString('hex')}`;
      const now = new Date();
      const preserveActiveStatus =
        camera.status === CameraStatus.ONLINE ||
        camera.status === CameraStatus.STREAMING;

      // Record pending START command in metadata; preserve ONLINE/STREAMING if already active (superseding STOP)
      const updatedMeta = {
        ...existingMeta,
        pendingCommand: {
          action: 'START',
          commandId,
          requestedAt: now.toISOString(),
          requestedBy: userId
        }
      };

      const updated = await tx.cameraInstance.update({
        where: { id: cameraId },
        data: {
          ...(preserveActiveStatus ? {} : { status: CameraStatus.CONNECTING, startedAt: now }),
          metadata: updatedMeta
        }
      });

      await this.recordAuditEventWithTx(tx, {
        cameraInstanceId: cameraId,
        userId,
        eventType: CameraAuditEventType.CAMERA_STARTED,
        action: 'START_CAMERA_REQUESTED',
        result: 'SUCCESS',
        ipAddress: context?.ip,
        userAgent: context?.userAgent,
        metadata: { pendingAction: 'START', commandId }
      });

      const safeUpdated = sanitizeCameraMetadataForViewer(updated);
      const updatedCmdFields = extractCommandMetadataFields(safeUpdated.metadata);
      return {
        camera: safeUpdated,
        commandAccepted: true,
        stateConfirmedByDevice: false,
        idempotent: false,
        pendingCommand: updatedCmdFields.pendingCommand,
        lastCommandResolution: updatedCmdFields.lastCommandResolution,
        commandTimeoutMs,
        message: 'Camera start command accepted. Awaiting Android device capture confirmation.'
      };
    });
  }

  /**
   * Requests camera streaming shutdown.
   * Records requested stop intent without falsely claiming OFFLINE or prematurely terminating
   * active sessions before the Android device confirms shutdown in Phase 20.4.
   */
  public static async requestStopCamera(
    userId: string,
    cameraId: string,
    context?: { ip?: string; userAgent?: string }
  ): Promise<{
    camera: CameraInstance;
    commandAccepted: boolean;
    stateConfirmedByDevice: boolean;
    idempotent: boolean;
    pendingCommand: Record<string, any> | null;
    lastCommandResolution: Record<string, any> | null;
    commandTimeoutMs: number;
    message: string;
  }> {
    const commandTimeoutMs = config.CAMERA_CONNECTING_TIMEOUT_MS;

    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM CameraInstance WHERE id = ${cameraId} FOR UPDATE`;

      const camera = await tx.cameraInstance.findUnique({
        where: { id: cameraId }
      });

      if (!camera || camera.userId !== userId) {
        throw new NotFoundError('Camera instance not found');
      }

      const existingMeta = (camera.metadata as Record<string, any>) || {};
      const pending = existingMeta.pendingCommand as Record<string, any> | undefined;
      const requestedAtMs = pending?.requestedAt ? Date.parse(String(pending.requestedAt)) : NaN;
      const isPendingTimedOut = Boolean(
        pending && Number.isFinite(requestedAtMs) && Date.now() - requestedAtMs >= commandTimeoutMs
      );

      if (camera.status === CameraStatus.OFFLINE && pending?.action !== 'START') {
        const safeCam = sanitizeCameraMetadataForViewer(camera);
        const cmdFields = extractCommandMetadataFields(safeCam.metadata);
        return {
          camera: safeCam,
          commandAccepted: true,
          stateConfirmedByDevice: true,
          idempotent: true,
          pendingCommand: cmdFields.pendingCommand,
          lastCommandResolution: cmdFields.lastCommandResolution,
          commandTimeoutMs,
          message: 'Camera is already offline.'
        };
      }

      if (!camera.deviceId && camera.status !== CameraStatus.OFFLINE) {
        throw new ForbiddenError(
          'Bind this camera to an Android host device before issuing remote lifecycle commands.',
          'CAMERA_NOT_LINKED_TO_DEVICE'
        );
      }

      // Check if an unexpired stop command is already pending confirmation
      if (pending?.action === 'STOP' && !isPendingTimedOut) {
        const safeCam = sanitizeCameraMetadataForViewer(camera);
        const cmdFields = extractCommandMetadataFields(safeCam.metadata);
        return {
          camera: safeCam,
          commandAccepted: true,
          stateConfirmedByDevice: false,
          idempotent: true,
          pendingCommand: cmdFields.pendingCommand,
          lastCommandResolution: cmdFields.lastCommandResolution,
          commandTimeoutMs,
          message: 'Camera stop command is already pending confirmation from Android device.'
        };
      }

      // Record pending stop command in metadata WITHOUT changing status to OFFLINE
      // and WITHOUT terminating active sessions until device lifecycle confirms in Phase 20.4
      const commandId = `cmd_${crypto.randomBytes(12).toString('hex')}`;
      const updatedMeta = {
        ...existingMeta,
        pendingCommand: {
          action: 'STOP',
          commandId,
          requestedAt: new Date().toISOString(),
          requestedBy: userId
        }
      };

      const updated = await tx.cameraInstance.update({
        where: { id: cameraId },
        data: {
          metadata: updatedMeta
        }
      });

      await this.recordAuditEventWithTx(tx, {
        cameraInstanceId: cameraId,
        userId,
        eventType: CameraAuditEventType.CAMERA_STOPPED,
        action: 'STOP_CAMERA_REQUESTED',
        result: 'SUCCESS',
        ipAddress: context?.ip,
        userAgent: context?.userAgent,
        metadata: { pendingAction: 'STOP', commandId }
      });

      const safeUpdated = sanitizeCameraMetadataForViewer(updated);
      const updatedCmdFields = extractCommandMetadataFields(safeUpdated.metadata);
      return {
        camera: safeUpdated,
        commandAccepted: true,
        stateConfirmedByDevice: false,
        idempotent: false,
        pendingCommand: updatedCmdFields.pendingCommand,
        lastCommandResolution: updatedCmdFields.lastCommandResolution,
        commandTimeoutMs,
        message: 'Camera stop command accepted. Awaiting Android device confirmation.'
      };
    });
  }

  /**
   * Retrieves latest persisted status for a CameraInstance.
   */
  public static async getCameraStatus(
    userId: string,
    cameraId: string
  ): Promise<{
    cameraId: string;
    status: CameraStatus;
    lastSeenAt: Date | null;
    startedAt: Date | null;
    stoppedAt: Date | null;
    hasActiveSessions: boolean;
    activeViewerCount: number;
    isHeartbeatStale: boolean;
    heartbeatTimeoutMs: number;
    commandTimeoutMs: number;
    hasReportedHeartbeat: boolean;
    heartbeatStatus: 'FRESH' | 'STALE' | 'MISSING' | 'OFFLINE';
    heartbeatAgeMs: number | null;
    lastSuccessfulContactAt: string | null;
    evaluatedAt: string;
    pendingCommand: Record<string, any> | null;
    lastCommandResolution: Record<string, any> | null;
    updatedAt: Date;
  }> {
    const camera = await prisma.cameraInstance.findUnique({
      where: { id: cameraId }
    });

    if (!camera || camera.userId !== userId) {
      throw new NotFoundError('Camera instance not found');
    }

    const now = new Date();
    const activeViewerCount = await prisma.cameraStreamSession.count({
      where: {
        cameraInstanceId: cameraId,
        status: CameraStreamSessionStatus.ACTIVE,
        expiresAt: { gt: now }
      }
    });

    const metadata = (camera.metadata as Record<string, any>) || {};
    const heartbeatTimeoutMs = config.CAMERA_HEARTBEAT_TIMEOUT_MS;
    const hb = this.computeHeartbeatMonitoring({
      status: camera.status,
      lastSeenAt: camera.lastSeenAt,
      nowMs: now.getTime(),
      heartbeatTimeoutMs
    });

    return {
      cameraId: camera.id,
      status: camera.status,
      lastSeenAt: camera.lastSeenAt,
      startedAt: camera.startedAt,
      stoppedAt: camera.stoppedAt,
      hasActiveSessions: activeViewerCount > 0,
      activeViewerCount,
      isHeartbeatStale: hb.isHeartbeatStale,
      heartbeatTimeoutMs,
      commandTimeoutMs: config.CAMERA_CONNECTING_TIMEOUT_MS,
      hasReportedHeartbeat: hb.hasReportedHeartbeat,
      heartbeatStatus: hb.heartbeatStatus,
      heartbeatAgeMs: hb.heartbeatAgeMs,
      lastSuccessfulContactAt: hb.lastSuccessfulContactAt,
      evaluatedAt: now.toISOString(),
      pendingCommand: metadata.pendingCommand || null,
      lastCommandResolution: metadata.lastCommandResolution || null,
      updatedAt: camera.updatedAt
    };
  }

  /**
   * Unregisters / removes a CameraInstance.
   * Preserves Device and Storage ServerInstance. Audit trail survives via SetNull.
   */
  public static async unregisterCamera(
    userId: string,
    cameraId: string,
    context?: { ip?: string; userAgent?: string }
  ): Promise<{
    success: boolean;
    unlinkedCameraId: string;
    revokedSessionCount: number;
    message: string;
  }> {
    const now = new Date();
    let revokedSessionCount = 0;

    // Atomic transaction with row lock: verify ownership, close active sessions, audit, then delete ONLY CameraInstance
    await prisma.$transaction(async (tx) => {
      if (typeof (tx as any).$queryRaw === 'function') {
        await (tx as any).$queryRaw`SELECT id FROM CameraInstance WHERE id = ${cameraId} FOR UPDATE`;
      }

      const camera = await tx.cameraInstance.findUnique({
        where: { id: cameraId }
      });

      if (!camera || camera.userId !== userId) {
        throw new NotFoundError('Camera instance not found');
      }

      if (typeof (tx as any).cameraStreamSession?.updateMany === 'function') {
        const closedRes = await (tx as any).cameraStreamSession.updateMany({
          where: {
            cameraInstanceId: cameraId,
            status: {
              in: [
                CameraStreamSessionStatus.INITIATED,
                CameraStreamSessionStatus.NEGOTIATING,
                CameraStreamSessionStatus.ACTIVE
              ]
            }
          },
          data: {
            status: CameraStreamSessionStatus.REVOKED,
            endedAt: now,
            terminationReason: 'CAMERA_UNREGISTERED'
          }
        });
        revokedSessionCount = typeof closedRes?.count === 'number' ? closedRes.count : 0;
      }

      const meta = (camera.metadata as Record<string, any>) || {};
      await this.recordAuditEventWithTx(tx, {
        cameraInstanceId: cameraId,
        userId,
        eventType: CameraAuditEventType.CAMERA_UNLINKED,
        action: 'UNREGISTER_CAMERA',
        result: 'SUCCESS',
        ipAddress: context?.ip,
        userAgent: context?.userAgent,
        metadata: {
          unlinkedCameraId: cameraId,
          cameraName: camera.cameraName,
          deviceId: camera.deviceId,
          previousStatus: camera.status,
          hadPendingCommand: Boolean(meta.pendingCommand),
          revokedSessionCount
        }
      });

      await tx.cameraInstance.delete({
        where: { id: cameraId }
      });
    });

    try {
      const sigMod = await import('./camera_signaling_service.js');
      sigMod.defaultCameraSignalingService?.disconnectCameraSocket(
        cameraId,
        'Camera unregistered by owner'
      );
    } catch {}

    return {
      success: true,
      unlinkedCameraId: cameraId,
      revokedSessionCount,
      message: 'Camera instance successfully unregistered.'
    };
  }

  /**
   * Viewing Authorization Foundation: Issues an ephemeral, short-lived Camera Viewing Token (CVT).
   * Validates viewer permissions, checks active camera streaming entitlements,
   * creates session tracking record with token hash and persisted 15-minute expiresAt,
   * commits critical audit event transactionally, and returns scoped credential.
   */
  public static async createViewingToken(
    userId: string,
    cameraId: string,
    context?: { ip?: string; userAgent?: string }
  ): Promise<ViewingTokenResult> {
    const camera = await prisma.cameraInstance.findUnique({
      where: { id: cameraId }
    });

    if (!camera || camera.userId !== userId) {
      await this.recordAuditEvent({
        cameraInstanceId: cameraId,
        userId,
        eventType: CameraAuditEventType.VIEWING_ACCESS_DENIED,
        action: 'REQUEST_VIEW_TOKEN',
        result: 'DENIED',
        ipAddress: context?.ip,
        userAgent: context?.userAgent,
        metadata: { reason: 'camera_not_found_or_unowned' }
      });
      throw new NotFoundError('Camera instance not found');
    }

    // Verify streaming entitlement
    const entitlements = await EntitlementService.resolveUserEntitlements(userId);
    const hasStreaming = entitlements.camera?.liveStreamingEnabled ?? entitlements.cameraStreaming ?? false;
    if (!hasStreaming) {
      await this.recordAuditEvent({
        cameraInstanceId: cameraId,
        userId,
        eventType: CameraAuditEventType.VIEWING_ACCESS_DENIED,
        action: 'REQUEST_VIEW_TOKEN',
        result: 'DENIED',
        ipAddress: context?.ip,
        userAgent: context?.userAgent,
        metadata: { reason: 'streaming_not_entitled' }
      });
      throw new ForbiddenError(
        'Live camera streaming requires an active Camera or Unified Pro subscription.',
        'CAMERA_STREAMING_NOT_ENTITLED'
      );
    }

    // Cryptographically secure ephemeral raw viewing token (15-minute TTL)
    const rawToken = `cvt_${crypto.randomBytes(32).toString('hex')}`;
    const tokenHash = hashSessionToken(rawToken);
    const ttlSeconds = 900; // 15 minutes
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000);

    // Atomically create session tracking record with persisted expiresAt AND audit event
    const session = await prisma.$transaction(async (tx) => {
      const s = await tx.cameraStreamSession.create({
        data: {
          cameraInstanceId: cameraId,
          viewerUserId: userId,
          sessionTokenHash: tokenHash,
          status: CameraStreamSessionStatus.INITIATED,
          transportType: CameraTransportType.P2P,
          protocol: 'WEBRTC',
          startedAt: new Date(),
          expiresAt
        }
      });

      await this.recordAuditEventWithTx(tx, {
        cameraInstanceId: cameraId,
        userId,
        eventType: CameraAuditEventType.VIEWING_SESSION_REQUESTED,
        action: 'REQUEST_VIEW_TOKEN',
        result: 'SUCCESS',
        ipAddress: context?.ip,
        userAgent: context?.userAgent,
        metadata: { sessionId: s.id, transportType: 'P2P' }
      });

      return s;
    });

    return {
      viewingToken: rawToken,
      tokenType: 'Bearer',
      expiresIn: ttlSeconds,
      expiresAt: expiresAt.toISOString(),
      sessionId: session.id,
      cameraId: camera.id,
      transportType: CameraTransportType.P2P,
      signalingPath: config.CAMERA_SIGNALING_PATH
    };
  }

  /**
   * Internal validation service for future WebRTC signaling integration (Phase 20.5).
   * Validates token format, SHA-256 hash match, session status, authoritative expiration,
   * camera association, user ownership, and active streaming entitlement.
   *
   * Invariants:
   * 1. Never extends token lifetime upon validation or client retries.
   * 2. Rejects expired, ended, revoked, and mismatched sessions.
   * 3. Never logs or exposes raw token string.
   */
  public static async validateViewingToken(
    rawToken: string,
    options?: {
      expectedCameraId?: string;
      expectedUserId?: string;
    }
  ): Promise<ValidateViewingTokenResult> {
    if (!rawToken || typeof rawToken !== 'string' || !rawToken.startsWith('cvt_')) {
      return { valid: false, reason: 'TOKEN_INVALID' };
    }

    const tokenHash = hashSessionToken(rawToken);

    const session = await prisma.cameraStreamSession.findFirst({
      where: { sessionTokenHash: tokenHash },
      include: { cameraInstance: true }
    });

    if (!session) {
      return { valid: false, reason: 'SESSION_INVALID' };
    }

    // Check status: reject ended, failed, or revoked sessions
    if (session.status === CameraStreamSessionStatus.REVOKED) {
      return { valid: false, reason: 'SESSION_REVOKED', session };
    }

    if (
      session.status === CameraStreamSessionStatus.ENDED ||
      session.status === CameraStreamSessionStatus.FAILED
    ) {
      return { valid: false, reason: 'SESSION_ENDED', session };
    }

    if (session.status === CameraStreamSessionStatus.TIMED_OUT) {
      return { valid: false, reason: 'TOKEN_EXPIRED', session };
    }

    // Fail-Closed Expiration Enforcement:
    // Reject any session where expiresAt is null or missing (legacy or unpersisted sessions)
    if (!session.expiresAt) {
      return { valid: false, reason: 'TOKEN_EXPIRY_MISSING', session };
    }

    // Authoritative expiration check (strictly 15-minute TTL boundary)
    const now = new Date();
    if (session.expiresAt <= now) {
      // Transition session to TIMED_OUT if not already finalized
      try {
        await prisma.cameraStreamSession.update({
          where: { id: session.id },
          data: {
            status: CameraStreamSessionStatus.TIMED_OUT,
            endedAt: now,
            terminationReason: 'TOKEN_EXPIRED'
          }
        });
      } catch {
        // Non-blocking status sync
      }

      return { valid: false, reason: 'TOKEN_EXPIRED', session };
    }

    // Verify associated camera exists
    if (!session.cameraInstance) {
      return { valid: false, reason: 'CAMERA_NOT_FOUND', session };
    }

    // Verify expected camera matches if supplied
    if (options?.expectedCameraId && session.cameraInstanceId !== options.expectedCameraId) {
      return { valid: false, reason: 'CAMERA_MISMATCH', session };
    }

    // Verify expected user matches if supplied
    if (options?.expectedUserId && session.viewerUserId !== options.expectedUserId) {
      return { valid: false, reason: 'UNAUTHORIZED_VIEWER', session };
    }

    // Authorize viewer streaming entitlement
    const entitlements = await EntitlementService.resolveUserEntitlements(session.viewerUserId);
    const hasStreaming = entitlements.camera?.liveStreamingEnabled ?? entitlements.cameraStreaming ?? false;
    if (!hasStreaming) {
      return { valid: false, reason: 'STREAMING_NOT_ENTITLED', session };
    }

    return {
      valid: true,
      session,
      camera: session.cameraInstance,
      userId: session.viewerUserId,
      expiresAt: session.expiresAt
    };
  }

  /**
   * Lists customer-authorized viewing sessions across one or all owned cameras.
   * Uses strict Prisma select projection (omits sessionTokenHash & raw metadata) and queries live signaling
   * WebSocket state so database status alone never misrepresents active viewing.
   */
  public static async listViewingSessions(
    userId: string,
    query: ListViewingSessionsQuery
  ): Promise<{
    sessions: any[];
    totalCount: number;
    activeSessionCount: number;
    signalingConnectedCount: number;
    page: number;
    limit: number;
    hasMore: boolean;
    evaluatedAt: string;
  }> {
    const page = Math.max(1, query.page || 1);
    const limit = Math.min(50, Math.max(1, query.limit || 20));
    const skip = (page - 1) * limit;
    const now = new Date();
    const nowMs = now.getTime();

    let ownershipFilter: any = {
      OR: [{ cameraInstance: { userId } }, { viewerUserId: userId }]
    };

    if (query.cameraId) {
      const camera = await prisma.cameraInstance.findUnique({
        where: { id: query.cameraId }
      });
      if (!camera || camera.userId !== userId) {
        throw new NotFoundError('Camera instance not found');
      }
      ownershipFilter = { cameraInstanceId: query.cameraId };
    }

    const whereClause: any = {
      ...ownershipFilter
    };

    if (query.status) {
      whereClause.status = query.status;
    } else if (!query.includeInactive) {
      whereClause.status = {
        in: [
          CameraStreamSessionStatus.INITIATED,
          CameraStreamSessionStatus.NEGOTIATING,
          CameraStreamSessionStatus.ACTIVE
        ]
      };
      whereClause.AND = [
        {
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }]
        }
      ];
    }

    const activeCountWhere: any = {
      ...ownershipFilter,
      status: {
        in: [
          CameraStreamSessionStatus.INITIATED,
          CameraStreamSessionStatus.NEGOTIATING,
          CameraStreamSessionStatus.ACTIVE
        ]
      },
      AND: [{ OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }]
    };

    const [rows, totalCount, activeSessionCount] = await Promise.all([
      prisma.cameraStreamSession.findMany({
        where: whereClause,
        select: {
          id: true,
          cameraInstanceId: true,
          status: true,
          transportType: true,
          protocol: true,
          startedAt: true,
          endedAt: true,
          expiresAt: true,
          durationSeconds: true,
          terminationReason: true,
          createdAt: true,
          updatedAt: true,
          cameraInstance: {
            select: {
              id: true,
              cameraName: true,
              status: true
            }
          }
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit
      }),
      prisma.cameraStreamSession.count({ where: whereClause }),
      prisma.cameraStreamSession.count({ where: activeCountWhere })
    ]);

    let signalingService: {
      getViewerSessionRuntimeState?: (sessionId: string) => {
        signalingConnected: boolean;
        connectedAt: string | null;
        lastHeartbeatAt: string | null;
      };
    } | null = null;
    try {
      const mod = await import('./camera_signaling_service.js');
      signalingService = mod.defaultCameraSignalingService;
    } catch {
      signalingService = null;
    }

    const terminalStatuses = new Set<CameraStreamSessionStatus>([
      CameraStreamSessionStatus.ENDED,
      CameraStreamSessionStatus.FAILED,
      CameraStreamSessionStatus.TIMED_OUT,
      CameraStreamSessionStatus.REVOKED
    ]);

    let signalingConnectedCount = 0;
    const sessions = rows.map((row: any) => {
      const runtime =
        signalingService && typeof signalingService.getViewerSessionRuntimeState === 'function'
          ? signalingService.getViewerSessionRuntimeState(row.id)
          : { signalingConnected: false, connectedAt: null, lastHeartbeatAt: null };

      const expiresAtDate = row.expiresAt ? new Date(row.expiresAt) : null;
      const isExpired = Boolean(expiresAtDate && expiresAtDate.getTime() <= nowMs);
      const isTerminal = terminalStatuses.has(row.status);
      const signalingConnected = !isTerminal && !isExpired && Boolean(runtime.signalingConnected);
      if (signalingConnected) {
        signalingConnectedCount += 1;
      }

      let effectiveState: string;
      if (row.status === CameraStreamSessionStatus.REVOKED) {
        effectiveState = 'REVOKED';
      } else if (row.status === CameraStreamSessionStatus.TIMED_OUT || (!isTerminal && isExpired)) {
        effectiveState = 'EXPIRED';
      } else if (row.status === CameraStreamSessionStatus.ENDED || row.status === CameraStreamSessionStatus.FAILED) {
        effectiveState = 'DISCONNECTED';
      } else if (signalingConnected && row.status === CameraStreamSessionStatus.ACTIVE) {
        effectiveState = 'ACTIVE_SIGNALING_CONNECTED';
      } else if (signalingConnected) {
        effectiveState = 'NEGOTIATING_SIGNALING_CONNECTED';
      } else {
        effectiveState = 'PENDING_OR_DISCONNECTED';
      }

      const idStr = String(row.id || '');
      const sessionRef = idStr.length > 10 ? `${idStr.slice(0, 6)}...${idStr.slice(-4)}` : idStr;

      const signalingAvailabilityState =
        isTerminal || isExpired
          ? 'TERMINAL_OR_EXPIRED'
          : signalingConnected
          ? 'CONNECTED_LOCAL'
          : 'UNVERIFIED_OFF_INSTANCE';
      const lastActivityAt = signalingConnected && runtime.lastHeartbeatAt ? runtime.lastHeartbeatAt : null;

      return {
        sessionId: idStr,
        sessionRef,
        cameraId: row.cameraInstanceId,
        cameraName: row.cameraInstance?.cameraName || 'Camera',
        cameraStatus: row.cameraInstance?.status || CameraStatus.OFFLINE,
        dbStatus: row.status,
        effectiveState,
        signalingConnected,
        signalingScope: 'LOCAL_PROCESS' as const,
        signalingAvailabilityState,
        signalingConnectedAt: runtime.connectedAt,
        signalingLastHeartbeatAt: runtime.lastHeartbeatAt,
        lastActivityAt,
        mediaPlaybackVerified: false,
        transportType: row.transportType,
        protocol: row.protocol,
        startedAt: row.startedAt ? new Date(row.startedAt).toISOString() : null,
        endedAt: row.endedAt ? new Date(row.endedAt).toISOString() : null,
        expiresAt: expiresAtDate ? expiresAtDate.toISOString() : null,
        durationSeconds: typeof row.durationSeconds === 'number' ? row.durationSeconds : null,
        terminationReason: row.terminationReason || null,
        isExpired,
        isRevocable: !isTerminal && !isExpired,
        createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
        updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null
      };
    });

    return {
      sessions,
      totalCount,
      activeSessionCount,
      signalingConnectedCount,
      page,
      limit,
      hasMore: skip + sessions.length < totalCount,
      evaluatedAt: now.toISOString()
    };
  }

  /**
   * Explicitly revokes an active viewing session and its associated viewing token.
   * Uses a transactional row lock to prevent concurrent terminal overwrites, verifies ownership
   * through the session's associated camera, preserves historical terminal states truthfully,
   * transitions expired sessions to TIMED_OUT, and severs only the targeted viewer signaling socket.
   */
  public static async revokeViewingSession(
    userId: string,
    sessionId: string,
    reason = 'REVOKED_BY_USER',
    context?: { ip?: string; userAgent?: string; expectedCameraId?: string }
  ): Promise<{
    success: boolean;
    sessionId: string;
    cameraId: string;
    status: CameraStreamSessionStatus;
    alreadyRevoked: boolean;
    alreadyEnded: boolean;
    message: string;
  }> {
    const now = new Date();
    const trimmedReason = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 256) : 'REVOKED_BY_USER';

    const txOutcome = await prisma.$transaction(async (tx) => {
      if (typeof (tx as any).$queryRaw === 'function') {
        await (tx as any).$queryRaw`SELECT id FROM CameraStreamSession WHERE id = ${sessionId} FOR UPDATE`;
      }

      const session =
        typeof (tx as any).cameraStreamSession?.findUnique === 'function'
          ? await tx.cameraStreamSession.findUnique({
              where: { id: sessionId },
              include: { cameraInstance: true }
            })
          : await prisma.cameraStreamSession.findUnique({
              where: { id: sessionId },
              include: { cameraInstance: true }
            });

      if (
        !session ||
        (session.viewerUserId !== userId && session.cameraInstance?.userId !== userId) ||
        (context?.expectedCameraId &&
          (session.cameraInstanceId !== context.expectedCameraId || session.cameraInstance?.userId !== userId))
      ) {
        throw new NotFoundError('Stream session not found');
      }

      const isExpired = Boolean(session.expiresAt && new Date(session.expiresAt).getTime() <= now.getTime());

      if (session.status === CameraStreamSessionStatus.REVOKED) {
        return {
          shouldNotifySocket: true,
          socketReason: trimmedReason,
          cameraId: session.cameraInstanceId,
          status: CameraStreamSessionStatus.REVOKED,
          alreadyRevoked: true,
          alreadyEnded: false,
          message: 'Viewing session was already revoked.'
        };
      }

      if (
        session.status === CameraStreamSessionStatus.ENDED ||
        session.status === CameraStreamSessionStatus.FAILED ||
        session.status === CameraStreamSessionStatus.TIMED_OUT
      ) {
        return {
          shouldNotifySocket: false,
          socketReason: trimmedReason,
          cameraId: session.cameraInstanceId,
          status: session.status,
          alreadyRevoked: false,
          alreadyEnded: true,
          message: `Viewing session had already terminated with status ${session.status}.`
        };
      }

      const targetStatus = isExpired ? CameraStreamSessionStatus.TIMED_OUT : CameraStreamSessionStatus.REVOKED;
      const effectiveReason = isExpired ? session.terminationReason || 'SESSION_EXPIRED' : trimmedReason;

      await tx.cameraStreamSession.update({
        where: { id: sessionId },
        data: {
          status: targetStatus,
          endedAt: now,
          terminationReason: effectiveReason
        }
      });

      await CameraLifecycleService.reconcileCameraStreamingStateWithTx(tx, session.cameraInstanceId, now);

      await this.recordAuditEventWithTx(tx, {
        cameraInstanceId: session.cameraInstanceId,
        userId,
        eventType: CameraAuditEventType.VIEWING_SESSION_ENDED,
        action: isExpired ? 'EXPIRE_VIEWING_TOKEN' : 'REVOKE_VIEWING_TOKEN',
        result: 'SUCCESS',
        ipAddress: context?.ip,
        userAgent: context?.userAgent,
        metadata: { sessionId, reason: effectiveReason, targetStatus }
      });

      return {
        shouldNotifySocket: true,
        socketReason: effectiveReason,
        cameraId: session.cameraInstanceId,
        status: targetStatus,
        alreadyRevoked: false,
        alreadyEnded: isExpired,
        message: isExpired
          ? 'Viewing session had already expired and was marked TIMED_OUT.'
          : 'Viewing session revoked.'
      };
    });

    if (txOutcome.shouldNotifySocket) {
      try {
        const { defaultCameraSignalingService } = await import('./camera_signaling_service.js');
        defaultCameraSignalingService.notifySessionRevoked(sessionId, txOutcome.socketReason);
      } catch {
        // Best-effort live socket notification; DB revocation is already committed authoritatively
      }
    }

    return {
      success: true,
      sessionId,
      cameraId: txOutcome.cameraId,
      status: txOutcome.status,
      alreadyRevoked: txOutcome.alreadyRevoked,
      alreadyEnded: txOutcome.alreadyEnded,
      message: txOutcome.message
    };
  }

  /**
   * Retrieves metered usage tracking records from CameraUsageRecord for the authenticated account.
   * Does not synthesize billing rules or fabricate streaming minutes from signaling sessions.
   */
  public static async getUsageRecords(
    userId: string,
    query: GetUsageQuery
  ): Promise<{
    usageRecords: any[];
    totalCount: number;
    page: number;
    limit: number;
    hasMore: boolean;
    periodFilter: {
      from: string | null;
      to: string | null;
      timezone: 'UTC';
    };
    summary: {
      totalRecords: number;
      meteredStreamingSeconds: string | null;
      meteredStreamingMinutes: number | null;
      meteredActiveCameraHours: string | null;
      meteredTurnRelayBytes: string | null;
      meteredSessionCount: string | null;
      categoryTotals: Record<string, string>;
    };
    meteringAvailable: boolean;
    meteringNotice: string;
    entitlements: {
      productType: string;
      planCode: string;
      status: string;
      liveStreamingEnabled: boolean;
      recordingEnabled: boolean;
    };
  }> {
    const page = Math.max(1, query.page || 1);
    const limit = Math.min(100, Math.max(1, query.limit || 50));
    const skip = (page - 1) * limit;

    const whereClause: any = { userId };

    if (query.cameraId) {
      // Validate camera ownership
      const camera = await prisma.cameraInstance.findUnique({
        where: { id: query.cameraId }
      });
      if (!camera || camera.userId !== userId) {
        throw new NotFoundError('Camera instance not found');
      }
      whereClause.cameraInstanceId = query.cameraId;
    }

    if (query.category) {
      whereClause.category = query.category;
    }

    const normalizedFrom = query.from
      ? (/^\d{4}-\d{2}-\d{2}$/.test(query.from) ? new Date(`${query.from}T00:00:00.000Z`) : new Date(query.from))
      : null;
    const normalizedTo = query.to
      ? (/^\d{4}-\d{2}-\d{2}$/.test(query.to) ? new Date(`${query.to}T23:59:59.999Z`) : new Date(query.to))
      : null;

    if (normalizedFrom || normalizedTo) {
      whereClause.periodStart = {};
      if (normalizedFrom && !Number.isNaN(normalizedFrom.getTime())) {
        whereClause.periodStart.gte = normalizedFrom;
      }
      if (normalizedTo && !Number.isNaN(normalizedTo.getTime())) {
        whereClause.periodStart.lte = normalizedTo;
      }
    }

    const usageModel: any = prisma.cameraUsageRecord as any;
    const [records, totalCount, groupedRows] = await Promise.all([
      prisma.cameraUsageRecord.findMany({
        where: whereClause,
        include: {
          cameraInstance: {
            select: {
              id: true,
              cameraName: true
            }
          }
        },
        orderBy: { periodStart: 'desc' },
        skip,
        take: limit
      }),
      prisma.cameraUsageRecord.count({
        where: whereClause
      }),
      typeof usageModel.groupBy === 'function'
        ? usageModel.groupBy({
            by: ['category'],
            where: whereClause,
            _sum: { quantity: true }
          })
        : Promise.resolve([])
    ]);

    let cameraEntitlements = {
      productType: 'CAMERA',
      planCode: 'free',
      status: 'INACTIVE',
      liveStreamingEnabled: false,
      recordingEnabled: false
    };
    try {
      const resolved = await EntitlementService.resolveUserEntitlements(userId);
      if (resolved?.camera) {
        cameraEntitlements = {
          productType: resolved.camera.productType,
          planCode: resolved.camera.planCode,
          status: resolved.camera.status,
          liveStreamingEnabled: Boolean(resolved.camera.liveStreamingEnabled),
          recordingEnabled: Boolean(resolved.camera.recordingEnabled)
        };
      }
    } catch {
      // Fail-closed entitlement fallback if unit test stubs only cameraUsageRecord
    }

    // Format BigInt values for JSON serialization cleanly without exposing raw metadata blobs
    const formattedRecords = records.map((r: any) => ({
      id: r.id,
      cameraInstanceId: r.cameraInstanceId ?? null,
      cameraName: r.cameraInstance?.cameraName ?? null,
      category: r.category,
      quantity: r.quantity !== undefined && r.quantity !== null ? r.quantity.toString() : '0',
      unit: r.unit,
      periodStart: r.periodStart,
      periodEnd: r.periodEnd,
      createdAt: r.createdAt
    }));

    const categoryTotals: Record<string, string> = {};
    if (Array.isArray(groupedRows) && groupedRows.length > 0) {
      for (const row of groupedRows) {
        if (row?.category && row?._sum?.quantity !== undefined && row._sum.quantity !== null) {
          categoryTotals[row.category] = row._sum.quantity.toString();
        }
      }
    } else if (formattedRecords.length > 0) {
      const acc: Record<string, bigint> = {};
      for (const r of formattedRecords) {
        if (!r.category) continue;
        acc[r.category] = (acc[r.category] ?? 0n) + BigInt(r.quantity || '0');
      }
      for (const [cat, val] of Object.entries(acc)) {
        categoryTotals[cat] = val.toString();
      }
    }

    const hasStreamingSeconds = Object.prototype.hasOwnProperty.call(
      categoryTotals,
      CameraUsageCategory.STREAMING_SECONDS
    );
    const meteredStreamingSeconds = hasStreamingSeconds
      ? categoryTotals[CameraUsageCategory.STREAMING_SECONDS]
      : null;
    const meteredStreamingMinutes = hasStreamingSeconds
      ? Math.round((Number(meteredStreamingSeconds) / 60) * 100) / 100
      : null;

    const meteringAvailable = totalCount > 0;
    const meteringNotice = meteringAvailable
      ? 'Aggregated strictly from persisted CameraUsageRecord telemetry within the selected UTC period.'
      : 'No metered CameraUsageRecord entries found for this filter. Background streaming-minute ingestion is not active in this build; empty results indicate unpopulated telemetry rather than verified zero playback.';

    return {
      usageRecords: formattedRecords,
      totalCount,
      page,
      limit,
      hasMore: skip + formattedRecords.length < totalCount,
      periodFilter: {
        from: normalizedFrom && !Number.isNaN(normalizedFrom.getTime()) ? normalizedFrom.toISOString() : null,
        to: normalizedTo && !Number.isNaN(normalizedTo.getTime()) ? normalizedTo.toISOString() : null,
        timezone: 'UTC'
      },
      summary: {
        totalRecords: totalCount,
        meteredStreamingSeconds,
        meteredStreamingMinutes,
        meteredActiveCameraHours: categoryTotals[CameraUsageCategory.ACTIVE_CAMERA_HOURS] ?? null,
        meteredTurnRelayBytes: categoryTotals[CameraUsageCategory.TURN_RELAY_BYTES] ?? null,
        meteredSessionCount: categoryTotals[CameraUsageCategory.STREAM_SESSION_COUNT] ?? null,
        categoryTotals
      },
      meteringAvailable,
      meteringNotice,
      entitlements: cameraEntitlements
    };
  }

  /**
   * Lists Android devices owned by the authenticated user alongside strict non-secret
   * connection state, existing Camera associations, and authoritative Camera eligibility.
   * Storage-only/legacy devices are never assumed automatically Camera-ready.
   */
  public static async listCameraDevices(userId: string): Promise<{
    devices: Array<{
      id: string;
      deviceRef: string | null;
      installationRef: string | null;
      hasInstallationIdentity: boolean;
      deviceName: string;
      platform: string | null;
      osVersion: string | null;
      appVersion: string | null;
      ownershipStatus: 'VERIFIED_OWNER';
      registrationStatus: string;
      deviceStatus: string;
      connectionState: string;
      connectionConnectedAt: string | null;
      connectionLastHeartbeatAt: string | null;
      lastSeenAt: string | null;
      hasStorageServer: boolean;
      storageServerStatus: string | null;
      hasCameraCredential: boolean;
      isCredentialRevoked: boolean;
      isCredentialExpired: boolean;
      isEligibleForCamera: boolean;
      eligibilityStatus: string;
      eligibilityReason: string;
      associationState: 'ASSOCIATED' | 'UNBOUND';
      associatedCameraCount: number;
      associatedCameras: Array<{
        id: string;
        cameraName: string;
        status: string;
        resolution: string | null;
        fps: number | null;
        lensFacing: string | null;
        lastSeenAt: string | null;
      }>;
      createdAt: string | null;
    }>;
    summary: {
      totalDevices: number;
      eligibleCount: number;
      associatedCount: number;
      unavailableOrRevokedCount: number;
      storageOnlyIneligibleCount: number;
      evaluatedAt: string;
    };
  }> {
    const now = new Date();
    const rawDevices = await prisma.device.findMany({
      where: { userId },
      select: {
        id: true,
        userId: true,
        installationId: true,
        deviceName: true,
        platform: true,
        osVersion: true,
        appVersion: true,
        status: true,
        lastSeenAt: true,
        createdAt: true,
        credential: {
          select: {
            id: true,
            revokedAt: true,
            expiresAt: true,
            lastUsedAt: true,
            lastRefreshAt: true
          }
        },
        cameraInstances: {
          select: {
            id: true,
            cameraName: true,
            status: true,
            resolution: true,
            fps: true,
            lensFacing: true,
            lastSeenAt: true
          },
          orderBy: { createdAt: 'desc' }
        },
        servers: {
          select: {
            id: true,
            status: true,
            lastHeartbeatAt: true,
            startedAt: true
          },
          take: 1
        },
        connections: {
          select: {
            id: true,
            status: true,
            connectedAt: true,
            disconnectedAt: true,
            lastHeartbeatAt: true
          },
          orderBy: { createdAt: 'desc' },
          take: 1
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    const claimMap = await this.safeLoadInstallationClaimsMap(
      rawDevices.map((d: any) => d?.installationId)
    );

    let eligibleCount = 0;
    let associatedCount = 0;
    let unavailableOrRevokedCount = 0;
    let storageOnlyIneligibleCount = 0;

    const devices = rawDevices.map((d: any) => {
      const claim = d.installationId ? claimMap.get(d.installationId) || null : null;
      const eligibility = CameraDeviceIdentityService.evaluateDeviceCameraEligibility({
        userId,
        device: d,
        claim,
        now
      });

      const associatedCamerasRaw = Array.isArray(d.cameraInstances) ? d.cameraInstances : [];
      const associatedCameras = associatedCamerasRaw.map((cam: any) => ({
        id: cam.id,
        cameraName: cam.cameraName || 'Unnamed Camera',
        status: String(cam.status || CameraStatus.OFFLINE),
        resolution: cam.resolution ?? null,
        fps: typeof cam.fps === 'number' ? cam.fps : null,
        lensFacing: cam.lensFacing ?? null,
        lastSeenAt: cam.lastSeenAt ? new Date(cam.lastSeenAt).toISOString() : null
      }));

      const storageServer = Array.isArray(d.servers) && d.servers.length > 0 ? d.servers[0] : null;
      const hasStorageServer = Boolean(storageServer);
      const latestConn = Array.isArray(d.connections) && d.connections.length > 0 ? d.connections[0] : null;

      if (eligibility.isEligibleForCamera) {
        eligibleCount += 1;
      } else {
        unavailableOrRevokedCount += 1;
        if (
          hasStorageServer &&
          (eligibility.eligibilityStatus === 'MISSING_CAMERA_CREDENTIAL' ||
            eligibility.eligibilityStatus === 'UNVERIFIED_INSTALLATION')
        ) {
          storageOnlyIneligibleCount += 1;
        }
      }

      if (associatedCameras.length > 0) {
        associatedCount += 1;
      }

      return {
        id: d.id,
        deviceRef: maskSafeIdentifier(d.id),
        installationRef: maskSafeIdentifier(d.installationId),
        hasInstallationIdentity: Boolean(d.installationId),
        deviceName: d.deviceName || 'Unnamed Android Device',
        platform: d.platform ?? null,
        osVersion: d.osVersion ?? null,
        appVersion: d.appVersion ?? null,
        ownershipStatus: 'VERIFIED_OWNER' as const,
        registrationStatus: eligibility.isCredentialRevoked
          ? 'REVOKED'
          : eligibility.claimStatus || (d.installationId ? 'ACTIVE' : 'LEGACY_UNVERIFIED'),
        deviceStatus: String(d.status || 'UNKNOWN'),
        connectionState: latestConn?.status ? String(latestConn.status) : 'NO_ACTIVE_CONNECTION',
        connectionConnectedAt: latestConn?.connectedAt ? new Date(latestConn.connectedAt).toISOString() : null,
        connectionLastHeartbeatAt: latestConn?.lastHeartbeatAt
          ? new Date(latestConn.lastHeartbeatAt).toISOString()
          : null,
        lastSeenAt: d.lastSeenAt ? new Date(d.lastSeenAt).toISOString() : null,
        hasStorageServer,
        storageServerStatus: storageServer?.status ? String(storageServer.status) : null,
        hasCameraCredential: eligibility.hasCredential,
        isCredentialRevoked: eligibility.isCredentialRevoked,
        isCredentialExpired: eligibility.isCredentialExpired,
        isEligibleForCamera: eligibility.isEligibleForCamera,
        eligibilityStatus: eligibility.eligibilityStatus,
        eligibilityReason: eligibility.eligibilityReason,
        associationState: (associatedCameras.length > 0 ? 'ASSOCIATED' : 'UNBOUND') as 'ASSOCIATED' | 'UNBOUND',
        associatedCameraCount: associatedCameras.length,
        associatedCameras,
        createdAt: d.createdAt ? new Date(d.createdAt).toISOString() : null
      };
    });

    return {
      devices,
      summary: {
        totalDevices: devices.length,
        eligibleCount,
        associatedCount,
        unavailableOrRevokedCount,
        storageOnlyIneligibleCount,
        evaluatedAt: now.toISOString()
      }
    };
  }
}
