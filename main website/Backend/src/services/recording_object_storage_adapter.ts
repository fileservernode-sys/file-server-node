/**
 * ZDEXCLOUD — RECORDING OBJECT STORAGE ADAPTER (Phase 24.4)
 *
 * Provider-neutral S3-compatible object storage adapter implementing:
 * - Fail-closed readiness validation against Phase 24.2 storage configuration
 * - Canonical tenant-scoped opaque object key generation & path traversal protection
 * - SSRF-hardened endpoint validation and DNS-to-socket pinning (via ssrf_guard.ts)
 * - Short-lived AWS Signature Version 4 (AWS4-HMAC-SHA256) single-PUT presigning
 * - Independent HEAD Object verification with strict integrity & encryption checks
 * - Server-side DELETE Object and prefix listing for orphan upload reconciliation
 *
 * Architectural Note:
 * `package.json` uses zero external cloud HTTP SDKs; this adapter uses native
 * Node 20 `node:crypto` + `safeExternalFetch` behind an injectable interface so
 * provider behavior is testable without live buckets and safe against SSRF/leakage.
 */

import crypto from 'node:crypto';
import {
  RecordingEncryptionMode,
  RecordingStorageProvider
} from '@prisma/client';
import { config } from '../config/env.js';
import {
  isStrictRecordingStorageTlsEnv,
  isValidRecordingBucketName,
  validateRecordingStorageSettings,
  type RecordingStorageProviderConfigValue,
  type RecordingStorageValidationInput
} from '../config/recording_storage_config.js';
import {
  AppError,
  ConflictError,
  ValidationError
} from '../errors/app-error.js';
import {
  SsrfError,
  safeExternalFetch,
  validateExternalUrl,
  type SafeFetchOptions,
  type SsrfValidationOptions
} from '../utils/ssrf_guard.js';

export const EMPTY_PAYLOAD_SHA256_HEX =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

export const MIN_PRESIGN_PUT_TTL_SEC = 60;
export const MAX_PRESIGN_PUT_TTL_SEC = 900;
export const MAX_RECORDING_SEGMENT_BYTES = 64 * 1024 * 1024; // 64 MiB hard bound per segment

const SAFE_PATH_SEGMENT_REGEX = /^[a-zA-Z0-9_-]{4,64}$/;
const CANONICAL_OBJECT_KEY_REGEX =
  /^tenants\/[a-f0-9]{16}\/cameras\/[a-zA-Z0-9_-]{4,64}\/sessions\/[a-zA-Z0-9_-]{4,64}\/segments\/seg_\d{6}_[a-f0-9]{16}\.mp4$/;
const TENANT_OBJECT_KEY_PREFIX = 'tenants/';

export interface PresignedPutRequest {
  objectKey: string;
  contentType: 'video/mp4';
  contentLengthBytes: bigint;
  sha256Base64: string;
  contentMd5Base64?: string;
  ttlSeconds?: number;
}

export interface PresignedPutGrant {
  storageProvider: RecordingStorageProvider;
  region: string;
  bucketName: string;
  objectKey: string;
  encryptionMode: RecordingEncryptionMode;
  uploadUrl: string;
  method: 'PUT';
  requiredHeaders: Record<string, string>;
  expiresAt: Date;
  expiresInSeconds: number;
}

export interface HeadObjectMetadata {
  exists: boolean;
  statusCode: number;
  contentLength: bigint | null;
  etag: string | null;
  checksumSha256Base64: string | null;
  serverSideEncryption: string | null;
  kmsKeyId: string | null;
  versionId: string | null;
  contentType: string | null;
  aclPublicHeaderPresent: boolean;
}

export interface ListedStorageObjectItem {
  objectKey: string;
  sizeBytes: bigint;
  lastModified: Date;
  etag: string | null;
}

export interface ListObjectsResult {
  items: ListedStorageObjectItem[];
  isTruncated: boolean;
  nextContinuationToken: string | null;
}

export interface DeleteObjectResult {
  deleted: boolean;
  alreadyAbsent: boolean;
}

export type SafeHttpExecutor = typeof safeExternalFetch;

export interface RecordingObjectStorageAdapter {
  readonly provider: RecordingStorageProvider;
  readonly region: string;
  readonly bucketName: string;
  readonly defaultEncryptionMode: RecordingEncryptionMode;

  isEnabled(): boolean;
  generatePresignedPut(req: PresignedPutRequest, now?: Date): PresignedPutGrant;
  headObject(objectKey: string, now?: Date): Promise<HeadObjectMetadata>;
  deleteObject(objectKey: string, now?: Date): Promise<DeleteObjectResult>;
  listObjectsByPrefix(params: {
    prefix: string;
    continuationToken?: string;
    maxKeys?: number;
    now?: Date;
  }): Promise<ListObjectsResult>;
}

