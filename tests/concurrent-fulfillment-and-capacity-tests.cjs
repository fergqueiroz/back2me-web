'use strict';

/**
 * Non-destructive regression test suite for:
 * 1. Concurrent webhook + frontend confirmation race protection (persistent lease)
 * 2. Interrupted fulfillment recovery (midway failures & expired leases)
 * 3. Lease ownership verification, renewal, and stable Stripe idempotency keys
 * 4. Duplicate event delivery (post-lock & historical audit log compatibility)
 * 5. Authoritative Stripe subscription capacity reconciliation & stale metadata protection
 * 6. Frontend confirmation recovery, processing state & recoverable decline safeguards
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const swc = require(path.join(ROOT, 'node_modules/next/dist/build/swc'));

async function loadEsm(relPath, customRequire, env = {}) {
  const fullPath = path.join(ROOT, relPath);
  const { code } = await swc.transform(fs.readFileSync(fullPath, 'utf8'), {
    filename: fullPath,
    jsc: { parser: { syntax: 'ecmascript', jsx: true } },
    module: { type: 'commonjs' },
  });
  const mod = { exports: {} };
  vm.runInNewContext(
    code,
    {
      module: mod,
      exports: mod.exports,
      require: customRequire,
      console,
      Date,
      Math,
      Number,
      String,
      Boolean,
      Array,
      Object,
      Set,
      Map,
      JSON,
      Error,
      Promise,
      URL,
      setTimeout,
      clearTimeout,
      parseInt,
      parseFloat,
      isNaN,
      Response: { json: (body, init = {}) => ({ status: init.status || 200, body }) },
      process: { env },
    },
    { filename: fullPath }
  );
  return mod.exports;
}

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ❌ ${name}`);
    console.error(`     ${err.stack || err.message}`);
  }
}

/**
 * PostgreSQL-faithful in-memory mock of Supabase tables used by fulfillment:
 * - payment_fulfillment_locks (enforces PK uniqueness 23505 + conditional eq/gt/lte/in updates)
 * - profiles
 * - orders (enforces UNIQUE stripe_payment_id 23505)
 * - admin_audit_logs
 */
function createMockSupabase(initial = {}) {
  const tables = {
    payment_fulfillment_locks: new Map(),
    profiles: new Map(),
    orders: new Map(),
    admin_audit_logs: [],
  };

  for (const p of initial.profiles || []) {
    tables.profiles.set(p.id, { ...p });
  }
  for (const o of initial.orders || []) {
    tables.orders.set(o.stripe_payment_id, { ...o });
  }
  for (const a of initial.admin_audit_logs || []) {
    tables.admin_audit_logs.push({ ...a });
  }
  for (const l of initial.locks || []) {
    tables.payment_fulfillment_locks.set(l.payment_intent_id, { ...l });
  }

  const hooks = initial.hooks || {};
  const stats = {
    orderInserts: 0,
    profileUpdates: 0,
    auditInserts: 0,
    leaseRenewals: 0,
  };

  function matchesFilters(row, filters) {
    for (const f of filters) {
      const val = row[f.col];
      if (f.op === 'eq' && val !== f.val) return false;
      if (f.op === 'in' && !f.val.includes(val)) return false;
      if (f.op === 'gt') {
        if (f.col.endsWith('_at')) {
          if (!(new Date(val).getTime() > new Date(f.val).getTime())) return false;
        } else if (!(val > f.val)) {
          return false;
        }
      }
      if (f.op === 'lte') {
        if (f.col.endsWith('_at')) {
          if (!(new Date(val).getTime() <= new Date(f.val).getTime())) return false;
        } else if (!(val <= f.val)) {
          return false;
        }
      }
      if (f.op === 'contains') {
        const obj = val || {};
        for (const [k, v] of Object.entries(f.val)) {
          if (obj[k] !== v) return false;
        }
      }
    }
    return true;
  }

  function getRows(table) {
    if (table === 'admin_audit_logs') return tables.admin_audit_logs;
    return Array.from(tables[table].values());
  }

  function createBuilder(table) {
    const state = {
      op: 'select',
      payload: null,
      filters: [],
      wantSingle: false,
      wantMaybeSingle: false,
      returning: false,
    };

    const builder = {
      select() {
        state.returning = true;
        return builder;
      },
      insert(payload) {
        state.op = 'insert';
        state.payload = payload;
        return builder;
      },
      update(payload) {
        state.op = 'update';
        state.payload = payload;
        return builder;
      },
      eq(col, val) {
        state.filters.push({ op: 'eq', col, val });
        return builder;
      },
      in(col, val) {
        state.filters.push({ op: 'in', col, val });
        return builder;
      },
      gt(col, val) {
        state.filters.push({ op: 'gt', col, val });
        return builder;
      },
      lte(col, val) {
        state.filters.push({ op: 'lte', col, val });
        return builder;
      },
      contains(col, val) {
        state.filters.push({ op: 'contains', col, val });
        return builder;
      },
      single() {
        state.wantSingle = true;
        return builder.execute();
      },
      maybeSingle() {
        state.wantMaybeSingle = true;
        return builder.execute();
      },
      then(resolve, reject) {
        return builder.execute().then(resolve, reject);
      },
      async execute() {
        if (hooks.beforeOp) {
          await hooks.beforeOp(table, state.op, state.payload, state.filters);
        }

        if (state.op === 'select') {
          const rows = getRows(table).filter((r) => matchesFilters(r, state.filters));
          if (state.wantSingle) {
            if (rows.length === 0) return { data: null, error: { message: 'Not found' } };
            return { data: { ...rows[0] }, error: null };
          }
          if (state.wantMaybeSingle) {
            return { data: rows[0] ? { ...rows[0] } : null, error: null };
          }
          return { data: rows.map((r) => ({ ...r })), error: null };
        }

        if (state.op === 'insert') {
          if (table === 'payment_fulfillment_locks') {
            const pk = state.payload.payment_intent_id;
            if (tables.payment_fulfillment_locks.has(pk)) {
              return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
            }
            const row = { created_at: new Date().toISOString(), ...state.payload };
            tables.payment_fulfillment_locks.set(pk, row);
            return { data: state.wantSingle ? { ...row } : [{ ...row }], error: null };
          }

          if (table === 'orders') {
            if (hooks.onOrderInsert) {
              const err = await hooks.onOrderInsert(state.payload);
              if (err) return { data: null, error: err };
            }
            const pk = state.payload.stripe_payment_id;
            if (tables.orders.has(pk)) {
              return { data: null, error: { code: '23505', message: 'duplicate order' } };
            }
            stats.orderInserts++;
            const row = { id: `ord_${stats.orderInserts}`, ...state.payload };
            tables.orders.set(pk, row);
            return { data: state.wantSingle ? { ...row } : [{ ...row }], error: null };
          }

          if (table === 'admin_audit_logs') {
            stats.auditInserts++;
            const row = { id: `audit_${stats.auditInserts}`, ...state.payload };
            tables.admin_audit_logs.push(row);
            return { data: state.wantSingle ? { ...row } : [{ ...row }], error: null };
          }
        }

        if (state.op === 'update') {
          if (table === 'payment_fulfillment_locks') {
            const matched = [];
            for (const [k, row] of tables.payment_fulfillment_locks.entries()) {
              if (matchesFilters(row, state.filters)) {
                const updated = { ...row, ...state.payload };
                tables.payment_fulfillment_locks.set(k, updated);
                matched.push({ ...updated });
                if (state.payload.lease_expires_at && !state.payload.status) {
                  stats.leaseRenewals++;
                }
              }
            }
            return { data: matched, error: null };
          }

          if (table === 'profiles') {
            const matched = [];
            for (const [k, row] of tables.profiles.entries()) {
              if (matchesFilters(row, state.filters)) {
                stats.profileUpdates++;
                const updated = { ...row, ...state.payload };
                tables.profiles.set(k, updated);
                matched.push({ ...updated });
              }
            }
            return { data: matched, error: null };
          }
        }

        return { data: null, error: null };
      },
    };

    return builder;
  }

  return {
    from: createBuilder,
    tables,
    stats,
  };
}

