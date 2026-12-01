// Server-only transactional email delivery service powered by Resend.
// - Never imports into client components and never logs or exposes RESEND_API_KEY.
// - Enforces strict development recipient allowlist so dev/test runs cannot email real customers.
// - Enforces multi-layer duplicate prevention (persistent admin_audit_logs + Resend Idempotency-Key).
// - Strictly non-blocking: email errors are logged & persisted, never thrown to callers.

import { createAdminClient } from './supabase/server';
import { isCanonicalProductionEnv } from './app-env.js';
import {
  buildAdminNewOrderEmail,
  buildCustomerOrderConfirmationEmail,
  buildCustomerOrderShippedEmail,
  buildAdminInquiryNotificationEmail,
} from './email-templates';

const RESEND_API_URL = 'https://api.resend.com/emails';
export const EMAIL_SENDER = 'Back2Me Global <hello@back2meglobal.com>';
export const CUSTOMER_REPLY_TO = 'support@back2meglobal.com';
export const DEFAULT_ADMIN_EMAIL = 'hello@back2meglobal.com';

export function getAdminOrderEmail() {
  return (process.env.ADMIN_ORDER_NOTIFICATION_EMAIL || DEFAULT_ADMIN_EMAIL).trim().toLowerCase();
}

/**
 * Returns true whenever the runtime is development, staging, preview, or Stripe Sandbox.
 * Fail-closed: enforces EMAIL_DEV_ALLOWLIST unless confirmed canonical production with live Stripe.
 */
export function isDevelopmentOrSandboxEnv() {
  if (!isCanonicalProductionEnv()) return true;
  const stripeKey = process.env.STRIPE_SECRET_KEY || '';
  if (stripeKey.startsWith('sk_test_')) return true;
  return false;
}

/**
 * Parses comma-separated allowlisted recipient emails permitted in development/sandbox mode.
 * If empty or unset in development, NO outbound emails are sent.
 */
