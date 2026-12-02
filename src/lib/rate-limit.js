import crypto from 'node:crypto';
import { resolveAppEnvironment } from './app-env.js';

/**
 * Shared PostgreSQL-backed rate limiting & QR enumeration abuse protection,
 * with process-shared `globalThis` memory store for local development/tests
 * and secondary non-scan per-instance throttles.
 *
 * Security guarantees:
 *   - Uses keyed HMAC-SHA256 hashes (domain-separated from Finder session tokens)
 *     so raw IP addresses and raw attempted QR identifiers are NEVER persisted.
 *   - Shared PostgreSQL RPCs (`check_and_consume_scan_rate_limit`,
 *     `record_scan_enumeration_miss`) enforce limits atomically across all Vercel
 *     serverless instances and cold starts.
 *   - In staging and production, failures of the shared PostgreSQL rate-limiting
 *     service FAIL CLOSED (HTTP 503) and NEVER silently fall back to instance-local
 *     memory.
 *   - Separate general buckets (`qr-scan-page` vs `qr-scan-session`) prevent
 *     double-counting a single legitimate QR scan while sharing one
 *     `qr-enum-misses` enumeration counter (10 distinct nonexistent QR misses / 10 min).
 */

const GLOBAL_STORE_SYMBOL = Symbol.for('back2me.rateLimitStores.v1');
const MAX_KEYS_PER_BUCKET = 5000;

export const DEFAULT_SCAN_PAGE_LIMIT = 60; // 60 legitimate scans / 5 min per NAT IP (shared Wi-Fi friendly)
export const DEFAULT_SCAN_SESSION_LIMIT = 60; // 60 session inits / 5 min per NAT IP (no double-count with page)
export const DEFAULT_SCAN_WINDOW_SECONDS = 300; // 5 minutes
export const DEFAULT_QR_MISS_LIMIT = 10; // 10 distinct nonexistent QR attempts
export const DEFAULT_QR_MISS_WINDOW_SECONDS = 600; // 10 minutes

function getStoresMap() {
  if (!globalThis[GLOBAL_STORE_SYMBOL]) {
    globalThis[GLOBAL_STORE_SYMBOL] = new Map();
  }
  return globalThis[GLOBAL_STORE_SYMBOL];
}

function getBucketStore(bucket) {
  const stores = getStoresMap();
  let store = stores.get(bucket);
  if (!store) {
    store = new Map();
    stores.set(bucket, store);
  }
  return store;
}

function pruneBucket(store, nowMs) {
  if (store.size < MAX_KEYS_PER_BUCKET) return;
  for (const [k, entry] of store.entries()) {
    if (entry.resetAt <= nowMs) {
      store.delete(k);
    }
  }
}

function getRateLimitHmacKey(overrideSecret) {
  const rawSecret =
    overrideSecret ||
    process.env.RATE_LIMIT_HASH_SECRET ||
    process.env.FINDER_SESSION_SECRET ||
    process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!rawSecret) {
    throw new Error('Server rate-limit hashing secret is not configured.');
  }

  return crypto
    .createHash('sha256')
    .update(`back2me-rate-limit-v1:${rawSecret}`)
    .digest();
}

/**
 * Produces a 64-char hex keyed HMAC-SHA256 digest of a rate-limit key (e.g. IP).
 * Raw client IPs are never stored in PostgreSQL.
 */
export function hashRateLimitKey(rawKey, { secret } = {}) {
  const normalized = String(rawKey || 'unknown').trim().toLowerCase().slice(0, 256);
  return crypto
    .createHmac('sha256', getRateLimitHmacKey(secret))
    .update(`key:${normalized}`)
    .digest('hex');
}

/**
 * Produces a 64-char hex keyed HMAC-SHA256 digest of an attempted QR identifier.
 * Raw attempted QR strings are never stored in PostgreSQL.
 */
