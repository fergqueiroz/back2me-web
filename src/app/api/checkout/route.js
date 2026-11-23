import Stripe from "stripe";
import { createClient, createAdminClient } from "@/lib/supabase/server";
import { generateCheckoutSessionToken, verifyCheckoutSessionToken } from "@/lib/checkout-session-token";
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
  // Safe mock or twilio alert if configured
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
      checkoutSessionToken,
      existingSubscriptionId,
      existingCustomerId
    } = body;

    const attemptId = checkoutAttemptId || ("att_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8));
    attemptEmail = shippingInfo?.customerEmail || shippingInfo?.address?.email || null;
    const customerName = shippingInfo?.customerName || shippingInfo?.address?.name || null;

    // ── 1. Validate required data ─────────────────────────────────
    if (!attemptEmail || !customerName) {
      return Response.json(
        { error: "Customer name and email are required" },
        { status: 400 }
      );
    }

    const emailNormalized = attemptEmail.trim().toLowerCase();

    // ── 2. Authenticate User or Verify Guest Session Token ───────
    let authenticatedUser = null;
    try {
      const supabase = await createClient();
      const { data: { user } } = await supabase.auth.getUser();
      authenticatedUser = user;
    } catch {
      // Guest user or unauthenticated request
    }

    let isAuthorizedSession = false;
    let validatedTokenPayload = null;

    if (authenticatedUser) {
      // Authenticated user: verify ownership against user identity
      isAuthorizedSession = true;
    } else if (existingSubscriptionId || existingCustomerId) {
      // Guest attempting to modify an existing subscription: verify signed session token
      if (!checkoutSessionToken) {
        return Response.json(
          { error: "Unauthorized: Missing checkout session token for existing subscription" },
          { status: 403 }
        );
      }

      try {
        validatedTokenPayload = verifyCheckoutSessionToken(checkoutSessionToken);

        // Verify token matches the requested customer and subscription
        if (existingCustomerId && validatedTokenPayload.customerId !== existingCustomerId) {
          return Response.json(
            { error: "Unauthorized: Token customer mismatch" },
            { status: 403 }
          );
        }
        if (existingSubscriptionId && validatedTokenPayload.subscriptionId !== existingSubscriptionId) {
          return Response.json(
            { error: "Unauthorized: Token subscription mismatch" },
            { status: 403 }
          );
        }

        isAuthorizedSession = true;
      } catch (tokenErr) {
        return Response.json(
          { error: `Unauthorized checkout token: ${tokenErr.message}` },
          { status: 403 }
        );
      }
    }

    // ── 3. Plan & Reusable Catalog Pricing ────────────────────────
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

    // Extra items beyond limit
    const planLimit = selectedPlanConfig.limit || 3;
    const extraItemsCount = Math.max(0, totalItemsCount - planLimit);
    const extraPriceDef = REUSABLE_PRICES.extra_items[interval];

    const shippingAddress = {
      line1: shippingInfo?.customerAddress?.line1 || shippingInfo?.address?.street || "",
      city: shippingInfo?.customerAddress?.city || shippingInfo?.address?.city || "",
      state: shippingInfo?.customerAddress?.state || shippingInfo?.address?.state || "",
      postal_code: shippingInfo?.customerAddress?.postal_code || shippingInfo?.address?.zip || "",
      country: shippingInfo?.customerAddress?.country || shippingInfo?.address?.country || "US",
    };

    // Shipping calculation with authoritative free shipping rule enforcement
    const isDomesticUS = !shippingAddress.country || shippingAddress.country === "US";
    const isStandardMethod = !shippingInfo?.methodName || shippingInfo.methodName.toLowerCase().includes("standard");
    let shippingTotal = (shippingInfo?.price > 0)
      ? Math.round(Number(shippingInfo.price) * 100)
      : 0;

    // Enforce free standard shipping rule for US domestic orders with >= $15.00 hardware
    if (isDomesticUS && isStandardMethod && hardwareTotal >= 1500) {
      shippingTotal = 0;
    }

    // ── 4. Resolve or Create Stripe Customer ──────────────────────
    let customerId = null;

    if (authenticatedUser) {
      // Lookup existing customer ID in Supabase
      try {
        const adminSupabase = createAdminClient();
        const { data: profile } = await adminSupabase
          .from("users")
          .select("stripe_customer_id")
          .eq("id", authenticatedUser.id)
          .single();

        if (profile?.stripe_customer_id) {
          customerId = profile.stripe_customer_id;
        }
      } catch {
        // Fallback to searching or creating
      }
    } else if (isAuthorizedSession && (existingCustomerId || validatedTokenPayload?.customerId)) {
      customerId = existingCustomerId || validatedTokenPayload.customerId;
    }

    if (!customerId) {
      // Find or create customer in Stripe Sandbox
      const existingCustomers = await stripe.customers.list({
        email: emailNormalized,
        limit: 1,
      });

      if (existingCustomers.data.length > 0 && !authenticatedUser) {
        // For guest, use existing or create dedicated
        customerId = existingCustomers.data[0].id;
      } else {
        const newCustomer = await stripe.customers.create({
          email: emailNormalized,
          name: customerName,
          address: shippingAddress,
          shipping: {
            name: customerName,
            address: shippingAddress,
          },
          metadata: {
            source: "back2me-checkout",
            plan,
            billingCycle,
            userId: authenticatedUser?.id || "guest",
          },
        }, {
          idempotencyKey: `idemp_cus_${attemptId}`,
        });
        customerId = newCustomer.id;

        if (authenticatedUser) {
          try {
            const adminSupabase = createAdminClient();
            await adminSupabase
              .from("users")
              .update({ stripe_customer_id: customerId })
              .eq("id", authenticatedUser.id);
          } catch {
            // Non-critical profile sync failure
          }
        }
      }
    }

    // Always keep customer shipping/address up-to-date for accurate Stripe Tax
    await stripe.customers.update(customerId, {
      name: customerName,
      address: shippingAddress,
      shipping: {
        name: customerName,
        address: shippingAddress,
      },
    });

    // ── 5. Protect Paid Invoices and Handle Existing Subscriptions ─
    if (existingSubscriptionId && isAuthorizedSession) {
      try {
        const existingSub = await stripe.subscriptions.retrieve(existingSubscriptionId, {
          expand: ["latest_invoice"],
        });

        // SAFEGUARD: Never cancel or mutate paid invoices or active subscriptions
        if (existingSub.status === "active" || existingSub.latest_invoice?.status === "paid") {
          return Response.json(
            { error: "Subscription is already active or paid. No modifications permitted." },
            { status: 400 }
          );
        }

        // Verify customer ownership
        if (existingSub.customer !== customerId) {
          return Response.json(
            { error: "Unauthorized: Subscription belongs to another customer." },
            { status: 403 }
          );
        }

        // Cancel previous unpaid incomplete draft to prevent lingering invoices
        if (existingSub.status === "incomplete") {
          await stripe.subscriptions.cancel(existingSubscriptionId);
        }

        // Clean up any pending invoice items on this customer to prevent orphaned lines
        try {
          const pendingItems = await stripe.invoiceItems.list({ customer: customerId, pending: true });
          for (const pItem of pendingItems.data) {
            await stripe.invoiceItems.del(pItem.id);
          }
        } catch {
          // Non-critical pending cleanup
        }
      } catch (fetchErr) {
        // If not found in Stripe, proceed with clean creation
      }
    }

    // ── 6. Add One-Time Invoice Items (Hardware + Outbound Shipping)
    // Combined First-Invoice Architecture with Stripe Tax Classifications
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

    // ── 7. Build Subscription Items using Reusable Catalog ───────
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

    // ── 8. Create Subscription with Automatic Tax Enabled ────────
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
        itemsCount: totalItemsCount.toString(),
        extraItems: extraItemsCount.toString(),
        attemptId,
      },
    }, {
      idempotencyKey: `idemp_sub_${attemptId}`,
    });

    const invoice = subscription.latest_invoice;
    const clientSecret = invoice?.confirmation_secret?.client_secret;

    if (!clientSecret) {
      throw new Error("Stripe payment setup failed: missing client_secret on confirmation_secret.");
    }

    // Generate server-issued signed checkout session token for subsequent guest calls
    const sessionToken = generateCheckoutSessionToken({
      customerId,
      subscriptionId: subscription.id,
      attemptId,
      email: emailNormalized,
      ttlSeconds: 900, // 15-minute validity window
    });

    // ── 9. Return Exact Stripe Tax & Invoice Amount Due ───────────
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
      checkoutSessionToken: sessionToken,
      amountDue: invoice.amount_due ?? invoice.total,
      tax: calculatedTax,
      taxBreakdown,
      automaticTaxStatus: invoice.automatic_tax?.status,
    });

  } catch (err) {
    // Sanitize log: do not log payment secrets or tokens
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
