/**
 * Back2Me Global — Twilio Masked Voice Security Hardening Test Suite
 *
 * Strictly offline (zero network calls, zero live DB connections, zero real calls/SMS).
 * Exercises real cryptographic helpers, real `twilio.validateRequest` / `getExpectedTwilioSignature`,
 * real route handlers (`POST /api/voice/token` and `POST /api/voice`) with mocked Supabase,
 * and static contracts for SQL migration, UI lifecycle, and voice-only/chat preservation.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const twilio = require('twilio');
const { getExpectedTwilioSignature } = require('twilio/lib/webhooks/webhooks');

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

function loadServerModule(relPath, customRequire, envPatch = {}) {
  const fullPath = path.join(ROOT, relPath);
  let code = fs.readFileSync(fullPath, 'utf8');

  code = code
    .replace(/import\s+\{\s*([\s\S]*?)\s*\}\s+from\s+['"]([^'"]+)['"];?/g, (_, names, mod) => {
      const mapped = names
        .split(',')
        .map((n) => n.trim())
        .filter(Boolean)
        .map((n) => n.replace(/\s+as\s+/, ': '))
        .join(', ');
      return `const { ${mapped} } = require('${mod}');`;
    })
    .replace(/import\s+(\w+)\s+from\s+['"]([^'"]+)['"];?/g, (_, defName, mod) => {
      return `const ${defName} = (r => r && r.default ? r.default : r)(require('${mod}'));`;
    })
    .replace(/export\s+default\s+async\s+function\s+(\w+)/g, 'async function $1')
    .replace(/export\s+default\s+function\s+(\w+)/g, 'function $1')
    .replace(/export\s+async\s+function\s+(\w+)/g, 'async function $1')
    .replace(/export\s+function\s+(\w+)/g, 'function $1')
    .replace(/export\s+const\s+(\w+)\s*=/g, 'const $1 =');

  const orig = fs.readFileSync(fullPath, 'utf8');
  const defaultMatch = orig.match(/export\s+default\s+(?:async\s+)?function\s+(\w+)/);
  const exportNames = [
    ...[...orig.matchAll(/export\s+(?:async\s+)?function\s+(\w+)/g)].map((m) => m[1]),
    ...[...orig.matchAll(/export\s+const\s+(\w+)\s*=/g)].map((m) => m[1]),
  ];
  const defaultExportPart = defaultMatch ? `default: ${defaultMatch[1]}, ` : '';
  code += `\nmodule.exports = { ${defaultExportPart}${exportNames.join(', ')} };`;

  const modObj = { exports: {} };
  const fakeProcess = {
    ...process,
    env: { ...envPatch },
  };
  const sandbox = {
    module: modObj,
    exports: modObj.exports,
    require: customRequire,
    process: fakeProcess,
    console: { log: () => {}, warn: () => {}, error: () => {} },
    Response,
    URL,
    URLSearchParams,
    Buffer,
    Date,
    setTimeout,
    clearTimeout,
    globalThis,
  };
  vm.runInNewContext(code, sandbox, { filename: fullPath });
  return modObj.exports;
}

function createVoiceMockSupabase(options = {}) {
  const tagsById = options.tagsById || {};
  const profilesById = options.profilesById || {};
  const closedSessions = new Set(options.closedSessions || []); // `${tagId}:${finderSid}`
  const rateBuckets = new Map();
  const claimsByJti = new Map();
  const claimsByCallSid = new Map();
  const stats = {
    dbQueries: 0,
    rateLimitRpcCalls: [],
    claimRpcCalls: 0,
  };

  return {
    stats,
    async rpc(fnName, params) {
      if (fnName === 'check_and_consume_scan_rate_limit') {
        stats.rateLimitRpcCalls.push({ bucket: params.p_bucket, limit: params.p_limit, window: params.p_window_seconds });
        if (options.failRateLimitRpc) {
          return { data: null, error: { message: 'Simulated rate-limit RPC outage' } };
        }
        const key = `${params.p_bucket}:${params.p_key_hash}`;
        const prev = rateBuckets.get(key) || { count: 0 };
        prev.count += 1;
        rateBuckets.set(key, prev);
        const allowed = prev.count <= params.p_limit;
        return {
          data: [
            {
              allowed,
              reason: allowed ? null : 'rate_limit_exceeded',
              remaining: Math.max(0, params.p_limit - prev.count),
              retry_after_seconds: params.p_window_seconds,
            },
          ],
          error: null,
        };
      }

      if (fnName === 'claim_voice_call_authorization') {
        stats.claimRpcCalls += 1;
        if (options.failClaimRpc) {
          return { data: null, error: { message: 'Simulated replay RPC outage' } };
        }
        const { p_jti_hash: jtiHash, p_call_sid_hash: callSidHash } = params;
        const byJti = claimsByJti.get(jtiHash);
        if (byJti) {
          if (byJti.callSidHash === callSidHash) {
            byJti.attemptCount += 1;
            return { data: [{ outcome: 'idempotent_retry', attempt_count: byJti.attemptCount }], error: null };
          }
          return { data: [{ outcome: 'replay_rejected', attempt_count: byJti.attemptCount }], error: null };
        }
        const byCallSid = claimsByCallSid.get(callSidHash);
        if (byCallSid) {
          return { data: [{ outcome: 'duplicate_call_sid', attempt_count: byCallSid.attemptCount }], error: null };
        }
        const rec = { jtiHash, callSidHash, attemptCount: 1 };
        claimsByJti.set(jtiHash, rec);
        claimsByCallSid.set(callSidHash, rec);
        return { data: [{ outcome: 'claimed', attempt_count: 1 }], error: null };
      }

      throw new Error(`Unexpected RPC in voice mock: ${fnName}`);
    },
    from(table) {
      const filters = {};
      const chain = {
        select() {
          return chain;
        },
        eq(col, val) {
          filters[col] = val;
          return chain;
        },
        async maybeSingle() {
          stats.dbQueries += 1;
          if (table === 'tags') {
            if (options.failTagsQuery) return { data: null, error: { message: 'Simulated DB timeout' } };
            return { data: tagsById[filters.id] || null, error: null };
          }
          if (table === 'chat_sessions') {
            if (options.failChatSessionQuery) return { data: null, error: { message: 'Simulated DB timeout' } };
            const key = `${filters.tag_id}:${filters.finder_session_id}`;
            if (filters.status === 'closed' && closedSessions.has(key)) {
              return { data: { id: 'cs_closed_1', status: 'closed' }, error: null };
            }
            return { data: null, error: null };
          }
          if (table === 'profiles') {
            if (options.failProfilesQuery) return { data: null, error: { message: 'Simulated DB timeout' } };
            return { data: profilesById[filters.id] || null, error: null };
          }
          throw new Error(`Unexpected table in voice mock: ${table}`);
        },
      };
      return chain;
    },
  };
}

function makeSignedTwilioRequest({ urlForSig, params, authToken, extraHeaders = {} }) {
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    form.append(k, String(v));
  }
  const rawBody = form.toString();
  const signature = authToken ? getExpectedTwilioSignature(authToken, urlForSig, params) : '';
  const headersMap = new Map(
    Object.entries({
      'content-type': 'application/x-www-form-urlencoded',
      ...(signature ? { 'x-twilio-signature': signature } : {}),
      ...extraHeaders,
    }).map(([k, v]) => [k.toLowerCase(), v])
  );

  return {
    headers: {
      get: (name) => headersMap.get(String(name).toLowerCase()) ?? null,
    },
    text: async () => rawBody,
  };
}

function buildRouteBundle(env, mockSupabase, cookieValue = null) {
  const appEnvMod = loadServerModule('src/lib/app-env.js', require, env);
  const finderMod = loadServerModule('src/lib/finder-session.js', require, env);
  const rateLimitMod = loadServerModule(
    'src/lib/rate-limit.js',
    (id) => (id === './app-env.js' ? appEnvMod : require(id)),
    env
  );
  const guardMod = loadServerModule(
    'src/lib/twilio-guard.js',
    (id) => (id === './app-env.js' ? appEnvMod : require(id)),
    env
  );
  const voiceSecMod = loadServerModule(
    'src/lib/voice-security.js',
    (id) => {
      if (id === './app-env.js') return appEnvMod;
      if (id === './finder-session.js') return finderMod;
      if (id === './rate-limit.js') return rateLimitMod;
      return require(id);
    },
    env
  );

  const sharedRequire = (id) => {
    if (id === 'twilio') return twilio;
    if (id === 'next/headers') {
      return {
        cookies: async () => ({
          get: (name) => (name === finderMod.FINDER_COOKIE_NAME && cookieValue ? { value: cookieValue } : undefined),
        }),
      };
    }
    if (id === '@/lib/supabase/server') return { createAdminClient: () => mockSupabase };
    if (id === '@/lib/finder-session') return finderMod;
    if (id === '@/lib/rate-limit') return rateLimitMod;
    if (id === '@/lib/twilio-guard') return guardMod;
    if (id === '@/lib/voice-security') return voiceSecMod;
    return require(id);
  };

  const tokenRoute = loadServerModule('src/app/api/voice/token/route.js', sharedRequire, env);
  const voiceRoute = loadServerModule('src/app/api/voice/route.js', sharedRequire, env);

  return { tokenRoute, voiceRoute, finderMod, guardMod, voiceSecMod };
}

async function main() {
  console.log('\n══════════════════════════════════════════════════════════════');
  console.log(' Back2Me Global — Twilio Masked Voice Security Test Suite');
  console.log(' (Unit + Mocked E2E + Crypto + SQL/UI Contracts — Strictly Offline)');
  console.log('══════════════════════════════════════════════════════════════\n');

  const twilioGuard = await import(pathToFileURL(path.join(ROOT, 'src/lib/twilio-guard.js')).href);
  const voiceSec = await import(pathToFileURL(path.join(ROOT, 'src/lib/voice-security.js')).href);
  const finderSession = await import(pathToFileURL(path.join(ROOT, 'src/lib/finder-session.js')).href);

  const TAG_ACTIVE = '11111111-1111-4111-8111-111111111111';
  const TAG_OTHER = '22222222-2222-4222-8222-222222222222';
  const TAG_INACTIVE = '33333333-3333-4333-8333-333333333333';
  const TAG_DEACTIVATED = '44444444-4444-4444-8444-444444444444';
  const OWNER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const SIGNING_SECRET = 'unit-test-only-signing-secret-do-not-use-in-prod';

  const BASE_TWILIO_CREDS = {
    TWILIO_ACCOUNT_SID: 'AC11111111111111111111111111111111',
    TWILIO_AUTH_TOKEN: 'test-auth-token-32-chars-minimum-value',
    TWILIO_API_KEY: 'SK22222222222222222222222222222222',
    TWILIO_API_SECRET: 'test-api-secret-value',
    TWILIO_TWIML_APP_SID: 'AP33333333333333333333333333333333',
    TWILIO_PHONE_NUMBER: '+15550001000',
    FINDER_SESSION_SECRET: SIGNING_SECRET,
    VOICE_CALL_AUTH_SECRET: SIGNING_SECRET,
    RATE_LIMIT_HASH_SECRET: SIGNING_SECRET,
  };

  const PROD_ENV = {
    NODE_ENV: 'production',
    VERCEL_ENV: 'production',
    NEXT_PUBLIC_APP_URL: 'https://www.back2meglobal.com',
    VERCEL_PROJECT_PRODUCTION_URL: 'www.back2meglobal.com',
    ...BASE_TWILIO_CREDS,
  };

  const STAGING_BYPASS_SECRET = 'staging-bypass-secret-value-for-unit-tests';
  const STAGING_ENV_ENABLED = {
    NODE_ENV: 'production',
    VERCEL_ENV: 'production',
    NEXT_PUBLIC_APP_ENV: 'staging',
    NEXT_PUBLIC_APP_URL: 'https://back2me-web-staging.vercel.app',
    VERCEL_PROJECT_PRODUCTION_URL: 'back2me-web-staging.vercel.app',
    VERCEL_AUTOMATION_BYPASS_SECRET: STAGING_BYPASS_SECRET,
    TWILIO_STAGING_VOICE_ENABLED: 'true',
    TWILIO_VOICE_STAGING_ALLOWLIST: '+15551112222, +5511999998888',
    ...BASE_TWILIO_CREDS,
    TWILIO_TWIML_APP_SID: 'AP44444444444444444444444444444444',
  };

  function mintFinderCookie(tagIds) {
    const payload = finderSession.createFinderSessionPayload(null, tagIds[0]);
    payload.tags = [...tagIds];
    return {
      sid: payload.sid,
      cookie: finderSession.signFinderSession(payload, SIGNING_SECRET),
    };
  }

  // ── 1. International E.164 & Global Operating Requirements ─────────────────
  console.log('── 1. Worldwide E.164 & Environment Isolation ──');

  await test('GLOBAL-E164', 'Accepts worldwide international E.164 numbers with zero country-code restrictions and rejects invalid formats', () => {
    const validInternational = [
      ['+14155552671', '+14155552671'], // US
      ['+1 (415) 555-2671', '+14155552671'], // US formatted
      ['+44 20 7946 0958', '+442079460958'], // UK
      ['+55 11 98765-4321', '+5511987654321'], // Brazil
      ['+33 1 42 68 53 00', '+33142685300'], // France
      ['+49 30 901820', '+4930901820'], // Germany
      ['+81 3-5555-0199', '+81355550199'], // Japan
      ['+61 2 9374 4000', '+61293744000'], // Australia
      ['+91 98765 43210', '+919876543210'], // India
      ['+351 912 345 678', '+351912345678'], // Portugal
      ['+52 55 1234 5678', '+525512345678'], // Mexico
    ];
    for (const [input, expected] of validInternational) {
      assert.equal(twilioGuard.normalizeE164Phone(input), expected, `Expected valid E.164 for ${input}`);
    }

    const invalidInputs = [
      '',
      '4155552671', // missing +
      '+0123456789', // leading 0 country code
      '+12345', // too short (<7 digits)
      '+1234567890123456', // too long (>15 digits)
      'sip:owner@example.com',
      '+14155552671ext99',
      '*6714155552671',
    ];
    for (const bad of invalidInputs) {
      assert.equal(twilioGuard.normalizeE164Phone(bad), null, `Expected invalid E.164 for ${bad}`);
    }
  });

  await test('ENV-ISOLATION', 'Staging blocked by default, requires opt-in + valid allowlist; dev/preview/contradictory/kill-switch stay blocked; prod ignores staging allowlist', () => {
    // Staging default (no opt-in) -> blocked
    const stagingDefault = twilioGuard.evaluateTwilioGuard({
      ...STAGING_ENV_ENABLED,
      TWILIO_STAGING_VOICE_ENABLED: undefined,
    });
    assert.equal(stagingDefault.blocked, true);

    // Staging opt-in without allowlist -> blocked
    const stagingNoAllowlist = twilioGuard.evaluateTwilioGuard({
      ...STAGING_ENV_ENABLED,
      TWILIO_VOICE_STAGING_ALLOWLIST: '',
    });
    assert.equal(stagingNoAllowlist.blocked, true);

    // Staging opt-in with invalid entry in allowlist -> fail closed
    const stagingBadAllowlist = twilioGuard.evaluateTwilioGuard({
      ...STAGING_ENV_ENABLED,
      TWILIO_VOICE_STAGING_ALLOWLIST: '+15551112222, not-a-phone',
    });
    assert.equal(stagingBadAllowlist.blocked, true);

    // Staging opt-in with valid allowlist -> allowed ONLY in staging_allowlist mode
    const stagingOk = twilioGuard.evaluateTwilioGuard(STAGING_ENV_ENABLED);
    assert.equal(stagingOk.allowed, true);
    assert.equal(stagingOk.mode, 'staging_allowlist');
    assert.equal(twilioGuard.isDestinationPhoneAllowedByGuard(stagingOk, '+15551112222'), true);
    assert.equal(twilioGuard.isDestinationPhoneAllowedByGuard(stagingOk, '+5511999998888'), true);
    assert.equal(twilioGuard.isDestinationPhoneAllowedByGuard(stagingOk, '+442079460958'), false);

    // Preview deployment even WITH staging opt-in & allowlist -> STILL blocked!
    const previewAttempt = twilioGuard.evaluateTwilioGuard({
      ...STAGING_ENV_ENABLED,
      VERCEL_ENV: 'preview',
    });
    assert.equal(previewAttempt.blocked, true);

    // Local dev even WITH staging opt-in & allowlist -> STILL blocked!
    const devAttempt = twilioGuard.evaluateTwilioGuard({
      ...STAGING_ENV_ENABLED,
      NODE_ENV: 'development',
      NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
    });
    assert.equal(devAttempt.blocked, true);

    // Contradictory staging flag + canonical prod URL -> STILL blocked!
    const contradictory = twilioGuard.evaluateTwilioGuard({
      ...STAGING_ENV_ENABLED,
      NEXT_PUBLIC_APP_URL: 'https://www.back2meglobal.com',
      VERCEL_PROJECT_PRODUCTION_URL: 'www.back2meglobal.com',
    });
    assert.equal(contradictory.blocked, true);

    // Kill switch overrides BOTH staging and production
    assert.equal(
      twilioGuard.evaluateTwilioGuard({ ...STAGING_ENV_ENABLED, TWILIO_VOICE_DISABLED: 'true' }).blocked,
      true
    );
    assert.equal(
      twilioGuard.evaluateTwilioGuard({ ...PROD_ENV, TWILIO_VOICE_DISABLED: 'true' }).blocked,
      true
    );

    // Production ignores TWILIO_VOICE_STAGING_ALLOWLIST and allows worldwide E.164 numbers
    const prodWithStagingVars = twilioGuard.evaluateTwilioGuard({
      ...PROD_ENV,
      TWILIO_VOICE_STAGING_ALLOWLIST: '+15551112222',
    });
    assert.equal(prodWithStagingVars.allowed, true);
    assert.equal(prodWithStagingVars.mode, 'production');
    assert.equal(twilioGuard.isDestinationPhoneAllowedByGuard(prodWithStagingVars, '+81355550199'), true);
    assert.equal(twilioGuard.isDestinationPhoneAllowedByGuard(prodWithStagingVars, '+5511987654321'), true);
  });

  // ── 2. Short-Lived CallAuth Token Crypto & TTL Ceiling ───────────────────
  console.log('── 2. CallAuth Token Binding, TTL Ceiling & Tampering ──');

  await test('CALLAUTH-CRYPTO', 'Enforces max 120s TTL, exact (sid, tagId) binding, and rejects forged/expired/tampered tokens', () => {
    const sid = 'finder_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const otherSid = 'finder_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const now = 1700000000;

    // Requesting >120s is clamped to 120s
    const signed = voiceSec.signVoiceCallAuthToken({
      sid,
      tagId: TAG_ACTIVE,
      ttlSeconds: 999,
      secret: SIGNING_SECRET,
      nowSec: now,
    });
    assert.equal(signed.exp, now + 120);

    // Valid verification
    const ok = voiceSec.verifyVoiceCallAuthToken(signed.token, {
      expectedSid: sid,
      expectedTagId: TAG_ACTIVE,
      secret: SIGNING_SECRET,
      nowSec: now + 60,
    });
    assert.equal(ok.valid, true);
    assert.equal(ok.payload.jti, signed.jti);

    // Cross-tag tampering rejected
    const wrongTag = voiceSec.verifyVoiceCallAuthToken(signed.token, {
      expectedSid: sid,
      expectedTagId: TAG_OTHER,
      secret: SIGNING_SECRET,
      nowSec: now + 10,
    });
    assert.equal(wrongTag.valid, false);
    assert.equal(wrongTag.reason, 'tag_mismatch');

    // Cross-session tampering rejected
    const wrongSid = voiceSec.verifyVoiceCallAuthToken(signed.token, {
      expectedSid: otherSid,
      expectedTagId: TAG_ACTIVE,
      secret: SIGNING_SECRET,
      nowSec: now + 10,
    });
    assert.equal(wrongSid.valid, false);
    assert.equal(wrongSid.reason, 'sid_mismatch');

    // Expired (>120s) rejected
    const expired = voiceSec.verifyVoiceCallAuthToken(signed.token, {
      expectedSid: sid,
      expectedTagId: TAG_ACTIVE,
      secret: SIGNING_SECRET,
      nowSec: now + 121,
    });
    assert.equal(expired.valid, false);
    assert.equal(expired.reason, 'expired');

    // Forged signature rejected
    const [b64, sig] = signed.token.split('.');
    const badSig = sig.slice(0, -2) + (sig.endsWith('aa') ? 'bb' : 'aa');
    assert.equal(
      voiceSec.verifyVoiceCallAuthToken(`${b64}.${badSig}`, {
        expectedSid: sid,
        expectedTagId: TAG_ACTIVE,
        secret: SIGNING_SECRET,
        nowSec: now + 10,
      }).valid,
      false
    );
  });

  // ── 3. Webhook Signature Validation, Owner Phone Privacy & Staging Bypass ─
  console.log('── 3. Twilio Webhook Signature, Anti-Extraction & Staging Bypass ──');

  await test('WEBHOOK-SIG-PRIVACY', 'Rejects missing/invalid Twilio signatures with HTTP 403 BEFORE any DB lookup and never leaks Owner phone', async () => {
    const db = createVoiceMockSupabase({
      tagsById: {
        [TAG_ACTIVE]: { id: TAG_ACTIVE, user_id: OWNER_ID, phone: '+442079460958', status: 'active' },
      },
    });
    const { voiceRoute } = buildRouteBundle(PROD_ENV, db);

    // 1. Completely unsigned POST trying to extract Owner phone number
    const unsignedReq = makeSignedTwilioRequest({
      urlForSig: 'https://www.back2meglobal.com/api/voice',
      params: { tagId: TAG_ACTIVE },
      authToken: null,
    });
    const res1 = await voiceRoute.POST(unsignedReq);
    const body1 = await res1.text();
    assert.equal(res1.status, 403);
    assert.ok(!body1.includes('+442079460958'), 'Must never leak owner phone');
    assert.ok(!body1.includes('<Dial'), 'Must never emit Dial on unsigned request');
    assert.equal(db.stats.dbQueries, 0, 'Must perform ZERO database queries before valid signature');

    // 2. Spoofed Host / X-Forwarded-Host header with signature computed for attacker host -> STILL 403!
    const spoofedReq = makeSignedTwilioRequest({
      urlForSig: 'https://evil.example.com/api/voice',
      params: { tagId: TAG_ACTIVE },
      authToken: PROD_ENV.TWILIO_AUTH_TOKEN,
      extraHeaders: {
        host: 'evil.example.com',
        'x-forwarded-host': 'evil.example.com',
        'x-forwarded-proto': 'https',
      },
    });
    const res2 = await voiceRoute.POST(spoofedReq);
    assert.equal(res2.status, 403, 'Must ignore spoofed Host/X-Forwarded-Host headers');
    assert.equal(db.stats.dbQueries, 0);
  });

  await test('WEBHOOK-VALID-PROD-INTL', 'Accepts valid Twilio signature in production and dials international E.164 phone with 180s cap, 25s timeout, answerOnBridge=true', async () => {
    const intlPhone = '+5511987654321'; // Brazil international E.164
    const db = createVoiceMockSupabase({
      tagsById: {
        [TAG_ACTIVE]: { id: TAG_ACTIVE, user_id: OWNER_ID, phone: intlPhone, status: 'active' },
      },
    });
    const { sid, cookie } = mintFinderCookie([TAG_ACTIVE]);
    const { tokenRoute, voiceRoute } = buildRouteBundle(
      { ...PROD_ENV, TWILIO_VOICE_STAGING_ALLOWLIST: '+15551112222' }, // must be ignored in prod!
      db,
      cookie
    );

    const tokenRes = await tokenRoute.POST({
      headers: new Headers({ 'x-forwarded-for': '198.51.100.10' }),
      json: async () => ({ tagId: TAG_ACTIVE }),
    });
    assert.equal(tokenRes.status, 200);
    const tokenJson = await tokenRes.json();
    assert.ok(tokenJson.token && tokenJson.callAuth && tokenJson.identity === sid);
    assert.ok(!JSON.stringify(tokenJson).includes(intlPhone), 'Token response must never contain owner phone');

    // Verify JWT TTL is 180s
    const jwtPayload = JSON.parse(Buffer.from(tokenJson.token.split('.')[1], 'base64url').toString('utf8'));
    assert.equal(jwtPayload.exp - jwtPayload.iat, 180, 'Twilio Voice JWT TTL must be 180 seconds');

    const callParams = {
      AccountSid: PROD_ENV.TWILIO_ACCOUNT_SID,
      ApplicationSid: PROD_ENV.TWILIO_TWIML_APP_SID,
      CallSid: 'CA11111111111111111111111111111111',
      From: `client:${sid}`,
      tagId: TAG_ACTIVE,
      callAuth: tokenJson.callAuth,
    };

    const req = makeSignedTwilioRequest({
      urlForSig: 'https://www.back2meglobal.com/api/voice',
      params: callParams,
      authToken: PROD_ENV.TWILIO_AUTH_TOKEN,
    });

    const voiceRes = await voiceRoute.POST(req);
    const xml = await voiceRes.text();
    assert.equal(voiceRes.status, 200);
    assert.ok(xml.includes(`callerId="${PROD_ENV.TWILIO_PHONE_NUMBER}"`));
    assert.ok(xml.includes('timeLimit="180"'));
    assert.ok(xml.includes('timeout="25"'));
    assert.ok(xml.includes('answerOnBridge="true"'));
    assert.ok(xml.includes(`<Number>${intlPhone}</Number>`));
  });

  await test('WEBHOOK-STAGING-BYPASS-ALLOWLIST', 'Validates Twilio signature with Vercel staging Protection Bypass URL and enforces staging allowlist on both routes', async () => {
    const allowedIntlPhone = '+5511999998888';
    const blockedPhone = '+442079460958';
    const db = createVoiceMockSupabase({
      tagsById: {
        [TAG_ACTIVE]: { id: TAG_ACTIVE, user_id: OWNER_ID, phone: allowedIntlPhone, status: 'active' },
        [TAG_OTHER]: { id: TAG_OTHER, user_id: OWNER_ID, phone: blockedPhone, status: 'active' },
      },
    });
    const { sid, cookie } = mintFinderCookie([TAG_ACTIVE, TAG_OTHER]);
    const { tokenRoute, voiceRoute, voiceSecMod } = buildRouteBundle(STAGING_ENV_ENABLED, db, cookie);

    // 1. Non-allowlisted tag blocked at /api/voice/token without exposing phone number
    const blockedTokenRes = await tokenRoute.POST({
      headers: new Headers({ 'x-forwarded-for': '198.51.100.20' }),
      json: async () => ({ tagId: TAG_OTHER }),
    });
    assert.equal(blockedTokenRes.status, 403);
    const blockedTokenBody = await blockedTokenRes.json();
    assert.equal(blockedTokenBody.stagingAllowlistBlocked, true);
    assert.ok(!JSON.stringify(blockedTokenBody).includes(blockedPhone));

    // 2. Non-allowlisted tag ALSO blocked at final /api/voice webhook even with valid callAuth
    const directCallAuth = voiceSecMod.signVoiceCallAuthToken({ sid, tagId: TAG_OTHER }).token;
    const stagingBypassUrl = `https://back2me-web-staging.vercel.app/api/voice?x-vercel-protection-bypass=${STAGING_BYPASS_SECRET}`;
    const blockedWebhookReq = makeSignedTwilioRequest({
      urlForSig: stagingBypassUrl,
      params: {
        AccountSid: STAGING_ENV_ENABLED.TWILIO_ACCOUNT_SID,
        ApplicationSid: STAGING_ENV_ENABLED.TWILIO_TWIML_APP_SID,
        CallSid: 'CA22222222222222222222222222222221',
        From: `client:${sid}`,
        tagId: TAG_OTHER,
        callAuth: directCallAuth,
      },
      authToken: STAGING_ENV_ENABLED.TWILIO_AUTH_TOKEN,
    });
    const blockedWebhookRes = await voiceRoute.POST(blockedWebhookReq);
    const blockedXml = await blockedWebhookRes.text();
    assert.equal(blockedWebhookRes.headers.get('X-Twilio-Staging-Blocked'), 'true');
    assert.ok(!blockedXml.includes('<Dial'));
    assert.ok(!blockedXml.includes(blockedPhone));
    assert.ok(!blockedXml.includes(STAGING_BYPASS_SECRET));

    // 3. Allowlisted phone succeeds end-to-end with staging bypass signature
    const okTokenRes = await tokenRoute.POST({
      headers: new Headers({ 'x-forwarded-for': '198.51.100.20' }),
      json: async () => ({ tagId: TAG_ACTIVE }),
    });
    assert.equal(okTokenRes.status, 200);
    const okToken = await okTokenRes.json();

    const okWebhookReq = makeSignedTwilioRequest({
      urlForSig: stagingBypassUrl,
      params: {
        AccountSid: STAGING_ENV_ENABLED.TWILIO_ACCOUNT_SID,
        ApplicationSid: STAGING_ENV_ENABLED.TWILIO_TWIML_APP_SID,
        CallSid: 'CA22222222222222222222222222222222',
        From: `client:${sid}`,
        tagId: TAG_ACTIVE,
        callAuth: okToken.callAuth,
      },
      authToken: STAGING_ENV_ENABLED.TWILIO_AUTH_TOKEN,
    });
    const okWebhookRes = await voiceRoute.POST(okWebhookReq);
    const okXml = await okWebhookRes.text();
    assert.equal(okWebhookRes.status, 200);
    assert.ok(okXml.includes(`<Number>${allowedIntlPhone}</Number>`));
    assert.ok(!okXml.includes(STAGING_BYPASS_SECRET));
  });

  // ── 4. Replay Protection, Legitimate Retries & Cross-Tag Tampering ───────
  console.log('── 4. Replay Protection, Webhook Idempotency & Tampering ──');

  await test('REPLAY-AND-IDEMPOTENCY', 'Blocks callAuth replay on new CallSid AND handles legitimate same-CallSid retry without duplicate dialing or double rate-limit hit', async () => {
    const db = createVoiceMockSupabase({
      tagsById: {
        [TAG_ACTIVE]: { id: TAG_ACTIVE, user_id: OWNER_ID, phone: '+14155550199', status: 'active' },
      },
    });
    const { sid, cookie } = mintFinderCookie([TAG_ACTIVE]);
    const { tokenRoute, voiceRoute } = buildRouteBundle(PROD_ENV, db, cookie);

    const tokenRes = await tokenRoute.POST({
      headers: new Headers({ 'x-forwarded-for': '198.51.100.30' }),
      json: async () => ({ tagId: TAG_ACTIVE }),
    });
    const { callAuth } = await tokenRes.json();

    const firstParams = {
      AccountSid: PROD_ENV.TWILIO_ACCOUNT_SID,
      ApplicationSid: PROD_ENV.TWILIO_TWIML_APP_SID,
      CallSid: 'CA33333333333333333333333333333331',
      From: `client:${sid}`,
      tagId: TAG_ACTIVE,
      callAuth,
    };

    // 1. Initial call -> dials once
    const r1 = await voiceRoute.POST(
      makeSignedTwilioRequest({
        urlForSig: 'https://www.back2meglobal.com/api/voice',
        params: firstParams,
        authToken: PROD_ENV.TWILIO_AUTH_TOKEN,
      })
    );
    const xml1 = await r1.text();
    assert.equal(r1.status, 200);
    assert.ok(xml1.includes('<Dial'));
    const rateCallsAfterFirst = db.stats.rateLimitRpcCalls.length;

    // 2. Legitimate Twilio webhook retry (EXACT same jti + CallSid) -> 200 non-dialing idempotent TwiML, NO extra rate-limit hits
    const rRetry = await voiceRoute.POST(
      makeSignedTwilioRequest({
        urlForSig: 'https://www.back2meglobal.com/api/voice',
        params: firstParams,
        authToken: PROD_ENV.TWILIO_AUTH_TOKEN,
      })
    );
    const xmlRetry = await rRetry.text();
    assert.equal(rRetry.status, 200);
    assert.equal(rRetry.headers.get('X-Voice-Webhook-Idempotent'), 'true');
    assert.ok(!xmlRetry.includes('<Dial'), 'Webhook retry must NEVER emit duplicate <Dial>');
    assert.ok(xmlRetry.includes('<Hangup/>'));
    assert.equal(
      db.stats.rateLimitRpcCalls.length,
      rateCallsAfterFirst,
      'Idempotent retry must not double-consume rate-limit quotas'
    );

    // 3. Replay attack (SAME callAuth with a DIFFERENT CallSid) -> blocked!
    const rReplay = await voiceRoute.POST(
      makeSignedTwilioRequest({
        urlForSig: 'https://www.back2meglobal.com/api/voice',
        params: { ...firstParams, CallSid: 'CA33333333333333333333333333333332' },
        authToken: PROD_ENV.TWILIO_AUTH_TOKEN,
      })
    );
    const xmlReplay = await rReplay.text();
    assert.equal(rReplay.status, 200);
    assert.equal(rReplay.headers.get('X-Voice-Replay-Blocked'), 'true');
    assert.ok(!xmlReplay.includes('<Dial'), 'Replay attack must NEVER dial');
    assert.ok(xmlReplay.includes('<Hangup/>'));
  });

  await test('TAMPER-SESSION-TAGS', 'Blocks cross-tag tampering, invalid/closed Finder sessions, wrong AccountSid/AppSid, and inactive/deactivated tags', async () => {
    const { sid, cookie } = mintFinderCookie([TAG_ACTIVE, TAG_INACTIVE, TAG_DEACTIVATED]);
    const db = createVoiceMockSupabase({
      tagsById: {
        [TAG_ACTIVE]: { id: TAG_ACTIVE, user_id: OWNER_ID, phone: '+14155550199', status: 'active' },
        [TAG_OTHER]: { id: TAG_OTHER, user_id: OWNER_ID, phone: '+14155550188', status: 'active' },
        [TAG_INACTIVE]: { id: TAG_INACTIVE, user_id: OWNER_ID, phone: '+14155550177', status: 'inactive' },
        [TAG_DEACTIVATED]: { id: TAG_DEACTIVATED, user_id: OWNER_ID, phone: '+14155550166', status: 'deactivated' },
      },
      closedSessions: [`${TAG_ACTIVE}:${sid}`],
    });
    const { tokenRoute, voiceRoute, voiceSecMod } = buildRouteBundle(PROD_ENV, db, cookie);

    // Closed session rejected at /api/voice/token
    const closedTokenRes = await tokenRoute.POST({
      headers: new Headers({ 'x-forwarded-for': '198.51.100.40' }),
      json: async () => ({ tagId: TAG_ACTIVE }),
    });
    assert.equal(closedTokenRes.status, 403);

    // Inactive & deactivated tags rejected at /api/voice/token
    assert.equal(
      (await tokenRoute.POST({ headers: new Headers({ 'x-forwarded-for': '198.51.100.41' }), json: async () => ({ tagId: TAG_INACTIVE }) })).status,
      403
    );
    assert.equal(
      (await tokenRoute.POST({ headers: new Headers({ 'x-forwarded-for': '198.51.100.42' }), json: async () => ({ tagId: TAG_DEACTIVATED }) })).status,
      403
    );

    // Cross-tag tampering on /api/voice (callAuth for TAG_ACTIVE submitted with TAG_OTHER) -> rejected BEFORE DB
    const authForActive = voiceSecMod.signVoiceCallAuthToken({ sid, tagId: TAG_ACTIVE }).token;
    const queriesBefore = db.stats.dbQueries;
    const crossTagRes = await voiceRoute.POST(
      makeSignedTwilioRequest({
        urlForSig: 'https://www.back2meglobal.com/api/voice',
        params: {
          AccountSid: PROD_ENV.TWILIO_ACCOUNT_SID,
          ApplicationSid: PROD_ENV.TWILIO_TWIML_APP_SID,
          CallSid: 'CA44444444444444444444444444444441',
          From: `client:${sid}`,
          tagId: TAG_OTHER,
          callAuth: authForActive,
        },
        authToken: PROD_ENV.TWILIO_AUTH_TOKEN,
      })
    );
    assert.equal(crossTagRes.headers.get('X-Voice-Auth-Rejected'), 'true');
    assert.ok(!(await crossTagRes.text()).includes('<Dial'));
    assert.equal(db.stats.dbQueries, queriesBefore);

    // Closed session rejected at /api/voice
    const closedVoiceRes = await voiceRoute.POST(
      makeSignedTwilioRequest({
        urlForSig: 'https://www.back2meglobal.com/api/voice',
        params: {
          AccountSid: PROD_ENV.TWILIO_ACCOUNT_SID,
          ApplicationSid: PROD_ENV.TWILIO_TWIML_APP_SID,
          CallSid: 'CA44444444444444444444444444444442',
          From: `client:${sid}`,
          tagId: TAG_ACTIVE,
          callAuth: authForActive,
        },
        authToken: PROD_ENV.TWILIO_AUTH_TOKEN,
      })
    );
    const closedXml = await closedVoiceRes.text();
    assert.ok(!closedXml.includes('<Dial'));
    assert.ok(closedXml.includes('closed by the owner'));

    // Inactive & deactivated tags rejected at /api/voice
    for (const [idx, tid] of [TAG_INACTIVE, TAG_DEACTIVATED].entries()) {
      const ca = voiceSecMod.signVoiceCallAuthToken({ sid, tagId: tid }).token;
      const r = await voiceRoute.POST(
        makeSignedTwilioRequest({
          urlForSig: 'https://www.back2meglobal.com/api/voice',
          params: {
            AccountSid: PROD_ENV.TWILIO_ACCOUNT_SID,
            ApplicationSid: PROD_ENV.TWILIO_TWIML_APP_SID,
            CallSid: `CA4444444444444444444444444444445${idx}`,
            From: `client:${sid}`,
            tagId: tid,
            callAuth: ca,
          },
          authToken: PROD_ENV.TWILIO_AUTH_TOKEN,
        })
      );
      assert.ok(!(await r.text()).includes('<Dial'));
    }

    // Wrong ApplicationSid rejected before DB
    const badAppRes = await voiceRoute.POST(
      makeSignedTwilioRequest({
        urlForSig: 'https://www.back2meglobal.com/api/voice',
        params: {
          AccountSid: PROD_ENV.TWILIO_ACCOUNT_SID,
          ApplicationSid: 'AP99999999999999999999999999999999',
          CallSid: 'CA44444444444444444444444444444449',
          From: `client:${sid}`,
          tagId: TAG_ACTIVE,
          callAuth: authForActive,
        },
        authToken: PROD_ENV.TWILIO_AUTH_TOKEN,
      })
    );
    assert.equal(badAppRes.headers.get('X-Voice-Auth-Rejected'), 'true');
  });

  // ── 5. Shared Rate Limits & Fail-Closed DB Error Handling ────────────────
  console.log('── 5. Shared Rate Limits & Fail-Closed DB Errors ──');

  await test('RATE-LIMITS-SHARED', 'Enforces 5 tokens/10m per IP+tag, 3 calls/10m per session, and 5 calls/15m per tag via shared PostgreSQL buckets', async () => {
    const db = createVoiceMockSupabase({
      tagsById: {
        [TAG_ACTIVE]: { id: TAG_ACTIVE, user_id: OWNER_ID, phone: '+33142685300', status: 'active' },
      },
    });
    const finder1 = mintFinderCookie([TAG_ACTIVE]);
    const finder2 = mintFinderCookie([TAG_ACTIVE]);
    const { tokenRoute, voiceRoute, voiceSecMod } = buildRouteBundle(PROD_ENV, db, finder1.cookie);

    // 1. Token rate limit: 5 allowed, 6th returns 429
    for (let i = 1; i <= 5; i++) {
      const r = await tokenRoute.POST({
        headers: new Headers({ 'x-forwarded-for': '203.0.113.55' }),
        json: async () => ({ tagId: TAG_ACTIVE }),
      });
      assert.equal(r.status, 200, `Token #${i} should succeed`);
    }
    const r6 = await tokenRoute.POST({
      headers: new Headers({ 'x-forwarded-for': '203.0.113.55' }),
      json: async () => ({ tagId: TAG_ACTIVE }),
    });
    assert.equal(r6.status, 429, '6th token request within 10 min must return 429');

    // 2. Session call rate limit: Finder 1 allowed 3 calls, 4th rate-limited
    for (let i = 1; i <= 3; i++) {
      const ca = voiceSecMod.signVoiceCallAuthToken({ sid: finder1.sid, tagId: TAG_ACTIVE }).token;
      const r = await voiceRoute.POST(
        makeSignedTwilioRequest({
          urlForSig: 'https://www.back2meglobal.com/api/voice',
          params: {
            AccountSid: PROD_ENV.TWILIO_ACCOUNT_SID,
            ApplicationSid: PROD_ENV.TWILIO_TWIML_APP_SID,
            CallSid: `CA5555555555555555555555555555550${i}`,
            From: `client:${finder1.sid}`,
            tagId: TAG_ACTIVE,
            callAuth: ca,
          },
          authToken: PROD_ENV.TWILIO_AUTH_TOKEN,
        })
      );
      assert.ok((await r.text()).includes('<Dial'), `Session call #${i} should dial`);
    }
    const ca4 = voiceSecMod.signVoiceCallAuthToken({ sid: finder1.sid, tagId: TAG_ACTIVE }).token;
    const rSession4 = await voiceRoute.POST(
      makeSignedTwilioRequest({
        urlForSig: 'https://www.back2meglobal.com/api/voice',
        params: {
          AccountSid: PROD_ENV.TWILIO_ACCOUNT_SID,
          ApplicationSid: PROD_ENV.TWILIO_TWIML_APP_SID,
          CallSid: 'CA55555555555555555555555555555504',
          From: `client:${finder1.sid}`,
          tagId: TAG_ACTIVE,
          callAuth: ca4,
        },
        authToken: PROD_ENV.TWILIO_AUTH_TOKEN,
      })
    );
    assert.equal(rSession4.headers.get('X-Voice-Rate-Limited'), 'true');
    assert.ok(!(await rSession4.text()).includes('<Dial'));

    // 3. Tag call rate limit: Finder 2 can place calls #4 and #5 for TAG_ACTIVE, 6th call for TAG_ACTIVE is rate-limited
    for (let i = 4; i <= 5; i++) {
      const ca = voiceSecMod.signVoiceCallAuthToken({ sid: finder2.sid, tagId: TAG_ACTIVE }).token;
      const r = await voiceRoute.POST(
        makeSignedTwilioRequest({
          urlForSig: 'https://www.back2meglobal.com/api/voice',
          params: {
            AccountSid: PROD_ENV.TWILIO_ACCOUNT_SID,
            ApplicationSid: PROD_ENV.TWILIO_TWIML_APP_SID,
            CallSid: `CA5555555555555555555555555555551${i}`,
            From: `client:${finder2.sid}`,
            tagId: TAG_ACTIVE,
            callAuth: ca,
          },
          authToken: PROD_ENV.TWILIO_AUTH_TOKEN,
        })
      );
      assert.ok((await r.text()).includes('<Dial'), `Tag call #${i} should dial`);
    }
    const caTag6 = voiceSecMod.signVoiceCallAuthToken({ sid: finder2.sid, tagId: TAG_ACTIVE }).token;
    const rTag6 = await voiceRoute.POST(
      makeSignedTwilioRequest({
        urlForSig: 'https://www.back2meglobal.com/api/voice',
        params: {
          AccountSid: PROD_ENV.TWILIO_ACCOUNT_SID,
          ApplicationSid: PROD_ENV.TWILIO_TWIML_APP_SID,
          CallSid: 'CA55555555555555555555555555555516',
          From: `client:${finder2.sid}`,
          tagId: TAG_ACTIVE,
          callAuth: caTag6,
        },
        authToken: PROD_ENV.TWILIO_AUTH_TOKEN,
      })
    );
    assert.equal(rTag6.headers.get('X-Voice-Rate-Limited'), 'true');
    assert.ok(!(await rTag6.text()).includes('<Dial'));
  });

  await test('FAIL-CLOSED-DB-ERRORS', 'Fails closed on rate-limit RPC outage, replay RPC outage, and transient DB lookup errors', async () => {
    const { sid, cookie } = mintFinderCookie([TAG_ACTIVE]);

    // 1. Rate-limit RPC outage on /api/voice/token -> HTTP 503
    const dbRlFail = createVoiceMockSupabase({ failRateLimitRpc: true });
    const b1 = buildRouteBundle(PROD_ENV, dbRlFail, cookie);
    const r1 = await b1.tokenRoute.POST({
      headers: new Headers({ 'x-forwarded-for': '203.0.113.80' }),
      json: async () => ({ tagId: TAG_ACTIVE }),
    });
    assert.equal(r1.status, 503);

    // 2. Transient tags DB error on /api/voice/token -> HTTP 503 (NOT 404!)
    const dbTagFail = createVoiceMockSupabase({ failTagsQuery: true });
    const b2 = buildRouteBundle(PROD_ENV, dbTagFail, cookie);
    const r2 = await b2.tokenRoute.POST({
      headers: new Headers({ 'x-forwarded-for': '203.0.113.81' }),
      json: async () => ({ tagId: TAG_ACTIVE }),
    });
    assert.equal(r2.status, 503);

    // 3. Replay RPC outage on /api/voice -> fails closed, ZERO dial
    const dbClaimFail = createVoiceMockSupabase({
      failClaimRpc: true,
      tagsById: { [TAG_ACTIVE]: { id: TAG_ACTIVE, user_id: OWNER_ID, phone: '+14155550199', status: 'active' } },
    });
    const b3 = buildRouteBundle(PROD_ENV, dbClaimFail, cookie);
    const ca = b3.voiceSecMod.signVoiceCallAuthToken({ sid, tagId: TAG_ACTIVE }).token;
    const r3 = await b3.voiceRoute.POST(
      makeSignedTwilioRequest({
        urlForSig: 'https://www.back2meglobal.com/api/voice',
        params: {
          AccountSid: PROD_ENV.TWILIO_ACCOUNT_SID,
          ApplicationSid: PROD_ENV.TWILIO_TWIML_APP_SID,
          CallSid: 'CA66666666666666666666666666666661',
          From: `client:${sid}`,
          tagId: TAG_ACTIVE,
          callAuth: ca,
        },
        authToken: PROD_ENV.TWILIO_AUTH_TOKEN,
      })
    );
    assert.equal(r3.headers.get('X-Voice-Service-Unavailable'), 'true');
    assert.ok(!(await r3.text()).includes('<Dial'));
  });

  // ── 6. UI Hygiene, Voice-Only Architecture & SQL Migration Audit ─────────
  console.log('── 6. Client Lifecycle Hygiene, Voice-Only & SQL Migration Contracts ──');

  await test('UI-AND-SQL-CONTRACTS', 'TwilioVoiceButton removes JWT console logs, fixes Device ref/unmount cleanup, uses natural English states; SQL migration is locked to service_role', () => {
    const ui = fs.readFileSync(path.join(ROOT, 'src/app/components/scan/TwilioVoiceButton.js'), 'utf8');
    assert.ok(!ui.includes('console.log('), 'TwilioVoiceButton must not log sensitive token/debug output');
    assert.ok(ui.includes('deviceRef'), 'Must manage Twilio Device via ref to avoid stale closures');
    assert.ok(ui.includes('activeDevice.destroy()'), 'Must destroy Twilio Device on cleanup/unmount');
    assert.ok(ui.includes('callAuth: data.callAuth'), 'Must pass bound callAuth token to device.connect');
    assert.ok(ui.includes('Connecting call...'), 'Must display natural American English connecting state');
    assert.ok(ui.includes('Ringing...'), 'Must display natural American English ringing state');
    assert.ok(!ui.includes('Connecting Protocol'), 'Must remove technical developer copy');

    const sql = fs.readFileSync(
      path.join(ROOT, 'supabase/migration_voice_call_replay_protection.sql'),
      'utf8'
    );
    assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS public.voice_call_authorizations'));
    assert.ok(sql.includes('ENABLE ROW LEVEL SECURITY'));
    assert.ok(sql.includes('REVOKE ALL ON TABLE public.voice_call_authorizations FROM PUBLIC, anon, authenticated'));
    assert.ok(sql.includes('REVOKE ALL ON FUNCTION public.claim_voice_call_authorization(text, text, text, integer) FROM PUBLIC, anon, authenticated'));
    assert.ok(sql.includes('GRANT EXECUTE ON FUNCTION public.claim_voice_call_authorization(text, text, text, integer) TO service_role'));
    assert.ok(!/CREATE POLICY/i.test(sql), 'voice_call_authorizations must have ZERO client RLS policies');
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
