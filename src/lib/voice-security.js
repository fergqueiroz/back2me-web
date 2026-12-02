import crypto from 'node:crypto';
import { CANONICAL_PRODUCTION_ORIGIN } from './app-env.js';
import { isUuid } from './finder-session.js';
import {
  checkSharedQrScanAllowed,
  hashRateLimitKey,
  shouldRequireSharedRateLimit,
} from './rate-limit.js';

/**
 * Server-side security utilities for Twilio masked voice calling.
 *
 * Note: Intentionally does NOT import the `twilio` package directly so that
 * `twilio` remains restricted strictly to the two guarded voice API routes.
 * Callers inject `twilio.validateRequest` when verifying webhook signatures.
 */

export const VOICE_LIMITS = Object.freeze({
  MAX_CALL_DURATION_SECONDS: 180, // 3 minutes hard call cap
  RING_TIMEOUT_SECONDS: 25, // 25 seconds ringing timeout
  VOICE_JWT_TTL_SECONDS: 180, // 3 minutes Twilio AccessToken validity
  CALL_AUTH_MAX_TTL_SECONDS: 120, // 2 minutes call authorization token validity
  CALL_AUTH_REPLAY_RETENTION_SECONDS: 300, // 5 minutes replay & idempotency retention
  TOKEN_RATE_LIMIT: 5, // max 5 token requests per IP + tag
  TOKEN_RATE_WINDOW_SECONDS: 600, // per 10 minutes
  SESSION_CALL_RATE_LIMIT: 3, // max 3 outbound calls per Finder session
  SESSION_CALL_RATE_WINDOW_SECONDS: 600, // per 10 minutes
  TAG_CALL_RATE_LIMIT: 5, // max 5 outbound calls per tag
  TAG_CALL_RATE_WINDOW_SECONDS: 900, // per 15 minutes
});

const FINDER_SID_REGEX = /^finder_[a-f0-9]{32}$/;
const CALL_AUTH_JTI_REGEX = /^[a-f0-9]{32}$/;
const TWILIO_CALL_SID_REGEX = /^CA[a-f0-9]{32}$/i;
const CANONICAL_PROD_HOSTS = new Set(['www.back2meglobal.com', 'back2meglobal.com']);
const VOICE_REPLAY_STORE_SYMBOL = Symbol.for('back2me.voiceReplayStore.v1');
const MAX_LOCAL_REPLAY_ENTRIES = 2000;

function getVoiceAuthSigningKey(overrideSecret) {
  const rawSecret =
    overrideSecret ||
    process.env.VOICE_CALL_AUTH_SECRET ||
    process.env.FINDER_SESSION_SECRET ||
    process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!rawSecret) {
    throw new Error('Server voice call signing secret is not configured.');
  }

  return crypto
    .createHash('sha256')
    .update(`back2me-voice-call-auth-v1:${rawSecret}`)
    .digest();
}

function timingSafeStringMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function hmacSignPayload(payloadB64, secret) {
  return crypto
    .createHmac('sha256', getVoiceAuthSigningKey(secret))
    .update(payloadB64)
    .digest('base64url');
}

/**
 * Mints a short-lived HMAC-SHA256 call authorization token cryptographically bound
 * to a specific Finder session (`sid`), specific `tagId`, and unique one-time `jti`.
 * Enforces maximum validity of 120 seconds.
 */