export interface VerifiedHeadIntegrityResult {
  verified: boolean;
  integrityMethod: 'SHA256_HEADER' | 'MD5_ETAG_FALLBACK';
  verifiedBytes: bigint;
  verifiedChecksumSha256Base64: string | null;
  normalizedEtag: string | null;
  encryptionMode: RecordingEncryptionMode;
}

export function encodeRfc3986(input: string): string {
  return encodeURIComponent(input).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

export function encodeS3ObjectKeyPath(objectKey: string): string {
  return objectKey
    .split('/')
    .map((part) => encodeRfc3986(part))
    .join('/');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  const compact = iso.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return {
    amzDate: compact,
    dateStamp: compact.slice(0, 8)
  };
}

function deriveSigningKey(
  secretAccessKey: string,
  dateStamp: string,
  region: string,
  service = 's3'
): Buffer {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, 'aws4_request');
}

function assertSafePathToken(value: string, label: string): string {
  const trimmed = String(value || '').trim();
  if (!SAFE_PATH_SEGMENT_REGEX.test(trimmed)) {
    throw new ValidationError(
      `Invalid ${label} for storage object key generation.`,
      'INVALID_OBJECT_KEY_COMPONENT'
    );
  }
  return trimmed;
}

/**
 * Generates an opaque, tenant-scoped server-side object key.
 * Clients cannot supply or override any segment of the path.
 */
export function buildTenantRecordingObjectKey(params: {
  userId: string;
  cameraId: string;
  recordingSessionId: string;
  sequenceNumber: number;
  randomEntropyHex?: string;
}): string {
  const userId = String(params.userId || '').trim();
  if (!userId) {
    throw new ValidationError('userId is required to derive recording object key.');
  }
  if (!Number.isInteger(params.sequenceNumber) || params.sequenceNumber < 1 || params.sequenceNumber > 999999) {
    throw new ValidationError('sequenceNumber must be an integer between 1 and 999999.');
  }

  const tenantHash = crypto.createHash('sha256').update(userId, 'utf8').digest('hex').slice(0, 16);
  const cameraToken = assertSafePathToken(params.cameraId, 'cameraId');
  const sessionToken = assertSafePathToken(params.recordingSessionId, 'recordingSessionId');
  const seqPadded = String(params.sequenceNumber).padStart(6, '0');
  const entropy =
    params.randomEntropyHex && /^[a-f0-9]{16}$/.test(params.randomEntropyHex)
      ? params.randomEntropyHex
      : crypto.randomBytes(8).toString('hex');

  const objectKey = `tenants/${tenantHash}/cameras/${cameraToken}/sessions/${sessionToken}/segments/seg_${seqPadded}_${entropy}.mp4`;
  return assertValidStoredObjectKey(objectKey);
}

/**
 * Enforces strict invariant format on every stored objectKey prior to signing or HTTP execution.
 */
export function assertValidStoredObjectKey(objectKey: string): string {
  const normalized = String(objectKey || '').trim();
  if (
    !normalized ||
    normalized.includes('..') ||
    normalized.includes('\\') ||
    normalized.includes('?') ||
    normalized.includes('#') ||
    normalized.startsWith('/') ||
    /[\x00-\x1f\x7f]/.test(normalized) ||
    !CANONICAL_OBJECT_KEY_REGEX.test(normalized)
  ) {
    throw new ValidationError(
      'Invalid or potentially unsafe recording object key.',
      'INVALID_RECORDING_OBJECT_KEY'
    );
  }
  return normalized;
}

export function assertValidPrefix(prefix: string): string {
  const normalized = String(prefix || '').trim();
  if (
    !normalized.startsWith(TENANT_OBJECT_KEY_PREFIX) ||
    normalized.includes('..') ||
    normalized.includes('\\') ||
    normalized.includes('?') ||
    normalized.includes('#') ||
    /[\x00-\x1f\x7f]/.test(normalized)
  ) {
    throw new ValidationError('Invalid object listing prefix.', 'INVALID_RECORDING_PREFIX');
  }
  return normalized;
}

export function mapStorageProviderToEnum(
  provider: RecordingStorageProviderConfigValue
): RecordingStorageProvider {
  switch (provider) {
    case 'AWS_S3':
      return RecordingStorageProvider.AWS_S3;
    case 'CLOUDFLARE_R2':
      return RecordingStorageProvider.CLOUDFLARE_R2;
    case 'S3_COMPATIBLE':
      return RecordingStorageProvider.S3_COMPATIBLE;
    default:
      return RecordingStorageProvider.UNCONFIGURED;
  }
}

