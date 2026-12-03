import { z } from 'zod';

/**
 * ZDEXCLOUD RECORDING OBJECT STORAGE CONFIGURATION FOUNDATION (Phase 24.2)
 *
 * Provider-neutral configuration boundary for private S3-compatible object storage
 * (Cloudflare R2, AWS S3, or other S3-compatible stores).
 *
 * Security & Operational Invariants:
 * - Recording storage defaults to DISABLED (`RECORDING_STORAGE_ENABLED = false`).
 * - Vendor selection remains open until explicitly provisioned and enabled.
 * - Permanent credentials belong strictly on the backend and must NEVER be placed
 *   in Android APK configuration, Flutter assets, or browser scripts.
 * - No object-storage SDK calls (PUT/GET/HEAD/DELETE) or presigning execute in Phase 24.2.
 */

export const RECORDING_STORAGE_PROVIDERS = [
  'UNCONFIGURED',
  'AWS_S3',
  'CLOUDFLARE_R2',
  'S3_COMPATIBLE'
] as const;

export type RecordingStorageProviderConfigValue = (typeof RECORDING_STORAGE_PROVIDERS)[number];

export interface RecordingStorageValidationInput {
  NODE_ENV?: string;
  RECORDING_STORAGE_ENABLED: boolean;
  RECORDING_STORAGE_PROVIDER: RecordingStorageProviderConfigValue;
  RECORDING_STORAGE_BUCKET: string;
  RECORDING_STORAGE_REGION: string;
  RECORDING_STORAGE_ENDPOINT: string;
  RECORDING_STORAGE_ACCESS_KEY_ID: string;
  RECORDING_STORAGE_SECRET_ACCESS_KEY: string;
  RECORDING_STORAGE_FORCE_PATH_STYLE: boolean;
  RECORDING_PRESIGN_PUT_TTL_SEC: number;
  RECORDING_PRESIGN_GET_TTL_SEC: number;
}

export interface RecordingStorageValidationIssue {
  path: Array<keyof RecordingStorageValidationInput | string>;
  message: string;
}

export interface NonSecretRecordingStorageDescriptor {
  enabled: boolean;
  pipelineImplemented: false;
  provider: RecordingStorageProviderConfigValue;
  region: string | null;
  bucketConfigured: boolean;
  endpointHost: string | null;
  forcePathStyle: boolean;
  presignPutTtlSec: number;
  presignGetTtlSec: number;
  credentialsConfigured: boolean;
}

const BUCKET_NAME_REGEX = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const IPV4_REGEX = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const PLACEHOLDER_SECRET_REGEX = /^(?:replace_with_|changeme|example|placeholder|<.*>)/i;

export function parseEnvBooleanDefaultFalse(val: unknown): unknown {
  if (val === undefined || val === null || val === '') return false;
  if (val === true || val === 'true') return true;
  if (val === false || val === 'false') return false;
  return val;
}

export function isStrictRecordingStorageTlsEnv(nodeEnv: string | undefined): boolean {
  return nodeEnv === 'production' || nodeEnv === 'staging';
}

export function isValidRecordingBucketName(bucket: string): boolean {
  const trimmed = bucket.trim();
  if (!BUCKET_NAME_REGEX.test(trimmed)) return false;
  if (trimmed.includes('..')) return false;
  if (IPV4_REGEX.test(trimmed)) return false;
  return true;
}

export function isUsableStorageCredential(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (PLACEHOLDER_SECRET_REGEX.test(trimmed)) return false;
  return true;
}

/**
 * Validates provider-neutral recording object-storage settings.
 * When disabled (the default), configuration remains valid with zero cloud vendor coupling.
 */
