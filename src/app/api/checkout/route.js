import Stripe from "stripe";
import { createClient, createAdminClient } from "@/lib/supabase/server";
import { REUSABLE_PRICES, TAX_CODES } from "@/lib/stripe-catalog";

const secretKey = process.env.STRIPE_SECRET_KEY;
if (!secretKey || !secretKey.startsWith("sk_test_")) {
  console.warn("WARNING: Stripe secret key is not a test key. Strict Sandbox enforcement active.");
}

const stripe = new Stripe(secretKey);

// Map<email, { count: number, windowStart: number }>
const checkoutFailures = new Map();
const FAILURE_WINDOW_MS = 60 * 60 * 1000; // 1 hour
const FAILURE_ALERT_THRESHOLD = 3;

async function sendAdminSMS(message) {
  if (process.env.ADMIN_PHONE_NUMBER && process.env.TWILIO_PHONE_NUMBER) {
    try {
      const twilio = (await import("twilio")).default;
      const client = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
      await client.messages.create({
        body: message,
        from: process.env.TWILIO_PHONE_NUMBER,
        to: process.env.ADMIN_PHONE_NUMBER,
      });
    } catch {
      // Never block checkout on alerting error
    }
  }
}

export async function POST(request) {
  let attemptEmail = null;

  try {
    const body = await request.json();
    const { 
      items, 
      plan = "starter", 
      billingCycle = "monthly", 
      shippingInfo,
      checkoutAttemptId,
      existingSubscriptionId
    } = body;

    const attemptId = checkoutAttemptId || ("att_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8));
    attemptEmail = shippingInfo?.customerEmail || shippingInfo?.address?.email || null;
    const customerName = shippingInfo?.customerName || shippingInfo?.address?.name || null;

    // ── 1. Validate required contact and address data ─────────────
    if (!attemptEmail || !customerName) {
      return Response.json(
        { error: "Customer name and email are required" },
        { status: 400 }
      );
    }

    // ── 2. Mandatory Authentication Enforcement ───────────────────
    const supabase = await createClient();
    let { data: { user: authenticatedUser } } = await supabase.auth.getUser();

    if (!authenticatedUser) {
      const authHeader = request.headers.get("authorization");
      if (authHeader && authHeader.startsWith("Bearer ")) {
        const token = authHeader.substring(7);
        const { data: { user: tokenUser } } = await supabase.auth.getUser(token);
        authenticatedUser = tokenUser;
      }
    }

    if (!authenticatedUser) {
      return Response.json(
        { error: "Authentication required. Please log in or create an account to complete checkout." },
        { status: 401 }
      );
    }

    const emailNormalized = authenticatedUser.email?.trim().toLowerCase() || attemptEmail.trim().toLowerCase();

    // ── 3. Load Customer Profile from Supabase `profiles` ─────────
    const adminSupabase = createAdminClient();
    const { data: profile, error: profileErr } = await adminSupabase
      .from("profiles")
      .select("id, stripe_customer_id, plan, plan_status, subscription_id")
      .eq("id", authenticatedUser.id)
      .single();

    if (profileErr) {
      console.error("[Checkout] Error loading user profile:", profileErr.message);
      return Response.json({ error: "Failed to load user profile" }, { status: 500 });
    }

    // Guard: Prevent accidental duplicate subscriptions for already-active subscribers
    if (profile?.plan_status === "active" && profile?.subscription_id) {
      return Response.json(
        { 
          error: "You already have an active subscription. Please manage your plan or order additional items via your dashboard.",
          activeSubscriptionId: profile.subscription_id 
        },
        { status: 400 }
      );
    }

    // ── 4. Plan & Reusable Catalog Pricing ────────────────────────
    const interval = billingCycle === "yearly" ? "year" : "month";
    const selectedPlanConfig = REUSABLE_PRICES[plan] || REUSABLE_PRICES.starter;
    const basePriceDef = selectedPlanConfig[interval];

    if (!basePriceDef || !basePriceDef.priceId) {
      return Response.json(
        { error: `Invalid plan or billing cycle: ${plan} / ${billingCycle}` },
        { status: 400 }
      );
    }

    // Hardware items
    const hardwareItems = (items || []).filter(item => item.quantity > 0);
    const totalItemsCount = hardwareItems.reduce((sum, item) => sum + item.quantity, 0);
    const hardwareTotal = hardwareItems.reduce(
      (sum, item) => sum + (Math.round(item.price * 100) * item.quantity), 0
    );

    // ── Server-Side Stock Validation (Quantity-Based Reservation) ──
    if (hardwareItems.length > 0) {
      try {
        const { data: skus } = await adminSupabase.from('inventory_skus').select('*');
        const { data: unfulfilledOrders } = await adminSupabase
          .from('orders')
          .select('items')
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
        console.warn('[Checkout] Stock validation notice:', stockCheckErr.message);
      }
    }

    // Extra items beyond plan limit
    const planLimit = selectedPlanConfig.limit || 3;
    const extraItemsCount = Math.max(0, totalItemsCount - planLimit);
    const extraPriceDef = REUSABLE_PRICES.extra_items[interval];

    const shippingAddress = {
      line1: (shippingInfo?.customerAddress?.line1 || shippingInfo?.address?.line1 || shippingInfo?.address?.street || "").trim(),
      line2: (shippingInfo?.customerAddress?.line2 || shippingInfo?.address?.line2 || "").trim(),
      city: (shippingInfo?.customerAddress?.city || shippingInfo?.address?.city || "").trim(),
      state: (shippingInfo?.customerAddress?.state || shippingInfo?.address?.state || "").trim(),
      postal_code: (shippingInfo?.customerAddress?.postal_code || shippingInfo?.address?.postal_code || shippingInfo?.address?.zip || "").trim(),
      country: (shippingInfo?.customerAddress?.country || shippingInfo?.address?.country || "US").trim(),
    };

    const stripeShippingAddress = {
      line1: shippingAddress.line1,
      ...(shippingAddress.line2 ? { line2: shippingAddress.line2 } : {}),
      city: shippingAddress.city,
      state: shippingAddress.state,
      postal_code: shippingAddress.postal_code,
      country: shippingAddress.country,
    };

    // Shipping calculation with authoritative free shipping rule enforcement
    const isDomesticUS = !shippingAddress.country || shippingAddress.country === "US";
    const isStandardMethod = !shippingInfo?.methodName || shippingInfo.methodName.toLowerCase().includes("standard");
    const shippingMethod = (shippingInfo?.methodName || (isStandardMethod ? "Standard Economy" : "Priority Express")).trim();
    let shippingTotal = (shippingInfo?.price > 0)
      ? Math.round(Number(shippingInfo.price) * 100)
      : 0;

    // Enforce free standard shipping rule for US domestic orders with >= $15.00 hardware
    if (isDomesticUS && isStandardMethod && hardwareTotal >= 1500) {
      shippingTotal = 0;
    }

    const shippingAddressSnapshot = {
      name: customerName.trim(),
      line1: shippingAddress.line1,
      line2: shippingAddress.line2,
      city: shippingAddress.city,
      state: shippingAddress.state,
      postal_code: shippingAddress.postal_code,
      country: shippingAddress.country,
    };

    const profileShippingStreet = [shippingAddress.line1, shippingAddress.line2].filter(Boolean).join(", ");

    // ── 5. Resolve or Create Stripe Customer Linked to Profile ─────
    let customerId = profile?.stripe_customer_id || null;

    if (!customerId) {
      // Create dedicated customer in Stripe Sandbox linked to user
      const newCustomer = await stripe.customers.create({
        email: emailNormalized,
        name: customerName,
        address: stripeShippingAddress,
        shipping: {
          name: customerName,
          address: stripeShippingAddress,
        },
        metadata: {
          source: "back2me-checkout",
          plan,
          billingCycle,
          userId: authenticatedUser.id,
        },
      }, {
        idempotencyKey: `idemp_cus_${attemptId}`,
      });
      customerId = newCustomer.id;

      // Update profiles with new stripe_customer_id
      const { error: profileUpdateErr } = await adminSupabase
        .from("profiles")
        .update({
          stripe_customer_id: customerId,
          shipping_name: customerName.trim(),
          shipping_street: profileShippingStreet,
          shipping_city: shippingAddress.city,
          shipping_state: shippingAddress.state,
          shipping_zip: shippingAddress.postal_code,
          shipping_country: shippingAddress.country,
          updated_at: new Date().toISOString()
        })
        .eq("id", authenticatedUser.id);

      if (profileUpdateErr) {
        console.error("[Checkout] Error updating profile with customer ID:", profileUpdateErr.message);
        return Response.json({ error: "Failed to update customer profile" }, { status: 500 });
      }
    } else {
      // Keep customer shipping/address up-to-date for accurate Stripe Tax
      await stripe.customers.update(customerId, {
        name: customerName,
        address: stripeShippingAddress,
        shipping: {
          name: customerName,
          address: stripeShippingAddress,
        },
      });

      // Keep profile's default shipping address synced with latest submitted address
      await adminSupabase
        .from("profiles")
        .update({
          shipping_name: customerName.trim(),
          shipping_street: profileShippingStreet,
          shipping_city: shippingAddress.city,
          shipping_state: shippingAddress.state,
          shipping_zip: shippingAddress.postal_code,
          shipping_country: shippingAddress.country,
          updated_at: new Date().toISOString()
        })
        .eq("id", authenticatedUser.id);
    }

    // ── 6. Protect Paid Invoices and Clean Up Unpaid Drafts ─────────
    if (existingSubscriptionId) {
      try {
        const existingSub = await stripe.subscriptions.retrieve(existingSubscriptionId, {
          expand: ["latest_invoice"],
        });

        // Verify customer ownership
        if (existingSub.customer === customerId) {
          // SAFEGUARD: Never cancel or mutate paid invoices or active subscriptions
          if (existingSub.status === "active" || existingSub.latest_invoice?.status === "paid") {
            return Response.json(
              { error: "Subscription is already active or paid. No modifications permitted." },
              { status: 400 }
            );
          }

          // Cancel previous unpaid incomplete draft to prevent lingering invoices
          if (existingSub.status === "incomplete") {
            await stripe.subscriptions.cancel(existingSubscriptionId);
          }
        }

        // Clean up pending invoice items to prevent orphaned lines
        try {
          const pendingItems = await stripe.invoiceItems.list({ customer: customerId, pending: true });
          for (const pItem of pendingItems.data) {
            await stripe.invoiceItems.del(pItem.id);
          }
        } catch {
          // Non-critical pending cleanup
        }
      } catch (fetchErr) {
        // Proceed with clean creation if not found
      }
    }

    // ── 7. Add One-Time Invoice Items (Hardware + Outbound Shipping) ─
    let itemIdx = 0;
    for (const item of hardwareItems) {
      itemIdx++;
      await stripe.invoiceItems.create({
        customer: customerId,
        amount: Math.round(item.price * 100) * item.quantity,
        currency: "usd",
        description: `${item.quantity}x ${item.name}${item.size ? ` (${item.size})` : ""} — Hardware`,
        tax_behavior: "exclusive",
        tax_code: TAX_CODES.hardware, // Tangible Goods (6% in VA)
      }, {
        idempotencyKey: `idemp_ii_hw_${attemptId}_${itemIdx}`,
      });
    }

    if (shippingTotal > 0) {
      await stripe.invoiceItems.create({
        customer: customerId,
        amount: shippingTotal,
        currency: "usd",
        description: `Shipping — ${shippingInfo.methodName || "Standard Economy"} (${shippingInfo.zoneName || "Domestic"}, ${shippingInfo.days || "3-5 days"})`,
        tax_behavior: "exclusive",
        tax_code: TAX_CODES.shipping, // Outbound Shipping (Exempt in VA when stated separately)
      }, {
        idempotencyKey: `idemp_ii_ship_${attemptId}`,
      });
    }

    // ── 8. Build Subscription Items using Reusable Catalog ─────────
    const subscriptionItems = [
      {
        price: basePriceDef.priceId,
        quantity: 1,
      },
    ];

    if (extraItemsCount > 0 && extraPriceDef?.priceId) {
      subscriptionItems.push({
        price: extraPriceDef.priceId,
        quantity: extraItemsCount,
      });
    }

    // ── 9. Create Subscription with Automatic Tax Enabled ──────────
    const subscription = await stripe.subscriptions.create({
      customer: customerId,
      items: subscriptionItems,
      payment_behavior: "default_incomplete",
      payment_settings: {
        save_default_payment_method: "on_subscription",
        payment_method_types: ["card"],
      },
      automatic_tax: { enabled: true },
      expand: [
        "latest_invoice.confirmation_secret",
        "latest_invoice.total_taxes",
        "latest_invoice.total_tax_amounts"
      ],
      metadata: {
        plan,
        billingCycle,
        hardwareTotal: hardwareTotal.toString(),
        shippingTotal: shippingTotal.toString(),
        shippingMethod,
        shippingAddressJson: JSON.stringify(shippingAddressSnapshot),
        itemsCount: totalItemsCount.toString(),
        extraSlots: extraItemsCount.toString(),
        extraItems: extraItemsCount.toString(),
        itemsJson: JSON.stringify(hardwareItems),
        attemptId,
        userId: authenticatedUser.id,
      },
    }, {
      idempotencyKey: `idemp_sub_${attemptId}`,
    });

    const invoice = subscription.latest_invoice;
    const clientSecret = invoice?.confirmation_secret?.client_secret;

    if (!clientSecret) {
      throw new Error("Stripe payment setup failed: missing client_secret on confirmation_secret.");
    }

    // ── 10. Return Exact Stripe Tax & Invoice Amount Due ───────────
    const calculatedTax = (invoice.total_taxes && invoice.total_taxes.length > 0)
      ? invoice.total_taxes.reduce((acc, t) => acc + (t.amount || 0), 0)
      : (invoice.total_tax_amounts && invoice.total_tax_amounts.length > 0)
      ? invoice.total_tax_amounts.reduce((acc, t) => acc + (t.amount || 0), 0)
      : (invoice.total != null && invoice.subtotal != null)
      ? Math.max(0, invoice.total - invoice.subtotal)
      : (invoice.tax ?? 0);

    const taxBreakdown = invoice.total_taxes || invoice.total_tax_amounts || [];

    return Response.json({
      clientSecret,
      subscriptionId: subscription.id,
      customerId,
      amountDue: invoice.amount_due ?? invoice.total,
      tax: calculatedTax,
      taxBreakdown,
      automaticTaxStatus: invoice.automatic_tax?.status,
    });

  } catch (err) {
    console.error("Stripe checkout error:", err.message);

    if (attemptEmail) {
      const now = Date.now();
      const record = checkoutFailures.get(attemptEmail) ?? { count: 0, windowStart: now };

      if (now - record.windowStart > FAILURE_WINDOW_MS) {
        record.count = 0;
        record.windowStart = now;
      }

      record.count += 1;
      checkoutFailures.set(attemptEmail, record);

      if (record.count >= FAILURE_ALERT_THRESHOLD) {
        checkoutFailures.delete(attemptEmail);
        await sendAdminSMS(
          `⚠️ Repeated failed checkout attempts\nEmail: ${attemptEmail}\nFailures in last hour: ${record.count}\nLast error: ${err.message}`
        ).catch(() => {});
      }
    }

    return Response.json(
      { error: err.message || "Failed to process checkout" },
      { status: 500 }
    );
  }
}
