/**
 * Targeted Refund Synchronization, Server-Side Guards & Display Corrections Suite
 * Strictly offline (mocked Stripe/Supabase clients) — zero live API calls or DB mutations.
 */

const assert = require('assert');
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
    jsc: {
      parser: { syntax: 'ecmascript', jsx: true },
      transform: { react: { runtime: 'automatic' } },
      target: 'es2022',
    },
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

function makeOrdersDbMock(initialOrders) {
  const orders = initialOrders.map((o) => ({ ...o }));
  const touchedTables = [];
  const updates = [];

  const adminClient = {
    from(table) {
      touchedTables.push(table);
      assert.strictEqual(
        table,
        'orders',
        `Refund sync must ONLY touch public.orders (attempted: ${table})`
      );
      return {
        select() {
          return {
            eq(col, val) {
              return {
                async maybeSingle() {
                  const found = orders.find((o) => o[col] === val) || null;
                  return { data: found ? { ...found } : null, error: null };
                },
              };
            },
          };
        },
        update(payload) {
          let eqCol = null;
          let eqVal = null;
          let neqCol = null;
          let neqVal = null;
          const runUpdate = async (allowEmpty) => {
            const idx = orders.findIndex(
              (o) =>
                (eqCol === null || o[eqCol] === eqVal) &&
                (neqCol === null || o[neqCol] !== neqVal)
            );
            if (idx < 0) {
              return allowEmpty
                ? { data: null, error: null }
                : { data: null, error: { message: 'not found' } };
            }
            orders[idx] = { ...orders[idx], ...payload };
            updates.push({ id: orders[idx].id, payload: { ...payload } });
            return { data: { ...orders[idx] }, error: null };
          };
          const chain = {
            eq(col, val) {
              eqCol = col;
              eqVal = val;
              return chain;
            },
            neq(col, val) {
              neqCol = col;
              neqVal = val;
              return chain;
            },
            select() {
              return {
                single: () => runUpdate(false),
                maybeSingle: () => runUpdate(true),
              };
            },
          };
          return chain;
        },
      };
    },
  };

  return { adminClient, orders, updates, touchedTables };
}