/**
 * Stateful Stripe mock simulating exact Stripe behavior:
 * - Deleting a subscription item removes it; trying to update/delete a removed item throws
 *   StripeInvalidRequestError: "No subscription item with this ID (...) on the subscription."
 * - Updating metadata merges keys and removes keys set to "".
 */
function createMockStripe(initialSub, options = {}) {
  const sub = JSON.parse(JSON.stringify(initialSub));
  const calls = {
    retrieve: 0,
    update: [],
  };

  return {
    sub,
    calls,
    subscriptions: {
      async retrieve(id) {
        assert.strictEqual(id, sub.id);
        calls.retrieve++;
        if (options.retrieveDelayMs) {
          await new Promise((r) => setTimeout(r, options.retrieveDelayMs));
        }
        return JSON.parse(JSON.stringify(sub));
      },
      async update(id, payload, reqOpts = {}) {
        assert.strictEqual(id, sub.id);
        calls.update.push({
          payload: JSON.parse(JSON.stringify(payload)),
          idempotencyKey: reqOpts?.idempotencyKey || null,
        });
        if (options.onUpdate) {
          await options.onUpdate(calls.update.length, payload, reqOpts);
        }
        if (options.updateDelayMs) {
          await new Promise((r) => setTimeout(r, options.updateDelayMs));
        }
        if (Array.isArray(payload.items)) {
          for (const itemOp of payload.items) {
            if (itemOp.id) {
              const idx = sub.items.data.findIndex((i) => i.id === itemOp.id);
              if (idx === -1) {
                const err = new Error(
                  `No subscription item with this ID (${itemOp.id}) on the subscription.`
                );
                err.type = 'StripeInvalidRequestError';
                err.statusCode = 400;
                throw err;
              }
              if (itemOp.deleted) {
                sub.items.data.splice(idx, 1);
              } else {
                if (itemOp.price) {
                  const productByPrice = {
                    price_1UeAB4Aos5lVR1lRIcjoKwPk: 'prod_VQsOxbC7gZIKDp',
                    price_1UeAB4Aos5lVR1lRhSpvETYe: 'prod_VQsOxbC7gZIKDp',
                    price_1UeAB5Aos5lVR1lRw7B2SWwy: 'prod_VfVBg2vtnI2Fph',
                    price_1UeAB5Aos5lVR1lR54bOuyKO: 'prod_VfVBg2vtnI2Fph',
                    price_1UeAB5Aos5lVR1lRTcXWS5tU: 'prod_VfVB9671mAZ2qL',
                    price_1UeAB6Aos5lVR1lRtQgmjFWR: 'prod_VfVB9671mAZ2qL',
                  };
                  sub.items.data[idx].price = {
                    ...sub.items.data[idx].price,
                    id: itemOp.price,
                    product: productByPrice[itemOp.price] || sub.items.data[idx].price.product,
                  };
                }
                if (itemOp.quantity != null) {
                  sub.items.data[idx].quantity = itemOp.quantity;
                }
              }
            } else if (itemOp.price) {
              sub.items.data.push({
                id: `si_new_${sub.items.data.length + 1}`,
                price: { id: itemOp.price, recurring: { interval: 'year' } },
                quantity: itemOp.quantity || 1,
              });
            }
          }
        }
        if (payload.metadata) {
          for (const [k, v] of Object.entries(payload.metadata)) {
            if (v === '' || v === null) {
              delete sub.metadata[k];
            } else {
              sub.metadata[k] = String(v);
            }
          }
        }
        return JSON.parse(JSON.stringify(sub));
      },
    },
  };
}

