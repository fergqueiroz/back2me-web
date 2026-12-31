/**
 * Narrowly scoped Stripe full-refund synchronization for physical hardware orders.
 *
 * Scope & safety invariants:
 * - Only acts on CONFIRMED (status === 'succeeded') FULL refunds covering the full paid amount.
 * - Partial, pending, failed, or canceled refunds never automatically cancel an order.
 * - Updates only the matching row in `public.orders`:
 *     - Unshipped orders -> payment_status = 'refunded', fulfillment_status = 'cancelled'
 *       (releases unallocated inventory reservations dynamically without changing physical stock).
 *     - Already shipped orders (e.g. lost in transit) -> payment_status = 'refunded' only
 *       (preserves fulfillment_status = 'shipped' and never restocks lost merchandise).
 * - Preserves order history, `tags`, `inventory_skus`, `inventory_ledger`, `shipments` (Mail It Back),
 *   and `profiles` (subscription cancellation stays governed by subscription webhooks).
 * - Fully idempotent across repeated webhook deliveries or overlapping events
 *   (`charge.refunded`, `refund.updated`, `credit_note.created`, `credit_note.updated`).
 */

function extractId(val) {
  if (!val) return null;
  if (typeof val === 'string') return val.trim() || null;
  if (typeof val === 'object' && typeof val.id === 'string') return val.id.trim() || null;
  return null;
}

/**
 * Resolves the PaymentIntent ID from a Stripe Invoice across both legacy and
 * Dahlia (2025/2026) invoice schemas.
 */
export function extractInvoicePaymentIntentId(invoice) {
  if (!invoice || typeof invoice !== 'object') return null;

  const direct = extractId(invoice.payment_intent);
  if (direct) return direct;

  const payments = Array.isArray(invoice.payments?.data) ? invoice.payments.data : [];
  for (const entry of payments) {
    const pi = extractId(entry?.payment?.payment_intent);
    if (pi) return pi;
  }

  return null;
}

/**
 * Verifies whether a Stripe Charge has CONFIRMED (`status === 'succeeded'`)
 * refunds covering the full `charge.amount`.
 */
export async function verifyChargeConfirmedFullRefund(charge, stripeClient) {
  if (!charge || typeof charge !== 'object') {
    return { confirmedFull: false, reason: 'missing_charge' };
  }

  const chargeAmount = Number(charge.amount || 0);
  const amountRefunded = Number(charge.amount_refunded || 0);

  if (!Number.isFinite(chargeAmount) || chargeAmount <= 0) {
    return { confirmedFull: false, reason: 'invalid_charge_amount' };
  }

  if (!charge.refunded || amountRefunded < chargeAmount) {
    return { confirmedFull: false, reason: 'partial_or_not_fully_refunded' };
  }

  let refundsList = null;
  if (Array.isArray(charge.refunds?.data) && charge.refunds.data.length > 0 && !charge.refunds.has_more) {
    refundsList = charge.refunds.data;
  } else if (stripeClient?.refunds?.list && charge.id) {
    const listed = await stripeClient.refunds.list({ charge: charge.id, limit: 100 });
    refundsList = Array.isArray(listed?.data) ? listed.data : [];
  }

  if (!Array.isArray(refundsList) || refundsList.length === 0) {
    return { confirmedFull: false, reason: 'refund_records_unavailable' };
  }

  let succeededCents = 0;
  let hasPending = false;
  let hasFailed = false;

  for (const refund of refundsList) {
    if (refund?.status === 'succeeded') {
      succeededCents += Number(refund.amount || 0);
    } else if (refund?.status === 'pending') {
      hasPending = true;
    } else if (refund?.status === 'failed' || refund?.status === 'canceled') {
      hasFailed = true;
    }
  }

  if (succeededCents < chargeAmount) {
    if (hasPending) return { confirmedFull: false, reason: 'refund_pending' };
    if (hasFailed) return { confirmedFull: false, reason: 'refund_failed_or_canceled' };
    return { confirmedFull: false, reason: 'partial_succeeded_refund' };
  }

  return {
    confirmedFull: true,
    reason: 'confirmed_full_refund',
    chargeAmountCents: chargeAmount,
    succeededRefundCents: succeededCents,
  };
}