export function buildRecordingSsrfOptions(
  nodeEnv: string | undefined,
  endpointUrl: URL,
  allowPrivateLoopbackForTests = false
): SsrfValidationOptions {
  const strictTls = isStrictRecordingStorageTlsEnv(nodeEnv);
  const parsedPort = endpointUrl.port
    ? parseInt(endpointUrl.port, 10)
    : endpointUrl.protocol === 'https:'
      ? 443
      : 80;

  if (strictTls) {
    return {
      allowedProtocols: ['https:'],
      allowedPorts: [443],
      allowPrivateForLocalDev: false
    };
  }

  const isLoopback =
    endpointUrl.hostname === '127.0.0.1' ||
    endpointUrl.hostname === 'localhost' ||
    endpointUrl.hostname === '::1' ||
    endpointUrl.hostname === '[::1]';

  if (allowPrivateLoopbackForTests && nodeEnv === 'test' && isLoopback) {
    return {
      allowedProtocols: ['https:', 'http:'],
      allowedPorts: [parsedPort],
      allowPrivateForLocalDev: true
    };
  }

  return {
    allowedProtocols: endpointUrl.protocol === 'http:' ? ['https:', 'http:'] : ['https:'],
    allowedPorts: Number.isFinite(parsedPort) ? [parsedPort] : [443],
    allowPrivateForLocalDev: false
  };
}

/**
 * Resolves and SSRF-validates the configured provider endpoint.
 * Rejects loopback, RFC1918 private IPs, CGNAT, link-local, metadata endpoints,
 * embedded credentials, and non-HTTPS endpoints in production/staging.
 */
export function resolveAndValidateRecordingEndpoint(
  cfg: RecordingStorageValidationInput,
  options?: { allowLoopbackInTestEnv?: boolean }
): {
  baseEndpointUrl: URL;
  usePathStyle: boolean;
  ssrfOptions: SsrfValidationOptions;
} {
  let rawEndpoint = (cfg.RECORDING_STORAGE_ENDPOINT || '').trim();
  if (!rawEndpoint) {
    if (cfg.RECORDING_STORAGE_PROVIDER === 'AWS_S3') {
      const region = (cfg.RECORDING_STORAGE_REGION || '').trim();
      if (!region) {
        throw new AppError(
          'Recording storage region is missing.',
          503,
          'RECORDING_STORAGE_MISCONFIGURED'
        );
      }
      rawEndpoint = `https://s3.${region}.amazonaws.com`;
    } else {
      throw new AppError(
        'Recording storage endpoint URL is missing.',
        503,
        'RECORDING_STORAGE_MISCONFIGURED'
      );
    }
  }

  let preParsed: URL;
  try {
    preParsed = new URL(rawEndpoint);
  } catch {
    throw new AppError(
      'Recording storage endpoint URL is malformed.',
      503,
      'RECORDING_STORAGE_MISCONFIGURED'
    );
  }

  if (preParsed.pathname && preParsed.pathname !== '/' && preParsed.pathname !== '') {
    throw new AppError(
      'Recording storage endpoint must not specify a non-root base path.',
      503,
      'RECORDING_STORAGE_MISCONFIGURED'
    );
  }

  const ssrfOptions = buildRecordingSsrfOptions(
    cfg.NODE_ENV,
    preParsed,
    Boolean(options?.allowLoopbackInTestEnv)
  );

  let validatedUrl: URL;
  try {
    validatedUrl = validateExternalUrl(rawEndpoint, ssrfOptions);
  } catch (err) {
    if (err instanceof SsrfError) {
      throw new AppError(
        `Recording storage endpoint rejected by SSRF policy (${err.code}).`,
        503,
        'RECORDING_STORAGE_ENDPOINT_BLOCKED'
      );
    }
    throw err;
  }

  // Cloudflare R2 wildcard cert (`*.r2.cloudflarestorage.com`) covers 1 subdomain label,
  // so path-style prevents TLS SAN mismatch on `<bucket>.<acct>.r2.cloudflarestorage.com`.
  const isDefaultR2Host = validatedUrl.hostname.toLowerCase().endsWith('.r2.cloudflarestorage.com');
  const usePathStyle =
    Boolean(cfg.RECORDING_STORAGE_FORCE_PATH_STYLE) ||
    isDefaultR2Host ||
    cfg.RECORDING_STORAGE_PROVIDER === 'S3_COMPATIBLE';

  return {
    baseEndpointUrl: validatedUrl,
    usePathStyle,
    ssrfOptions
  };
}

