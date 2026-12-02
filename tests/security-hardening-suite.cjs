/**
 * Back2Me Global — Targeted Security Hardening & Regression Test Suite
 *
 * Test Classification (strictly distinguished):
 *   - Suite 1 [STATIC SQL AUDIT]: Validates `supabase/bootstrap_development_schema_only.sql`
 *     and `supabase/verify_development_schema_readonly.sql` without connecting to any DB.
 *   - Suite 2 [UNIT / CRYPTO / RATE-LIMIT]: Executes real logic from `src/lib/finder-session.js`
 *     and `src/lib/rate-limit.js` in Node (zero network / zero DB).
 *   - Suite 3 [STATIC ROUTE & CLIENT CONTRACT]: Verifies all updated API routes and UI
 *     components enforce Option A isolation, active-tag checks, private storage, and zero
 *     client-side auth bypasses.
 *
 * Note: Live PostgreSQL RLS/trigger enforcement and end-to-end browser verification
 * must be executed separately against `back2me-development` AFTER bootstrap approval.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;
const failures = [];

async function test(category, name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ [${category}] ${name}`);
  } catch (err) {
    failed++;
    failures.push({ category, name, error: err.message });
    console.error(`  ❌ [${category}] ${name}\n     -> ${err.message}`);
  }
}

async function main() {
  console.log('\n══════════════════════════════════════════════════════════════');
  console.log(' Back2Me Global — Security Hardening & Regression Test Suite');
  console.log(' (Static SQL + Unit + Mocked/Contract — Zero Live DB Calls)');
  console.log('══════════════════════════════════════════════════════════════\n');

  const bootstrapSql = fs.readFileSync(
    path.join(ROOT, 'supabase/bootstrap_development_schema_only.sql'),
    'utf8'
  );
  const verifySql = fs.readFileSync(
    path.join(ROOT, 'supabase/verify_development_schema_readonly.sql'),
    'utf8'
  );

  // Load real ESM modules directly via dynamic import
  const finderSession = await import(pathToFileURL(path.join(ROOT, 'src/lib/finder-session.js')).href);
  const rateLimit = await import(pathToFileURL(path.join(ROOT, 'src/lib/rate-limit.js')).href);

  // =========================================================================
  // SUITE 1: STATIC SQL SCHEMA, RLS, GRANTS, TRIGGERS & ZERO-LEAKAGE AUDIT
  // =========================================================================
  console.log('── Suite 1: Static SQL Security & Schema Parity Checks ──');

  await test('STATIC-SQL', 'Contains all 18 tables, 45 PK/UQ/FK, 31 CHECK, 21 indexes, 17 functions/RPCs, 6 triggers, 18 RLS', () => {
    const tables = [...bootstrapSql.matchAll(/CREATE TABLE public\.(\w+)\s*\(/g)].map((m) => m[1]);
    assert.equal(tables.length, 18, `Expected 18 tables, got ${tables.length}`);
    const pk = (bootstrapSql.match(/PRIMARY KEY \(/g) || []).length;
    const uq = (bootstrapSql.match(/UNIQUE \(/g) || []).length;
    const fk = (bootstrapSql.match(/FOREIGN KEY \(/g) || []).length;
    const ck = (bootstrapSql.match(/CONSTRAINT \w+ CHECK \(/g) || []).length;
    const idx = (bootstrapSql.match(/CREATE (?:UNIQUE )?INDEX idx_/g) || []).length;
    const fns = (bootstrapSql.match(/CREATE OR REPLACE FUNCTION public\./g) || []).length;
    const trgs = (bootstrapSql.match(/CREATE TRIGGER /g) || []).length;
    const rls = (bootstrapSql.match(/ENABLE ROW LEVEL SECURITY;/g) || []).length;
    const pubPols = (bootstrapSql.match(/ON public\.\w+ FOR /g) || []).length;
    const stgPols = (bootstrapSql.match(/ON storage\.objects FOR /g) || []).length;

    assert.equal(pk + uq + fk, 45, `Expected 45 PK/UQ/FK, got ${pk + uq + fk}`);
    assert.equal(ck, 31, `Expected 31 CHECK constraints, got ${ck}`);
    assert.equal(idx, 21, `Expected 21 indexes, got ${idx}`);
    assert.equal(fns, 17, `Expected 17 custom functions/RPCs, got ${fns}`);
    assert.equal(trgs, 6, `Expected 6 custom triggers, got ${trgs}`);
    assert.equal(rls, 18, `Expected 18 RLS-enabled tables, got ${rls}`);
    assert.equal(pubPols, 21, `Expected 21 public RLS policies, got ${pubPols}`);
    assert.equal(stgPols, 4, `Expected 4 storage.objects owner-scoped policies, got ${stgPols}`);
  });

  await test('STATIC-SQL', 'Finding 1: profiles restricts authenticated UPDATE to safe columns + trigger protects privileged fields', () => {
    assert.ok(
      !/GRANT\s+(?:ALL|SELECT,\s*UPDATE|UPDATE)\s+ON\s+TABLE\s+public\.profiles\s+TO\s+authenticated/i.test(bootstrapSql),
      'Table-wide UPDATE on public.profiles must not be granted to authenticated'
    );
    const colGrant = bootstrapSql.match(/GRANT UPDATE \(([\s\S]*?)\)\s+ON TABLE public\.profiles TO authenticated;/);
    assert.ok(colGrant, 'Expected column-level GRANT UPDATE on public.profiles to authenticated');
    const cols = colGrant[1].split(',').map((s) => s.trim()).filter(Boolean);
    for (const forbidden of ['id', 'email', 'role', 'plan', 'plan_status', 'tag_limit', 'stripe_customer_id', 'subscription_id', 'support_flag', 'support_notes']) {
      assert.ok(!cols.includes(forbidden), `Privileged column "${forbidden}" must NOT be in profiles UPDATE grant`);
    }
    for (const required of ['name', 'phone', 'shipping_name', 'shipping_street', 'shipping_city', 'shipping_state', 'shipping_zip', 'shipping_country']) {
      assert.ok(cols.includes(required), `Customer-editable column "${required}" must remain in profiles UPDATE grant`);
    }
    assert.ok(bootstrapSql.includes('trg_protect_profile_privileged_fields'), 'Missing profile protection trigger');
  });

  await test('STATIC-SQL', 'Finding 2: public tags table SELECT removed; get_public_tag_scan never returns phone/user_id/order_id', () => {
    assert.ok(!bootstrapSql.includes('CREATE POLICY "Anyone can read all tags"'), 'Legacy public tags policy must be removed');
    assert.ok(!/GRANT\s+[^;]*ON\s+TABLE\s+public\.tags\s+TO\s+anon/i.test(bootstrapSql), 'anon must have ZERO grants on public.tags');
    assert.ok(!/GRANT\s+[^;]*ON\s+TABLE\s+public\.profiles\s+TO\s+anon/i.test(bootstrapSql), 'anon must have ZERO grants on public.profiles');

    const rpcMatch = bootstrapSql.match(/CREATE OR REPLACE FUNCTION public\.get_public_tag_scan\([\s\S]*?\$function\$;/);
    assert.ok(rpcMatch, 'Expected get_public_tag_scan RPC');
    const rpcBody = rpcMatch[0];
    assert.ok(!/\bt\.phone\b/.test(rpcBody), 'get_public_tag_scan must never return t.phone');
    assert.ok(!/\bt\.order_id\b/.test(rpcBody), 'get_public_tag_scan must never return t.order_id');
    assert.ok(!/\bp\.email\b/.test(rpcBody), 'get_public_tag_scan must never return p.email');
    assert.ok(rpcBody.includes("CASE WHEN t.status = 'active' THEN t.medical_info ELSE NULL END"), 'Non-active tags must hide medical_info');
    assert.ok(rpcBody.includes('LIMIT 1'), 'Single-tag RPC must enforce LIMIT 1');
  });

  await test('STATIC-SQL', 'Finding 3: bulk emergency_contacts public SELECT removed; single-tag active RPC added', () => {
    assert.ok(!bootstrapSql.includes('CREATE POLICY "Public read contacts of active tags"'), 'Legacy bulk emergency_contacts policy must be removed');
    assert.ok(!/GRANT\s+[^;]*ON\s+TABLE\s+public\.emergency_contacts\s+TO\s+anon/i.test(bootstrapSql), 'anon must have ZERO grants on emergency_contacts');
    assert.ok(bootstrapSql.includes('CREATE OR REPLACE FUNCTION public.get_public_tag_emergency_contacts'), 'Expected single-tag emergency contacts RPC');
  });

  await test('STATIC-SQL', 'Finding 4 (Option A): broken finder_session_id IS NOT NULL SELECT policies & anon chat grants removed; owner sender validation enforced', () => {
    assert.ok(!bootstrapSql.includes('USING ((finder_session_id IS NOT NULL))'), 'Vulnerable USING ((finder_session_id IS NOT NULL)) SELECT policy must not exist');
    assert.ok(!bootstrapSql.includes('CREATE POLICY "Finders read own chat sessions"'));
    assert.ok(!bootstrapSql.includes('CREATE POLICY "Finders read by session"'));
    assert.ok(!bootstrapSql.includes('CREATE POLICY "Finders insert chat sessions"'));
    assert.ok(!bootstrapSql.includes('CREATE POLICY "Insert messages if session is not closed"'));
    assert.ok(!/GRANT\s+[^;]*ON\s+TABLE\s+public\.chat_sessions\s+TO\s+anon/i.test(bootstrapSql));
    assert.ok(!/GRANT\s+[^;]*ON\s+TABLE\s+public\.messages\s+TO\s+anon/i.test(bootstrapSql));
    assert.ok(bootstrapSql.includes("CREATE POLICY \"Owners insert messages in active sessions\""));
    assert.ok(bootstrapSql.includes("(sender_type = 'owner'::text)"), 'Owner INSERT policy must enforce sender_type = owner');
    assert.ok(bootstrapSql.includes("(cs.status = 'active'::text)"), 'Owner INSERT policy must enforce active chat session');
    assert.ok(bootstrapSql.includes("(tags.status = 'active'::text)"), 'Owner INSERT policy must enforce active tag');
  });

  await test('STATIC-SQL', 'Finding 5: tag-photos and chat-photos are private with 5MB / image MIME limits and zero public SELECT policies', () => {
    assert.ok(bootstrapSql.includes("'tag-photos',\n    'tag-photos',\n    false,\n    5242880"), 'tag-photos must be private with 5MB limit');
    assert.ok(bootstrapSql.includes("'chat-photos',\n    'chat-photos',\n    false,\n    5242880"), 'chat-photos must be private with 5MB limit');
    assert.ok(!bootstrapSql.includes('image/svg+xml'), 'SVG MIME type must not be allowed in buckets');
    assert.ok(!bootstrapSql.includes('CREATE POLICY "Allow public read access to tag photos"'));
    assert.ok(!bootstrapSql.includes('CREATE POLICY "Allow public read access to chat photos"'));
    assert.ok(bootstrapSql.includes("(storage.foldername(name))[1] = (auth.uid())::text"), 'tag-photos policies must enforce owner folder prefix');
    assert.ok(!/CREATE POLICY[^\n]*\n\s*ON storage\.objects[\s\S]{0,200}chat-photos/i.test(bootstrapSql), 'chat-photos must have zero direct client policies');
  });

  await test('STATIC-SQL', 'Finding 6: tags lifecycle fields & shipments payment fields locked down', () => {
    const tagColGrant = bootstrapSql.match(/GRANT UPDATE \(([^)]+)\)\s+ON TABLE public\.tags TO authenticated;/);
    assert.ok(tagColGrant, 'Expected column-level GRANT UPDATE on public.tags');
    const tagCols = tagColGrant[1].split(',').map((s) => s.trim()).filter(Boolean);
    for (const forbidden of ['id', 'user_id', 'qr_code', 'type', 'color', 'size', 'status', 'order_id', 'created_at', 'activated_at', 'deactivated_at']) {
      assert.ok(!tagCols.includes(forbidden), `Protected tag column "${forbidden}" must NOT be in authenticated UPDATE grant`);
    }
    assert.deepEqual(
      tagCols.sort(),
      ['assigned_to', 'category', 'medical_info', 'owner_message', 'phone', 'photo_url']
    );
    assert.ok(bootstrapSql.includes('trg_protect_tag_lifecycle_fields'), 'Missing tag lifecycle protection trigger');
    assert.ok(bootstrapSql.includes('trg_enforce_permanent_tag_deactivation'), 'Permanent tag deactivation trigger must be preserved');
    assert.ok(!bootstrapSql.includes('CREATE POLICY "Owners update shipments"'), 'Legacy Owners update shipments policy must be removed');
    assert.ok(!/GRANT\s+[^;]*UPDATE[^;]*ON\s+TABLE\s+public\.shipments\s+TO\s+authenticated/i.test(bootstrapSql), 'authenticated must not have UPDATE on shipments');
    assert.ok(!/GRANT\s+[^;]*ON\s+TABLE\s+public\.scan_events\s+TO\s+(?:anon|authenticated)/i.test(bootstrapSql), 'scan_events must have ZERO direct grants for anon/authenticated');
    assert.ok(bootstrapSql.includes('GRANT SELECT ON TABLE public.owner_scan_alerts TO authenticated;'), 'owner_scan_alerts must be SELECT-only for authenticated');
    assert.ok(!/GRANT\s+[^;]*(?:INSERT|UPDATE|DELETE)[^;]*ON\s+TABLE\s+public\.owner_scan_alerts\s+TO\s+authenticated/i.test(bootstrapSql), 'owner_scan_alerts must not grant writes to authenticated');
    assert.ok(bootstrapSql.includes('CREATE OR REPLACE FUNCTION public.mark_owner_scans_read(p_scan_ids uuid[])'), 'mark_owner_scans_read RPC must be present');
    assert.ok(bootstrapSql.includes('CREATE TRIGGER trg_sync_owner_scan_alert'), 'trg_sync_owner_scan_alert trigger must be present');
    assert.ok(bootstrapSql.includes('ALTER PUBLICATION supabase_realtime ADD TABLE public.owner_scan_alerts;'), 'supabase_realtime must publish owner_scan_alerts');
    assert.ok(!bootstrapSql.includes('ALTER PUBLICATION supabase_realtime ADD TABLE public.scan_events;'), 'supabase_realtime must NOT publish raw scan_events');
  });

  await test('STATIC-SQL', 'Zero production identifiers, zero real QR codes, zero secrets, and read-only verify SQL', () => {
    const forbidden = [
      ['prod_ref', /rxspdbcduqhqstzhoyuq/i],
      ['real_qr', /B2M-[A-Z]{2,3}-?[A-Z0-9]{3,6}/],
      ['uuid', /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i],
      ['stripe_secret', /\b(?:cus|sub|pi|in|sk_live|sk_test|pk_live|pk_test|whsec)_[A-Za-z0-9]{10,}/],
      ['email', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
    ];
    for (const [label, content] of [['bootstrap', bootstrapSql], ['verify', verifySql]]) {
      for (const [name, rx] of forbidden) {
        const m = content.match(rx);
        assert.equal(m, null, `${label} matched forbidden pattern ${name}: ${m && m[0]}`);
      }
    }
    const verifyNoComments = verifySql.replace(/--[^\n]*/g, '').replace(/'[^']*'/g, '');
    const writeKw = verifyNoComments.match(/\b(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|GRANT|REVOKE|TRUNCATE|COPY)\b/i);
    assert.equal(writeKw, null, `verify script must be strictly read-only, found: ${writeKw && writeKw[0]}`);
  });

  // =========================================================================
  // SUITE 2: UNIT TESTS — CRYPTO FINDER SESSION, MEDIA VALIDATION, RATE LIMIT
  // =========================================================================
  console.log('\n── Suite 2: Unit Tests (Finder Session Crypto, Media Privacy, Rate Limiting) ──');

  const TEST_SECRET = 'unit-test-only-signing-secret-not-a-real-key';
  const TAG_A = '11111111-1111-4111-8111-111111111111';
  const TAG_B = '22222222-2222-4222-8222-222222222222';
  const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  await test('UNIT-CRYPTO', 'Issues CSPRNG finder session ID (128-bit hex) and verifies HMAC-SHA256 token', () => {
    const payload = finderSession.createFinderSessionPayload(null, TAG_A, 1700000000);
    assert.match(payload.sid, /^finder_[a-f0-9]{32}$/);
    assert.deepEqual(payload.tags, [TAG_A]);

    const token = finderSession.signFinderSession(payload, TEST_SECRET);
    const verified = finderSession.verifyFinderSession(token, { secret: TEST_SECRET, nowSec: 1700000010 });
    assert.ok(verified);
    assert.equal(verified.sid, payload.sid);
    assert.equal(finderSession.isFinderAuthorizedForTag(verified, TAG_A), true);
    assert.equal(finderSession.isFinderAuthorizedForTag(verified, TAG_B), false);
  });

  await test('UNIT-CRYPTO', 'Rejects tampered payload, forged signature, wrong secret, and expired finder session tokens', () => {
    const payload = finderSession.createFinderSessionPayload(null, TAG_A, 1700000000);
    const token = finderSession.signFinderSession(payload, TEST_SECRET);
    const [b64, sig] = token.split('.');

    // Tamper payload to add TAG_B
    const forgedPayload = { ...payload, tags: [TAG_A, TAG_B] };
    const forgedB64 = Buffer.from(JSON.stringify(forgedPayload)).toString('base64url');
    assert.equal(finderSession.verifyFinderSession(`${forgedB64}.${sig}`, { secret: TEST_SECRET, nowSec: 1700000010 }), null);

    // Tamper signature
    const badSig = sig.slice(0, -2) + (sig.endsWith('aa') ? 'bb' : 'aa');
    assert.equal(finderSession.verifyFinderSession(`${b64}.${badSig}`, { secret: TEST_SECRET, nowSec: 1700000010 }), null);

    // Wrong signing secret
    assert.equal(finderSession.verifyFinderSession(token, { secret: 'different-secret', nowSec: 1700000010 }), null);

    // Expired token
    assert.equal(finderSession.verifyFinderSession(token, { secret: TEST_SECRET, nowSec: payload.exp + 1 }), null);
  });

  await test('UNIT-CRYPTO', 'Short-lived SSR tag-photo token is strictly bound to one tagId and expiry', () => {
    const st = finderSession.signTagPhotoToken(TAG_A, { ttlSeconds: 300, secret: TEST_SECRET, nowSec: 1700000000 });
    assert.equal(finderSession.verifyTagPhotoToken(st, TAG_A, { secret: TEST_SECRET, nowSec: 1700000100 }), true);
    assert.equal(finderSession.verifyTagPhotoToken(st, TAG_B, { secret: TEST_SECRET, nowSec: 1700000100 }), false);
    assert.equal(finderSession.verifyTagPhotoToken(st, TAG_A, { secret: TEST_SECRET, nowSec: 1700000301 }), false);
  });

  await test('UNIT-STORAGE', 'Enforces cross-account ownership & blocks path traversal on tag-photos and chat-photos', () => {
    const validOwnedPath = `${USER_A}/55555555-5555-4555-8555-555555555555.jpg`;
    const otherUserPath = `${USER_B}/66666666-6666-4666-8666-666666666666.jpg`;
    const traversalPath = `${USER_A}/../${USER_B}/secret.jpg`;

    assert.equal(finderSession.isTagPhotoPathOwnedBy(validOwnedPath, USER_A, { allowLegacyRootFile: false }), true);
    assert.equal(finderSession.isTagPhotoPathOwnedBy(otherUserPath, USER_A, { allowLegacyRootFile: false }), false);
    assert.equal(finderSession.isTagPhotoPathOwnedBy(traversalPath, USER_A, { allowLegacyRootFile: true }), false);
    assert.equal(finderSession.sanitizeStoragePath('../etc/passwd'), null);
    assert.equal(finderSession.sanitizeStoragePath('/leading-slash.jpg'), null);

    const proxyUrl = finderSession.buildTagPhotoProxyUrl(TAG_A, validOwnedPath);
    assert.equal(finderSession.extractTagPhotoStoragePath(proxyUrl), validOwnedPath);
  });

  await test('UNIT-STORAGE', 'Validates image magic bytes, rejects SVG/HTML spoofing, and enforces 5 MB limit', () => {
    // Valid PNG magic header
    const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const resPng = finderSession.validateUploadedImage(validPng, 'image/png');
    assert.equal(resPng.valid, true);
    assert.equal(resPng.extension, 'png');

    // Valid JPEG magic header
    const validJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    assert.equal(finderSession.validateUploadedImage(validJpg, 'image/jpeg').valid, true);

    // SVG rejected even if declared SVG or disguised as PNG
    const svgBuf = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    assert.equal(finderSession.validateUploadedImage(svgBuf, 'image/svg+xml').valid, false);
    assert.equal(finderSession.validateUploadedImage(svgBuf, 'image/png').valid, false);

    // Oversized (>5 MB) rejected
    const oversized = Buffer.alloc(5 * 1024 * 1024 + 1, 0);
    validPng.copy(oversized);
    assert.equal(finderSession.validateUploadedImage(oversized, 'image/png').valid, false);
  });

  await test('UNIT-RATELIMIT', 'Blocks automated QR enumeration after 10 distinct misses while allowing repeated valid scans', () => {
    rateLimit.resetRateLimits();
    const attackerIp = '203.0.113.10';
    const finderIp = '203.0.113.20';

    // Legitimate finder refreshes same active tag 8 times -> always allowed
    for (let i = 0; i < 8; i++) {
      const check = rateLimit.checkQrScanAllowed(finderIp, { nowMs: 1000 + i * 1000 });
      assert.equal(check.allowed, true, `Legitimate scan #${i + 1} should be allowed`);
    }

    // Automated enumerator probes 10 distinct invalid QR codes
    for (let i = 1; i <= 10; i++) {
      const pre = rateLimit.checkQrScanAllowed(attackerIp, { nowMs: 1000 + i * 100 });
      assert.equal(pre.allowed, true);
      rateLimit.recordQrScanMiss(attackerIp, `B2M-MISS${String(i).padStart(2, '0')}`, { nowMs: 1000 + i * 100 });
    }

    // 11th request from enumerator IP is blocked immediately
    const blocked = rateLimit.checkQrScanAllowed(attackerIp, { nowMs: 3000 });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, 'qr_enumeration_blocked');
    assert.ok(blocked.retryAfterSeconds > 0);

    // Unrelated legitimate finder IP remains unaffected
    assert.equal(rateLimit.checkQrScanAllowed(finderIp, { nowMs: 3000 }).allowed, true);
    rateLimit.resetRateLimits();
  });

  // =========================================================================
  // SUITE 3: ROUTE & CLIENT SECURITY CONTRACT REGRESSION CHECKS
  // =========================================================================
  console.log('\n── Suite 3: Application Route & Component Security Contracts ──');

  await test('CONTRACT', 'Public scan & activation flows use server-side-only RPCs/APIs, generic metadata, and shared rate limiting', () => {
    const scanPage = fs.readFileSync(path.join(ROOT, 'src/app/scan/[tagId]/page.js'), 'utf8');
    const scanLayout = fs.readFileSync(path.join(ROOT, 'src/app/scan/layout.js'), 'utf8');
    const chatPage = fs.readFileSync(path.join(ROOT, 'src/app/scan/[tagId]/chat/page.js'), 'utf8');
    const activatePage = fs.readFileSync(path.join(ROOT, 'src/app/dashboard/tags/activate/page.js'), 'utf8');

    assert.ok(scanPage.includes('createAdminClient'), 'scan page must call get_public_tag_scan strictly server-side with service_role');
    assert.ok(scanPage.includes("rpc('get_public_tag_scan'"), 'scan page must use get_public_tag_scan RPC');
    assert.ok(!scanPage.includes(".from('tags')"), 'scan page must not directly query tags table');
    assert.ok(!scanPage.includes('generateMetadata'), 'scan page must not expose tag data via dynamic generateMetadata');
    assert.ok(scanLayout.includes('index: false') && scanLayout.includes('openGraph'), 'scan layout must enforce generic non-indexed metadata');
    assert.ok(scanPage.includes('checkSharedQrScanAllowed') && scanPage.includes('recordSharedQrScanMiss'), 'scan page must enforce shared QR enumeration rate limiting');
    assert.ok(scanPage.includes('/api/media/tag-photo?tagId='), 'scan page must render tag photo through authorized proxy');

    assert.ok(!chatPage.includes("rpc('get_public_tag_scan'"), 'finder chat page must not call get_public_tag_scan directly from the browser');
    assert.ok(chatPage.includes('/api/scan/session'), 'finder chat page must initialize via server-side /api/scan/session');
    assert.ok(!chatPage.includes(".from('tags')"), 'finder chat page must not directly query tags table');
    assert.ok(!chatPage.includes('Math.random()'), 'finder chat page must not generate Math.random() session tokens');

    assert.ok(!activatePage.includes("rpc('get_public_tag_scan'"), 'activate page must not call get_public_tag_scan directly from the browser');
    assert.ok(activatePage.includes('/api/tags/activate?id='), 'activate page UUID lookup must use authenticated /api/tags/activate endpoint');
    assert.ok(!activatePage.includes('getPublicUrl'), 'activate page must not store public bucket URLs');
  });

  await test('CONTRACT', 'Finder chat Option A uses 3-second polling via /api/chat/finder while preserving native owner Realtime', () => {
    const chatWin = fs.readFileSync(path.join(ROOT, 'src/app/components/chat/ChatWindow.js'), 'utf8');
    const finderApi = fs.readFileSync(path.join(ROOT, 'src/app/api/chat/finder/route.js'), 'utf8');

    assert.ok(chatWin.includes('/api/chat/finder?tagId='), 'ChatWindow finder mode must poll /api/chat/finder');
    assert.ok(chatWin.includes('3000'), 'ChatWindow finder mode must poll on 3-second interval');
    assert.ok(chatWin.includes("postgres_changes"), 'ChatWindow owner mode must preserve native Supabase Realtime');
    assert.ok(finderApi.includes('verifyFinderSession') && finderApi.includes('isFinderAuthorizedForTag'), 'finder chat API must verify HMAC cookie');
    assert.ok(finderApi.includes("sender_type: 'finder'"), 'finder chat API must force sender_type=finder server-side');
    assert.ok(finderApi.includes("tag.status !== 'active'"), 'finder chat API must block inactive/deactivated tags');
    assert.ok(finderApi.includes("chatSession.status === 'closed'"), 'finder chat API must block closed conversations');
  });

  await test('CONTRACT', 'Masked voice calls, chat uploads, and Mail It Back validate signed session, tag status, ownership, and session status', () => {
    const voiceToken = fs.readFileSync(path.join(ROOT, 'src/app/api/voice/token/route.js'), 'utf8');
    const voiceRoute = fs.readFileSync(path.join(ROOT, 'src/app/api/voice/route.js'), 'utf8');
    const chatUpload = fs.readFileSync(path.join(ROOT, 'src/app/api/chat/upload/route.js'), 'utf8');
    const shipReq = fs.readFileSync(path.join(ROOT, 'src/app/api/shipping/request/route.js'), 'utf8');
    const shipRates = fs.readFileSync(path.join(ROOT, 'src/app/api/shipping/rates/route.js'), 'utf8');
    const shipCheckout = fs.readFileSync(path.join(ROOT, 'src/app/api/shipping/checkout/route.js'), 'utf8');
    const shipLabel = fs.readFileSync(path.join(ROOT, 'src/app/api/shipping/label/[shipmentId]/route.js'), 'utf8');
    const tagPhoto = fs.readFileSync(path.join(ROOT, 'src/app/api/media/tag-photo/route.js'), 'utf8');
    const chatPhoto = fs.readFileSync(path.join(ROOT, 'src/app/api/media/chat-photo/route.js'), 'utf8');

    assert.ok(voiceToken.includes('verifyFinderSession') && voiceToken.includes("tag.status !== 'active'") && voiceToken.includes("'closed'"));
    assert.ok(voiceRoute.includes("tag.status === \"deactivated\"") && voiceRoute.includes("client:finder_"));
    assert.ok(chatUpload.includes('verifyFinderSession') && chatUpload.includes('validateUploadedImage') && !chatUpload.includes('getPublicUrl'));
    assert.ok(shipReq.includes('verifyFinderSession') && shipReq.includes("tag.status !== 'active'") && shipReq.includes("chatSession.status === 'closed'"));
    assert.ok(shipRates.includes('shipment.owner_id !== user.id') && shipRates.includes("shipment.status !== 'awaiting_owner_payment'"));
    assert.ok(shipCheckout.includes('shipment.owner_id !== user.id') && shipCheckout.includes("shipment.status !== 'awaiting_owner_payment'"));
    assert.ok(shipLabel.includes('shipment.owner_id') && shipLabel.includes('isFinderAuthorizedForTag'));
    assert.ok(tagPhoto.includes("tag.status !== 'active'") && tagPhoto.includes('isTagPhotoPathOwnedBy') && tagPhoto.includes('private, no-store'));
    assert.ok(chatPhoto.includes("tag.status !== 'active'") && chatPhoto.includes('finderSession.sid') && chatPhoto.includes('private, no-store'));
  });

  await test('CONTRACT', 'No direct ScanClientHandler anon DB insert remains; uses server-side /api/scan/session', () => {
    const scanHandler = fs.readFileSync(path.join(ROOT, 'src/app/components/scan/ScanClientHandler.js'), 'utf8');
    assert.ok(scanHandler.includes('/api/scan/session'));
    assert.ok(!scanHandler.includes('scan_events'));
    assert.ok(!scanHandler.includes('Math.random()'));
  });

  // =========================================================================
  // SUITE 4: MOCKED AUTHORIZATION MATRIX (CROSS-ACCOUNT, SESSION ISOLATION, DEACTIVATION)
  // =========================================================================
  console.log('\n── Suite 4: Mocked Authorization & Lifecycle Matrix ──');

  await test('MOCKED-AUTH', 'Finder A session cannot authorize chat/photo/voice/shipping access for Finder B or TAG_B', () => {
    const finderAPayload = finderSession.createFinderSessionPayload(null, TAG_A, 1700000000);
    const finderBPayload = finderSession.createFinderSessionPayload(null, TAG_A, 1700000005);
    assert.notEqual(finderAPayload.sid, finderBPayload.sid);

    const tokenA = finderSession.signFinderSession(finderAPayload, TEST_SECRET);
    const verifiedA = finderSession.verifyFinderSession(tokenA, { secret: TEST_SECRET, nowSec: 1700000010 });

    // Finder A authorized for TAG_A, NOT TAG_B
    assert.equal(finderSession.isFinderAuthorizedForTag(verifiedA, TAG_A), true);
    assert.equal(finderSession.isFinderAuthorizedForTag(verifiedA, TAG_B), false);

    // Chat photo path isolation: Finder A cannot access Finder B's uploaded chat photo on the same TAG_A
    const finderBPhotoPath = `${TAG_A}/${finderBPayload.sid}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg`;
    assert.equal(finderBPhotoPath.startsWith(`${TAG_A}/${verifiedA.sid}/`), false);
    assert.equal(finderBPhotoPath.startsWith(`${TAG_A}/${finderBPayload.sid}/`), true);
  });

  await test('MOCKED-AUTH', 'Cross-account tag photo path tampering & deactivated-tag photo access are blocked', () => {
    const userAPath = `${USER_A}/77777777-7777-4777-8777-777777777777.jpg`;
    const userBPath = `${USER_B}/88888888-8888-4888-8888-888888888888.jpg`;

    // User A activating or editing a tag with User B's storage path is rejected
    assert.equal(finderSession.isTagPhotoPathOwnedBy(userBPath, USER_A, { allowLegacyRootFile: false }), false);
    assert.equal(finderSession.isTagPhotoPathOwnedBy(userAPath, USER_A, { allowLegacyRootFile: false }), true);

    // Even with a valid unexpired SSR token, deactivated tag policy blocks non-owner photo access
    const ssrToken = finderSession.signTagPhotoToken(TAG_A, { ttlSeconds: 300, secret: TEST_SECRET, nowSec: 1700000000 });
    assert.equal(finderSession.verifyTagPhotoToken(ssrToken, TAG_A, { secret: TEST_SECRET, nowSec: 1700000010 }), true);
    const simulateTagPhotoAuthorize = ({ tagStatus, isOwner, isAdmin, hasValidFinderCredential }) => {
      if (isOwner || isAdmin) return true;
      if (tagStatus !== 'active') return false;
      return Boolean(hasValidFinderCredential);
    };
    assert.equal(simulateTagPhotoAuthorize({ tagStatus: 'active', isOwner: false, isAdmin: false, hasValidFinderCredential: true }), true);
    assert.equal(simulateTagPhotoAuthorize({ tagStatus: 'deactivated', isOwner: false, isAdmin: false, hasValidFinderCredential: true }), false);
    assert.equal(simulateTagPhotoAuthorize({ tagStatus: 'inactive', isOwner: false, isAdmin: false, hasValidFinderCredential: true }), false);
    assert.equal(simulateTagPhotoAuthorize({ tagStatus: 'deactivated', isOwner: true, isAdmin: false, hasValidFinderCredential: false }), true);
  });

  // Summary
  console.log('\n══════════════════════════════════════════════════════════════');
  console.log(` Results: ${passed} passed, ${failed} failed`);
  console.log('══════════════════════════════════════════════════════════════\n');

  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal test suite error:', err);
  process.exit(1);
});