export function getDevEmailAllowlist() {
  const raw = process.env.EMAIL_DEV_ALLOWLIST || '';
  return raw
    .split(',')
    .map(e => e.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Checks whether a given recipient is permitted to receive an email in the current environment.
 */
export function evaluateRecipientSafety(recipientEmail) {
  const normalized = (recipientEmail || '').trim().toLowerCase();
  if (!normalized || !normalized.includes('@')) {
    return { allowed: false, reason: 'Missing or invalid recipient email address.' };
  }

  if (!isDevelopmentOrSandboxEnv()) {
    return { allowed: true, recipient: normalized };
  }

  const allowlist = getDevEmailAllowlist();
  if (allowlist.length === 0) {
    return {
      allowed: false,
      reason: 'Development email guard active: EMAIL_DEV_ALLOWLIST is not configured. No outbound email sent.',
    };
  }

  if (!allowlist.includes(normalized)) {
    return {
      allowed: false,
      reason: `Development email guard active: recipient "${normalized}" is not in EMAIL_DEV_ALLOWLIST.`,
    };
  }

  return { allowed: true, recipient: normalized };
}

async function hasAlreadySentEmail(supabase, targetId, idempotencyKey) {
  if (!supabase || !idempotencyKey) return false;
  try {
    const { data, error } = await supabase
      .from('admin_audit_logs')
      .select('id')
      .eq('action', 'EMAIL_NOTIFICATION_SENT')
      .eq('target_id', String(targetId))
      .contains('metadata', { idempotency_key: idempotencyKey })
      .maybeSingle();

    if (error) {
      console.warn('[Email] Idempotency lookup warning:', error.message);
      return false;
    }
    return Boolean(data);
  } catch (err) {
    console.warn('[Email] Idempotency lookup exception:', err.message);
    return false;
  }
}

async function recordEmailAudit(supabase, { actorId, action, targetType = 'orders', targetId, metadata }) {
  if (!supabase) return;
  try {
    await supabase.from('admin_audit_logs').insert({
      admin_id: actorId || null,
      action,
      target_type: targetType,
      target_id: targetId ? String(targetId) : null,
      metadata,
    });
  } catch (err) {
    console.warn('[Email] Audit log insert warning:', err.message);
  }
}

/**
 * Core server-side Resend sender with dev safety guard, persistent idempotency,
 * Resend Idempotency-Key header, and non-blocking error capture.
 */
export async function sendTransactionalEmail({
  emailType,
  orderId,
  orderNumber,
  targetType = 'orders',
  to,
  replyTo = null,
  subject,
  html,
  text,
  idempotencyKey,
  supabase = null,
  actorId = null,
  fetchImpl = globalThis.fetch,
}) {
  const client = supabase || (() => {
    try {
      return createAdminClient();
    } catch {
      return null;
    }
  })();

  const baseMeta = {
    idempotency_key: idempotencyKey,
    email_type: emailType,
    order_id: orderId || null,
    order_number: orderNumber || null,
    to: (to || '').trim().toLowerCase(),
    subject,
  };

  try {
    // 1. Persistent duplicate prevention check
    if (orderId && idempotencyKey) {
      const alreadySent = await hasAlreadySentEmail(client, orderId, idempotencyKey);
      if (alreadySent) {
        console.log(`[Email] ⏩ Duplicate ${emailType} skipped for order ${orderNumber || orderId} (${idempotencyKey})`);
        return { ok: true, skipped: true, duplicate: true, status: 'duplicate_skipped' };
      }
    }

    // 2. Development/sandbox recipient safety guard
    const safety = evaluateRecipientSafety(to);
    if (!safety.allowed) {
      console.warn(`[Email] 🛡️ Blocked ${emailType} for order ${orderNumber || orderId}: ${safety.reason}`);
      await recordEmailAudit(client, {
        actorId,
        action: 'EMAIL_NOTIFICATION_BLOCKED_DEV',
        targetType,
        targetId: orderId,
        metadata: {
          ...baseMeta,
          status: 'blocked_dev_guard',
          reason: safety.reason,
          blocked_at: new Date().toISOString(),
        },
      });
      return { ok: false, skipped: true, status: 'blocked_dev_guard', reason: safety.reason };
    }

    // 3. Verify server-only RESEND_API_KEY is present (never logged)
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) {
      const reason = 'RESEND_API_KEY is not configured on the server.';
      console.error(`[Email] ❌ Failed ${emailType} for order ${orderNumber || orderId}: ${reason}`);
      await recordEmailAudit(client, {
        actorId,
        action: 'EMAIL_NOTIFICATION_FAILED',
        targetType,
        targetId: orderId,
        metadata: {
          ...baseMeta,
          status: 'failed',
          error: reason,
          failed_at: new Date().toISOString(),
        },
      });
      return { ok: false, status: 'failed', error: reason };
    }

    // 4. Send via Resend REST API with Idempotency-Key
    const payload = {
      from: EMAIL_SENDER,
      to: [safety.recipient],
      subject,
      html,
      text,
      ...(replyTo ? { reply_to: replyTo } : {}),
    };

    const headers = {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    };

    const response = await fetchImpl(RESEND_API_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });

    let responseData = null;
    try {
      responseData = await response.json();
    } catch {
      responseData = null;
    }

    if (!response.ok) {
      const errMsg = responseData?.message || responseData?.error || `Resend HTTP ${response.status}`;
      console.error(`[Email] ❌ Resend delivery failed for ${emailType} (${orderNumber || orderId}):`, errMsg);
      await recordEmailAudit(client, {
        actorId,
        action: 'EMAIL_NOTIFICATION_FAILED',
        targetType,
        targetId: orderId,
        metadata: {
          ...baseMeta,
          status: 'failed',
          http_status: response.status,
          error: errMsg,
          failed_at: new Date().toISOString(),
        },
      });
      return { ok: false, status: 'failed', httpStatus: response.status, error: errMsg };
    }

    const resendEmailId = responseData?.id || null;
    console.log(`[Email] ✅ Sent ${emailType} for order ${orderNumber || orderId} to ${safety.recipient} (Resend ID: ${resendEmailId || 'n/a'})`);

    await recordEmailAudit(client, {
      actorId,
      action: 'EMAIL_NOTIFICATION_SENT',
      targetType,
      targetId: orderId,
      metadata: {
        ...baseMeta,
        status: 'sent',
        resend_email_id: resendEmailId,
        sent_at: new Date().toISOString(),
      },
    });

    return { ok: true, status: 'sent', resendEmailId };
  } catch (err) {
    const errMsg = err?.message || 'Unexpected email delivery error';
    console.error(`[Email] ❌ Exception sending ${emailType} (${orderNumber || orderId}):`, errMsg);
    await recordEmailAudit(client, {
      actorId,
      action: 'EMAIL_NOTIFICATION_FAILED',
      targetType,
      targetId: orderId,
      metadata: {
        ...baseMeta,
        status: 'failed',
        error: errMsg,
        failed_at: new Date().toISOString(),
      },
    });
    return { ok: false, status: 'failed', error: errMsg };
  }
}

