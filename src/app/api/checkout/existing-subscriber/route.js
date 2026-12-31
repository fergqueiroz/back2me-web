import Stripe from "stripe";
import { createClient, createAdminClient } from "@/lib/supabase/server";
import { REUSABLE_PRICES, TAX_CODES } from "@/lib/stripe-catalog";
import { calculateSubscriptionRecommendation, formatCents } from "@/lib/subscription-recommendation";
import { calculateShippingRate } from "@/lib/shipping-zones";
import { resolveAuthoritativeSubscriptionCapacity } from "@/lib/subscription-capacity";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

/**
 * Resolves the authoritative billing interval ('year' | 'month') from a live Stripe subscription.
 * Returns null if the interval cannot be verified — never silently defaults to 'month'.
 */
function resolveSubscriptionBillingInterval(sub) {
  const itemInterval = (sub?.items?.data || [])
    .map(i => i?.price?.recurring?.interval)
    .find(iv => iv === "year" || iv === "month");
  if (itemInterval) return itemInterval;

  const metaCycle = String(sub?.metadata?.billingCycle || "").trim().toLowerCase();
  if (metaCycle === "yearly" || metaCycle === "year") return "year";
  if (metaCycle === "monthly" || metaCycle === "month") return "month";
  return null;
}

/**
 * Resolves current billing period bounds supporting both Stripe Dahlia (item-level period fields)
 * and legacy Stripe subscription-level period fields.
 */
function resolveSubscriptionPeriodBounds(sub) {
  const firstItem = sub?.items?.data?.[0] || null;
  const rawStart = sub?.current_period_start ?? firstItem?.current_period_start;
  const rawEnd = sub?.current_period_end ?? firstItem?.current_period_end;
  const periodStart = Number(rawStart);
  const periodEnd = Number(rawEnd);
  const valid = Number.isFinite(periodStart) && Number.isFinite(periodEnd) && periodEnd > periodStart;
  return { valid, periodStart, periodEnd };
}

async function authenticateRequestUser(request) {
  const supabase = await createClient();
  let { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    const authHeader = request.headers.get("authorization");
    if (authHeader && authHeader.startsWith("Bearer ")) {
      const token = authHeader.substring(7);
      const { data: { user: tokenUser } } = await supabase.auth.getUser(token);
      user = tokenUser;
    }
  }
  return user;
}

/**
 * GET /api/checkout/existing-subscriber
 * Securely retrieves the authenticated subscriber's live Stripe subscription interval,
 * current recurring charges, and billing period bounds for /dashboard/order.
 */
export async function GET(request) {
  try {
    const user = await authenticateRequestUser(request);
    if (!user) {
      return Response.json({ error: "Authentication required." }, { status: 401 });
    }

    const adminSupabase = createAdminClient();
    const { data: profile, error: profileErr } = await adminSupabase
      .from("profiles")
      .select("id, plan, plan_status, subscription_id, tag_limit")
      .eq("id", user.id)
      .single();

    if (profileErr || !profile) {
      return Response.json({ error: "Customer profile not found." }, { status: 404 });
    }

    if (profile.plan_status !== "active" || !profile.subscription_id) {
      return Response.json({
        isActiveSubscriber: false,
        plan: profile.plan || null,
        planStatus: profile.plan_status || null,
        tagLimit: profile.tag_limit || 0,
      });
    }

    let sub;
    try {
      sub = await stripe.subscriptions.retrieve(profile.subscription_id);
    } catch (fetchSubErr) {
      console.error("[ExistingSubscriberGET] Failed to retrieve Stripe subscription:", fetchSubErr.message);
      return Response.json(
        { error: "Unable to verify your current subscription billing details from Stripe. Please try again." },
        { status: 502 }
      );
    }

    const interval = resolveSubscriptionBillingInterval(sub);
    if (!interval) {
      return Response.json(
        { error: "Unable to determine your subscription billing interval from Stripe." },
        { status: 502 }
      );
    }

    const periodBounds = resolveSubscriptionPeriodBounds(sub);
    const authoritativeCapacity = resolveAuthoritativeSubscriptionCapacity(sub);
    const currentRecurringCostCents = (sub.items?.data || []).reduce(
      (sum, item) => sum + ((Number(item.price?.unit_amount) || 0) * (Number(item.quantity) || 1)),
      0
    );
    const cycleLabel = interval === "year" ? "year" : "month";

    return Response.json({
      isActiveSubscriber: sub.status === "active" || sub.status === "trialing",
      subscriptionId: sub.id,
      subscriptionStatus: sub.status,
      plan: authoritativeCapacity.resolved ? authoritativeCapacity.plan : (profile.plan || "starter"),
      tagLimit: authoritativeCapacity.resolved ? authoritativeCapacity.totalCapacity : (profile.tag_limit || 3),
      billingCycle: interval,
      currentRecurringCostCents,
      currentRecurringFormatted: `${formatCents(currentRecurringCostCents, interval)}/${cycleLabel}`,
      currentPeriodStart: periodBounds.valid ? periodBounds.periodStart : null,
      currentPeriodEnd: periodBounds.valid ? periodBounds.periodEnd : null,
    });
  } catch (err) {
    console.error("[ExistingSubscriberGET] Error:", err);
    return Response.json(
      { error: err.message || "Failed to load subscription billing details." },
      { status: 500 }
    );
  }
}