/**
 * Resolves the invoice ID associated with a Charge / PaymentIntent, supporting
 * both legacy `charge.invoice` and Stripe Dahlia `invoicePayments.list`.
 */
async function resolveInvoiceIdForPayment({ invoiceId, paymentIntentId, stripeClient }) {
  if (invoiceId) return invoiceId;
  if (!paymentIntentId || !stripeClient?.invoicePayments?.list) return null;

  try {
    const invPayments = await stripeClient.invoicePayments.list({
      payment: { type: 'payment_intent', payment_intent: paymentIntentId },
      limit: 5,
    });
    const first = Array.isArray(invPayments?.data) ? invPayments.data[0] : null;
    return extractId(first?.invoice);
  } catch (err) {
    console.warn('[Webhook][RefundSync] invoicePayments lookup failed (non-fatal):', err?.message);
    return null;
  }
}

/**
 * Looks up the single matching hardware order in `public.orders` using exact
 * Stripe identifiers (`stripe_invoice_id`, `stripe_payment_intent_id`, `stripe_payment_id`).
 * Never guesses by customer email or amount.
 */
export async function findOrderForStripeRefund({ invoiceId, paymentIntentId, adminClient }) {
  const selectCols =
    'id, order_number, payment_status, fulfillment_status, stripe_payment_id, stripe_payment_intent_id, stripe_invoice_id, updated_at';

  const lookupSteps = [];
  if (invoiceId) {
    lookupSteps.push(['stripe_invoice_id', invoiceId]);
    lookupSteps.push(['stripe_payment_id', invoiceId]);
  }
  if (paymentIntentId) {
    lookupSteps.push(['stripe_payment_intent_id', paymentIntentId]);
    lookupSteps.push(['stripe_payment_id', paymentIntentId]);
  }

  for (const [column, value] of lookupSteps) {
    const { data, error } = await adminClient
      .from('orders')
      .select(selectCols)
      .eq(column, value)
      .maybeSingle();

    if (error) {
      throw new Error(`DB error looking up order by ${column}: ${error.message}`);
    }
    if (data) return data;
  }

  return null;
}

/**
 * Idempotently applies a confirmed full refund to an order row without modifying
 * physical stock, allocated tags, or inventory ledger records.
 */
export async function applyFullRefundToOrder(order, { adminClient, source = 'stripe_refund', stripeRefId = null }) {
  if (!order) {
    return { matched: false, updated: false, reason: 'no_matching_order', order: null };
  }

  const isShipped = order.fulfillment_status === 'shipped';
  const targetFulfillmentStatus = isShipped ? 'shipped' : 'cancelled';

  if (
    order.payment_status === 'refunded' &&
    order.fulfillment_status === targetFulfillmentStatus
  ) {
    return {
      matched: true,
      updated: false,
      reason: 'already_refunded',
      order,
    };
  }

  const nowIso = new Date().toISOString();

  if (!isShipped) {
    // Guard against concurrent fulfillOrder() transitioning this order to 'shipped'
    // between SELECT and UPDATE — never overwrite 'shipped' back to 'cancelled'.
    const { data: cancelledOrder, error: cancelErr } = await adminClient
      .from('orders')
      .update({
        payment_status: 'refunded',
        fulfillment_status: 'cancelled',
        updated_at: nowIso,
      })
      .eq('id', order.id)
      .neq('fulfillment_status', 'shipped')
      .select('id, order_number, payment_status, fulfillment_status, updated_at')
      .maybeSingle();

    if (cancelErr) {
      throw new Error(
        `Failed updating refunded order ${order.order_number || order.id}: ${cancelErr.message}`
      );
    }

    if (cancelledOrder) {
      console.log(
        `[Webhook][RefundSync] ✅ Synced confirmed full refund (${source}${stripeRefId ? `:${stripeRefId}` : ''}) -> order ${cancelledOrder.order_number} (payment_status=${cancelledOrder.payment_status}, fulfillment_status=${cancelledOrder.fulfillment_status})`
      );
      return {
        matched: true,
        updated: true,
        reason: 'unshipped_order_refunded_and_cancelled',
        order: cancelledOrder,
      };
    }
    // 0 rows updated means fulfillOrder concurrently marked it 'shipped' -> fall through
    // to mark payment_status='refunded' ONLY while preserving fulfillment_status='shipped'.
  }

  const { data: shippedRefundedOrder, error: shippedUpdateErr } = await adminClient
    .from('orders')
    .update({
      payment_status: 'refunded',
      updated_at: nowIso,
    })
    .eq('id', order.id)
    .select('id, order_number, payment_status, fulfillment_status, updated_at')
    .single();

  if (shippedUpdateErr) {
    throw new Error(
      `Failed updating shipped refunded order ${order.order_number || order.id}: ${shippedUpdateErr.message}`
    );
  }

  console.log(
    `[Webhook][RefundSync] ✅ Synced confirmed full refund (${source}${stripeRefId ? `:${stripeRefId}` : ''}) -> order ${shippedRefundedOrder.order_number} (payment_status=${shippedRefundedOrder.payment_status}, fulfillment_status=${shippedRefundedOrder.fulfillment_status})`
  );

  return {
    matched: true,
    updated: true,
    reason: 'shipped_order_marked_refunded',
    order: shippedRefundedOrder,
  };
}

