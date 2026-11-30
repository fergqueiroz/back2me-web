import { REUSABLE_PRICES } from './stripe-catalog.js';

export const TIERS = {
  starter: { key: 'starter', name: 'Starter Kit', baseLimit: 3, order: 1 },
  plus: { key: 'plus', name: 'Combo Plus', baseLimit: 6, order: 2 },
  elite: { key: 'elite', name: 'Elite 12', baseLimit: 12, order: 3 },
};

export const EXTRA_ITEM_RATES = {
  month: 100, // $1.00 per item / month in cents
  year: 1000, // $10.00 per item / year in cents
};

/**
 * Formats integer cents to USD display string (e.g., 490 -> "$4.90", 4900 -> "$49.00")
 */
export function formatCents(cents, interval = "month") {
  const dollars = cents / 100;
  const isYearly = interval === "year" || interval === "yearly";
  if (isYearly) {
    const formatted = dollars % 1 === 0 ? dollars.toFixed(0) : dollars.toFixed(2);
    return "$" + formatted;
  }
  return "$" + dollars.toFixed(2);
}

/**
 * Calculates intelligent subscription recommendation for an existing subscriber
 * purchasing additional physical hardware products.
 *
 * @param {Object} params
 * @param {'starter' | 'plus' | 'elite'} params.currentPlan - Current base plan tier
 * @param {'monthly' | 'yearly' | 'month' | 'year'} [params.billingCycle='monthly'] - Customer's billing interval
 * @param {number} params.activeSlotsCount - Current slots occupied (Active + Not Activated tags; Deactivated = 0)
 * @param {number} params.currentTagLimit - Current total paid capacity (base capacity + existing paid additional slots)
 * @param {number} params.newHardwareCount - Number of new physical hardware items to be purchased
 * @returns {Object} Comprehensive recommendation comparison and breakdown
 */
