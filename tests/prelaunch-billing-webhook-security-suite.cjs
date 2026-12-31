/**
 * Phase 2C Pre-Launch Billing, Catalog Separation & Webhook Security Regression Suite
 * Strictly offline (mocked DB/Stripe/EasyPost network calls) — zero production side effects.
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const swc = require('next/dist/build/swc');

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     ${err.stack || err.message}`);
  }
}

async function loadEsm(relPath, customRequire, envOverrides = {}) {
  const fullPath = path.join(ROOT, relPath);
  const src = fs.readFileSync(fullPath, 'utf8');
  const transformed = await swc.transform(src, {
    filename: fullPath,
    module: { type: 'commonjs' },
    jsc: { parser: { syntax: 'ecmascript', jsx: true }, target: 'es2022' },
  });

  const savedEnv = {};
  for (const [k, v] of Object.entries(envOverrides)) {
    savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  const mod = { exports: {} };
  const fn = new vm.Script(
    `(function(require, module, exports, __filename, __dirname) {\n${transformed.code}\n})`,
    { filename: fullPath }
  ).runInThisContext();

  try {
    fn(customRequire, mod, mod.exports, fullPath, path.dirname(fullPath));
    return mod.exports;
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function makeSyntheticLiveEnv() {
  return {
    STRIPE_SECRET_KEY: 'sk_live_synthetic_unit_test_only',
    STRIPE_LIVE_PRODUCT_STARTER: 'prod_LiveStarterTest01',
    STRIPE_LIVE_PRICE_STARTER_MONTHLY: 'price_LiveStarterMo01',
    STRIPE_LIVE_PRICE_STARTER_YEARLY: 'price_LiveStarterYr01',
    STRIPE_LIVE_PRODUCT_PLUS: 'prod_LivePlusTest02',
    STRIPE_LIVE_PRICE_PLUS_MONTHLY: 'price_LivePlusMo02',
    STRIPE_LIVE_PRICE_PLUS_YEARLY: 'price_LivePlusYr02',
    STRIPE_LIVE_PRODUCT_ELITE: 'prod_LiveEliteTest03',
    STRIPE_LIVE_PRICE_ELITE_MONTHLY: 'price_LiveEliteMo03',
    STRIPE_LIVE_PRICE_ELITE_YEARLY: 'price_LiveEliteYr03',
    STRIPE_LIVE_PRODUCT_EXTRA_ITEMS: 'prod_LiveExtraTest04',
    STRIPE_LIVE_PRICE_EXTRA_ITEMS_MONTHLY: 'price_LiveExtraMo04',
    STRIPE_LIVE_PRICE_EXTRA_ITEMS_YEARLY: 'price_LiveExtraYr04',
  };
}

function signEasyPostPayload(rawBodyStr, secret) {
  const key = Buffer.from(secret.normalize('NFKD'), 'utf8');
  return `hmac-sha256-hex=${crypto.createHmac('sha256', key).update(rawBodyStr, 'utf-8').digest('hex')}`;
}

async function main() {
  console.log('\n🔒 Phase 2C Pre-Launch Billing & Webhook Security Suite\n');
  await swc.loadBindings();

  const catalogMod = await loadEsm('src/lib/stripe-catalog.js', (id) => require(id));
  const capacityMod = await loadEsm('src/lib/subscription-capacity.js', (id) => {
    if (id === './stripe-catalog.js') return catalogMod;
    return require(id);
  });

  await runTest('Stripe Sandbox mode preserves exact existing products, prices, amounts, and limits', async () => {
    const sandboxEnv = { STRIPE_SECRET_KEY: 'sk_test_mock_sandbox_key' };
    assert.strictEqual(catalogMod.getStripeMode(sandboxEnv), 'sandbox');
    assert.strictEqual(catalogMod.isStripeLiveMode(sandboxEnv), false);

    const validation = catalogMod.validateStripeCatalogConfig(sandboxEnv);
    assert.strictEqual(validation.valid, true);
    assert.strictEqual(validation.mode, 'sandbox');
    assert.deepStrictEqual(validation.missing, []);
    assert.deepStrictEqual(validation.invalid, []);

    const cat = catalogMod.getStripeCatalog(sandboxEnv);
    assert.strictEqual(cat.starter.limit, 3);
    assert.strictEqual(cat.starter.month.amount, 490);
    assert.strictEqual(cat.starter.year.amount, 4900);
    assert.strictEqual(cat.plus.limit, 6);
    assert.strictEqual(cat.plus.month.amount, 690);
    assert.strictEqual(cat.plus.year.amount, 6900);
    assert.strictEqual(cat.elite.limit, 12);
    assert.strictEqual(cat.elite.month.amount, 990);
    assert.strictEqual(cat.elite.year.amount, 9900);
    assert.strictEqual(cat.extra_items.month.amount, 100);
    assert.strictEqual(cat.extra_items.year.amount, 1000);
    assert.strictEqual(cat.starter.productId, catalogMod.SANDBOX_REUSABLE_PRICES.starter.productId);
  });

  await runTest('Stripe Live mode NEVER falls back to Sandbox IDs when STRIPE_LIVE_* env vars are missing', async () => {
    const liveUnconfigured = { STRIPE_SECRET_KEY: 'sk_live_synthetic_unit_test_only' };
    assert.strictEqual(catalogMod.getStripeMode(liveUnconfigured), 'live');

    const cat = catalogMod.getStripeCatalog(liveUnconfigured);
    assert.strictEqual(cat.starter.productId, null);
    assert.strictEqual(cat.starter.month.priceId, null);
    assert.strictEqual(cat.plus.year.priceId, null);
    assert.strictEqual(cat.extra_items.month.priceId, null);
    // Pricing metadata remains preserved
    assert.strictEqual(cat.starter.month.amount, 490);
    assert.strictEqual(cat.plus.limit, 6);

    const validation = catalogMod.validateStripeCatalogConfig(liveUnconfigured);
    assert.strictEqual(validation.valid, false);
    assert.strictEqual(validation.mode, 'live');
    assert.strictEqual(validation.missing.length, 12);
  });

  await runTest('Stripe Live mode accepts copied Live Product IDs shared with Sandbox while rejecting Sandbox Price IDs', async () => {
    const sharedProdLiveEnv = {
      ...makeSyntheticLiveEnv(),
      STRIPE_LIVE_PRODUCT_STARTER: catalogMod.SANDBOX_REUSABLE_PRICES.starter.productId,
      STRIPE_LIVE_PRODUCT_PLUS: catalogMod.SANDBOX_REUSABLE_PRICES.plus.productId,
      STRIPE_LIVE_PRODUCT_ELITE: catalogMod.SANDBOX_REUSABLE_PRICES.elite.productId,
      STRIPE_LIVE_PRODUCT_EXTRA_ITEMS: catalogMod.SANDBOX_REUSABLE_PRICES.extra_items.productId,
    };
    const sharedValid = catalogMod.validateStripeCatalogConfig(sharedProdLiveEnv);
    assert.strictEqual(sharedValid.valid, true);
    assert.strictEqual(sharedValid.mode, 'live');
    assert.deepStrictEqual(sharedValid.missing, []);
    assert.deepStrictEqual(sharedValid.invalid, []);
    assert.deepStrictEqual(sharedValid.sandboxCollision, []);

    const pollutedPriceLive = {
      ...sharedProdLiveEnv,
      STRIPE_LIVE_PRICE_STARTER_MONTHLY: catalogMod.SANDBOX_REUSABLE_PRICES.starter.month.priceId,
      STRIPE_LIVE_PRICE_EXTRA_ITEMS_YEARLY: catalogMod.SANDBOX_REUSABLE_PRICES.extra_items.year.priceId,
    };
    const collisionCheck = catalogMod.validateStripeCatalogConfig(pollutedPriceLive);
    assert.strictEqual(collisionCheck.valid, false);
    assert.deepStrictEqual(collisionCheck.sandboxCollision, [
      'STRIPE_LIVE_PRICE_STARTER_MONTHLY',
      'STRIPE_LIVE_PRICE_EXTRA_ITEMS_YEARLY',
    ]);
  });

  await runTest('Stripe Live mode rejects missing or malformed Live Product and Price IDs', async () => {
    const missingProdEnv = { ...makeSyntheticLiveEnv() };
    delete missingProdEnv.STRIPE_LIVE_PRODUCT_ELITE;
    const missingCheck = catalogMod.validateStripeCatalogConfig(missingProdEnv);
    assert.strictEqual(missingCheck.valid, false);
    assert.deepStrictEqual(missingCheck.missing, ['STRIPE_LIVE_PRODUCT_ELITE']);

    const malformedEnv = {
      ...makeSyntheticLiveEnv(),
      STRIPE_LIVE_PRODUCT_STARTER: 'price_WrongPrefix01',
      STRIPE_LIVE_PRICE_PLUS_MONTHLY: 'prod_WrongPrefix02',
    };
    const malformedCheck = catalogMod.validateStripeCatalogConfig(malformedEnv);
    assert.strictEqual(malformedCheck.valid, false);
    assert.deepStrictEqual(malformedCheck.invalid, [
      'STRIPE_LIVE_PRODUCT_STARTER',
      'STRIPE_LIVE_PRICE_PLUS_MONTHLY',
    ]);
  });

  await runTest('Stripe Live mode resolves configured Live catalog & authoritative capacity cleanly', async () => {
    const liveEnv = makeSyntheticLiveEnv();
    const validation = catalogMod.validateStripeCatalogConfig(liveEnv);
    assert.strictEqual(validation.valid, true);
    assert.strictEqual(validation.mode, 'live');

    const liveSub = {
      id: 'sub_live_test_1',
      items: {
        data: [
          {
            id: 'si_1',
            quantity: 1,
            price: { id: 'price_LivePlusYr02', product: 'prod_LivePlusTest02', recurring: { interval: 'year' } },
          },
          {
            id: 'si_2',
            quantity: 2,
            price: { id: 'price_LiveExtraYr04', product: 'prod_LiveExtraTest04', recurring: { interval: 'year' } },
          },
        ],
      },
    };
    const cap = capacityMod.resolveAuthoritativeSubscriptionCapacity(liveSub, { env: liveEnv });
    assert.strictEqual(cap.resolved, true);
    assert.strictEqual(cap.plan, 'plus');
    assert.strictEqual(cap.baseLimit, 6);
    assert.strictEqual(cap.extraSlots, 2);
    assert.strictEqual(cap.totalCapacity, 8);
    assert.strictEqual(cap.interval, 'year');

    // Sandbox ID must NOT match when evaluating in Live mode
    const sandboxSubInLive = {
      id: 'sub_sandbox_leak',
      items: {
        data: [
          {
            id: 'si_sb',
            quantity: 1,
            price: { id: catalogMod.SANDBOX_REUSABLE_PRICES.starter.month.priceId, recurring: { interval: 'month' } },
          },
        ],
      },
    };
    const rejected = capacityMod.resolveAuthoritativeSubscriptionCapacity(sandboxSubInLive, { env: liveEnv });
    assert.strictEqual(rejected.resolved, false);
  });

  await runTest('Checkout route removed misleading Sandbox-only warning and fails closed on incomplete Live catalog', async () => {
    const checkoutSrc = fs.readFileSync(path.join(ROOT, 'src/app/api/checkout/route.js'), 'utf8');
    assert.ok(!checkoutSrc.includes('Strict Sandbox enforcement active'), 'Misleading sandbox warning must be removed');
    assert.ok(checkoutSrc.includes('validateStripeCatalogConfig'), 'Checkout must validate active Stripe catalog config');
  });

  await runTest('Stripe webhook fails closed (503) when STRIPE_WEBHOOK_SECRET is missing — never parses unsigned JSON', async () => {
    let constructCalled = false;
    const webhookRoute = await loadEsm('src/app/api/webhooks/stripe/route.js', (id) => {
      if (id === 'stripe') {
        return function () {
          return {
            webhooks: {
              constructEvent: () => {
                constructCalled = true;
                throw new Error('should not be called');
              },
            },
          };
        };
      }
      if (id === '@easypost/api') return function () {};
      if (id === '@/lib/supabase/server') return { createAdminClient: () => { throw new Error('DB must not be called'); } };
      if (id === '@/lib/stripe-catalog') return catalogMod;
      if (id === '@/lib/subscription-capacity') return capacityMod;
      if (id === '@/lib/subscription-recommendation') return { TIERS: {} };
      if (id === '@/lib/existing-subscriber-fulfillment') return { fulfillExistingSubscriberOrder: async () => {}, waitForFulfillmentLock: async () => {} };
      if (id === '@/lib/order-items') return { resolveReconciledHardwareItems: () => ({ items: [] }) };
      if (id === '@/lib/email-service') return { sendNewOrderNotifications: async () => {} };
      if (id === '@/lib/stripe-refund-sync') return { extractInvoicePaymentIntentId: () => null, syncChargeRefundToOrder: async () => {}, syncRefundUpdateToOrder: async () => {}, syncCreditNoteRefundToOrder: async () => {} };
      return require(id);
    });

    const prevSecret = process.env.STRIPE_WEBHOOK_SECRET;
    delete process.env.STRIPE_WEBHOOK_SECRET;
    try {
      const res = await webhookRoute.POST({
        text: async () => JSON.stringify({ type: 'invoice.payment_succeeded', data: { object: {} } }),
        headers: new Headers({ 'stripe-signature': 't=1,v1=fake' }),
      });
      assert.strictEqual(res.status, 503);
      assert.strictEqual(constructCalled, false);
    } finally {
      if (prevSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
      else process.env.STRIPE_WEBHOOK_SECRET = prevSecret;
    }
  });

  await runTest('Stripe webhook rejects missing or invalid stripe-signature with HTTP 400', async () => {
    const webhookRoute = await loadEsm('src/app/api/webhooks/stripe/route.js', (id) => {
      if (id === 'stripe') {
        return function () {
          return {
            webhooks: {
              constructEvent: () => {
                throw new Error('No signatures found matching the expected signature for payload');
              },
            },
          };
        };
      }
      if (id === '@easypost/api') return function () {};
      if (id === '@/lib/supabase/server') return { createAdminClient: () => { throw new Error('DB must not be called'); } };
      if (id === '@/lib/stripe-catalog') return catalogMod;
      if (id === '@/lib/subscription-capacity') return capacityMod;
      if (id === '@/lib/subscription-recommendation') return { TIERS: {} };
      if (id === '@/lib/existing-subscriber-fulfillment') return { fulfillExistingSubscriberOrder: async () => {}, waitForFulfillmentLock: async () => {} };
      if (id === '@/lib/order-items') return { resolveReconciledHardwareItems: () => ({ items: [] }) };
      if (id === '@/lib/email-service') return { sendNewOrderNotifications: async () => {} };
      if (id === '@/lib/stripe-refund-sync') return { extractInvoicePaymentIntentId: () => null, syncChargeRefundToOrder: async () => {}, syncRefundUpdateToOrder: async () => {}, syncCreditNoteRefundToOrder: async () => {} };
      return require(id);
    });

    const prevSecret = process.env.STRIPE_WEBHOOK_SECRET;
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_strict_verify';
    try {
      const resMissing = await webhookRoute.POST({
        text: async () => '{}',
        headers: new Headers(),
      });
      assert.strictEqual(resMissing.status, 400);

      const resBad = await webhookRoute.POST({
        text: async () => '{}',
        headers: new Headers({ 'stripe-signature': 't=1,v1=invalid' }),
      });
      assert.strictEqual(resBad.status, 400);
    } finally {
      if (prevSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
      else process.env.STRIPE_WEBHOOK_SECRET = prevSecret;
    }
  });

  await runTest('EasyPost webhook fails closed (503) without secret, rejects unsigned/forged (401), and accepts valid HMAC (200)', async () => {
    const updates = [];
    const mockDb = {
      from: (table) => ({
        update: (payload) => ({
          eq: async (col, val) => {
            updates.push({ table, payload, col, val });
            return { data: null, error: null };
          },
        }),
      }),
    };

    const easypostRoute = await loadEsm('src/app/api/webhooks/easypost/route.js', (id) => {
      if (id === 'next/server') {
        return {
          NextResponse: {
            json: (body, init = {}) => ({
              status: init.status || 200,
              json: async () => body,
            }),
          },
        };
      }
      if (id === '@/lib/supabase/server') return { createAdminClient: () => mockDb };
      return require(id);
    });

    const payloadObj = {
      description: 'tracker.updated',
      result: { tracking_code: 'EZ4000000004', status: 'delivered' },
    };
    const rawStr = JSON.stringify(payloadObj);
    const makeReq = (bodyStr, headersObj = {}) => ({
      arrayBuffer: async () => Buffer.from(bodyStr, 'utf8'),
      headers: new Headers(headersObj),
    });

    const prevSecret = process.env.EASYPOST_WEBHOOK_SECRET;
    try {
      // 1. Missing secret -> 503
      delete process.env.EASYPOST_WEBHOOK_SECRET;
      const resNoSecret = await easypostRoute.POST(makeReq(rawStr));
      assert.strictEqual(resNoSecret.status, 503);
      assert.strictEqual(updates.length, 0);

      // 2. Missing signature -> 401
      const testSecret = 'ep_webhook_unit_test_secret_v1';
      process.env.EASYPOST_WEBHOOK_SECRET = testSecret;
      const resNoSig = await easypostRoute.POST(makeReq(rawStr));
      assert.strictEqual(resNoSig.status, 401);
      assert.strictEqual(updates.length, 0);

      // 3. Forged signature -> 401
      const resForged = await easypostRoute.POST(
        makeReq(rawStr, { 'x-hmac-signature': 'hmac-sha256-hex=' + 'a'.repeat(64) })
      );
      assert.strictEqual(resForged.status, 401);
      assert.strictEqual(updates.length, 0);

      // 4. Valid EasyPost HMAC signature -> 200 and updates shipment status
      const validSig = signEasyPostPayload(rawStr, testSecret);
      const resValid = await easypostRoute.POST(
        makeReq(rawStr, { 'X-Hmac-Signature': validSig })
      );
      assert.strictEqual(resValid.status, 200);
      assert.strictEqual(updates.length, 1);
      assert.deepStrictEqual(updates[0], {
        table: 'shipments',
        payload: { status: 'delivered' },
        col: 'tracking_code',
        val: 'EZ4000000004',
      });
    } finally {
      if (prevSecret === undefined) delete process.env.EASYPOST_WEBHOOK_SECRET;
      else process.env.EASYPOST_WEBHOOK_SECRET = prevSecret;
    }
  });

  await runTest('Production verification SQL checks effective column-level privileges on profiles and tags using PUBLIC ACL OID 0 (never role string)', async () => {
    const sql = fs.readFileSync(
      path.join(ROOT, 'supabase/verify_production_post_migration_readonly.sql'),
      'utf8'
    );
    assert.ok(sql.includes('profiles_effective_column_permissions'), 'Missing Check 13 for profiles');
    assert.ok(sql.includes('tags_effective_column_permissions'), 'Missing Check 14 for tags');
    assert.ok(sql.includes("has_column_privilege('authenticated'"), 'Must check effective authenticated column privileges');
    assert.ok(sql.includes("has_column_privilege('anon'"), 'Must check effective anon column privileges');
    assert.ok(sql.includes('aclexplode(c.relacl)'), 'Must evaluate table-level PUBLIC ACL via aclexplode(c.relacl)');
    assert.ok(sql.includes('aclexplode(a.attacl)'), 'Must evaluate column-level PUBLIC ACL via aclexplode(a.attacl)');
    assert.ok(sql.includes('acl.grantee = 0::oid'), 'Must match PostgreSQL PUBLIC pseudo-role OID 0');
    assert.ok(!/has_(column|table)_privilege\(\s*'public'/i.test(sql), 'Must NOT pass PUBLIC as an ordinary role string');
    assert.ok(!sql.includes("('anon'), ('public')"), 'Must NOT mix PUBLIC with ordinary role names');
    assert.ok(
      sql.includes("'avatar_url, name, phone, shipping_city, shipping_country, shipping_name, shipping_state, shipping_street, shipping_zip'"),
      'Must assert exact profiles UPDATE column whitelist'
    );
    assert.ok(
      sql.includes("'assigned_to, category, medical_info, owner_message, phone, photo_url'"),
      'Must assert exact tags UPDATE column whitelist'
    );
  });

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