export async function POST(request) {
  try {
    const body = await request.json();
    const {
      items = [],
      shippingInfo = {},
      selectedOptionKey = null,
      quoteOnly = false
    } = body;

    // ── 1. Authentication Check ──────────────────────────────────────
    const user = await authenticateRequestUser(request);

    if (!user) {
      return Response.json(
        { error: "Authentication required to purchase additional hardware." },
        { status: 401 }
      );
    }

    // ── 2. Load Customer Profile & Active Subscription ───────────────
    const adminSupabase = createAdminClient();
    const { data: profile, error: profileErr } = await adminSupabase
      .from("profiles")
      .select("*")
      .eq("id", user.id)
      .single();

    if (profileErr || !profile) {
      return Response.json({ error: "Customer profile not found." }, { status: 404 });
    }

    if (profile.plan_status !== "active" || !profile.subscription_id) {
      return Response.json(
        { error: "Active subscription required. Please activate or subscribe first." },
        { status: 400 }
      );
    }

    // Retrieve active Stripe subscription
    let sub;
    try {
      sub = await stripe.subscriptions.retrieve(profile.subscription_id);
    } catch (fetchSubErr) {
      return Response.json(
        { error: "Could not retrieve existing subscription from Stripe." },
        { status: 400 }
      );
    }

    if (sub.status !== "active" && sub.status !== "trialing") {
      return Response.json(
        { error: "Your subscription is currently " + sub.status + ". Please resolve billing issues first." },
        { status: 400 }
      );
    }

    // Determine interval authoritatively from Stripe subscription (never silently default to monthly)
    const interval = resolveSubscriptionBillingInterval(sub);
    if (!interval) {
      return Response.json(
        { error: "Unable to verify your subscription billing interval from Stripe. Please try again." },
        { status: 502 }
      );
    }

    // ── 3. Query Customer Active Slot Usage & Paid Order Reservation ─
    const { count: activeSlotsCount } = await adminSupabase
      .from("tags")
      .select("id", { count: "exact", head: true })
      .eq("user_id", user.id)
      .neq("status", "deactivated");

    // Internal capacity reservation for purchased unactivated products
    let totalPurchasedItemsCount = 0;
    try {
      const { data: customerOrders } = await adminSupabase
        .from("orders")
        .select("items")
        .eq("user_id", user.id)
        .eq("payment_status", "paid");

      (customerOrders || []).forEach(o => {
        (o.items || []).forEach(it => {
          totalPurchasedItemsCount += (it.quantity || 0);
        });
      });
    } catch {}

    const activatedCount = activeSlotsCount || 0;
    const currentSlotsUsed = Math.max(activatedCount, totalPurchasedItemsCount);
    const authoritativeCapacity = resolveAuthoritativeSubscriptionCapacity(sub);
    const currentPlan = authoritativeCapacity.resolved ? authoritativeCapacity.plan : (profile.plan || "starter");
    const currentLimit = authoritativeCapacity.resolved ? authoritativeCapacity.totalCapacity : (profile.tag_limit || 3);

    // ── 4. Validate Hardware Items ───────────────────────────────────
    const hardwareItems = (items || []).filter(item => (item.quantity || 0) > 0);
    const totalHardwareCount = hardwareItems.reduce((sum, item) => sum + item.quantity, 0);

    if (totalHardwareCount === 0) {
      return Response.json(
        { error: "Please select at least one physical product to order." },
        { status: 400 }
      );
    }

    const hardwareTotalCents = hardwareItems.reduce(
      (sum, item) => sum + (Math.round(Number(item.price) * 100) * item.quantity),
      0
    );

    // ── Server-Side Stock Validation (Quantity-Based Reservation) ──
    try {
      const { data: skus } = await adminSupabase.from('inventory_skus').select('*');
      const { data: unfulfilledOrders } = await adminSupabase
        .from('orders')
        .select('items')
        .eq('payment_status', 'paid')
        .neq('fulfillment_status', 'shipped')
        .neq('fulfillment_status', 'cancelled');

      const reservedMap = {};
      (unfulfilledOrders || []).forEach(o => {
        (o.items || []).forEach(it => {
          const unscanned = Math.max(0, (it.quantity || 0) - (it.scanned_quantity || 0));
          if (unscanned > 0) {
            const k = `${(it.type || '').toLowerCase()}_${(it.color || '').toLowerCase()}${it.size ? `_${it.size}` : ''}`;
            reservedMap[k] = (reservedMap[k] || 0) + unscanned;
          }
        });
      });

      for (const item of hardwareItems) {
        const type = (item.type || 'wristband').toLowerCase();
        const color = (item.color || 'orange').toLowerCase();
        const size = item.size ? item.size.toLowerCase() : null;
        const k = `${type}_${color}${size ? `_${size}` : ''}`;

        const matchedSku = (skus || []).find(s =>
          (s.type || '').toLowerCase() === type &&
          (s.color || '').toLowerCase() === color &&
          (!size || !s.size || (s.size || '').toLowerCase() === size)
        );

        if (matchedSku) {
          const physicalStock = Math.max(0, matchedSku.stock_level || 0);
          const reserved = reservedMap[k] || 0;
          const available = Math.max(0, physicalStock - reserved);

          if (item.quantity > available) {
            return Response.json(
              { error: `Insufficient inventory for ${item.name}. Only ${available} item(s) available online.` },
              { status: 400 }
            );
          }
        }
      }
    } catch (stockCheckErr) {
      console.warn('[ExistingSubscriberCheckout] Stock validation notice:', stockCheckErr.message);
    }

    // ── 5. Run Intelligent Recommendation Engine ─────────────────────
    const recommendation = calculateSubscriptionRecommendation({
      currentPlan,
      billingCycle: interval,
      activeSlotsCount: currentSlotsUsed,
      currentTagLimit: currentLimit,
      newHardwareCount: totalHardwareCount,
    });

    // ── 6. Handle Subscription Option Selection ──────────────────────
    let chosenOption = null;

    if (recommendation.needsSubscriptionChange) {
      if (quoteOnly || !selectedOptionKey) {
        return Response.json({
          quoteOnly: true,
          recommendation,
          hardwareTotalCents,
          totalHardwareCount,
          activeSlotsCount: currentSlotsUsed,
          currentTagLimit: currentLimit,
        });
      }

      chosenOption = recommendation.options.find(o => o.key === selectedOptionKey);
      if (!chosenOption) {
        return Response.json(
          { 
            error: "Please select one of the available subscription options.",
            availableOptions: recommendation.options.map(o => o.key)
          },
          { status: 400 }
        );
      }
    }

    // ── 7. Shipping Address & Authoritative Free Shipping Rule ───────
    const submittedAddr = shippingInfo?.address || shippingInfo?.customerAddress || null;
    const hasSubmittedAddress = Boolean(
      submittedAddr && (
        submittedAddr.line1 || submittedAddr.street || submittedAddr.city || submittedAddr.postal_code || submittedAddr.zip
      )
    );

    const recipientName = (
      shippingInfo?.customerName ||
      shippingInfo?.name ||
      submittedAddr?.name ||
      profile.shipping_name ||
      profile.name ||
      "Customer"
    ).trim();

    const shippingAddress = hasSubmittedAddress
      ? {
          line1: (submittedAddr.line1 || submittedAddr.street || "").trim(),
          line2: (submittedAddr.line2 || "").trim(),
          city: (submittedAddr.city || "").trim(),
          state: (submittedAddr.state || "").trim(),
          postal_code: (submittedAddr.postal_code || submittedAddr.zip || "").trim(),
          country: (submittedAddr.country || "US").trim(),
        }
      : {
          line1: (profile.shipping_street || "").trim(),
          line2: "",
          city: (profile.shipping_city || "").trim(),
          state: (profile.shipping_state || "").trim(),
          postal_code: (profile.shipping_zip || "").trim(),
          country: (profile.shipping_country || "US").trim(),
        };

    const stripeShippingAddress = {
      line1: shippingAddress.line1,
      ...(shippingAddress.line2 ? { line2: shippingAddress.line2 } : {}),
      city: shippingAddress.city,
      state: shippingAddress.state,
      postal_code: shippingAddress.postal_code,
      country: shippingAddress.country,
    };

    const shippingAddressSnapshot = {
      name: recipientName,
      line1: shippingAddress.line1,
      line2: shippingAddress.line2,
      city: shippingAddress.city,
      state: shippingAddress.state,
      postal_code: shippingAddress.postal_code,
      country: shippingAddress.country,
    };

    const requestedMethod = shippingInfo?.methodName || shippingInfo?.method || "standard";
    const shippingRate = calculateShippingRate({
      country: shippingAddress.country,
      method: requestedMethod,
      hardwareSubtotalCents: hardwareTotalCents,
    });
    const shippingMethod = shippingRate.methodName;
    const shippingTotalCents = shippingRate.shippingCents;

    // ── 8. Subscription Proration Calculation (Dahlia + Legacy Period Support) ──
    const periodBounds = resolveSubscriptionPeriodBounds(sub);
    let prorationCents = 0;

    if (chosenOption && chosenOption.priceDifferenceCents > 0) {
      if (!periodBounds.valid) {
        return Response.json(
          { error: "Unable to verify your current subscription billing period for proration calculation. Please try again." },
          { status: 502 }
        );
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const periodSeconds = periodBounds.periodEnd - periodBounds.periodStart;
      const remainingSeconds = Math.min(periodSeconds, Math.max(0, periodBounds.periodEnd - nowSec));
      const fractionRemaining = remainingSeconds / periodSeconds;
      prorationCents = Math.round(chosenOption.priceDifferenceCents * fractionRemaining);

      if (!Number.isFinite(prorationCents) || prorationCents < 0) {
        return Response.json(
          { error: "Failed to calculate valid subscription proration amount." },
          { status: 500 }
        );
      }
    }

    // ── 9. Automatic Tax Calculation with Stripe Tax ──────────────────
    let calculatedTaxCents = 0;
    let taxBreakdown = [];

    try {
      const taxLineItems = [
        {
          amount: hardwareTotalCents,
          reference: "hardware_items",
          tax_code: TAX_CODES.hardware,
          tax_behavior: "exclusive",
        }
      ];

      if (prorationCents > 0) {
        taxLineItems.push({
          amount: prorationCents,
          reference: "sub_proration",
          tax_code: TAX_CODES.subscription,
          tax_behavior: "exclusive",
        });
      }

      const taxCalculationParams = {
        currency: "usd",
        customer_details: {
          address: stripeShippingAddress,
          address_source: "shipping",
        },
        line_items: taxLineItems,
      };

      if (shippingTotalCents > 0) {
        taxCalculationParams.shipping_cost = {
          amount: shippingTotalCents,
          tax_code: TAX_CODES.shipping,
          tax_behavior: "exclusive",
        };
      }

      const taxCalc = await stripe.tax.calculations.create(taxCalculationParams);
      calculatedTaxCents = taxCalc.tax_amount_exclusive || 0;
      taxBreakdown = (taxCalc.tax_breakdown || []).map(tb => ({
        amount: tb.amount,
        rate: tb.tax_rate_details?.percentage_decimal,
        displayName: tb.tax_rate_details?.display_name || "Sales Tax",
        reason: tb.taxability_reason,
      }));
    } catch (taxErr) {
      console.warn("[ExistingSubscriberCheckout] Tax calculation fallback:", taxErr.message);
      // Fallback: Virginia standard 6% on hardware if in VA
      if (shippingAddress.state === "VA" || shippingAddress.state === "Virginia") {
        calculatedTaxCents = Math.round(hardwareTotalCents * 0.06);
      }
    }

    // ── 10. Total Due Today ──────────────────────────────────────────
    const totalDueTodayCents = hardwareTotalCents + shippingTotalCents + calculatedTaxCents + prorationCents;
    if (!Number.isFinite(totalDueTodayCents) || totalDueTodayCents <= 0) {
      return Response.json(
        { error: "Invalid total order amount calculated. Please refresh and try again." },
        { status: 500 }
      );
    }

    // ── 11. Create Dedicated Stripe PaymentIntent ─────────────────────
    const targetTier = chosenOption ? chosenOption.tierKey : (profile.plan || "starter");
    const targetLimit = chosenOption ? chosenOption.totalCapacity : currentLimit;
    const extraSlotsCount = chosenOption ? chosenOption.extraSlotsCount : 0;

    const paymentIntent = await stripe.paymentIntents.create({
      amount: totalDueTodayCents,
      currency: "usd",
      customer: profile.stripe_customer_id,
      automatic_payment_methods: { enabled: true },
      ...(shippingAddress.line1 ? {
        shipping: {
          name: recipientName,
          address: stripeShippingAddress,
        }
      } : {}),
      metadata: {
        orderType: "existing_subscriber_additional_hardware",
        userId: user.id,
        subscriptionId: sub.id,
        selectedOptionKey: selectedOptionKey || "none",
        targetTier,
        targetLimit: targetLimit.toString(),
        extraSlotsCount: extraSlotsCount.toString(),
        hardwareTotalCents: hardwareTotalCents.toString(),
        shippingCents: shippingTotalCents.toString(),
        shippingMethod,
        taxCents: calculatedTaxCents.toString(),
        prorationCents: prorationCents.toString(),
        itemsJson: JSON.stringify(hardwareItems),
        shippingAddressJson: JSON.stringify(shippingAddressSnapshot),
      },
    });

    return Response.json({
      clientSecret: paymentIntent.client_secret,
      paymentIntentId: paymentIntent.id,
      amountDue: totalDueTodayCents,
      recommendation,
      breakdown: {
        hardwareSubtotal: hardwareTotalCents,
        shipping: shippingTotalCents,
        shippingMethod,
        shippingZoneName: shippingRate.zoneName,
        tax: calculatedTaxCents,
        taxBreakdown,
        proration: prorationCents,
        totalDueToday: totalDueTodayCents,
        currentRecurringCostCents: recommendation.currentRecurringCostCents,
        currentRecurringFormatted: recommendation.currentRecurringFormatted,
        futureRecurringCostCents: chosenOption ? chosenOption.recurringCostCents : recommendation.currentRecurringCostCents,
        futureRecurringFormatted: chosenOption ? chosenOption.recurringCostFormatted : recommendation.currentRecurringFormatted,
        futurePlanName: chosenOption ? chosenOption.tierName : recommendation.currentPlanName,
        futureBillingCycle: interval,
        futureExtraSlots: extraSlotsCount,
        subscriptionChanged: Boolean(chosenOption),
        renewalDateIso: periodBounds.valid ? new Date(periodBounds.periodEnd * 1000).toISOString() : null,
      },
    });

  } catch (err) {
    console.error("[ExistingSubscriberCheckout] Error:", err);
    return Response.json(
      { error: err.message || "Failed to process hardware purchase." },
      { status: 500 }
    );
  }
}