export function signVoiceCallAuthToken({
  sid,
  tagId,
  ttlSeconds = VOICE_LIMITS.CALL_AUTH_MAX_TTL_SECONDS,
  secret,
  nowSec = Math.floor(Date.now() / 1000),
} = {}) {
  if (typeof sid !== 'string' || !FINDER_SID_REGEX.test(sid)) {
    throw new Error('Invalid Finder session ID for voice call authorization.');
  }
  if (!isUuid(tagId)) {
    throw new Error('Invalid tagId for voice call authorization.');
  }
  const boundedTtl = Math.min(
    Math.max(1, Math.floor(Number(ttlSeconds) || VOICE_LIMITS.CALL_AUTH_MAX_TTL_SECONDS)),
    VOICE_LIMITS.CALL_AUTH_MAX_TTL_SECONDS
  );

  const jti = crypto.randomBytes(16).toString('hex');
  const payload = {
    v: 1,
    kind: 'voice-call-auth',
    jti,
    sid,
    tagId,
    iat: nowSec,
    exp: nowSec + boundedTtl,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = hmacSignPayload(payloadB64, secret);
  return {
    token: `${payloadB64}.${sig}`,
    jti,
    exp: payload.exp,
  };
}

/**
 * Verifies a short-lived voice call authorization token and checks strict binding
 * against the Twilio `From` Finder identity and requested `tagId`.
 */
export function verifyVoiceCallAuthToken(
  token,
  { expectedSid, expectedTagId, secret, nowSec = Math.floor(Date.now() / 1000) } = {}
) {
  if (typeof token !== 'string' || !token) return { valid: false, reason: 'missing_token' };
  const parts = token.split('.');
  if (parts.length !== 2) return { valid: false, reason: 'malformed_token' };

  const [payloadB64, sig] = parts;
  if (!payloadB64 || !sig) return { valid: false, reason: 'malformed_token' };

  let expectedSig;
  try {
    expectedSig = hmacSignPayload(payloadB64, secret);
  } catch {
    return { valid: false, reason: 'signing_secret_unavailable' };
  }

  if (!timingSafeStringMatch(sig, expectedSig)) {
    return { valid: false, reason: 'invalid_signature' };
  }

  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { valid: false, reason: 'invalid_payload' };
  }

  if (!parsed || parsed.v !== 1 || parsed.kind !== 'voice-call-auth') {
    return { valid: false, reason: 'invalid_payload' };
  }
  if (typeof parsed.jti !== 'string' || !CALL_AUTH_JTI_REGEX.test(parsed.jti)) {
    return { valid: false, reason: 'invalid_jti' };
  }
  if (typeof parsed.sid !== 'string' || !FINDER_SID_REGEX.test(parsed.sid)) {
    return { valid: false, reason: 'invalid_sid' };
  }
  if (!isUuid(parsed.tagId)) {
    return { valid: false, reason: 'invalid_tag' };
  }
  if (
    typeof parsed.iat !== 'number' ||
    typeof parsed.exp !== 'number' ||
    !Number.isFinite(parsed.iat) ||
    !Number.isFinite(parsed.exp)
  ) {
    return { valid: false, reason: 'invalid_timestamps' };
  }
  // Enforce hard maximum TTL ceiling of 120 seconds even if token claims longer
  if (parsed.exp <= parsed.iat || parsed.exp - parsed.iat > VOICE_LIMITS.CALL_AUTH_MAX_TTL_SECONDS) {
    return { valid: false, reason: 'ttl_exceeds_maximum' };
  }
  if (parsed.iat > nowSec + 10) {
    return { valid: false, reason: 'token_not_yet_valid' };
  }
  if (parsed.exp <= nowSec) {
    return { valid: false, reason: 'expired' };
  }

  if (expectedSid && !timingSafeStringMatch(parsed.sid, expectedSid)) {
    return { valid: false, reason: 'sid_mismatch' };
  }
  if (expectedTagId && !timingSafeStringMatch(parsed.tagId, expectedTagId)) {
    return { valid: false, reason: 'tag_mismatch' };
  }

  return {
    valid: true,
    reason: null,
    payload: {
      jti: parsed.jti,
      sid: parsed.sid,
      tagId: parsed.tagId,
      iat: parsed.iat,
      exp: parsed.exp,
    },
  };
}

/**
 * Parses an application/x-www-form-urlencoded Twilio webhook body into a plain object
 * compatible with `twilio.validateRequest` (preserving duplicate keys as arrays).
 */
export function parseTwilioFormBody(rawBody) {
  const params = {};
  if (typeof rawBody !== 'string' || !rawBody) return params;

  const searchParams = new URLSearchParams(rawBody);
  for (const [key, value] of searchParams.entries()) {
    if (Object.prototype.hasOwnProperty.call(params, key)) {
      if (Array.isArray(params[key])) {
        params[key].push(value);
      } else {
        params[key] = [params[key], value];
      }
    } else {
      params[key] = value;
    }
  }
  return params;
}

function getSingleParam(params, key) {
  const val = params?.[key];
  if (Array.isArray(val)) return String(val[0] ?? '');
  if (val === undefined || val === null) return '';
  return String(val);
}

/**
 * Validates Twilio webhook caller metadata before any DB lookup:
 *   - AccountSid matches TWILIO_ACCOUNT_SID
 *   - ApplicationSid matches TWILIO_TWIML_APP_SID
 *   - CallSid is a valid Twilio Call SID (CA...)
 *   - From strictly matches `client:finder_<32hex>`
 *   - tagId is a valid UUID
 */
