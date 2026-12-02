/**
 * Back2Me Global — Offline Scan RPC Lockdown, Generic Metadata & Shared PG Rate-Limit Suite
 *
 * Strictly offline (zero network calls, zero live DB connections).
 * Tests:
 *   1. Keyed HMAC-SHA256 hashing of IP keys and attempted QR identifiers (zero raw storage).
 *   2. Mandatory fail-closed behavior in staging and production when shared PG rate limiting fails.
 *   3. Cross-endpoint / cross-instance atomic PG rate-limit simulation:
 *      - Shared Wi-Fi allowance (no double-counting between scan page & session API).
 *      - Shared 10-distinct-miss QR enumeration blocking across both endpoints.
 *      - Duplicate nonexistent code attempts do not inflate distinct miss counts.
 *      - Concurrent requests serialize atomically without race bypass.
 *      - Expired window resets and bounded cleanup.
 *   4. Generic privacy-safe metadata on /scan/* (no dynamic tag title/OG/Twitter leaks, noindex).
 *   5. Server-side-only RPC lockdown & authenticated unactivated-only /api/tags/activate GET resolver.
 *   6. Preservation of chat polling, location consent, and voice routes (zero QR enumeration interference).
 *   7. SQL migration & read-only verification script structural and effective-privilege assertions.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function test(category, name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ [${category}] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ❌ [${category}] ${name}\n     -> ${err.message}`);
  }
}

function readSource(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

/**
 * In-memory simulation of the PostgreSQL `public.scan_rate_limits` table and its
 * three atomic RPCs (`check_and_consume_scan_rate_limit`,
 * `record_scan_enumeration_miss`, `cleanup_expired_scan_rate_limits`), enforcing
 * the exact same 64-char hex HMAC validation and row-level bounds.
 */
function createMockSharedRateLimitDb() {
  const rows = new Map(); // `${bucket}:${key_hash}` -> row
  let nowMs = Date.parse('2026-12-01T12:00:00.000Z');
  const HEX64 = /^[a-f0-9]{64}$/;

  return {
    rows,
    setNow(ms) {
      nowMs = ms;
    },
    advanceSeconds(sec) {
      nowMs += sec * 1000;
    },
    async rpc(name, params) {
      if (name === 'check_and_consume_scan_rate_limit') {
        const { p_bucket, p_key_hash, p_limit = 60, p_window_seconds = 300, p_miss_bucket = 'qr-enum-misses', p_miss_limit = 10 } = params;
        if (!HEX64.test(p_key_hash || '')) {
          return { data: null, error: { message: 'Rate-limit key must be a 64-char hex HMAC digest' } };
        }

        // 1. Check shared enumeration miss bucket first
        if (p_miss_bucket) {
          const missRow = rows.get(`${p_miss_bucket}:${p_key_hash}`);
          if (missRow && missRow.window_expires_at > nowMs && missRow.missed_hashes.length >= p_miss_limit) {
            return {
              data: [
                {
                  allowed: false,
                  reason: 'qr_enumeration_blocked',
                  remaining: 0,
                  retry_after_seconds: Math.max(1, Math.ceil((missRow.window_expires_at - nowMs) / 1000)),
                },
              ],
              error: null,
            };
          }
        }

        // 2. Atomic upsert for requested general bucket
        const k = `${p_bucket}:${p_key_hash}`;
        let existing = rows.get(k);
        if (!existing || existing.window_expires_at <= nowMs) {
          existing = {
            bucket: p_bucket,
            key_hash: p_key_hash,
            hit_count: 1,
            missed_hashes: [],
            window_started_at: nowMs,
            window_expires_at: nowMs + p_window_seconds * 1000,
          };
          rows.set(k, existing);
        } else {
          existing.hit_count = Math.min(existing.hit_count + 1, p_limit + 1);
        }

        if (existing.hit_count > p_limit) {
          return {
            data: [
              {
                allowed: false,
                reason: 'rate_limit_exceeded',
                remaining: 0,
                retry_after_seconds: Math.max(1, Math.ceil((existing.window_expires_at - nowMs) / 1000)),
              },
            ],
            error: null,
          };
        }

        return {
          data: [
            {
              allowed: true,
              reason: null,
              remaining: Math.max(0, p_limit - existing.hit_count),
              retry_after_seconds: Math.max(1, Math.ceil((existing.window_expires_at - nowMs) / 1000)),
            },
          ],
          error: null,
        };
      }

      if (name === 'record_scan_enumeration_miss') {
        const { p_key_hash, p_identifier_hash, p_miss_limit = 10, p_window_seconds = 600, p_bucket = 'qr-enum-misses' } = params;
        if (!HEX64.test(p_key_hash || '') || !HEX64.test(p_identifier_hash || '')) {
          return { data: null, error: { message: 'Hashes must be 64-char hex HMAC digests' } };
        }
        const maxStored = Math.min(p_miss_limit + 1, 50);
        const k = `${p_bucket}:${p_key_hash}`;
        let existing = rows.get(k);
        if (!existing || existing.window_expires_at <= nowMs) {
          existing = {
            bucket: p_bucket,
            key_hash: p_key_hash,
            hit_count: 1,
            missed_hashes: [p_identifier_hash],
            window_started_at: nowMs,
            window_expires_at: nowMs + p_window_seconds * 1000,
          };
          rows.set(k, existing);
        } else {
          if (!existing.missed_hashes.includes(p_identifier_hash) && existing.missed_hashes.length < maxStored) {
            existing.missed_hashes.push(p_identifier_hash);
          }
          existing.hit_count = existing.missed_hashes.length;
        }
        return {
          data: [
            {
              distinct_misses: existing.missed_hashes.length,
              blocked: existing.missed_hashes.length >= p_miss_limit,
              retry_after_seconds: Math.max(1, Math.ceil((existing.window_expires_at - nowMs) / 1000)),
            },
          ],
          error: null,
        };
      }

      throw new Error(`Unexpected RPC: ${name}`);
    },
  };
}