export function calculateSubscriptionRecommendation({
  currentPlan = 'starter',
  billingCycle = 'monthly',
  activeSlotsCount = 0,
  currentTagLimit = 3,
  newHardwareCount = 0,
}) {
  const normPlan = (currentPlan || 'starter').toLowerCase();
  const currentTier = TIERS[normPlan] || TIERS.starter;
  const interval = (billingCycle === 'yearly' || billingCycle === 'year') ? 'year' : 'month';
  const cycleLabel = interval === 'year' ? 'year' : 'month';

  const safeActiveCount = Math.max(0, parseInt(activeSlotsCount, 10) || 0);
  const safeCurrentLimit = Math.max(currentTier.baseLimit, parseInt(currentTagLimit, 10) || currentTier.baseLimit);
  const safeNewHardware = Math.max(0, parseInt(newHardwareCount, 10) || 0);

  // 1. Available unused slots in customer's existing plan
  const availableUnusedSlots = Math.max(0, safeCurrentLimit - safeActiveCount);
  const hardwareCoveredByExisting = Math.min(safeNewHardware, availableUnusedSlots);
  const additionalSlotsRequired = Math.max(0, safeNewHardware - availableUnusedSlots);
  const totalTargetSlots = Math.max(safeCurrentLimit, safeActiveCount + safeNewHardware);

  // Existing recurring baseline
  const existingExtraSlots = Math.max(0, safeCurrentLimit - currentTier.baseLimit);
  const basePlanPriceDef = REUSABLE_PRICES[currentTier.key]?.[interval] || REUSABLE_PRICES.starter[interval];
  const currentRecurringCostCents = basePlanPriceDef.amount + (existingExtraSlots * EXTRA_ITEM_RATES[interval]);

  // Case 0: New hardware completely covered by existing unused slots
  if (additionalSlotsRequired === 0) {
    return {
      needsSubscriptionChange: false,
      currentPlan: currentTier.key,
      currentPlanName: currentTier.name,
      billingCycle: interval,
      activeSlotsCount: safeActiveCount,
      currentTagLimit: safeCurrentLimit,
      newHardwareCount: safeNewHardware,
      availableUnusedSlots,
      hardwareCoveredByExisting,
      additionalSlotsRequired: 0,
      totalTargetSlots: safeCurrentLimit,
      currentRecurringCostCents,
      currentRecurringFormatted: `${formatCents(currentRecurringCostCents, interval)}/${cycleLabel}`,
      message: `Your order of ${safeNewHardware} item(s) is fully covered by your current subscription capacity (${availableUnusedSlots} unused slot(s) available). No subscription changes or additional recurring charges are required.`,
      options: [],
      recommendedOptionKey: 'none',
      recommendedOption: null,
      savingsCents: 0,
      savingsFormatted: '$0',
    };
  }

  // ── Option A: Keep Current Plan and add extra recurring slots ──
  const extraSlotsForOptionA = Math.max(0, totalTargetSlots - currentTier.baseLimit);
  const extraSlotsCostCentsA = extraSlotsForOptionA * EXTRA_ITEM_RATES[interval];
  const recurringCostCentsA = basePlanPriceDef.amount + extraSlotsCostCentsA;

  const optionA = {
    key: 'keep_current',
    tierKey: currentTier.key,
    tierName: currentTier.name,
    isUpgrade: false,
    baseLimit: currentTier.baseLimit,
    extraSlotsCount: extraSlotsForOptionA,
    newExtraSlotsAdded: additionalSlotsRequired,
    totalCapacity: totalTargetSlots,
    baseCostCents: basePlanPriceDef.amount,
    extraSlotsCostCents: extraSlotsCostCentsA,
    recurringCostCents: recurringCostCentsA,
    recurringCostFormatted: `${formatCents(recurringCostCentsA, interval)}/${cycleLabel}`,
    priceDifferenceCents: recurringCostCentsA - currentRecurringCostCents,
    title: `Keep ${currentTier.name} + Extra Items`,
    description: `Keep your current ${currentTier.name} plan and add ${additionalSlotsRequired} additional slot(s) at ${formatCents(EXTRA_ITEM_RATES[interval], interval)}/${cycleLabel} each.`,
    isRecommended: false,
  };

  // ── Option B: Evaluate Applicable Higher Tiers (Plus, Elite) ──
  const candidateTiers = Object.values(TIERS)
    .filter(t => t.order > currentTier.order)
    .sort((a, b) => a.order - b.order);

  const upgradeOptions = candidateTiers.map(tier => {
    const tierPriceDef = REUSABLE_PRICES[tier.key]?.[interval];
    // Capacity must cover total target slots and cannot be lower than customer's current paid limit
    const targetCapacity = Math.max(tier.baseLimit, totalTargetSlots);
    const extraSlotsCount = Math.max(0, targetCapacity - tier.baseLimit);
    const extraSlotsCostCents = extraSlotsCount * EXTRA_ITEM_RATES[interval];
    const recurringCostCents = tierPriceDef.amount + extraSlotsCostCents;

    return {
      key: `upgrade_${tier.key}`,
      tierKey: tier.key,
      tierName: tier.name,
      isUpgrade: true,
      baseLimit: tier.baseLimit,
      extraSlotsCount,
      newExtraSlotsAdded: extraSlotsCount,
      totalCapacity: targetCapacity,
      baseCostCents: tierPriceDef.amount,
      extraSlotsCostCents,
      recurringCostCents,
      recurringCostFormatted: `${formatCents(recurringCostCents, interval)}/${cycleLabel}`,
      priceDifferenceCents: recurringCostCents - currentRecurringCostCents,
      title: `Upgrade to ${tier.name}${extraSlotsCount > 0 ? ` + ${extraSlotsCount} Extra Slot(s)` : ''}`,
      description: extraSlotsCount === 0 
        ? `Upgrade to ${tier.name} with ${tier.baseLimit} included slots.`
        : `Upgrade to ${tier.name} (${tier.baseLimit} included) plus ${extraSlotsCount} extra slot(s) for a total of ${targetCapacity} slots.`,
      isRecommended: false,
    };
  });

  // All valid choices
  const allOptions = [optionA, ...upgradeOptions];

  // ── Selection Logic: 
  // 1. Lowest total recurring cost
  // 2. Tie-breaker: Plan with greater included capacity
  // 3. Tie-breaker: Higher tier
  let bestOption = optionA;

  for (const candidate of upgradeOptions) {
    if (candidate.recurringCostCents < bestOption.recurringCostCents) {
      bestOption = candidate;
    } else if (candidate.recurringCostCents === bestOption.recurringCostCents) {
      if (candidate.totalCapacity > bestOption.totalCapacity) {
        bestOption = candidate;
      } else if (candidate.totalCapacity === bestOption.totalCapacity && candidate.isUpgrade) {
        bestOption = candidate;
      }
    }
  }

  // Mark recommendation
  bestOption.isRecommended = true;

  // Compute savings compared to keeping Option A (if upgrade is cheaper)
  const savingsVsOptionACents = Math.max(0, optionA.recurringCostCents - bestOption.recurringCostCents);
  const savingsVsOptionAFormatted = formatCents(savingsVsOptionACents, interval);

  // ── Compute individual option comparisons, capacity breakdowns, and savings ──
  allOptions.forEach(opt => {
    if (opt.key === 'keep_current') {
      opt.capacityBreakdown = `${currentTier.baseLimit} included + ${extraSlotsForOptionA} extra slot${extraSlotsForOptionA !== 1 ? 's' : ''}`;
      opt.totalSlotsLabel = `${totalTargetSlots} total slots`;
      opt.savingsVsCurrentPlanCents = 0;
      opt.savingsVsCurrentPlanFormatted = '$0';
      opt.savingsComparisonText = null;
      opt.bonusCapacityComparisonText = null;
      opt.badgeText = null;
    } else {
      opt.capacityBreakdown = opt.extraSlotsCount > 0
        ? `${opt.baseLimit} included + ${opt.extraSlotsCount} extra slot${opt.extraSlotsCount !== 1 ? 's' : ''}`
        : `${opt.baseLimit} included slots · No extra slot fees`;
      opt.totalSlotsLabel = `${opt.totalCapacity} total slots`;

      const savingsVsA = Math.max(0, optionA.recurringCostCents - opt.recurringCostCents);
      opt.savingsVsCurrentPlanCents = savingsVsA;
      opt.savingsVsCurrentPlanFormatted = formatCents(savingsVsA, interval);
      opt.savingsComparisonText = savingsVsA > 0
        ? `Save ${formatCents(savingsVsA, interval)}/${cycleLabel} compared to keeping ${currentTier.name} with extras`
        : null;

      // Identify equal-cost peer with fewer slots (e.g. Elite vs Combo Plus)
      const equalCostPeerWithFewerSlots = allOptions.find(o => 
        o.key !== opt.key && 
        o.recurringCostCents === opt.recurringCostCents && 
        opt.totalCapacity > o.totalCapacity
      );

      if (equalCostPeerWithFewerSlots) {
        const extraSlots = opt.totalCapacity - equalCostPeerWithFewerSlots.totalCapacity;
        opt.bonusCapacityComparisonText = `Get ${extraSlots} more slot${extraSlots !== 1 ? 's' : ''} for the same price as ${equalCostPeerWithFewerSlots.tierName}${equalCostPeerWithFewerSlots.extraSlotsCount > 0 ? ' with extras' : ''}`;
      } else {
        opt.bonusCapacityComparisonText = null;
      }

      if (opt.bonusCapacityComparisonText) {
        opt.badgeText = opt.bonusCapacityComparisonText;
      } else if (savingsVsA > 0) {
        opt.badgeText = `Save ${formatCents(savingsVsA, interval)}/${cycleLabel}`;
      } else {
        opt.badgeText = null;
      }
    }
  });

  // Dynamic explanation message
  let explanation = '';
  if (bestOption.isUpgrade) {
    if (bestOption.bonusCapacityComparisonText) {
      explanation = `We recommend upgrading to ${bestOption.tierName} because it provides ${bestOption.totalCapacity} total slots (get ${bestOption.bonusCapacityComparisonText.replace(/^Get\s+/, "")})${bestOption.savingsVsCurrentPlanCents > 0 ? ` and saves ${formatCents(bestOption.savingsVsCurrentPlanCents, interval)}/${cycleLabel} compared to keeping ${currentTier.name} with extras` : ''}.`;
    } else if (bestOption.savingsVsCurrentPlanCents > 0) {
      explanation = `We recommend upgrading to ${bestOption.tierName} because it saves ${formatCents(bestOption.savingsVsCurrentPlanCents, interval)}/${cycleLabel} compared to keeping ${currentTier.name} with extras.`;
    } else {
      explanation = `We recommend upgrading to ${bestOption.tierName} because it provides ${bestOption.totalCapacity} total slots for the exact same recurring cost (${bestOption.recurringCostFormatted}).`;
    }
  } else {
    explanation = `Keeping your current ${currentTier.name} plan with ${additionalSlotsRequired} extra slot(s) provides the lowest recurring cost at ${bestOption.recurringCostFormatted}.`;
  }

  return {
    needsSubscriptionChange: true,
    currentPlan: currentTier.key,
    currentPlanName: currentTier.name,
    billingCycle: interval,
    activeSlotsCount: safeActiveCount,
    currentTagLimit: safeCurrentLimit,
    newHardwareCount: safeNewHardware,
    availableUnusedSlots,
    hardwareCoveredByExisting,
    additionalSlotsRequired,
    totalTargetSlots,
    currentRecurringCostCents,
    currentRecurringFormatted: `${formatCents(currentRecurringCostCents, interval)}/${cycleLabel}`,
    options: allOptions,
    recommendedOptionKey: bestOption.key,
    recommendedOption: bestOption,
    recommendedTier: bestOption.tierKey,
    isUpgradeRecommended: bestOption.isUpgrade,
    savingsCents: savingsVsOptionACents,
    savingsFormatted: `${savingsVsOptionAFormatted}/${cycleLabel}`,
    explanation,
  };
}