export function hashAttemptedIdentifier(rawIdentifier, { secret } = {}) {
  const normalized = String(rawIdentifier || '').trim().toUpperCase().slice(0, 128);
  return crypto
    .createHmac('sha256', getRateLimitHmacKey(secret))
    .update(`id:${normalized}`)
    .digest('hex');
}

/**
 * Determines whether shared PostgreSQL rate limiting is mandatory (fail-closed).
 * Returns true in production, staging, preview, or any Vercel / NODE_ENV=production
 * runtime so deployed environments NEVER silently fall back to instance-local memory.
 */
export function shouldRequireSharedRateLimit(envOverride = null) {
  const envObj = envOverride || process.env;
  const resolved = resolveAppEnvironment(envOverride);
  if (resolved.isProduction || resolved.isStaging) return true;
  if (String(envObj.VERCEL || '').trim() === '1') return true;
  const vercelEnv = String(envObj.VERCEL_ENV || '').trim().toLowerCase();
  if (vercelEnv === 'production' || vercelEnv === 'preview') return true;
  if (String(envObj.NODE_ENV || '').trim().toLowerCase() === 'production') return true;
  return false;
}

export function getClientIp(headersLike) {
  if (!headersLike) return 'unknown';
  const get = typeof headersLike.get === 'function'
    ? (name) => headersLike.get(name)
    : (name) => headersLike[name] || headersLike[name.toLowerCase()];

  // Prefer Vercel's edge-populated header when deployed on Vercel
  const vercelForwarded = get('x-vercel-forwarded-for');
  if (vercelForwarded && typeof vercelForwarded === 'string') {
    const first = vercelForwarded.split(',')[0].trim();
    if (first) return first;
  }

  const forwarded = get('x-forwarded-for');
  if (forwarded && typeof forwarded === 'string') {
    const first = forwarded.split(',')[0].trim();
    if (first) return first;
  }
  const realIp = get('x-real-ip');
  if (realIp && typeof realIp === 'string') {
    return realIp.trim();
  }
  return 'unknown';
}

export function checkRateLimit(bucket, key, { limit, windowMs, nowMs = Date.now() }) {
  const store = getBucketStore(bucket);
  pruneBucket(store, nowMs);

  const normalizedKey = String(key || 'unknown');
  const existing = store.get(normalizedKey);

  if (!existing || existing.resetAt <= nowMs) {
    const next = { count: 1, resetAt: nowMs + windowMs };
    store.set(normalizedKey, next);
    return {
      allowed: true,
      remaining: Math.max(0, limit - 1),
      retryAfterSeconds: Math.ceil(windowMs / 1000),
    };
  }

  if (existing.count >= limit) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000)),
    };
  }

  existing.count += 1;
  return {
    allowed: true,
    remaining: Math.max(0, limit - existing.count),
    retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000)),
  };
}

/**
 * Local in-process QR scan rate check (process-shared via globalThis).
 * Used ONLY for offline unit tests and non-deployed local development fallback.
 */
export function checkQrScanAllowed(
  ip,
  {
    bucket = 'qr-scan-general',
    missBucket = 'qr-enum-misses',
    nowMs = Date.now(),
    limit = 30,
    windowMs = 5 * 60 * 1000,
    missLimit = DEFAULT_QR_MISS_LIMIT,
  } = {}
) {
  const missStore = getBucketStore(missBucket);
  const missEntry = missStore.get(String(ip || 'unknown'));
  if (missEntry && missEntry.resetAt > nowMs && missEntry.misses.size >= missLimit) {
    return {
      allowed: false,
      reason: 'qr_enumeration_blocked',
      retryAfterSeconds: Math.max(1, Math.ceil((missEntry.resetAt - nowMs) / 1000)),
    };
  }

  const general = checkRateLimit(bucket, ip, { limit, windowMs, nowMs });
  if (!general.allowed) {
    return {
      allowed: false,
      reason: 'rate_limit_exceeded',
      retryAfterSeconds: general.retryAfterSeconds,
    };
  }

  return {
    allowed: true,
    remaining: general.remaining,
    retryAfterSeconds: general.retryAfterSeconds,
  };
}