export function verifyTwilioCallMetadata(params, env = process.env) {
  const expectedAccountSid = String(env?.TWILIO_ACCOUNT_SID || '').trim();
  const expectedAppSid = String(env?.TWILIO_TWIML_APP_SID || '').trim();

  const accountSid = getSingleParam(params, 'AccountSid').trim();
  const applicationSid = getSingleParam(params, 'ApplicationSid').trim();
  const callSid = getSingleParam(params, 'CallSid').trim();
  const fromClient = getSingleParam(params, 'From').trim();
  const tagId = getSingleParam(params, 'tagId').trim();
  const callAuth = getSingleParam(params, 'callAuth').trim();

  if (!expectedAccountSid || !timingSafeStringMatch(accountSid, expectedAccountSid)) {
    return { valid: false, reason: 'invalid_account_sid' };
  }
  if (!expectedAppSid || !timingSafeStringMatch(applicationSid, expectedAppSid)) {
    return { valid: false, reason: 'invalid_application_sid' };
  }
  if (!TWILIO_CALL_SID_REGEX.test(callSid)) {
    return { valid: false, reason: 'invalid_call_sid' };
  }
  if (!fromClient.startsWith('client:')) {
    return { valid: false, reason: 'invalid_from_identity' };
  }
  const callerSid = fromClient.slice('client:'.length);
  if (!FINDER_SID_REGEX.test(callerSid)) {
    return { valid: false, reason: 'invalid_finder_identity' };
  }
  if (!isUuid(tagId)) {
    return { valid: false, reason: 'invalid_tag_id' };
  }
  if (!callAuth) {
    return { valid: false, reason: 'missing_call_auth' };
  }

  return {
    valid: true,
    reason: null,
    accountSid,
    applicationSid,
    callSid,
    fromClient,
    callerSid,
    tagId,
    callAuth,
  };
}

/**
 * Builds the list of strictly trusted webhook URLs for Twilio HMAC-SHA1 signature
 * validation. NEVER trusts client-supplied `Host`, `X-Forwarded-Host`, or
 * `X-Forwarded-Proto` headers.
 *
 * - In canonical production: validates against explicit `TWILIO_VOICE_WEBHOOK_URL`
 *   (if configured for a canonical production host) or canonical production `/api/voice`.
 * - In staging allowlist mode: validates against explicit `TWILIO_VOICE_WEBHOOK_URL`
 *   (if configured for a non-production staging HTTPS host) or the trusted staging
 *   origin `/api/voice`, automatically accounting for Vercel Protection Bypass for
 *   Automation (`?x-vercel-protection-bypass=<VERCEL_AUTOMATION_BYPASS_SECRET>`)
 *   without ever logging or exposing the bypass secret.
 */
export function buildTrustedVoiceWebhookUrls(env = process.env, guard = null) {
  const candidates = [];
  const addUnique = (urlStr) => {
    if (urlStr && !candidates.includes(urlStr)) {
      candidates.push(urlStr);
    }
  };

  const explicitWebhookUrl = String(env?.TWILIO_VOICE_WEBHOOK_URL || '').trim();
  const bypassSecret = String(env?.VERCEL_AUTOMATION_BYPASS_SECRET || '').trim();

  if (guard?.mode === 'production') {
    if (explicitWebhookUrl) {
      try {
        const parsed = new URL(explicitWebhookUrl);
        if (
          parsed.protocol === 'https:' &&
          CANONICAL_PROD_HOSTS.has(parsed.hostname.toLowerCase())
        ) {
          addUnique(parsed.toString());
        }
      } catch {
        // Ignore malformed explicit URL; fail closed if no valid candidates remain
      }
    }

    const configuredAppUrl = String(env?.NEXT_PUBLIC_APP_URL || '').trim();
    if (configuredAppUrl) {
      try {
        const parsed = new URL(configuredAppUrl);
        if (
          parsed.protocol === 'https:' &&
          CANONICAL_PROD_HOSTS.has(parsed.hostname.toLowerCase())
        ) {
          addUnique(`${parsed.origin}/api/voice`);
        }
      } catch {
        // Ignore malformed URL
      }
    }

    addUnique(`${CANONICAL_PRODUCTION_ORIGIN}/api/voice`);
    return candidates;
  }

  if (guard?.mode === 'staging_allowlist') {
    const appendBypassVariant = (baseUrlStr) => {
      if (!bypassSecret) return;
      try {
        const parsed = new URL(baseUrlStr);
        if (!parsed.searchParams.has('x-vercel-protection-bypass')) {
          parsed.searchParams.set('x-vercel-protection-bypass', bypassSecret);
          addUnique(parsed.toString());
        }
      } catch {
        // Ignore invalid URL
      }
    };

    if (explicitWebhookUrl) {
      try {
        const parsed = new URL(explicitWebhookUrl);
        const host = parsed.hostname.toLowerCase();
        if (parsed.protocol === 'https:' && !CANONICAL_PROD_HOSTS.has(host)) {
          addUnique(parsed.toString());
          appendBypassVariant(parsed.toString());
        }
      } catch {
        // Ignore malformed explicit URL
      }
    }

    if (guard.stagingOrigin) {
      const baseStagingUrl = `${guard.stagingOrigin}/api/voice`;
      // Prefer bypass-parameterized URL first when Vercel Deployment Protection bypass is configured
      appendBypassVariant(baseStagingUrl);
      addUnique(baseStagingUrl);
    }

    return candidates;
  }

  return [];
}

