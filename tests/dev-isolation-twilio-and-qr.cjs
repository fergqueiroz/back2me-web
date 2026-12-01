/**
 * Back2Me Global — Offline Development Isolation, SMS Removal, Inquiry Email & QR Test Suite
 *
 * Strictly offline (zero network calls, zero live DB connections, zero real emails/SMS/calls).
 * Verifies:
 *   1. No executable Twilio SMS functionality remains anywhere in src/ (src/lib/alerts.js deleted).
 *   2. Masked voice calling (Twilio Voice SDK + TwiML) remains intact, dev-guarded, and prod-preserved.
 *   3. Native Supabase chat operates 100% independently of Twilio.
 *   4. Non-blocking Resend admin inquiry email respects EMAIL_DEV_ALLOWLIST, idempotency, and audit
 *      conventions, and never breaks inquiry persistence or creates duplicates if Resend fails.
 *   5. Stripe webhook & checkout monitoring remain intact without SMS dependencies.
 *   6. Privacy policy accurately describes Twilio as masked voice calling (not SMS).
 *   7. Development QR codes use local NEXT_PUBLIC_APP_URL; production retains canonical domain.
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

function walk(dir, out = []) {
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    if (fs.statSync(p).isDirectory()) walk(p, out);
    else if (/\.(js|jsx|ts|tsx|mjs|cjs)$/.test(f)) out.push(p);
  }
  return out;
}

/**
 * Minimal offline ESM -> CJS loader for testing server modules with mocked dependencies
 * (zero network, zero real DB, zero Next.js server runtime required).
 */
function loadServerModule(relPath, customRequire, envPatch = {}) {
  const fullPath = path.join(ROOT, relPath);
  let code = fs.readFileSync(fullPath, 'utf8');

  // Transform simple ESM imports/exports to CJS for isolated VM execution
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

  // Collect exported names from original source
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
    Buffer,
    Date,
    setTimeout,
    clearTimeout,
    globalThis,
  };
  vm.runInNewContext(code, sandbox, { filename: fullPath });
  return modObj.exports;
}