function makeStarterPlusExtraSub() {
  return {
    id: 'sub_1UfQ5oAos5lVR1lR5DSLVYYT',
    status: 'active',
    metadata: {
      plan: 'starter',
      billingCycle: 'yearly',
      extraItems: '1',
      userId: 'user_test1',
    },
    items: {
      data: [
        {
          id: 'si_Vgnh7ahMw6wdhY',
          price: {
            id: 'price_1UeAB4Aos5lVR1lRhSpvETYe', // starter yearly
            product: 'prod_VQsOxbC7gZIKDp',
            unit_amount: 4900,
            recurring: { interval: 'year' },
          },
          quantity: 1,
          current_period_start: 1795551212,
          current_period_end: 1827087212,
        },
        {
          id: 'si_Vgnhv2IbfpTHBj',
          price: {
            id: 'price_1UeAB6Aos5lVR1lRnme8mIJY', // extra_items yearly
            product: 'prod_VfVBJHAJEi999G',
            unit_amount: 1000,
            recurring: { interval: 'year' },
          },
          quantity: 1,
        },
      ],
    },
  };
}

function makeUpgradePaymentIntent(id = 'pi_test_race_001') {
  return {
    id,
    status: 'succeeded',
    amount: 2108,
    amount_received: 2108,
    metadata: {
      orderType: 'existing_subscriber_additional_hardware',
      userId: 'user_test1',
      subscriptionId: 'sub_1UfQ5oAos5lVR1lR5DSLVYYT',
      targetTier: 'plus',
      targetLimit: '6',
      extraSlotsCount: '0',
      selectedOptionKey: 'upgrade_plus',
      itemsJson: JSON.stringify([
        { name: 'Smart Wristband — Orange', price: 5, quantity: 1, sku: 'wristband_orange', size: null },
      ]),
      hardwareTotalCents: '500',
      shippingCents: '590',
      shippingMethod: 'Standard Economy',
      taxCents: '30',
      prorationCents: '988',
      shippingAddressJson: JSON.stringify({
        name: 'John Doe',
        line1: '123 Security St',
        line2: '',
        city: 'Chantilly',
        state: 'VA',
        postal_code: '20152',
        country: 'US',
      }),
    },
  };
}

function makeProfile() {
  return {
    id: 'user_test1',
    name: 'Test One',
    email: 'test1@example.com',
    plan: 'starter',
    plan_status: 'active',
    tag_limit: 4,
    subscription_id: 'sub_1UfQ5oAos5lVR1lR5DSLVYYT',
  };
}

