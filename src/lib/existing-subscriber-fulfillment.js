import crypto from "crypto";
import Stripe from "stripe";
import { createClient } from "@supabase/supabase-js";
import { getStripeCatalog, validateStripeCatalogConfig } from "./stripe-catalog.js";
import { sendNewOrderNotifications } from "./email-service.js";
import { normalizeOrderItem } from "./order-items.js";
import {
  resolveAuthoritativeSubscriptionCapacity,
  resolveAuthoritativeCapacityWithStripeLookup,
} from "./subscription-capacity.js";

const defaultStripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY)
  : null;

export const DEFAULT_LEASE_TTL_MS = 60_000;

export class LeaseLostError extends Error {
  constructor(paymentIntentId, message) {
    super(
      message ||
        `Fulfillment lease expired or was reclaimed by another worker for PaymentIntent ${paymentIntentId}`
    );
    this.name = "LeaseLostError";
    this.code = "FULFILLMENT_LEASE_LOST";
    this.paymentIntentId = paymentIntentId;
  }
}

function getDefaultAdminSupabase() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { autoRefreshToken: false, persistSession: false } }
  );
}

function formatLockCompletedResult(lock, fallback = {}) {
  const saved = lock?.result_json && typeof lock.result_json === "object" ? lock.result_json : {};
  const tagLimit = saved.tagLimit ?? saved.newTagLimit ?? fallback.tagLimit ?? null;
  const itemsOrdered = saved.itemsOrdered ?? saved.tagsCount ?? fallback.itemsOrdered ?? 0;
  return {
    success: true,
    status: "completed",
    duplicate: true,
    plan: saved.plan ?? fallback.plan ?? null,
    tagLimit,
    newTagLimit: tagLimit,
    itemsOrdered,
    tagsCount: itemsOrdered,
    orderId: saved.orderId ?? null,
    orderNumber: saved.orderNumber ?? null,
  };
}

/**
 * Reads the current persistent fulfillment lock row for a PaymentIntent.
 */
export async function getFulfillmentLock(paymentIntentId, options = {}) {
  const adminSupabase = options.supabaseClient || getDefaultAdminSupabase();
  const { data, error } = await adminSupabase
    .from("payment_fulfillment_locks")
    .select("*")
    .eq("payment_intent_id", paymentIntentId)
    .maybeSingle();

  if (error) {
    throw new Error(
      `Failed reading payment_fulfillment_locks for ${paymentIntentId}: ${error.message}`
    );
  }
  return data || null;
}

/**
 * Waits briefly (bounded) for an in-flight fulfillment owned by another worker
 * to transition to 'completed' or 'failed'.
 */
export async function waitForFulfillmentLock(paymentIntentId, options = {}) {
  const maxWaitMs = options.maxWaitMs ?? 3200;
  const pollIntervalMs = options.pollIntervalMs ?? 400;
  const nowFn = options.nowFn || (() => Date.now());
  const sleepFn = options.sleepFn || ((ms) => new Promise((r) => setTimeout(r, ms)));

  const deadline = nowFn() + maxWaitMs;
  while (nowFn() < deadline) {
    await sleepFn(Math.min(pollIntervalMs, Math.max(0, deadline - nowFn())));
    const lock = await getFulfillmentLock(paymentIntentId, options);
    if (!lock) return { state: "missing", lock: null };
    if (lock.status === "completed") {
      return { state: "completed", lock, result: formatLockCompletedResult(lock) };
    }
    if (lock.status === "failed") {
      return { state: "failed", lock };
    }
    if (new Date(lock.lease_expires_at).getTime() <= nowFn()) {
      return { state: "expired", lock };
    }
  }

  const finalLock = await getFulfillmentLock(paymentIntentId, options);
  if (finalLock?.status === "completed") {
    return { state: "completed", lock: finalLock, result: formatLockCompletedResult(finalLock) };
  }
  return { state: finalLock?.status || "processing", lock: finalLock };
}

/**
 * Atomically claims a persistent lease for a PaymentIntent via PostgreSQL PK
 * uniqueness (`23505`) and compare-and-swap takeover for failed or expired leases.
 */