async function main() {
  console.log('\n🔄 Targeted Refund Synchronization, Guards & Display Corrections Suite\n');
  await swc.loadBindings();

  const refundSync = await loadEsm('src/lib/stripe-refund-sync.js', (id) => require(id));
  const shippingZonesMod = await loadEsm('src/lib/shipping-zones.js', (id) => require(id));

  // =========================================================================
  // 1. Confirmed Full Refund Synchronization (Direct + Dahlia + Credit Note)
  // =========================================================================
  console.log('1) Confirmed Full Refund Synchronization & Idempotency');

  await runTest('Confirmed full charge.refunded marks unfulfilled order refunded+cancelled via Dahlia invoicePayments lookup', async () => {
    const { adminClient, orders, updates, touchedTables } = makeOrdersDbMock([
      {
        id: 'ord-1',
        order_number: 'B2M-ORD-100001',
        stripe_payment_id: 'in_dahlia_001',
        stripe_invoice_id: 'in_dahlia_001',
        stripe_payment_intent_id: null, // Dahlia invoice without direct PI stored
        payment_status: 'paid',
        fulfillment_status: 'unfulfilled',
      },
    ]);

    const mockStripe = {
      invoicePayments: {
        list: async ({ payment }) => {
          assert.strictEqual(payment.payment_intent, 'pi_dahlia_001');
          return { data: [{ invoice: 'in_dahlia_001' }] };
        },
      },
    };

    const charge = {
      id: 'ch_001',
      amount: 2635,
      amount_refunded: 2635,
      refunded: true,
      payment_intent: 'pi_dahlia_001',
      invoice: null,
      refunds: {
        has_more: false,
        data: [{ id: 're_001', amount: 2635, status: 'succeeded' }],
      },
    };

    const res1 = await refundSync.syncChargeRefundToOrder(charge, { stripeClient: mockStripe, adminClient });
    assert.strictEqual(res1.matched, true);
    assert.strictEqual(res1.updated, true);
    assert.strictEqual(orders[0].payment_status, 'refunded');
    assert.strictEqual(orders[0].fulfillment_status, 'cancelled');
    assert.strictEqual(updates.length, 1);
    assert(touchedTables.every((t) => t === 'orders'), 'Must never touch physical stock, tags, or ledger');

    // Idempotent replay produces ZERO additional DB writes
    const res2 = await refundSync.syncChargeRefundToOrder(charge, { stripeClient: mockStripe, adminClient });
    assert.strictEqual(res2.matched, true);
    assert.strictEqual(res2.updated, false);
    assert.strictEqual(res2.reason, 'already_refunded');
    assert.strictEqual(updates.length, 1);
  });

  await runTest('Confirmed full refund issued via Stripe Credit Note updates unfulfilled order and stays idempotent', async () => {
    const { adminClient, orders, updates } = makeOrdersDbMock([
      {
        id: 'ord-cn-1',
        order_number: 'B2M-ORD-274871',
        stripe_payment_id: 'in_cn_001',
        stripe_invoice_id: 'in_cn_001',
        stripe_payment_intent_id: null,
        payment_status: 'paid',
        fulfillment_status: 'unfulfilled',
      },
    ]);

    const mockStripe = {
      refunds: {
        retrieve: async (id) => ({
          id,
          amount: 2635,
          status: 'succeeded',
          charge: 'ch_cn_001',
          payment_intent: 'pi_cn_001',
        }),
      },
      invoices: {
        retrieve: async (id) => ({
          id,
          amount_paid: 2635,
          payments: { data: [{ payment: { payment_intent: 'pi_cn_001' } }] },
        }),
      },
    };

    const creditNote = {
      id: 'cn_001',
      status: 'issued',
      invoice: 'in_cn_001',
      refunds: [{ refund: 're_cn_001', amount_refunded: 2635 }],
    };

    const res1 = await refundSync.syncCreditNoteRefundToOrder(creditNote, { stripeClient: mockStripe, adminClient });
    assert.strictEqual(res1.matched, true);
    assert.strictEqual(res1.updated, true);
    assert.strictEqual(orders[0].payment_status, 'refunded');
    assert.strictEqual(orders[0].fulfillment_status, 'cancelled');
    assert.strictEqual(updates.length, 1);

    // Repeat delivery (credit_note.updated) is idempotent
    const res2 = await refundSync.syncCreditNoteRefundToOrder(creditNote, { stripeClient: mockStripe, adminClient });
    assert.strictEqual(res2.updated, false);
    assert.strictEqual(res2.reason, 'already_refunded');
    assert.strictEqual(updates.length, 1);
  });

  await runTest('refund.updated ignores pending/failed refunds and syncs once refund transitions to succeeded', async () => {
    const { adminClient, orders, updates } = makeOrdersDbMock([
      {
        id: 'ord-ru-1',
        order_number: 'B2M-ORD-100002',
        stripe_payment_id: 'pi_ru_001',
        stripe_payment_intent_id: 'pi_ru_001',
        stripe_invoice_id: null,
        payment_status: 'paid',
        fulfillment_status: 'unfulfilled',
      },
    ]);

    const mockStripe = {
      charges: {
        retrieve: async () => ({
          id: 'ch_ru_001',
          amount: 1990,
          amount_refunded: 1990,
          refunded: true,
          payment_intent: 'pi_ru_001',
          refunds: {
            has_more: false,
            data: [{ id: 're_ru_001', amount: 1990, status: 'succeeded' }],
          },
        }),
      },
    };

    const pendingRes = await refundSync.syncRefundUpdateToOrder(
      { id: 're_ru_001', status: 'pending', charge: 'ch_ru_001' },
      { stripeClient: mockStripe, adminClient }
    );
    assert.strictEqual(pendingRes.updated, false);
    assert.strictEqual(orders[0].payment_status, 'paid');
    assert.strictEqual(orders[0].fulfillment_status, 'unfulfilled');

    const failedRes = await refundSync.syncRefundUpdateToOrder(
      { id: 're_ru_001', status: 'failed', charge: 'ch_ru_001' },
      { stripeClient: mockStripe, adminClient }
    );
    assert.strictEqual(failedRes.updated, false);
    assert.strictEqual(updates.length, 0);

    const succeededRes = await refundSync.syncRefundUpdateToOrder(
      { id: 're_ru_001', status: 'succeeded', charge: 'ch_ru_001' },
      { stripeClient: mockStripe, adminClient }
    );
    assert.strictEqual(succeededRes.updated, true);
    assert.strictEqual(orders[0].payment_status, 'refunded');
    assert.strictEqual(orders[0].fulfillment_status, 'cancelled');
  });

  // =========================================================================
  // 2. Partial, Pending, Failed & Shipped/Lost Safeguards
  // =========================================================================
  console.log('\n2) Partial, Pending, Failed, Shipped & Non-Order Safeguards');

  await runTest('Partial, pending, or failed charge/credit-note refunds NEVER cancel the order', async () => {
    const { adminClient, orders, updates } = makeOrdersDbMock([
      {
        id: 'ord-safe-1',
        order_number: 'B2M-ORD-100003',
        stripe_payment_id: 'in_safe_001',
        stripe_invoice_id: 'in_safe_001',
        stripe_payment_intent_id: 'pi_safe_001',
        payment_status: 'paid',
        fulfillment_status: 'unfulfilled',
      },
    ]);

    // Partial charge refund
    const partialRes = await refundSync.syncChargeRefundToOrder(
      {
        id: 'ch_p',
        amount: 2635,
        amount_refunded: 1000,
        refunded: false,
        payment_intent: 'pi_safe_001',
        refunds: { has_more: false, data: [{ id: 're_p', amount: 1000, status: 'succeeded' }] },
      },
      { stripeClient: {}, adminClient }
    );
    assert.strictEqual(partialRes.updated, false);

    // Full-amount refund still pending
    const pendingChargeRes = await refundSync.syncChargeRefundToOrder(
      {
        id: 'ch_pend',
        amount: 2635,
        amount_refunded: 2635,
        refunded: true,
        payment_intent: 'pi_safe_001',
        refunds: { has_more: false, data: [{ id: 're_pend', amount: 2635, status: 'pending' }] },
      },
      { stripeClient: {}, adminClient }
    );
    assert.strictEqual(pendingChargeRes.updated, false);
    assert.strictEqual(pendingChargeRes.reason, 'refund_pending');

    // Partial credit note refund
    const partialCnRes = await refundSync.syncCreditNoteRefundToOrder(
      {
        id: 'cn_part',
        status: 'issued',
        invoice: 'in_safe_001',
        refunds: [{ refund: { id: 're_cnp', amount: 1000, status: 'succeeded' }, amount_refunded: 1000 }],
      },
      {
        stripeClient: { invoices: { retrieve: async () => ({ id: 'in_safe_001', amount_paid: 2635 }) } },
        adminClient,
      }
    );
    assert.strictEqual(partialCnRes.updated, false);

    // Credit note with no refund (credit balance only)
    const noRefundCnRes = await refundSync.syncCreditNoteRefundToOrder(
      { id: 'cn_bal', status: 'issued', invoice: 'in_safe_001', refunds: [] },
      { stripeClient: {}, adminClient }
    );
    assert.strictEqual(noRefundCnRes.updated, false);

    assert.strictEqual(updates.length, 0);
    assert.strictEqual(orders[0].payment_status, 'paid');
    assert.strictEqual(orders[0].fulfillment_status, 'unfulfilled');
  });

  await runTest('Already-shipped (lost in transit) order marks payment_status=refunded ONLY, preserving shipped status and never restocking', async () => {
    const { adminClient, orders, updates, touchedTables } = makeOrdersDbMock([
      {
        id: 'ord-lost-1',
        order_number: 'B2M-ORD-100004',
        stripe_payment_id: 'pi_lost_001',
        stripe_payment_intent_id: 'pi_lost_001',
        stripe_invoice_id: null,
        payment_status: 'paid',
        fulfillment_status: 'shipped',
      },
    ]);

    const res = await refundSync.syncChargeRefundToOrder(
      {
        id: 'ch_lost',
        amount: 3500,
        amount_refunded: 3500,
        refunded: true,
        payment_intent: 'pi_lost_001',
        refunds: { has_more: false, data: [{ id: 're_lost', amount: 3500, status: 'succeeded' }] },
      },
      { stripeClient: {}, adminClient }
    );

    assert.strictEqual(res.updated, true);
    assert.strictEqual(res.reason, 'shipped_order_marked_refunded');
    assert.strictEqual(orders[0].payment_status, 'refunded');
    assert.strictEqual(orders[0].fulfillment_status, 'shipped', 'Shipped status must be preserved');
    assert.strictEqual(updates[0].payload.fulfillment_status, undefined);
    assert(touchedTables.every((t) => t === 'orders'));
  });

  await runTest('Concurrent fulfillOrder shipping an order before refund UPDATE preserves shipped status instead of overwriting to cancelled', async () => {
    // Simulate DB row ALREADY transitioned to 'shipped' concurrently after the initial SELECT saw 'ready_to_ship'
    const { adminClient, orders, updates } = makeOrdersDbMock([
      {
        id: 'ord-race-1',
        order_number: 'B2M-ORD-RACE01',
        payment_status: 'paid',
        fulfillment_status: 'shipped',
      },
    ]);

    // Stale snapshot read milliseconds before fulfillOrder committed 'shipped'
    const staleOrderSnapshot = {
      id: 'ord-race-1',
      order_number: 'B2M-ORD-RACE01',
      payment_status: 'paid',
      fulfillment_status: 'ready_to_ship',
    };

    const res = await refundSync.applyFullRefundToOrder(staleOrderSnapshot, {
      adminClient,
      source: 'charge.refunded',
      stripeRefId: 'ch_race_1',
    });

    assert.strictEqual(res.updated, true);
    assert.strictEqual(res.reason, 'shipped_order_marked_refunded');
    assert.strictEqual(orders[0].payment_status, 'refunded');
    assert.strictEqual(orders[0].fulfillment_status, 'shipped', 'Concurrent refund must never overwrite shipped back to cancelled');
    assert.strictEqual(updates.length, 1);
    assert.strictEqual(updates[0].payload.fulfillment_status, undefined);
  });

  await runTest('Non-order refund (e.g. Mail It Back or subscription-only renewal) cleanly no-ops without touching shipments or profiles', async () => {
    const { adminClient, updates, touchedTables } = makeOrdersDbMock([]);
    const res = await refundSync.syncChargeRefundToOrder(
      {
        id: 'ch_mib',
        amount: 1200,
        amount_refunded: 1200,
        refunded: true,
        payment_intent: 'pi_mail_it_back_only',
        refunds: { has_more: false, data: [{ id: 're_mib', amount: 1200, status: 'succeeded' }] },
      },
      { stripeClient: {}, adminClient }
    );
    assert.strictEqual(res.matched, false);
    assert.strictEqual(res.updated, false);
    assert.strictEqual(res.reason, 'no_matching_order');
    assert.strictEqual(updates.length, 0);
    assert(touchedTables.every((t) => t === 'orders'));
  });

  await runTest('extractInvoicePaymentIntentId supports both legacy invoice.payment_intent and Dahlia invoice.payments', async () => {
    assert.strictEqual(
      refundSync.extractInvoicePaymentIntentId({ payment_intent: 'pi_legacy' }),
      'pi_legacy'
    );
    assert.strictEqual(
      refundSync.extractInvoicePaymentIntentId({
        payments: { data: [{ payment: { payment_intent: 'pi_dahlia_999' } }] },
      }),
      'pi_dahlia_999'
    );
  });

  // =========================================================================
  // 3. Server-Side Guards in Admin Actions (scanProductForOrder & fulfillOrder)
  // =========================================================================
  console.log('\n3) Server-Side Preparation, Allocation & Shipment Guards');

  async function loadAdminActionsWithOrder(mockOrder) {
    let tagsTouched = false;
    let orderUpdated = false;
    let shipmentEmailSent = false;

    const adminDbMock = {
      from(table) {
        if (table === 'orders') {
          return {
            select() {
              return {
                eq() {
                  return {
                    async single() {
                      return { data: mockOrder, error: null };
                    },
                  };
                },
              };
            },
            update() {
              orderUpdated = true;
              throw new Error('Should never update blocked order');
            },
          };
        }
        if (table === 'tags') {
          tagsTouched = true;
          throw new Error('Should never query or allocate tags for blocked order');
        }
        return {};
      },
    };

    const userDbMock = {
      auth: {
        getUser: async () => ({ data: { user: { id: 'adm-1' } }, error: null }),
      },
      from() {
        return {
          select() {
            return {
              eq() {
                return {
                  async single() {
                    return { data: { id: 'adm-1', name: 'Admin', role: 'admin' }, error: null };
                  },
                };
              },
            };
          },
        };
      },
    };

    const mod = await loadEsm('src/app/admin/actions.js', (id) => {
      if (id === '@/lib/supabase/server') {
        return {
          createAdminClient: () => adminDbMock,
          createClient: async () => userDbMock,
        };
      }
      if (id === 'next/cache') return { revalidatePath: () => {} };
      if (id === '@/lib/email-service') {
        return {
          sendOrderShippedNotification: async () => {
            shipmentEmailSent = true;
          },
        };
      }
      return require(id);
    });

    return {
      mod,
      wasTagsTouched: () => tagsTouched,
      wasOrderUpdated: () => orderUpdated,
      wasEmailSent: () => shipmentEmailSent,
    };
  }

  await runTest('scanProductForOrder blocks refunded and cancelled orders BEFORE touching tags or orders', async () => {
    const origError = console.error;
    console.error = () => {};
    try {
      for (const blockedOrder of [
        { id: 'o1', order_number: 'B2M-ORD-R1', payment_status: 'refunded', fulfillment_status: 'cancelled', items: [{ quantity: 1 }] },
        { id: 'o2', order_number: 'B2M-ORD-R2', payment_status: 'refunded', fulfillment_status: 'unfulfilled', items: [{ quantity: 1 }] },
        { id: 'o3', order_number: 'B2M-ORD-C1', payment_status: 'paid', fulfillment_status: 'cancelled', items: [{ quantity: 1 }] },
      ]) {
        const ctx = await loadAdminActionsWithOrder(blockedOrder);
        const res = await ctx.mod.scanProductForOrder(blockedOrder.id, 'B2M-WR-TEST');
        assert(res.error, `Expected error blocking scan for ${blockedOrder.order_number}`);
        assert.strictEqual(ctx.wasTagsTouched(), false);
        assert.strictEqual(ctx.wasOrderUpdated(), false);
      }
    } finally {
      console.error = origError;
    }
  });

  await runTest('fulfillOrder blocks refunded and cancelled orders BEFORE marking shipped or sending emails', async () => {
    const origError = console.error;
    console.error = () => {};
    try {
      for (const blockedOrder of [
        { id: 'o1', order_number: 'B2M-ORD-R1', payment_status: 'refunded', fulfillment_status: 'cancelled', items: [{ quantity: 1, scanned_quantity: 1 }] },
        { id: 'o2', order_number: 'B2M-ORD-R2', payment_status: 'refunded', fulfillment_status: 'ready_to_ship', items: [{ quantity: 1, scanned_quantity: 1 }] },
        { id: 'o3', order_number: 'B2M-ORD-C1', payment_status: 'paid', fulfillment_status: 'cancelled', items: [{ quantity: 1, scanned_quantity: 1 }] },
      ]) {
        const ctx = await loadAdminActionsWithOrder(blockedOrder);
        const res = await ctx.mod.fulfillOrder(blockedOrder.id, 'USPS', '9400100000000');
        assert(res.error, `Expected error blocking shipment for ${blockedOrder.order_number}`);
        assert.strictEqual(ctx.wasOrderUpdated(), false);
        assert.strictEqual(ctx.wasEmailSent(), false);
      }
    } finally {
      console.error = origError;
    }
  });

  // =========================================================================
  // 4. Inventory Reservation Release, Webhook Wiring & Display Fixes
  // =========================================================================
  console.log('\n4) Inventory Reservations, Webhook Wiring & Minor Display Fixes');

  await runTest('Inventory stock API excludes refunded/cancelled orders from reservations without changing physical stock', async () => {
    const recordedFilters = [];
    const mockDb = {
      from(table) {
        if (table === 'inventory_skus') {
          return {
            async select() {
              return {
                data: [{ id: 'sku-1', type: 'wristband', color: 'orange', size: null, stock_level: 10 }],
                error: null,
              };
            },
          };
        }
        if (table === 'orders') {
          const chain = {
            eq(col, val) {
              recordedFilters.push(['eq', col, val]);
              return chain;
            },
            neq(col, val) {
              recordedFilters.push(['neq', col, val]);
              return chain;
            },
            then(resolve) {
              // Simulate DB applying the filters: only 1 active paid unfulfilled order remains
              return resolve({
                data: [{ items: [{ type: 'wristband', color: 'orange', quantity: 2, scanned_quantity: 0 }] }],
                error: null,
              });
            },
          };
          return { select: () => chain };
        }
        throw new Error(`Unexpected table ${table}`);
      },
    };

    const stockRoute = await loadEsm('src/app/api/inventory/stock/route.js', (id) => {
      if (id === '@/lib/supabase/server') return { createAdminClient: () => mockDb };
      if (id === 'next/server') return { NextResponse: { json: (body, init) => ({ body, status: init?.status || 200 }) } };
      return require(id);
    });

    const res = await stockRoute.GET();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.stock.wristband_orange, 8); // 10 physical - 2 active reserved
    assert.strictEqual(res.body.skus[0].stock_level, 10);   // physical stock unchanged
    assert(recordedFilters.some((f) => f[0] === 'eq' && f[1] === 'payment_status' && f[2] === 'paid'));
    assert(recordedFilters.some((f) => f[0] === 'neq' && f[1] === 'fulfillment_status' && f[2] === 'cancelled'));
    assert(recordedFilters.some((f) => f[0] === 'neq' && f[1] === 'fulfillment_status' && f[2] === 'shipped'));

    // Also confirm checkout routes exclude non-paid (refunded/failed) orders from stock reservations
    const checkoutSrc = fs.readFileSync(path.join(ROOT, 'src/app/api/checkout/route.js'), 'utf8');
    const existingSubSrc = fs.readFileSync(
      path.join(ROOT, 'src/app/api/checkout/existing-subscriber/route.js'),
      'utf8'
    );
    assert(
      checkoutSrc.includes(".eq('payment_status', 'paid')\n          .neq('fulfillment_status', 'shipped')"),
      'Checkout route stock reservation must exclude refunded/non-paid orders'
    );
    assert(
      existingSubSrc.includes(".eq('payment_status', 'paid')\n        .neq('fulfillment_status', 'shipped')"),
      'Existing subscriber checkout stock reservation must exclude refunded/non-paid orders'
    );
  });

  await runTest('Stripe webhook route wires refund/credit_note handlers and preserves Mail It Back + subscription cancellation', async () => {
    const webhookSrc = fs.readFileSync(path.join(ROOT, 'src/app/api/webhooks/stripe/route.js'), 'utf8');
    assert(webhookSrc.includes("case 'charge.refunded':"));
    assert(webhookSrc.includes("case 'refund.updated':"));
    assert(webhookSrc.includes("case 'credit_note.created':"));
    assert(webhookSrc.includes("case 'credit_note.updated':"));
    assert(webhookSrc.includes("case 'checkout.session.completed':"));
    assert(webhookSrc.includes("case 'customer.subscription.deleted':"));
    assert(webhookSrc.includes("session.metadata?.type !== 'mail_it_back'"));
  });

  await runTest('Admin Orders fixes all duplicate dollar signs ($$) and excludes refunded/cancelled orders from active prep', async () => {
    const ordersPageSrc = fs.readFileSync(path.join(ROOT, 'src/app/admin/orders/page.js'), 'utf8');
    const ordersClientSrc = fs.readFileSync(path.join(ROOT, 'src/app/admin/orders/OrderPreparationClient.js'), 'utf8');

    assert(!ordersPageSrc.includes('$$'), 'Admin Orders page must not contain duplicate $$');
    assert(!ordersClientSrc.includes('$$'), 'OrderPreparationClient must not contain duplicate $$');
    assert(ordersClientSrc.includes('Refunded / Cancelled'), 'Orders table should expose Refunded / Cancelled tab');
    assert(ordersClientSrc.includes('!isPreparationBlocked'), 'Preparation modal must hide scanner/shipment forms for refunded/cancelled orders');
  });

  await runTest('Shipping zones displays "Domestic USA" while preserving internal zone key "domestic_eua" and all shipping rates', async () => {
    const zonesSrc = fs.readFileSync(path.join(ROOT, 'src/lib/shipping-zones.js'), 'utf8');
    assert(!zonesSrc.includes('Domestic EUA'), 'Must not contain "Domestic EUA" label');
    assert.strictEqual(shippingZonesMod.shippingZones.domestic_eua.name, 'Domestic USA');
    assert.strictEqual(shippingZonesMod.shippingZones.domestic_eua.standard, 5.90);
    assert.strictEqual(shippingZonesMod.shippingZones.domestic_eua.express, 21.90);
    assert.strictEqual(shippingZonesMod.shippingZones.domestic_eua.free_eligible, true);

    const usPaid = shippingZonesMod.calculateShippingRate({ country: 'US', method: 'standard', hardwareSubtotalCents: 1000 });
    assert.strictEqual(usPaid.zoneKey, 'domestic_eua');
    assert.strictEqual(usPaid.zoneName, 'Domestic USA');
    assert.strictEqual(usPaid.shippingCents, 590);
    assert.strictEqual(usPaid.isFree, false);

    const usFree = shippingZonesMod.calculateShippingRate({ country: 'US', method: 'standard', hardwareSubtotalCents: 1500 });
    assert.strictEqual(usFree.zoneKey, 'domestic_eua');
    assert.strictEqual(usFree.zoneName, 'Domestic USA');
    assert.strictEqual(usFree.shippingCents, 0);
    assert.strictEqual(usFree.isFree, true);

    const euStd = shippingZonesMod.calculateShippingRate({ country: 'DE', method: 'standard', hardwareSubtotalCents: 2000 });
    assert.strictEqual(euStd.zoneKey, 'europe');
    assert.strictEqual(euStd.shippingCents, 2000);
  });

  console.log(`\n📊 Summary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal suite error:', err);
  process.exit(1);
});