/**
 * Handles `charge.refunded` events.
 */
export async function syncChargeRefundToOrder(charge, { stripeClient, adminClient }) {
  const verification = await verifyChargeConfirmedFullRefund(charge, stripeClient);
  if (!verification.confirmedFull) {
    return {
      matched: false,
      updated: false,
      reason: verification.reason,
      order: null,
    };
  }

  const paymentIntentId = extractId(charge.payment_intent);
  const invoiceId = await resolveInvoiceIdForPayment({
    invoiceId: extractId(charge.invoice),
    paymentIntentId,
    stripeClient,
  });

  if (!invoiceId && !paymentIntentId) {
    return { matched: false, updated: false, reason: 'missing_order_identifiers', order: null };
  }

  const order = await findOrderForStripeRefund({ invoiceId, paymentIntentId, adminClient });
  return applyFullRefundToOrder(order, {
    adminClient,
    source: 'charge.refunded',
    stripeRefId: charge.id || null,
  });
}

/**
 * Handles `refund.updated` events (e.g., when a pending refund transitions to `succeeded`).
 */
export async function syncRefundUpdateToOrder(refund, { stripeClient, adminClient }) {
  if (!refund || typeof refund !== 'object') {
    return { matched: false, updated: false, reason: 'missing_refund', order: null };
  }

  if (refund.status !== 'succeeded') {
    return {
      matched: false,
      updated: false,
      reason: `refund_status_${refund.status || 'unknown'}`,
      order: null,
    };
  }

  let charge = typeof refund.charge === 'object' && refund.charge?.id ? refund.charge : null;
  const chargeId = extractId(refund.charge);

  if (!charge && chargeId && stripeClient?.charges?.retrieve) {
    charge = await stripeClient.charges.retrieve(chargeId, { expand: ['refunds'] });
  }

  if (!charge) {
    const paymentIntentId = extractId(refund.payment_intent);
    if (paymentIntentId && stripeClient?.paymentIntents?.retrieve) {
      const pi = await stripeClient.paymentIntents.retrieve(paymentIntentId, {
        expand: ['latest_charge.refunds'],
      });
      if (pi?.latest_charge && typeof pi.latest_charge === 'object') {
        charge = pi.latest_charge;
      } else if (typeof pi?.latest_charge === 'string' && stripeClient?.charges?.retrieve) {
        charge = await stripeClient.charges.retrieve(pi.latest_charge, { expand: ['refunds'] });
      }
    }
  }

  if (!charge) {
    return { matched: false, updated: false, reason: 'charge_not_found_for_refund', order: null };
  }

  return syncChargeRefundToOrder(charge, { stripeClient, adminClient });
}

/**
 * Resolves confirmed (`succeeded`) refunds attached to a Stripe Credit Note,
 * supporting both `creditNote.refunds[]` (modern Stripe API) and `creditNote.refund` (legacy).
 */
