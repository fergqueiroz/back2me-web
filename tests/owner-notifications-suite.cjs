/**
 * Back2Me Global — Offline Owner Notification, Read Watermark & Scan Alerts Cleanup Suite
 *
 * Strictly offline (zero network calls, zero live DB connections, zero real emails).
 * Tests:
 *   1. Unread chat math, monotonic read watermarks, hidden-tab protection, and concurrent message safety.
 *   2. Authenticated /api/chat/owner/read ownership & validation contract.
 *   3. Privacy-safe Resend scan & message email templates (zero PII/medical/GPS/raw message leaks).
 *   4. Concurrency-safe atomic email cooldown claim, first-contact guarantee, transient failure release,
 *      and EMAIL_DEV_ALLOWLIST enforcement under staging (NODE_ENV=production + VERCEL_ENV=production).
 *   5. Vercel next/server `after()` wiring, Scan Alerts "Open Chat" removal, and additive SQL hardening.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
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
  const exportNames = [
    ...[...orig.matchAll(/export\s+(?:async\s+)?function\s+(\w+)/g)].map((m) => m[1]),
    ...[...orig.matchAll(/export\s+const\s+(\w+)\s*=/g)].map((m) => m[1]),
  ];
  code += `\nmodule.exports = { ${exportNames.join(', ')} };`;

  const modObj = { exports: {} };
  const sandbox = {
    module: modObj,
    exports: modObj.exports,
    require: customRequire,
    process: { ...process, env: { ...envPatch } },
    console: { log: () => {}, warn: () => {}, error: () => {} },
    Response,
    URL,
    Buffer,
    Date,
    setTimeout,
    clearTimeout,
    globalThis,
  };
  vm.runInNewContext(code, sandbox, { filename: fullPath });
  return modObj.exports;
}

/**
 * Simulates the Postgres atomic cooldown table + RPCs, chat_sessions, profiles,
 * and admin_audit_logs in-memory with strict single-statement atomic semantics.
 */
function createMockNotificationDb({ ownerEmail = 'owner@example.com', initialWatermark = null } = {}) {
  const cooldowns = new Map();
  const auditLogs = [];
  let nowMs = Date.parse('2026-12-01T12:00:00.000Z');
  let sessionWatermark = initialWatermark;

  const db = {
    cooldowns,
    auditLogs,
    setNow(iso) {
      nowMs = Date.parse(iso);
    },
    setSessionWatermark(iso) {
      sessionWatermark = iso;
    },
    async rpc(name, params) {
      if (name === 'claim_owner_notification_email') {
        const key = params.p_dedupe_key;
        const cooldownMs = Math.max(params.p_cooldown_seconds || 0, 0) * 1000;
        const existing = cooldowns.get(key);
        if (!existing) {
          const rec = {
            dedupe_key: key,
            last_claimed_at: nowMs,
            last_event_id: params.p_event_id,
            email_count: 1,
          };
          cooldowns.set(key, rec);
          return { data: [{ claimed: true, email_count: 1, last_claimed_at: new Date(nowMs).toISOString() }], error: null };
        }
        if (existing.last_claimed_at <= nowMs - cooldownMs) {
          existing.last_claimed_at = nowMs;
          existing.last_event_id = params.p_event_id;
          existing.email_count += 1;
          return { data: [{ claimed: true, email_count: existing.email_count, last_claimed_at: new Date(nowMs).toISOString() }], error: null };
        }
        return { data: [{ claimed: false, email_count: null, last_claimed_at: null }], error: null };
      }

      if (name === 'release_owner_notification_email_claim') {
        const existing = cooldowns.get(params.p_dedupe_key);
        if (!existing || existing.last_event_id !== params.p_event_id) {
          return { data: false, error: null };
        }
        if (existing.email_count <= 1) {
          cooldowns.delete(params.p_dedupe_key);
          return { data: true, error: null };
        }
        existing.email_count -= 1;
        existing.last_claimed_at = Number.NEGATIVE_INFINITY;
        return { data: true, error: null };
      }

      throw new Error(`Unexpected mock RPC: ${name}`);
    },
    from(table) {
      if (table === 'profiles') {
        return {
          select() {
            return {
              eq() {
                return {
                  maybeSingle: async () => ({ data: ownerEmail ? { email: ownerEmail } : null, error: null }),
                };
              },
            };
          },
        };
      }
      if (table === 'chat_sessions') {
        return {
          select() {
            return {
              eq() {
                return {
                  maybeSingle: async () => ({ data: { owner_last_read_at: sessionWatermark }, error: null }),
                };
              },
            };
          },
        };
      }
      if (table === 'admin_audit_logs') {
        return {
          insert: async (row) => {
            auditLogs.push(row);
            return { data: row, error: null };
          },
          select() {
            const filters = {};
            const chain = {
              eq(col, val) {
                filters[col] = val;
                return chain;
              },
              contains(col, obj) {
                filters[col] = obj;
                return chain;
              },
              maybeSingle: async () => {
                const match = auditLogs.find(
                  (r) =>
                    (!filters.action || r.action === filters.action) &&
                    (!filters.target_id || String(r.target_id) === String(filters.target_id)) &&
                    (!filters.metadata?.idempotency_key ||
                      r.metadata?.idempotency_key === filters.metadata.idempotency_key)
                );
                return { data: match ? { id: 'audit_1' } : null, error: null };
              },
            };
            return chain;
          },
        };
      }
      throw new Error(`Unexpected mock table: ${table}`);
    },
  };
  return db;
}