export async function claimFulfillmentLease(adminSupabase, paymentIntent, options = {}) {
  const leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  const nowFn = options.nowFn || (() => Date.now());
  const leaseToken = (options.uuidFn || crypto.randomUUID)();
  const nowMs = nowFn();
  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(nowMs + leaseTtlMs).toISOString();

  const { data: inserted, error: insertErr } = await adminSupabase
    .from("payment_fulfillment_locks")
    .insert({
      payment_intent_id: paymentIntent.id,
      user_id: paymentIntent.metadata?.userId || null,
      subscription_id: paymentIntent.metadata?.subscriptionId || null,
      status: "processing",
      lease_token: leaseToken,
      lease_expires_at: expiresIso,
      attempt_count: 1,
      last_error: null,
      updated_at: nowIso,
    })
    .select("*")
    .single();

  if (!insertErr && inserted) {
    return {
      state: "claimed",
      leaseToken: inserted.lease_token,
      leaseExpiresAt: inserted.lease_expires_at,
      attemptCount: inserted.attempt_count || 1,
    };
  }

  if (insertErr && insertErr.code !== "23505") {
    throw new Error(
      `Persistent fulfillment lock unavailable for ${paymentIntent.id} (ensure migration_payment_fulfillment_locks.sql has been applied): ${insertErr.message}`
    );
  }

  // Row already exists — inspect current state
  const existing = await getFulfillmentLock(paymentIntent.id, { supabaseClient: adminSupabase });
  if (!existing) {
    throw new Error(`Fulfillment lock conflict but row not found for ${paymentIntent.id}`);
  }

  if (existing.status === "completed") {
    return { state: "completed", lock: existing };
  }

  const checkNowMs = nowFn();
  const checkNowIso = new Date(checkNowMs).toISOString();
  const existingExpiresMs = new Date(existing.lease_expires_at).getTime();

  if (existing.status === "processing" && existingExpiresMs > checkNowMs) {
    return { state: "processing", lock: existing };
  }

  // Failed or expired processing lease — atomic compare-and-swap takeover
  const takeoverExpiresIso = new Date(checkNowMs + leaseTtlMs).toISOString();
  let takeoverQuery = adminSupabase
    .from("payment_fulfillment_locks")
    .update({
      status: "processing",
      lease_token: leaseToken,
      lease_expires_at: takeoverExpiresIso,
      attempt_count: (existing.attempt_count || 1) + 1,
      last_error: null,
      updated_at: checkNowIso,
    })
    .eq("payment_intent_id", paymentIntent.id)
    .eq("lease_token", existing.lease_token)
    .eq("status", existing.status);

  if (existing.status === "processing") {
    // Only steal an expired processing lease — prevents racing against a concurrent renewal
    takeoverQuery = takeoverQuery.lte("lease_expires_at", checkNowIso);
  }

  const { data: claimedRows, error: takeoverErr } = await takeoverQuery.select("*");
  if (takeoverErr) {
    throw new Error(
      `Failed reclaiming fulfillment lease for ${paymentIntent.id}: ${takeoverErr.message}`
    );
  }

  if (Array.isArray(claimedRows) && claimedRows.length === 1) {
    return {
      state: "claimed",
      leaseToken: claimedRows[0].lease_token,
      leaseExpiresAt: claimedRows[0].lease_expires_at,
      attemptCount: claimedRows[0].attempt_count || (existing.attempt_count || 1) + 1,
    };
  }

  // Another worker beat us to the takeover or finished concurrently
  const latest = await getFulfillmentLock(paymentIntent.id, { supabaseClient: adminSupabase });
  if (latest?.status === "completed") {
    return { state: "completed", lock: latest };
  }
  return { state: "processing", lock: latest || existing };
}

/**
 * Verifies lease ownership AND unexpired status, atomically renewing the lease TTL
 * before every side-effecting mutation so an expired lease can never execute
 * concurrently with a reclaimed worker.
 */
