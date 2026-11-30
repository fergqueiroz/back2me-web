import Stripe from "stripe";
import { createClient, createAdminClient } from "@/lib/supabase/server";
import {
  fulfillExistingSubscriberOrder,
  getFulfillmentLock,
  waitForFulfillmentLock,
} from "@/lib/existing-subscriber-fulfillment";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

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
 * GET /api/checkout/existing-subscriber/confirm?paymentIntentId=pi_...
 * Read-only status endpoint used to safely recover an existing PaymentIntent after
 * a page refresh or Stripe payment redirect without risking a duplicate charge.
 */
export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const paymentIntentId = searchParams.get("paymentIntentId");

    if (!paymentIntentId) {
      return Response.json({ error: "Missing paymentIntentId" }, { status: 400 });
    }

    const user = await authenticateRequestUser(request);
    if (!user) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }

    const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);
    if (paymentIntent.metadata?.userId !== user.id) {
      return Response.json({ error: "PaymentIntent does not belong to this user" }, { status: 403 });
    }

    const adminSupabase = createAdminClient();
    const lock = await getFulfillmentLock(paymentIntent.id, { supabaseClient: adminSupabase });

    if (lock?.status === "completed") {
      const saved = lock.result_json && typeof lock.result_json === "object" ? lock.result_json : {};
      const tagLimit = saved.tagLimit ?? saved.newTagLimit ?? null;
      const itemsOrdered = saved.itemsOrdered ?? saved.tagsCount ?? 0;
      return Response.json({
        success: true,
        paymentIntentId: paymentIntent.id,
        paymentStatus: paymentIntent.status,
        fulfillmentStatus: "completed",
        amountPaidCents: paymentIntent.amount_received || paymentIntent.amount,
        result: {
          plan: saved.plan ?? null,
          tagLimit,
          newTagLimit: tagLimit,
          itemsOrdered,
          tagsCount: itemsOrdered,
          orderId: saved.orderId ?? null,
          orderNumber: saved.orderNumber ?? null,
        },
      });
    }

    // Check historical audit/order record in case this PI was fulfilled pre-lock-migration
    const { data: existingAudit } = await adminSupabase
      .from("admin_audit_logs")
      .select("id, metadata")
      .eq("action", "EXISTING_SUBSCRIBER_HARDWARE_PURCHASE")
      .contains("metadata", { paymentIntentId: paymentIntent.id })
      .maybeSingle();

    if (existingAudit) {
      const { data: priorOrder } = await adminSupabase
        .from("orders")
        .select("id, order_number")
        .eq("stripe_payment_id", paymentIntent.id)
        .maybeSingle();

      const tagLimit = existingAudit.metadata?.targetLimit ?? null;
      const itemsOrdered = existingAudit.metadata?.itemsCount ?? 0;
      return Response.json({
        success: true,
        paymentIntentId: paymentIntent.id,
        paymentStatus: paymentIntent.status,
        fulfillmentStatus: "completed",
        amountPaidCents: paymentIntent.amount_received || paymentIntent.amount,
        result: {
          plan: existingAudit.metadata?.targetTier ?? null,
          tagLimit,
          newTagLimit: tagLimit,
          itemsOrdered,
          tagsCount: itemsOrdered,
          orderId: priorOrder?.id ?? null,
          orderNumber: priorOrder?.order_number ?? null,
        },
      });
    }

    const isActivelyProcessing =
      lock?.status === "processing" && new Date(lock.lease_expires_at).getTime() > Date.now();

    return Response.json({
      success: false,
      paymentIntentId: paymentIntent.id,
      paymentStatus: paymentIntent.status,
      fulfillmentStatus: isActivelyProcessing ? "processing" : lock?.status || "pending",
      amountPaidCents: paymentIntent.amount_received || paymentIntent.amount,
    });
  } catch (err) {
    console.error("[ExistingSubscriberConfirmGET] Error:", err);
    return Response.json(
      { error: err.message || "Failed to check order status." },
      { status: 500 }
    );
  }
}

/**
 * POST /api/checkout/existing-subscriber/confirm
 * Confirms payment ownership and fulfills the order idempotently with persistent
 * lease protection. Returns HTTP 200 when completed, or HTTP 202 when another
 * worker (e.g., Stripe webhook) is actively finalizing the order.
 */
export async function POST(request) {
  try {
    const { paymentIntentId } = await request.json();

    if (!paymentIntentId) {
      return Response.json({ error: "Missing paymentIntentId" }, { status: 400 });
    }

    // ── 1. Authentication Check ──────────────────────────────────────
    const user = await authenticateRequestUser(request);

    if (!user) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }

    // ── 2. Retrieve PaymentIntent and Verify Ownership & Success ─────
    const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);

    if (paymentIntent.metadata?.userId !== user.id) {
      return Response.json({ error: "PaymentIntent does not belong to this user" }, { status: 403 });
    }

    if (paymentIntent.status === "processing") {
      return Response.json(
        {
          success: false,
          status: "processing",
          paymentStatus: "processing",
          paymentIntentId: paymentIntent.id,
          message: "Your payment is being processed. Please wait while we confirm your order.",
        },
        { status: 202 }
      );
    }

    if (paymentIntent.status !== "succeeded") {
      return Response.json(
        { error: "Payment has not succeeded yet (status: " + paymentIntent.status + ")" },
        { status: 400 }
      );
    }

    // ── 3. Fulfill Order with Persistent Concurrency Protection ──────
    let result = await fulfillExistingSubscriberOrder(paymentIntent);

    // If the Stripe webhook currently holds the active lease, wait briefly for it to finish
    if (result?.status === "processing") {
      const waited = await waitForFulfillmentLock(paymentIntent.id, {
        maxWaitMs: 3200,
        pollIntervalMs: 400,
      });

      if (waited.state === "completed") {
        return Response.json({
          success: true,
          status: "completed",
          result: waited.result,
        });
      }

      // If the other worker failed or expired during our short wait, recover immediately
      if (waited.state === "failed" || waited.state === "expired") {
        result = await fulfillExistingSubscriberOrder(paymentIntent);
      }
    }

    if (result?.status === "processing") {
      return Response.json(
        {
          success: false,
          status: "processing",
          paymentIntentId: paymentIntent.id,
          message: "Payment received. Finalizing your order and subscription...",
        },
        { status: 202 }
      );
    }

    return Response.json({
      success: true,
      status: "completed",
      result,
    });
  } catch (err) {
    console.error("[ExistingSubscriberConfirm] Error:", err);
    return Response.json(
      { error: err.message || "Failed to confirm payment and fulfill order." },
      { status: 500 }
    );
  }
}
