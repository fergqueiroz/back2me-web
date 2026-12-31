import { TIERS } from '@/lib/subscription-recommendation';
import { REUSABLE_PRICES } from '@/lib/stripe-catalog';
import Stripe from 'stripe';
import { createAdminClient } from '@/lib/supabase/server';
import EasyPostClient from '@easypost/api';
import { fulfillExistingSubscriberOrder, waitForFulfillmentLock } from '@/lib/existing-subscriber-fulfillment';
import { resolveAuthoritativeCapacityWithStripeLookup } from '@/lib/subscription-capacity';
import { sendNewOrderNotifications } from '@/lib/email-service';
import { resolveReconciledHardwareItems } from '@/lib/order-items';
import {
  extractInvoicePaymentIntentId,
  syncChargeRefundToOrder,
  syncRefundUpdateToOrder,
  syncCreditNoteRefundToOrder,
} from '@/lib/stripe-refund-sync';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const easypost = new EasyPostClient(process.env.EASYPOST_API_KEY);

// ── Disable Next.js body parsing — Stripe needs the raw body ──
export const dynamic = 'force-dynamic';

export async function POST(request) {
  let event;

  // ── 1. Mandatory fail-closed Stripe webhook signature verification ──
  const webhookSecret = (process.env.STRIPE_WEBHOOK_SECRET || '').trim();
  if (!webhookSecret) {
    console.error('[Webhook] ❌ STRIPE_WEBHOOK_SECRET is not configured — failing closed');
    return Response.json({ error: 'Webhook verification is not configured' }, { status: 503 });
  }

  try {
    const rawBody = await request.text();
    const signature = request.headers.get('stripe-signature');

    if (!signature) {
      console.error('[Webhook] Missing stripe-signature header');
      return Response.json({ error: 'Missing signature' }, { status: 400 });
    }

    event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch (err) {
    console.error(`[Webhook] ⚠️ Signature verification failed: ${err.message}`);
    return Response.json({ error: 'Invalid signature' }, { status: 400 });
  }

  // ── 2. Route events to handlers ────────────────────────────────
  try {
    switch (event.type) {
      // ━━━ SUBSCRIPTION LIFECYCLE ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

      case 'customer.subscription.created':
        await handleSubscriptionCreated(event.data.object);
        break;

      case 'customer.subscription.updated':
        await handleSubscriptionUpdated(event.data.object);
        break;

      case 'customer.subscription.deleted':
        await handleSubscriptionDeleted(event.data.object);
        break;

      case 'customer.subscription.paused':
        await handleSubscriptionPaused(event.data.object);
        break;

      case 'customer.subscription.resumed':
        await handleSubscriptionResumed(event.data.object);
        break;

      // ━━━ CHECKOUT SESSION ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

      case 'checkout.session.completed':
        await handleCheckoutSessionCompleted(event.data.object);
        break;

      // ━━━ INVOICE / PAYMENT ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

      case 'invoice.payment_succeeded':
        await handlePaymentSucceeded(event.data.object);
        break;

      case 'invoice.payment_failed':
        await handlePaymentFailed(event.data.object);
        break;

      case 'invoice.finalized':
        await handleInvoiceFinalized(event.data.object);
        break;

      // ━━━ CUSTOMER ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

      case 'customer.updated':
        await handleCustomerUpdated(event.data.object);
        break;

      // ━━━ DISPUTES & REFUNDS ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

      case 'charge.dispute.created':
        await handleDisputeCreated(event.data.object);
        break;

      case 'charge.refunded':
        await syncChargeRefundToOrder(event.data.object, {
          stripeClient: stripe,
          adminClient: createAdminClient(),
        });
        break;

      case 'refund.updated':
        await syncRefundUpdateToOrder(event.data.object, {
          stripeClient: stripe,
          adminClient: createAdminClient(),
        });
        break;

      case 'credit_note.created':
      case 'credit_note.updated':
        await syncCreditNoteRefundToOrder(event.data.object, {
          stripeClient: stripe,
          adminClient: createAdminClient(),
        });
        break;

      // ━━━ PAYMENT METHOD ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

      case 'payment_intent.succeeded':
        await handlePaymentIntentSucceeded(event.data.object);
        break;

      case 'payment_method.attached':
        logEvent('Payment method attached', event.data.object);
        break;

      // ━━━ UNHANDLED ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

      default:
        console.log(`[Webhook] Unhandled event type: ${event.type}`);
    }

    return Response.json({ received: true });

  } catch (err) {
    console.error(`[Webhook] Error processing ${event.type}:`, err);
    // Return 500 on server/DB errors so Stripe safely retries delivery
    return Response.json({ error: err.message }, { status: 500 });
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// EVENT HANDLERS
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━


// ── PaymentIntent Succeeded (e.g. Existing Subscriber Hardware Purchase) ─
async function handlePaymentIntentSucceeded(paymentIntent) {
  if (paymentIntent.metadata?.orderType === 'existing_subscriber_additional_hardware') {
    logEvent('💳 Existing Subscriber Hardware Payment Succeeded', {
      paymentIntentId: paymentIntent.id,
      customerId: paymentIntent.customer,
      amount: paymentIntent.amount,
      targetTier: paymentIntent.metadata?.targetTier,
    });
    let result = await fulfillExistingSubscriberOrder(paymentIntent);

    if (result?.status === 'processing') {
      const waited = await waitForFulfillmentLock(paymentIntent.id, {
        maxWaitMs: 3200,
        pollIntervalMs: 400,
      });
      if (waited.state === 'completed') {
        return;
      }
      if (waited.state === 'failed' || waited.state === 'expired') {
        result = await fulfillExistingSubscriberOrder(paymentIntent);
      }
      if (result?.status === 'processing') {
        throw new Error(
          `Fulfillment for PaymentIntent ${paymentIntent.id} is still in progress by another worker; retryable`
        );
      }
    }
  }
}

// ── Subscription Created ─────────────────────────────────────────
async function handleSubscriptionCreated(subscription) {
  const { id, customer, status, metadata } = subscription;

  logEvent('🆕 Subscription created', {
    subscriptionId: id,
    customerId: customer,
    status,
    plan: metadata?.plan,
    billingCycle: metadata?.billingCycle,
    itemsCount: metadata?.itemsCount,
  });

  // Initial subscriptions are created with status 'incomplete' until paid.
  // We do NOT activate incomplete subscriptions here per business safeguards.
  // Profile activation happens in handlePaymentSucceeded upon confirmed payment.
}

// ── Subscription Updated (plan change, status change) ────────────
async function handleSubscriptionUpdated(subscription) {
  const { id, customer, status, cancel_at_period_end, metadata, items } = subscription;

  const planItem = items?.data?.[0];
  const currentAmount = planItem?.price?.unit_amount;

  logEvent('🔄 Subscription updated', {
    subscriptionId: id,
    customerId: customer,
    status,
    cancelAtPeriodEnd: cancel_at_period_end,
    currentAmountCents: currentAmount,
    plan: metadata?.plan,
  });

  const customerId = typeof customer === 'string' ? customer : customer?.id;
  const adminClient = createAdminClient();
  const userId = metadata?.userId;

  let profile = null;
  if (userId) {
    const { data: pById, error: errById } = await adminClient
      .from('profiles')
      .select('id, plan, plan_status, subscription_id, tag_limit')
      .eq('id', userId)
      .maybeSingle();
    if (errById) {
      console.error('[Webhook] DB error finding profile by userId on subscription.updated:', errById);
      throw new Error(`DB error finding profile: ${errById.message}`);
    }
    profile = pById;
  }

  if (!profile && customerId) {
    const { data: pByCust, error: errByCust } = await adminClient
      .from('profiles')
      .select('id, plan, plan_status, subscription_id, tag_limit')
      .eq('stripe_customer_id', customerId)
      .maybeSingle();
    if (errByCust) {
      console.error('[Webhook] DB error finding profile by customer on subscription.updated:', errByCust);
      throw new Error(`DB error finding profile: ${errByCust.message}`);
    }
    profile = pByCust;
  }

  if (!profile) {
    const { data: pBySub, error: errBySub } = await adminClient
      .from('profiles')
      .select('id, plan, plan_status, subscription_id, tag_limit')
      .eq('subscription_id', id)
      .maybeSingle();
    if (errBySub) {
      console.error('[Webhook] DB error finding profile by subId on subscription.updated:', errBySub);
      throw new Error(`DB error finding profile: ${errBySub.message}`);
    }
    profile = pBySub;
  }

  if (profile) {
    const updates = {
      subscription_id: id,
      stripe_customer_id: customerId,
      updated_at: new Date().toISOString(),
    };

    if (status === 'active') {
      updates.plan_status = 'active';
      // Authoritative capacity strictly from actual Stripe subscription line items
      // (retrieving live subscription from Stripe if payload items are incomplete).
      // Never overwrite customer capacity using potentially stale metadata.
      const { capacity } = await resolveAuthoritativeCapacityWithStripeLookup(subscription, stripe);
      if (capacity.resolved) {
        updates.plan = capacity.plan;
        updates.tag_limit = capacity.totalCapacity;
      } else {
        console.warn(
          `[Webhook] ⚠️ Could not resolve authoritative Stripe items on subscription.updated for ${id} (${capacity.reason}); preserving existing profile capacity (${profile.tag_limit}).`
        );
      }
    } else if (status === 'past_due') {
      updates.plan_status = 'past_due';
    } else if (status === 'canceled' || status === 'unpaid') {
      updates.plan_status = 'cancelled';
    } else if (status === 'incomplete' || status === 'incomplete_expired') {
      if (profile.plan_status !== 'active') {
        updates.plan_status = 'incomplete';
      }
    }

    const { error: updateErr } = await adminClient
      .from('profiles')
      .update(updates)
      .eq('id', profile.id);

    if (updateErr) {
      console.error(`[Webhook] ❌ DB update failed on subscription.updated for ${profile.id}:`, updateErr);
      throw new Error(`Database error on subscription.updated: ${updateErr.message}`);
    }

    console.log(`[Webhook] Profile ${profile.id} updated with subscription status '${updates.plan_status || status}'`);
  }
}

// ── Subscription Deleted (cancelled or expired) ──────────────────
async function handleSubscriptionDeleted(subscription) {
  const { id, customer, status, metadata } = subscription;

  logEvent('🛑 Subscription deleted', {
    subscriptionId: id,
    customerId: customer,
    status,
    plan: metadata?.plan,
  });

  const customerId = typeof customer === 'string' ? customer : customer?.id;
  const adminClient = createAdminClient();
  const userId = metadata?.userId;

  let profile = null;
  if (userId) {
    const { data: pById, error: errById } = await adminClient
      .from('profiles')
      .select('id, plan_status')
      .eq('id', userId)
      .maybeSingle();
    if (errById) {
      console.error('[Webhook] DB error finding profile by userId on subscription.deleted:', errById);
      throw new Error(`DB error finding profile: ${errById.message}`);
    }
    profile = pById;
  }

  if (!profile && customerId) {
    const { data: pByCust, error: errByCust } = await adminClient
      .from('profiles')
      .select('id, plan_status')
      .eq('stripe_customer_id', customerId)
      .maybeSingle();
    if (errByCust) {
      console.error('[Webhook] DB error finding profile by customer on subscription.deleted:', errByCust);
      throw new Error(`DB error finding profile: ${errByCust.message}`);
    }
    profile = pByCust;
  }

  if (!profile) {
    const { data: pBySub, error: errBySub } = await adminClient
      .from('profiles')
      .select('id, plan_status')
      .eq('subscription_id', id)
      .maybeSingle();
    if (errBySub) {
      console.error('[Webhook] DB error finding profile by subId on subscription.deleted:', errBySub);
      throw new Error(`DB error finding profile: ${errBySub.message}`);
    }
    profile = pBySub;
  }

  if (profile) {
    const { error: updateErr } = await adminClient
      .from('profiles')
      .update({
        plan_status: 'cancelled',
        updated_at: new Date().toISOString(),
      })
      .eq('id', profile.id);

    if (updateErr) {
      console.error(`[Webhook] ❌ DB update failed on subscription.deleted for ${profile.id}:`, updateErr);
      throw new Error(`Database error on subscription.deleted: ${updateErr.message}`);
    }

    console.log(`[Webhook] Profile ${profile.id} plan_status marked as cancelled`);
  }
}

// ── Subscription Paused ──────────────────────────────────────────
async function handleSubscriptionPaused(subscription) {
  logEvent('⏸️ Subscription paused', {
    subscriptionId: subscription.id,
    customerId: subscription.customer,
  });
}

// ── Subscription Resumed ─────────────────────────────────────────
async function handleSubscriptionResumed(subscription) {
  logEvent('▶️ Subscription resumed', {
    subscriptionId: subscription.id,
    customerId: subscription.customer,
  });
}

// Amounts above this threshold trigger an "unusually high payment" alert (in cents)
const HIGH_PAYMENT_THRESHOLD_CENTS = 50000; // $500

// ── Invoice Payment Succeeded (initial subscription or renewal) ──
async function handlePaymentSucceeded(invoice) {
  const { id, customer, subscription, amount_paid, billing_reason, status, paid } = invoice;

  logEvent('💰 Payment succeeded', {
    invoiceId: id,
    customerId: customer,
    subscriptionId: subscription,
    amountPaid: `$${(amount_paid / 100).toFixed(2)}`,
    billingReason: billing_reason,
    status,
    paid,
  });

  // SAFEGUARD: Verify payment status - do not activate unpaid invoices
  if (status !== 'paid') {
    console.warn(`[Webhook] Invoice ${id} payment status is '${status}'. Skipping profile activation.`);
    return;
  }

  // Monitoring log for unusually high payment amount (non-blocking)
  if (amount_paid >= HIGH_PAYMENT_THRESHOLD_CENTS) {
    logEvent('🚨 Unusually high payment amount detected', {
      invoiceId: id,
      customerId: customer,
      subscriptionId: subscription,
      amountPaid: `$${(amount_paid / 100).toFixed(2)}`,
      billingReason: billing_reason,
    });
  }

  // Extract subscription ID supporting legacy and modern Stripe schemas (e.g. Dahlia parent.subscription_details)
  const subscriptionId = 
    (typeof subscription === 'string' ? subscription : subscription?.id) ||
    invoice.parent?.subscription_details?.subscription ||
    invoice.lines?.data?.[0]?.subscription ||
    null;

  // If this invoice is not tied to a subscription (e.g. one-off payment), skip subscription logic
  if (!subscriptionId) {
    console.log(`[Webhook] Invoice ${id} is not associated with a subscription. Skipping subscription processing.`);
    return;
  }
  const customerId = typeof customer === 'string' ? customer : customer?.id;

  // Retrieve subscription from Stripe to verify status and retrieve metadata
  const sub = await stripe.subscriptions.retrieve(subscriptionId);

  // SAFEGUARD: Do not activate unpaid or incomplete subscriptions
  if (sub.status !== 'active' && sub.status !== 'trialing') {
    console.warn(`[Webhook] Subscription ${subscriptionId} status is '${sub.status}'. Not activating profile.`);
    return;
  }

  const adminClient = createAdminClient();
  const userId = sub.metadata?.userId;

  // Match subscription to authenticated customer profile:
  // 1. By userId in subscription metadata
  // 2. By stripe_customer_id in profiles
  let profile = null;

  const profileSelectCols =
    'id, name, email, stripe_customer_id, plan, plan_status, subscription_id, tag_limit, shipping_name, shipping_street, shipping_city, shipping_state, shipping_zip, shipping_country';

  if (userId) {
    const { data: pById, error: errById } = await adminClient
      .from('profiles')
      .select(profileSelectCols)
      .eq('id', userId)
      .maybeSingle();

    if (errById) {
      console.error(`[Webhook] DB error looking up profile by userId ${userId}:`, errById);
      throw new Error(`DB error finding profile by userId: ${errById.message}`);
    }
    profile = pById;
  }

  if (!profile && customerId) {
    const { data: pByCust, error: errByCust } = await adminClient
      .from('profiles')
      .select(profileSelectCols)
      .eq('stripe_customer_id', customerId)
      .maybeSingle();

    if (errByCust) {
      console.error(`[Webhook] DB error looking up profile by customer ${customerId}:`, errByCust);
      throw new Error(`DB error finding profile by customer ID: ${errByCust.message}`);
    }
    profile = pByCust;
  }

  if (!profile) {
    console.error(`[Webhook] ❌ No customer profile found for subscription ${subscriptionId} (userId: ${userId}, customerId: ${customerId})`);
    throw new Error(`No customer profile found for subscription ${subscriptionId}`);
  }

  // ── 1. Calculate authoritative protection capacity from Stripe subscription items ─
  const { capacity } = await resolveAuthoritativeCapacityWithStripeLookup(sub, stripe);
  const plan = capacity.resolved ? capacity.plan : (profile.plan || 'starter');
  const tagLimit = capacity.resolved ? capacity.totalCapacity : profile.tag_limit;

  // Update customer profile with active subscription details.
  // Never overwrite customer capacity with potentially stale metadata if Stripe items cannot be resolved.
  const updatePayload = {
    plan_status: 'active',
    subscription_id: subscriptionId,
    stripe_customer_id: customerId,
    updated_at: new Date().toISOString(),
  };

  if (capacity.resolved) {
    updatePayload.plan = capacity.plan;
    updatePayload.tag_limit = capacity.totalCapacity;
  } else {
    console.warn(
      `[Webhook] ⚠️ Could not resolve authoritative Stripe items on invoice.payment_succeeded for ${subscriptionId} (${capacity.reason}); preserving existing profile capacity (${profile.tag_limit}).`
    );
  }

  const { error: updateErr } = await adminClient
    .from('profiles')
    .update(updatePayload)
    .eq('id', profile.id);

  if (updateErr) {
    console.error(`[Webhook] ❌ DB update failed for profile ${profile.id}:`, updateErr);
    throw new Error(`Database error updating customer profile: ${updateErr.message}`);
  }

  console.log(`[Webhook] ✅ Successfully activated subscription ${subscriptionId} for profile ${profile.id} (plan: ${plan}, capacity: ${tagLimit} slots, status: active)`);

  // ── 2. Extract & normalize purchased physical hardware items (NO artificial tags!) ──
  // Subscription metadata itemsJson/hardwareTotal only apply to the initial checkout invoice,
  // never to subsequent recurring renewal invoices (billing_reason === 'subscription_cycle').
  const isInitialSubscriptionInvoice = billing_reason === 'subscription_create';

  let rawMetadataItems = null;
  if (isInitialSubscriptionInvoice && sub.metadata?.itemsJson) {
    try {
      const parsedMeta = JSON.parse(sub.metadata.itemsJson);
      if (Array.isArray(parsedMeta)) rawMetadataItems = parsedMeta;
    } catch {}
  }

  const expectedHardwareTotalCents =
    isInitialSubscriptionInvoice && sub.metadata?.hardwareTotal !== undefined && sub.metadata?.hardwareTotal !== ''
      ? Number(sub.metadata.hardwareTotal)
      : null;

  // First try resolving from metadata (initial checkout) + any already-present invoice lines
  let invoiceLines = invoice.lines?.data || [];
  let resolved = resolveReconciledHardwareItems({
    rawMetadataItems,
    invoiceLines,
    expectedHardwareTotalCents,
  });

  // If metadata items were absent, invalid, or failed reconciliation and invoice lines weren't expanded,
  // retrieve the authoritative paid invoice lines from Stripe as the verified fallback.
  const needsInvoiceFallback =
    resolved.items.length === 0 &&
    invoiceLines.length === 0 &&
    (isInitialSubscriptionInvoice || (expectedHardwareTotalCents || 0) > 0);

  if (needsInvoiceFallback) {
    const invWithLines = await stripe.invoices.retrieve(invoice.id, { expand: ['lines.data'] });
    invoiceLines = invWithLines.lines?.data || [];
    resolved = resolveReconciledHardwareItems({
      rawMetadataItems,
      invoiceLines,
      expectedHardwareTotalCents,
    });
  }

  const hardwareItems = resolved.items;

  // ── 3. Create persistent order record if physical products were purchased ──
  if (hardwareItems.length > 0) {
    const paymentIntentId = extractInvoicePaymentIntentId(invoice);

    const paymentId = invoice.id;
    const { data: existingOrder, error: existingOrderErr } = await adminClient
      .from('orders')
      .select('id, order_number')
      .eq('stripe_payment_id', paymentId)
      .maybeSingle();

    if (existingOrderErr) {
      console.error(`[Webhook] ❌ DB error checking existing order for invoice ${paymentId}:`, existingOrderErr);
      throw new Error(`Database error checking existing order: ${existingOrderErr.message}`);
    }

    if (!existingOrder) {
      const orderNumber = `B2M-ORD-${Date.now().toString().slice(-6)}`;
      const hardwareSubtotal = Number(
        hardwareItems.reduce((sum, it) => sum + Number(it.amount), 0).toFixed(2)
      );

      let taxAmountCents = 0;
      if (invoice.tax != null && Number.isFinite(Number(invoice.tax))) {
        taxAmountCents = Number(invoice.tax);
      } else if (Array.isArray(invoice.total_taxes) && invoice.total_taxes.length > 0) {
        taxAmountCents = invoice.total_taxes.reduce((s, t) => s + (Number(t.amount) || 0), 0);
      } else if (invoice.total != null && invoice.subtotal != null) {
        taxAmountCents = Math.max(0, Number(invoice.total) - Number(invoice.subtotal));
      }
      const taxAmount = Number((taxAmountCents / 100).toFixed(2));

      let shippingCostCents = Number(sub.metadata?.shippingTotal || 0);
      if (!Number.isFinite(shippingCostCents) || shippingCostCents < 0) {
        const shipLine = invoiceLines.find(
          l => typeof l.description === 'string' && l.description.toLowerCase().startsWith('shipping')
        );
        shippingCostCents = shipLine ? Math.max(0, Number(shipLine.amount) || 0) : 0;
      }
      const shippingCost = Number((shippingCostCents / 100).toFixed(2));
      const totalPaid = Number((Number(invoice.amount_paid || 0) / 100).toFixed(2));
      const subscriptionCharges = Number(
        Math.max(0, totalPaid - hardwareSubtotal - shippingCost - taxAmount).toFixed(2)
      );

      if (
        !Number.isFinite(hardwareSubtotal) ||
        hardwareSubtotal <= 0 ||
        !Number.isFinite(subscriptionCharges) ||
        !Number.isFinite(totalPaid)
      ) {
        throw new Error(
          `Order financial reconciliation failed for invoice ${invoice.id} (hardware=${hardwareSubtotal}, sub=${subscriptionCharges}, total=${totalPaid})`
        );
      }

      let metaShippingSnapshot = null;
      if (sub.metadata?.shippingAddressJson) {
        try {
          const parsed = JSON.parse(sub.metadata.shippingAddressJson);
          if (parsed && (parsed.line1 || parsed.street || parsed.city || parsed.postal_code || parsed.zip)) {
            metaShippingSnapshot = parsed;
          }
        } catch {}
      }

      const invoiceShippingAddr = invoice.customer_shipping?.address || invoice.customer_address || null;
      const hasInvoiceShipping = Boolean(
        invoiceShippingAddr && (invoiceShippingAddr.line1 || invoiceShippingAddr.city || invoiceShippingAddr.postal_code)
      );

      let orderShippingAddress;
      if (metaShippingSnapshot) {
        orderShippingAddress = {
          name: (metaShippingSnapshot.name || invoice.customer_shipping?.name || invoice.customer_name || profile.name || 'Customer').trim(),
          line1: (metaShippingSnapshot.line1 || metaShippingSnapshot.street || '').trim(),
          line2: (metaShippingSnapshot.line2 || '').trim(),
          city: (metaShippingSnapshot.city || '').trim(),
          state: (metaShippingSnapshot.state || '').trim(),
          postal_code: (metaShippingSnapshot.postal_code || metaShippingSnapshot.zip || '').trim(),
          country: (metaShippingSnapshot.country || 'US').trim(),
        };
      } else if (hasInvoiceShipping) {
        orderShippingAddress = {
          name: (invoice.customer_shipping?.name || invoice.customer_name || profile.name || 'Customer').trim(),
          line1: (invoiceShippingAddr.line1 || '').trim(),
          line2: (invoiceShippingAddr.line2 || '').trim(),
          city: (invoiceShippingAddr.city || '').trim(),
          state: (invoiceShippingAddr.state || '').trim(),
          postal_code: (invoiceShippingAddr.postal_code || '').trim(),
          country: (invoiceShippingAddr.country || 'US').trim(),
        };
      } else {
        orderShippingAddress = {
          name: (profile.shipping_name || profile.name || invoice.customer_name || 'Customer').trim(),
          line1: (profile.shipping_street || '').trim(),
          line2: '',
          city: (profile.shipping_city || '').trim(),
          state: (profile.shipping_state || '').trim(),
          postal_code: (profile.shipping_zip || '').trim(),
          country: (profile.shipping_country || 'US').trim(),
        };
      }

      let resolvedShippingMethod = (sub.metadata?.shippingMethod || '').trim();
      if (!resolvedShippingMethod) {
        const shippingLine = invoiceLines.find(
          l => typeof l.description === 'string' && l.description.toLowerCase().startsWith('shipping —')
        );
        if (shippingLine) {
          const m = shippingLine.description.match(/^Shipping\s+—\s+([^(]+)/i);
          if (m && m[1]) resolvedShippingMethod = m[1].trim();
        }
      }
      if (!resolvedShippingMethod) {
        resolvedShippingMethod = 'Standard Economy';
      }

      const orderData = {
        order_number: orderNumber,
        stripe_payment_id: paymentId,
        user_id: profile.id,
        customer_name: orderShippingAddress.name || profile.name || invoice.customer_name || 'Customer',
        customer_email: profile.email || invoice.customer_email,
        shipping_address: orderShippingAddress,
        items: hardwareItems,
        hardware_subtotal: hardwareSubtotal,
        subscription_charges: subscriptionCharges,
        shipping_cost: shippingCost,
        shipping_method: resolvedShippingMethod,
        tax_amount: taxAmount,
        total_amount: totalPaid,
        stripe_payment_intent_id: paymentIntentId,
        stripe_invoice_id: invoice.id,
        stripe_subscription_id: subscriptionId,
        order_type: 'initial_checkout',
        payment_status: 'paid',
        fulfillment_status: 'unfulfilled',
      };

      const { data: newOrder, error: orderInsertErr } = await adminClient
        .from('orders')
        .insert(orderData)
        .select('*')
        .single();

      if (orderInsertErr) {
        // Concurrent webhook delivery already inserted this order -> safe idempotent no-op
        if (orderInsertErr.code === '23505') {
          console.log(`[Webhook] ⏩ Duplicate order insert prevented by unique constraint for invoice ${invoice.id}.`);
        } else {
          console.error('[Webhook] ❌ Failed to insert order:', orderInsertErr);
          throw new Error(`Failed to persist order for invoice ${invoice.id}: ${orderInsertErr.message}`);
        }
      } else {
        console.log(`[Webhook] 🛍️ Created order ${newOrder.order_number} for customer ${profile.id} with ${hardwareItems.length} product(s) [source: ${resolved.source}].`);
        // Non-blocking transactional emails (Admin New Order + Customer Order Confirmation)
        await sendNewOrderNotifications(newOrder, {
          supabase: adminClient,
          actorId: profile.id,
          planName: plan,
          billingCycle: sub.metadata?.billingCycle || null,
        });
      }
    } else {
      console.log(`[Webhook] ⏩ Order already recorded (${existingOrder.order_number}) for invoice ${invoice.id}. Skipping duplicate order creation.`);
    }
  } else {
    console.log(`[Webhook] ℹ️ Invoice ${invoice.id} contains no physical hardware items (renewal or subscription only). No physical order created.`);
  }

  if (billing_reason === 'subscription_create') {
    console.log(`[Webhook] 🎉 First payment confirmed! Active plan: ${plan} for customer ${customerId}`);
  } else if (billing_reason === 'subscription_cycle') {
    console.log(`[Webhook] 🔁 Renewal payment of $${(amount_paid / 100).toFixed(2)} confirmed for profile ${profile.id}`);
  }
}

// ── Invoice Payment Failed (card declined, expired, etc) ─────────
async function handlePaymentFailed(invoice) {
  const { id, customer, subscription, amount_due, attempt_count, next_payment_attempt } = invoice;

  logEvent('❌ Payment FAILED', {
    invoiceId: id,
    customerId: customer,
    subscriptionId: subscription,
    amountDue: `$${(amount_due / 100).toFixed(2)}`,
    attemptCount: attempt_count,
    nextRetry: next_payment_attempt
      ? new Date(next_payment_attempt * 1000).toISOString()
      : 'NO MORE RETRIES',
  });

  if (attempt_count >= 2) {
    logEvent('⚠️ Repeated failed payment detected', {
      invoiceId: id,
      customerId: customer,
      subscriptionId: subscription,
      attemptCount: attempt_count,
      amountDue: `$${(amount_due / 100).toFixed(2)}`,
    });
  }

  // Extract subscription ID supporting legacy and modern Stripe schemas
  const subscriptionId = 
    (typeof subscription === 'string' ? subscription : subscription?.id) ||
    invoice.parent?.subscription_details?.subscription ||
    invoice.lines?.data?.[0]?.subscription ||
    null;

  // Update profile status to past_due if tied to a subscription
  if (subscriptionId) {
    const customerId = typeof customer === 'string' ? customer : customer?.id;
    const adminClient = createAdminClient();

    let profile = null;
    const { data: pBySub, error: errBySub } = await adminClient
      .from('profiles')
      .select('id, plan_status')
      .eq('subscription_id', subscriptionId)
      .maybeSingle();

    if (errBySub) {
      console.error('[Webhook] DB error finding profile on payment.failed:', errBySub);
      throw new Error(`DB error finding profile: ${errBySub.message}`);
    }
    profile = pBySub;

    if (!profile && customerId) {
      const { data: pByCust, error: errByCust } = await adminClient
        .from('profiles')
        .select('id, plan_status')
        .eq('stripe_customer_id', customerId)
        .maybeSingle();

      if (errByCust) {
        console.error('[Webhook] DB error finding profile by customer on payment.failed:', errByCust);
        throw new Error(`DB error finding profile: ${errByCust.message}`);
      }
      profile = pByCust;
    }

    if (profile) {
      const { error: updateErr } = await adminClient
        .from('profiles')
        .update({
          plan_status: 'past_due',
          updated_at: new Date().toISOString(),
        })
        .eq('id', profile.id);

      if (updateErr) {
        console.error(`[Webhook] ❌ DB update failed on payment.failed for ${profile.id}:`, updateErr);
        throw new Error(`Database error on payment.failed: ${updateErr.message}`);
      }

      console.log(`[Webhook] Profile ${profile.id} plan_status marked as past_due`);
    }
  }
}

// ── Invoice Finalized (ready to be paid) ─────────────────────────
async function handleInvoiceFinalized(invoice) {
  logEvent('📄 Invoice finalized', {
    invoiceId: invoice.id,
    customerId: invoice.customer,
    amount: `$${(invoice.amount_due / 100).toFixed(2)}`,
    hostedUrl: invoice.hosted_invoice_url,
  });
}

// ── Customer Updated ─────────────────────────────────────────────
async function handleCustomerUpdated(customer) {
  logEvent('👤 Customer updated', {
    customerId: customer.id,
    email: customer.email,
    name: customer.name,
  });

  // TODO: Sync customer data changes to your DB
}

// ── Checkout Session Completed ───────────────────────────────────
async function handleCheckoutSessionCompleted(session) {
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('[Webhook] 🛒 CHECKOUT SESSION COMPLETED');
  console.log('[Webhook] Session ID:', session.id);
  console.log('[Webhook] Payment Status:', session.payment_status);
  console.log('[Webhook] Metadata:', JSON.stringify(session.metadata));
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

  if (session.metadata?.type !== 'mail_it_back') {
    console.log('[Webhook] ⏩ Not a mail_it_back checkout — skipping');
    return;
  }

  console.log('[Webhook] ✅ Step 1: mail_it_back identified');

  const { b2m_shipment_id, easypost_shipment_id, easypost_rate_id, base_cost, markup_amount, final_price, carrier, override_destination } = session.metadata;

  console.log('[Webhook] b2m_shipment_id:', b2m_shipment_id);
  console.log('[Webhook] easypost_shipment_id:', easypost_shipment_id);
  console.log('[Webhook] easypost_rate_id:', easypost_rate_id);

  if (!b2m_shipment_id || !easypost_shipment_id || !easypost_rate_id) {
    console.error('[Webhook] ❌ ABORT: Missing required metadata');
    return;
  }

  // Idempotency safeguard: Check if label was already generated for this shipment to prevent duplicate postage purchases on webhook retries
  try {
    const adminClientInit = createAdminClient();
    const { data: existingShipment } = await adminClientInit
      .from('shipments')
      .select('id, status, tracking_code, label_url')
      .eq('id', b2m_shipment_id)
      .single();

    if (existingShipment?.status === 'label_generated' && existingShipment?.label_url) {
      console.log(`[Webhook] ⏩ Shipment ${b2m_shipment_id} already has a generated label (${existingShipment.tracking_code}). Skipping duplicate EasyPost purchase.`);
      return;
    }
  } catch (checkErr) {
    console.warn('[Webhook] Non-critical idempotency check warning:', checkErr.message);
  }

  let shipmentToBuy = easypost_shipment_id;
  let rateToBuy = easypost_rate_id;

  if (override_destination && override_destination.trim() !== '') {
    console.log('[Webhook] 📍 Pickup override detected');
    try {
      const pickupAddr = JSON.parse(override_destination);
      const orig = await easypost.Shipment.retrieve(easypost_shipment_id);
      const newShip = await easypost.Shipment.create({
        from_address: orig.from_address,
        to_address: { name: pickupAddr.name || 'Pickup', street1: pickupAddr.street1, city: pickupAddr.city, state: pickupAddr.state, zip: pickupAddr.zip, country: 'US' },
        parcel: orig.parcel
      });
      const match = newShip.rates.find(r => r.carrier === carrier && r.service === orig.rates.find(or => or.id === easypost_rate_id)?.service);
      if (match) { shipmentToBuy = newShip.id; rateToBuy = match.id; }
      else {
        const fb = newShip.rates.filter(r => r.carrier === carrier).sort((a,b) => parseFloat(a.rate) - parseFloat(b.rate))[0];
        if (fb) { shipmentToBuy = newShip.id; rateToBuy = fb.id; }
      }
    } catch (e) { console.error('[Webhook] Pickup error:', e.message); }
  }

  console.log('[Webhook] ✅ Step 2: Buying label...', shipmentToBuy, rateToBuy);
  let bought;
  try {
    bought = await easypost.Shipment.buy(shipmentToBuy, rateToBuy);
    console.log('[Webhook] ✅ Step 3: Label bought! Tracking:', bought.tracking_code);
  } catch (buyErr) {
    console.error('[Webhook] ❌ EASYPOST BUY FAILED:', buyErr.message);
    console.error('[Webhook] EasyPost error detail:', JSON.stringify(buyErr, Object.getOwnPropertyNames(buyErr), 2));
    return;
  }

  const trackingCode = bought.tracking_code;
  const labelUrl = bought.postage_label?.label_url;
  console.log('[Webhook] Label URL:', labelUrl);

  console.log('[Webhook] ✅ Step 4: Updating DB...');
  const adminClient = createAdminClient();

  const updateData = { stripe_payment_intent_id: session.payment_intent, tracking_code: trackingCode, label_url: labelUrl, status: 'label_generated' };
  try {
    if (base_cost) updateData.base_cost = parseFloat(base_cost);
    if (markup_amount) updateData.markup_amount = parseFloat(markup_amount);
    if (final_price) updateData.final_price = parseFloat(final_price);
  } catch (e) { /* ignore */ }

  console.log('[Webhook] Payload:', JSON.stringify(updateData));

  let { data: dbShipment, error: updateError } = await adminClient.from('shipments').update(updateData).eq('id', b2m_shipment_id).select().single();

  if (updateError) {
    console.error('[Webhook] ⚠️ Update failed:', JSON.stringify(updateError));
    console.log('[Webhook] Retrying without financial columns...');
    const { data: r, error: re } = await adminClient.from('shipments').update({ stripe_payment_intent_id: session.payment_intent, tracking_code: trackingCode, label_url: labelUrl, status: 'label_generated' }).eq('id', b2m_shipment_id).select().single();
    dbShipment = r;
    updateError = re;
  }

  if (updateError) {
    console.error('[Webhook] ❌ DB FAILED:', JSON.stringify(updateError));
    return;
  }

  console.log('[Webhook] ✅ Step 5: DB updated to label_generated');

  if (dbShipment?.chat_session_id) {
    console.log('[Webhook] ✅ Step 6: Sending chat msg...');
    const qrPageUrl = `${process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000'}/scan/label/${b2m_shipment_id}`;
    const { error: msgErr } = await adminClient.from('messages').insert({
      tag_id: dbShipment.tag_id, chat_session_id: dbShipment.chat_session_id, is_system: true,
      content: `🎉 The owner has prepaid for return shipping!\n\nTracking: ${trackingCode}\n\n📱 No printer? Show this QR code at any ${carrier || 'carrier'} location:\n${qrPageUrl}\n\n🖨️ Or download and print the label:\n${labelUrl}`
    });
    if (msgErr) console.error('[Webhook] ⚠️ Chat msg error:', msgErr);
    else console.log('[Webhook] ✅ Chat msg sent!');
  }

  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`[Webhook] 🎉 COMPLETE: ${b2m_shipment_id}`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
}

// ── Dispute Created ───────────────────────────────────────────────
async function handleDisputeCreated(dispute) {
  const { id, charge, amount, currency, reason, status } = dispute;

  logEvent('🚨 Dispute CREATED', {
    disputeId: id,
    chargeId: charge,
    amount: `$${(amount / 100).toFixed(2)} ${currency.toUpperCase()}`,
    reason,
    status,
  });
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// UTILITY
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function logEvent(label, data) {
  console.log(`[Webhook] ${label}`, JSON.stringify(data, null, 2));
}