/**
 * Validates `X-Twilio-Signature` against trusted server-configured candidate URLs.
 * Fails closed when authToken, signature, validator, or trusted URLs are missing.
 */
export function verifyTwilioWebhookSignature({
  validateRequest,
  authToken,
  signature,
  candidateUrls,
  params,
} = {}) {
  if (
    typeof validateRequest !== 'function' ||
    typeof authToken !== 'string' ||
    !authToken.trim() ||
    typeof signature !== 'string' ||
    !signature.trim() ||
    !Array.isArray(candidateUrls) ||
    candidateUrls.length === 0
  ) {
    return { valid: false, reason: 'missing_signature_prerequisites' };
  }

  for (const candidateUrl of candidateUrls) {
    try {
      if (validateRequest(authToken, signature.trim(), candidateUrl, params || {})) {
        return { valid: true, reason: null };
      }
    } catch {
      // Continue checking remaining trusted candidates; fail closed if none pass
    }
  }

  return { valid: false, reason: 'invalid_twilio_signature' };
}

/**
 * Shared PostgreSQL rate limiting for voice endpoints.
 * Reuses `check_and_consume_scan_rate_limit` with `missBucket: null` so voice
 * buckets are completely isolated from QR enumeration counters while preserving
 * atomic cross-instance enforcement and fail-closed HTTP 503 behavior in staging/prod.
 */
export async function checkSharedVoiceRateLimit(
  rawKey,
  { supabase = null, bucket, limit, windowSeconds, secret, envOverride = null, nowMs = Date.now() } = {}
) {
  return checkSharedQrScanAllowed(rawKey, {
    supabase,
    bucket,
    limit,
    windowSeconds,
    missBucket: null,
    missLimit: 10,
    secret,
    envOverride,
    nowMs,
  });
}

function getLocalReplayStore() {
  if (!globalThis[VOICE_REPLAY_STORE_SYMBOL]) {
    globalThis[VOICE_REPLAY_STORE_SYMBOL] = {
      byJti: new Map(),
      byCallSid: new Map(),
    };
  }
  return globalThis[VOICE_REPLAY_STORE_SYMBOL];
}

function pruneLocalReplayStore(store, nowMs) {
  if (store.byJti.size < MAX_LOCAL_REPLAY_ENTRIES && store.byCallSid.size < MAX_LOCAL_REPLAY_ENTRIES) {
    return;
  }
  for (const [k, entry] of store.byJti.entries()) {
    if (entry.expiresAtMs <= nowMs) {
      store.byJti.delete(k);
    }
  }
  for (const [k, entry] of store.byCallSid.entries()) {
    if (entry.expiresAtMs <= nowMs) {
      store.byCallSid.delete(k);
    }
  }
}

export function resetVoiceReplayStore() {
  const store = getLocalReplayStore();
  store.byJti.clear();
  store.byCallSid.clear();
}