export async function verifyAndRenewLease(
  adminSupabase,
  paymentIntentId,
  leaseToken,
  options = {}
) {
  const leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  const nowFn = options.nowFn || (() => Date.now());
  const nowMs = nowFn();
  const nowIso = new Date(nowMs).toISOString();
  const newExpiresIso = new Date(nowMs + leaseTtlMs).toISOString();

  const { data: renewedRows, error } = await adminSupabase
    .from("payment_fulfillment_locks")
    .update({
      lease_expires_at: newExpiresIso,
      updated_at: nowIso,
    })
    .eq("payment_intent_id", paymentIntentId)
    .eq("lease_token", leaseToken)
    .eq("status", "processing")
    .gt("lease_expires_at", nowIso)
    .select("payment_intent_id, lease_token, lease_expires_at, status");

  if (error) {
    throw new Error(`Failed verifying/renewing fulfillment lease for ${paymentIntentId}: ${error.message}`);
  }

  if (!Array.isArray(renewedRows) || renewedRows.length !== 1) {
    throw new LeaseLostError(paymentIntentId);
  }

  return renewedRows[0];
}

/**
 * Atomically marks the lock completed ONLY if this worker still holds an active,
 * unexpired lease.
 */
export async function markLeaseCompleted(
  adminSupabase,
  paymentIntentId,
  leaseToken,
  resultJson,
  options = {}
) {
  const nowFn = options.nowFn || (() => Date.now());
  const nowIso = new Date(nowFn()).toISOString();

  const { data: completedRows, error } = await adminSupabase
    .from("payment_fulfillment_locks")
    .update({
      status: "completed",
      result_json: resultJson,
      last_error: null,
      completed_at: nowIso,
      updated_at: nowIso,
    })
    .eq("payment_intent_id", paymentIntentId)
    .eq("lease_token", leaseToken)
    .eq("status", "processing")
    .gt("lease_expires_at", nowIso)
    .select("*");

  if (error) {
    throw new Error(`Failed completing fulfillment lock for ${paymentIntentId}: ${error.message}`);
  }

  if (!Array.isArray(completedRows) || completedRows.length !== 1) {
    throw new LeaseLostError(paymentIntentId);
  }

  return completedRows[0];
}

/**
 * Releases the lease into 'failed' state so retries can recover immediately,
 * ONLY if this worker still owns the lease.
 */
export async function markLeaseFailed(
  adminSupabase,
  paymentIntentId,
  leaseToken,
  errorMessage,
  options = {}
) {
  const nowFn = options.nowFn || (() => Date.now());
  const nowIso = new Date(nowFn()).toISOString();

  try {
    await adminSupabase
      .from("payment_fulfillment_locks")
      .update({
        status: "failed",
        last_error: String(errorMessage || "Unknown fulfillment error").slice(0, 1000),
        updated_at: nowIso,
      })
      .eq("payment_intent_id", paymentIntentId)
      .eq("lease_token", leaseToken)
      .eq("status", "processing");
  } catch (releaseErr) {
    console.error("[Fulfillment] ⚠️ Failed updating lock status to failed:", releaseErr);
  }
}

/**
 * Deterministic Stripe idempotency key for a given PaymentIntent's logical
 * subscription mutation. Stable across retries of the exact same logical mutation.
 */
export function buildSubscriptionUpdateIdempotencyKey({
  paymentIntentId,
  subscriptionId,
  targetTier,
  targetExtraSlots,
  hasItemMutations,
}) {
  const scope = hasItemMutations ? "items_and_meta" : "meta_sync";
  return `esub_sub_${paymentIntentId}_${subscriptionId}_${targetTier || "keep"}_${targetExtraSlots}_${scope}`;
}

/**
 * Fulfills an existing-subscriber hardware purchase with persistent,
 * lease-protected concurrency control and crash-safe recovery:
 * - Acquires an exclusive PostgreSQL lease in `payment_fulfillment_locks`
 * - Verifies and renews lease ownership before every mutation and completion
 * - Updates Stripe subscription in-place using a stable idempotency key and clears legacy `extraItems` metadata
 * - Reconciles Supabase profile plan & tag_limit strictly from authoritative Stripe subscription items
 * - Records persistent hardware order in `orders` table (NO artificial tags created)
 * - Triggers idempotent transactional emails
 * - Records `admin_audit_logs` entry and marks lock completed
 */
