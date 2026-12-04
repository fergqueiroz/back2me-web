import { getStripeCatalog } from "./stripe-catalog.js";

const BASE_PLAN_TIERS = ["starter", "plus", "elite"];

function extractPriceId(item) {
  return item?.price?.id || item?.plan?.id || null;
}

function extractProductId(item) {
  const prod = item?.price?.product ?? item?.plan?.product ?? null;
  return typeof prod === "string" ? prod : prod?.id || null;
}

function extractInterval(item) {
  const iv = item?.price?.recurring?.interval || item?.plan?.interval || null;
  return iv === "year" || iv === "month" ? iv : null;
}

function matchBasePlanTier(item, catalog) {
  const priceId = extractPriceId(item);
  const productId = extractProductId(item);

  // First pass: exact catalog priceId match takes strict precedence
  if (priceId) {
    for (const tierKey of BASE_PLAN_TIERS) {
      const def = catalog[tierKey];
      if (!def) continue;
      if (priceId === def.month?.priceId || priceId === def.year?.priceId) {
        return {
          plan: tierKey,
          baseLimit: def.limit,
          interval:
            extractInterval(item) ||
            (priceId === def.year?.priceId ? "year" : "month"),
        };
      }
    }
  }

  // Second pass: productId match when priceId is not in static catalog
  if (productId) {
    for (const tierKey of BASE_PLAN_TIERS) {
      const def = catalog[tierKey];
      if (!def) continue;
      if (def.productId && productId === def.productId) {
        return {
          plan: tierKey,
          baseLimit: def.limit,
          interval: extractInterval(item),
        };
      }
    }
  }

  return null;
}

function isExtraSlotsItem(item, catalog) {
  const extraDef = catalog.extra_items;
  if (!extraDef) return false;
  const priceId = extractPriceId(item);
  const productId = extractProductId(item);

  return Boolean(
    (priceId && (priceId === extraDef.month?.priceId || priceId === extraDef.year?.priceId)) ||
    (productId && extraDef.productId && productId === extraDef.productId)
  );
}

/**
 * Resolves authoritative paid protection capacity strictly from actual Stripe
 * subscription line items and quantities.
 *
 * CRITICAL SAFEGUARDS:
 * - Never falls back to potentially stale `metadata.extraItems` or `metadata.extraSlots`
 *   when authoritative Stripe line items are present (or missing).
 * - If a recognized base plan item is present with no extra-slot line item,
 *   extraSlots is deterministically 0 (e.g. Combo Plus => 6 slots).
 * - If authoritative line items cannot be resolved, returns `{ resolved: false }`
 *   so callers retrieve the live subscription from Stripe and refuse to overwrite
 *   customer capacity with stale metadata.
 */
export function resolveAuthoritativeSubscriptionCapacity(subscription, options = {}) {
  const catalog = options.catalog || getStripeCatalog(options.env);
  const items = Array.isArray(subscription?.items?.data) ? subscription.items.data : [];

  if (items.length === 0) {
    return {
      resolved: false,
      source: "unresolved",
      reason: "Subscription has no line items",
      plan: null,
      baseLimit: null,
      extraSlots: null,
      totalCapacity: null,
      interval: null,
      baseItem: null,
      extraItems: [],
    };
  }

  let matchedBase = null;
  let baseItem = null;
  let extraSlots = 0;
  const extraItems = [];

  for (const item of items) {
    if (isExtraSlotsItem(item, catalog)) {
      const qty = Number(item.quantity);
      if (!Number.isInteger(qty) || qty < 0) {
        return {
          resolved: false,
          source: "unresolved",
          reason: `Invalid extra-slot quantity on item ${item?.id || "unknown"}`,
          plan: null,
          baseLimit: null,
          extraSlots: null,
          totalCapacity: null,
          interval: null,
          baseItem: null,
          extraItems: [],
        };
      }
      extraSlots += qty;
      extraItems.push(item);
      continue;
    }

    const baseMatch = matchBasePlanTier(item, catalog);
    if (baseMatch) {
      if (matchedBase) {
        return {
          resolved: false,
          source: "unresolved",
          reason: "Multiple base plan items found on subscription",
          plan: null,
          baseLimit: null,
          extraSlots: null,
          totalCapacity: null,
          interval: null,
          baseItem: null,
          extraItems: [],
        };
      }
      matchedBase = baseMatch;
      baseItem = item;
    }
  }

  if (!matchedBase) {
    return {
      resolved: false,
      source: "unresolved",
      reason: "No recognized catalog base plan item found on subscription",
      plan: null,
      baseLimit: null,
      extraSlots: null,
      totalCapacity: null,
      interval: null,
      baseItem: null,
      extraItems: [],
    };
  }

  return {
    resolved: true,
    source: "stripe_items",
    reason: null,
    plan: matchedBase.plan,
    baseLimit: matchedBase.baseLimit,
    extraSlots,
    totalCapacity: matchedBase.baseLimit + extraSlots,
    interval: matchedBase.interval,
    baseItem,
    extraItems,
  };
}

/**
 * Resolves authoritative subscription capacity from the provided Stripe subscription,
 * retrieving and validating the live subscription from Stripe first if line items
 * were omitted or incomplete in the incoming payload.
 *
 * Never falls back to stale metadata to overwrite customer capacity.
 */
export async function resolveAuthoritativeCapacityWithStripeLookup(subscription, stripeClient) {
  const initial = resolveAuthoritativeSubscriptionCapacity(subscription);
  if (initial.resolved) {
    return { capacity: initial, subscription };
  }

  const subId = typeof subscription === "string" ? subscription : subscription?.id;
  if (!subId || !stripeClient?.subscriptions?.retrieve) {
    return { capacity: initial, subscription };
  }

  const liveSub = await stripeClient.subscriptions.retrieve(subId);
  const resolved = resolveAuthoritativeSubscriptionCapacity(liveSub);
  return { capacity: resolved, subscription: liveSub };
}