export function validateRecordingStorageSettings(
  data: RecordingStorageValidationInput
): RecordingStorageValidationIssue[] {
  const issues: RecordingStorageValidationIssue[] = [];

  if (data.RECORDING_PRESIGN_PUT_TTL_SEC < 60 || data.RECORDING_PRESIGN_PUT_TTL_SEC > 900) {
    issues.push({
      path: ['RECORDING_PRESIGN_PUT_TTL_SEC'],
      message: 'RECORDING_PRESIGN_PUT_TTL_SEC must be between 60 and 900 seconds.'
    });
  }

  if (data.RECORDING_PRESIGN_GET_TTL_SEC < 30 || data.RECORDING_PRESIGN_GET_TTL_SEC > 600) {
    issues.push({
      path: ['RECORDING_PRESIGN_GET_TTL_SEC'],
      message: 'RECORDING_PRESIGN_GET_TTL_SEC must be between 30 and 600 seconds.'
    });
  }

  if (!data.RECORDING_STORAGE_ENABLED) {
    return issues;
  }

  if (data.RECORDING_STORAGE_PROVIDER === 'UNCONFIGURED') {
    issues.push({
      path: ['RECORDING_STORAGE_PROVIDER'],
      message:
        'RECORDING_STORAGE_PROVIDER must be set to AWS_S3, CLOUDFLARE_R2, or S3_COMPATIBLE when RECORDING_STORAGE_ENABLED=true.'
    });
  }

  if (!isValidRecordingBucketName(data.RECORDING_STORAGE_BUCKET)) {
    issues.push({
      path: ['RECORDING_STORAGE_BUCKET'],
      message:
        'RECORDING_STORAGE_BUCKET must be a valid private bucket name (3-63 chars, lowercase alphanumeric, hyphens, or dots) when RECORDING_STORAGE_ENABLED=true.'
    });
  }

  if (!data.RECORDING_STORAGE_REGION || !data.RECORDING_STORAGE_REGION.trim()) {
    issues.push({
      path: ['RECORDING_STORAGE_REGION'],
      message: 'RECORDING_STORAGE_REGION is mandatory when RECORDING_STORAGE_ENABLED=true.'
    });
  }

  const endpointRequired =
    data.RECORDING_STORAGE_PROVIDER === 'CLOUDFLARE_R2' ||
    data.RECORDING_STORAGE_PROVIDER === 'S3_COMPATIBLE';
  const rawEndpoint = (data.RECORDING_STORAGE_ENDPOINT || '').trim();

  if (endpointRequired && !rawEndpoint) {
    issues.push({
      path: ['RECORDING_STORAGE_ENDPOINT'],
      message: `RECORDING_STORAGE_ENDPOINT is mandatory for provider ${data.RECORDING_STORAGE_PROVIDER} when RECORDING_STORAGE_ENABLED=true.`
    });
  }

  if (rawEndpoint) {
    let parsedUrl: URL | null = null;
    try {
      parsedUrl = new URL(rawEndpoint);
    } catch {
      issues.push({
        path: ['RECORDING_STORAGE_ENDPOINT'],
        message: 'RECORDING_STORAGE_ENDPOINT must be a valid URL.'
      });
    }

    if (parsedUrl) {
      if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
        issues.push({
          path: ['RECORDING_STORAGE_ENDPOINT'],
          message: 'RECORDING_STORAGE_ENDPOINT must use https:// (or http:// in non-strict dev/test environments).'
        });
      } else if (
        isStrictRecordingStorageTlsEnv(data.NODE_ENV) &&
        parsedUrl.protocol !== 'https:'
      ) {
        issues.push({
          path: ['RECORDING_STORAGE_ENDPOINT'],
          message: `RECORDING_STORAGE_ENDPOINT must use https:// in ${data.NODE_ENV} environment.`
        });
      }

      if (parsedUrl.username || parsedUrl.password) {
        issues.push({
          path: ['RECORDING_STORAGE_ENDPOINT'],
          message: 'RECORDING_STORAGE_ENDPOINT must not embed inline credentials.'
        });
      }
    }
  }

  if (!isUsableStorageCredential(data.RECORDING_STORAGE_ACCESS_KEY_ID)) {
    issues.push({
      path: ['RECORDING_STORAGE_ACCESS_KEY_ID'],
      message: 'RECORDING_STORAGE_ACCESS_KEY_ID is mandatory when RECORDING_STORAGE_ENABLED=true.'
    });
  }

  if (!isUsableStorageCredential(data.RECORDING_STORAGE_SECRET_ACCESS_KEY)) {
    issues.push({
      path: ['RECORDING_STORAGE_SECRET_ACCESS_KEY'],
      message: 'RECORDING_STORAGE_SECRET_ACCESS_KEY is mandatory when RECORDING_STORAGE_ENABLED=true.'
    });
  }

  return issues;
}

export const recordingStorageEnvFields = {
  RECORDING_STORAGE_ENABLED: z.preprocess(
    parseEnvBooleanDefaultFalse,
    z.boolean()
  ).default(false),
  RECORDING_STORAGE_PROVIDER: z
    .enum(RECORDING_STORAGE_PROVIDERS)
    .default('UNCONFIGURED'),
  RECORDING_STORAGE_BUCKET: z.string().trim().default(''),
  RECORDING_STORAGE_REGION: z.string().trim().default(''),
  RECORDING_STORAGE_ENDPOINT: z.string().trim().default(''),
  RECORDING_STORAGE_ACCESS_KEY_ID: z.string().trim().default(''),
  RECORDING_STORAGE_SECRET_ACCESS_KEY: z.string().trim().default(''),
  RECORDING_STORAGE_FORCE_PATH_STYLE: z.preprocess(
    parseEnvBooleanDefaultFalse,
    z.boolean()
  ).default(false),
  RECORDING_PRESIGN_PUT_TTL_SEC: z.coerce.number().int().min(60).max(900).default(300),
  RECORDING_PRESIGN_GET_TTL_SEC: z.coerce.number().int().min(30).max(600).default(120)
};

/**
 * Builds a strictly sanitized descriptor safe for operational telemetry and health inspection.
 * Never returns access keys, secret keys, bucket object paths, or signed URLs.
 */
export function getNonSecretRecordingStorageDescriptor(
  data: RecordingStorageValidationInput
): NonSecretRecordingStorageDescriptor {
  let endpointHost: string | null = null;
  if (data.RECORDING_STORAGE_ENDPOINT) {
    try {
      endpointHost = new URL(data.RECORDING_STORAGE_ENDPOINT).host || null;
    } catch {
      endpointHost = null;
    }
  }

  return {
    enabled: Boolean(data.RECORDING_STORAGE_ENABLED),
    pipelineImplemented: false,
    provider: data.RECORDING_STORAGE_PROVIDER,
    region: data.RECORDING_STORAGE_REGION ? data.RECORDING_STORAGE_REGION : null,
    bucketConfigured: Boolean(data.RECORDING_STORAGE_BUCKET),
    endpointHost,
    forcePathStyle: Boolean(data.RECORDING_STORAGE_FORCE_PATH_STYLE),
    presignPutTtlSec: data.RECORDING_PRESIGN_PUT_TTL_SEC,
    presignGetTtlSec: data.RECORDING_PRESIGN_GET_TTL_SEC,
    credentialsConfigured: Boolean(
      isUsableStorageCredential(data.RECORDING_STORAGE_ACCESS_KEY_ID) &&
        isUsableStorageCredential(data.RECORDING_STORAGE_SECRET_ACCESS_KEY)
    )
  };
}