export function recordQrScanMiss(
  ip,
  identifier,
  {
    missBucket = 'qr-enum-misses',
    nowMs = Date.now(),
    missLimit = DEFAULT_QR_MISS_LIMIT,
    missWindowMs = DEFAULT_QR_MISS_WINDOW_SECONDS * 1000,
  } = {}
) {
  const missStore = getBucketStore(missBucket);
  pruneBucket(missStore, nowMs);

  const key = String(ip || 'unknown');
  const normId = String(identifier || '').trim().toUpperCase().slice(0, 128);
  let entry = missStore.get(key);

  if (!entry || entry.resetAt <= nowMs) {
    entry = { misses: new Set(), resetAt: nowMs + missWindowMs };
    missStore.set(key, entry);
  }
  if (normId) {
    entry.misses.add(normId);
  }

  return {
    distinctMisses: entry.misses.size,
    blocked: entry.misses.size >= missLimit,
    retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - nowMs) / 1000)),
  };
}

/**
 * Shared PostgreSQL-backed atomic QR scan rate-limit gate.
 *
 * - Enforces limits across all Vercel serverless instances and cold starts.
 * - Uses keyed HMAC-SHA256 IP hashes (never stores raw IPs).
 * - In staging & production, fails CLOSED (statusCode 503) if the shared
 *   PostgreSQL RPC fails — NEVER silently falls back to instance-local memory.
 */
export async function checkSharedQrScanAllowed(
  rawKey,
  {
    supabase = null,
    bucket = 'qr-scan-page',
    limit = DEFAULT_SCAN_PAGE_LIMIT,
    windowSeconds = DEFAULT_SCAN_WINDOW_SECONDS,
    missBucket = 'qr-enum-misses',
    missLimit = DEFAULT_QR_MISS_LIMIT,
    secret,
    envOverride = null,
    nowMs = Date.now(),
  } = {}
) {
  const requireShared = shouldRequireSharedRateLimit(envOverride);

  let keyHash;
  try {
    keyHash = hashRateLimitKey(rawKey, { secret });
  } catch (hashErr) {
    if (requireShared) {
      console.error('[rate-limit] Keyed hashing secret unavailable; failing closed:', hashErr?.message);
      return {
        allowed: false,
        reason: 'rate_limit_service_unavailable',
        statusCode: 503,
        retryAfterSeconds: 30,
        source: 'fail_closed',
      };
    }
    const local = checkQrScanAllowed(rawKey, {
      bucket,
      missBucket,
      nowMs,
      limit,
      windowMs: windowSeconds * 1000,
      missLimit,
    });
    return { ...local, statusCode: local.allowed ? 200 : 429, source: 'local_memory_dev_fallback' };
  }

  if (supabase && typeof supabase.rpc === 'function') {
    try {
      const { data, error } = await supabase.rpc('check_and_consume_scan_rate_limit', {
        p_bucket: bucket,
        p_key_hash: keyHash,
        p_limit: limit,
        p_window_seconds: windowSeconds,
        p_miss_bucket: missBucket,
        p_miss_limit: missLimit,
      });

      const row = Array.isArray(data) ? data[0] : data;
      if (!error && row && typeof row.allowed === 'boolean') {
        return {
          allowed: row.allowed,
          reason: row.reason || null,
          remaining: typeof row.remaining === 'number' ? row.remaining : 0,
          retryAfterSeconds: Math.max(1, Number(row.retry_after_seconds) || 1),
          statusCode: row.allowed ? 200 : 429,
          source: 'postgres',
        };
      }

      console.error('[rate-limit] Shared PostgreSQL rate-limit RPC error:', error?.message || 'Empty RPC response');
    } catch (rpcErr) {
      console.error('[rate-limit] Shared PostgreSQL rate-limit RPC threw:', rpcErr?.message || rpcErr);
    }
  } else if (requireShared) {
    console.error('[rate-limit] Shared PostgreSQL client unavailable; failing closed.');
  }

  if (requireShared) {
    return {
      allowed: false,
      reason: 'rate_limit_service_unavailable',
      statusCode: 503,
      retryAfterSeconds: 30,
      source: 'fail_closed',
    };
  }

  console.warn('[rate-limit] Local non-production fallback to globalThis memory store.');
  const local = checkQrScanAllowed(keyHash, {
    bucket,
    missBucket,
    nowMs,
    limit,
    windowMs: windowSeconds * 1000,
    missLimit,
  });
  return { ...local, statusCode: local.allowed ? 200 : 429, source: 'local_memory_dev_fallback' };
}