function createMockSupabase() {
  const inquiries = [];
  const auditLogs = [];

  return {
    inquiries,
    auditLogs,
    from(table) {
      if (table === 'inquiries') {
        return {
          insert(row) {
            const saved = {
              id: `00000000-0000-4000-8000-${String(inquiries.length + 1).padStart(12, '0')}`,
              email: row.email,
              message: row.message,
              read: false,
              created_at: new Date().toISOString(),
            };
            inquiries.push(saved);
            return {
              select() {
                return {
                  single: async () => ({ data: saved, error: null }),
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
}

async function main() {
  console.log('\n══════════════════════════════════════════════════════════════');
  console.log(' Back2Me Global — Offline SMS Removal, Inquiry Email & QR Suite');
  console.log(' (Unit + Mocked + Static Contract — Zero Network / Zero DB)');
  console.log('══════════════════════════════════════════════════════════════\n');

  const twilioGuard = await import(pathToFileURL(path.join(ROOT, 'src/lib/twilio-guard.js')).href);
  const qrUrl = await import(pathToFileURL(path.join(ROOT, 'src/lib/qr-url.js')).href);
  const emailTemplates = await import(pathToFileURL(path.join(ROOT, 'src/lib/email-templates.js')).href);
  const ownerNotifs = await import(pathToFileURL(path.join(ROOT, 'src/lib/owner-notifications.js')).href);

  // ── 1. Twilio SMS Removal & Voice-Only Architecture ──────────────────────
  console.log('── 1. Twilio SMS Removal & Masked Voice Preservation ──');

  await test('TWILIO-SMS-REMOVAL', 'src/lib/alerts.js is removed and zero executable Twilio SMS sending exists in src/', () => {
    assert.equal(fs.existsSync(path.join(ROOT, 'src/lib/alerts.js')), false, 'src/lib/alerts.js must be deleted');

    const srcFiles = walk(path.join(ROOT, 'src'));
    for (const f of srcFiles) {
      const rel = path.relative(ROOT, f);
      const c = fs.readFileSync(f, 'utf8');
      assert.ok(!c.includes('sendAdminSMS'), `${rel} must not contain sendAdminSMS`);
      assert.ok(!c.includes('@/lib/alerts'), `${rel} must not import @/lib/alerts`);
      assert.ok(!/\.messages\.create\s*\(/.test(c), `${rel} must not invoke Twilio messages.create()`);
    }
  });

  await test('TWILIO-VOICE-ONLY', 'Only the 2 guarded voice endpoints import twilio; voice security & dev safeguards remain intact', () => {
    const filesImportingTwilio = walk(path.join(ROOT, 'src'))
      .filter((f) => {
        const c = fs.readFileSync(f, 'utf8');
        return /from ['"]twilio['"]|import\(['"]twilio['"]\)|require\(['"]twilio['"]\)/.test(c);
      })
      .map((f) => path.relative(ROOT, f))
      .sort();

    assert.deepEqual(filesImportingTwilio, [
      'src/app/api/voice/route.js',
      'src/app/api/voice/token/route.js',
    ]);

    const voiceToken = fs.readFileSync(path.join(ROOT, 'src/app/api/voice/token/route.js'), 'utf8');
    assert.ok(voiceToken.includes('evaluateTwilioGuard'));
    assert.ok(voiceToken.includes('verifyFinderSession'));
    assert.ok(voiceToken.includes('voiceDisabledInDev: true') && voiceToken.includes('status: 503'));

    const voiceWebhook = fs.readFileSync(path.join(ROOT, 'src/app/api/voice/route.js'), 'utf8');
    assert.ok(voiceWebhook.includes('evaluateTwilioGuard'));
    assert.ok(voiceWebhook.includes('X-Twilio-Dev-Blocked') && voiceWebhook.includes('twiml.hangup()'));
    assert.ok(voiceWebhook.includes('tag.status === "deactivated"'));
  });

  await test('TWILIO-GUARD-UNIT', 'Twilio voice guard blocks dev/localhost/preview and preserves production', () => {
    assert.equal(
      twilioGuard.evaluateTwilioGuard({ NODE_ENV: 'development', NEXT_PUBLIC_APP_URL: 'http://localhost:3000' }).blocked,
      true
    );
    assert.equal(
      twilioGuard.evaluateTwilioGuard({ NODE_ENV: 'production', NEXT_PUBLIC_APP_URL: 'http://localhost:3000' }).blocked,
      true
    );
    assert.equal(
      twilioGuard.evaluateTwilioGuard({ NODE_ENV: 'production', VERCEL_ENV: 'preview', NEXT_PUBLIC_APP_URL: 'https://preview.vercel.app' }).blocked,
      true
    );
    assert.equal(
      twilioGuard.evaluateTwilioGuard({ NODE_ENV: 'production', VERCEL_ENV: 'production', NEXT_PUBLIC_APP_URL: 'https://www.back2meglobal.com' }).allowed,
      true
    );
  });

  await test('NATIVE-CHAT', 'Native Supabase chat modules have zero Twilio or SMS dependencies', () => {
    const chatFiles = [
      'src/app/components/chat/ChatWindow.js',
      'src/app/scan/[tagId]/chat/page.js',
      'src/app/dashboard/chat/page.js',
      'src/app/api/chat/finder/route.js',
      'src/app/api/chat/upload/route.js',
      'src/app/api/media/chat-photo/route.js',
      'src/app/admin/chats/page.js',
      'src/app/admin/chats/[sessionId]/page.js',
    ];
    for (const rel of chatFiles) {
      const c = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.ok(!/twilio/i.test(c), `${rel} must not reference Twilio`);
      assert.ok(!/sendAdminSMS/i.test(c), `${rel} must not reference SMS alerts`);
    }
  });

  await test('WEBHOOK-CHECKOUT', 'Stripe webhook & checkout preserve monitoring/fraud logic with zero SMS dependencies', () => {
    const webhook = fs.readFileSync(path.join(ROOT, 'src/app/api/webhooks/stripe/route.js'), 'utf8');
    const checkout = fs.readFileSync(path.join(ROOT, 'src/app/api/checkout/route.js'), 'utf8');

    assert.ok(webhook.includes('HIGH_PAYMENT_THRESHOLD_CENTS'));
    assert.ok(webhook.includes('handlePaymentFailed') && webhook.includes('attempt_count >= 2'));
    assert.ok(webhook.includes('handleDisputeCreated'));
    assert.ok(webhook.includes('sendNewOrderNotifications'));
    assert.ok(!webhook.includes('sendAdminSMS'));

    assert.ok(checkout.includes('checkoutFailures') && checkout.includes('FAILURE_ALERT_THRESHOLD'));
    assert.ok(!checkout.includes('sendAdminSMS') && !checkout.includes('twilio'));
  });

  await test('PRIVACY-COPY', 'Privacy policy describes Twilio accurately as masked voice calling (not SMS)', () => {
    const privacy = fs.readFileSync(path.join(ROOT, 'src/app/privacy/page.js'), 'utf8');
    assert.ok(privacy.includes('masked voice calling'), 'Privacy policy must describe Twilio as masked voice calling');
    assert.ok(!privacy.includes('Twilio</strong> — SMS notifications'), 'Outdated Twilio SMS wording must be removed');
  });

  // ── 2. Non-Blocking Resend Admin Inquiry Email ───────────────────────────
  console.log('\n── 2. Non-Blocking Resend Admin Inquiry Email Tests ──');

  await test('INQUIRY-EMAIL-TEMPLATE', 'buildAdminInquiryNotificationEmail escapes HTML/XSS and links to /admin/inquiries', () => {
    const tpl = emailTemplates.buildAdminInquiryNotificationEmail(
      {
        id: '11111111-1111-4111-8111-111111111111',
        email: 'brand@example.com',
        message: 'Interested in custom tags <script>alert(1)</script>',
        created_at: '2026-11-30T15:00:00Z',
      },
      { appUrl: 'http://localhost:3000' }
    );

    assert.ok(tpl.subject.includes('Luxury Brand Inquiry'));
    assert.ok(!tpl.html.includes('<script>'), 'HTML template must escape script tags');
    assert.ok(tpl.html.includes('&lt;script&gt;'));
    assert.ok(tpl.html.includes('http://localhost:3000/admin/inquiries'));
    assert.ok(tpl.text.includes('brand@example.com'));
  });

  await test('INQUIRY-EMAIL-MOCK', 'Inquiry persists once and returns HTTP 200 even if Resend throws or returns HTTP 500', async () => {
    const mockDb = createMockSupabase();
    let fetchCalls = 0;

    const failingFetch = async () => {
      fetchCalls++;
      return {
        ok: false,
        status: 500,
        json: async () => ({ message: 'Simulated Resend outage' }),
      };
    };

    const prodEnv = {
      NODE_ENV: 'production',
      VERCEL_ENV: 'production',
      NEXT_PUBLIC_APP_URL: 'https://www.back2meglobal.com',
      STRIPE_SECRET_KEY: 'sk_live_mock_only',
      RESEND_API_KEY: 're_mock_only',
    };
    const emailService = loadServerModule(
      'src/lib/email-service.js',
      (id) => {
        if (id === './supabase/server') return { createAdminClient: () => mockDb };
        if (id === './app-env.js') return loadServerModule('src/lib/app-env.js', require, prodEnv);
        if (id === './owner-notifications.js') return ownerNotifs;
        if (id === './email-templates') return emailTemplates;
        return require(id);
      },
      prodEnv
    );

    const inquireRoute = loadServerModule(
      'src/app/api/inquire/route.js',
      (id) => {
        if (id === '@/lib/supabase/server') return { createAdminClient: () => mockDb };
        if (id === '@/lib/email-service') {
          return {
            sendAdminInquiryNotification: (inq, opts) =>
              emailService.sendAdminInquiryNotification(inq, { ...opts, fetchImpl: failingFetch }),
          };
        }
        return require(id);
      },
      { NODE_ENV: 'production' }
    );

    const res = await inquireRoute.POST({
      json: async () => ({ email: 'partner@example.com', message: 'Luxury partnership request' }),
    });
    const body = await res.json();

    assert.equal(res.status, 200, 'Saved inquiry must return HTTP 200 even if Resend fails');
    assert.equal(body.ok, true);
    assert.equal(body.emailStatus, 'failed');
    assert.equal(mockDb.inquiries.length, 1, 'Exactly one inquiry row must be inserted (no duplicates)');
    assert.equal(fetchCalls, 1);
    assert.equal(mockDb.auditLogs[0]?.action, 'EMAIL_NOTIFICATION_FAILED');
    assert.equal(mockDb.auditLogs[0]?.target_type, 'inquiries');
  });

  await test('INQUIRY-EMAIL-DEV-GUARD', 'sendAdminInquiryNotification respects EMAIL_DEV_ALLOWLIST and idempotency', async () => {
    const mockDb = createMockSupabase();
    let fetchCalls = 0;
    const okFetch = async (url, init) => {
      fetchCalls++;
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 're_email_mock_1', headersSent: init.headers }),
      };
    };

    // 1. Blocked in dev when admin recipient is NOT in EMAIL_DEV_ALLOWLIST
    const devBlockedEnv = {
      NODE_ENV: 'development',
      NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
      EMAIL_DEV_ALLOWLIST: 'only-dev-allowed@example.com',
      ADMIN_ORDER_NOTIFICATION_EMAIL: 'not-allowlisted@example.com',
      RESEND_API_KEY: 're_mock_only',
    };
    const devBlockedService = loadServerModule(
      'src/lib/email-service.js',
      (id) => {
        if (id === './supabase/server') return { createAdminClient: () => mockDb };
        if (id === './app-env.js') return loadServerModule('src/lib/app-env.js', require, devBlockedEnv);
        if (id === './owner-notifications.js') return ownerNotifs;
        if (id === './email-templates') return emailTemplates;
        return require(id);
      },
      devBlockedEnv
    );

    const blockedRes = await devBlockedService.sendAdminInquiryNotification(
      { id: '22222222-2222-4222-8222-222222222222', email: 'brand@example.com', message: 'Hello' },
      { supabase: mockDb, fetchImpl: okFetch }
    );
    assert.equal(blockedRes.status, 'blocked_dev_guard');
    assert.equal(fetchCalls, 0, 'Dev allowlist guard must prevent any Resend API call');

    // 2. Allowed when admin recipient IS in EMAIL_DEV_ALLOWLIST + idempotent on duplicate call
    const devAllowedEnv = {
      NODE_ENV: 'development',
      NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
      EMAIL_DEV_ALLOWLIST: 'allowed-admin@example.com',
      ADMIN_ORDER_NOTIFICATION_EMAIL: 'allowed-admin@example.com',
      RESEND_API_KEY: 're_mock_only',
    };
    const devAllowedService = loadServerModule(
      'src/lib/email-service.js',
      (id) => {
        if (id === './supabase/server') return { createAdminClient: () => mockDb };
        if (id === './app-env.js') return loadServerModule('src/lib/app-env.js', require, devAllowedEnv);
        if (id === './owner-notifications.js') return ownerNotifs;
        if (id === './email-templates') return emailTemplates;
        return require(id);
      },
      devAllowedEnv
    );

    const inq = { id: '33333333-3333-4333-8333-333333333333', email: 'brand@example.com', message: 'Hello' };
    const first = await devAllowedService.sendAdminInquiryNotification(inq, { supabase: mockDb, fetchImpl: okFetch });
    const second = await devAllowedService.sendAdminInquiryNotification(inq, { supabase: mockDb, fetchImpl: okFetch });

    assert.equal(first.ok, true);
    assert.equal(first.status, 'sent');
    assert.equal(fetchCalls, 1);
    assert.equal(second.duplicate, true);
    assert.equal(second.status, 'duplicate_skipped');
    assert.equal(fetchCalls, 1, 'Duplicate notification for same inquiry ID must not resend');
  });

  // ── 3. QR Code Environment Isolation ─────────────────────────────────────
  console.log('\n── 3. QR Code Environment Isolation Tests ──');

  await test('QR-UNIT', 'Development QR codes use local NEXT_PUBLIC_APP_URL; production retains canonical domain', () => {
    assert.equal(
      qrUrl.buildQrScanUrl('B2M-DEV-0001', { NODE_ENV: 'development', NEXT_PUBLIC_APP_URL: 'http://localhost:3000' }),
      'http://localhost:3000/scan/B2M-DEV-0001'
    );
    assert.equal(
      qrUrl.buildQrScanUrl('B2M-ABC123', { NODE_ENV: 'production', VERCEL_ENV: 'production', NEXT_PUBLIC_APP_URL: 'https://www.back2meglobal.com' }),
      'https://www.back2meglobal.com/scan/B2M-ABC123'
    );
    const qrGenPage = fs.readFileSync(path.join(ROOT, 'src/app/admin/qr-generator/page.js'), 'utf8');
    assert.ok(qrGenPage.includes('buildQrScanUrl(tag.qr_code)'));
    assert.ok(!qrGenPage.includes('https://www.back2meglobal.com/scan/'));
  });

  // ── 4. Dedicated Vercel Staging & Fail-Closed Isolation Tests ────────────
  console.log('\n── 4. Dedicated Vercel Staging & Fail-Closed Isolation Tests ──');

  const appEnv = await import(pathToFileURL(path.join(ROOT, 'src/lib/app-env.js')).href);
  const nextConfig = (await import(pathToFileURL(path.join(ROOT, 'next.config.mjs')).href)).default;

  const STAGING_ENV = {
    NODE_ENV: 'production',
    VERCEL_ENV: 'production',
    NEXT_PUBLIC_APP_ENV: 'staging',
    NEXT_PUBLIC_APP_URL: 'https://back2me-web-staging.vercel.app',
    VERCEL_PROJECT_PRODUCTION_URL: 'back2me-web-staging.vercel.app',
  };

  const CANONICAL_PROD_ENV = {
    NODE_ENV: 'production',
    VERCEL_ENV: 'production',
    NEXT_PUBLIC_APP_URL: 'https://www.back2meglobal.com',
    VERCEL_PROJECT_PRODUCTION_URL: 'www.back2meglobal.com',
  };

  await test('STAGING-TWILIO', 'Twilio guard fails closed on dedicated Vercel staging (NODE_ENV=production + VERCEL_ENV=production) and TWILIO_VOICE_DISABLED', () => {
    const staging = twilioGuard.evaluateTwilioGuard(STAGING_ENV);
    assert.equal(staging.blocked, true);
    assert.equal(staging.allowed, false);
    assert.equal(staging.environment, 'staging');

    // Even if NEXT_PUBLIC_APP_ENV is omitted on a vercel.app staging host -> fail closed
    const omittedFlag = twilioGuard.evaluateTwilioGuard({
      NODE_ENV: 'production',
      VERCEL_ENV: 'production',
      NEXT_PUBLIC_APP_URL: 'https://back2me-web-staging.vercel.app',
    });
    assert.equal(omittedFlag.blocked, true);

    // Explicit kill switch blocks even on canonical prod
    const disabled = twilioGuard.evaluateTwilioGuard({
      ...CANONICAL_PROD_ENV,
      TWILIO_VOICE_DISABLED: 'true',
    });
    assert.equal(disabled.blocked, true);
    assert.equal(disabled.environment, 'disabled');

    // Canonical production without NEXT_PUBLIC_APP_ENV remains allowed
    const prod = twilioGuard.evaluateTwilioGuard(CANONICAL_PROD_ENV);
    assert.equal(prod.allowed, true);
    assert.equal(prod.blocked, false);
  });

  await test('STAGING-FAIL-CLOSED', 'Missing, invalid, or contradictory environment configs always fail closed', () => {
    const cases = [
      // Missing all identity markers
      { NODE_ENV: 'production', VERCEL_ENV: 'production' },
      // Unknown / typo NEXT_PUBLIC_APP_ENV
      { NODE_ENV: 'production', VERCEL_ENV: 'production', NEXT_PUBLIC_APP_ENV: 'qa', NEXT_PUBLIC_APP_URL: 'https://www.back2meglobal.com' },
      // Invalid URL format
      { NODE_ENV: 'production', VERCEL_ENV: 'production', NEXT_PUBLIC_APP_URL: 'http://[::1' },
      // Contradictory: NEXT_PUBLIC_APP_ENV=production + staging vercel.app URL
      { NODE_ENV: 'production', VERCEL_ENV: 'production', NEXT_PUBLIC_APP_ENV: 'production', NEXT_PUBLIC_APP_URL: 'https://back2me-web-staging.vercel.app' },
      // Contradictory: NEXT_PUBLIC_APP_ENV=staging + production domain
      { NODE_ENV: 'production', VERCEL_ENV: 'production', NEXT_PUBLIC_APP_ENV: 'staging', NEXT_PUBLIC_APP_URL: 'https://www.back2meglobal.com' },
      // Contradictory: production URL + non-production VERCEL_PROJECT_PRODUCTION_URL
      { NODE_ENV: 'production', VERCEL_ENV: 'production', NEXT_PUBLIC_APP_URL: 'https://www.back2meglobal.com', VERCEL_PROJECT_PRODUCTION_URL: 'back2me-web-staging.vercel.app' },
      // Private LAN IP
      { NODE_ENV: 'production', NEXT_PUBLIC_APP_URL: 'https://192.168.1.50:3000' },
    ];

    for (const envCase of cases) {
      assert.equal(
        appEnv.isCanonicalProductionEnv(envCase),
        false,
        `Expected fail-closed for env: ${JSON.stringify(envCase)}`
      );
      assert.equal(
        twilioGuard.evaluateTwilioGuard(envCase).blocked,
        true,
        `Expected Twilio blocked for env: ${JSON.stringify(envCase)}`
      );
    }

    // Positive canonical prod confirmation via VERCEL_PROJECT_PRODUCTION_URL alone
    assert.equal(
      appEnv.isCanonicalProductionEnv({
        NODE_ENV: 'production',
        VERCEL_ENV: 'production',
        VERCEL_PROJECT_PRODUCTION_URL: 'www.back2meglobal.com',
      }),
      true
    );
  });

  await test('STAGING-QR-URL', 'Staging QR codes point to staging NEXT_PUBLIC_APP_URL and never emit canonical production origin', () => {
    assert.equal(
      qrUrl.buildQrScanUrl('B2M-DEV-0001', STAGING_ENV),
      'https://back2me-web-staging.vercel.app/scan/B2M-DEV-0001'
    );
    // Contradictory staging flag + prod URL falls back to safe localhost rather than emitting prod URL
    assert.equal(
      qrUrl.buildQrScanUrl('B2M-DEV-0001', {
        NODE_ENV: 'production',
        VERCEL_ENV: 'production',
        NEXT_PUBLIC_APP_ENV: 'staging',
        NEXT_PUBLIC_APP_URL: 'https://www.back2meglobal.com',
      }),
      'http://localhost:3000/scan/B2M-DEV-0001'
    );
    // Canonical production unchanged
    assert.equal(
      qrUrl.buildQrScanUrl('B2M-PROD-9999', CANONICAL_PROD_ENV),
      'https://www.back2meglobal.com/scan/B2M-PROD-9999'
    );
  });

  await test('STAGING-EMAIL-ALLOWLIST', 'Staging enforces EMAIL_DEV_ALLOWLIST even with NODE_ENV=production, VERCEL_ENV=production, and live-formatted Stripe key', () => {
    const stagingEmailEnv = {
      ...STAGING_ENV,
      STRIPE_SECRET_KEY: 'sk_live_mock_only',
      EMAIL_DEV_ALLOWLIST: 'dev-allowed@example.com',
      RESEND_API_KEY: 're_mock_only',
    };
    const stagingEmailSvc = loadServerModule(
      'src/lib/email-service.js',
      (id) => {
        if (id === './supabase/server') return { createAdminClient: () => createMockSupabase() };
        if (id === './app-env.js') return loadServerModule('src/lib/app-env.js', require, stagingEmailEnv);
        if (id === './owner-notifications.js') return ownerNotifs;
        if (id === './email-templates') return emailTemplates;
        return require(id);
      },
      stagingEmailEnv
    );

    assert.equal(stagingEmailSvc.isDevelopmentOrSandboxEnv(), true);
    assert.equal(stagingEmailSvc.evaluateRecipientSafety('random-customer@example.com').allowed, false);
    assert.equal(stagingEmailSvc.evaluateRecipientSafety('dev-allowed@example.com').allowed, true);

    // Canonical production with live Stripe key allows normal customer delivery
    const prodEmailEnv = {
      ...CANONICAL_PROD_ENV,
      STRIPE_SECRET_KEY: 'sk_live_mock_only',
      RESEND_API_KEY: 're_mock_only',
    };
    const prodEmailSvc = loadServerModule(
      'src/lib/email-service.js',
      (id) => {
        if (id === './supabase/server') return { createAdminClient: () => createMockSupabase() };
        if (id === './app-env.js') return loadServerModule('src/lib/app-env.js', require, prodEmailEnv);
        if (id === './owner-notifications.js') return ownerNotifs;
        if (id === './email-templates') return emailTemplates;
        return require(id);
      },
      prodEmailEnv
    );
    assert.equal(prodEmailSvc.isDevelopmentOrSandboxEnv(), false);
    assert.equal(prodEmailSvc.evaluateRecipientSafety('customer@example.com').allowed, true);
  });

  await test('STAGING-ROBOTS-HEADERS-ANALYTICS', 'Staging blocks search indexing (robots.js, X-Robots-Tag header) and suppresses production analytics; prod preserves them', async () => {
    // 1. robots.js in staging vs production
    const stagingRobotsMod = loadServerModule(
      'src/app/robots.js',
      (id) => {
        if (id === '@/lib/app-env') return loadServerModule('src/lib/app-env.js', require, STAGING_ENV);
        return require(id);
      },
      STAGING_ENV
    );
    assert.deepEqual(JSON.parse(JSON.stringify(stagingRobotsMod.default())), {
      rules: { userAgent: '*', disallow: '/' },
    });

    const prodRobotsMod = loadServerModule(
      'src/app/robots.js',
      (id) => {
        if (id === '@/lib/app-env') return loadServerModule('src/lib/app-env.js', require, CANONICAL_PROD_ENV);
        return require(id);
      },
      CANONICAL_PROD_ENV
    );
    assert.deepEqual(JSON.parse(JSON.stringify(prodRobotsMod.default())), {
      rules: { userAgent: '*', allow: '/', disallow: ['/admin/', '/dashboard/', '/api/'] },
    });

    // 2. next.config.mjs headers() in staging vs production (restoring process.env cleanly)
    const savedEnv = { ...process.env };
    try {
      for (const k of ['NODE_ENV', 'VERCEL_ENV', 'NEXT_PUBLIC_APP_ENV', 'APP_ENV', 'NEXT_PUBLIC_APP_URL', 'VERCEL_PROJECT_PRODUCTION_URL', 'NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL', 'NEXT_PUBLIC_VERCEL_ENV']) {
        delete process.env[k];
      }
      Object.assign(process.env, STAGING_ENV);
      const stagingHeaders = await nextConfig.headers();
      assert.equal(stagingHeaders.length, 1);
      assert.equal(stagingHeaders[0].source, '/:path*');
      assert.deepEqual(stagingHeaders[0].headers, [
        { key: 'X-Robots-Tag', value: 'noindex, nofollow, noarchive' },
      ]);

      for (const k of Object.keys(STAGING_ENV)) delete process.env[k];
      Object.assign(process.env, CANONICAL_PROD_ENV);
      const prodHeaders = await nextConfig.headers();
      assert.deepEqual(prodHeaders, []);
    } finally {
      for (const k of Object.keys(process.env)) {
        if (!(k in savedEnv)) delete process.env[k];
      }
      Object.assign(process.env, savedEnv);
    }

    // 3. next.config.mjs no longer contains temporary allowedDevOrigins
    const nextConfigSrc = fs.readFileSync(path.join(ROOT, 'next.config.mjs'), 'utf8');
    assert.ok(!nextConfigSrc.includes('allowedDevOrigins'), 'Temporary allowedDevOrigins must be reverted');

    // 4. layout.js gates robots metadata and production analytics behind isCanonicalProductionEnv()
    const layoutSrc = fs.readFileSync(path.join(ROOT, 'src/app/layout.js'), 'utf8');
    assert.ok(layoutSrc.includes('isCanonicalProductionEnv'));
    assert.ok(layoutSrc.includes('index: false') && layoutSrc.includes('follow: false'));
    assert.ok(layoutSrc.includes('{enableProductionAnalytics && ('));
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
