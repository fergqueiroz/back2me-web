/**
 * Centralized fail-closed safeguard for all Twilio masked voice operations
 * (Voice SDK access tokens and masked outbound voice call routing).
 *
 * Isolation guarantees:
 *   - TWILIO_VOICE_DISABLED === 'true' is an overriding kill switch in ALL
 *     environments (including canonical production and staging).
 *   - Local development, preview, test, and missing/invalid/contradictory
 *     environment configurations are ALWAYS blocked.
 *   - Staging is blocked by default and may only place calls when BOTH:
 *       1. TWILIO_STAGING_VOICE_ENABLED === 'true', AND
 *       2. TWILIO_VOICE_STAGING_ALLOWLIST contains at least one valid E.164
 *          phone number.
 *     When enabled, staging may dial ONLY phone numbers in that allowlist.
 *   - Canonical production (`www.back2meglobal.com`) supports worldwide
 *     international E.164 calling and NEVER applies the staging allowlist.
 */

import { resolveAppEnvironment } from './app-env.js';

const CANONICAL_PROD_HOSTS = new Set(['www.back2meglobal.com', 'back2meglobal.com']);
const PRIVATE_OR_LOCAL_HOST_REGEX =
  /^(localhost|127\.0\.0\.1|0\.0\.0\.0|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/i;

// ITU-T E.164 international phone format: '+' followed by 7 to 15 digits, first digit 1-9.
// Intentionally worldwide: no country-code restriction.
const E164_PHONE_REGEX = /^\+[1-9]\d{6,14}$/;

export function normalizeE164Phone(rawPhone) {
  if (typeof rawPhone !== 'string') return null;
  const trimmed = rawPhone.trim();
  if (!trimmed) return null;
  // Strip common formatting separators (spaces, hyphens, parentheses, dots) while
  // rejecting any unexpected characters (letters, extensions, SIP URIs, star codes).
  const cleaned = trimmed.replace(/[\s\-().]/g, '');
  if (!E164_PHONE_REGEX.test(cleaned)) return null;
  return cleaned;
}

export function isValidE164Phone(rawPhone) {
  return normalizeE164Phone(rawPhone) !== null;
}

export function parseStagingPhoneAllowlist(rawAllowlist) {
  if (typeof rawAllowlist !== 'string' || !rawAllowlist.trim()) {
    return { validNumbers: [], invalidEntries: [] };
  }

  const seen = new Set();
  const validNumbers = [];
  const invalidEntries = [];

  for (const part of rawAllowlist.split(/[,;\n]/)) {
    const item = part.trim();
    if (!item) continue;
    const normalized = normalizeE164Phone(item);
    if (!normalized) {
      invalidEntries.push(item);
      continue;
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      validNumbers.push(normalized);
    }
  }

  return { validNumbers, invalidEntries };
}

function parseHttpsOrigin(rawUrlOrHost) {
  const trimmed = String(rawUrlOrHost || '').trim();
  if (!trimmed) return null;
  try {
    const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const parsed = new URL(withProto);
    if (parsed.protocol !== 'https:' || !parsed.hostname) return null;
    return {
      origin: parsed.origin,
      hostname: parsed.hostname.toLowerCase(),
    };
  } catch {
    return null;
  }
}

function resolveTrustedStagingOrigin(env = process.env) {
  const configuredApp = parseHttpsOrigin(env?.NEXT_PUBLIC_APP_URL);
  const vercelProd = parseHttpsOrigin(env?.VERCEL_PROJECT_PRODUCTION_URL);

  // Reject contradictory staging configs that reference a canonical production host
  if (configuredApp && CANONICAL_PROD_HOSTS.has(configuredApp.hostname)) {
    return null;
  }
  if (vercelProd && CANONICAL_PROD_HOSTS.has(vercelProd.hostname)) {
    return null;
  }

  const candidate = configuredApp || vercelProd;
  if (!candidate) return null;
  if (PRIVATE_OR_LOCAL_HOST_REGEX.test(candidate.hostname)) return null;
  return candidate.origin;
}

export function evaluateTwilioGuard(env = process.env) {
  const voiceExplicitlyDisabled =
    String(env?.TWILIO_VOICE_DISABLED || '').trim().toLowerCase() === 'true';

  if (voiceExplicitlyDisabled) {
    return {
      allowed: false,
      blocked: true,
      mode: 'disabled',
      environment: 'disabled',
      allowedNumbers: null,
      stagingOrigin: null,
      reason: 'Twilio masked voice operations are explicitly disabled by configuration.',
    };
  }

  const resolved = resolveAppEnvironment(env);

  if (resolved.isProduction) {
    // Canonical production: worldwide E.164 calling; staging allowlist is NEVER applied.
    return {
      allowed: true,
      blocked: false,
      mode: 'production',
      environment: 'production',
      allowedNumbers: null,
      stagingOrigin: null,
      reason: null,
    };
  }

  // Controlled staging opt-in: strictly requires genuine staging environment
  // (never preview/development/test/contradictory), explicit opt-in flag, AND
  // a non-empty valid E.164 destination allowlist.
  const nodeEnv = String(env?.NODE_ENV || '').trim().toLowerCase();
  const vercelEnv = String(env?.VERCEL_ENV || env?.NEXT_PUBLIC_VERCEL_ENV || '')
    .trim()
    .toLowerCase();
  const stagingVoiceEnabled =
    String(env?.TWILIO_STAGING_VOICE_ENABLED || '').trim().toLowerCase() === 'true';

  if (
    resolved.environment === 'staging' &&
    nodeEnv === 'production' &&
    vercelEnv !== 'preview' &&
    vercelEnv !== 'development' &&
    stagingVoiceEnabled
  ) {
    const stagingOrigin = resolveTrustedStagingOrigin(env);
    if (!stagingOrigin) {
      return {
        allowed: false,
        blocked: true,
        mode: 'blocked',
        environment: 'staging',
        allowedNumbers: null,
        stagingOrigin: null,
        reason:
          'Twilio staging voice requires a valid non-production HTTPS staging URL.',
      };
    }

    const { validNumbers, invalidEntries } = parseStagingPhoneAllowlist(
      env?.TWILIO_VOICE_STAGING_ALLOWLIST
    );

    if (validNumbers.length === 0 || invalidEntries.length > 0) {
      return {
        allowed: false,
        blocked: true,
        mode: 'blocked',
        environment: 'staging',
        allowedNumbers: null,
        stagingOrigin,
        reason:
          'Twilio staging voice requires TWILIO_VOICE_STAGING_ALLOWLIST with valid E.164 phone numbers only.',
      };
    }

    return {
      allowed: true,
      blocked: false,
      mode: 'staging_allowlist',
      environment: 'staging',
      allowedNumbers: validNumbers,
      stagingOrigin,
      reason: null,
    };
  }

  return {
    allowed: false,
    blocked: true,
    mode: 'blocked',
    environment: resolved.environment,
    allowedNumbers: null,
    stagingOrigin: null,
    reason: `Twilio masked voice operations are disabled in the ${resolved.environment} environment to prevent real calls or production webhook routing.`,
  };
}

/**
 * Checks whether a destination phone number is permitted by the active Twilio guard.
 *   - Canonical production: permits any valid international E.164 number.
 *   - Staging allowlist mode: permits ONLY numbers explicitly in TWILIO_VOICE_STAGING_ALLOWLIST.
 *   - Any blocked guard: rejects all numbers.
 */
export function isDestinationPhoneAllowedByGuard(guard, rawPhone) {
  if (!guard || guard.blocked || !guard.allowed) return false;
  const normalized = normalizeE164Phone(rawPhone);
  if (!normalized) return false;

  if (guard.mode === 'production') {
    return true;
  }

  if (guard.mode === 'staging_allowlist') {
    return Array.isArray(guard.allowedNumbers) && guard.allowedNumbers.includes(normalized);
  }

  return false;
}

/**
 * Validates that all required Twilio server credentials and caller ID are present
 * and well-formed before signing Voice tokens or handling voice webhooks.
 * Returns only missing/invalid variable names (never secret values).
 */
export function validateTwilioVoiceEnv(env = process.env, { requireApiKey = true } = {}) {
  const missing = [];
  const invalid = [];

  const accountSid = String(env?.TWILIO_ACCOUNT_SID || '').trim();
  const authToken = String(env?.TWILIO_AUTH_TOKEN || '').trim();
  const twimlAppSid = String(env?.TWILIO_TWIML_APP_SID || '').trim();
  const phoneNumber = String(env?.TWILIO_PHONE_NUMBER || '').trim();

  if (!accountSid) missing.push('TWILIO_ACCOUNT_SID');
  else if (!/^AC[a-f0-9]{32}$/i.test(accountSid)) invalid.push('TWILIO_ACCOUNT_SID');

  if (!authToken) missing.push('TWILIO_AUTH_TOKEN');

  if (!twimlAppSid) missing.push('TWILIO_TWIML_APP_SID');
  else if (!/^AP[a-f0-9]{32}$/i.test(twimlAppSid)) invalid.push('TWILIO_TWIML_APP_SID');

  const normalizedCallerId = normalizeE164Phone(phoneNumber);
  if (!phoneNumber) missing.push('TWILIO_PHONE_NUMBER');
  else if (!normalizedCallerId) invalid.push('TWILIO_PHONE_NUMBER');

  let apiKey = '';
  let apiSecret = '';
  if (requireApiKey) {
    apiKey = String(env?.TWILIO_API_KEY || '').trim();
    apiSecret = String(env?.TWILIO_API_SECRET || '').trim();
    if (!apiKey) missing.push('TWILIO_API_KEY');
    else if (!/^SK[a-f0-9]{32}$/i.test(apiKey)) invalid.push('TWILIO_API_KEY');
    if (!apiSecret) missing.push('TWILIO_API_SECRET');
  }

  return {
    valid: missing.length === 0 && invalid.length === 0,
    missing,
    invalid,
    config: {
      accountSid,
      authToken,
      twimlAppSid,
      callerId: normalizedCallerId,
      apiKey,
      apiSecret,
    },
  };
}