async function main() {
  console.log('\n══════════════════════════════════════════════════════════════');
  console.log(' Back2Me Global — Offline Owner Notifications & Read Watermark');
  console.log(' (Unit + Mocked + Static Contract — Zero Network / Zero DB)');
  console.log('══════════════════════════════════════════════════════════════\n');

  const ownerNotifs = await import(pathToFileURL(path.join(ROOT, 'src/lib/owner-notifications.js')).href);
  const emailTemplates = await import(pathToFileURL(path.join(ROOT, 'src/lib/email-templates.js')).href);

  const TAG_1 = '11111111-1111-4111-8111-111111111111';
  const SESS_1 = '22222222-2222-4222-8222-222222222222';
  const SESS_2 = '33333333-3333-4333-8333-333333333333';
  const MSG_1 = '44444444-4444-4444-8444-444444444444';
  const MSG_2 = '55555555-5555-4555-8555-555555555555';
  const OWNER_1 = '66666666-6666-4666-8666-666666666666';
  const SCAN_1 = '77777777-7777-4777-8777-777777777777';
  const SCAN_2 = '88888888-8888-4888-8888-888888888888';

  // ── 1. Unread Watermark Math & Visibility Gating ─────────────────────────
  console.log('── 1. Unread Watermark Math & Hidden-Tab Protection ──');

  await test('UNREAD-MATH', 'Counts only Finder messages newer than owner_last_read_at; preserves concurrent newer messages as unread', () => {
    const sessions = [
      { id: SESS_1, tag_id: TAG_1, finder_session_id: 'finder_aaa', owner_last_read_at: null },
      { id: SESS_2, tag_id: TAG_1, finder_session_id: 'finder_bbb', owner_last_read_at: '2026-12-01T12:00:05.000Z' },
    ];
    const messages = [
      { id: MSG_1, tag_id: TAG_1, finder_session_id: 'finder_aaa', sender_type: 'finder', created_at: '2026-12-01T12:00:01.000Z' },
      { id: MSG_2, tag_id: TAG_1, finder_session_id: 'finder_aaa', sender_type: 'owner', created_at: '2026-12-01T12:00:02.000Z' },
      // Already read in SESS_2 (exact watermark)
      { id: '99999999-9999-4999-8999-999999999991', tag_id: TAG_1, finder_session_id: 'finder_bbb', sender_type: 'finder', created_at: '2026-12-01T12:00:05.000Z' },
      // Concurrent message arriving 1ms after watermark in SESS_2 MUST stay unread
      { id: '99999999-9999-4999-8999-999999999992', tag_id: TAG_1, finder_session_id: 'finder_bbb', sender_type: 'finder', created_at: '2026-12-01T12:00:05.001Z' },
    ];

    const summary = ownerNotifs.computeUnreadChatSummary(sessions, messages);
    assert.equal(summary.totalUnread, 2);
    assert.equal(summary.unreadBySession[SESS_1], 1);
    assert.equal(summary.unreadBySession[SESS_2], 1);
  });

  await test('WATERMARK-MONOTONIC', 'Watermark never moves backward and blocks hidden/background tabs from marking messages read', () => {
    assert.equal(ownerNotifs.canAdvanceWatermark('2026-12-01T12:00:10.000Z', '2026-12-01T12:00:05.000Z'), false);
    assert.equal(ownerNotifs.canAdvanceWatermark('2026-12-01T12:00:10.000Z', '2026-12-01T12:00:10.000Z'), false);
    assert.equal(ownerNotifs.canAdvanceWatermark('2026-12-01T12:00:10.000Z', '2026-12-01T12:00:11.000Z'), true);
    assert.equal(ownerNotifs.canAdvanceWatermark(null, '2026-12-01T12:00:01.000Z'), true);

    const msg = { id: MSG_1, sender_type: 'finder', created_at: '2026-12-01T12:00:15.000Z' };

    // Hidden tab MUST NOT mark read even if conversation is open
    assert.equal(
      ownerNotifs.shouldAdvanceDisplayedWatermark({
        documentVisibility: 'hidden',
        isOnChatPage: true,
        isThreadSelected: true,
        latestDisplayedFinderMessage: msg,
        currentWatermark: null,
      }),
      false
    );

    // Outside /dashboard/chat MUST NOT mark read
    assert.equal(
      ownerNotifs.shouldAdvanceDisplayedWatermark({
        documentVisibility: 'visible',
        isOnChatPage: false,
        isThreadSelected: true,
        latestDisplayedFinderMessage: msg,
        currentWatermark: null,
      }),
      false
    );

    // Visible + selected + persisted UUID Finder message newer than watermark -> ALLOWED
    assert.equal(
      ownerNotifs.shouldAdvanceDisplayedWatermark({
        documentVisibility: 'visible',
        isOnChatPage: true,
        isThreadSelected: true,
        latestDisplayedFinderMessage: msg,
        currentWatermark: '2026-12-01T12:00:10.000Z',
      }),
      true
    );

    // Optimistic client temp_ ID is ignored by getLatestDisplayedFinderMessage
    const latest = ownerNotifs.getLatestDisplayedFinderMessage([
      { id: MSG_1, sender_type: 'finder', created_at: '2026-12-01T12:00:01.000Z' },
      { id: 'temp_123456', sender_type: 'finder', created_at: '2026-12-01T12:00:99.000Z' },
      { id: MSG_2, sender_type: 'owner', created_at: '2026-12-01T12:00:50.000Z' },
    ]);
    assert.equal(latest?.id, MSG_1);
  });

  // ── 2. Authenticated Owner Read-Watermark Route ──────────────────────────
  console.log('\n── 2. /api/chat/owner/read Authorization & Validation ──');

  await test('OWNER-READ-API', 'Enforces auth (401), UUID validation (400), ownership (404), and RPC watermark update (200)', async () => {
    let mockAuthUser = null;
    let rpcCalls = [];
    let rpcReturn = '2026-12-01T12:00:01.000Z';

    const readRoute = loadServerModule('src/app/api/chat/owner/read/route.js', (id) => {
      if (id === 'next/server') {
        return {
          NextResponse: {
            json: (data, init = {}) => ({ status: init.status || 200, json: async () => data }),
          },
        };
      }
      if (id === '@/lib/owner-notifications') return ownerNotifs;
      if (id === '@/lib/supabase/server') {
        return {
          createClient: async () => ({
            auth: { getUser: async () => ({ data: { user: mockAuthUser }, error: null }) },
          }),
          createAdminClient: () => ({
            rpc: async (fn, args) => {
              rpcCalls.push({ fn, args });
              return { data: rpcReturn, error: null };
            },
          }),
        };
      }
      return require(id);
    });

    // 1. Unauthenticated -> 401
    const r401 = await readRoute.POST({ json: async () => ({ sessionId: SESS_1, lastDisplayedMessageId: MSG_1 }) });
    assert.equal(r401.status, 401);

    // 2. Authenticated with invalid UUID -> 400 (cannot pass raw timestamps)
    mockAuthUser = { id: OWNER_1 };
    const r400 = await readRoute.POST({ json: async () => ({ sessionId: SESS_1, lastDisplayedMessageId: '2099-01-01T00:00:00Z' }) });
    assert.equal(r400.status, 400);

    // 3. Cross-account / unauthorized (RPC returns null) -> 404
    rpcReturn = null;
    const r404 = await readRoute.POST({ json: async () => ({ sessionId: SESS_1, lastDisplayedMessageId: MSG_1 }) });
    assert.equal(r404.status, 404);

    // 4. Valid owner + message -> 200 and passes exact p_owner_id from session
    rpcReturn = '2026-12-01T12:00:01.000Z';
    rpcCalls = [];
    const r200 = await readRoute.POST({ json: async () => ({ sessionId: SESS_1, lastDisplayedMessageId: MSG_1 }) });
    const b200 = await r200.json();
    assert.equal(r200.status, 200);
    assert.equal(b200.ownerLastReadAt, '2026-12-01T12:00:01.000Z');
    assert.equal(rpcCalls[0].fn, 'advance_chat_session_read_watermark');
    assert.equal(rpcCalls[0].args.p_owner_id, OWNER_1);
    assert.equal(rpcCalls[0].args.p_last_displayed_message_id, MSG_1);
  });

  // ── 3. Privacy-Safe Branded Email Templates ──────────────────────────────
  console.log('\n── 3. Privacy-Safe Owner Alert Email Templates ──');

  await test('EMAIL-PRIVACY', 'Scan and message emails use exact subjects, login-protected CTAs, and expose ZERO sensitive PII', () => {
    const scanEmail = emailTemplates.buildOwnerScanAlertEmail(
      {
        tagType: 'wristband',
        scannedAt: '2026-12-01T12:00:00.000Z',
        // Deliberately pass sensitive fields to prove the builder ignores them
        assignedTo: 'Leo Rivera',
        medicalInfo: 'Severe peanut allergy EpiPen',
        phone: '+12025550100',
        latitude: 40.7128,
        longitude: -74.006,
      },
      { appUrl: 'https://back2me-web-staging.vercel.app' }
    );

    assert.equal(scanEmail.subject, 'Your Back2Me tag has been scanned!');
    assert.ok(scanEmail.html.includes('https://back2me-web-staging.vercel.app/dashboard/alerts'));
    for (const forbidden of ['Leo Rivera', 'peanut', 'EpiPen', '2025550100', '40.7128', '-74.006', '/api/media/']) {
      assert.ok(!scanEmail.html.includes(forbidden), `Scan email HTML must not leak "${forbidden}"`);
      assert.ok(!scanEmail.text.includes(forbidden), `Scan email text must not leak "${forbidden}"`);
    }

    const msgEmail = emailTemplates.buildOwnerNewMessageAlertEmail(
      {
        tagType: 'wristband',
        sessionId: SESS_1,
        messageType: 'photo',
        sentAt: '2026-12-01T12:01:00.000Z',
        // Deliberately pass sensitive fields to prove the builder ignores them
        assignedTo: 'Leo Rivera',
        rawText: 'I found your child at Main St park call me at 555-0199',
        photoUrl: '/api/media/chat-photo?path=secret.jpg',
        phone: '+12025550100',
        latitude: 40.7128,
      },
      { appUrl: 'https://back2me-web-staging.vercel.app' }
    );

    assert.equal(msgEmail.subject, 'Someone is trying to reach you!');
    assert.ok(msgEmail.html.includes(`https://back2me-web-staging.vercel.app/dashboard/chat?session=${SESS_1}`));
    for (const forbidden of ['Leo Rivera', 'Main St', '555-0199', '2025550100', '/api/media/', 'secret.jpg', '40.7128']) {
      assert.ok(!msgEmail.html.includes(forbidden), `Message email HTML must not leak "${forbidden}"`);
      assert.ok(!msgEmail.text.includes(forbidden), `Message email text must not leak "${forbidden}"`);
    }
  });

  // ── 4. Atomic Cooldowns, First-Contact Guarantee & Staging Allowlist ─────
  console.log('\n── 4. Atomic Cooldowns, First-Contact & Staging Isolation ──');

  await test('EMAIL-CONCURRENCY-COOLDOWN', 'Concurrent scan alerts send strictly once; transient failure releases claim; first-contact message never suppressed by empty chat open', async () => {
    const prodEnv = {
      NODE_ENV: 'production',
      VERCEL_ENV: 'production',
      NEXT_PUBLIC_APP_URL: 'https://www.back2meglobal.com',
      STRIPE_SECRET_KEY: 'sk_live_mock_only',
      RESEND_API_KEY: 're_mock_only',
    };
    const db = createMockNotificationDb({ ownerEmail: 'owner@example.com', initialWatermark: null });

    let fetchCount = 0;
    let shouldFail = false;
    const mockFetch = async () => {
      fetchCount += 1;
      if (shouldFail) {
        return { ok: false, status: 500, json: async () => ({ message: 'Resend outage' }) };
      }
      return { ok: true, status: 200, json: async () => ({ id: `re_${fetchCount}` }) };
    };

    const emailService = loadServerModule(
      'src/lib/email-service.js',
      (id) => {
        if (id === './supabase/server') return { createAdminClient: () => db };
        if (id === './app-env.js') return loadServerModule('src/lib/app-env.js', require, prodEnv);
        if (id === './owner-notifications.js') return ownerNotifs;
        if (id === './email-templates') return emailTemplates;
        return require(id);
      },
      prodEnv
    );

    // 1. Concurrent scans for the same (tag, finder_session) -> strictly ONE email sent
    const [scanA, scanB] = await Promise.all([
      emailService.sendOwnerScanAlertEmail(
        { scanId: SCAN_1, tagId: TAG_1, tagType: 'wristband', ownerUserId: OWNER_1, finderSessionId: 'finder_abc', scannedAt: '2026-12-01T12:00:00.000Z' },
        { supabase: db, fetchImpl: mockFetch }
      ),
      emailService.sendOwnerScanAlertEmail(
        { scanId: SCAN_2, tagId: TAG_1, tagType: 'wristband', ownerUserId: OWNER_1, finderSessionId: 'finder_abc', scannedAt: '2026-12-01T12:00:01.000Z' },
        { supabase: db, fetchImpl: mockFetch }
      ),
    ]);
    assert.equal(fetchCount, 1, 'Concurrent duplicate scans must send strictly 1 Resend email');
    assert.deepEqual([scanA.status, scanB.status].sort(), ['cooldown_skipped', 'sent']);

    // 2. First Finder message in same session MUST send (separate dedupe key from scan; empty chat watermark=null)
    //    Simulate transient Resend failure on first attempt -> must release cooldown claim cleanly!
    shouldFail = true;
    const failedFirst = await emailService.sendOwnerNewMessageAlertEmail(
      { messageId: MSG_1, messageCreatedAt: '2026-12-01T12:00:10.000Z', messageType: 'text', sessionId: SESS_1, tagId: TAG_1, tagType: 'wristband', ownerUserId: OWNER_1, finderSessionId: 'finder_abc' },
      { supabase: db, fetchImpl: mockFetch }
    );
    assert.equal(failedFirst.status, 'failed');
    assert.equal(db.cooldowns.has(`msg:${TAG_1}:finder_abc`), false, 'Failed first-contact email must release cooldown claim');

    // Retry / next message succeeds and claims cooldown
    shouldFail = false;
    const sentMsg = await emailService.sendOwnerNewMessageAlertEmail(
      { messageId: MSG_2, messageCreatedAt: '2026-12-01T12:00:20.000Z', messageType: 'text', sessionId: SESS_1, tagId: TAG_1, tagType: 'wristband', ownerUserId: OWNER_1, finderSessionId: 'finder_abc' },
      { supabase: db, fetchImpl: mockFetch }
    );
    assert.equal(sentMsg.status, 'sent');
    assert.equal(fetchCount, 3);

    // 3. Rapid follow-up within 10-minute cooldown is throttled
    db.setNow('2026-12-01T12:05:00.000Z');
    const throttled = await emailService.sendOwnerNewMessageAlertEmail(
      { messageId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', messageCreatedAt: '2026-12-01T12:05:00.000Z', messageType: 'text', sessionId: SESS_1, tagId: TAG_1, tagType: 'wristband', ownerUserId: OWNER_1, finderSessionId: 'finder_abc' },
      { supabase: db, fetchImpl: mockFetch }
    );
    assert.equal(throttled.status, 'cooldown_skipped');
    assert.equal(fetchCount, 3);

    // 4. After 10-minute cooldown, if Owner ALREADY viewed that exact message -> skipped as already_viewed
    db.setNow('2026-12-01T12:12:00.000Z');
    db.setSessionWatermark('2026-12-01T12:12:00.000Z');
    const alreadyViewed = await emailService.sendOwnerNewMessageAlertEmail(
      { messageId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', messageCreatedAt: '2026-12-01T12:12:00.000Z', messageType: 'text', sessionId: SESS_1, tagId: TAG_1, tagType: 'wristband', ownerUserId: OWNER_1, finderSessionId: 'finder_abc' },
      { supabase: db, fetchImpl: mockFetch }
    );
    assert.equal(alreadyViewed.status, 'already_viewed');
    assert.equal(fetchCount, 3);
  });

  await test('STAGING-ALLOWLIST', 'Owner alert emails respect EMAIL_DEV_ALLOWLIST on Vercel staging (NODE_ENV=production + VERCEL_ENV=production)', async () => {
    const stagingEnv = {
      NODE_ENV: 'production',
      VERCEL_ENV: 'production',
      NEXT_PUBLIC_APP_ENV: 'staging',
      NEXT_PUBLIC_APP_URL: 'https://back2me-web-staging.vercel.app',
      STRIPE_SECRET_KEY: 'sk_test_mock_only',
      RESEND_API_KEY: 're_mock_only',
      EMAIL_DEV_ALLOWLIST: 'allowed-dev@example.com',
    };
    const db = createMockNotificationDb({ ownerEmail: 'dev.owner@back2me.test' });
    let fetchCalls = 0;

    const stagingSvc = loadServerModule(
      'src/lib/email-service.js',
      (id) => {
        if (id === './supabase/server') return { createAdminClient: () => db };
        if (id === './app-env.js') return loadServerModule('src/lib/app-env.js', require, stagingEnv);
        if (id === './owner-notifications.js') return ownerNotifs;
        if (id === './email-templates') return emailTemplates;
        return require(id);
      },
      stagingEnv
    );

    const res = await stagingSvc.sendOwnerScanAlertEmail(
      { scanId: SCAN_1, tagId: TAG_1, tagType: 'wristband', ownerUserId: OWNER_1, finderSessionId: 'finder_staging', scannedAt: '2026-12-01T12:00:00.000Z' },
      { supabase: db, fetchImpl: async () => { fetchCalls++; return { ok: true, status: 200, json: async () => ({ id: 'x' }) }; } }
    );
    assert.equal(res.status, 'blocked_dev_guard');
    assert.equal(fetchCalls, 0, 'Non-allowlisted staging recipient must never trigger Resend HTTP request');
  });

  // ── 5. Static Contract: Vercel after(), Scan Alerts Cleanup & SQL ────────
  console.log('\n── 5. Static Contract: Vercel after(), Scan Alerts & SQL Migration ──');

  await test('VERCEL-AFTER-CONTRACT', 'Scan and Finder chat routes schedule emails via next/server after() inside try/catch', () => {
    const scanRoute = fs.readFileSync(path.join(ROOT, 'src/app/api/scan/session/route.js'), 'utf8');
    const finderRoute = fs.readFileSync(path.join(ROOT, 'src/app/api/chat/finder/route.js'), 'utf8');

    assert.ok(scanRoute.includes("import { NextResponse, after } from 'next/server'"));
    assert.ok(scanRoute.includes('after(async () =>') && scanRoute.includes('sendOwnerScanAlertEmail'));
    assert.ok(finderRoute.includes("import { NextResponse, after } from 'next/server'"));
    assert.ok(finderRoute.includes('after(async () =>') && finderRoute.includes('sendOwnerNewMessageAlertEmail'));
  });

  await test('SCAN-ALERTS-CLEANUP', 'Scan Alerts removes broken Open Chat button while preserving View on Map and is_read tracking', () => {
    const alertsPage = fs.readFileSync(path.join(ROOT, 'src/app/dashboard/alerts/page.js'), 'utf8');
    assert.ok(!alertsPage.includes('Open Chat'), 'Open Chat button must be removed from Scan Alerts');
    assert.ok(!alertsPage.includes('/dashboard/tags/'), 'Broken /dashboard/tags/.../chat link must be removed');
    assert.ok(alertsPage.includes('View on Map'), 'View on Map button must be preserved');
    assert.ok(
      alertsPage.includes("rpc('mark_owner_scans_read'") && alertsPage.includes('notifyScansMarkedRead'),
      'Unread scan marking via mark_owner_scans_read RPC must be preserved'
    );
  });

  await test('SQL-MIGRATION-HARDENING', 'Additive SQL migration preserves RLS, enforces service_role-only RPCs, monotonic GREATEST watermark, and atomic ON CONFLICT cooldown', () => {
    const migSql = fs.readFileSync(path.join(ROOT, 'supabase/migration_chat_unread_tracking.sql'), 'utf8');
    assert.ok(migSql.includes('ADD COLUMN IF NOT EXISTS owner_last_read_at'));
    assert.ok(migSql.includes('CREATE TABLE IF NOT EXISTS public.notification_email_cooldowns'));
    assert.ok(migSql.includes('ENABLE ROW LEVEL SECURITY'));
    assert.ok(migSql.includes('REVOKE ALL ON TABLE public.notification_email_cooldowns FROM PUBLIC, anon, authenticated'));
    assert.ok(migSql.includes('GREATEST('), 'Watermark RPC must be monotonic via GREATEST');
    assert.ok(migSql.includes("m.sender_type = 'finder'"), 'Watermark RPC must bind strictly to Finder messages');
    assert.ok(migSql.includes('ON CONFLICT (dedupe_key) DO UPDATE'), 'Cooldown claim must use single-statement atomic upsert');
    assert.ok(!migSql.includes('GRANT UPDATE ON TABLE public.messages'), 'messages must remain non-updatable by authenticated');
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