/**
 * Shared PostgreSQL-backed atomic QR enumeration miss recorder.
 * Stores ONLY keyed HMAC-SHA256 hashes of IP and attempted QR identifier.
 */
export async function recordSharedQrScanMiss(
  rawKey,
  rawIdentifier,
  {
    supabase = null,
    missBucket = 'qr-enum-misses',
    missLimit = DEFAULT_QR_MISS_LIMIT,
    missWindowSeconds = DEFAULT_QR_MISS_WINDOW_SECONDS,
    secret,
    envOverride = null,
    nowMs = Date.now(),
  } = {}
) {
  const requireShared = shouldRequireSharedRateLimit(envOverride);

  let keyHash;
  let identifierHash;
  try {
    keyHash = hashRateLimitKey(rawKey, { secret });
    identifierHash = hashAttemptedIdentifier(rawIdentifier, { secret });
  } catch (hashErr) {
    if (requireShared) {
      console.error('[rate-limit] Keyed hashing secret unavailable while recording miss:', hashErr?.message);
      return { ok: false, distinctMisses: 0, blocked: false, retryAfterSeconds: 30, source: 'fail_closed' };
    }
    const local = recordQrScanMiss(rawKey, rawIdentifier, {
      missBucket,
      nowMs,
      missLimit,
      missWindowMs: missWindowSeconds * 1000,
    });
    return { ok: true, ...local, source: 'local_memory_dev_fallback' };
  }

  if (supabase && typeof supabase.rpc === 'function') {
    try {
      const { data, error } = await supabase.rpc('record_scan_enumeration_miss', {
        p_key_hash: keyHash,
        p_identifier_hash: identifierHash,
        p_miss_limit: missLimit,
        p_window_seconds: missWindowSeconds,
        p_bucket: missBucket,
      });

      const row = Array.isArray(data) ? data[0] : data;
      if (!error && row && typeof row.blocked === 'boolean') {
        return {
          ok: true,
          distinctMisses: Number(row.distinct_misses) || 0,
          blocked: row.blocked,
          retryAfterSeconds: Math.max(1, Number(row.retry_after_seconds) || 1),
          source: 'postgres',
        };
      }

      console.error('[rate-limit] Shared PostgreSQL record-miss RPC error:', error?.message || 'Empty RPC response');
    } catch (rpcErr) {
      console.error('[rate-limit] Shared PostgreSQL record-miss RPC threw:', rpcErr?.message || rpcErr);
    }
  }

  if (requireShared) {
    return {
      ok: false,
      distinctMisses: 0,
      blocked: false,
      retryAfterSeconds: 30,
      source: 'postgres_error',
    };
  }

  const local = recordQrScanMiss(keyHash, identifierHash, {
    missBucket,
    nowMs,
    missLimit,
    missWindowMs: missWindowSeconds * 1000,
  });
  return { ok: true, ...local, source: 'local_memory_dev_fallback' };
}

export function resetRateLimits() {
  getStoresMap().clear();
}
