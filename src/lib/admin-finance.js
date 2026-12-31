import Stripe from 'stripe';

const PAYMENT_TXN_TYPES = new Set(['charge', 'payment', 'contribution']);
const REFUND_TXN_TYPES = new Set(['refund', 'payment_refund']);
const STANDALONE_FEE_TXN_TYPES = new Set([
  'stripe_fee',
  'tax_fee',
  'stripe_fx_fee',
  'network_cost',
  'application_fee',
]);
const FEE_REFUND_TXN_TYPES = new Set(['application_fee_refund']);
const PAYOUT_TXN_TYPES = new Set(['payout', 'payout_cancel', 'payout_failure']);

/**
 * Lazily creates a Stripe client from the provided secret key.
 * Returns null if the secret key is missing so callers can surface
 * an explicit unavailable state rather than crashing at module import time.
 */
export function getStripeClient(secretKey = process.env.STRIPE_SECRET_KEY) {
  if (!secretKey || typeof secretKey !== 'string' || !secretKey.trim()) {
    return null;
  }
  return new Stripe(secretKey.trim());
}

/**
 * Extracts primary and secondary currency balances from a Stripe balance bucket
 * (`balance.available` or `balance.pending`).
 *
 * Returns null when `balance` itself is null/unavailable (API error),
 * and returns a genuine zero balance `{ amount: 0, currency }` when Stripe
 * responded successfully with an empty bucket.
 */
export function extractBalanceSummary(balance, bucketKey, preferredCurrency = 'usd') {
  if (!balance || typeof balance !== 'object') {
    return null;
  }

  const entries = Array.isArray(balance[bucketKey]) ? balance[bucketKey] : [];
  if (entries.length === 0) {
    return {
      primary: { amount: 0, currency: preferredCurrency },
      secondary: [],
    };
  }

  const preferredIndex = entries.findIndex(
    (entry) => (entry.currency || '').toLowerCase() === preferredCurrency.toLowerCase()
  );
  const primaryIndex = preferredIndex >= 0 ? preferredIndex : 0;
  const primaryEntry = entries[primaryIndex];

  const primary = {
    amount: Number.isFinite(primaryEntry?.amount) ? primaryEntry.amount : 0,
    currency: (primaryEntry?.currency || preferredCurrency).toLowerCase(),
  };

  const secondary = entries
    .filter((_, idx) => idx !== primaryIndex)
    .map((entry) => ({
      amount: Number.isFinite(entry?.amount) ? entry.amount : 0,
      currency: (entry?.currency || preferredCurrency).toLowerCase(),
    }));

  return { primary, secondary };
}

/**
 * Summarizes Stripe balance transactions into strictly separated totals:
 * - Gross revenue (payments collected)
 * - Refunded amount (refunds issued)
 * - Processing fees (transaction fees + standalone Stripe/tax/FX fees)
 * - Net sales (gross - refunds, before fees)
 * - Net revenue (gross - refunds - processing fees)
 * - Payouts (tracked separately so bank transfers never distort revenue)
 */
export function summarizeBalanceTransactions(transactions, hasMore = false) {
  const list = Array.isArray(transactions) ? transactions : [];
  const currencies = Array.from(
    new Set(list.map((t) => (t?.currency || 'usd').toLowerCase()))
  );
  const primaryCurrency = currencies.includes('usd') ? 'usd' : (currencies[0] || 'usd');
  const hasMultipleCurrencies = currencies.length > 1;

  // Scope summary math to primary settlement currency to avoid adding mixed currencies
  const scoped = list.filter(
    (t) => (t?.currency || primaryCurrency).toLowerCase() === primaryCurrency
  );

  let grossRevenueCents = 0;
  let paymentCount = 0;
  let refundedAmountCents = 0;
  let refundCount = 0;
  let processingFeesCents = 0;
  let payoutTotalCents = 0;
  let payoutCount = 0;

  for (const txn of scoped) {
    const type = txn?.type || '';
    const amount = Number.isFinite(txn?.amount) ? txn.amount : 0;
    const fee = Number.isFinite(txn?.fee) ? txn.fee : 0;

    if (PAYMENT_TXN_TYPES.has(type)) {
      grossRevenueCents += amount;
      processingFeesCents += fee;
      paymentCount += 1;
    } else if (REFUND_TXN_TYPES.has(type)) {
      refundedAmountCents += Math.abs(amount);
      processingFeesCents += fee;
      refundCount += 1;
    } else if (STANDALONE_FEE_TXN_TYPES.has(type)) {
      processingFeesCents += Math.abs(amount) + fee;
    } else if (FEE_REFUND_TXN_TYPES.has(type)) {
      processingFeesCents -= Math.abs(amount) - fee;
    } else if (PAYOUT_TXN_TYPES.has(type)) {
      if (type === 'payout') {
        payoutTotalCents += Math.abs(amount);
        payoutCount += 1;
      }
    }
  }

  const netSalesCents = grossRevenueCents - refundedAmountCents;
  const netRevenueCents = netSalesCents - processingFeesCents;

  return {
    currency: primaryCurrency,
    hasMultipleCurrencies,
    grossRevenueCents,
    paymentCount,
    refundedAmountCents,
    refundCount,
    processingFeesCents,
    netSalesCents,
    netRevenueCents,
    payoutTotalCents,
    payoutCount,
    transactionCount: list.length,
    hasMore: Boolean(hasMore),
  };
}

