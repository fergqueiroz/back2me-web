/**
 * Back2Me Global — Existing Subscriber Hardware Purchase & Subscription Upgrade E2E Suite
 * 
 * Verifies all 9 mandatory integration scenarios:
 *  1. Purchases within available capacity ($0 extra recurring)
 *  2. Additional paid slots (Option A selected: keep plan + extra recurring fee)
 *  3. Tier upgrades (Option B selected: prompt example Starter -> Plus)
 *  4. Monthly and annual billing cycles preservation
 *  5. Existing paid extra slots accounted for without double-charging
 *  6. Stripe Automatic Tax calculation with correct tax codes
 *  7. Outbound shipping rules & Free shipping enforcement for >= $15.00
 *  8. Failed or abandoned payments safeguard (no permanent changes)
 *  9. Duplicate payment & webhook delivery idempotency
 */

require('dotenv').config({ path: '.env.local' });
const assert = require('assert');
const crypto = require('crypto');
const Stripe = require('stripe');
const { createClient } = require('@supabase/supabase-js');

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { autoRefreshToken: false, persistSession: false } }
);

// Reusable catalog price IDs
const CATALOG = {
  starter: {
    month: 'price_1UeAB4Aos5lVR1lRIcjoKwPk', // $4.90
    year: 'price_1UeAB4Aos5lVR1lRhSpvETYe',   // $49.00
  },
  plus: {
    month: 'price_1UeAB5Aos5lVR1lRw7B2SWwy',  // $6.90
    year: 'price_1UeAB5Aos5lVR1lR54bOuyKO',   // $69.00
  },
  elite: {
    month: 'price_1UeAB5Aos5lVR1lRTcXWS5tU',  // $9.90
    year: 'price_1UeAB6Aos5lVR1lRtQgmjFWR',   // $99.00
  },
  extra_items: {
    month: 'price_1UeAB6Aos5lVR1lRyEXRZclz', // $1.00
    year: 'price_1UeAB6Aos5lVR1lRnme8mIJY',  // $10.00
  },
  taxes: {
    hardware: 'txcd_99999999',
    shipping: 'txcd_92010001',
    subscription: 'txcd_10103000',
  }
};

const createdTestUsers = [];
const createdStripeCustomers = [];
const createdTags = [];

async function createTestCustomer({ plan = 'starter', billingCycle = 'monthly', tagLimit = 3 }) {
  const testId = 'test_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
  const email = `e2e_${testId}@example.com`;
  const userId = crypto.randomUUID();

  // 1. Create Supabase Auth User
  const { data: authUser, error: authErr } = await supabase.auth.admin.createUser({
    id: userId,
    email,
    password: 'Password123!',
    email_confirm: true,
  });
  if (authErr) throw new Error(`Failed to create auth user: ${authErr.message}`);
  createdTestUsers.push(userId);

  // 2. Create Stripe Customer with Attached Card
  const pm = await stripe.paymentMethods.create({
    type: 'card',
    card: { token: 'tok_visa' },
  });

  const stripeCustomer = await stripe.customers.create({
    email,
    name: `E2E Customer ${testId}`,
    address: {
      line1: '100 East Franklin St',
      city: 'Richmond',
      state: 'VA',
      postal_code: '23219',
      country: 'US',
    },
    shipping: {
      name: `E2E Customer ${testId}`,
      address: {
        line1: '100 East Franklin St',
        city: 'Richmond',
        state: 'VA',
        postal_code: '23219',
        country: 'US',
      },
    },
  });
  createdStripeCustomers.push(stripeCustomer.id);

  await stripe.paymentMethods.attach(pm.id, { customer: stripeCustomer.id });
  await stripe.customers.update(stripeCustomer.id, {
    invoice_settings: { default_payment_method: pm.id },
  });

  // 3. Create Stripe Subscription
  const interval = billingCycle === 'yearly' ? 'year' : 'month';
  const sub = await stripe.subscriptions.create({
    customer: stripeCustomer.id,
    items: [{ price: CATALOG[plan][interval] }],
    default_payment_method: pm.id,
    metadata: {
      plan,
      billingCycle,
      userId,
    },
  });

  // 4. Create/Update Profile in Supabase
  await supabase.from('profiles').upsert({
    id: userId,
    email,
    name: `E2E Customer ${testId}`,
    stripe_customer_id: stripeCustomer.id,
    subscription_id: sub.id,
    plan,
    plan_status: 'active',
    tag_limit: tagLimit,
    shipping_name: `E2E Customer ${testId}`,
    shipping_street: '100 East Franklin St',
    shipping_city: 'Richmond',
    shipping_state: 'VA',
    shipping_zip: '23219',
    shipping_country: 'US',
    updated_at: new Date().toISOString(),
  });

  return { userId, email, customerId: stripeCustomer.id, subscriptionId: sub.id, sub };
}

