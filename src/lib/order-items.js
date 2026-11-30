// Shared product & SKU normalization helpers for hardware orders.
// Preserves established Back2Me inventory conventions (e.g., Navy / Blue -> 'navy').

const VALID_TYPES = new Set(['wristband', 'pet_tag', 'luggage_tag', 'sticker']);

/**
 * Infers normalized { type, color, size } from explicit fields, SKU/id, or product name.
 * Maps both 'blue' and 'navy' to 'navy' to match inventory_skus and warehouse tags.
 */
export function inferProductAttributes(item = {}) {
  const combined = `${item.sku || ''} ${item.id || ''} ${item.name || ''}`.toLowerCase();

  let type = typeof item.type === 'string' ? item.type.trim().toLowerCase() : '';
  if (!VALID_TYPES.has(type)) {
    if (combined.includes('wristband')) type = 'wristband';
    else if (combined.includes('pet')) type = 'pet_tag';
    else if (combined.includes('luggage')) type = 'luggage_tag';
    else if (combined.includes('sticker')) type = 'sticker';
    else type = '';
  }

  let color = typeof item.color === 'string' ? item.color.trim().toLowerCase() : '';
  if (color === 'blue' || color === 'navy' || color === 'navy blue') {
    color = 'navy';
  } else if (color !== 'orange') {
    if (combined.includes('navy') || combined.includes('blue')) color = 'navy';
    else if (combined.includes('orange')) color = 'orange';
    else color = '';
  }

  let size = item.size ? String(item.size).trim() : null;
  if (!size && type === 'sticker') {
    if (combined.includes('1x1') || combined.includes('small')) size = '1x1';
    else if (combined.includes('2x2') || combined.includes('large')) size = '2x2';
  }

  return { type, color, size };
}

/**
 * Normalizes a single order item into the canonical orders.items shape:
 *   { name, type, color, size, quantity, scanned_quantity, unit_price, amount }
 *
 * Returns null if required fields (name, positive integer quantity, positive finite price,
 * valid type, valid color) are missing or invalid — never silently invents $0 prices or
 * arbitrary quantities.
 */
export function normalizeOrderItem(rawItem) {
  if (!rawItem || typeof rawItem !== 'object') return null;

  const name = typeof rawItem.name === 'string' ? rawItem.name.trim() : '';
  if (!name) return null;

  const qtyNum = Number(rawItem.quantity);
  if (!Number.isInteger(qtyNum) || qtyNum <= 0) return null;

  const { type, color, size } = inferProductAttributes(rawItem);
  if (!type || !color) return null;

  const hasUnitPrice = rawItem.unit_price !== undefined && rawItem.unit_price !== null && rawItem.unit_price !== '';
  const hasPrice = rawItem.price !== undefined && rawItem.price !== null && rawItem.price !== '';
  const hasAmount = rawItem.amount !== undefined && rawItem.amount !== null && rawItem.amount !== '';

  let unitPrice = NaN;
  if (hasUnitPrice) {
    unitPrice = Number(rawItem.unit_price);
  } else if (hasPrice) {
    unitPrice = Number(rawItem.price);
  } else if (hasAmount) {
    unitPrice = Number(rawItem.amount) / qtyNum;
  }

  if (!Number.isFinite(unitPrice) || unitPrice <= 0) return null;
  unitPrice = Number(unitPrice.toFixed(2));

  let amount = hasAmount ? Number(rawItem.amount) : Number((unitPrice * qtyNum).toFixed(2));
  if (!Number.isFinite(amount) || amount <= 0) return null;
  amount = Number(amount.toFixed(2));

  const scannedRaw = Number(rawItem.scanned_quantity);
  const scannedQuantity = Number.isInteger(scannedRaw) && scannedRaw >= 0 ? scannedRaw : 0;

  return {
    name,
    type,
    color,
    size: size || null,
    quantity: qtyNum,
    scanned_quantity: scannedQuantity,
    unit_price: unitPrice,
    amount,
  };
}

/**
 * Parses physical hardware line items from verified paid Stripe invoice lines.
 * Ignores recurring subscription items and shipping lines.
 */
export function parseHardwareItemsFromInvoiceLines(lines = []) {
  const parsed = [];

  for (const l of lines || []) {
    // Skip recurring subscription lines (supports both legacy and Dahlia invoice line schemas)
    if (l.price?.recurring) continue;
    if (l.parent?.type === 'subscription_item_details') continue;

    const desc = (l.description || '').trim();
    if (!desc) continue;
    if (desc.toLowerCase().startsWith('shipping')) continue;

    const match = desc.match(/^(\d+)x\s+(.+?)(?:\s+\(([^)]+)\))?\s+—\s+Hardware/i);
    let qty = null;
    let name = '';
    let explicitSize = null;

    if (match) {
      qty = parseInt(match[1], 10);
      name = match[2].trim();
      explicitSize = match[3] ? match[3].trim() : null;
    } else if (
      desc.toLowerCase().includes('hardware') ||
      desc.toLowerCase().includes('tag') ||
      desc.toLowerCase().includes('wristband') ||
      desc.toLowerCase().includes('sticker')
    ) {
      name = desc.replace(/—\s*Hardware/i, '').trim();
      qty = Number(l.quantity);
    } else {
      continue;
    }

    const lineAmountDollars = Number(l.amount) / 100;
    if (!Number.isInteger(qty) || qty <= 0) continue;
    if (!Number.isFinite(lineAmountDollars) || lineAmountDollars <= 0) continue;

    const normalized = normalizeOrderItem({
      name,
      size: explicitSize,
      quantity: qty,
      amount: lineAmountDollars,
      unit_price: Number((lineAmountDollars / qty).toFixed(2)),
      scanned_quantity: 0,
    });

    if (normalized) {
      parsed.push(normalized);
    }
  }

  return parsed;
}

/**
 * Normalizes subscription metadata items and reconciles them against the verified
 * paid Stripe invoice. Falls back to verified Stripe invoice hardware lines whenever
 * metadata items are missing, contain invalid prices/quantities/SKUs, or do not
 * reconcile with the paid invoice hardware total.
 */
export function resolveReconciledHardwareItems({
  rawMetadataItems = null,
  invoiceLines = [],
  expectedHardwareTotalCents = null,
}) {
  const expectedDollars =
    expectedHardwareTotalCents !== null &&
    expectedHardwareTotalCents !== undefined &&
    Number.isFinite(Number(expectedHardwareTotalCents)) &&
    Number(expectedHardwareTotalCents) > 0
      ? Number((Number(expectedHardwareTotalCents) / 100).toFixed(2))
      : null;

  if (Array.isArray(rawMetadataItems) && rawMetadataItems.length > 0) {
    const normalized = rawMetadataItems.map(normalizeOrderItem);
    const allValid = normalized.every(Boolean);

    if (allValid) {
      const sum = Number(normalized.reduce((acc, it) => acc + it.amount, 0).toFixed(2));
      const reconciles = expectedDollars === null || Math.abs(sum - expectedDollars) <= 0.01;
      if (reconciles) {
        return { items: normalized, source: 'metadata' };
      }
    }
  }

  const fromInvoice = parseHardwareItemsFromInvoiceLines(invoiceLines);
  if (fromInvoice.length > 0) {
    return { items: fromInvoice, source: 'stripe_invoice_lines' };
  }

  return { items: [], source: 'none' };
}