export async function fulfillExistingSubscriberOrder(paymentIntentOrId, options = {}) {
  const stripe = options.stripeClient || defaultStripe;
  const adminSupabase = options.supabaseClient || getDefaultAdminSupabase();
  const sendNotifications = options.sendNotifications || sendNewOrderNotifications;
  const leaseOpts = {
    leaseTtlMs: options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS,
    nowFn: options.nowFn || (() => Date.now()),
    uuidFn: options.uuidFn || crypto.randomUUID,
  };

  let paymentIntent;
  if (typeof paymentIntentOrId === "string") {
    paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentOrId);
  } else {
    paymentIntent = paymentIntentOrId;
  }

  if (!paymentIntent || paymentIntent.status !== "succeeded") {
    throw new Error(
      "Cannot fulfill order: PaymentIntent " + paymentIntent?.id + " status is " + paymentIntent?.status
    );
  }

  const { metadata } = paymentIntent;
  if (metadata?.orderType !== "existing_subscriber_additional_hardware") {
    return { skipped: true, status: "skipped", reason: "Not an existing subscriber hardware order" };
  }

  const {
    userId,
    subscriptionId,
    targetTier,
    targetLimit: targetLimitStr,
    extraSlotsCount: extraSlotsCountStr,
    selectedOptionKey,
    itemsJson,
    hardwareTotalCents,
    shippingCents,
    shippingMethod,
    taxCents,
    prorationCents,
    shippingAddressJson,
  } = metadata;

  // ── 1. Acquire Persistent Concurrency-Safe Lease ───────────────────
  const leaseClaim = await claimFulfillmentLease(adminSupabase, paymentIntent, leaseOpts);

  if (leaseClaim.state === "completed") {
    console.log("[Fulfillment] ⏩ Already completed (lock) for PaymentIntent " + paymentIntent.id);
    return formatLockCompletedResult(leaseClaim.lock);
  }

  if (leaseClaim.state === "processing") {
    console.log("[Fulfillment] ⏳ Fulfillment already in progress by another worker for PaymentIntent " + paymentIntent.id);
    return {
      success: false,
      status: "processing",
      inProgress: true,
      paymentIntentId: paymentIntent.id,
      message: "Payment received. Order fulfillment is currently in progress.",
    };
  }

  const { leaseToken } = leaseClaim;

  try {
    // ── 1b. Backward-compatibility check for pre-migration fulfilled PIs ──
    const { data: existingAudit, error: auditCheckErr } = await adminSupabase
      .from("admin_audit_logs")
      .select("id, metadata")
      .eq("action", "EXISTING_SUBSCRIBER_HARDWARE_PURCHASE")
      .contains("metadata", { paymentIntentId: paymentIntent.id })
      .maybeSingle();

    if (auditCheckErr) {
      throw new Error("Failed checking historical audit log: " + auditCheckErr.message);
    }

    if (existingAudit) {
      const { data: priorOrder } = await adminSupabase
        .from("orders")
        .select("id, order_number")
        .eq("stripe_payment_id", paymentIntent.id)
        .maybeSingle();

      const legacyResult = {
        plan: existingAudit.metadata?.targetTier || targetTier || null,
        tagLimit: existingAudit.metadata?.targetLimit || parseInt(targetLimitStr, 10) || null,
        newTagLimit: existingAudit.metadata?.targetLimit || parseInt(targetLimitStr, 10) || null,
        itemsOrdered: existingAudit.metadata?.itemsCount || 0,
        tagsCount: existingAudit.metadata?.itemsCount || 0,
        orderId: priorOrder?.id || null,
        orderNumber: priorOrder?.order_number || null,
      };
      await markLeaseCompleted(adminSupabase, paymentIntent.id, leaseToken, legacyResult, leaseOpts);
      console.log("[Fulfillment] ⏩ Historical audit already fulfilled for PaymentIntent " + paymentIntent.id);
      return { success: true, status: "completed", duplicate: true, ...legacyResult };
    }

    // ── 2. Update Stripe Subscription (Lease-Verified + Stable Idempotency Key) ─
    let liveSubscription = null;
    let authoritativeCapacity = null;

    if (subscriptionId) {
      liveSubscription = await stripe.subscriptions.retrieve(subscriptionId);
      const needsSubscriptionChange =
        Boolean(selectedOptionKey) &&
        selectedOptionKey !== "none" &&
        selectedOptionKey !== "keep_current_no_slots";

      if (needsSubscriptionChange) {
        const catalogValidation = validateStripeCatalogConfig();
        if (!catalogValidation.valid) {
          throw new Error(
            `Stripe ${catalogValidation.mode} catalog configuration is incomplete for subscription update (missing: ${catalogValidation.missing.join(", ") || "none"}, invalid: ${catalogValidation.invalid.join(", ") || "none"})`
          );
        }

        const catalog = getStripeCatalog();
        const interval =
          liveSubscription.items?.data?.find((i) => i?.price?.recurring?.interval)?.price?.recurring
            ?.interval === "year"
            ? "year"
            : "month";

        const baseItem = liveSubscription.items.data.find((i) =>
          ["starter", "plus", "elite"].some(
            (tierKey) => catalog[tierKey]?.[interval]?.priceId === i.price.id
          )
        );

        const extraPriceId = catalog.extra_items?.[interval]?.priceId;
        const extraItem = liveSubscription.items.data.find(
          (i) => extraPriceId && i.price.id === extraPriceId
        );

        const targetExtraSlots = parseInt(extraSlotsCountStr, 10) || 0;
        const targetTierPriceId = catalog[targetTier]?.[interval]?.priceId;
        const newItems = [];

        if (baseItem && targetTierPriceId && baseItem.price.id !== targetTierPriceId) {
          newItems.push({
            id: baseItem.id,
            price: targetTierPriceId,
          });
        }

        if (targetExtraSlots > 0) {
          if (extraItem) {
            if (extraItem.quantity !== targetExtraSlots) {
              newItems.push({
                id: extraItem.id,
                quantity: targetExtraSlots,
              });
            }
          } else {
            if (!extraPriceId) {
              throw new Error(`Stripe extra-item price ID is not configured for ${interval} interval`);
            }
            newItems.push({
              price: extraPriceId,
              quantity: targetExtraSlots,
            });
          }
        } else if (extraItem) {
          newItems.push({
            id: extraItem.id,
            deleted: true,
          });
        }

        const expectedBillingCycle = interval === "year" ? "yearly" : "monthly";
        const hasStaleLegacyExtraItems =
          liveSubscription.metadata?.extraItems !== undefined &&
          liveSubscription.metadata?.extraItems !== "";
        const metadataNeedsSync =
          liveSubscription.metadata?.plan !== targetTier ||
          liveSubscription.metadata?.billingCycle !== expectedBillingCycle ||
          liveSubscription.metadata?.extraSlots !== targetExtraSlots.toString() ||
          liveSubscription.metadata?.lastPaymentIntent !== paymentIntent.id ||
          hasStaleLegacyExtraItems;

        if (newItems.length > 0 || metadataNeedsSync) {
          // Verify & renew lease immediately before Stripe mutation
          await verifyAndRenewLease(adminSupabase, paymentIntent.id, leaseToken, leaseOpts);

          const updatePayload = {
            proration_behavior: "none",
            metadata: {
              plan: targetTier,
              billingCycle: expectedBillingCycle,
              extraSlots: targetExtraSlots.toString(),
              // Clear legacy initial-checkout key so Stripe merges never retain stale extraItems
              extraItems: "",
              lastPaymentIntent: paymentIntent.id,
            },
          };
          if (newItems.length > 0) {
            updatePayload.items = newItems;
          }

          const idempotencyKey = buildSubscriptionUpdateIdempotencyKey({
            paymentIntentId: paymentIntent.id,
            subscriptionId,
            targetTier,
            targetExtraSlots,
            hasItemMutations: newItems.length > 0,
          });

          liveSubscription = await stripe.subscriptions.update(subscriptionId, updatePayload, {
            idempotencyKey,
          });
          console.log(
            "[Fulfillment] ✅ Updated Stripe subscription " + subscriptionId + " items:",
            newItems
          );
        } else {
          console.log(
            "[Fulfillment] ⏩ Stripe subscription " + subscriptionId + " already matches target state"
          );
        }
      }

      const resolved = await resolveAuthoritativeCapacityWithStripeLookup(liveSubscription, stripe);
      liveSubscription = resolved.subscription;
      authoritativeCapacity = resolved.capacity;
    }

    // ── 3. Update Supabase Profile Entitlements (Authoritative Stripe Capacity) ─
    await verifyAndRenewLease(adminSupabase, paymentIntent.id, leaseToken, leaseOpts);

    const profileUpdates = {
      updated_at: new Date(leaseOpts.nowFn()).toISOString(),
    };

    let resolvedPlan = targetTier || null;
    let resolvedTagLimit = null;

    if (authoritativeCapacity?.resolved) {
      resolvedPlan = authoritativeCapacity.plan;
      resolvedTagLimit = authoritativeCapacity.totalCapacity;
      profileUpdates.plan = resolvedPlan;
      profileUpdates.tag_limit = resolvedTagLimit;
    } else if (subscriptionId) {
      // Safeguard: never overwrite customer capacity using potentially stale metadata
      // if authoritative Stripe line items could not be resolved.
      console.warn(
        "[Fulfillment] ⚠️ Could not resolve authoritative Stripe items for " +
          subscriptionId +
          " (" +
          (authoritativeCapacity?.reason || "unknown") +
          "); preserving existing profile capacity."
      );
    }

    if (Object.keys(profileUpdates).length > 1) {
      const { error: profileErr } = await adminSupabase
        .from("profiles")
        .update(profileUpdates)
        .eq("id", userId);

      if (profileErr) {
        console.error("[Fulfillment] ❌ Failed to update profile " + userId + ":", profileErr);
        throw new Error("Failed to update customer profile: " + profileErr.message);
      }
    }

    // ── 4. Record Hardware Order in orders table (NO artificial tags!) ──
    let items = [];
    try {
      items = JSON.parse(itemsJson || "[]");
    } catch (err) {
      console.error("[Fulfillment] Error parsing itemsJson:", err);
    }

    let shippingAddress = null;
    try {
      const parsed = JSON.parse(shippingAddressJson || "{}");
      if (parsed && (parsed.line1 || parsed.street || parsed.city || parsed.postal_code || parsed.zip)) {
        shippingAddress = parsed;
      }
    } catch {}

    const { data: customerProfile } = await adminSupabase
      .from("profiles")
      .select(
        "name, email, plan, tag_limit, shipping_name, shipping_street, shipping_city, shipping_state, shipping_zip, shipping_country"
      )
      .eq("id", userId)
      .single();

    if (resolvedTagLimit == null && customerProfile?.tag_limit != null) {
      resolvedTagLimit = customerProfile.tag_limit;
    }
    if (!resolvedPlan && customerProfile?.plan) {
      resolvedPlan = customerProfile.plan;
    }

    const piShippingAddr = paymentIntent.shipping?.address || null;
    const hasPiShipping = Boolean(
      piShippingAddr && (piShippingAddr.line1 || piShippingAddr.city || piShippingAddr.postal_code)
    );

    let orderShippingAddress;
    if (shippingAddress) {
      orderShippingAddress = {
        name: (
          shippingAddress.name ||
          paymentIntent.shipping?.name ||
          customerProfile?.shipping_name ||
          customerProfile?.name ||
          "Customer"
        ).trim(),
        line1: (shippingAddress.line1 || shippingAddress.street || "").trim(),
        line2: (shippingAddress.line2 || "").trim(),
        city: (shippingAddress.city || "").trim(),
        state: (shippingAddress.state || "").trim(),
        postal_code: (shippingAddress.postal_code || shippingAddress.zip || "").trim(),
        country: (shippingAddress.country || "US").trim(),
      };
    } else if (hasPiShipping) {
      orderShippingAddress = {
        name: (
          paymentIntent.shipping?.name ||
          customerProfile?.shipping_name ||
          customerProfile?.name ||
          "Customer"
        ).trim(),
        line1: (piShippingAddr.line1 || "").trim(),
        line2: (piShippingAddr.line2 || "").trim(),
        city: (piShippingAddr.city || "").trim(),
        state: (piShippingAddr.state || "").trim(),
        postal_code: (piShippingAddr.postal_code || "").trim(),
        country: (piShippingAddr.country || "US").trim(),
      };
    } else {
      orderShippingAddress = {
        name: (customerProfile?.shipping_name || customerProfile?.name || "Customer").trim(),
        line1: (customerProfile?.shipping_street || "").trim(),
        line2: "",
        city: (customerProfile?.shipping_city || "").trim(),
        state: (customerProfile?.shipping_state || "").trim(),
        postal_code: (customerProfile?.shipping_zip || "").trim(),
        country: (customerProfile?.shipping_country || "US").trim(),
      };
    }

    const formattedItems = items.map(normalizeOrderItem);
    if (items.length > 0 && formattedItems.some((it) => !it)) {
      throw new Error("Invalid hardware item data on PaymentIntent " + paymentIntent.id);
    }

    let orderRecord = null;
    if (formattedItems.length > 0) {
      const { data: existingOrder, error: existingOrderErr } = await adminSupabase
        .from("orders")
        .select("*")
        .eq("stripe_payment_id", paymentIntent.id)
        .maybeSingle();

      if (existingOrderErr) {
        throw new Error(
          "Failed checking existing order for PaymentIntent " +
            paymentIntent.id +
            ": " +
            existingOrderErr.message
        );
      }

      if (!existingOrder) {
        // Verify & renew lease immediately before inserting order
        await verifyAndRenewLease(adminSupabase, paymentIntent.id, leaseToken, leaseOpts);

        const orderNumber = "B2M-ORD-" + Date.now().toString().slice(-6);
        const itemSubtotal = Number(formattedItems.reduce((s, it) => s + it.amount, 0).toFixed(2));
        const metaSubtotalCents = parseInt(hardwareTotalCents || "", 10);
        const subtotal =
          Number.isFinite(metaSubtotalCents) && metaSubtotalCents > 0
            ? Number((metaSubtotalCents / 100).toFixed(2))
            : itemSubtotal;
        const shipping = Number((parseInt(shippingCents || "0", 10) / 100).toFixed(2));
        const tax = Number((parseInt(taxCents || "0", 10) / 100).toFixed(2));
        const proration = Number((parseInt(prorationCents || "0", 10) / 100).toFixed(2));
        const totalPaid = Number(
          ((paymentIntent.amount_received || paymentIntent.amount) / 100).toFixed(2)
        );

        const orderData = {
          order_number: orderNumber,
          stripe_payment_id: paymentIntent.id,
          user_id: userId,
          customer_name: customerProfile?.name || orderShippingAddress.name || "Customer",
          customer_email: customerProfile?.email,
          shipping_address: orderShippingAddress,
          items: formattedItems,
          hardware_subtotal: subtotal,
          subscription_charges: proration,
          shipping_cost: shipping,
          shipping_method: (shippingMethod || "").trim() || "Standard Economy",
          tax_amount: tax,
          total_amount: totalPaid,
          stripe_payment_intent_id: paymentIntent.id,
          stripe_subscription_id: subscriptionId,
          order_type: "existing_subscriber_hardware",
          payment_status: "paid",
          fulfillment_status: "unfulfilled",
        };

        const { data: createdOrder, error: orderErr } = await adminSupabase
          .from("orders")
          .insert(orderData)
          .select("*")
          .single();

        if (orderErr) {
          if (orderErr.code === "23505") {
            console.log(
              "[Fulfillment] ⏩ Duplicate order insert prevented by unique constraint for PaymentIntent " +
                paymentIntent.id
            );
            const { data: refetchedOrder } = await adminSupabase
              .from("orders")
              .select("*")
              .eq("stripe_payment_id", paymentIntent.id)
              .maybeSingle();
            orderRecord = refetchedOrder || null;
          } else {
            console.error("[Fulfillment] ❌ Error inserting order for existing subscriber:", orderErr);
            throw new Error(
              "Failed to insert order for PaymentIntent " + paymentIntent.id + ": " + orderErr.message
            );
          }
        } else {
          orderRecord = createdOrder;
          console.log("[Fulfillment] 🛍️ Created order " + orderNumber + " for existing subscriber " + userId);
        }
      } else {
        orderRecord = existingOrder;
        console.log(
          "[Fulfillment] ⏩ Order already recorded (" +
            existingOrder.order_number +
            ") for PaymentIntent " +
            paymentIntent.id
        );
      }

      // Verify & renew lease before sending transactional emails
      // (sendNewOrderNotifications enforces per-order idempotency in admin_audit_logs + Resend Idempotency-Key,
      // so recovering after a crash between order creation and email delivery still sends exactly once.)
      if (orderRecord) {
        await verifyAndRenewLease(adminSupabase, paymentIntent.id, leaseToken, leaseOpts);
        await sendNotifications(orderRecord, {
          supabase: adminSupabase,
          actorId: userId,
          planName: resolvedPlan || customerProfile?.plan || null,
          billingCycle: authoritativeCapacity?.interval === "year" ? "yearly" : authoritativeCapacity?.interval === "month" ? "monthly" : null,
        });
      }
    }

    // ── 5. Verify Lease, Record Audit Log, and Mark Lock Completed ──────
    await verifyAndRenewLease(adminSupabase, paymentIntent.id, leaseToken, leaseOpts);

    const totalHardwareUnits = formattedItems.reduce((sum, it) => sum + (Number(it.quantity) || 0), 0);
    const finalResult = {
      plan: resolvedPlan,
      tagLimit: resolvedTagLimit,
      newTagLimit: resolvedTagLimit,
      itemsOrdered: totalHardwareUnits || formattedItems.length,
      tagsCount: totalHardwareUnits || formattedItems.length,
      orderId: orderRecord?.id || null,
      orderNumber: orderRecord?.order_number || null,
    };

    const { data: postAuditCheck } = await adminSupabase
      .from("admin_audit_logs")
      .select("id")
      .eq("action", "EXISTING_SUBSCRIBER_HARDWARE_PURCHASE")
      .contains("metadata", { paymentIntentId: paymentIntent.id })
      .maybeSingle();

    if (!postAuditCheck) {
      await adminSupabase.from("admin_audit_logs").insert({
        admin_id: userId,
        action: "EXISTING_SUBSCRIBER_HARDWARE_PURCHASE",
        target_type: "subscription",
        target_id: subscriptionId || userId,
        metadata: {
          paymentIntentId: paymentIntent.id,
          userId,
          targetTier: resolvedPlan,
          targetLimit: resolvedTagLimit,
          amountPaidCents: paymentIntent.amount_received || paymentIntent.amount,
          itemsCount: totalHardwareUnits || formattedItems.length,
          orderId: orderRecord?.id || null,
          orderNumber: orderRecord?.order_number || null,
        },
      });
    }

    await markLeaseCompleted(adminSupabase, paymentIntent.id, leaseToken, finalResult, leaseOpts);

    return {
      success: true,
      status: "completed",
      duplicate: false,
      ...finalResult,
    };
  } catch (err) {
    if (err?.code === "FULFILLMENT_LEASE_LOST") {
      // Do NOT mark the lock failed — another worker owns it or already completed it.
      const latestLock = await getFulfillmentLock(paymentIntent.id, { supabaseClient: adminSupabase });
      if (latestLock?.status === "completed") {
        console.log(
          "[Fulfillment] ⏩ Lease superseded by completed fulfillment for PaymentIntent " + paymentIntent.id
        );
        return formatLockCompletedResult(latestLock);
      }
      console.warn(
        "[Fulfillment] ⚠️ Lease lost while processing PaymentIntent " + paymentIntent.id + "; yielding to active owner."
      );
      return {
        success: false,
        status: "processing",
        inProgress: true,
        paymentIntentId: paymentIntent.id,
        message: "Payment received. Order fulfillment is currently being finalized.",
      };
    }

    await markLeaseFailed(adminSupabase, paymentIntent.id, leaseToken, err.message, leaseOpts);
    throw err;
  }
}

export { resolveAuthoritativeSubscriptionCapacity };