function formatRegistrationLabel(reg) {
  if (!reg) return null;
  const country = reg.country ? reg.country.toUpperCase() : null;
  const state = reg.country_options?.us?.state
    ? reg.country_options.us.state.toUpperCase()
    : null;
  if (country && state) return `${country}-${state}`;
  return country || reg.id || null;
}

function formatHeadOffice(address) {
  if (!address) return null;
  const parts = [address.city, address.state, address.country].filter(Boolean);
  return parts.length > 0 ? parts.join(', ') : null;
}

/**
 * Resolves real Stripe Tax configuration status from Stripe API responses,
 * distinguishing active, pending, not configured, and API unavailable states.
 */
export function resolveStripeTaxStatus({
  settings = null,
  registrations = [],
  settingsError = false,
  registrationsError = false,
}) {
  if (settingsError || !settings) {
    return {
      state: 'unavailable',
      label: 'Unavailable',
      badgeVariant: 'warning',
      summary: 'Could not verify Stripe Tax status from Stripe.',
      details: 'Live Stripe Tax settings could not be retrieved right now. Check Stripe API connectivity or inspect the Tax page.',
      registrationsCount: null,
      registrationLabels: [],
      headOffice: null,
      taxBehavior: null,
    };
  }

  const status = settings.status || null;
  const headOffice = formatHeadOffice(settings.head_office?.address);
  const taxBehavior = settings.defaults?.tax_behavior
    ? settings.defaults.tax_behavior.replace(/_/g, ' ')
    : null;

  const activeRegistrations = Array.isArray(registrations)
    ? registrations.filter((r) => !r.status || r.status === 'active')
    : [];
  const registrationLabels = activeRegistrations
    .map(formatRegistrationLabel)
    .filter(Boolean);

  if (status === 'active') {
    const detailParts = [];
    if (headOffice) detailParts.push(`Head office: ${headOffice}`);
    if (!registrationsError) {
      if (registrationLabels.length > 0) {
        detailParts.push(
          `${registrationLabels.length} active registration${registrationLabels.length === 1 ? '' : 's'} (${registrationLabels.join(', ')})`
        );
      } else {
        detailParts.push('0 active registrations returned');
      }
    } else {
      detailParts.push('Active registrations list temporarily unavailable');
    }
    if (taxBehavior) detailParts.push(`Default behavior: ${taxBehavior}`);

    return {
      state: 'active',
      label: 'Active',
      badgeVariant: 'available',
      summary: 'Automatic tax collection is active in Stripe.',
      details: detailParts.join(' · ') || 'Stripe Tax is active for automatic tax calculation.',
      registrationsCount: registrationsError ? null : registrationLabels.length,
      registrationLabels,
      headOffice,
      taxBehavior,
    };
  }

  if (status === 'pending') {
    const missingFields = settings.status_details?.pending?.missing_fields ?? [];
    return {
      state: 'pending',
      label: 'Pending Setup',
      badgeVariant: 'pending',
      summary: 'Stripe Tax setup is pending additional account details.',
      details:
        missingFields.length > 0
          ? `Missing fields in Stripe: ${missingFields.join(', ')}`
          : 'Complete remaining Stripe Tax settings in the Stripe Dashboard.',
      registrationsCount: registrationsError ? null : registrationLabels.length,
      registrationLabels,
      headOffice,
      taxBehavior,
    };
  }

  return {
    state: 'not_configured',
    label: 'Not Configured',
    badgeVariant: 'canceled',
    summary: 'Stripe Tax is not enabled for this Stripe account.',
    details: 'Automatic tax collection is currently inactive in Stripe.',
    registrationsCount: registrationsError ? null : registrationLabels.length,
    registrationLabels,
    headOffice,
    taxBehavior,
  };
}

/**
 * Fetches live financial data from Stripe and Supabase.
 * Never swallows API errors as zero balances.
 */
