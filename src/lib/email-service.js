// Server-only transactional email delivery service powered by Resend.
// - Never imports into client components and never logs or exposes RESEND_API_KEY.
// - Enforces strict development recipient allowlist so dev/test runs cannot email real customers.
// - Enforces multi-layer duplicate prevention (persistent admin_audit_logs + Resend Idempotency-Key).
// - Strictly non-blocking: email errors are logged & persisted, never thrown to callers.

import { createAdminClient } from './supabase/server';
import { isCanonicalProductionEnv } from './app-env.js';
import { hasOwnerAlreadyViewedMessage } from './owner-notifications.js';
import {
  buildAdminNewOrderEmail,
  buildCustomerOrderConfirmationEmail,
  buildCustomerOrderShippedEmail,
  buildAdminInquiryNotificationEmail,
  buildOwnerScanAlertEmail,
  buildOwnerNewMessageAlertEmail,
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

export const OWNER_SCAN_ALERT_COOLDOWN_SECONDS = 15 * 60; // 15 minutes per (tag, finder session)
export const OWNER_MESSAGE_ALERT_COOLDOWN_SECONDS = 10 * 60; // 10 minutes per (tag, finder session)

async function resolveOwnerEmail(client, ownerUserId) {
  if (!client || !ownerUserId) return null;
  const { data, error } = await client
    .from('profiles')
    .select('email')
    .eq('id', ownerUserId)
    .maybeSingle();
  if (error || !data?.email) return null;
  return String(data.email).trim().toLowerCase();
}

async function claimNotificationCooldown(client, params) {
  const { data, error } = await client.rpc('claim_owner_notification_email', {
    p_dedupe_key: params.dedupeKey,
    p_notification_type: params.notificationType,
    p_tag_id: params.tagId,
    p_finder_session_id: params.finderSessionId,
    p_event_id: params.eventId,
    p_cooldown_seconds: params.cooldownSeconds,
  });

  if (error) {
    console.warn('[Email] Cooldown claim RPC warning:', error.message);
    return { ok: false, claimed: false, error: error.message };
  }

  const row = Array.isArray(data) ? data[0] : data;
  return { ok: true, claimed: Boolean(row?.claimed), emailCount: row?.email_count ?? null };
}

async function releaseNotificationCooldown(client, dedupeKey, eventId) {
  if (!client || !dedupeKey || !eventId) return;
  try {
    await client.rpc('release_owner_notification_email_claim', {
      p_dedupe_key: dedupeKey,
      p_event_id: eventId,
    });
  } catch (err) {
    console.warn('[Email] Cooldown release warning:', err?.message);
  }
}

/**
 * Sends a privacy-safe, concurrency-safe Owner scan alert email via Resend.
 * - Uses atomic Postgres upsert cooldown (`claim_owner_notification_email`, 15m window).
 * - Respects EMAIL_DEV_ALLOWLIST and staging isolation.
 * - Releases the cooldown claim on transient delivery failure so future scans aren't silenced.
 * - Strictly non-blocking: never throws.
 */
export async function sendOwnerScanAlertEmail(
  { scanId, tagId, tagType, ownerUserId, finderSessionId, scannedAt } = {},
  options = {}
) {
  const client = options.supabase || (() => {
    try {
      return createAdminClient();
    } catch {
      return null;
    }
  })();

  try {
    if (!client || !scanId || !tagId || !ownerUserId || !finderSessionId) {
      return { ok: false, skipped: true, status: 'invalid_scan_alert_params' };
    }

    const dedupeKey = `scan:${tagId}:${finderSessionId}`;
    const cooldownSeconds = Number.isFinite(options.cooldownSeconds)
      ? options.cooldownSeconds
      : OWNER_SCAN_ALERT_COOLDOWN_SECONDS;

    const claim = await claimNotificationCooldown(client, {
      dedupeKey,
      notificationType: 'owner_scan_alert',
      tagId,
      finderSessionId,
      eventId: scanId,
      cooldownSeconds,
    });

    if (!claim.ok) {
      return { ok: false, skipped: true, status: 'cooldown_unavailable', error: claim.error };
    }
    if (!claim.claimed) {
      return { ok: true, skipped: true, status: 'cooldown_skipped' };
    }

    const ownerEmail = options.ownerEmail || (await resolveOwnerEmail(client, ownerUserId));
    if (!ownerEmail) {
      await releaseNotificationCooldown(client, dedupeKey, scanId);
      return { ok: false, skipped: true, status: 'missing_owner_email' };
    }

    const template = buildOwnerScanAlertEmail({ tagType, scannedAt }, options);
    const result = await sendTransactionalEmail({
      emailType: 'owner_scan_alert',
      orderId: scanId,
      orderNumber: `SCAN-${String(scanId).slice(0, 8)}`,
      targetType: 'scan_events',
      to: ownerEmail,
      replyTo: CUSTOMER_REPLY_TO,
      subject: template.subject,
      html: template.html,
      text: template.text,
      idempotencyKey: `owner_scan_alert:${scanId}`,
      supabase: client,
      actorId: ownerUserId,
      fetchImpl: options.fetchImpl || globalThis.fetch,
    });

    if (result.status === 'failed') {
      await releaseNotificationCooldown(client, dedupeKey, scanId);
    }

    return result;
  } catch (err) {
    console.error('[Email] sendOwnerScanAlertEmail non-blocking error:', err?.message);
    return { ok: false, status: 'failed', error: err?.message || 'Unexpected error' };
  }
}

/**
 * Sends a privacy-safe, concurrency-safe Owner incoming Finder message alert email via Resend.
 * - First-contact guarantee: only skips if the Owner has ACTUALLY viewed this exact message
 *   (`chat_sessions.owner_last_read_at >= messageCreatedAt`). Opening an empty chat earlier
 *   never suppresses the first Finder message alert.
 * - Subsequent messages are atomically throttled via `claim_owner_notification_email` (10m window).
 * - Respects EMAIL_DEV_ALLOWLIST and staging isolation.
 * - Strictly non-blocking: never throws.
 */
export async function sendOwnerNewMessageAlertEmail(
  {
    messageId,
    messageCreatedAt,
    messageType,
    sessionId,
    tagId,
    tagType,
    ownerUserId,
    finderSessionId,
  } = {},
  options = {}
) {
  const client = options.supabase || (() => {
    try {
      return createAdminClient();
    } catch {
      return null;
    }
  })();

  try {
    if (!client || !messageId || !tagId || !ownerUserId || !finderSessionId) {
      return { ok: false, skipped: true, status: 'invalid_message_alert_params' };
    }

    // Check whether the Owner has ALREADY viewed this exact persisted message
    if (sessionId && messageCreatedAt) {
      const { data: sessionRow, error: sessErr } = await client
        .from('chat_sessions')
        .select('owner_last_read_at')
        .eq('id', sessionId)
        .maybeSingle();

      if (!sessErr && hasOwnerAlreadyViewedMessage(sessionRow?.owner_last_read_at, messageCreatedAt)) {
        return { ok: true, skipped: true, status: 'already_viewed' };
      }
    }

    const dedupeKey = `msg:${tagId}:${finderSessionId}`;
    const cooldownSeconds = Number.isFinite(options.cooldownSeconds)
      ? options.cooldownSeconds
      : OWNER_MESSAGE_ALERT_COOLDOWN_SECONDS;

    const claim = await claimNotificationCooldown(client, {
      dedupeKey,
      notificationType: 'owner_message_alert',
      tagId,
      finderSessionId,
      eventId: messageId,
      cooldownSeconds,
    });

    if (!claim.ok) {
      return { ok: false, skipped: true, status: 'cooldown_unavailable', error: claim.error };
    }
    if (!claim.claimed) {
      return { ok: true, skipped: true, status: 'cooldown_skipped' };
    }

    const ownerEmail = options.ownerEmail || (await resolveOwnerEmail(client, ownerUserId));
    if (!ownerEmail) {
      await releaseNotificationCooldown(client, dedupeKey, messageId);
      return { ok: false, skipped: true, status: 'missing_owner_email' };
    }

    const template = buildOwnerNewMessageAlertEmail(
      { tagType, sessionId, messageType, sentAt: messageCreatedAt },
      options
    );
    const result = await sendTransactionalEmail({
      emailType: 'owner_message_alert',
      orderId: messageId,
      orderNumber: `MSG-${String(messageId).slice(0, 8)}`,
      targetType: 'messages',
      to: ownerEmail,
      replyTo: CUSTOMER_REPLY_TO,
      subject: template.subject,
      html: template.html,
      text: template.text,
      idempotencyKey: `owner_message_alert:${messageId}`,
      supabase: client,
      actorId: ownerUserId,
      fetchImpl: options.fetchImpl || globalThis.fetch,
    });

    if (result.status === 'failed') {
      await releaseNotificationCooldown(client, dedupeKey, messageId);
    }

    return result;
  } catch (err) {
    console.error('[Email] sendOwnerNewMessageAlertEmail non-blocking error:', err?.message);
    return { ok: false, status: 'failed', error: err?.message || 'Unexpected error' };
  }
}
