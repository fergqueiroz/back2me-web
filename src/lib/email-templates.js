// Server-side transactional email templates for Back2Me Global.
// Brand palette aligned with src/app/globals.css:
//   Navy: #0A192F / #112240 | Orange: #FF5A22 / #E64D1A | White: #FFFFFF | Surface: #F9FAFB

const BRAND = {
  navy: '#0A192F',
  navyLight: '#112240',
  orange: '#FF5A22',
  orangeHover: '#E64D1A',
  white: '#FFFFFF',
  surface: '#F9FAFB',
  lightGray: '#F3F4F6',
  border: '#E5E7EB',
  textDark: '#111827',
  textBody: '#374151',
  textMuted: '#6B7280',
  successBg: '#ECFDF5',
  successText: '#065F46',
  accentSoftBg: '#FFF7ED',
  accentSoftBorder: '#FED7AA',
  accentSoftText: '#9A3412',
};

const DEFAULT_PUBLIC_SITE_URL = 'https://www.back2meglobal.com';
const SUPPORT_EMAIL = 'support@back2meglobal.com';

export function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatMoney(amount) {
  const num = Number(amount || 0);
  return `$${(Number.isFinite(num) ? num : 0).toFixed(2)}`;
}

export function formatDate(isoOrDate) {
  const d = isoOrDate ? new Date(isoOrDate) : new Date();
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

export function getCarrierTrackingUrl(carrier, trackingNumber) {
  const code = (trackingNumber || '').trim();
  if (!code) return null;
  const encoded = encodeURIComponent(code);
  const c = (carrier || '').trim().toLowerCase();

  if (c.includes('usps')) {
    return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${encoded}`;
  }
  if (c.includes('ups')) {
    return `https://www.ups.com/track?tracknum=${encoded}`;
  }
  if (c.includes('fedex')) {
    return `https://www.fedex.com/fedextrack/?trknbr=${encoded}`;
  }
  if (c.includes('dhl')) {
    return `https://www.dhl.com/en/express/tracking.html?AWB=${encoded}`;
  }
  return null;
}

function getLogoUrl(options = {}) {
  return options.logoUrl || process.env.EMAIL_LOGO_URL || `${DEFAULT_PUBLIC_SITE_URL}/symbol-logo.jpg`;
}

function getAppUrl(options = {}) {
  const raw = options.appUrl || process.env.NEXT_PUBLIC_APP_URL || DEFAULT_PUBLIC_SITE_URL;
  return raw.replace(/\/+$/, '');
}

function formatShippingAddressLines(order) {
  const addr = order?.shipping_address || {};
  const name = (addr.name || order?.customer_name || '').trim();
  const line1 = (addr.line1 || addr.street || '').trim();
  const line2 = (addr.line2 || '').trim();
  const cityStateZip = [
    (addr.city || '').trim(),
    [(addr.state || '').trim(), (addr.postal_code || addr.zip || '').trim()].filter(Boolean).join(' '),
  ]
    .filter(Boolean)
    .join(', ');
  const country = (addr.country || 'US').trim();

  const lines = [];
  if (name) lines.push(name);
  if (line1) lines.push(line1);
  if (line2) lines.push(line2);
  if (cityStateZip) lines.push(cityStateZip);
  if (country) lines.push(country);
  return lines;
}

function renderShippingAddressHtml(order) {
  const lines = formatShippingAddressLines(order);
  if (lines.length === 0) {
    return `<p style="margin:0;color:${BRAND.textMuted};font-size:14px;font-style:italic;">No shipping address recorded.</p>`;
  }
  return lines
    .map((line, idx) =>
      idx === 0
        ? `<div style="font-weight:700;color:${BRAND.navy};font-size:14px;line-height:1.5;">${escapeHtml(line)}</div>`
        : `<div style="color:${BRAND.textBody};font-size:14px;line-height:1.5;">${escapeHtml(line)}</div>`
    )
    .join('');
}

function formatItemDetails(item) {
  const parts = [];
  if (item.color) {
    parts.push(String(item.color).charAt(0).toUpperCase() + String(item.color).slice(1));
  }
  if (item.size) {
    parts.push(`Size ${item.size}`);
  }
  if (item.type) {
    parts.push(
      String(item.type)
        .replace(/_/g, ' ')
        .replace(/\b\w/g, c => c.toUpperCase())
    );
  }
  return parts.join(' • ');
}

function renderItemsTableHtml(items = [], { showPrices = true } = {}) {
  const rows = (items || [])
    .map((item) => {
      const qty = Number(item.quantity || 1);
      const unitPrice = Number(item.unit_price ?? item.price ?? 0);
      const lineAmount = Number(item.amount ?? unitPrice * qty);
      const meta = formatItemDetails(item);

      return `
        <tr>
          <td style="padding:12px 0;border-bottom:1px solid ${BRAND.border};vertical-align:top;">
            <div style="font-weight:600;color:${BRAND.textDark};font-size:14px;line-height:1.4;">${escapeHtml(item.name || 'Back2Me Smart Tag')}</div>
            ${meta ? `<div style="color:${BRAND.textMuted};font-size:12px;margin-top:2px;">${escapeHtml(meta)}</div>` : ''}
          </td>
          <td style="padding:12px 8px;border-bottom:1px solid ${BRAND.border};text-align:center;vertical-align:top;color:${BRAND.textBody};font-size:14px;font-weight:600;white-space:nowrap;">
            ${qty}
          </td>
          ${
            showPrices
              ? `<td style="padding:12px 0;border-bottom:1px solid ${BRAND.border};text-align:right;vertical-align:top;color:${BRAND.textDark};font-size:14px;font-weight:600;white-space:nowrap;">
                  ${formatMoney(lineAmount)}
                </td>`
              : ''
          }
        </tr>
      `;
    })
    .join('');

  return `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">
      <thead>
        <tr>
          <th align="left" style="padding:8px 0;border-bottom:2px solid ${BRAND.navy};font-size:11px;letter-spacing:0.8px;text-transform:uppercase;color:${BRAND.textMuted};">Item</th>
          <th align="center" style="padding:8px 8px;border-bottom:2px solid ${BRAND.navy};font-size:11px;letter-spacing:0.8px;text-transform:uppercase;color:${BRAND.textMuted};">Qty</th>
          ${
            showPrices
              ? `<th align="right" style="padding:8px 0;border-bottom:2px solid ${BRAND.navy};font-size:11px;letter-spacing:0.8px;text-transform:uppercase;color:${BRAND.textMuted};">Amount</th>`
              : ''
          }
        </tr>
      </thead>
      <tbody>
        ${rows}
      </tbody>
    </table>
  `;
}

function renderEmailShell({ preheader, badgeText, title, subtitle, orderNumber, bodyHtml, footerNote, options = {} }) {
  const logoUrl = getLogoUrl(options);
  const year = new Date().getUTCFullYear();

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="X-UA-Compatible" content="IE=edge" />
  <title>${escapeHtml(title)}</title>
  <style>
    @media only screen and (max-width: 620px) {
      .email-wrapper { padding: 12px 8px !important; }
      .email-card { width: 100% !important; border-radius: 10px !important; }
      .email-pad { padding: 22px 18px !important; }
      .hero-pad { padding: 24px 18px !important; }
      .stack-col { display: block !important; width: 100% !important; padding-left: 0 !important; padding-right: 0 !important; }
      .stack-spacer { height: 14px !important; display: block !important; }
      .cta-btn { display: block !important; width: 100% !important; box-sizing: border-box !important; text-align: center !important; }
    }
  </style>
</head>
<body style="margin:0;padding:0;background-color:${BRAND.lightGray};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;color:${BRAND.textDark};">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">
    ${escapeHtml(preheader)}
  </div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${BRAND.lightGray};">
    <tr>
      <td align="center" class="email-wrapper" style="padding:28px 16px;">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" class="email-card" style="width:600px;max-width:600px;background-color:${BRAND.white};border-radius:12px;overflow:hidden;border:1px solid ${BRAND.border};box-shadow:0 4px 16px rgba(10,25,47,0.06);">
          <!-- Top Brand Accent -->
          <tr>
            <td style="height:4px;background-color:${BRAND.orange};font-size:0;line-height:0;">&nbsp;</td>
          </tr>

          <!-- Official Logo Header -->
          <tr>
            <td style="background-color:${BRAND.white};padding:20px 28px;border-bottom:1px solid ${BRAND.border};">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td align="left" valign="middle">
                    <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                      <tr>
                        <td valign="middle" style="padding-right:10px;">
                          <img src="${escapeHtml(logoUrl)}" alt="Back2Me Global" width="36" height="36" style="display:block;border:0;outline:none;text-decoration:none;height:36px;width:auto;" />
                        </td>
                        <td valign="middle">
                          <span style="font-size:20px;font-weight:800;letter-spacing:-0.4px;color:${BRAND.orange};">Back2Me</span><span style="font-size:20px;font-weight:800;letter-spacing:0.6px;color:${BRAND.navy};">&nbsp;GLOBAL</span>
                        </td>
                      </tr>
                    </table>
                  </td>
                  ${
                    orderNumber
                      ? `<td align="right" valign="middle">
                          <span style="display:inline-block;background-color:${BRAND.surface};border:1px solid ${BRAND.border};border-radius:6px;padding:5px 10px;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:12px;font-weight:700;color:${BRAND.navy};">
                            ${escapeHtml(orderNumber)}
                          </span>
                        </td>`
                      : ''
                  }
                </tr>
              </table>
            </td>
          </tr>

          <!-- Navy Hero Banner -->
          <tr>
            <td class="hero-pad" style="background-color:${BRAND.navy};padding:28px 32px;">
              <div style="font-size:11px;font-weight:700;letter-spacing:1.8px;text-transform:uppercase;color:${BRAND.orange};margin-bottom:8px;">
                ${escapeHtml(badgeText)}
              </div>
              <h1 style="margin:0;font-size:24px;line-height:1.25;font-weight:800;color:${BRAND.white};letter-spacing:-0.3px;">
                ${escapeHtml(title)}
              </h1>
              ${
                subtitle
                  ? `<p style="margin:10px 0 0 0;font-size:14px;line-height:1.55;color:#CBD5E1;">
                      ${escapeHtml(subtitle)}
                    </p>`
                  : ''
              }
            </td>
          </tr>

          <!-- Main Content -->
          <tr>
            <td class="email-pad" style="padding:28px 32px;background-color:${BRAND.white};">
              ${bodyHtml}
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background-color:${BRAND.surface};border-top:1px solid ${BRAND.border};padding:22px 32px;text-align:center;">
              ${
                footerNote
                  ? `<p style="margin:0 0 10px 0;font-size:13px;line-height:1.5;color:${BRAND.textBody};">${footerNote}</p>`
                  : ''
              }
              <p style="margin:0 0 6px 0;font-size:12px;color:${BRAND.textMuted};">
                Back2Me Global &bull; Just one snap away &bull;
                <a href="${DEFAULT_PUBLIC_SITE_URL}" style="color:${BRAND.navy};text-decoration:underline;">back2meglobal.com</a>
              </p>
              <p style="margin:0;font-size:11px;color:#9CA3AF;">
                &copy; ${year} Back2Me Global. All rights reserved.
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. NEW ORDER RECEIVED — ADMINISTRATOR
// ═══════════════════════════════════════════════════════════════════════════
export function buildAdminNewOrderEmail(order, options = {}) {
  const appUrl = getAppUrl(options);
  const adminOrdersUrl = `${appUrl}/admin/orders`;
  const orderNumber = order.order_number || 'Pending';
  const orderTypeLabel =
    order.order_type === 'existing_subscriber_hardware'
      ? 'Existing Subscriber — Additional Hardware'
      : 'Initial Checkout';

  const hardwareSubtotal = Number(order.hardware_subtotal || 0);
  const subscriptionCharges = Number(order.subscription_charges || 0);
  const shippingCost = Number(order.shipping_cost || 0);
  const taxAmount = Number(order.tax_amount || 0);
  const totalAmount = Number(order.total_amount || 0);
  const shippingMethod = order.shipping_method || 'Standard Economy';
  const totalUnits = (order.items || []).reduce((sum, i) => sum + Number(i.quantity || 1), 0);

  const planContext = options.planName
    ? ` (${String(options.planName).charAt(0).toUpperCase() + String(options.planName).slice(1)}${options.billingCycle ? ` / ${options.billingCycle}` : ''})`
    : '';

  const subject = `New Order Received: ${orderNumber} (${formatMoney(totalAmount)})`;

  const bodyHtml = `
    <!-- Order Meta Strip -->
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${BRAND.accentSoftBg};border:1px solid ${BRAND.accentSoftBorder};border-radius:8px;margin-bottom:22px;">
      <tr>
        <td style="padding:14px 16px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
            <tr>
              <td class="stack-col" style="font-size:13px;color:${BRAND.accentSoftText};">
                <strong>Order Type:</strong> ${escapeHtml(orderTypeLabel)}<br />
                <strong>Units to Fulfill:</strong> ${totalUnits} physical item${totalUnits === 1 ? '' : 's'}
              </td>
              <td class="stack-col" align="right" style="font-size:13px;color:${BRAND.accentSoftText};vertical-align:top;">
                <strong>Order Date:</strong> ${escapeHtml(formatDate(order.created_at))}<br />
                <strong>Payment:</strong> Paid
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>

    <!-- Customer & Shipping Details -->
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-bottom:24px;">
      <tr>
        <td width="48%" valign="top" class="stack-col" style="background-color:${BRAND.surface};border:1px solid ${BRAND.border};border-radius:8px;padding:16px;">
          <div style="font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:${BRAND.textMuted};margin-bottom:8px;">Customer</div>
          <div style="font-weight:700;color:${BRAND.navy};font-size:14px;line-height:1.5;">${escapeHtml(order.customer_name || 'Customer')}</div>
          <div style="color:${BRAND.textBody};font-size:13px;line-height:1.5;word-break:break-all;">${escapeHtml(order.customer_email || '—')}</div>
          <div style="margin-top:10px;padding-top:10px;border-top:1px solid ${BRAND.border};font-size:12px;color:${BRAND.textMuted};">
            Shipping Method:<br />
            <strong style="color:${BRAND.navy};font-size:13px;">${escapeHtml(shippingMethod)}</strong>
          </div>
        </td>
        <td width="4%" class="stack-spacer" style="font-size:0;line-height:0;">&nbsp;</td>
        <td width="48%" valign="top" class="stack-col" style="background-color:${BRAND.surface};border:1px solid ${BRAND.border};border-radius:8px;padding:16px;">
          <div style="font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:${BRAND.textMuted};margin-bottom:8px;">Shipping Address</div>
          ${renderShippingAddressHtml(order)}
        </td>
      </tr>
    </table>

    <!-- Itemized Products -->
    <div style="font-size:13px;font-weight:700;letter-spacing:0.6px;text-transform:uppercase;color:${BRAND.navy};margin-bottom:10px;">
      Itemized Products
    </div>
    ${renderItemsTableHtml(order.items, { showPrices: true })}

    <!-- Payment Summary -->
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:20px;background-color:${BRAND.surface};border:1px solid ${BRAND.border};border-radius:8px;">
      <tr>
        <td style="padding:16px 18px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">
            <tr>
              <td style="padding:4px 0;font-size:13px;color:${BRAND.textBody};">Hardware Subtotal</td>
              <td align="right" style="padding:4px 0;font-size:13px;font-weight:600;color:${BRAND.textDark};">${formatMoney(hardwareSubtotal)}</td>
            </tr>
            ${
              subscriptionCharges > 0
                ? `<tr>
                    <td style="padding:4px 0;font-size:13px;color:${BRAND.textBody};">Subscription Charges${escapeHtml(planContext)}</td>
                    <td align="right" style="padding:4px 0;font-size:13px;font-weight:600;color:${BRAND.textDark};">${formatMoney(subscriptionCharges)}</td>
                  </tr>`
                : ''
            }
            <tr>
              <td style="padding:4px 0;font-size:13px;color:${BRAND.textBody};">Shipping (${escapeHtml(shippingMethod)})</td>
              <td align="right" style="padding:4px 0;font-size:13px;font-weight:600;color:${shippingCost === 0 ? BRAND.successText : BRAND.textDark};">${shippingCost === 0 ? 'FREE' : formatMoney(shippingCost)}</td>
            </tr>
            <tr>
              <td style="padding:4px 0;font-size:13px;color:${BRAND.textBody};">Sales Tax</td>
              <td align="right" style="padding:4px 0;font-size:13px;font-weight:600;color:${BRAND.textDark};">${formatMoney(taxAmount)}</td>
            </tr>
            <tr>
              <td style="padding:12px 0 0 0;border-top:1px solid ${BRAND.border};font-size:15px;font-weight:800;color:${BRAND.navy};">Total Paid</td>
              <td align="right" style="padding:12px 0 0 0;border-top:1px solid ${BRAND.border};font-size:16px;font-weight:800;color:${BRAND.orange};">${formatMoney(totalAmount)}</td>
            </tr>
          </table>
        </td>
      </tr>
    </table>

    <!-- CTA -->
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:26px;">
      <tr>
        <td align="center">
          <a href="${escapeHtml(adminOrdersUrl)}" class="cta-btn" style="display:inline-block;background-color:${BRAND.orange};color:${BRAND.white};font-size:14px;font-weight:700;text-decoration:none;padding:13px 28px;border-radius:8px;">
            Open Admin Orders &rarr;
          </a>
        </td>
      </tr>
    </table>
  `;

  const html = renderEmailShell({
    preheader: `New paid order ${orderNumber} from ${order.customer_name || 'Customer'} — ${formatMoney(totalAmount)}`,
    badgeText: 'Administrator Alert',
    title: 'New Physical Order Ready for Fulfillment',
    subtitle: `Order ${orderNumber} has been paid and queued in Admin Orders.`,
    orderNumber,
    bodyHtml,
    footerNote: `This automated fulfillment alert was sent to Back2Me Global Administration. Manage orders at <a href="${escapeHtml(adminOrdersUrl)}" style="color:${BRAND.navy};font-weight:600;">${escapeHtml(adminOrdersUrl)}</a>.`,
    options,
  });

  const textLines = [
    `NEW ORDER RECEIVED — BACK2ME GLOBAL`,
    `Order Number: ${orderNumber}`,
    `Order Type: ${orderTypeLabel}`,
    `Order Date: ${formatDate(order.created_at)}`,
    ``,
    `Customer: ${order.customer_name || 'Customer'} (${order.customer_email || '—'})`,
    `Shipping Method: ${shippingMethod}`,
    `Shipping Address:`,
    ...formatShippingAddressLines(order).map(l => `  ${l}`),
    ``,
    `Items:`,
    ...(order.items || []).map(i => `  - ${i.quantity || 1}x ${i.name} (${formatMoney(i.amount ?? (i.unit_price || 0) * (i.quantity || 1))})`),
    ``,
    `Payment Summary:`,
    `  Hardware Subtotal: ${formatMoney(hardwareSubtotal)}`,
    ...(subscriptionCharges > 0 ? [`  Subscription Charges${planContext}: ${formatMoney(subscriptionCharges)}`] : []),
    `  Shipping (${shippingMethod}): ${shippingCost === 0 ? 'FREE' : formatMoney(shippingCost)}`,
    `  Sales Tax: ${formatMoney(taxAmount)}`,
    `  Total Paid: ${formatMoney(totalAmount)}`,
    ``,
    `Open Admin Orders: ${adminOrdersUrl}`,
  ];

  return { subject, html, text: textLines.join('\n') };
}

// ═══════════════════════════════════════════════════════════════════════════
// 2. ORDER CONFIRMATION — CUSTOMER
// ═══════════════════════════════════════════════════════════════════════════
export function buildCustomerOrderConfirmationEmail(order, options = {}) {
  const appUrl = getAppUrl(options);
  const dashboardUrl = `${appUrl}/dashboard`;
  const orderNumber = order.order_number || 'Pending';
  const recipientFirstName = (order.customer_name || order.shipping_address?.name || 'there').trim().split(/\s+/)[0];

  const hardwareSubtotal = Number(order.hardware_subtotal || 0);
  const subscriptionCharges = Number(order.subscription_charges || 0);
  const shippingCost = Number(order.shipping_cost || 0);
  const taxAmount = Number(order.tax_amount || 0);
  const totalAmount = Number(order.total_amount || 0);
  const oneTimeChargesTotal = hardwareSubtotal + shippingCost + taxAmount;
  const shippingMethod = order.shipping_method || 'Standard Economy';
  const isExistingSubscriber = order.order_type === 'existing_subscriber_hardware';

  const planLabel = options.planName
    ? `${String(options.planName).charAt(0).toUpperCase() + String(options.planName).slice(1)} Plan`
    : 'Protection Plan';
  const cycleLabel = options.billingCycle
    ? (String(options.billingCycle).toLowerCase().startsWith('year') ? 'billed annually' : 'billed monthly')
    : 'recurring subscription';

  const subject = `Thank you for your Back2Me Global order — ${orderNumber}`;

  const bodyHtml = `
    <p style="margin:0 0 14px 0;font-size:15px;line-height:1.65;color:${BRAND.textDark};">
      Hi ${escapeHtml(recipientFirstName)},
    </p>
    <p style="margin:0 0 22px 0;font-size:14px;line-height:1.65;color:${BRAND.textBody};">
      Thank you for choosing <strong>Back2Me Global</strong>! We have received your payment and your physical smart tags are now being prepared by our fulfillment team. As soon as your package is on its way, we will send you a shipping confirmation email with your tracking details.
    </p>

    <!-- Order Details & Shipping Address -->
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-bottom:24px;">
      <tr>
        <td width="48%" valign="top" class="stack-col" style="background-color:${BRAND.surface};border:1px solid ${BRAND.border};border-radius:8px;padding:16px;">
          <div style="font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:${BRAND.textMuted};margin-bottom:8px;">Order Details</div>
          <div style="font-size:13px;color:${BRAND.textBody};line-height:1.6;">
            <strong>Order Number:</strong><br />
            <span style="font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;color:${BRAND.navy};font-weight:700;">${escapeHtml(orderNumber)}</span>
          </div>
          <div style="margin-top:8px;font-size:13px;color:${BRAND.textBody};line-height:1.6;">
            <strong>Order Date:</strong> ${escapeHtml(formatDate(order.created_at))}
          </div>
          <div style="margin-top:8px;font-size:13px;color:${BRAND.textBody};line-height:1.6;">
            <strong>Shipping Method:</strong> ${escapeHtml(shippingMethod)}
          </div>
        </td>
        <td width="4%" class="stack-spacer" style="font-size:0;line-height:0;">&nbsp;</td>
        <td width="48%" valign="top" class="stack-col" style="background-color:${BRAND.surface};border:1px solid ${BRAND.border};border-radius:8px;padding:16px;">
          <div style="font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:${BRAND.textMuted};margin-bottom:8px;">Shipping Address</div>
          ${renderShippingAddressHtml(order)}
        </td>
      </tr>
    </table>

    <!-- Ordered Items -->
    <div style="font-size:13px;font-weight:700;letter-spacing:0.6px;text-transform:uppercase;color:${BRAND.navy};margin-bottom:10px;">
      Your Items
    </div>
    ${renderItemsTableHtml(order.items, { showPrices: true })}

    <!-- Payment Summary (Explicitly separating One-Time vs. Recurring Subscription) -->
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:22px;background-color:${BRAND.surface};border:1px solid ${BRAND.border};border-radius:8px;">
      <tr>
        <td style="padding:18px;">
          <div style="font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:${BRAND.navy};margin-bottom:8px;">
            One-Time Charges
          </div>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">
            <tr>
              <td style="padding:4px 0;font-size:13px;color:${BRAND.textBody};">Physical Hardware (one-time)</td>
              <td align="right" style="padding:4px 0;font-size:13px;font-weight:600;color:${BRAND.textDark};">${formatMoney(hardwareSubtotal)}</td>
            </tr>
            <tr>
              <td style="padding:4px 0;font-size:13px;color:${BRAND.textBody};">Shipping — ${escapeHtml(shippingMethod)} (one-time)</td>
              <td align="right" style="padding:4px 0;font-size:13px;font-weight:600;color:${shippingCost === 0 ? BRAND.successText : BRAND.textDark};">${shippingCost === 0 ? 'FREE' : formatMoney(shippingCost)}</td>
            </tr>
            <tr>
              <td style="padding:4px 0;font-size:13px;color:${BRAND.textBody};">Sales Tax (one-time)</td>
              <td align="right" style="padding:4px 0;font-size:13px;font-weight:600;color:${BRAND.textDark};">${formatMoney(taxAmount)}</td>
            </tr>
            ${
              subscriptionCharges > 0
                ? `<tr>
                    <td style="padding:6px 0 0 0;font-size:12px;font-weight:700;color:${BRAND.textMuted};">One-Time Subtotal</td>
                    <td align="right" style="padding:6px 0 0 0;font-size:12px;font-weight:700;color:${BRAND.textMuted};">${formatMoney(oneTimeChargesTotal)}</td>
                  </tr>`
                : ''
            }
          </table>

          ${
            subscriptionCharges > 0
              ? `<div style="margin-top:14px;padding-top:14px;border-top:1px dashed ${BRAND.border};">
                  <div style="font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:${BRAND.orange};margin-bottom:6px;">
                    Recurring Subscription Charges
                  </div>
                  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">
                    <tr>
                      <td style="padding:4px 0;font-size:13px;color:${BRAND.textBody};">
                        ${
                          isExistingSubscriber
                            ? `Plan Upgrade / Extra Protection Proration (${escapeHtml(planLabel)})`
                            : `${escapeHtml(planLabel)} Protection (${escapeHtml(cycleLabel)})`
                        }
                      </td>
                      <td align="right" style="padding:4px 0;font-size:13px;font-weight:600;color:${BRAND.textDark};">${formatMoney(subscriptionCharges)}</td>
                    </tr>
                  </table>
                  <p style="margin:6px 0 0 0;font-size:12px;line-height:1.5;color:${BRAND.textMuted};">
                    ${
                      isExistingSubscriber
                        ? 'Today&rsquo;s charge includes prorated coverage for your updated recurring protection plan. Future renewals follow your subscription billing cycle.'
                        : 'Your protection subscription renews automatically per your selected billing cycle until canceled. Hardware, shipping, and applicable tax above are one-time charges.'
                    }
                  </p>
                </div>`
              : `<div style="margin-top:12px;padding-top:10px;border-top:1px dashed ${BRAND.border};font-size:12px;color:${BRAND.textMuted};line-height:1.5;">
                  <strong>No recurring subscription charge today:</strong> This payment covers one-time hardware, shipping, and applicable tax only. Your existing subscription schedule remains unchanged.
                </div>`
          }

          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:14px;padding-top:12px;border-top:2px solid ${BRAND.navy};border-collapse:collapse;">
            <tr>
              <td style="padding-top:12px;font-size:15px;font-weight:800;color:${BRAND.navy};">Total Paid Today</td>
              <td align="right" style="padding-top:12px;font-size:17px;font-weight:800;color:${BRAND.orange};">${formatMoney(totalAmount)}</td>
            </tr>
          </table>
        </td>
      </tr>
    </table>

    <!-- CTA -->
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:26px;">
      <tr>
        <td align="center">
          <a href="${escapeHtml(dashboardUrl)}" class="cta-btn" style="display:inline-block;background-color:${BRAND.orange};color:${BRAND.white};font-size:14px;font-weight:700;text-decoration:none;padding:13px 28px;border-radius:8px;">
            View Your Dashboard
          </a>
        </td>
      </tr>
    </table>
  `;

  const html = renderEmailShell({
    preheader: `Thank you for your Back2Me Global order ${orderNumber}. Total paid today: ${formatMoney(totalAmount)}.`,
    badgeText: 'Order Confirmation',
    title: 'Thank You for Your Order!',
    subtitle: 'Your payment is confirmed and your Back2Me tags are being prepared.',
    orderNumber,
    bodyHtml,
    footerNote: `Need help with your order? Reply directly to this email or contact us at <a href="mailto:${SUPPORT_EMAIL}" style="color:${BRAND.navy};font-weight:600;">${SUPPORT_EMAIL}</a>.`,
    options,
  });

  const textLines = [
    `THANK YOU FOR YOUR BACK2ME GLOBAL ORDER`,
    `Order Number: ${orderNumber}`,
    `Order Date: ${formatDate(order.created_at)}`,
    ``,
    `Hi ${recipientFirstName},`,
    `We have received your payment and our fulfillment team is preparing your physical Back2Me smart tags.`,
    ``,
    `Your Items:`,
    ...(order.items || []).map(i => `  - ${i.quantity || 1}x ${i.name} (${formatMoney(i.amount ?? (i.unit_price || 0) * (i.quantity || 1))})`),
    ``,
    `Shipping Method: ${shippingMethod}`,
    `Shipping Address:`,
    ...formatShippingAddressLines(order).map(l => `  ${l}`),
    ``,
    `Payment Summary:`,
    `  ONE-TIME CHARGES`,
    `  - Physical Hardware: ${formatMoney(hardwareSubtotal)}`,
    `  - Shipping (${shippingMethod}): ${shippingCost === 0 ? 'FREE' : formatMoney(shippingCost)}`,
    `  - Sales Tax: ${formatMoney(taxAmount)}`,
    ...(subscriptionCharges > 0
      ? [
          ``,
          `  RECURRING SUBSCRIPTION CHARGES`,
          `  - ${isExistingSubscriber ? `Plan Upgrade / Proration (${planLabel})` : `${planLabel} Protection (${cycleLabel})`}: ${formatMoney(subscriptionCharges)}`,
        ]
      : [``, `  RECURRING SUBSCRIPTION CHARGES: $0.00 (one-time hardware purchase only)`]),
    ``,
    `  TOTAL PAID TODAY: ${formatMoney(totalAmount)}`,
    ``,
    `View Your Dashboard: ${dashboardUrl}`,
    `Customer Support: ${SUPPORT_EMAIL}`,
  ];

  return { subject, html, text: textLines.join('\n') };
}

// ═══════════════════════════════════════════════════════════════════════════
// 3. YOUR ORDER HAS SHIPPED — CUSTOMER
// ═══════════════════════════════════════════════════════════════════════════
export function buildCustomerOrderShippedEmail(order, options = {}) {
  const appUrl = getAppUrl(options);
  const activateUrl = `${appUrl}/dashboard/tags/activate`;
  const orderNumber = order.order_number || 'Pending';
  const recipientFirstName = (order.shipping_address?.name || order.customer_name || 'there').trim().split(/\s+/)[0];
  const carrier = (order.carrier || 'Carrier').trim();
  const trackingNumber = (order.tracking_number || '').trim();
  const trackingUrl = getCarrierTrackingUrl(carrier, trackingNumber);

  const subject = `Your Back2Me Global order ${orderNumber} has shipped!`;

  const bodyHtml = `
    <p style="margin:0 0 14px 0;font-size:15px;line-height:1.65;color:${BRAND.textDark};">
      Hi ${escapeHtml(recipientFirstName)},
    </p>
    <p style="margin:0 0 22px 0;font-size:14px;line-height:1.65;color:${BRAND.textBody};">
      Great news — your <strong>Back2Me Global</strong> order has shipped and is on its way to you!
    </p>

    <!-- Tracking Highlight Card -->
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${BRAND.navy};border-radius:10px;margin-bottom:24px;">
      <tr>
        <td style="padding:20px 22px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
            <tr>
              <td class="stack-col" valign="top">
                <div style="font-size:11px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase;color:${BRAND.orange};margin-bottom:4px;">Carrier</div>
                <div style="font-size:16px;font-weight:700;color:${BRAND.white};">${escapeHtml(carrier)}</div>
                ${
                  order.shipped_at
                    ? `<div style="font-size:12px;color:#94A3B8;margin-top:4px;">Shipped on ${escapeHtml(formatDate(order.shipped_at))}</div>`
                    : ''
                }
              </td>
              <td class="stack-spacer" width="16" style="font-size:0;line-height:0;">&nbsp;</td>
              <td class="stack-col" valign="top">
                <div style="font-size:11px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase;color:${BRAND.orange};margin-bottom:4px;">Tracking Number</div>
                <div style="font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:15px;font-weight:700;color:${BRAND.white};word-break:break-all;">
                  ${escapeHtml(trackingNumber || 'Provided by carrier')}
                </div>
              </td>
            </tr>
          </table>
          ${
            trackingUrl
              ? `<div style="margin-top:18px;">
                  <a href="${escapeHtml(trackingUrl)}" class="cta-btn" style="display:inline-block;background-color:${BRAND.orange};color:${BRAND.white};font-size:14px;font-weight:700;text-decoration:none;padding:12px 24px;border-radius:8px;">
                    Track Your Package &rarr;
                  </a>
                </div>`
              : ''
          }
        </td>
      </tr>
    </table>

    <!-- Shipped Products -->
    <div style="font-size:13px;font-weight:700;letter-spacing:0.6px;text-transform:uppercase;color:${BRAND.navy};margin-bottom:10px;">
      Shipped Products
    </div>
    ${renderItemsTableHtml(order.items, { showPrices: false })}

    <!-- Shipping Address -->
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:22px;background-color:${BRAND.surface};border:1px solid ${BRAND.border};border-radius:8px;">
      <tr>
        <td style="padding:16px 18px;">
          <div style="font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:${BRAND.textMuted};margin-bottom:8px;">
            Delivering To
          </div>
          ${renderShippingAddressHtml(order)}
        </td>
      </tr>
    </table>

    <!-- Activation Tip -->
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:20px;background-color:${BRAND.accentSoftBg};border:1px solid ${BRAND.accentSoftBorder};border-radius:8px;">
      <tr>
        <td style="padding:14px 16px;font-size:13px;line-height:1.6;color:${BRAND.accentSoftText};">
          <strong>Ready when your tags arrive:</strong> Log in to your Back2Me Global dashboard and scan each QR tag with your phone camera to activate protection in seconds — no app or batteries required.
          <div style="margin-top:10px;">
            <a href="${escapeHtml(activateUrl)}" style="color:${BRAND.navy};font-weight:700;text-decoration:underline;">Go to Tag Activation &rarr;</a>
          </div>
        </td>
      </tr>
    </table>
  `;

  const html = renderEmailShell({
    preheader: `Your Back2Me Global order ${orderNumber} has shipped via ${carrier}${trackingNumber ? ` (Tracking: ${trackingNumber})` : ''}.`,
    badgeText: 'Shipment Confirmation',
    title: 'Your Order Has Shipped!',
    subtitle: 'Your Back2Me smart tags are on the way.',
    orderNumber,
    bodyHtml,
    footerNote: `Questions about your delivery? Reply directly to this email or contact our support team at <a href="mailto:${SUPPORT_EMAIL}" style="color:${BRAND.navy};font-weight:600;">${SUPPORT_EMAIL}</a>.`,
    options,
  });

  const textLines = [
    `YOUR BACK2ME GLOBAL ORDER HAS SHIPPED!`,
    `Order Number: ${orderNumber}`,
    ``,
    `Hi ${recipientFirstName},`,
    `Great news — your Back2Me Global order is on its way!`,
    ``,
    `Carrier: ${carrier}`,
    `Tracking Number: ${trackingNumber || 'Provided by carrier'}`,
    ...(trackingUrl ? [`Track Your Package: ${trackingUrl}`] : []),
    ``,
    `Shipped Products:`,
    ...(order.items || []).map(i => `  - ${i.quantity || 1}x ${i.name}`),
    ``,
    `Delivering To:`,
    ...formatShippingAddressLines(order).map(l => `  ${l}`),
    ``,
    `Activate your tags when they arrive: ${activateUrl}`,
    `Customer Support: ${SUPPORT_EMAIL}`,
  ];

  return { subject, html, text: textLines.join('\n') };
}

/**
 * 4. Admin Notification — New Luxury Brand Inquiry
 */
export function buildAdminInquiryNotificationEmail(inquiry, options = {}) {
  const inquiryId = inquiry?.id || 'N/A';
  const senderEmail = (inquiry?.email || '').trim();
  const messageBody = (inquiry?.message || '').trim();
  const submittedDate = formatDate(inquiry?.created_at || new Date().toISOString());
  const adminInquiriesUrl = `${getAppUrl(options)}/admin/inquiries`;

  const subject = `New Luxury Brand Inquiry — Back2Me Global`;

  const bodyHtml = `
    <p style="margin:0 0 18px 0;font-size:15px;line-height:1.65;color:${BRAND.textBody};">
      A new message was submitted through the <strong>Inquire for Luxury Brands</strong> form and saved to your admin dashboard.
    </p>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${BRAND.surface};border:1px solid ${BRAND.border};border-radius:8px;margin-bottom:20px;">
      <tr>
        <td style="padding:16px 18px;">
          <div style="font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:${BRAND.textMuted};margin-bottom:8px;">
            Inquiry Details
          </div>
          <div style="font-size:14px;color:${BRAND.textDark};line-height:1.6;">
            <strong>From:</strong> <a href="mailto:${escapeHtml(senderEmail)}" style="color:${BRAND.navy};text-decoration:underline;">${escapeHtml(senderEmail)}</a><br/>
            <strong>Submitted:</strong> ${escapeHtml(submittedDate)}<br/>
            <strong>Reference ID:</strong> <span style="font-family:monospace;font-size:12px;">${escapeHtml(inquiryId)}</span>
          </div>
        </td>
      </tr>
    </table>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${BRAND.white};border:1px solid ${BRAND.border};border-left:4px solid ${BRAND.orange};border-radius:8px;margin-bottom:22px;">
      <tr>
        <td style="padding:16px 18px;">
          <div style="font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:${BRAND.textMuted};margin-bottom:8px;">
            Message
          </div>
          <div style="font-size:14px;line-height:1.7;color:${BRAND.textBody};white-space:pre-wrap;">${escapeHtml(messageBody)}</div>
        </td>
      </tr>
    </table>

    <div style="margin-top:20px;">
      <a href="${escapeHtml(adminInquiriesUrl)}" class="cta-btn" style="display:inline-block;background-color:${BRAND.navy};color:${BRAND.white};font-size:14px;font-weight:700;text-decoration:none;padding:12px 24px;border-radius:8px;">
        View in Admin Inquiries &rarr;
      </a>
    </div>
  `;

  const html = renderEmailShell({
    preheader: `New Luxury Brand Inquiry from ${senderEmail}`,
    badgeText: 'Admin Alert · Luxury Brands',
    title: 'New Luxury Brand Inquiry',
    subtitle: 'Reply directly to this email or review it in your Back2Me admin dashboard.',
    orderNumber: null,
    bodyHtml,
    footerNote: `This is an internal administrative notification for Back2Me Global. Replying directly will respond to ${escapeHtml(senderEmail)}.`,
    options,
  });

  const textLines = [
    `NEW LUXURY BRAND INQUIRY — BACK2ME GLOBAL`,
    `Reference ID: ${inquiryId}`,
    `Submitted: ${submittedDate}`,
    `From: ${senderEmail}`,
    ``,
    `Message:`,
    messageBody,
    ``,
    `Review in Admin Inquiries: ${adminInquiriesUrl}`,
  ];

  return { subject, html, text: textLines.join('\n') };
}

const GENERIC_TAG_TYPE_LABELS = {
  wristband: 'Wristband',
  pet_tag: 'Pet Tag',
  luggage_tag: 'Luggage Tag',
  sticker: 'Smart Sticker',
};

const GENERIC_MESSAGE_KIND_LABELS = {
  text: 'New text message',
  photo: 'New photo shared',
  location: 'Location shared in private chat',
};

/**
 * 5. Owner Alert — Registered QR Tag Scanned (Strictly Privacy-Safe)
 *
 * Intentionally excludes children's/assigned names, medical info, personal phone
 * numbers, raw messages, private photos/URLs, and GPS coordinates.
 */
export function buildOwnerScanAlertEmail({ tagType, scannedAt } = {}, options = {}) {
  const typeLabel = GENERIC_TAG_TYPE_LABELS[tagType] || 'Smart Tag';
  const scanTime = formatDate(scannedAt || new Date().toISOString());
  const alertsUrl = `${getAppUrl(options)}/dashboard/alerts`;

  const subject = 'Your Back2Me tag has been scanned!';

  const bodyHtml = `
    <p style="margin:0 0 18px 0;font-size:15px;line-height:1.65;color:${BRAND.textBody};">
      One of your registered <strong>Back2Me Global</strong> tags was just scanned. Sign in to your private dashboard to view the scan details and monitor your inbox for any incoming messages.
    </p>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${BRAND.surface};border:1px solid ${BRAND.border};border-left:4px solid ${BRAND.orange};border-radius:8px;margin-bottom:22px;">
      <tr>
        <td style="padding:16px 18px;">
          <div style="font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:${BRAND.textMuted};margin-bottom:8px;">
            Scan Summary
          </div>
          <div style="font-size:14px;color:${BRAND.textDark};line-height:1.7;">
            <strong>Tag Type:</strong> ${escapeHtml(typeLabel)}<br/>
            <strong>Detected:</strong> ${escapeHtml(scanTime)}
          </div>
        </td>
      </tr>
    </table>

    <div style="margin-top:20px;">
      <a href="${escapeHtml(alertsUrl)}" class="cta-btn" style="display:inline-block;background-color:${BRAND.orange};color:${BRAND.white};font-size:15px;font-weight:700;text-decoration:none;padding:13px 26px;border-radius:8px;">
        View Scan Alerts &rarr;
      </a>
    </div>

    <p style="margin:20px 0 0 0;font-size:12px;line-height:1.6;color:${BRAND.textMuted};">
      For your family&rsquo;s privacy, sensitive profile details and location information are only shown inside your authenticated Back2Me Global dashboard.
    </p>
  `;

  const html = renderEmailShell({
    preheader: 'One of your Back2Me Global tags was just scanned. Sign in to view details.',
    badgeText: 'Scan Alert',
    title: 'Your Back2Me Tag Was Scanned',
    subtitle: 'Open your secure dashboard to check scan details and any incoming messages.',
    orderNumber: null,
    bodyHtml,
    footerNote: `Need assistance? Contact Back2Me Global Support at <a href="mailto:${SUPPORT_EMAIL}" style="color:${BRAND.navy};font-weight:600;">${SUPPORT_EMAIL}</a>.`,
    options,
  });

  const textLines = [
    'YOUR BACK2ME TAG HAS BEEN SCANNED!',
    '',
    'One of your registered Back2Me Global tags was just scanned.',
    `Tag Type: ${typeLabel}`,
    `Detected: ${scanTime}`,
    '',
    `Sign in to view Scan Alerts: ${alertsUrl}`,
    '',
    'For your privacy, personal details and location data are only displayed inside your authenticated Back2Me Global dashboard.',
  ];

  return { subject, html, text: textLines.join('\n') };
}

/**
 * 6. Owner Alert — New Incoming Finder Message (Strictly Privacy-Safe)
 *
 * Intentionally excludes children's/assigned names, medical info, personal phone
 * numbers, raw message text, private photos/media URLs, and GPS coordinates.
 */
export function buildOwnerNewMessageAlertEmail(
  { tagType, sessionId, messageType, sentAt } = {},
  options = {}
) {
  const typeLabel = GENERIC_TAG_TYPE_LABELS[tagType] || 'Smart Tag';
  const kindLabel = GENERIC_MESSAGE_KIND_LABELS[messageType] || 'New message';
  const messageTime = formatDate(sentAt || new Date().toISOString());
  const chatUrl = sessionId
    ? `${getAppUrl(options)}/dashboard/chat?session=${encodeURIComponent(sessionId)}`
    : `${getAppUrl(options)}/dashboard/chat`;

  const subject = 'Someone is trying to reach you!';

  const bodyHtml = `
    <p style="margin:0 0 18px 0;font-size:15px;line-height:1.65;color:${BRAND.textBody};">
      Someone who scanned one of your registered <strong>Back2Me Global</strong> tags sent you a message in your private recovery chat.
    </p>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${BRAND.surface};border:1px solid ${BRAND.border};border-left:4px solid ${BRAND.orange};border-radius:8px;margin-bottom:22px;">
      <tr>
        <td style="padding:16px 18px;">
          <div style="font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:${BRAND.textMuted};margin-bottom:8px;">
            Notification Summary
          </div>
          <div style="font-size:14px;color:${BRAND.textDark};line-height:1.7;">
            <strong>Tag Type:</strong> ${escapeHtml(typeLabel)}<br/>
            <strong>Activity:</strong> ${escapeHtml(kindLabel)}<br/>
            <strong>Received:</strong> ${escapeHtml(messageTime)}
          </div>
        </td>
      </tr>
    </table>

    <div style="margin-top:20px;">
      <a href="${escapeHtml(chatUrl)}" class="cta-btn" style="display:inline-block;background-color:${BRAND.orange};color:${BRAND.white};font-size:15px;font-weight:700;text-decoration:none;padding:13px 26px;border-radius:8px;">
        Open Inbox (Chats) &rarr;
      </a>
    </div>

    <p style="margin:20px 0 0 0;font-size:12px;line-height:1.6;color:${BRAND.textMuted};">
      For your privacy, message contents, photos, and shared locations are never included in emails and can only be viewed inside your authenticated Back2Me Global dashboard.
    </p>
  `;

  const html = renderEmailShell({
    preheader: 'Someone sent a message regarding your Back2Me Global tag. Sign in to reply.',
    badgeText: 'Recovery Message Alert',
    title: 'Someone Is Trying to Reach You',
    subtitle: 'Sign in to your Back2Me Global inbox to view the message and respond privately.',
    orderNumber: null,
    bodyHtml,
    footerNote: `Need assistance? Contact Back2Me Global Support at <a href="mailto:${SUPPORT_EMAIL}" style="color:${BRAND.navy};font-weight:600;">${SUPPORT_EMAIL}</a>.`,
    options,
  });

  const textLines = [
    'SOMEONE IS TRYING TO REACH YOU!',
    '',
    'Someone who scanned one of your registered Back2Me Global tags sent you a message in your private recovery chat.',
    `Tag Type: ${typeLabel}`,
    `Activity: ${kindLabel}`,
    `Received: ${messageTime}`,
    '',
    `Sign in to open Inbox (Chats): ${chatUrl}`,
    '',
    'For your privacy, message contents, photos, and shared locations are only available inside your authenticated Back2Me Global dashboard.',
  ];

  return { subject, html, text: textLines.join('\n') };
}