function buildCanonicalQueryString(params: Array<[string, string]>): string {
  return [...params]
    .sort((a, b) => {
      if (a[0] === b[0]) return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
      return a[0] < b[0] ? -1 : 1;
    })
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&');
}

function normalizeS3Etag(raw: string | null): string | null {
  if (!raw) return null;
  const stripped = raw.trim().replace(/^W\//i, '').replace(/^"+|"+$/g, '');
  return stripped || null;
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function parseListObjectsV2Xml(xmlText: string): ListObjectsResult {
  const items: ListedStorageObjectItem[] = [];
  const contentsRegex = /<Contents>([\s\S]*?)<\/Contents>/g;
  let match: RegExpExecArray | null;

  while ((match = contentsRegex.exec(xmlText)) !== null) {
    const block = match[1];
    const keyMatch = /<Key>([\s\S]*?)<\/Key>/.exec(block);
    const sizeMatch = /<Size>(\d+)<\/Size>/.exec(block);
    const lastModMatch = /<LastModified>([\s\S]*?)<\/LastModified>/.exec(block);
    const etagMatch = /<ETag>([\s\S]*?)<\/ETag>/.exec(block);

    if (!keyMatch || !sizeMatch || !lastModMatch) continue;

    const objectKey = decodeXmlEntities(keyMatch[1].trim());
    const lastModified = new Date(lastModMatch[1].trim());
    if (Number.isNaN(lastModified.getTime())) continue;

    items.push({
      objectKey,
      sizeBytes: BigInt(sizeMatch[1]),
      lastModified,
      etag: etagMatch ? normalizeS3Etag(decodeXmlEntities(etagMatch[1])) : null
    });
  }

  const truncatedMatch = /<IsTruncated>(true|false)<\/IsTruncated>/i.exec(xmlText);
  const nextTokenMatch = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xmlText);

  return {
    items,
    isTruncated: truncatedMatch?.[1]?.toLowerCase() === 'true',
    nextContinuationToken: nextTokenMatch ? decodeXmlEntities(nextTokenMatch[1].trim()) : null
  };
}

/**
 * Verifies independent HEAD Object metadata before committing storage state or quota.
 * Fail-closed against missing objects, length mismatches, unexpected public ACL headers,
 * mismatched SHA-256 checksums, multipart/KMS opaque ETags without SHA-256 verification.
 */
export function verifyHeadObjectIntegrity(
  head: HeadObjectMetadata,
  expected: {
    storageProvider: RecordingStorageProvider;
    expectedSizeBytes: bigint;
    expectedSha256Base64: string;
    expectedMd5Hex?: string | null;
    expectedEncryptionMode?: RecordingEncryptionMode;
  }
): VerifiedHeadIntegrityResult {
  if (!head.exists || head.statusCode !== 200) {
    throw new ConflictError(
      'Uploaded object could not be verified in cloud storage.',
      'OBJECT_NOT_FOUND'
    );
  }

  if (head.aclPublicHeaderPresent) {
    throw new ConflictError(
      'Uploaded object violates private object ACL policy.',
      'OBJECT_ACL_VIOLATION'
    );
  }

  if (head.contentLength === null || head.contentLength <= 0n) {
    throw new ConflictError(
      'Uploaded object reported missing or empty Content-Length.',
      'OBJECT_SIZE_INVALID'
    );
  }

  if (head.contentLength !== expected.expectedSizeBytes) {
    throw new ConflictError(
      `Uploaded object byte size mismatch (expected ${expected.expectedSizeBytes.toString()}, got ${head.contentLength.toString()}).`,
      'OBJECT_SIZE_MISMATCH'
    );
  }

  if (head.contentType && !head.contentType.toLowerCase().startsWith('video/mp4')) {
    throw new ConflictError(
      'Uploaded object content-type mismatch.',
      'OBJECT_CONTENT_TYPE_MISMATCH'
    );
  }

  const normalizedEtag = normalizeS3Etag(head.etag);

  const serverEncryption = (head.serverSideEncryption || '').trim();
  if (
    expected.expectedEncryptionMode === RecordingEncryptionMode.PROVIDER_SSE_S3 &&
    expected.storageProvider === RecordingStorageProvider.AWS_S3 &&
    serverEncryption &&
    serverEncryption.toUpperCase() !== 'AES256'
  ) {
    throw new ConflictError(
      'Uploaded object encryption header did not match expected SSE-S3 AES256 policy.',
      'OBJECT_ENCRYPTION_MISMATCH'
    );
  }
  if (
    expected.expectedEncryptionMode === RecordingEncryptionMode.PROVIDER_SSE_KMS &&
    serverEncryption.toLowerCase() !== 'aws:kms'
  ) {
    throw new ConflictError(
      'Uploaded object encryption header did not match expected SSE-KMS policy.',
      'OBJECT_ENCRYPTION_MISMATCH'
    );
  }

  let resolvedEncryptionMode =
    expected.expectedEncryptionMode ?? RecordingEncryptionMode.NONE;
  if (serverEncryption.toLowerCase() === 'aws:kms') {
    resolvedEncryptionMode = RecordingEncryptionMode.PROVIDER_SSE_KMS;
  } else if (serverEncryption.toUpperCase() === 'AES256') {
    resolvedEncryptionMode = RecordingEncryptionMode.PROVIDER_SSE_S3;
  }

  // 1. Authoritative provider SHA-256 verification header
  if (head.checksumSha256Base64) {
    if (head.checksumSha256Base64.trim() !== expected.expectedSha256Base64.trim()) {
      throw new ConflictError(
        'Uploaded object SHA-256 checksum header did not match expected digest.',
        'OBJECT_CHECKSUM_MISMATCH'
      );
    }

    return {
      verified: true,
      integrityMethod: 'SHA256_HEADER',
      verifiedBytes: head.contentLength,
      verifiedChecksumSha256Base64: head.checksumSha256Base64.trim(),
      normalizedEtag,
      encryptionMode: resolvedEncryptionMode
    };
  }

  // 2. Fail closed on AWS S3 or KMS-encrypted objects or multipart ETags when SHA-256 is absent
  const isMultipartEtag = Boolean(normalizedEtag && normalizedEtag.includes('-'));
  const isKmsEncrypted = serverEncryption.toLowerCase() === 'aws:kms';

  if (
    expected.storageProvider === RecordingStorageProvider.AWS_S3 ||
    isKmsEncrypted ||
    isMultipartEtag
  ) {
    throw new ConflictError(
      'Cloud provider did not return verifiable SHA-256 object checksum.',
      'OBJECT_INTEGRITY_UNVERIFIABLE'
    );
  }

  // 3. Strictly bounded fallback for R2 / S3-compatible single-part non-KMS PUT ONLY when
  //    expectedMd5Hex was supplied & signed via Content-MD5 and ETag is exact 32-hex MD5.
  if (
    expected.expectedMd5Hex &&
    normalizedEtag &&
    /^[a-f0-9]{32}$/i.test(normalizedEtag)
  ) {
    if (normalizedEtag.toLowerCase() !== expected.expectedMd5Hex.toLowerCase()) {
      throw new ConflictError(
        'Uploaded object ETag MD5 did not match expected digest.',
        'OBJECT_CHECKSUM_MISMATCH'
      );
    }
    return {
      verified: true,
      integrityMethod: 'MD5_ETAG_FALLBACK',
      verifiedBytes: head.contentLength,
      verifiedChecksumSha256Base64: expected.expectedSha256Base64.trim(),
      normalizedEtag,
      encryptionMode: resolvedEncryptionMode
    };
  }

  throw new ConflictError(
    'Unable to independently verify uploaded cloud object cryptographic integrity.',
    'OBJECT_INTEGRITY_UNVERIFIABLE'
  );
}

export class S3CompatibleObjectStorageAdapter implements RecordingObjectStorageAdapter {
  public readonly provider: RecordingStorageProvider;
  public readonly region: string;
  public readonly bucketName: string;
  public readonly defaultEncryptionMode: RecordingEncryptionMode;

  private readonly enabled: boolean;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly baseEndpointUrl: URL;
  private readonly usePathStyle: boolean;
  private readonly ssrfOptions: SsrfValidationOptions;
  private readonly defaultPresignPutTtlSec: number;
  private readonly httpExecutor: SafeHttpExecutor;

  constructor(
    cfg: RecordingStorageValidationInput,
    deps?: {
      httpExecutor?: SafeHttpExecutor;
      allowLoopbackInTestEnv?: boolean;
    }
  ) {
    if (!cfg.RECORDING_STORAGE_ENABLED) {
      throw new AppError(
        'Recording cloud object storage is disabled (RECORDING_STORAGE_ENABLED=false).',
        503,
        'RECORDING_STORAGE_DISABLED'
      );
    }

    const validationIssues = validateRecordingStorageSettings(cfg);
    if (validationIssues.length > 0) {
      const firstIssue = validationIssues[0];
      throw new AppError(
        `Recording cloud object storage configuration invalid (${firstIssue.path.join('.')}: ${firstIssue.message}).`,
        503,
        'RECORDING_STORAGE_MISCONFIGURED'
      );
    }

    if (!isValidRecordingBucketName(cfg.RECORDING_STORAGE_BUCKET)) {
      throw new AppError(
        'Recording storage bucket name is invalid.',
        503,
        'RECORDING_STORAGE_MISCONFIGURED'
      );
    }

    const { baseEndpointUrl, usePathStyle, ssrfOptions } =
      resolveAndValidateRecordingEndpoint(cfg, {
        allowLoopbackInTestEnv: deps?.allowLoopbackInTestEnv
      });

    this.enabled = true;
    this.provider = mapStorageProviderToEnum(cfg.RECORDING_STORAGE_PROVIDER);
    this.region = cfg.RECORDING_STORAGE_REGION.trim();
    this.bucketName = cfg.RECORDING_STORAGE_BUCKET.trim();
    this.accessKeyId = cfg.RECORDING_STORAGE_ACCESS_KEY_ID.trim();
    this.secretAccessKey = cfg.RECORDING_STORAGE_SECRET_ACCESS_KEY.trim();
    this.baseEndpointUrl = baseEndpointUrl;
    this.usePathStyle = usePathStyle;
    this.ssrfOptions = ssrfOptions;
    this.defaultPresignPutTtlSec = Math.min(
      MAX_PRESIGN_PUT_TTL_SEC,
      Math.max(MIN_PRESIGN_PUT_TTL_SEC, cfg.RECORDING_PRESIGN_PUT_TTL_SEC || 300)
    );
    this.defaultEncryptionMode =
      this.provider === RecordingStorageProvider.AWS_S3
        ? RecordingEncryptionMode.PROVIDER_SSE_S3
        : RecordingEncryptionMode.NONE;
    this.httpExecutor = deps?.httpExecutor ?? safeExternalFetch;
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  private buildObjectTargetUrl(objectKey: string): {
    url: URL;
    canonicalUri: string;
    hostHeader: string;
  } {
    const safeKey = assertValidStoredObjectKey(objectKey);
    const encodedKeyPath = encodeS3ObjectKeyPath(safeKey);
    const target = new URL(this.baseEndpointUrl.toString());

    if (this.usePathStyle) {
      target.pathname = `/${encodeRfc3986(this.bucketName)}/${encodedKeyPath}`;
    } else {
      target.hostname = `${this.bucketName}.${target.hostname}`;
      target.pathname = `/${encodedKeyPath}`;
    }

    return {
      url: target,
      canonicalUri: target.pathname,
      hostHeader: target.host
    };
  }

  private buildBucketTargetUrl(): {
    url: URL;
    canonicalUri: string;
    hostHeader: string;
  } {
    const target = new URL(this.baseEndpointUrl.toString());
    if (this.usePathStyle) {
      target.pathname = `/${encodeRfc3986(this.bucketName)}`;
    } else {
      target.hostname = `${this.bucketName}.${target.hostname}`;
      target.pathname = '/';
    }
    return {
      url: target,
      canonicalUri: target.pathname,
      hostHeader: target.host
    };
  }

  public generatePresignedPut(
    req: PresignedPutRequest,
    now: Date = new Date()
  ): PresignedPutGrant {
    const safeKey = assertValidStoredObjectKey(req.objectKey);
    if (req.contentLengthBytes <= 0n || req.contentLengthBytes > BigInt(MAX_RECORDING_SEGMENT_BYTES)) {
      throw new ValidationError(
        'Recording segment byte size is out of allowed bounds.',
        'INVALID_SEGMENT_SIZE'
      );
    }

    const sha256Buf = Buffer.from(req.sha256Base64, 'base64');
    if (sha256Buf.length !== 32 || sha256Buf.toString('base64') !== req.sha256Base64) {
      throw new ValidationError('Invalid sha256Base64 digest.', 'INVALID_SEGMENT_DIGEST');
    }

    if (req.contentMd5Base64) {
      const md5Buf = Buffer.from(req.contentMd5Base64, 'base64');
      if (md5Buf.length !== 16 || md5Buf.toString('base64') !== req.contentMd5Base64) {
        throw new ValidationError('Invalid contentMd5Base64 digest.', 'INVALID_SEGMENT_MD5');
      }
    }

    const ttlSec = Math.min(
      MAX_PRESIGN_PUT_TTL_SEC,
      Math.max(MIN_PRESIGN_PUT_TTL_SEC, req.ttlSeconds ?? this.defaultPresignPutTtlSec)
    );

    const { url, canonicalUri, hostHeader } = this.buildObjectTargetUrl(safeKey);
    const { amzDate, dateStamp } = formatAmzDate(now);
    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;

    const headersToSign: Record<string, string> = {
      'content-length': req.contentLengthBytes.toString(),
      'content-type': req.contentType,
      host: hostHeader,
      'x-amz-checksum-sha256': req.sha256Base64
    };

    if (req.contentMd5Base64) {
      headersToSign['content-md5'] = req.contentMd5Base64;
    }

    if (this.defaultEncryptionMode === RecordingEncryptionMode.PROVIDER_SSE_S3) {
      headersToSign['x-amz-server-side-encryption'] = 'AES256';
    }

    const sortedHeaderNames = Object.keys(headersToSign).sort();
    const signedHeaders = sortedHeaderNames.join(';');
    const canonicalHeaders = sortedHeaderNames
      .map((name) => `${name}:${headersToSign[name].trim().replace(/\s+/g, ' ')}\n`)
      .join('');

    const queryPairs: Array<[string, string]> = [
      ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
      ['X-Amz-Credential', `${this.accessKeyId}/${credentialScope}`],
      ['X-Amz-Date', amzDate],
      ['X-Amz-Expires', String(ttlSec)],
      ['X-Amz-SignedHeaders', signedHeaders]
    ];

    const canonicalQuery = buildCanonicalQueryString(queryPairs);
    const canonicalRequest = [
      'PUT',
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      'UNSIGNED-PAYLOAD'
    ].join('\n');

    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest)
    ].join('\n');

    const signingKey = deriveSigningKey(this.secretAccessKey, dateStamp, this.region, 's3');
    const signature = hmacSha256(signingKey, stringToSign).toString('hex');

    url.search = `${canonicalQuery}&X-Amz-Signature=${signature}`;

    const requiredHeaders: Record<string, string> = {};
    for (const key of sortedHeaderNames) {
      if (key !== 'host') {
        requiredHeaders[key] = headersToSign[key];
      }
    }

    return {
      storageProvider: this.provider,
      region: this.region,
      bucketName: this.bucketName,
      objectKey: safeKey,
      encryptionMode: this.defaultEncryptionMode,
      uploadUrl: url.toString(),
      method: 'PUT',
      requiredHeaders,
      expiresAt: new Date(now.getTime() + ttlSec * 1000),
      expiresInSeconds: ttlSec
    };
  }

  private signServerRequest(params: {
    method: 'HEAD' | 'DELETE' | 'GET';
    canonicalUri: string;
    hostHeader: string;
    queryPairs?: Array<[string, string]>;
    extraHeaders?: Record<string, string>;
    now: Date;
  }): { headers: Record<string, string>; queryString: string } {
    const { amzDate, dateStamp } = formatAmzDate(params.now);
    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;

    const signingHeaders: Record<string, string> = {
      host: params.hostHeader,
      'x-amz-content-sha256': EMPTY_PAYLOAD_SHA256_HEX,
      'x-amz-date': amzDate,
      ...(params.extraHeaders || {})
    };

    const sortedNames = Object.keys(signingHeaders)
      .map((k) => k.toLowerCase())
      .sort();

    const normalizedMap: Record<string, string> = {};
    for (const [k, v] of Object.entries(signingHeaders)) {
      normalizedMap[k.toLowerCase()] = v.trim().replace(/\s+/g, ' ');
    }

    const signedHeaders = sortedNames.join(';');
    const canonicalHeaders = sortedNames
      .map((name) => `${name}:${normalizedMap[name]}\n`)
      .join('');
    const queryString = params.queryPairs ? buildCanonicalQueryString(params.queryPairs) : '';

    const canonicalRequest = [
      params.method,
      params.canonicalUri,
      queryString,
      canonicalHeaders,
      signedHeaders,
      EMPTY_PAYLOAD_SHA256_HEX
    ].join('\n');

    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest)
    ].join('\n');

    const signingKey = deriveSigningKey(this.secretAccessKey, dateStamp, this.region, 's3');
    const signature = hmacSha256(signingKey, stringToSign).toString('hex');

    const outboundHeaders: Record<string, string> = {};
    for (const name of sortedNames) {
      if (name !== 'host') {
        outboundHeaders[name] = normalizedMap[name];
      }
    }
    outboundHeaders['authorization'] =
      `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    return { headers: outboundHeaders, queryString };
  }

  public async headObject(objectKey: string, now: Date = new Date()): Promise<HeadObjectMetadata> {
    const { url, canonicalUri, hostHeader } = this.buildObjectTargetUrl(objectKey);
    const extraHeaders: Record<string, string> = {};
    if (this.provider === RecordingStorageProvider.AWS_S3) {
      extraHeaders['x-amz-checksum-mode'] = 'ENABLED';
    }

    const signed = this.signServerRequest({
      method: 'HEAD',
      canonicalUri,
      hostHeader,
      extraHeaders,
      now
    });

    const fetchOptions: SafeFetchOptions = {
      ...this.ssrfOptions,
      timeoutMs: 10000,
      maxRedirects: 0,
      maxResponseBytes: 64 * 1024
    };

    const res = await this.httpExecutor(
      url.toString(),
      { method: 'HEAD', headers: signed.headers },
      fetchOptions
    );

    if (res.status === 404) {
      return {
        exists: false,
        statusCode: 404,
        contentLength: null,
        etag: null,
        checksumSha256Base64: null,
        serverSideEncryption: null,
        kmsKeyId: null,
        versionId: null,
        contentType: null,
        aclPublicHeaderPresent: false
      };
    }

    if (res.status !== 200) {
      throw new AppError(
        `Object storage HEAD verification failed with HTTP ${res.status}.`,
        502,
        'OBJECT_STORE_HEAD_FAILED'
      );
    }

    const rawLen = res.headers['content-length'];
    let contentLength: bigint | null = null;
    if (rawLen && /^\d+$/.test(rawLen.trim())) {
      contentLength = BigInt(rawLen.trim());
    }

    const rawAcl = (res.headers['x-amz-acl'] || '').trim().toLowerCase();
    const aclPublicHeaderPresent =
      rawAcl.includes('public-read') || rawAcl.includes('public-read-write');

    return {
      exists: true,
      statusCode: res.status,
      contentLength,
      etag: normalizeS3Etag(res.headers['etag'] || null),
      checksumSha256Base64: res.headers['x-amz-checksum-sha256']?.trim() || null,
      serverSideEncryption: res.headers['x-amz-server-side-encryption']?.trim() || null,
      kmsKeyId: res.headers['x-amz-server-side-encryption-aws-kms-key-id']?.trim() || null,
      versionId: res.headers['x-amz-version-id']?.trim() || null,
      contentType: res.headers['content-type']?.trim() || null,
      aclPublicHeaderPresent
    };
  }

  public async deleteObject(
    objectKey: string,
    now: Date = new Date()
  ): Promise<DeleteObjectResult> {
    const { url, canonicalUri, hostHeader } = this.buildObjectTargetUrl(objectKey);
    const signed = this.signServerRequest({
      method: 'DELETE',
      canonicalUri,
      hostHeader,
      now
    });

    const res = await this.httpExecutor(
      url.toString(),
      { method: 'DELETE', headers: signed.headers },
      {
        ...this.ssrfOptions,
        timeoutMs: 10000,
        maxRedirects: 0,
        maxResponseBytes: 64 * 1024
      }
    );

    if (res.status === 204 || res.status === 200) {
      return { deleted: true, alreadyAbsent: false };
    }
    if (res.status === 404) {
      return { deleted: true, alreadyAbsent: true };
    }

    throw new AppError(
      `Object storage DELETE failed with HTTP ${res.status}.`,
      502,
      'OBJECT_STORE_DELETE_FAILED'
    );
  }

  public async listObjectsByPrefix(params: {
    prefix: string;
    continuationToken?: string;
    maxKeys?: number;
    now?: Date;
  }): Promise<ListObjectsResult> {
    const safePrefix = assertValidPrefix(params.prefix);
    const maxKeys = Math.min(1000, Math.max(1, params.maxKeys ?? 100));
    const now = params.now ?? new Date();

    const { url, canonicalUri, hostHeader } = this.buildBucketTargetUrl();
    const queryPairs: Array<[string, string]> = [
      ['list-type', '2'],
      ['max-keys', String(maxKeys)],
      ['prefix', safePrefix]
    ];
    if (params.continuationToken) {
      queryPairs.push(['continuation-token', params.continuationToken]);
    }

    const signed = this.signServerRequest({
      method: 'GET',
      canonicalUri,
      hostHeader,
      queryPairs,
      now
    });

    url.search = signed.queryString;

    const res = await this.httpExecutor(
      url.toString(),
      { method: 'GET', headers: signed.headers },
      {
        ...this.ssrfOptions,
        timeoutMs: 12000,
        maxRedirects: 0,
        maxResponseBytes: 2 * 1024 * 1024
      }
    );

    if (res.status !== 200) {
      throw new AppError(
        `Object storage ListObjectsV2 failed with HTTP ${res.status}.`,
        502,
        'OBJECT_STORE_LIST_FAILED'
      );
    }

    return parseListObjectsV2Xml(res.bodyText || '');
  }
}

export function createRecordingObjectStorageAdapterFromConfig(
  cfg: RecordingStorageValidationInput = config,
  deps?: {
    httpExecutor?: SafeHttpExecutor;
    allowLoopbackInTestEnv?: boolean;
  }
): RecordingObjectStorageAdapter {
  return new S3CompatibleObjectStorageAdapter(cfg, deps);
}