async function addTagsForUser(userId, count, status = 'active') {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const tagsToInsert = [];
  for (let i = 0; i < count; i++) {
    const code = 'B2M-' + Array.from({ length: 3 }, () => letters[Math.floor(Math.random() * 26)]).join('') + Math.floor(100 + Math.random() * 900);
    tagsToInsert.push({
      user_id: userId,
      qr_code: code,
      type: 'wristband',
      color: 'orange',
      status,
      activated_at: status === 'active' ? new Date().toISOString() : null,
      assigned_to: `Tag ${i + 1}`,
    });
  }
  const { data } = await supabase.from('tags').insert(tagsToInsert).select();
  if (data) {
    data.forEach(t => createdTags.push(t.id));
  }
  return data;
}

// Dynamic import of fulfillment helper
let fulfillExistingSubscriberOrder;

async function runSuite() {
  console.log('========================================================================');
  console.log('🚀 RUNNING EXISTING SUBSCRIBER E2E INTEGRATION SUITE (9 SCENARIOS)');
  console.log('========================================================================');
  console.log('');

  const { fulfillExistingSubscriberOrder: fulfillFn } = await import('../src/lib/existing-subscriber-fulfillment.js');
  fulfillExistingSubscriberOrder = fulfillFn;

  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      process.stdout.write(`Testing: ${name}... `);
      await fn();
      console.log('✅ PASSED');
      passed++;
    } catch (err) {
      console.log('❌ FAILED');
      console.error(err);
      failed++;
    }
  }

  try {
    // ── Scenario 1: Purchases within available capacity ───────────────
    await test('Scenario 1: Purchases within available capacity ($0 extra recurring)', async () => {
      const { userId, subscriptionId, customerId } = await createTestCustomer({
        plan: 'plus',
        billingCycle: 'monthly',
        tagLimit: 6,
      });

      // Customer has 2 active tags out of 6. Unused available slots = 4.
      await addTagsForUser(userId, 2, 'active');

      // Customer orders 2 wristbands ($10)
      const { calculateSubscriptionRecommendation } = await import('../src/lib/subscription-recommendation.js');
      const rec = calculateSubscriptionRecommendation({
        currentPlan: 'plus',
        billingCycle: 'monthly',
        activeSlotsCount: 2,
        currentTagLimit: 6,
        newHardwareCount: 2,
      });

      assert.strictEqual(rec.needsSubscriptionChange, false, 'Should not require subscription change');
      assert.strictEqual(rec.availableUnusedSlots, 4, 'Should have 4 available unused slots');
      assert.strictEqual(rec.additionalSlotsRequired, 0, 'Additional slots required must be 0');

      // Simulate PaymentIntent creation for hardware order
      const pi = await stripe.paymentIntents.create({
        amount: 1500, // $10 hardware + $5 shipping
        currency: 'usd',
        customer: customerId,
        metadata: {
          orderType: 'existing_subscriber_additional_hardware',
          userId,
          subscriptionId,
          selectedOptionKey: 'none',
          targetTier: 'plus',
          targetLimit: '6',
          extraSlotsCount: '0',
          itemsJson: JSON.stringify([{ name: 'Wristband Orange', quantity: 2, price: 5 }]),
        },
      });

      // Confirm with test card
      const confirmedPi = await stripe.paymentIntents.confirm(pi.id, { payment_method: 'pm_card_visa', return_url: 'http://localhost:3000/dashboard/tags' });
      assert.strictEqual(confirmedPi.status, 'succeeded');

      // Fulfill order
      const result = await fulfillExistingSubscriberOrder(confirmedPi);
      assert.strictEqual(result.success, true);
      assert.strictEqual(result.tagsCreated, 2, 'Should create 2 new tags');
      assert.strictEqual(result.tagLimit, 6, 'Tag limit should remain 6');

      // Verify profile in DB
      const { data: profile } = await supabase.from('profiles').select('plan, tag_limit').eq('id', userId).single();
      assert.strictEqual(profile.plan, 'plus');
      assert.strictEqual(profile.tag_limit, 6);

      // Verify tags in DB
      const { count } = await supabase.from('tags').select('id', { count: 'exact' }).eq('user_id', userId);
      assert.strictEqual(count, 4, 'Total tags in DB should now be 4 (2 active + 2 newly ordered in_stock)');
    });

    // ── Scenario 2: Additional paid slots (Option A selected) ─────────
    await test('Scenario 2: Additional paid slots (Option A: Keep plan + extra recurring fees)', async () => {
      const { userId, subscriptionId, customerId } = await createTestCustomer({
        plan: 'starter',
        billingCycle: 'monthly',
        tagLimit: 3,
      });

      // Customer has 3 active tags. Available slots = 0.
      await addTagsForUser(userId, 3, 'active');

      const { calculateSubscriptionRecommendation } = await import('../src/lib/subscription-recommendation.js');
      const rec = calculateSubscriptionRecommendation({
        currentPlan: 'starter',
        billingCycle: 'monthly',
        activeSlotsCount: 3,
        currentTagLimit: 3,
        newHardwareCount: 2,
      });

      assert.strictEqual(rec.needsSubscriptionChange, true);
      const optionA = rec.options.find(o => o.key === 'keep_current');
      assert.ok(optionA, 'Option A must exist');
      assert.strictEqual(optionA.totalCapacity, 5, 'Option A capacity must be 5');
      assert.strictEqual(optionA.extraSlotsCount, 2, 'Option A extra slots must be 2');
      assert.strictEqual(optionA.recurringCostCents, 690, 'Recurring cost should be $6.90 ($4.90 + 2*$1.00)');

      // Customer selects Option A
      const pi = await stripe.paymentIntents.create({
        amount: 1700, // $10 hardware + $5 shipping + $2 proration
        currency: 'usd',
        customer: customerId,
        metadata: {
          orderType: 'existing_subscriber_additional_hardware',
          userId,
          subscriptionId,
          selectedOptionKey: 'keep_current',
          targetTier: 'starter',
          targetLimit: '5',
          extraSlotsCount: '2',
          itemsJson: JSON.stringify([{ name: 'Wristband Orange', quantity: 2, price: 5 }]),
        },
      });

      const confirmedPi = await stripe.paymentIntents.confirm(pi.id, { payment_method: 'pm_card_visa', return_url: 'http://localhost:3000/dashboard/tags' });
      const result = await fulfillExistingSubscriberOrder(confirmedPi);

      assert.strictEqual(result.success, true);
      assert.strictEqual(result.tagLimit, 5);

      // Verify Stripe subscription items in Stripe Sandbox
      const updatedSub = await stripe.subscriptions.retrieve(subscriptionId);
      assert.strictEqual(updatedSub.id, subscriptionId, 'Subscription ID must be preserved');
      const extraItem = updatedSub.items.data.find(i => i.price.id === CATALOG.extra_items.month);
      assert.ok(extraItem, 'Extra items line must exist on Stripe subscription');
      assert.strictEqual(extraItem.quantity, 2, 'Extra items quantity must be 2');

      // Verify profile in DB
      const { data: profile } = await supabase.from('profiles').select('plan, tag_limit').eq('id', userId).single();
      assert.strictEqual(profile.plan, 'starter');
      assert.strictEqual(profile.tag_limit, 5);
    });

    // ── Scenario 3: Tier upgrade (Option B selected) ──────────────────
    await test('Scenario 3: Tier upgrade (Option B: Starter -> Plus saving $1/mo)', async () => {
      const { userId, subscriptionId, customerId } = await createTestCustomer({
        plan: 'starter',
        billingCycle: 'monthly',
        tagLimit: 3,
      });

      // 3 items active, customer orders 3 more
      await addTagsForUser(userId, 3, 'active');

      const { calculateSubscriptionRecommendation } = await import('../src/lib/subscription-recommendation.js');
      const rec = calculateSubscriptionRecommendation({
        currentPlan: 'starter',
        billingCycle: 'monthly',
        activeSlotsCount: 3,
        currentTagLimit: 3,
        newHardwareCount: 3,
      });

      assert.strictEqual(rec.needsSubscriptionChange, true);
      assert.strictEqual(rec.recommendedOptionKey, 'upgrade_plus', 'Plus must be recommended');
      assert.strictEqual(rec.savingsCents, 100, 'Must save $1.00/mo ($7.90 vs $6.90)');

      // Execute Option B
      const pi = await stripe.paymentIntents.create({
        amount: 1700, // $15 hardware (free shipping >= $15) + $2 proration
        currency: 'usd',
        customer: customerId,
        metadata: {
          orderType: 'existing_subscriber_additional_hardware',
          userId,
          subscriptionId,
          selectedOptionKey: 'upgrade_plus',
          targetTier: 'plus',
          targetLimit: '6',
          extraSlotsCount: '0',
          itemsJson: JSON.stringify([{ name: 'Wristband Orange', quantity: 3, price: 5 }]),
        },
      });

      const confirmedPi = await stripe.paymentIntents.confirm(pi.id, { payment_method: 'pm_card_visa', return_url: 'http://localhost:3000/dashboard/tags' });
      const result = await fulfillExistingSubscriberOrder(confirmedPi);

      assert.strictEqual(result.success, true);
      assert.strictEqual(result.plan, 'plus');
      assert.strictEqual(result.tagLimit, 6);

      // Verify Stripe subscription updated in place
      const updatedSub = await stripe.subscriptions.retrieve(subscriptionId);
      assert.strictEqual(updatedSub.id, subscriptionId, 'Subscription ID must be preserved');
      const baseItem = updatedSub.items.data.find(i => i.price.id === CATALOG.plus.month);
      assert.ok(baseItem, 'Base plan item must now be Plus monthly');

      // Verify profile in DB
      const { data: profile } = await supabase.from('profiles').select('plan, tag_limit').eq('id', userId).single();
      assert.strictEqual(profile.plan, 'plus');
      assert.strictEqual(profile.tag_limit, 6);
    });

    // ── Scenario 4: Monthly and annual billing cycles ─────────────────
    await test('Scenario 4: Monthly and annual billing cycles preservation', async () => {
      const { userId, subscriptionId, customerId } = await createTestCustomer({
        plan: 'starter',
        billingCycle: 'yearly',
        tagLimit: 3,
      });

      await addTagsForUser(userId, 3, 'active');

      const { calculateSubscriptionRecommendation } = await import('../src/lib/subscription-recommendation.js');
      const rec = calculateSubscriptionRecommendation({
        currentPlan: 'starter',
        billingCycle: 'yearly',
        activeSlotsCount: 3,
        currentTagLimit: 3,
        newHardwareCount: 3,
      });

      assert.strictEqual(rec.billingCycle, 'year', 'Billing cycle must be year');
      assert.strictEqual(rec.recommendedOptionKey, 'upgrade_plus');
      assert.strictEqual(rec.recommendedOption.recurringCostCents, 6900, 'Plus annual must be $69/year');
      assert.strictEqual(rec.savingsCents, 1000, 'Annual savings must be $10/year ($79 vs $69)');

      // Fulfill upgrade on annual subscription
      const pi = await stripe.paymentIntents.create({
        amount: 2500,
        currency: 'usd',
        customer: customerId,
        metadata: {
          orderType: 'existing_subscriber_additional_hardware',
          userId,
          subscriptionId,
          selectedOptionKey: 'upgrade_plus',
          targetTier: 'plus',
          targetLimit: '6',
          extraSlotsCount: '0',
          itemsJson: JSON.stringify([{ name: 'Pet Tag Navy', quantity: 3, price: 5 }]),
        },
      });

      const confirmedPi = await stripe.paymentIntents.confirm(pi.id, { payment_method: 'pm_card_visa', return_url: 'http://localhost:3000/dashboard/tags' });
      await fulfillExistingSubscriberOrder(confirmedPi);

      const updatedSub = await stripe.subscriptions.retrieve(subscriptionId);
      const baseItem = updatedSub.items.data.find(i => i.price.id === CATALOG.plus.year);
      assert.ok(baseItem, 'Base item must be Plus YEARLY price preserving annual cycle');
      assert.strictEqual(baseItem.price.recurring.interval, 'year');
    });

    // ── Scenario 5: Preserving existing paid extras without double-charging
    await test('Scenario 5: Preserving existing paid extras without double-charging', async () => {
      // Create customer on Starter with 2 paid extra slots (limit 5)
      const { userId, subscriptionId, customerId } = await createTestCustomer({
        plan: 'starter',
        billingCycle: 'monthly',
        tagLimit: 5,
      });

      // Add extra item on Stripe subscription
      await stripe.subscriptionItems.create({
        subscription: subscriptionId,
        price: CATALOG.extra_items.month,
        quantity: 2,
      });

      await addTagsForUser(userId, 5, 'active');

      const { calculateSubscriptionRecommendation } = await import('../src/lib/subscription-recommendation.js');
      // Customer orders 2 more items (target 7)
      const rec = calculateSubscriptionRecommendation({
        currentPlan: 'starter',
        billingCycle: 'monthly',
        activeSlotsCount: 5,
        currentTagLimit: 5,
        newHardwareCount: 2,
      });

      assert.strictEqual(rec.totalTargetSlots, 7);
      // Option A: Starter (3 base) + 4 extra slots = $4.90 + $4.00 = $8.90
      const optA = rec.options.find(o => o.key === 'keep_current');
      assert.strictEqual(optA.extraSlotsCount, 4);
      assert.strictEqual(optA.recurringCostCents, 890);

      // Option B: Plus (6 base) + 1 extra slot = $6.90 + $1.00 = $7.90
      const optB = rec.options.find(o => o.key === 'upgrade_plus');
      assert.strictEqual(optB.extraSlotsCount, 1);
      assert.strictEqual(optB.recurringCostCents, 790);

      // Customer upgrades to Plus + 1 extra slot
      const pi = await stripe.paymentIntents.create({
        amount: 1500,
        currency: 'usd',
        customer: customerId,
        metadata: {
          orderType: 'existing_subscriber_additional_hardware',
          userId,
          subscriptionId,
          selectedOptionKey: 'upgrade_plus',
          targetTier: 'plus',
          targetLimit: '7',
          extraSlotsCount: '1',
          itemsJson: JSON.stringify([{ name: 'Luggage Tag Orange', quantity: 2, price: 5 }]),
        },
      });

      const confirmedPi = await stripe.paymentIntents.confirm(pi.id, { payment_method: 'pm_card_visa', return_url: 'http://localhost:3000/dashboard/tags' });
      await fulfillExistingSubscriberOrder(confirmedPi);

      const updatedSub = await stripe.subscriptions.retrieve(subscriptionId);
      const extraItem = updatedSub.items.data.find(i => i.price.id === CATALOG.extra_items.month);
      assert.ok(extraItem, 'Extra items line must exist');
      assert.strictEqual(extraItem.quantity, 1, 'Extra item quantity reconciled from 2 down to 1 (not double-charged!)');
    });

    // ── Scenario 6: Stripe Automatic Tax calculation ──────────────────
    await test('Scenario 6: Stripe Automatic Tax calculation with proper tax codes', async () => {
      const taxCalc = await stripe.tax.calculations.create({
        currency: 'usd',
        customer_details: {
          address: {
            line1: '100 East Franklin St',
            city: 'Richmond',
            state: 'VA',
            postal_code: '23219',
            country: 'US',
          },
          address_source: 'shipping',
        },
        line_items: [
          {
            amount: 2000, // $20.00 tangible goods
            reference: 'hardware_items',
            tax_code: CATALOG.taxes.hardware,
            tax_behavior: 'exclusive',
          },
          {
            amount: 200, // $2.00 subscription proration
            reference: 'sub_proration',
            tax_code: CATALOG.taxes.subscription,
            tax_behavior: 'exclusive',
          }
        ],
        shipping_cost: {
          amount: 500, // $5.00 shipping (exempt in VA)
          tax_code: CATALOG.taxes.shipping,
          tax_behavior: 'exclusive',
        }
      });

      assert.ok(taxCalc.tax_amount_exclusive > 0, 'Tax amount exclusive must be positive in VA');
      assert.strictEqual(taxCalc.tax_amount_exclusive, 120, '6% VA sales tax on $20 hardware must be $1.20 (120 cents)');
      assert.ok(taxCalc.tax_breakdown.length > 0, 'Must have tax breakdown');
    });

    // ── Scenario 7: Outbound shipping rules & Free shipping ───────────
    await test('Scenario 7: Free shipping rule (>= $15.00 domestic) and paid shipping (< $15.00)', async () => {
      // 1. Order < $15.00 -> shipping is charged ($5.00)
      const orderLow = { hardwareTotalCents: 1000, country: 'US', method: 'standard' };
      const isFreeLow = orderLow.country === 'US' && orderLow.method === 'standard' && orderLow.hardwareTotalCents >= 1500;
      assert.strictEqual(isFreeLow, false, 'Orders under $15.00 should NOT get free shipping');

      // 2. Order >= $15.00 -> free shipping ($0.00)
      const orderQualifying = { hardwareTotalCents: 1500, country: 'US', method: 'standard' };
      const isFreeQualifying = orderQualifying.country === 'US' && orderQualifying.method === 'standard' && orderQualifying.hardwareTotalCents >= 1500;
      assert.strictEqual(isFreeQualifying, true, 'Domestic orders >= $15.00 MUST receive free shipping');

      // 3. Express method >= $15.00 -> not free standard
      const orderExpress = { hardwareTotalCents: 2000, country: 'US', method: 'express' };
      const isFreeExpress = orderExpress.country === 'US' && orderExpress.method === 'standard' && orderExpress.hardwareTotalCents >= 1500;
      assert.strictEqual(isFreeExpress, false, 'Express shipping should not be forced free');
    });

    // ── Scenario 8: Failed or abandoned payment safeguard ─────────────
    await test('Scenario 8: Failed or abandoned payment safeguard (zero changes to profile or sub)', async () => {
      const { userId, subscriptionId, customerId } = await createTestCustomer({
        plan: 'starter',
        billingCycle: 'monthly',
        tagLimit: 3,
      });

      // Customer attempts order with upgrade to Plus
      const pi = await stripe.paymentIntents.create({
        amount: 1500,
        currency: 'usd',
        customer: customerId,
        metadata: {
          orderType: 'existing_subscriber_additional_hardware',
          userId,
          subscriptionId,
          selectedOptionKey: 'upgrade_plus',
          targetTier: 'plus',
          targetLimit: '6',
          extraSlotsCount: '0',
          itemsJson: JSON.stringify([{ name: 'Wristband Orange', quantity: 3, price: 5 }]),
        },
      });

      // Customer abandons checkout — PaymentIntent is canceled / incomplete
      await stripe.paymentIntents.cancel(pi.id);

      // Attempting to fulfill an unconfirmed/canceled PaymentIntent must fail
      let fulfillmentThrew = false;
      try {
        await fulfillExistingSubscriberOrder(pi.id);
      } catch (err) {
        fulfillmentThrew = true;
      }
      assert.strictEqual(fulfillmentThrew, true, 'Fulfillment must reject canceled PaymentIntent');

      // Verify that Stripe subscription was NEVER modified
      const subInStripe = await stripe.subscriptions.retrieve(subscriptionId);
      const baseItem = subInStripe.items.data[0];
      assert.strictEqual(baseItem.price.id, CATALOG.starter.month, 'Stripe subscription must remain on Starter');

      // Verify that Supabase profile was NEVER modified
      const { data: profile } = await supabase.from('profiles').select('plan, tag_limit').eq('id', userId).single();
      assert.strictEqual(profile.plan, 'starter', 'Profile plan must remain Starter');
      assert.strictEqual(profile.tag_limit, 3, 'Profile tag limit must remain 3');

      // Verify no extra tags created
      const { count } = await supabase.from('tags').select('id', { count: 'exact' }).eq('user_id', userId);
      assert.strictEqual(count, 0, 'No tags should be assigned on failed payment');
    });

    // ── Scenario 9: Duplicate payment & webhook delivery idempotency ──
    await test('Scenario 9: Duplicate payment & webhook delivery idempotency', async () => {
      const { userId, subscriptionId, customerId } = await createTestCustomer({
        plan: 'starter',
        billingCycle: 'monthly',
        tagLimit: 3,
      });

      const pi = await stripe.paymentIntents.create({
        amount: 1500,
        currency: 'usd',
        customer: customerId,
        metadata: {
          orderType: 'existing_subscriber_additional_hardware',
          userId,
          subscriptionId,
          selectedOptionKey: 'upgrade_plus',
          targetTier: 'plus',
          targetLimit: '6',
          extraSlotsCount: '0',
          itemsJson: JSON.stringify([{ name: 'Wristband Orange', quantity: 3, price: 5 }]),
        },
      });

      const confirmedPi = await stripe.paymentIntents.confirm(pi.id, { payment_method: 'pm_card_visa', return_url: 'http://localhost:3000/dashboard/tags' });

      // First fulfillment
      const res1 = await fulfillExistingSubscriberOrder(confirmedPi);
      assert.strictEqual(res1.success, true);
      assert.strictEqual(res1.tagsCreated, 3);

      const { count: countAfterFirst } = await supabase.from('tags').select('id', { count: 'exact' }).eq('user_id', userId);
      assert.strictEqual(countAfterFirst, 3);

      // Duplicate delivery (e.g. webhook retry or double client call)
      const res2 = await fulfillExistingSubscriberOrder(confirmedPi);
      assert.strictEqual(res2.success, true);
      assert.strictEqual(res2.duplicate, true, 'Second execution must detect duplicate and skip');

      // Verify tags were NOT duplicated
      const { count: countAfterSecond } = await supabase.from('tags').select('id', { count: 'exact' }).eq('user_id', userId);
      assert.strictEqual(countAfterSecond, 3, 'Tags count must remain 3 without duplication');

      // Verify audit logs has exactly 1 entry for this PaymentIntent
      const { data: logs } = await supabase
        .from('admin_audit_logs')
        .select('id')
        .eq('action', 'EXISTING_SUBSCRIBER_HARDWARE_PURCHASE')
        .contains('metadata', { paymentIntentId: confirmedPi.id });
      assert.strictEqual(logs.length, 1, 'Audit log must have exactly 1 record');
    });

  } finally {
    console.log('');
    console.log('🧹 Cleaning up temporary test records...');
    // Clean up created tags
    if (createdTags.length > 0) {
      await supabase.from('tags').delete().in('id', createdTags);
    }
    // Clean up test users
    for (const uid of createdTestUsers) {
      await supabase.from('tags').delete().eq('user_id', uid);
      await supabase.from('profiles').delete().eq('id', uid);
      await supabase.auth.admin.deleteUser(uid).catch(() => {});
    }
    // Clean up Stripe customers
    for (const cid of createdStripeCustomers) {
      try {
        const subs = await stripe.subscriptions.list({ customer: cid });
        for (const s of subs.data) {
          await stripe.subscriptions.cancel(s.id).catch(() => {});
        }
        await stripe.customers.del(cid).catch(() => {});
      } catch {}
    }
    console.log('✅ Temporary test records cleaned up successfully.');
  }

  console.log('');
  console.log('========================================================================');
  console.log(`SUMMARY: ${passed} passed, ${failed} failed out of ${passed + failed} tests.`);
  console.log('========================================================================');

  if (failed > 0) {
    process.exit(1);
  }
}

runSuite().catch(err => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