function loadRouteModuleWithMocks(relPath, mockMap, exportNames) {
  const fullPath = path.join(ROOT, relPath);
  const src = fs.readFileSync(fullPath, 'utf8');
  const transformed = src
    .replace(/import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"];?/g, (_, names, spec) => {
      const cleaned = names.replace(/\s+as\s+/g, ': ');
      return `const {${cleaned}} = require('${spec}');`;
    })
    .replace(/export\s+async\s+function\s+(\w+)/g, 'async function $1')
    .concat(`\nmodule.exports = { ${exportNames.join(', ')} };\n`);

  const mod = new Module(fullPath, module);
  mod.filename = fullPath;
  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mockMap, request)) {
      return mockMap[request];
    }
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    mod._compile(transformed, fullPath);
    return mod.exports;
  } finally {
    Module._load = origLoad;
  }
}

async function main() {
  console.log('\n══════════════════════════════════════════════════════════════');
  console.log(' Back2Me Global — Scan RPC Lockdown & Shared PG Rate-Limit');
  console.log(' (Unit + Mocked Concurrency + SQL Contract — Zero Network)');
  console.log('══════════════════════════════════════════════════════════════\n');

  const rateLimit = await import(pathToFileURL(path.join(ROOT, 'src/lib/rate-limit.js')).href);
  const finderSession = await import(pathToFileURL(path.join(ROOT, 'src/lib/finder-session.js')).href);
  const TEST_SECRET = 'offline-test-rate-limit-secret-only';

  // ── 1. Keyed Hashing & Zero Raw IP / Raw QR Persistence ───────────────────
  console.log('── 1. Keyed HMAC Hashing & Fail-Closed Environment Policy ──');

  await test('KEYED-HASHING', 'IP keys and attempted QR codes are hashed via keyed HMAC-SHA256; never stored raw', () => {
    const ipHashA = rateLimit.hashRateLimitKey('203.0.113.42', { secret: TEST_SECRET });
    const ipHashB = rateLimit.hashRateLimitKey('203.0.113.42', { secret: 'different-secret' });
    const qrHash = rateLimit.hashAttemptedIdentifier('b2m-dev-0001', { secret: TEST_SECRET });
    const qrHashUpper = rateLimit.hashAttemptedIdentifier('B2M-DEV-0001', { secret: TEST_SECRET });

    assert.match(ipHashA, /^[a-f0-9]{64}$/);
    assert.match(qrHash, /^[a-f0-9]{64}$/);
    assert.notEqual(ipHashA, ipHashB, 'Different secrets must produce different keyed hashes');
    assert.equal(qrHash, qrHashUpper, 'QR identifier hashing must normalize case');
    assert.ok(!ipHashA.includes('203.0.113'), 'Hash must never contain raw IP');
    assert.ok(!qrHash.includes('B2M'), 'Hash must never contain raw QR');
  });

  await test('FAIL-CLOSED-STAGING-PROD', 'Staging and production NEVER silently fall back to instance-local memory on shared DB failure', async () => {
    const stagingEnv = { NODE_ENV: 'production', VERCEL: '1', VERCEL_ENV: 'production', NEXT_PUBLIC_APP_ENV: 'staging', NEXT_PUBLIC_APP_URL: 'https://back2me-web-staging.vercel.app' };
    const prodEnv = { NODE_ENV: 'production', VERCEL: '1', VERCEL_ENV: 'production', NEXT_PUBLIC_APP_URL: 'https://www.back2meglobal.com' };
    const localDevEnv = { NODE_ENV: 'development', NEXT_PUBLIC_APP_URL: 'http://localhost:3000' };

    assert.equal(rateLimit.shouldRequireSharedRateLimit(stagingEnv), true);
    assert.equal(rateLimit.shouldRequireSharedRateLimit(prodEnv), true);
    assert.equal(rateLimit.shouldRequireSharedRateLimit(localDevEnv), false);

    const brokenDb = {
      rpc: async () => ({ data: null, error: { message: 'connection timeout' } }),
    };

    const stagingRes = await rateLimit.checkSharedQrScanAllowed('198.51.100.10', {
      supabase: brokenDb,
      secret: TEST_SECRET,
      envOverride: stagingEnv,
    });
    assert.equal(stagingRes.allowed, false);
    assert.equal(stagingRes.statusCode, 503);
    assert.equal(stagingRes.reason, 'rate_limit_service_unavailable');
    assert.equal(stagingRes.source, 'fail_closed');

    const prodRes = await rateLimit.checkSharedQrScanAllowed('198.51.100.10', {
      supabase: { rpc: async () => { throw new Error('ECONNRESET'); } },
      secret: TEST_SECRET,
      envOverride: prodEnv,
    });
    assert.equal(prodRes.allowed, false);
    assert.equal(prodRes.statusCode, 503);
    assert.equal(prodRes.source, 'fail_closed');
  });

  // ── 2. Shared Cross-Endpoint Rate Limiting & Legitimate Wi-Fi Usage ───────
  console.log('\n── 2. Shared PostgreSQL Rate Limiting, Concurrency & Shared Wi-Fi ──');

  await test('NO-DOUBLE-COUNT-AND-SHARED-WIFI', 'Legitimate QR scan (page + session API) is never double-counted and supports shared airport/hotel Wi-Fi', async () => {
    const db = createMockSharedRateLimitDb();
    const airportIp = '198.51.100.200';
    const prodEnv = { NODE_ENV: 'production', VERCEL: '1', NEXT_PUBLIC_APP_URL: 'https://www.back2meglobal.com' };

    // Simulate 50 legitimate finders on the same airport Wi-Fi scanning real tags (each hits page + session API = 100 total calls)
    for (let i = 0; i < 50; i++) {
      const pageGate = await rateLimit.checkSharedQrScanAllowed(airportIp, {
        supabase: db,
        bucket: 'qr-scan-page',
        limit: 60,
        windowSeconds: 300,
        secret: TEST_SECRET,
        envOverride: prodEnv,
      });
      const sessGate = await rateLimit.checkSharedQrScanAllowed(airportIp, {
        supabase: db,
        bucket: 'qr-scan-session',
        limit: 60,
        windowSeconds: 300,
        secret: TEST_SECRET,
        envOverride: prodEnv,
      });
      assert.equal(pageGate.allowed, true, `Airport scan ${i + 1} page must succeed`);
      assert.equal(sessGate.allowed, true, `Airport scan ${i + 1} session must succeed`);
      assert.equal(pageGate.remaining, 60 - (i + 1), 'Page bucket must not be double-counted by session API');
      assert.equal(sessGate.remaining, 60 - (i + 1), 'Session bucket must not be double-counted by page');
    }

    // Verify zero raw IPs stored in DB rows
    for (const row of db.rows.values()) {
      assert.ok(!row.key_hash.includes('198.51.100.200'), 'DB row must never store raw IP');
      assert.match(row.key_hash, /^[a-f0-9]{64}$/);
    }
  });

  await test('CROSS-ENDPOINT-ENUM-BLOCK', '10 distinct misses across /scan/[tagId] and /api/scan/session block BOTH endpoints atomically; duplicate misses do not inflate count', async () => {
    const db = createMockSharedRateLimitDb();
    const attackerIp = '203.0.113.99';
    const prodEnv = { NODE_ENV: 'production', VERCEL: '1', NEXT_PUBLIC_APP_URL: 'https://www.back2meglobal.com' };

    // 5 misses on page + 5 duplicate repeats of the same code (must stay at 5 distinct misses!)
    for (let i = 1; i <= 5; i++) {
      await rateLimit.recordSharedQrScanMiss(attackerIp, `B2M-BAD-${i}`, { supabase: db, secret: TEST_SECRET, envOverride: prodEnv });
      const dup = await rateLimit.recordSharedQrScanMiss(attackerIp, `B2M-BAD-${i}`, { supabase: db, secret: TEST_SECRET, envOverride: prodEnv });
      assert.equal(dup.distinctMisses, i, 'Duplicate nonexistent code must not inflate distinct miss count');
      assert.equal(dup.blocked, false);
    }

    // 5 more distinct misses (simulating split probes via /api/scan/session) -> reaches 10!
    for (let i = 6; i <= 10; i++) {
      const rec = await rateLimit.recordSharedQrScanMiss(attackerIp, `B2M-BAD-${i}`, { supabase: db, secret: TEST_SECRET, envOverride: prodEnv });
      assert.equal(rec.distinctMisses, i);
      assert.equal(rec.blocked, i >= 10);
    }

    // BOTH /scan/[tagId] (qr-scan-page) AND /api/scan/session (qr-scan-session) are now blocked with 429!
    const [pageCheck, sessCheck] = await Promise.all([
      rateLimit.checkSharedQrScanAllowed(attackerIp, { supabase: db, bucket: 'qr-scan-page', secret: TEST_SECRET, envOverride: prodEnv }),
      rateLimit.checkSharedQrScanAllowed(attackerIp, { supabase: db, bucket: 'qr-scan-session', secret: TEST_SECRET, envOverride: prodEnv }),
    ]);
    assert.equal(pageCheck.allowed, false);
    assert.equal(pageCheck.reason, 'qr_enumeration_blocked');
    assert.equal(pageCheck.statusCode, 429);
    assert.equal(sessCheck.allowed, false);
    assert.equal(sessCheck.reason, 'qr_enumeration_blocked');
    assert.equal(sessCheck.statusCode, 429);

    // Verify ZERO raw attempted QR codes stored in DB
    for (const row of db.rows.values()) {
      for (const h of row.missed_hashes) {
        assert.match(h, /^[a-f0-9]{64}$/);
        assert.ok(!h.includes('B2M-BAD'));
      }
    }

    // After 10-minute window expires, attacker IP resets cleanly
    db.advanceSeconds(601);
    const afterExpiry = await rateLimit.checkSharedQrScanAllowed(attackerIp, { supabase: db, bucket: 'qr-scan-page', secret: TEST_SECRET, envOverride: prodEnv });
    assert.equal(afterExpiry.allowed, true);
  });

  await test('CONCURRENT-LIMIT-ATOMIC', 'Concurrent requests exceeding bucket limit serialize atomically with exact allowed count', async () => {
    const db = createMockSharedRateLimitDb();
    const prodEnv = { NODE_ENV: 'production', VERCEL: '1', NEXT_PUBLIC_APP_URL: 'https://www.back2meglobal.com' };
    const results = await Promise.all(
      Array.from({ length: 15 }, () =>
        rateLimit.checkSharedQrScanAllowed('198.51.100.55', {
          supabase: db,
          bucket: 'qr-scan-session',
          limit: 10,
          windowSeconds: 300,
          secret: TEST_SECRET,
          envOverride: prodEnv,
        })
      )
    );
    const allowedCount = results.filter((r) => r.allowed).length;
    const blockedCount = results.filter((r) => !r.allowed && r.statusCode === 429).length;
    assert.equal(allowedCount, 10, 'Exactly 10 concurrent requests should be allowed');
    assert.equal(blockedCount, 5, 'Exactly 5 concurrent requests should be blocked with 429');
  });

  // ── 3. Authenticated /api/tags/activate GET Resolver ──────────────────────
  console.log('\n── 3. Authenticated Unactivated-Only Tag Activation Resolver ──');

  await test('ACTIVATE-GET-AUTH', 'GET /api/tags/activate requires auth, validates UUID, blocks active/deactivated tags, and resolves only unactivated tags', async () => {
    let mockUser = null;
    const db = createMockSharedRateLimitDb();
    const TAG_UNACT = '11111111-1111-4111-8111-111111111111';
    const TAG_ACTIVE = '22222222-2222-4222-8222-222222222222';
    const TAG_DEACT = '33333333-3333-4333-8333-333333333333';
    const tagMap = new Map([
      [TAG_UNACT, { qr_code: 'B2M-UNACT-0001', status: 'shipped' }],
      [TAG_ACTIVE, { qr_code: 'B2M-ACTIVE-0001', status: 'active' }],
      [TAG_DEACT, { qr_code: 'B2M-DEACT-0001', status: 'deactivated' }],
    ]);

    const activateRoute = loadRouteModuleWithMocks(
      'src/app/api/tags/activate/route.js',
      {
        'next/server': {
          NextResponse: { json: (data, init = {}) => ({ status: init.status || 200, data }) },
        },
        '@/lib/supabase/server': {
          createClient: async () => ({
            auth: { getUser: async () => ({ data: { user: mockUser }, error: null }) },
          }),
          createAdminClient: () => ({
            rpc: (fn, args) => db.rpc(fn, args),
            from: () => ({
              select: () => ({
                eq: (_, val) => ({
                  maybeSingle: async () => ({ data: tagMap.get(val) || null, error: null }),
                }),
              }),
            }),
          }),
        },
        '@/lib/finder-session': finderSession,
        '@/lib/rate-limit': {
          ...rateLimit,
          checkSharedQrScanAllowed: (k, opts) => rateLimit.checkSharedQrScanAllowed(k, { ...opts, secret: TEST_SECRET }),
          recordSharedQrScanMiss: (k, id, opts) => rateLimit.recordSharedQrScanMiss(k, id, { ...opts, secret: TEST_SECRET }),
        },
      },
      ['GET', 'POST']
    );

    const makeGet = (id) => ({
      url: `http://localhost:3000/api/tags/activate?id=${encodeURIComponent(id)}`,
      headers: new Map([['x-forwarded-for', '198.51.100.12']]),
    });

    // Unauthenticated -> 401
    assert.equal((await activateRoute.GET(makeGet(TAG_UNACT))).status, 401);

    // Authenticated with invalid UUID -> 400
    mockUser = { id: 'owner-1' };
    assert.equal((await activateRoute.GET(makeGet('not-a-uuid'))).status, 400);

    // Active & deactivated tags -> 404 (cannot enumerate other owners' tags)
    assert.equal((await activateRoute.GET(makeGet(TAG_ACTIVE))).status, 404);
    assert.equal((await activateRoute.GET(makeGet(TAG_DEACT))).status, 404);

    // Unactivated tag -> 200 with qrCode
    const ok = await activateRoute.GET(makeGet(TAG_UNACT));
    assert.equal(ok.status, 200);
    assert.equal(ok.data.qrCode, 'B2M-UNACT-0001');
  });

  await test('TRANSIENT-DB-ERROR-SCAN-SESSION', 'POST /api/scan/session returns 503 with 0 misses on DB error/throw, 404 + miss on nonexistent QR, and 200 on valid QR', async () => {
    const db = createMockSharedRateLimitDb();
    let mode = 'db_error'; // 'db_error' | 'throw_error' | 'not_found' | 'valid'
    let recordedMisses = 0;

    const sessionRoute = loadRouteModuleWithMocks(
      'src/app/api/scan/session/route.js',
      {
        'next/server': {
          NextResponse: {
            json: (data, init = {}) => ({
              status: init.status || 200,
              headers: init.headers || {},
              data,
              cookies: { set: () => {} },
            }),
          },
          after: () => {},
        },
        'next/headers': {
          cookies: async () => ({ get: () => undefined }),
        },
        '@/lib/supabase/server': {
          createAdminClient: () => ({
            rpc: (fn, args) => {
              if (fn === 'get_public_tag_scan') {
                return {
                  maybeSingle: async () => {
                    if (mode === 'db_error') return { data: null, error: { message: 'PostgREST transient timeout' } };
                    if (mode === 'throw_error') throw new Error('ECONNRESET');
                    if (mode === 'not_found') return { data: null, error: null };
                    return {
                      data: {
                        id: '11111111-1111-4111-8111-111111111111',
                        qr_code: 'B2M-DEV-0001',
                        type: 'wristband',
                        status: 'active',
                        owner_first_name: 'Alex',
                      },
                      error: null,
                    };
                  },
                };
              }
              return db.rpc(fn, args);
            },
          }),
        },
        '@/lib/email-service': { sendOwnerScanAlertEmail: async () => {} },
        '@/lib/finder-session': {
          ...finderSession,
          signFinderSession: (payload) => finderSession.signFinderSession(payload, TEST_SECRET),
          verifyFinderSession: (tok) => finderSession.verifyFinderSession(tok, { secret: TEST_SECRET }),
        },
        '@/lib/rate-limit': {
          ...rateLimit,
          checkSharedQrScanAllowed: (k, opts) => rateLimit.checkSharedQrScanAllowed(k, { ...opts, secret: TEST_SECRET }),
          recordSharedQrScanMiss: async (k, id, opts) => {
            recordedMisses++;
            return rateLimit.recordSharedQrScanMiss(k, id, { ...opts, secret: TEST_SECRET });
          },
        },
      },
      ['POST']
    );

    const makePost = (identifier) => ({
      headers: new Map([['x-vercel-forwarded-for', '198.51.100.71']]),
      json: async () => ({ identifier, recordScan: false }),
    });

    // 1. Returned DB error -> 503, Retry-After present, ZERO misses recorded
    mode = 'db_error';
    const rErr = await sessionRoute.POST(makePost('B2M-DEV-0001'));
    assert.equal(rErr.status, 503);
    assert.ok(rErr.headers['Retry-After'], '503 response must include Retry-After');
    assert.equal(recordedMisses, 0, 'DB error must NOT record an enumeration miss');

    // 2. Thrown network error -> 503, ZERO misses recorded
    mode = 'throw_error';
    const rThrow = await sessionRoute.POST(makePost('B2M-DEV-0001'));
    assert.equal(rThrow.status, 503);
    assert.equal(recordedMisses, 0, 'Thrown DB lookup error must NOT record an enumeration miss');

    // 3. Genuinely missing QR -> 404 AND records 1 enumeration miss
    mode = 'not_found';
    const rMiss = await sessionRoute.POST(makePost('B2M-DOES-NOT-EXIST'));
    assert.equal(rMiss.status, 404);
    assert.equal(recordedMisses, 1, 'Genuinely missing QR must record an enumeration miss');

    // 4. Valid active QR -> 200 and does not record any miss
    mode = 'valid';
    const rOk = await sessionRoute.POST(makePost('B2M-DEV-0001'));
    assert.equal(rOk.status, 200);
    assert.equal(rOk.data.ok, true);
    assert.equal(rOk.data.ownerFirstName, 'Alex');
    assert.equal(recordedMisses, 1);
  });

  await test('TRANSIENT-DB-ERROR-ACTIVATE-AND-SCAN-PAGE', 'GET /api/tags/activate and /scan/[tagId] separate DB lookup errors (503 / retry, 0 misses) from genuinely invalid IDs (404 + miss)', async () => {
    const db = createMockSharedRateLimitDb();
    let mode = 'db_error';
    let recordedMisses = 0;
    const TAG_UNACT = '11111111-1111-4111-8111-111111111111';

    const activateRoute = loadRouteModuleWithMocks(
      'src/app/api/tags/activate/route.js',
      {
        'next/server': {
          NextResponse: { json: (data, init = {}) => ({ status: init.status || 200, headers: init.headers || {}, data }) },
        },
        '@/lib/supabase/server': {
          createClient: async () => ({
            auth: { getUser: async () => ({ data: { user: { id: 'owner-1' } }, error: null }) },
          }),
          createAdminClient: () => ({
            rpc: (fn, args) => db.rpc(fn, args),
            from: () => ({
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => {
                    if (mode === 'db_error') return { data: null, error: { message: 'DB read timeout' } };
                    if (mode === 'throw_error') throw new Error('socket hang up');
                    if (mode === 'not_found') return { data: null, error: null };
                    return { data: { qr_code: 'B2M-UNACT-0002', status: 'shipped' }, error: null };
                  },
                }),
              }),
            }),
          }),
        },
        '@/lib/finder-session': finderSession,
        '@/lib/rate-limit': {
          ...rateLimit,
          checkSharedQrScanAllowed: (k, opts) => rateLimit.checkSharedQrScanAllowed(k, { ...opts, secret: TEST_SECRET }),
          recordSharedQrScanMiss: async (k, id, opts) => {
            recordedMisses++;
            return rateLimit.recordSharedQrScanMiss(k, id, { ...opts, secret: TEST_SECRET });
          },
        },
      },
      ['GET', 'POST']
    );

    const makeGet = (id) => ({
      url: `http://localhost:3000/api/tags/activate?id=${encodeURIComponent(id)}`,
      headers: new Map([['x-vercel-forwarded-for', '198.51.100.72']]),
    });

    mode = 'db_error';
    const rErr = await activateRoute.GET(makeGet(TAG_UNACT));
    assert.equal(rErr.status, 503);
    assert.ok(rErr.headers['Retry-After']);
    assert.equal(recordedMisses, 0);

    mode = 'throw_error';
    const rThrow = await activateRoute.GET(makeGet(TAG_UNACT));
    assert.equal(rThrow.status, 503);
    assert.equal(recordedMisses, 0);

    mode = 'not_found';
    const rMiss = await activateRoute.GET(makeGet(TAG_UNACT));
    assert.equal(rMiss.status, 404);
    assert.equal(recordedMisses, 1);

    mode = 'valid';
    const rOk = await activateRoute.GET(makeGet(TAG_UNACT));
    assert.equal(rOk.status, 200);
    assert.equal(rOk.data.qrCode, 'B2M-UNACT-0002');
    assert.equal(recordedMisses, 1);

    // Static contract on /scan/[tagId]/page.js: lookupError handled BEFORE !tag with friendly retry and zero miss recording
    const scanPage = readSource('src/app/scan/[tagId]/page.js');
    assert.ok(!scanPage.includes('if (error || !tag)'), 'Scan page must not conflate DB errors with missing tags');
    const errIdx = scanPage.indexOf('if (lookupError)');
    const notFoundIdx = scanPage.indexOf('if (!tag)');
    assert.ok(errIdx > 0 && notFoundIdx > errIdx, 'Scan page must handle lookupError before checking !tag');
    const errBlock = scanPage.slice(errIdx, notFoundIdx);
    assert.ok(errBlock.includes('Temporarily unavailable'), 'Scan page must show friendly retry message on DB lookup error');
    assert.ok(!errBlock.includes('recordSharedQrScanMiss') && !errBlock.includes('notFound('), 'Scan page must NOT record a miss or return 404 on DB lookup error');
  });

  // ── 4. Generic Metadata, Zero Browser RPCs & Route Preservation ───────────
  console.log('\n── 4. Generic Scan Metadata & Route Isolation Contracts ──');

  await test('GENERIC-METADATA-CONTRACT', 'Public /scan/* uses static generic metadata (no title/OG/Twitter PII leaks, noindex) and zero browser get_public_tag_scan calls', () => {
    const scanLayout = readSource('src/app/scan/layout.js');
    const scanPage = readSource('src/app/scan/[tagId]/page.js');
    const chatPage = readSource('src/app/scan/[tagId]/chat/page.js');
    const activatePage = readSource('src/app/dashboard/tags/activate/page.js');

    assert.ok(scanLayout.includes('export const metadata'), 'src/app/scan/layout.js must export static generic metadata');
    assert.ok(scanLayout.includes('index: false') && scanLayout.includes('follow: false') && scanLayout.includes('noimageindex: true'), 'Scan metadata must disable indexing and image indexing');
    assert.ok(scanLayout.includes('openGraph') && scanLayout.includes('twitter') && scanLayout.includes('images: []'), 'Scan metadata must override OG and Twitter previews with generic empty-image metadata');
    assert.ok(!scanPage.includes('generateMetadata'), 'Scan page must not define dynamic generateMetadata');
    assert.ok(!chatPage.includes('get_public_tag_scan'), 'Finder chat client must not call get_public_tag_scan directly');
    assert.ok(!activatePage.includes('get_public_tag_scan'), 'Tag activation client must not call get_public_tag_scan directly');
  });

  await test('NO-INTERFERENCE-WITH-CHAT-CONSENT-VOICE', 'Chat polling, location consent, and voice routes do NOT count against QR enumeration buckets', () => {
    const finderChat = readSource('src/app/api/chat/finder/route.js');
    const scanLoc = readSource('src/app/api/scan/location/route.js');
    const voiceRoute = readSource('src/app/api/voice/route.js');
    const voiceToken = readSource('src/app/api/voice/token/route.js');

    for (const [name, src] of [
      ['chat/finder', finderChat],
      ['scan/location', scanLoc],
      ['voice', voiceRoute],
      ['voice/token', voiceToken],
    ]) {
      assert.ok(!src.includes('recordSharedQrScanMiss') && !src.includes('recordQrScanMiss'), `${name} must not record QR enumeration misses`);
      assert.ok(!src.includes('qr-enum-misses'), `${name} must not reference qr-enum-misses bucket`);
    }
  });

  // ── 5. SQL Migration & Read-Only Verify Script Contracts ──────────────────
  console.log('\n── 5. SQL Migration & Read-Only Verification Contracts ──');

  await test('SQL-MIGRATION-AND-VERIFY', 'Migration locks down all 5 RPCs to service_role only with hashed-only table; verify SQL is SELECT-only with safe ACL guards', () => {
    const migSql = readSource('supabase/migration_scan_rpc_and_ratelimit_hardening.sql');
    const verSql = readSource('supabase/verify_scan_rpc_and_ratelimit_readonly.sql');
    const bootSql = readSource('supabase/bootstrap_development_schema_only.sql');

    for (const fn of [
      'public.get_public_tag_scan(text)',
      'public.get_public_tag_emergency_contacts(text)',
      'public.check_and_consume_scan_rate_limit(text, text, integer, integer, text, integer)',
      'public.record_scan_enumeration_miss(text, text, integer, integer, text)',
      'public.cleanup_expired_scan_rate_limits(integer)',
    ]) {
      assert.ok(migSql.includes(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC, anon, authenticated;`), `Migration must revoke ${fn} from PUBLIC, anon, authenticated`);
      assert.ok(migSql.includes(`GRANT EXECUTE ON FUNCTION ${fn} TO service_role;`), `Migration must grant ${fn} to service_role`);
      assert.ok(bootSql.includes(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC, anon, authenticated;`), `Bootstrap must revoke ${fn} from PUBLIC, anon, authenticated`);
    }

    assert.ok(migSql.includes('CREATE TABLE IF NOT EXISTS public.scan_rate_limits'));
    assert.ok(migSql.includes("p_key_hash !~ '^[a-f0-9]{64}$'"), 'RPC must enforce 64-char hex HMAC key_hash');
    assert.ok(migSql.includes("p_identifier_hash !~ '^[a-f0-9]{64}$'"), 'RPC must enforce 64-char hex HMAC identifier_hash');
    assert.ok(migSql.includes('ON CONFLICT (bucket, key_hash) DO UPDATE'), 'Rate limiting must use single-statement atomic upsert');
    assert.ok(migSql.includes('DELETE FROM public.scan_rate_limits') && migSql.includes('LIMIT 100'), 'Bounded retention cleanup must be included');

    // Read-only verify script must contain ZERO DML/DDL statements (strip comments & quoted literals like 'INSERT' in has_table_privilege)
    const strippedVer = verSql.replace(/--.*$/gm, '').replace(/'[^']*'/g, "''");
    assert.ok(!/\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|GRANT|REVOKE|TRUNCATE)\b/i.test(strippedVer), 'verify_scan_rpc_and_ratelimit_readonly.sql must be strictly SELECT-only');
    assert.ok(verSql.includes('p.proacl IS NULL') && verSql.includes('cardinality(p.proacl) > 0'), 'verify SQL must guard aclexplode and check NULL proacl for default PUBLIC EXECUTE');
    assert.ok(verSql.includes('cardinality(c.relacl) > 0') && verSql.includes('cardinality(att.attacl) > 0'), 'verify SQL must guard table/column aclexplode calls');
    assert.ok(!verSql.includes("has_function_privilege('public'"), "verify SQL must never pass 'public' to has_function_privilege");
    assert.ok(!verSql.includes('aclexplode(COALESCE('), 'verify SQL must never wrap empty array in aclexplode(COALESCE(...))');
  });

  console.log('\n══════════════════════════════════════════════════════════════');
  console.log(` Results: ${passed} passed, ${failed} failed`);
  console.log('══════════════════════════════════════════════════════════════\n');

  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