async function main() {
  console.log('\n🧪 Concurrent Fulfillment & Authoritative Capacity Regression Suite\n');
  await swc.loadBindings();

  const catalogMod = await loadEsm('src/lib/stripe-catalog.js', (id) => require(id));
  const orderItemsMod = await loadEsm('src/lib/order-items.js', (id) => require(id));
  const capacityMod = await loadEsm('src/lib/subscription-capacity.js', (id) => {
    if (id === './stripe-catalog.js') return catalogMod;
    return require(id);
  });
  const fulfillmentMod = await loadEsm('src/lib/existing-subscriber-fulfillment.js', (id) => {
    if (id === 'crypto') return crypto;
    if (id === 'stripe') return function FakeStripe() {};
    if (id === '@supabase/supabase-js') return { createClient: () => { throw new Error('use injected mock'); } };
    if (id === './stripe-catalog.js') return catalogMod;
    if (id === './order-items.js') return orderItemsMod;
    if (id === './subscription-capacity.js') return capacityMod;
    if (id === './email-service.js') return { sendNewOrderNotifications: async () => {} };
    return require(id);
  });

  const {
    fulfillExistingSubscriberOrder,
    waitForFulfillmentLock,
    claimFulfillmentLease,
    verifyAndRenewLease,
    buildSubscriptionUpdateIdempotencyKey,
  } = fulfillmentMod;

  const {
    resolveAuthoritativeSubscriptionCapacity,
    resolveAuthoritativeCapacityWithStripeLookup,
  } = capacityMod;

  // ── 1. Simultaneous webhook + frontend confirmation race ─────────
  await runTest('Simultaneous webhook & frontend confirm execute all mutations exactly once (zero stale item error)', async () => {
    const db = createMockSupabase({ profiles: [makeProfile()] });
    const stripe = createMockStripe(makeStarterPlusExtraSub(), {
      retrieveDelayMs: 25,
      updateDelayMs: 35,
    });
    const emailsSent = [];
    const sendNotifications = async (order, ctx) => {
      emailsSent.push({ orderId: order.id, orderNumber: order.order_number, ctx });
    };

    const pi = makeUpgradePaymentIntent('pi_race_simultaneous');
    const [resA, resB] = await Promise.all([
      fulfillExistingSubscriberOrder(pi, { stripeClient: stripe, supabaseClient: db, sendNotifications }),
      fulfillExistingSubscriberOrder(pi, { stripeClient: stripe, supabaseClient: db, sendNotifications }),
    ]);

    const statuses = [resA.status, resB.status].sort();
    assert.deepStrictEqual(statuses, ['completed', 'processing']);

    // Verify mutations executed EXACTLY ONCE
    assert.strictEqual(stripe.calls.update.length, 1, 'Stripe subscription update must run once');
    assert.strictEqual(db.stats.orderInserts, 1, 'Order must be inserted once');
    assert.strictEqual(emailsSent.length, 1, 'Notifications must be triggered once');
    assert.strictEqual(db.stats.auditInserts, 1, 'Audit log must be written once');

    // Verify stale extraItems metadata was cleared & Combo Plus capacity is exactly 6
    assert.strictEqual(stripe.sub.metadata.extraItems, undefined, 'Legacy extraItems must be removed');
    assert.strictEqual(stripe.sub.metadata.extraSlots, '0');
    assert.strictEqual(stripe.sub.items.data.length, 1);
    assert.strictEqual(stripe.sub.items.data[0].price.id, 'price_1UeAB5Aos5lVR1lR54bOuyKO');
    assert.strictEqual(db.tables.profiles.get('user_test1').plan, 'plus');
    assert.strictEqual(db.tables.profiles.get('user_test1').tag_limit, 6);

    // Waiting caller sees completed result cleanly
    const waited = await waitForFulfillmentLock(pi.id, { supabaseClient: db, maxWaitMs: 200, pollIntervalMs: 10 });
    assert.strictEqual(waited.state, 'completed');
    assert.strictEqual(waited.result.tagLimit, 6);
    assert.strictEqual(waited.result.plan, 'plus');
    assert.strictEqual(waited.result.itemsOrdered, 1);
    assert.ok(waited.result.orderNumber.startsWith('B2M-ORD-'));
  });

  // ── 2. Interrupted fulfillment recovery (failure after Stripe update) ──
  await runTest('Interrupted fulfillment after Stripe update marks lock failed and recovers safely without re-mutating Stripe', async () => {
    let failFirstOrderInsert = true;
    const db = createMockSupabase({
      profiles: [makeProfile()],
      hooks: {
        async onOrderInsert() {
          if (failFirstOrderInsert) {
            failFirstOrderInsert = false;
            return { code: '08006', message: 'Simulated transient DB outage' };
          }
          return null;
        },
      },
    });
    const stripe = createMockStripe(makeStarterPlusExtraSub());
    const emailsSent = [];
    const sendNotifications = async (order) => emailsSent.push(order.order_number);

    const pi = makeUpgradePaymentIntent('pi_recover_midway');

    // Attempt 1 fails during order insert (after Stripe update already succeeded)
    await assert.rejects(
      () => fulfillExistingSubscriberOrder(pi, { stripeClient: stripe, supabaseClient: db, sendNotifications }),
      /Simulated transient DB outage/
    );

    const failedLock = db.tables.payment_fulfillment_locks.get(pi.id);
    assert.strictEqual(failedLock.status, 'failed');
    assert.strictEqual(stripe.calls.update.length, 1);
    assert.strictEqual(db.stats.orderInserts, 0);
    assert.strictEqual(emailsSent.length, 0);

    // Attempt 2 recovers atomically, skips already-applied Stripe update, finishes order + emails
    const res2 = await fulfillExistingSubscriberOrder(pi, {
      stripeClient: stripe,
      supabaseClient: db,
      sendNotifications,
    });
    assert.strictEqual(res2.status, 'completed');
    assert.strictEqual(res2.tagLimit, 6);
    assert.strictEqual(stripe.calls.update.length, 1, 'Must not repeat Stripe update when already in target state');
    assert.strictEqual(db.stats.orderInserts, 1);
    assert.strictEqual(emailsSent.length, 1);
    assert.strictEqual(db.tables.payment_fulfillment_locks.get(pi.id).status, 'completed');
    assert.strictEqual(db.tables.payment_fulfillment_locks.get(pi.id).attempt_count, 2);
  });

  // ── 3. Interrupted recovery between order creation and email delivery ──
  await runTest('Interrupted fulfillment after order creation recovers email delivery without duplicating order', async () => {
    const db = createMockSupabase({ profiles: [makeProfile()] });
    const stripe = createMockStripe(makeStarterPlusExtraSub());
    let failFirstEmail = true;
    const emailsSent = [];
    const sendNotifications = async (order) => {
      if (failFirstEmail) {
        failFirstEmail = false;
        throw new Error('Simulated crash before email delivery');
      }
      emailsSent.push(order.order_number);
    };

    const pi = makeUpgradePaymentIntent('pi_recover_after_order');

    await assert.rejects(
      () => fulfillExistingSubscriberOrder(pi, { stripeClient: stripe, supabaseClient: db, sendNotifications }),
      /Simulated crash before email delivery/
    );
    assert.strictEqual(db.stats.orderInserts, 1);
    assert.strictEqual(emailsSent.length, 0);

    const res2 = await fulfillExistingSubscriberOrder(pi, {
      stripeClient: stripe,
      supabaseClient: db,
      sendNotifications,
    });
    assert.strictEqual(res2.status, 'completed');
    assert.strictEqual(db.stats.orderInserts, 1, 'Order must not be inserted twice');
    assert.strictEqual(emailsSent.length, 1, 'Emails must still be sent on recovery');
  });

  // ── 4. Lease expiry prevents two workers from running concurrently ──
  await runTest('Expired lease aborts stale worker before Stripe mutation when another worker reclaims lease', async () => {
    let now = 1_700_000_000_000;
    const nowFn = () => now;
    const db = createMockSupabase({ profiles: [makeProfile()] });
    const stripe = createMockStripe(makeStarterPlusExtraSub());
    const emailsSent = [];
    const sendNotifications = async (order) => emailsSent.push(order.order_number);

    const pi = makeUpgradePaymentIntent('pi_lease_expiry_guard');

    // Pause Worker 1 right after stripe.subscriptions.retrieve, advance clock past lease TTL,
    // let Worker 2 reclaim and finish, then let Worker 1 resume and hit verifyAndRenewLease.
    let worker1PausedResolve;
    let worker1ResumeResolve;
    const worker1Paused = new Promise((r) => (worker1PausedResolve = r));
    const worker1Resume = new Promise((r) => (worker1ResumeResolve = r));
    let retrieveCalls = 0;
    const origRetrieve = stripe.subscriptions.retrieve.bind(stripe.subscriptions);
    stripe.subscriptions.retrieve = async (id) => {
      retrieveCalls++;
      const res = await origRetrieve(id);
      if (retrieveCalls === 1) {
        worker1PausedResolve();
        await worker1Resume;
      }
      return res;
    };

    const worker1Promise = fulfillExistingSubscriberOrder(pi, {
      stripeClient: stripe,
      supabaseClient: db,
      sendNotifications,
      leaseTtlMs: 1000,
      nowFn,
    });

    await worker1Paused;
    // Advance clock past Worker 1's 1000ms lease
    now += 2500;

    // Worker 2 reclaims the expired lease and completes fulfillment
    const worker2Result = await fulfillExistingSubscriberOrder(pi, {
      stripeClient: stripe,
      supabaseClient: db,
      sendNotifications,
      leaseTtlMs: 5000,
      nowFn,
    });
    assert.strictEqual(worker2Result.status, 'completed');
    assert.strictEqual(stripe.calls.update.length, 1);

    // Now release Worker 1 — verifyAndRenewLease MUST reject before Stripe update!
    worker1ResumeResolve();
    const worker1Result = await worker1Promise;
    assert.strictEqual(worker1Result.status, 'completed');
    assert.strictEqual(worker1Result.duplicate, true);
    assert.strictEqual(stripe.calls.update.length, 1, 'Stale Worker 1 must NOT mutate Stripe');
    assert.strictEqual(db.stats.orderInserts, 1, 'Stale Worker 1 must NOT insert duplicate order');
    assert.strictEqual(emailsSent.length, 1, 'Stale Worker 1 must NOT duplicate emails');
    assert.strictEqual(db.tables.payment_fulfillment_locks.get(pi.id).status, 'completed');
  });

  // ── 5. Active lease renewal prevents premature takeover ──────────
  await runTest('Active lease renewal extends lease_expires_at and blocks premature takeover', async () => {
    let now = 1_700_000_000_000;
    const nowFn = () => now;
    const db = createMockSupabase();
    const pi = makeUpgradePaymentIntent('pi_lease_renewal');

    const claim1 = await claimFulfillmentLease(db, pi, { leaseTtlMs: 5000, nowFn });
    assert.strictEqual(claim1.state, 'claimed');

    // Advance 3s and renew lease (extends expiry from +5s to +8s)
    now += 3000;
    const renewed = await verifyAndRenewLease(db, pi.id, claim1.leaseToken, { leaseTtlMs: 5000, nowFn });
    assert.strictEqual(new Date(renewed.lease_expires_at).getTime(), 1_700_000_008_000);

    // At +6s (past original +5s, before renewed +8s), Worker 2 must NOT steal lease
    now += 3000;
    const claim2 = await claimFulfillmentLease(db, pi, { leaseTtlMs: 5000, nowFn });
    assert.strictEqual(claim2.state, 'processing', 'Renewed lease must block takeover');
  });

  // ── 6. Stable Stripe idempotency keys across retries ─────────────
  await runTest('Stripe idempotency key remains identical across retries of the same logical mutation', async () => {
    let failFirstStripeUpdate = true;
    const db = createMockSupabase({ profiles: [makeProfile()] });
    const stripe = createMockStripe(makeStarterPlusExtraSub(), {
      async onUpdate() {
        if (failFirstStripeUpdate) {
          failFirstStripeUpdate = false;
          throw new Error('Simulated Stripe 502 transport failure');
        }
      },
    });
    const sendNotifications = async () => {};
    const pi = makeUpgradePaymentIntent('pi_stable_idemp_key');

    await assert.rejects(
      () => fulfillExistingSubscriberOrder(pi, { stripeClient: stripe, supabaseClient: db, sendNotifications }),
      /Simulated Stripe 502/
    );

    const res2 = await fulfillExistingSubscriberOrder(pi, {
      stripeClient: stripe,
      supabaseClient: db,
      sendNotifications,
    });
    assert.strictEqual(res2.status, 'completed');
    assert.strictEqual(stripe.calls.update.length, 2);
    assert.ok(stripe.calls.update[0].idempotencyKey, 'Idempotency key must be set');
    assert.strictEqual(
      stripe.calls.update[0].idempotencyKey,
      stripe.calls.update[1].idempotencyKey,
      'Retry of same logical mutation must reuse exact same Stripe idempotency key'
    );
    assert.strictEqual(
      stripe.calls.update[0].idempotencyKey,
      buildSubscriptionUpdateIdempotencyKey({
        paymentIntentId: pi.id,
        subscriptionId: 'sub_1UfQ5oAos5lVR1lR5DSLVYYT',
        targetTier: 'plus',
        targetExtraSlots: 0,
        hasItemMutations: true,
      })
    );
  });

  // ── 7. Duplicate event delivery (post-lock & historical audit log) ──
  await runTest('Duplicate delivery after completion and for pre-migration audit-logged PI performs zero mutations', async () => {
    const db = createMockSupabase({ profiles: [makeProfile()] });
    const stripe = createMockStripe(makeStarterPlusExtraSub());
    const emailsSent = [];
    const sendNotifications = async (order) => emailsSent.push(order.order_number);
    const pi = makeUpgradePaymentIntent('pi_duplicate_check');

    const first = await fulfillExistingSubscriberOrder(pi, {
      stripeClient: stripe,
      supabaseClient: db,
      sendNotifications,
    });
    assert.strictEqual(first.status, 'completed');
    assert.strictEqual(first.duplicate, false);

    // Second delivery hits completed lock
    const dup = await fulfillExistingSubscriberOrder(pi, {
      stripeClient: stripe,
      supabaseClient: db,
      sendNotifications,
    });
    assert.strictEqual(dup.status, 'completed');
    assert.strictEqual(dup.duplicate, true);
    assert.strictEqual(stripe.calls.update.length, 1);
    assert.strictEqual(db.stats.orderInserts, 1);
    assert.strictEqual(emailsSent.length, 1);

    // Pre-migration historical PI with audit log but no lock row
    const piLegacy = makeUpgradePaymentIntent('pi_legacy_already_done');
    const dbLegacy = createMockSupabase({
      profiles: [makeProfile()],
      admin_audit_logs: [
        {
          id: 'legacy_audit_1',
          action: 'EXISTING_SUBSCRIBER_HARDWARE_PURCHASE',
          metadata: { paymentIntentId: piLegacy.id, targetTier: 'plus', targetLimit: 6, itemsCount: 1 },
        },
      ],
      orders: [
        { id: 'ord_legacy', order_number: 'B2M-ORD-516118', stripe_payment_id: piLegacy.id },
      ],
    });
    const stripeLegacy = createMockStripe(makeStarterPlusExtraSub());
    const legacyEmails = [];

    const legacyRes = await fulfillExistingSubscriberOrder(piLegacy, {
      stripeClient: stripeLegacy,
      supabaseClient: dbLegacy,
      sendNotifications: async () => legacyEmails.push(true),
    });
    assert.strictEqual(legacyRes.status, 'completed');
    assert.strictEqual(legacyRes.duplicate, true);
    assert.strictEqual(legacyRes.orderNumber, 'B2M-ORD-516118');
    assert.strictEqual(stripeLegacy.calls.update.length, 0, 'Zero Stripe updates for historical PI');
    assert.strictEqual(dbLegacy.stats.profileUpdates, 0, 'Zero profile updates for historical PI');
    assert.strictEqual(dbLegacy.stats.orderInserts, 0, 'Zero order inserts for historical PI');
    assert.strictEqual(legacyEmails.length, 0, 'Zero emails for historical PI');
  });

  // ── 8. Authoritative subscription capacity reconciliation ──────────
  await runTest('Combo Plus with stale metadata extraItems="1" resolves to exact 6 slots (never 7)', async () => {
    const subComboPlusStaleMeta = {
      id: 'sub_test_combo_plus',
      status: 'active',
      metadata: { plan: 'plus', extraItems: '1', extraSlots: '0' },
      items: {
        data: [
          {
            id: 'si_1',
            price: { id: 'price_1UeAB5Aos5lVR1lR54bOuyKO', recurring: { interval: 'year' } },
            quantity: 1,
          },
        ],
      },
    };

    const cap = resolveAuthoritativeSubscriptionCapacity(subComboPlusStaleMeta);
    assert.strictEqual(cap.resolved, true);
    assert.strictEqual(cap.source, 'stripe_items');
    assert.strictEqual(cap.plan, 'plus');
    assert.strictEqual(cap.baseLimit, 6);
    assert.strictEqual(cap.extraSlots, 0);
    assert.strictEqual(cap.totalCapacity, 6);
  });

  await runTest('All plan tiers and extra-slot quantities reconcile accurately from Stripe items', async () => {
    const cases = [
      {
        name: 'Starter Yearly + 0 extra = 3',
        items: [{ price: { id: 'price_1UeAB4Aos5lVR1lRhSpvETYe', recurring: { interval: 'year' } }, quantity: 1 }],
        expected: { plan: 'starter', baseLimit: 3, extraSlots: 0, totalCapacity: 3 },
      },
      {
        name: 'Starter Yearly + 1 extra = 4',
        items: [
          { price: { id: 'price_1UeAB4Aos5lVR1lRhSpvETYe', recurring: { interval: 'year' } }, quantity: 1 },
          { price: { id: 'price_1UeAB6Aos5lVR1lRnme8mIJY', recurring: { interval: 'year' } }, quantity: 1 },
        ],
        expected: { plan: 'starter', baseLimit: 3, extraSlots: 1, totalCapacity: 4 },
      },
      {
        name: 'Starter Monthly + 2 extra = 5',
        items: [
          { price: { id: 'price_1UeAB4Aos5lVR1lRIcjoKwPk', recurring: { interval: 'month' } }, quantity: 1 },
          { price: { id: 'price_1UeAB6Aos5lVR1lRyEXRZclz', recurring: { interval: 'month' } }, quantity: 2 },
        ],
        expected: { plan: 'starter', baseLimit: 3, extraSlots: 2, totalCapacity: 5 },
      },
      {
        name: 'Combo Plus Yearly + 2 extra = 8',
        items: [
          { price: { id: 'price_1UeAB5Aos5lVR1lR54bOuyKO', recurring: { interval: 'year' } }, quantity: 1 },
          { price: { id: 'price_1UeAB6Aos5lVR1lRnme8mIJY', recurring: { interval: 'year' } }, quantity: 2 },
        ],
        expected: { plan: 'plus', baseLimit: 6, extraSlots: 2, totalCapacity: 8 },
      },
      {
        name: 'Elite 12 Monthly + 0 extra = 12',
        items: [{ price: { id: 'price_1UeAB5Aos5lVR1lRTcXWS5tU', recurring: { interval: 'month' } }, quantity: 1 }],
        expected: { plan: 'elite', baseLimit: 12, extraSlots: 0, totalCapacity: 12 },
      },
    ];

    for (const c of cases) {
      const cap = resolveAuthoritativeSubscriptionCapacity({ id: 'sub_x', items: { data: c.items }, metadata: { extraItems: '99' } });
      assert.strictEqual(cap.resolved, true, c.name);
      assert.strictEqual(cap.plan, c.expected.plan, c.name);
      assert.strictEqual(cap.baseLimit, c.expected.baseLimit, c.name);
      assert.strictEqual(cap.extraSlots, c.expected.extraSlots, c.name);
      assert.strictEqual(cap.totalCapacity, c.expected.totalCapacity, c.name);
    }
  });

  await runTest('Missing items in webhook triggers live Stripe lookup; unresolved items never overwrite capacity from stale metadata', async () => {
    let lookupCount = 0;
    const stripeLookupMock = {
      subscriptions: {
        async retrieve(id) {
          lookupCount++;
          if (id === 'sub_needs_lookup') {
            return {
              id,
              status: 'active',
              metadata: { plan: 'plus', extraItems: '1' },
              items: {
                data: [
                  { price: { id: 'price_1UeAB5Aos5lVR1lR54bOuyKO', recurring: { interval: 'year' } }, quantity: 1 },
                ],
              },
            };
          }
          // Unknown price ID — cannot be authoritatively resolved
          return {
            id,
            status: 'active',
            metadata: { plan: 'plus', extraItems: '99' },
            items: { data: [{ price: { id: 'price_unknown_custom' }, quantity: 1 }] },
          };
        },
      },
    };

    const res1 = await resolveAuthoritativeCapacityWithStripeLookup(
      { id: 'sub_needs_lookup', metadata: { plan: 'plus', extraItems: '1' }, items: { data: [] } },
      stripeLookupMock
    );
    assert.strictEqual(lookupCount, 1);
    assert.strictEqual(res1.capacity.resolved, true);
    assert.strictEqual(res1.capacity.totalCapacity, 6);

    const res2 = await resolveAuthoritativeCapacityWithStripeLookup(
      { id: 'sub_unrecognized', metadata: { plan: 'plus', extraItems: '99' }, items: { data: [] } },
      stripeLookupMock
    );
    assert.strictEqual(lookupCount, 2);
    assert.strictEqual(res2.capacity.resolved, false, 'Must refuse to fabricate capacity from stale metadata');
    assert.strictEqual(res2.capacity.totalCapacity, null);
  });

  // ── 9. Behavioral route tests (confirm/route.js & webhooks/stripe/route.js) ──
  await runTest('POST /confirm returns HTTP 202 while active lease is held, and GET /confirm recovers completed/processing status', async () => {
    const pi = makeUpgradePaymentIntent('pi_confirm_http_202');
    const db = createMockSupabase({
      profiles: [makeProfile()],
      locks: [
        {
          payment_intent_id: pi.id,
          user_id: 'user_test1',
          subscription_id: 'sub_1UfQ5oAos5lVR1lR5DSLVYYT',
          status: 'processing',
          lease_token: 'other-worker-token',
          lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
          attempt_count: 1,
        },
      ],
    });
    const fakeStripe = {
      paymentIntents: { retrieve: async () => pi },
    };

    const confirmRoute = await loadEsm('src/app/api/checkout/existing-subscriber/confirm/route.js', (id) => {
      if (id === 'stripe') return function () { return fakeStripe; };
      if (id === '@/lib/supabase/server') {
        return {
          createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'user_test1' } } }) } }),
          createAdminClient: () => db,
        };
      }
      if (id === '@/lib/existing-subscriber-fulfillment') {
        return {
          fulfillExistingSubscriberOrder: (p) =>
            fulfillmentMod.fulfillExistingSubscriberOrder(p, { stripeClient: fakeStripe, supabaseClient: db }),
          getFulfillmentLock: (piId) => fulfillmentMod.getFulfillmentLock(piId, { supabaseClient: db }),
          waitForFulfillmentLock: (piId) =>
            fulfillmentMod.waitForFulfillmentLock(piId, { supabaseClient: db, maxWaitMs: 60, pollIntervalMs: 20 }),
        };
      }
      return require(id);
    }, { STRIPE_SECRET_KEY: 'sk_test_mock' });

    // POST returns 202 (NOT 500) while webhook worker holds lease
    const postRes = await confirmRoute.POST({
      json: async () => ({ paymentIntentId: pi.id }),
      headers: { get: () => null },
    });
    assert.strictEqual(postRes.status, 202);
    assert.strictEqual(postRes.body.status, 'processing');

    // GET recovers processing status
    const getProcRes = await confirmRoute.GET({
      url: `http://localhost:3000/api/checkout/existing-subscriber/confirm?paymentIntentId=${pi.id}`,
      headers: { get: () => null },
    });
    assert.strictEqual(getProcRes.status, 200);
    assert.strictEqual(getProcRes.body.paymentStatus, 'succeeded');
    assert.strictEqual(getProcRes.body.fulfillmentStatus, 'processing');

    // Simulate webhook finishing the lock
    db.tables.payment_fulfillment_locks.set(pi.id, {
      ...db.tables.payment_fulfillment_locks.get(pi.id),
      status: 'completed',
      result_json: { plan: 'plus', tagLimit: 6, itemsOrdered: 1, orderNumber: 'B2M-ORD-123456' },
    });

    // POST now returns 200 completed without any duplicate mutation
    const postDoneRes = await confirmRoute.POST({
      json: async () => ({ paymentIntentId: pi.id }),
      headers: { get: () => null },
    });
    assert.strictEqual(postDoneRes.status, 200);
    assert.strictEqual(postDoneRes.body.status, 'completed');
    assert.strictEqual(postDoneRes.body.result.tagLimit, 6);
    assert.strictEqual(postDoneRes.body.result.orderNumber, 'B2M-ORD-123456');

    // GET recovers completed status for page refresh / redirect
    const getDoneRes = await confirmRoute.GET({
      url: `http://localhost:3000/api/checkout/existing-subscriber/confirm?paymentIntentId=${pi.id}`,
      headers: { get: () => null },
    });
    assert.strictEqual(getDoneRes.status, 200);
    assert.strictEqual(getDoneRes.body.fulfillmentStatus, 'completed');
    assert.strictEqual(getDoneRes.body.result.tagLimit, 6);
  });

  await runTest('Webhook customer.subscription.updated reconciles Combo Plus to 6 despite stale extraItems="1" and preserves capacity if items unresolved', async () => {
    const db = createMockSupabase({
      profiles: [{ ...makeProfile(), plan: 'plus', tag_limit: 7 }],
    });

    const liveSubComboPlus = {
      id: 'sub_1UfQ5oAos5lVR1lR5DSLVYYT',
      customer: 'cus_VglfpbW4pmBwBa',
      status: 'active',
      cancel_at_period_end: false,
      metadata: { plan: 'plus', extraItems: '1', extraSlots: '0', userId: 'user_test1' },
      items: {
        data: [
          {
            id: 'si_Vgnh7ahMw6wdhY',
            price: { id: 'price_1UeAB5Aos5lVR1lR54bOuyKO', unit_amount: 6900, recurring: { interval: 'year' } },
            quantity: 1,
          },
        ],
      },
    };

    const liveSubUnrecognized = {
      id: 'sub_unknown_items',
      customer: 'cus_VglfpbW4pmBwBa',
      status: 'active',
      cancel_at_period_end: false,
      metadata: { plan: 'elite', extraItems: '9', userId: 'user_test1' },
      items: { data: [{ id: 'si_custom', price: { id: 'price_unrecognized' }, quantity: 1 }] },
    };

    const webhookStripeMock = {
      webhooks: { constructEvent: (raw) => JSON.parse(raw) },
      subscriptions: {
        retrieve: async (id) => (id === liveSubComboPlus.id ? liveSubComboPlus : liveSubUnrecognized),
      },
    };

    const webhookRoute = await loadEsm('src/app/api/webhooks/stripe/route.js', (id) => {
      if (id === 'stripe') return function () { return webhookStripeMock; };
      if (id === '@easypost/api') return function () {};
      if (id === '@/lib/supabase/server') return { createAdminClient: () => db };
      if (id === '@/lib/stripe-catalog') return catalogMod;
      if (id === '@/lib/subscription-capacity') return capacityMod;
      if (id === '@/lib/subscription-recommendation') return { TIERS: { starter: { baseLimit: 3 }, plus: { baseLimit: 6 }, elite: { baseLimit: 12 } } };
      if (id === '@/lib/existing-subscriber-fulfillment') return fulfillmentMod;
      if (id === '@/lib/order-items') return orderItemsMod;
      if (id === '@/lib/email-service') return { sendNewOrderNotifications: async () => {} };
      if (id === '@/lib/alerts') return { sendAdminSMS: async () => {} };
      return require(id);
    }, { STRIPE_SECRET_KEY: 'sk_test_mock', STRIPE_WEBHOOK_SECRET: 'whsec_test' });

    // Event 1: Combo Plus with stale extraItems="1" MUST reconcile tag_limit from 7 -> 6
    const res1 = await webhookRoute.POST({
      text: async () => JSON.stringify({ type: 'customer.subscription.updated', data: { object: liveSubComboPlus } }),
      headers: { get: () => 't=1,v1=sig' },
    });
    assert.strictEqual(res1.status, 200);
    assert.strictEqual(db.tables.profiles.get('user_test1').plan, 'plus');
    assert.strictEqual(db.tables.profiles.get('user_test1').tag_limit, 6);

    // Event 2: Unrecognized items with stale metadata MUST NOT overwrite tag_limit (stays 6, NOT 21)
    const res2 = await webhookRoute.POST({
      text: async () => JSON.stringify({ type: 'customer.subscription.updated', data: { object: liveSubUnrecognized } }),
      headers: { get: () => 't=1,v1=sig' },
    });
    assert.strictEqual(res2.status, 200);
    assert.strictEqual(db.tables.profiles.get('user_test1').tag_limit, 6, 'Unresolved Stripe items must NOT overwrite capacity with stale metadata');
  });

  // ── 10. Static safeguard verification across routes, UI, and SQL ──
  await runTest('Webhook route, confirm route, PaymentStage, order page & migration enforce all required safeguards', async () => {
    const webhookSrc = fs.readFileSync(path.join(ROOT, 'src/app/api/webhooks/stripe/route.js'), 'utf8');
    assert.ok(
      webhookSrc.includes('resolveAuthoritativeCapacityWithStripeLookup'),
      'Webhook must use resolveAuthoritativeCapacityWithStripeLookup'
    );
    assert.ok(
      !webhookSrc.includes("metadata.extraItems"),
      'Webhook must no longer read stale metadata.extraItems to compute capacity'
    );
    assert.ok(
      webhookSrc.includes('waitForFulfillmentLock'),
      'Webhook must coordinate with active fulfillment lease'
    );

    const confirmSrc = fs.readFileSync(
      path.join(ROOT, 'src/app/api/checkout/existing-subscriber/confirm/route.js'),
      'utf8'
    );
    assert.ok(confirmSrc.includes('export async function GET'), 'Confirm route must expose GET for refresh/redirect recovery');
    assert.ok(confirmSrc.includes('status: 202'), 'Confirm route must return HTTP 202 when still processing');

    const paymentStageSrc = fs.readFileSync(
      path.join(ROOT, 'src/app/components/PaymentStage.js'),
      'utf8'
    );
    assert.ok(paymentStageSrc.includes('paymentLockedRef'), 'PaymentStage must prevent accidental double submit after success');
    assert.ok(paymentStageSrc.includes('submittingRef.current = false'), 'PaymentStage must unlock after recoverable card decline');

    const orderPageSrc = fs.readFileSync(
      path.join(ROOT, 'src/app/dashboard/order/page.js'),
      'utf8'
    );
    assert.ok(orderPageSrc.includes('sessionStorage'), 'Order page must persist pending PaymentIntent across refreshes');
    assert.ok(orderPageSrc.includes("urlParams.get('payment_intent')"), 'Order page must recover Stripe payment_intent redirect');
    assert.ok(orderPageSrc.includes('confirmRes.status === 202'), 'Order page must handle HTTP 202 processing state via polling');
    assert.ok(orderPageSrc.includes('Check Order Status'), 'Order page must offer status check without re-enabling payment after charge');

    const migrationSql = fs.readFileSync(
      path.join(ROOT, 'supabase/migration_payment_fulfillment_locks.sql'),
      'utf8'
    );
    assert.ok(migrationSql.includes('payment_intent_id TEXT PRIMARY KEY'));
    assert.ok(migrationSql.includes("CHECK (status IN ('processing', 'completed', 'failed'))"));
    assert.ok(migrationSql.includes('lease_token UUID NOT NULL'));
    assert.ok(migrationSql.includes('lease_expires_at TIMESTAMPTZ NOT NULL'));
    assert.ok(migrationSql.includes('ENABLE ROW LEVEL SECURITY'));
  });

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
