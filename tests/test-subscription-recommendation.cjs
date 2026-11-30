const assert = require('assert');

// Test runner for ES module in CommonJS environment using dynamic import
async function runTests() {
  console.log('════════════════════════════════════════════════════════════════════');
  console.log('  BACK2ME GLOBAL — RECOMMENDATION ENGINE UNIT TEST SUITE            ');
  console.log('════════════════════════════════════════════════════════════════════\n');

  const { calculateSubscriptionRecommendation, formatCents } = await import('../src/lib/subscription-recommendation.js');

  // ── TEST 1: Use all available subscription slots first (Zero additional recurring charges) ──
  console.log('[Test 1] Available unused slots consumed first (zero additional recurring charges)...');
  const res1 = calculateSubscriptionRecommendation({
    currentPlan: 'starter',
    billingCycle: 'monthly',
    activeSlotsCount: 1, // 1 tag active (or not activated)
    currentTagLimit: 3,  // Starter base limit 3
    newHardwareCount: 2  // Customer buys 2 new items
  });

  assert.strictEqual(res1.needsSubscriptionChange, false);
  assert.strictEqual(res1.availableUnusedSlots, 2);
  assert.strictEqual(res1.hardwareCoveredByExisting, 2);
  assert.strictEqual(res1.additionalSlotsRequired, 0);
  assert.strictEqual(res1.currentRecurringCostCents, 490);
  console.log('  ✓ 2 new items fully covered by 2 available slots; $0 additional recurring charge.\n');

  // ── TEST 2: Approved Business Prompt Example (Starter + 3 items -> Recommend Plus) ──
  console.log('[Test 2] Prompt Example: Starter monthly (3 used) + 3 new items -> Recommend Plus...');
  const res2 = calculateSubscriptionRecommendation({
    currentPlan: 'starter',
    billingCycle: 'monthly',
    activeSlotsCount: 3,
    currentTagLimit: 3,
    newHardwareCount: 3
  });

  assert.strictEqual(res2.needsSubscriptionChange, true);
  assert.strictEqual(res2.totalTargetSlots, 6);
  assert.strictEqual(res2.additionalSlotsRequired, 3);

  // Option A (Keep Starter + 3 extra items): $4.90 + 3 * $1.00 = $7.90/mo
  const optA2 = res2.options.find(o => o.key === 'keep_current');
  assert.strictEqual(optA2.recurringCostCents, 790); // $7.90
  assert.strictEqual(optA2.recurringCostFormatted, '$7.90/month');
  assert.strictEqual(optA2.totalCapacity, 6);

  // Option B (Upgrade to Plus): $6.90/mo (includes 6 items)
  const optB2 = res2.options.find(o => o.key === 'upgrade_plus');
  assert.strictEqual(optB2.recurringCostCents, 690); // $6.90
  assert.strictEqual(optB2.recurringCostFormatted, '$6.90/month');
  assert.strictEqual(optB2.totalCapacity, 6);

  // Comparison & Savings
  assert.strictEqual(res2.recommendedOptionKey, 'upgrade_plus');
  assert.strictEqual(res2.isUpgradeRecommended, true);
  assert.strictEqual(res2.savingsCents, 100); // Saves $1.00/mo ($12/year)
  assert.strictEqual(res2.savingsFormatted, '$1.00/month');
  console.log(`  ✓ Recommended: Plus at $6.90/mo vs Keep Starter at $7.90/mo (Saves $1.00/month).\n`);

  // ── TEST 3: Tie-Breaker Rule (Equal Costs -> Greater Capacity Wins) ──
  console.log('[Test 3] Tie-Breaker: Equal recurring cost recommends greater included capacity...');
  // Starter monthly ($4.90, 3 slots). Active: 2, Limit: 3. Wants 3 new items.
  // Total target slots: 2 + 3 = 5 slots.
  // Option A (Keep Starter): $4.90 + 2 extra slots ($2.00) = $6.90/mo (Total capacity: 5)
  // Option B (Upgrade to Plus): $6.90/mo (Total capacity: 6)
  const res3 = calculateSubscriptionRecommendation({
    currentPlan: 'starter',
    billingCycle: 'monthly',
    activeSlotsCount: 2,
    currentTagLimit: 3,
    newHardwareCount: 3
  });

  const optA3 = res3.options.find(o => o.key === 'keep_current');
  const optB3 = res3.options.find(o => o.key === 'upgrade_plus');

  assert.strictEqual(optA3.recurringCostCents, 690, 'Option A costs $6.90');
  assert.strictEqual(optB3.recurringCostCents, 690, 'Option B costs $6.90');
  assert.strictEqual(optA3.totalCapacity, 5, 'Option A provides 5 slots');
  assert.strictEqual(optB3.totalCapacity, 6, 'Option B provides 6 slots');

  assert.strictEqual(res3.recommendedOptionKey, 'upgrade_plus', 'Tie-breaker must select Plus');
  assert.strictEqual(res3.recommendedOption.totalCapacity, 6);
  console.log('  ✓ Tie-breaker: Both cost $6.90/mo. Plus recommended because it provides 6 slots vs 5 slots.\n');

  // ── TEST 4: Account for Existing Paid Additional Slots (No Double-Charging) ──
  console.log('[Test 4] Account for already-paid extra slots without double-charging...');
  // Customer on Starter, but previously purchased 2 extra slots (tag_limit = 5).
  // Active: 4 tags. Unused: 1 slot.
  // Customer wants 1 new item. Total needed: 4 + 1 = 5 <= 5.
  const res4 = calculateSubscriptionRecommendation({
    currentPlan: 'starter',
    billingCycle: 'monthly',
    activeSlotsCount: 4,
    currentTagLimit: 5,
    newHardwareCount: 1
  });
  assert.strictEqual(res4.needsSubscriptionChange, false);
  assert.strictEqual(res4.additionalSlotsRequired, 0);
  assert.strictEqual(res4.currentRecurringCostCents, 690); // $4.90 base + 2 * $1.00 = $6.90
  console.log('  ✓ Recognized 5 total slots (3 base + 2 paid extra); 0 new slots required.\n');

  // ── TEST 5: Higher Tier + Extra Slots Combo (Plus customer needing 13 slots) ──
  console.log('[Test 5] Higher tier combined with additional slots (Plus + 7 items -> Elite + 1 extra)...');
  // Customer on Plus (6 slots, $6.90/mo). Active: 6. Wants 7 items. Total needed: 13 slots.
  // Option A (Keep Plus): $6.90 + 7 extra slots ($7.00) = $13.90/mo (13 slots)
  // Option B (Upgrade to Elite): Elite includes 12 slots ($9.90) + 1 extra slot ($1.00) = $10.90/mo (13 slots)
  const res5 = calculateSubscriptionRecommendation({
    currentPlan: 'plus',
    billingCycle: 'monthly',
    activeSlotsCount: 6,
    currentTagLimit: 6,
    newHardwareCount: 7
  });

  const optA5 = res5.options.find(o => o.key === 'keep_current');
  const optB5 = res5.options.find(o => o.key === 'upgrade_elite');

  assert.strictEqual(optA5.recurringCostCents, 1390); // $13.90
  assert.strictEqual(optB5.recurringCostCents, 1090); // $10.90
  assert.strictEqual(optB5.extraSlotsCount, 1);       // 1 extra slot needed on top of 12 included
  assert.strictEqual(res5.recommendedOptionKey, 'upgrade_elite');
  assert.strictEqual(res5.savingsCents, 300);         // Saves $3.00/mo ($36/yr)
  console.log('  ✓ Recommended: Elite (12 included + 1 extra) at $10.90/mo vs Keep Plus at $13.90/mo (Saves $3.00/mo).\n');

  // ── TEST 6: Annual Billing Cycle Support ($10/yr per extra slot) ──
  console.log('[Test 6] Annual billing cycle: Starter ($49/yr) + 3 items -> Plus ($69/yr)...');
  const res6 = calculateSubscriptionRecommendation({
    currentPlan: 'starter',
    billingCycle: 'yearly',
    activeSlotsCount: 3,
    currentTagLimit: 3,
    newHardwareCount: 3
  });

  const optA6 = res6.options.find(o => o.key === 'keep_current');
  const optB6 = res6.options.find(o => o.key === 'upgrade_plus');

  assert.strictEqual(optA6.recurringCostCents, 7900); // $49 + 3 * $10 = $79.00/yr
  assert.strictEqual(optA6.recurringCostFormatted, '$79/year');
  assert.strictEqual(optB6.recurringCostCents, 6900); // $69.00/yr
  assert.strictEqual(optB6.recurringCostFormatted, '$69/year');
  assert.strictEqual(res6.recommendedOptionKey, 'upgrade_plus');
  assert.strictEqual(res6.savingsCents, 1000);        // Saves $10.00/year
  assert.strictEqual(res6.savingsFormatted, '$10/year');
  console.log('  ✓ Annual pricing verified: Plus at $69/yr vs Starter at $79/yr (Saves $10/year).\n');

  // ── TEST 7: Preserve Capacity Without Downscaling ──
  console.log('[Test 7] Preserve existing paid capacity when upgrading without downscaling...');
  // Customer on Starter with 10 total slots (3 base + 7 paid extra).
  // Wants 2 new items (Total needed: 12 slots).
  // Option A (Keep Starter): $4.90 + 9 extra ($9.00) = $13.90/mo (12 slots)
  // Option B1 (Upgrade Plus): Plus base 6 + 6 extra ($6.00) = $12.90/mo (12 slots)
  // Option B2 (Upgrade Elite): Elite base 12 = $9.90/mo (12 slots)
  const res7 = calculateSubscriptionRecommendation({
    currentPlan: 'starter',
    billingCycle: 'monthly',
    activeSlotsCount: 10,
    currentTagLimit: 10,
    newHardwareCount: 2
  });

  const optElite7 = res7.options.find(o => o.key === 'upgrade_elite');
  assert.strictEqual(optElite7.recurringCostCents, 990); // $9.90
  assert.strictEqual(res7.recommendedOptionKey, 'upgrade_elite');
  assert.strictEqual(res7.savingsCents, 400); // $13.90 - $9.90 = $4.00/mo savings
  console.log('  ✓ Upgrading evaluates all higher tiers; Elite recommended saving $4.00/mo.\n');

  // ── TEST 8: Customer on Elite (Highest Tier) ──
  console.log('[Test 8] Customer on Elite plan (only Option A available)...');
  const res8 = calculateSubscriptionRecommendation({
    currentPlan: 'elite',
    billingCycle: 'monthly',
    activeSlotsCount: 12,
    currentTagLimit: 12,
    newHardwareCount: 2
  });

  assert.strictEqual(res8.needsSubscriptionChange, true);
  assert.strictEqual(res8.options.length, 1);
  assert.strictEqual(res8.options[0].key, 'keep_current');
  assert.strictEqual(res8.options[0].recurringCostCents, 1190); // $9.90 + 2 * $1.00 = $11.90
  assert.strictEqual(res8.recommendedOptionKey, 'keep_current');
  assert.strictEqual(res8.isUpgradeRecommended, false);
  console.log('  ✓ Elite tier customer properly offered extra slots ($1/mo) with no higher tier.\n');

  // ── TEST 9: Helper Formatting ──
  console.log('[Test 9] formatCents utility check...');
  assert.strictEqual(formatCents(490, 'month'), '$4.90');
  assert.strictEqual(formatCents(690, 'month'), '$6.90');
  assert.strictEqual(formatCents(4900, 'year'), '$49');
  assert.strictEqual(formatCents(4900, 'month'), '$49.00');
  assert.strictEqual(formatCents(100, 'month'), '$1.00');
  assert.strictEqual(formatCents(1000, 'year'), '$10');
  assert.strictEqual(formatCents(1000, 'month'), '$10.00');
  console.log('  ✓ Currency formatting matches UI design requirements.\n');

  console.log('════════════════════════════════════════════════════════════════════');
  console.log('        ALL 9 UNIT TESTS PASSED SUCCESSFULLY (0 FAILURES)           ');
  console.log('════════════════════════════════════════════════════════════════════');
}

runTests().catch(err => {
  console.error('\n❌ UNIT TEST SUITE FAILED:', err);
  process.exit(1);
});
