import crypto from 'node:crypto';
import net from 'node:net';
import { config, isCameraSignalingStrictTlsEnv } from './env.js';

export interface TurnConfigValidationResult {
  valid: boolean;
  configured: boolean;
  errors: string[];
  warnings: string[];
  realm: string;
  publicHosts: string[];
  udpPort: number;
  tcpPort: number;
  tlsEnabled: boolean;
  tlsHost: string;
  tlsPort: number;
  tlsCertConfigured: boolean;
  relayMinPort: number;
  relayMaxPort: number;
  ttlSeconds: number;
}

const PUBLIC_THIRD_PARTY_STUN_TURN_HOSTS = new Set<string>([
  'stun.l.google.com',
  'stun1.l.google.com',
  'stun2.l.google.com',
  'stun3.l.google.com',
  'stun4.l.google.com',
  'stun.stunprotocol.org',
  'openrelay.metered.ca',
  'relay.metered.ca',
  'global.stun.twilio.com',
  'numb.viagenie.ca',
  'turn.bistri.com'
]);

const PLACEHOLDER_SECRET_REGEX = /replace_with|change_me|placeholder|your_|example_secret|dev-secret|test-secret|dummy/i;
const VALID_HOSTNAME_REGEX = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

function isPrivateOrLoopbackHost(host: string): boolean {
  const lower = host.toLowerCase();
  if (lower === 'localhost' || lower.endsWith('.local') || lower === '::1') {
    return true;
  }
  const ipVer = net.isIP(lower);
  if (ipVer === 4) {
    const parts = lower.split('.').map(Number);
    if (parts[0] === 127 || parts[0] === 10 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
  }
  if (ipVer === 6) {
    if (lower === '::1' || lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) {
      return true;
    }
  }
  return false;
}

/**
 * Validates STUN/TURN infrastructure configuration without ever returning or logging secret values.
 * Fails closed when mandatory configuration is missing, uses placeholder/development strings,
 * or references public third-party STUN/TURN servers.
 */
export function validateTurnConfiguration(configOverride?: Record<string, any>): TurnConfigValidationResult {
  const cfg = { ...config, ...(configOverride || {}) } as Record<string, any>;
  const nodeEnv = typeof cfg.NODE_ENV === 'string' ? cfg.NODE_ENV : config.NODE_ENV;
  const isStrictEnv = isCameraSignalingStrictTlsEnv(nodeEnv);

  const rawSecret = typeof cfg.TURN_SHARED_SECRET === 'string' ? cfg.TURN_SHARED_SECRET.trim() : '';
  const realm = typeof cfg.TURN_REALM === 'string' ? cfg.TURN_REALM.trim() : '';
  const hostsRaw = typeof cfg.TURN_PUBLIC_HOSTS === 'string' ? cfg.TURN_PUBLIC_HOSTS : '';
  const publicHosts = hostsRaw
    .split(',')
    .map((h: string) => h.trim())
    .filter(Boolean);

  const udpPort = Number(cfg.TURN_UDP_PORT ?? 3478);
  const tcpPort = Number(cfg.TURN_TCP_PORT ?? 3478);
  const tlsEnabled = cfg.TURN_TLS_ENABLED === true || cfg.TURN_TLS_ENABLED === 'true';
  const tlsHost = typeof cfg.TURN_TLS_HOST === 'string' ? cfg.TURN_TLS_HOST.trim() : '';
  const tlsPort = Number(cfg.TURN_TLS_PORT ?? 5349);
  const tlsCertConfigured = cfg.TURN_TLS_CERT_CONFIGURED === true || cfg.TURN_TLS_CERT_CONFIGURED === 'true';
  const relayMinPort = Number(cfg.TURN_RELAY_MIN_PORT ?? 49152);
  const relayMaxPort = Number(cfg.TURN_RELAY_MAX_PORT ?? 65535);
  const ttlSeconds = Number(cfg.TURN_CREDENTIAL_TTL_SECONDS ?? 600);

  const errors: string[] = [];
  const warnings: string[] = [];

  if (!rawSecret) {
    errors.push('TURN_SHARED_SECRET is required to issue ephemeral TURN credentials.');
  } else {
    if (PLACEHOLDER_SECRET_REGEX.test(rawSecret)) {
      errors.push('TURN_SHARED_SECRET contains a placeholder or development string and cannot be used.');
    }
    if (rawSecret.length < 32) {
      errors.push('TURN_SHARED_SECRET must be at least 32 characters.');
    }
  }

  if (!realm) {
    errors.push('TURN_REALM is required.');
  } else if (!VALID_HOSTNAME_REGEX.test(realm)) {
    errors.push('TURN_REALM must be a valid domain name without scheme or whitespace.');
  } else if (isStrictEnv && isPrivateOrLoopbackHost(realm)) {
    errors.push(`TURN_REALM cannot use localhost or private host in ${nodeEnv}.`);
  }

  if (publicHosts.length === 0) {
    errors.push('TURN_PUBLIC_HOSTS must define at least one ZdexCloud STUN/TURN hostname.');
  } else {
    for (const host of publicHosts) {
      if (host.includes('://') || host.includes('/') || host.includes(':') || /\s/.test(host)) {
        errors.push(`Invalid host entry in TURN_PUBLIC_HOSTS: ${host}`);
        continue;
      }
      if (!VALID_HOSTNAME_REGEX.test(host) && net.isIP(host) === 0) {
        errors.push(`Malformed host in TURN_PUBLIC_HOSTS: ${host}`);
        continue;
      }
      if (PUBLIC_THIRD_PARTY_STUN_TURN_HOSTS.has(host.toLowerCase())) {
        errors.push(`Third-party public STUN/TURN host is forbidden: ${host}`);
      }
      if (isStrictEnv && isPrivateOrLoopbackHost(host)) {
        errors.push(`Private/loopback TURN host '${host}' is forbidden in ${nodeEnv}.`);
      }
    }
  }

  if (!Number.isInteger(udpPort) || udpPort < 1 || udpPort > 65535) {
    errors.push('TURN_UDP_PORT must be a valid TCP/UDP port between 1 and 65535.');
  }
  if (!Number.isInteger(tcpPort) || tcpPort < 1 || tcpPort > 65535) {
    errors.push('TURN_TCP_PORT must be a valid TCP port between 1 and 65535.');
  }
  if (!Number.isInteger(relayMinPort) || relayMinPort < 1024 || relayMinPort > 65535) {
    errors.push('TURN_RELAY_MIN_PORT must be an integer between 1024 and 65535.');
  }
  if (!Number.isInteger(relayMaxPort) || relayMaxPort < 1024 || relayMaxPort > 65535) {
    errors.push('TURN_RELAY_MAX_PORT must be an integer between 1024 and 65535.');
  }
  if (Number.isInteger(relayMinPort) && Number.isInteger(relayMaxPort)) {
    if (relayMinPort >= relayMaxPort) {
      errors.push('TURN_RELAY_MIN_PORT must be strictly less than TURN_RELAY_MAX_PORT.');
    } else if (relayMaxPort - relayMinPort < 99) {
      errors.push('TURN relay port range must provide at least 100 ports.');
    }
  }

  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 3600) {
    errors.push('TURN_CREDENTIAL_TTL_SECONDS must be an integer between 60 and 3600 seconds.');
  }

  if (tlsEnabled) {
    if (!Number.isInteger(tlsPort) || tlsPort < 1 || tlsPort > 65535) {
      errors.push('TURN_TLS_PORT must be a valid port between 1 and 65535 when TURN_TLS_ENABLED is true.');
    }
    const effectiveTlsHost = tlsHost || publicHosts[0] || '';
    if (!effectiveTlsHost || net.isIP(effectiveTlsHost) !== 0 || !VALID_HOSTNAME_REGEX.test(effectiveTlsHost)) {
      errors.push('TURN_TLS_ENABLED requires a valid DNS hostname (TURN_TLS_HOST or domain in TURN_PUBLIC_HOSTS) for TLS verification.');
    } else if (isStrictEnv && isPrivateOrLoopbackHost(effectiveTlsHost)) {
      errors.push(`TURN TLS host '${effectiveTlsHost}' cannot be loopback/private in ${nodeEnv}.`);
    }
    if (isStrictEnv && !tlsCertConfigured) {
      errors.push(`TURN_TLS_CERT_CONFIGURED must be verified true when TURN_TLS_ENABLED is enabled in ${nodeEnv}.`);
    }
  } else if (isStrictEnv) {
    warnings.push('TURN_TLS_ENABLED is false; restrictive enterprise networks blocking UDP/TCP 3478 may fail relay until TURNS (5349/443) certificates are enabled.');
  }

  return {
    valid: errors.length === 0,
    configured: Boolean(rawSecret && realm && publicHosts.length > 0),
    errors,
    warnings,
    realm,
    publicHosts,
    udpPort,
    tcpPort,
    tlsEnabled,
    tlsHost: tlsHost || publicHosts[0] || '',
    tlsPort,
    tlsCertConfigured,
    relayMinPort,
    relayMaxPort,
    ttlSeconds
  };
}

/**
 * Generates standard Coturn `--use-auth-secret` HMAC-SHA1 password (`base64(hmac_sha1(secret, username))`).
 */
export function computeCoturnHmacSha1Credential(sharedSecret: string, username: string): string {
  const hmac = crypto.createHmac('sha1', sharedSecret);
  hmac.update(username);
  return hmac.digest('base64');
}