/**
 * Atomically claims a one-time call authorization (`jti`) for a specific Twilio `CallSid`.
 *
 * Outcomes:
 *   - `claimed`: First time this `(jti, CallSid)` is seen -> authorized for ONE outbound `<Dial>`.
 *   - `idempotent_retry`: Exact same `jti` AND exact same `CallSid` -> legitimate Twilio
 *     webhook retry; return valid non-dialing TwiML without duplicate outbound dialing or
 *     double-consuming rate limits.
 *   - `replay_rejected`: Same `jti` reused with a DIFFERENT `CallSid` -> replay attack blocked.
 *   - `duplicate_call_sid`: Same `CallSid` reused with a DIFFERENT `jti` -> duplicate call blocked.
 *   - `unavailable`: Shared PostgreSQL RPC failed in staging/production -> FAIL CLOSED (no dial).
 */
export async function claimVoiceCallAuthorization({
  supabase = null,
  jti,
  callSid,
  finderSid,
  ttlSeconds = VOICE_LIMITS.CALL_AUTH_REPLAY_RETENTION_SECONDS,
  secret,
  envOverride = null,
  nowMs = Date.now(),
} = {}) {
  const requireShared = shouldRequireSharedRateLimit(envOverride);

  let jtiHash;
  let callSidHash;
  let finderSidHash;
  try {
    jtiHash = hashRateLimitKey(`voice-jti:${jti}`, { secret });
    callSidHash = hashRateLimitKey(`voice-call:${callSid}`, { secret });
    finderSidHash = hashRateLimitKey(`voice-finder:${finderSid}`, { secret });
  } catch (err) {
    if (requireShared) {
      console.error('[voice] Replay hashing secret unavailable; failing closed:', err?.message);
      return { outcome: 'unavailable', source: 'fail_closed' };
    }
    return { outcome: 'unavailable', source: 'hash_error' };
  }

  if (supabase && typeof supabase.rpc === 'function') {
    try {
      const { data, error } = await supabase.rpc('claim_voice_call_authorization', {
        p_jti_hash: jtiHash,
        p_call_sid_hash: callSidHash,
        p_finder_sid_hash: finderSidHash,
        p_ttl_seconds: ttlSeconds,
      });

      const row = Array.isArray(data) ? data[0] : data;
      const outcome = row?.outcome;
      if (
        !error &&
        (outcome === 'claimed' ||
          outcome === 'idempotent_retry' ||
          outcome === 'replay_rejected' ||
          outcome === 'duplicate_call_sid')
      ) {
        return {
          outcome,
          attemptCount: Number(row.attempt_count) || 1,
          source: 'postgres',
        };
      }

      console.error(
        '[voice] Shared PostgreSQL claim_voice_call_authorization RPC error:',
        error?.message || 'Unexpected RPC response'
      );
    } catch (rpcErr) {
      console.error(
        '[voice] Shared PostgreSQL claim_voice_call_authorization RPC threw:',
        rpcErr?.message || rpcErr
      );
    }
  } else if (requireShared) {
    console.error('[voice] Shared PostgreSQL client unavailable for replay protection; failing closed.');
  }

  if (requireShared) {
    return { outcome: 'unavailable', source: 'fail_closed' };
  }

  // Strictly local non-deployed fallback for offline unit tests and local dev
  const store = getLocalReplayStore();
  pruneLocalReplayStore(store, nowMs);

  const existingByJti = store.byJti.get(jtiHash);
  if (existingByJti && existingByJti.expiresAtMs > nowMs) {
    if (existingByJti.callSidHash === callSidHash) {
      existingByJti.attemptCount += 1;
      return {
        outcome: 'idempotent_retry',
        attemptCount: existingByJti.attemptCount,
        source: 'local_memory_dev_fallback',
      };
    }
    return {
      outcome: 'replay_rejected',
      attemptCount: existingByJti.attemptCount,
      source: 'local_memory_dev_fallback',
    };
  }

  const existingByCallSid = store.byCallSid.get(callSidHash);
  if (existingByCallSid && existingByCallSid.expiresAtMs > nowMs) {
    return {
      outcome: 'duplicate_call_sid',
      attemptCount: existingByCallSid.attemptCount,
      source: 'local_memory_dev_fallback',
    };
  }

  const entry = {
    jtiHash,
    callSidHash,
    finderSidHash,
    attemptCount: 1,
    expiresAtMs: nowMs + ttlSeconds * 1000,
  };
  store.byJti.set(jtiHash, entry);
  store.byCallSid.set(callSidHash, entry);

  return {
    outcome: 'claimed',
    attemptCount: 1,
    source: 'local_memory_dev_fallback',
  };
}
