import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  recordingStorageEnvFields,
  validateRecordingStorageSettings
} from './recording_storage_config.js';

// Load .env file into process.env if present
const envPath = path.resolve(process.cwd(), '.env');
if (fs.existsSync(envPath)) {
  const envConfig = fs.readFileSync(envPath, 'utf8');
  envConfig.split('\n').forEach(line => {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('#') && trimmed.includes('=')) {
      const [key, ...values] = trimmed.split('=');
      let val = values.join('=').trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && val && !process.env[key.trim()]) {
        process.env[key.trim()] = val;
      }
    }
  });
}

const domainRegex = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export function isCameraSignalingStrictTlsEnv(nodeEnv: string | undefined): boolean {
  return nodeEnv === 'production' || nodeEnv === 'staging';
}

export function resolveCameraSignalingRequireTls(
  nodeEnv: string | undefined,
  explicitSetting?: boolean
): boolean {
  if (isCameraSignalingStrictTlsEnv(nodeEnv)) {
    return true;
  }
  return explicitSetting ?? false;
}

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test', 'staging']).default('development'),
  PORT: z.coerce.number().default(4000),
  HOST: z.string().default('0.0.0.0'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL environment variable is required'),
  // Dedicated Read-Only Diagnostic Database URL for SQL Runner (Phase 15.1-R1)
  ZDEX_SQL_DIAGNOSTIC_DATABASE_URL: z.string().optional().default(''),
  // Dedicated Controlled-Write Database URL for SQL Runner (Phase 15.6)
  ZDEX_SQL_CONTROLLED_WRITE_DATABASE_URL: z.string().optional().default(''),
  CONTROLLED_WRITE_DATABASE_URL: z.string().optional().default(''),
  // Dedicated Controlled-Destructive Database URL for SQL Runner (Phase 15.7)
  ZDEX_SQL_CONTROLLED_DESTRUCTIVE_DATABASE_URL: z.string().optional().default(''),
  CONTROLLED_DESTRUCTIVE_DATABASE_URL: z.string().optional().default(''),
  CORS_ORIGIN: z.string().default('http://localhost:3000,http://localhost:8080,https://zdexcloud.com,https://www.zdexcloud.com,https://app.zdexcloud.com,https://api.zdexcloud.com,https://gateway.zdexcloud.com'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  API_BASE_URL: z.string().default('http://localhost:4000/api/v1'),
  FRONTEND_URL: z.string().default('https://zdexcloud.com'),

  // Configurable Trusted Proxy Strategy for Fastify (Phase 13.6)
  // Supports: comma-separated IP/CIDRs, 'loopback', 'linklocal', 'uniquelocal', or boolean string 'true'/'false'
  TRUST_PROXY: z.string().default('loopback,linklocal,uniquelocal'),

  // Configurable Base Domain (Default: zdexcloud.com)
  REMOTENODE_BASE_DOMAIN: z
    .string()
    .default('zdexcloud.com')
    .refine(
      (val) => !val.includes('://') && !val.includes('/') && !val.includes(' ') && domainRegex.test(val),
      {
        message:
          'REMOTENODE_BASE_DOMAIN must be a valid domain name without protocol prefix (http/https), path, or trailing slash'
      }
    ),

  // Configurable Gateway Domain for Remote Node Subdomains (*.gateway.zdexcloud.com)
  REMOTENODE_GATEWAY_DOMAIN: z
    .string()
    .default('gateway.zdexcloud.com')
    .refine(
      (val) => !val.includes('://') && !val.includes('/') && !val.includes(' ') && domainRegex.test(val),
      {
        message:
          'REMOTENODE_GATEWAY_DOMAIN must be a valid domain name without protocol prefix (http/https), path, or trailing slash'
      }
    ),

  // Brevo & SMTP Email Configuration Schema Parameters
  BREVO_API_KEY: z.string().default(''),
  BREVO_WEBHOOK_SECRET: z.string().default(''),
  BREVO_WEBHOOK_ENABLED: z.preprocess(
    (val) => (val === undefined ? true : val === 'true' || val === true),
    z.boolean()
  ).default(true),
  SMTP_HOST: z.string().default('smtp-relay.brevo.com'),
  SMTP_PORT: z.coerce.number().default(587),
  SMTP_USERNAME: z.string().default(''),
  SMTP_PASSWORD: z.string().default(''),
  SMTP_FROM_EMAIL: z.string().default('noreply@zdexcloud.com'),
  SMTP_FROM_NAME: z.string().default('ZdexCloud Personal Cloud'),

  // OTP Expiry and Brute-force Limit Parameters
  EMAIL_VERIFICATION_OTP_EXPIRY_SECONDS: z.coerce.number().default(600),
  PASSWORD_RESET_OTP_EXPIRY_SECONDS: z.coerce.number().default(600),
  OTP_MAX_ATTEMPTS: z.coerce.number().default(5),
  OTP_RESEND_COOLDOWN_SECONDS: z.coerce.number().default(60),

  // Firebase Cloud Messaging (FCM) Android Push Configuration
  FCM_PROJECT_ID: z.string().default(''),
  FCM_CLIENT_EMAIL: z.string().default(''),
  FCM_PRIVATE_KEY: z.string().default(''),

  // Notification Background Worker & Retention System Configuration
  NOTIFICATION_WORKER_ENABLED: z.preprocess(
    (val) => (val === undefined ? true : val === 'true' || val === true),
    z.boolean()
  ).default(true),
  NOTIFICATION_WORKER_POLL_INTERVAL_MS: z.coerce.number().default(5000),
  NOTIFICATION_WORKER_BATCH_SIZE: z.coerce.number().default(20),
  NOTIFICATION_WORKER_LEASE_MS: z.coerce.number().default(300000),
  NOTIFICATION_WORKER_SHUTDOWN_TIMEOUT_MS: z.coerce.number().default(10000),
  NOTIFICATION_RETENTION_DAYS: z.coerce.number().default(90),
  NOTIFICATION_DELIVERY_RETENTION_DAYS: z.coerce.number().default(30),
  NOTIFICATION_CLEANUP_INTERVAL_MS: z.coerce.number().default(86400000),
  NOTIFICATION_RATE_LIMIT_WINDOW_MS: z.coerce.number().default(60000),
  NOTIFICATION_RATE_LIMIT_MAX_EVENTS: z.coerce.number().default(10),

  // Notification Delivery Hardening & Reliability Controls (Track 4 - Batch NT-1.6)
  NOTIFICATION_PROVIDER_FAILURE_THRESHOLD: z.coerce.number().default(5),
  NOTIFICATION_PROVIDER_COOLDOWN_MS: z.coerce.number().default(60000),
  NOTIFICATION_PROVIDER_HALF_OPEN_MAX_PROBES: z.coerce.number().default(1),

  NOTIFICATION_RATE_LIMIT_USER_PER_MINUTE: z.coerce.number().default(30),
  NOTIFICATION_RATE_LIMIT_DEVICE_PER_MINUTE: z.coerce.number().default(20),
  NOTIFICATION_RATE_LIMIT_TYPE_PER_MINUTE: z.coerce.number().default(15),
  NOTIFICATION_RATE_LIMIT_PROVIDER_PER_MINUTE: z.coerce.number().default(60),
  NOTIFICATION_RATE_LIMIT_GLOBAL_PER_MINUTE: z.coerce.number().default(300),

  // Razorpay Payment Gateway & Webhook Configuration (Phase 3 - ZC-BILLING-3.2)
  RAZORPAY_KEY_ID: z.string().default(''),
  RAZORPAY_KEY_SECRET: z.string().default(''),
  RAZORPAY_WEBHOOK_SECRET: z.string().default(''),
  RAZORPAY_BASE_URL: z.string().default('https://api.razorpay.com/v1'),
  RAZORPAY_REQUEST_TIMEOUT_MS: z.coerce.number().default(10000),

  // Merchant Tax / Legal Entity Configuration (Phase 6.5 & Phase 8.3)
  MERCHANT_GSTIN: z.string().nullable().optional().default(null),
  SELLER_LEGAL_NAME: z.string().nullable().optional().default(null),
  SELLER_TRADE_NAME: z.string().nullable().optional().default(null),
  SELLER_ADDRESS_LINE1: z.string().nullable().optional().default(null),
  SELLER_ADDRESS_LINE2: z.string().nullable().optional().default(null),
  SELLER_CITY: z.string().nullable().optional().default(null),
  SELLER_STATE: z.string().nullable().optional().default(null),
  SELLER_STATE_CODE: z.string().nullable().optional().default(null),
  SELLER_POSTAL_CODE: z.string().nullable().optional().default(null),
  SELLER_COUNTRY: z.string().default('IN'),
  SELLER_SUPPORT_EMAIL: z.string().default('support@zdexcloud.com'),
  SELLER_GSTIN: z.string().nullable().optional().default(null),
  APPROVED_SAC_CODE: z.string().nullable().optional().default(null),
  INVOICE_SERIES_PREFIX: z.string().default('ZCI'),
  STATUTORY_INVOICING_ENABLED: z.preprocess(
    (val) => (val === 'true' || val === true),
    z.boolean()
  ).default(false),
  EXPORT_INVOICING_APPROVED: z.preprocess(
    (val) => (val === 'true' || val === true),
    z.boolean()
  ).default(false),
  EXPORT_LUT_ARN: z.string().nullable().optional().default(null),

  // Invoice Availability Notification Dispatch Mode & Outbox Worker Configuration (Phase 8.4 Batch E.4)
  INVOICE_NOTIFICATION_DISPATCH_MODE: z.enum([
    'LEGACY_DIRECT',
    'DUAL_WRITE_LEGACY_DISPATCH',
    'OUTBOX_WORKER'
  ]).default('LEGACY_DIRECT'),
  INVOICE_OUTBOX_WORKER_ENABLED: z.preprocess(
    (val) => (val === 'true' || val === true),
    z.boolean()
  ).default(false),
  INVOICE_OUTBOX_WORKER_POLL_INTERVAL_MS: z.coerce.number().min(1000).max(60000).default(5000),
  INVOICE_OUTBOX_WORKER_BATCH_SIZE: z.coerce.number().min(1).max(100).default(10),
  INVOICE_OUTBOX_WORKER_LEASE_MS: z.coerce.number().min(30000).max(900000).default(300000),

  // Email Webhook Staging Inbox Reconciliation Worker Configuration (Phase 8.4 Batch E.5)
  EMAIL_WEBHOOK_RECONCILIATION_WORKER_ENABLED: z.preprocess(
    (val) => (val === 'true' || val === true),
    z.boolean()
  ).default(false),
  EMAIL_WEBHOOK_RECONCILIATION_POLL_INTERVAL_MS: z.coerce.number().min(1000).max(60000).default(10000),
  EMAIL_WEBHOOK_RECONCILIATION_BATCH_SIZE: z.coerce.number().min(1).max(100).default(25),
  EMAIL_WEBHOOK_RECONCILIATION_LEASE_MS: z.coerce.number().min(30000).max(900000).default(300000),

  // Observability & Error Center Retention Configuration (Phase 12.8)
  ERROR_CLEANUP_ENABLED: z.preprocess(
    (val) => (val === undefined ? true : val === 'true' || val === true),
    z.boolean()
  ).default(true),
  ERROR_CLEANUP_DRY_RUN: z.preprocess(
    (val) => (val === undefined ? false : val === 'true' || val === true),
    z.boolean()
  ).default(false),
  ERROR_OCCURRENCE_RETENTION_DAYS: z.coerce.number().min(1).max(365).default(30),
  ERROR_RESOLVED_INCIDENT_RETENTION_DAYS: z.coerce.number().min(7).max(730).default(90),
  ERROR_MUTED_INCIDENT_RETENTION_DAYS: z.coerce.number().min(7).max(730).default(90),
  ERROR_CLEANUP_BATCH_SIZE: z.coerce.number().min(10).max(1000).default(100),
  ERROR_CLEANUP_INTERVAL_MINUTES: z.coerce.number().min(5).max(10080).default(1440),

  // Email Tracking Retention & Cleanup Configuration (Phase 13.13)
  EMAIL_TRACKING_RETENTION_ENABLED: z.preprocess(
    (val) => (val === undefined ? true : val === 'true' || val === true),
    z.boolean()
  ).default(true),
  EMAIL_TRACKING_RETENTION_DAYS: z.coerce.number().min(7).max(730).default(90),
  EMAIL_TRACKING_CLEANUP_BATCH_SIZE: z.coerce.number().min(10).max(1000).default(100),
  EMAIL_TRACKING_CLEANUP_INTERVAL_MINUTES: z.coerce.number().min(5).max(10080).default(1440),
  // Camera Lifecycle & Stale Heartbeat Reconciliation Configuration (Phase 20.4 & 20.4.1)
  CAMERA_HEARTBEAT_TIMEOUT_MS: z.coerce.number().int().min(10000).max(3600000).default(90000),
  CAMERA_CONNECTING_TIMEOUT_MS: z.coerce.number().int().min(15000).max(3600000).default(120000),
  CAMERA_RECONNECT_GRACE_MS: z.coerce.number().int().min(30000).max(3600000).default(180000),
  CAMERA_RECONCILIATION_BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(100),
  CAMERA_RECONCILIATION_ENABLED: z.preprocess(
    (val) => {
      if (val === undefined || val === '') return true;
      if (val === true || val === 'true') return true;
      if (val === false || val === 'false') return false;
      return val;
    },
    z.boolean()
  ).default(true),
  CAMERA_RECONCILIATION_INTERVAL_MS: z.coerce.number().int().min(5000).max(3600000).default(30000),
  CAMERA_RECONCILIATION_INITIAL_DELAY_MS: z.coerce.number().int().min(0).max(300000).default(5000),
  CAMERA_SIGNALING_PATH: z.string().trim().min(1).default('/ws/camera-signaling'),
  CAMERA_SIGNALING_MAX_PAYLOAD_BYTES: z.coerce.number().int().min(4096).max(262144).default(65536),
  CAMERA_SIGNALING_AUTH_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(10000),
  CAMERA_SIGNALING_RATE_LIMIT_PER_MIN: z.coerce.number().int().min(10).max(10000).default(240),
  CAMERA_SIGNALING_MAX_VIEWERS_PER_CAMERA: z.coerce.number().int().min(1).max(100).default(5),
  CAMERA_SIGNALING_REAPER_INTERVAL_MS: z.coerce.number().int().min(1000).max(300000).default(30000),
  CAMERA_SIGNALING_HEARTBEAT_TIMEOUT_MS: z.coerce.number().int().min(5000).max(300000).default(25000),
  CAMERA_SIGNALING_ALLOWED_ORIGINS: z.string().optional().default(''),
  CAMERA_SIGNALING_REQUIRE_TLS: z.preprocess(
    (val) => {
      if (val === undefined) return undefined;
      if (typeof val === 'string') {
        const trimmed = val.trim().toLowerCase();
        if (trimmed === '') return undefined;
        if (trimmed === 'true') return true;
        if (trimmed === 'false') return false;
      }
      return val;
    },
    z.boolean().optional()
  ),
  CAMERA_RECONCILIATION_RUN_ON_STARTUP: z.preprocess(
    (val) => {
      if (val === undefined || val === '') return true;
      if (val === true || val === 'true') return true;
      if (val === false || val === 'false') return false;
      return val;
    },
    z.boolean()
  ).default(true),
  // WebRTC STUN / TURN (Coturn) Infrastructure Configuration (Phase 22.3)
  TURN_ENABLED: z.preprocess(
    (val) => {
      if (val === undefined || val === '') return false;
      if (val === true || val === 'true') return true;
      if (val === false || val === 'false') return false;
      return val;
    },
    z.boolean()
  ).default(false),
  TURN_SHARED_SECRET: z.string().default(''),
  TURN_REALM: z.string().trim().default(''),
  TURN_PUBLIC_HOSTS: z.string().trim().default(''),
  TURN_UDP_PORT: z.coerce.number().int().min(1).max(65535).default(3478),
  TURN_TCP_PORT: z.coerce.number().int().min(1).max(65535).default(3478),
  TURN_TLS_ENABLED: z.preprocess(
    (val) => {
      if (val === undefined || val === '') return false;
      if (val === true || val === 'true') return true;
      if (val === false || val === 'false') return false;
      return val;
    },
    z.boolean()
  ).default(false),
  TURN_TLS_HOST: z.string().trim().default(''),
  TURN_TLS_PORT: z.coerce.number().int().min(1).max(65535).default(5349),
  TURN_TLS_CERT_CONFIGURED: z.preprocess(
    (val) => {
      if (val === undefined || val === '') return false;
      if (val === true || val === 'true') return true;
      if (val === false || val === 'false') return false;
      return val;
    },
    z.boolean()
  ).default(false),
  TURN_RELAY_MIN_PORT: z.coerce.number().int().min(1024).max(65535).default(49152),
  TURN_RELAY_MAX_PORT: z.coerce.number().int().min(1024).max(65535).default(65535),
  TURN_CREDENTIAL_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(600),
  ...recordingStorageEnvFields,
  EMAIL_TRACKING_CLEANUP_DRY_RUN: z.preprocess(
    (val) => (val === undefined ? false : val === 'true' || val === true),
    z.boolean()
  ).default(false)
}).superRefine((val, ctx) => {
  if (isCameraSignalingStrictTlsEnv(val.NODE_ENV) && val.CAMERA_SIGNALING_REQUIRE_TLS === false) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['CAMERA_SIGNALING_REQUIRE_TLS'],
      message: `Disabling CAMERA_SIGNALING_REQUIRE_TLS in ${val.NODE_ENV} is forbidden; wss:// is mandatory.`
    });
  }
  if (val.TURN_RELAY_MIN_PORT >= val.TURN_RELAY_MAX_PORT) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['TURN_RELAY_MIN_PORT'],
      message: 'TURN_RELAY_MIN_PORT must be strictly less than TURN_RELAY_MAX_PORT.'
    });
  }
  if (val.TURN_ENABLED && isCameraSignalingStrictTlsEnv(val.NODE_ENV)) {
    if (!val.TURN_SHARED_SECRET || val.TURN_SHARED_SECRET.trim().length < 32) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['TURN_SHARED_SECRET'],
        message: `TURN_SHARED_SECRET (minimum 32 chars) is mandatory when TURN_ENABLED=true in ${val.NODE_ENV}.`
      });
    }
    if (!val.TURN_REALM || !val.TURN_REALM.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['TURN_REALM'],
        message: `TURN_REALM is mandatory when TURN_ENABLED=true in ${val.NODE_ENV}.`
      });
    }
    if (!val.TURN_PUBLIC_HOSTS || !val.TURN_PUBLIC_HOSTS.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['TURN_PUBLIC_HOSTS'],
        message: `TURN_PUBLIC_HOSTS is mandatory when TURN_ENABLED=true in ${val.NODE_ENV}.`
      });
    }
  }

  for (const issue of validateRecordingStorageSettings(val)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: issue.path as Array<string | number>,
      message: issue.message
    });
  }
});

function loadConfig() {
  const result = envSchema.safeParse(process.env);

  if (!result.success) {
    const formattedErrors = result.error.errors.map(err => `  - ${err.path.join('.')}: ${err.message}`).join('\n');
    console.error('\n❌ FATAL: Environment Configuration Error:\n' + formattedErrors + '\n');
    process.exit(1);
  }

  return result.data;
}

export const config = loadConfig();
export type Config = z.infer<typeof envSchema>;