/**
 * Dispatches both New Order notifications after a physical product order is created:
 *   1. New Order Received — Administrator (hello@back2meglobal.com)
 *   2. Order Confirmation — Customer (order.customer_email, reply-to support@back2meglobal.com)
 *
 * Strictly non-blocking; ignores orders without physical items.
 */
export async function sendNewOrderNotifications(order, options = {}) {
  try {
    if (!order || !order.id || !Array.isArray(order.items) || order.items.length === 0) {
      return { skipped: true, reason: 'No physical hardware items on order.' };
    }

    const adminTemplate = buildAdminNewOrderEmail(order, options);
    const customerTemplate = buildCustomerOrderConfirmationEmail(order, options);

    const [adminResult, customerResult] = await Promise.all([
      sendTransactionalEmail({
        emailType: 'admin_new_order',
        orderId: order.id,
        orderNumber: order.order_number,
        to: getAdminOrderEmail(),
        replyTo: order.customer_email || CUSTOMER_REPLY_TO,
        subject: adminTemplate.subject,
        html: adminTemplate.html,
        text: adminTemplate.text,
        idempotencyKey: `admin_new_order:${order.id}`,
        supabase: options.supabase || null,
        actorId: options.actorId || order.user_id || null,
        fetchImpl: options.fetchImpl || globalThis.fetch,
      }),
      sendTransactionalEmail({
        emailType: 'customer_order_confirmation',
        orderId: order.id,
        orderNumber: order.order_number,
        to: order.customer_email,
        replyTo: CUSTOMER_REPLY_TO,
        subject: customerTemplate.subject,
        html: customerTemplate.html,
        text: customerTemplate.text,
        idempotencyKey: `customer_order_confirmation:${order.id}`,
        supabase: options.supabase || null,
        actorId: options.actorId || order.user_id || null,
        fetchImpl: options.fetchImpl || globalThis.fetch,
      }),
    ]);

    return { adminResult, customerResult };
  } catch (err) {
    console.error('[Email] sendNewOrderNotifications non-blocking error:', err?.message);
    return { error: err?.message || 'Unexpected error' };
  }
}

/**
 * Dispatches the "Your Order Has Shipped" email to the customer after shipment confirmation.
 * Strictly non-blocking.
 */
export async function sendOrderShippedNotification(order, options = {}) {
  try {
    if (!order || !order.id) {
      return { skipped: true, reason: 'Missing order record.' };
    }

    const template = buildCustomerOrderShippedEmail(order, options);

    return await sendTransactionalEmail({
      emailType: 'customer_order_shipped',
      orderId: order.id,
      orderNumber: order.order_number,
      to: order.customer_email,
      replyTo: CUSTOMER_REPLY_TO,
      subject: template.subject,
      html: template.html,
      text: template.text,
      idempotencyKey: `customer_order_shipped:${order.id}`,
      supabase: options.supabase || null,
      actorId: options.actorId || order.user_id || null,
      fetchImpl: options.fetchImpl || globalThis.fetch,
    });
  } catch (err) {
    console.error('[Email] sendOrderShippedNotification non-blocking error:', err?.message);
    return { error: err?.message || 'Unexpected error' };
  }
}

/**
 * Dispatches an administrative email notification when a new luxury brand inquiry
 * is saved. Respects EMAIL_DEV_ALLOWLIST, idempotency, and audit logging.
 * Strictly non-blocking — email errors never fail inquiry persistence.
 */
export async function sendAdminInquiryNotification(inquiry, options = {}) {
  try {
    if (!inquiry || !inquiry.id || !inquiry.email || !inquiry.message) {
      return { ok: false, skipped: true, status: 'invalid_inquiry', reason: 'Missing required inquiry fields.' };
    }

    const template = buildAdminInquiryNotificationEmail(inquiry, options);

    return await sendTransactionalEmail({
      emailType: 'admin_luxury_inquiry',
      orderId: inquiry.id,
      orderNumber: `INQ-${String(inquiry.id).slice(0, 8)}`,
      targetType: 'inquiries',
      to: getAdminOrderEmail(),
      replyTo: inquiry.email.trim(),
      subject: template.subject,
      html: template.html,
      text: template.text,
      idempotencyKey: `admin_luxury_inquiry:${inquiry.id}`,
      supabase: options.supabase || null,
      actorId: options.actorId || null,
      fetchImpl: options.fetchImpl || globalThis.fetch,
    });
  } catch (err) {
    console.error('[Email] sendAdminInquiryNotification non-blocking error:', err?.message);
    return { ok: false, status: 'failed', error: err?.message || 'Unexpected error' };
  }
}