async function resolveCreditNoteRefunds(creditNote, stripeClient) {
  const rawRefs = [];

  if (Array.isArray(creditNote.refunds) && creditNote.refunds.length > 0) {
    for (const entry of creditNote.refunds) {
      if (entry?.refund) {
        rawRefs.push({
          ref: entry.refund,
          amountRefunded: Number(entry.amount_refunded || 0),
        });
      }
    }
  } else if (creditNote.refund) {
    rawRefs.push({
      ref: creditNote.refund,
      amountRefunded: Number(creditNote.refund_amount || creditNote.amount || 0),
    });
  }

  const resolved = [];
  for (const item of rawRefs) {
    let refundObj = null;
    if (typeof item.ref === 'object' && item.ref?.status) {
      refundObj = item.ref;
    } else {
      const refundId = extractId(item.ref);
      if (refundId && stripeClient?.refunds?.retrieve) {
        refundObj = await stripeClient.refunds.retrieve(refundId);
      }
    }
    if (refundObj) {
      resolved.push({
        refund: refundObj,
        amountRefunded: item.amountRefunded || Number(refundObj.amount || 0),
      });
    }
  }

  return resolved;
}

/**
 * Handles `credit_note.created` and `credit_note.updated` events for refunds issued
 * via Stripe Credit Notes.
 */
export async function syncCreditNoteRefundToOrder(creditNote, { stripeClient, adminClient }) {
  if (!creditNote || typeof creditNote !== 'object') {
    return { matched: false, updated: false, reason: 'missing_credit_note', order: null };
  }

  if (creditNote.status !== 'issued') {
    return {
      matched: false,
      updated: false,
      reason: `credit_note_status_${creditNote.status || 'unknown'}`,
      order: null,
    };
  }

  const invoiceId = extractId(creditNote.invoice);
  if (!invoiceId) {
    return { matched: false, updated: false, reason: 'missing_invoice_id', order: null };
  }

  const refundEntries = await resolveCreditNoteRefunds(creditNote, stripeClient);
  if (refundEntries.length === 0) {
    return { matched: false, updated: false, reason: 'credit_note_without_refund', order: null };
  }

  let succeededRefundCents = 0;
  let hasPending = false;
  let firstChargeId = null;
  let firstPaymentIntentId = null;

  for (const { refund } of refundEntries) {
    if (!firstChargeId) firstChargeId = extractId(refund.charge);
    if (!firstPaymentIntentId) firstPaymentIntentId = extractId(refund.payment_intent);

    if (refund.status === 'succeeded') {
      succeededRefundCents += Number(refund.amount || 0);
    } else if (refund.status === 'pending') {
      hasPending = true;
    }
  }

  // Retrieve authoritative invoice to verify full refund against invoice.amount_paid
  let invoiceAmountPaid = null;
  if (stripeClient?.invoices?.retrieve) {
    const invoice = await stripeClient.invoices.retrieve(invoiceId);
    invoiceAmountPaid = Number(invoice?.amount_paid || 0);
    if (!firstPaymentIntentId) {
      firstPaymentIntentId = extractInvoicePaymentIntentId(invoice);
    }
  }

  let confirmedFull = false;
  if (Number.isFinite(invoiceAmountPaid) && invoiceAmountPaid > 0) {
    if (succeededRefundCents >= invoiceAmountPaid) {
      confirmedFull = true;
    } else if (firstChargeId && stripeClient?.charges?.retrieve) {
      // Check cumulative refunds on the underlying charge (e.g. multiple credit notes totaling 100%)
      const charge = await stripeClient.charges.retrieve(firstChargeId, { expand: ['refunds'] });
      const chargeCheck = await verifyChargeConfirmedFullRefund(charge, stripeClient);
      confirmedFull = chargeCheck.confirmedFull;
    }
  }

  if (!confirmedFull) {
    return {
      matched: false,
      updated: false,
      reason: hasPending ? 'credit_note_refund_pending' : 'partial_or_unconfirmed_credit_note_refund',
      order: null,
    };
  }

  const order = await findOrderForStripeRefund({
    invoiceId,
    paymentIntentId: firstPaymentIntentId,
    adminClient,
  });

  return applyFullRefundToOrder(order, {
    adminClient,
    source: 'credit_note',
    stripeRefId: creditNote.id || null,
  });
}