export async function fetchAdminFinanceData({ stripeClient, supabaseAdmin }) {
  const fetchedAt = new Date().toISOString();

  const shipmentsPromise = supabaseAdmin
    ? supabaseAdmin
        .from('shipments')
        .select('final_price, markup_amount, base_cost, status, created_at')
        .neq('status', 'awaiting_owner_payment')
        .order('created_at', { ascending: false })
    : Promise.reject(new Error('Supabase admin client unavailable'));

  if (!stripeClient) {
    const [shipmentsResult] = await Promise.allSettled([shipmentsPromise]);
    const shipmentsErrored =
      shipmentsResult.status === 'rejected' || Boolean(shipmentsResult.value?.error);
    const shipments = !shipmentsErrored ? (shipmentsResult.value?.data ?? []) : [];

    return {
      fetchedAt,
      stripeConfigured: false,
      balance: null,
      availableBalance: null,
      pendingBalance: null,
      transactions: [],
      transactionSummary: null,
      refunds: [],
      payouts: [],
      latestPayout: null,
      failedCharges: [],
      disputes: [],
      taxStatus: resolveStripeTaxStatus({ settingsError: true, registrationsError: true }),
      shippingRevenue: shipmentsErrored
        ? null
        : {
            total: shipments.reduce((s, r) => s + parseFloat(r.final_price ?? 0), 0),
            markup: shipments.reduce((s, r) => s + parseFloat(r.markup_amount ?? 0), 0),
            count: shipments.length,
          },
      errors: {
        balance: true,
        transactions: true,
        refunds: true,
        payouts: true,
        charges: true,
        disputes: true,
        taxSettings: true,
        taxRegistrations: true,
        shipments: shipmentsErrored,
      },
    };
  }

  const [
    balanceResult,
    txnsResult,
    refundsResult,
    payoutsResult,
    chargesResult,
    disputesResult,
    taxSettingsResult,
    taxRegistrationsResult,
    shipmentsResult,
  ] = await Promise.allSettled([
    stripeClient.balance.retrieve(),
    stripeClient.balanceTransactions.list({ limit: 100 }),
    stripeClient.refunds.list({ limit: 30 }),
    stripeClient.payouts.list({ limit: 10 }),
    stripeClient.charges.list({ limit: 40 }),
    stripeClient.disputes.list({ limit: 20 }),
    stripeClient.tax.settings.retrieve(),
    stripeClient.tax.registrations.list({ status: 'active', limit: 20 }),
    shipmentsPromise,
  ]);

  const balanceError = balanceResult.status === 'rejected';
  const transactionsError = txnsResult.status === 'rejected';
  const refundsError = refundsResult.status === 'rejected';
  const payoutsError = payoutsResult.status === 'rejected';
  const chargesError = chargesResult.status === 'rejected';
  const disputesError = disputesResult.status === 'rejected';
  const taxSettingsError = taxSettingsResult.status === 'rejected';
  const taxRegistrationsError = taxRegistrationsResult.status === 'rejected';
  const shipmentsError =
    shipmentsResult.status === 'rejected' || Boolean(shipmentsResult.value?.error);

  const balance = !balanceError ? balanceResult.value : null;
  const transactions = !transactionsError ? (txnsResult.value?.data ?? []) : [];
  const transactionsHasMore = !transactionsError ? Boolean(txnsResult.value?.has_more) : false;
  const refunds = !refundsError ? (refundsResult.value?.data ?? []) : [];
  const payouts = !payoutsError ? (payoutsResult.value?.data ?? []) : [];
  const charges = !chargesError ? (chargesResult.value?.data ?? []) : [];
  const disputes = !disputesError ? (disputesResult.value?.data ?? []) : [];
  const taxSettings = !taxSettingsError ? taxSettingsResult.value : null;
  const taxRegistrations = !taxRegistrationsError ? (taxRegistrationsResult.value?.data ?? []) : [];
  const shipments = !shipmentsError ? (shipmentsResult.value?.data ?? []) : [];

  const failedCharges = charges.filter((c) => c.status === 'failed');

  const shippingRevenue = shipmentsError
    ? null
    : {
        total: shipments.reduce((s, r) => s + parseFloat(r.final_price ?? 0), 0),
        markup: shipments.reduce((s, r) => s + parseFloat(r.markup_amount ?? 0), 0),
        count: shipments.length,
      };

  return {
    fetchedAt,
    stripeConfigured: true,
    balance,
    availableBalance: extractBalanceSummary(balance, 'available'),
    pendingBalance: extractBalanceSummary(balance, 'pending'),
    transactions,
    transactionSummary: transactionsError
      ? null
      : summarizeBalanceTransactions(transactions, transactionsHasMore),
    refunds,
    payouts,
    latestPayout: payouts[0] ?? null,
    failedCharges,
    disputes,
    taxStatus: resolveStripeTaxStatus({
      settings: taxSettings,
      registrations: taxRegistrations,
      settingsError: taxSettingsError,
      registrationsError: taxRegistrationsError,
    }),
    shippingRevenue,
    errors: {
      balance: balanceError,
      transactions: transactionsError,
      refunds: refundsError,
      payouts: payoutsError,
      charges: chargesError,
      disputes: disputesError,
      taxSettings: taxSettingsError,
      taxRegistrations: taxRegistrationsError,
      shipments: shipmentsError,
    },
  };
}
