/**
 * Lightweight server-side rate limiting and QR enumeration abuse protection.
 *
 * Limitation (documented intentionally):
 * In-memory windows protect single-instance / warm serverless containers and local dev
 * without adding external infrastructure dependencies. Production multi-region deployments
 * should layer edge/WAF rate limiting (e.g. Vercel Firewall) on `/scan/*` and `/api/*`.
 */

const stores = new Map();
const MAX_KEYS_PER_BUCKET = 5000;

function getBucketStore(bucket) {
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

export function getClientIp(headersLike) {
  if (!headersLike) return 'unknown';
  const get = typeof headersLike.get === 'function'
    ? (name) => headersLike.get(name)
    : (name) => headersLike[name] || headersLike[name.toLowerCase()];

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
 * Dual-layer QR scan abuse protection:
 *  1. General scan rate cap (30 requests / 5 min per IP) so legitimate repeated scans work smoothly.
 *  2. Distinct-miss enumeration cap (10 distinct nonexistent QR identifiers / 10 min per IP)
 *     to block automated QR brute-force probing without disrupting real finders.
 */
export function checkQrScanAllowed(ip, { nowMs = Date.now(), limit = 30, windowMs = 5 * 60 * 1000, missLimit = 10, missWindowMs = 10 * 60 * 1000 } = {}) {
  const missStore = getBucketStore('qr-enum-misses');
  const missEntry = missStore.get(String(ip || 'unknown'));
  if (missEntry && missEntry.resetAt > nowMs && missEntry.misses.size >= missLimit) {
    return {
      allowed: false,
      reason: 'qr_enumeration_blocked',
      retryAfterSeconds: Math.max(1, Math.ceil((missEntry.resetAt - nowMs) / 1000)),
    };
  }

  const general = checkRateLimit('qr-scan-general', ip, { limit, windowMs, nowMs });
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

export function recordQrScanMiss(ip, identifier, { nowMs = Date.now(), missLimit = 10, missWindowMs = 10 * 60 * 1000 } = {}) {
  const missStore = getBucketStore('qr-enum-misses');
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

export function resetRateLimits() {
  stores.clear();
}
