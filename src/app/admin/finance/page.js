import Link from 'next/link';
import { redirect } from 'next/navigation';
import { connection } from 'next/server';
import { createClient, createAdminClient } from '@/lib/supabase/server';
import { fetchAdminFinanceData, getStripeClient } from '@/lib/admin-finance';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

// ─── Helpers ─────────────────────────────────────────────────────────────────

function fmt(cents, currency = 'usd') {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: (currency || 'usd').toUpperCase(),
    minimumFractionDigits: 2,
  }).format(cents / 100);
}

function fmtDate(ts) {
  if (!ts) return '—';
  return new Date(ts * 1000).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function fmtRefreshedAt(isoString) {
  if (!isoString) return '';
  return new Date(isoString).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
    timeZoneName: 'short',
  });
}

function txnLabel(type) {
  const map = {
    charge: 'Payment received',
    payment: 'Payment received',
    refund: 'Refund issued',
    payment_refund: 'Refund issued',
    payout: 'Payout to bank',
    payout_cancel: 'Payout cancelled',
    payout_failure: 'Payout failed',
    adjustment: 'Adjustment',
    stripe_fee: 'Stripe fee',
    tax_fee: 'Stripe Tax fee',
    stripe_fx_fee: 'FX fee',
    network_cost: 'Network cost',
    application_fee: 'Platform fee',
    application_fee_refund: 'Platform fee refund',
    transfer: 'Transfer',
    reserve_transaction: 'Reserve',
  };
  return map[type] || (type ? type.replace(/_/g, ' ') : 'Transaction');
}

function txnTypeColors(type) {
  if (['charge', 'payment', 'contribution'].includes(type)) {
    return { backgroundColor: '#d1fae5', color: '#065f46' };
  }
  if (['payout', 'stripe_fee', 'tax_fee', 'stripe_fx_fee', 'network_cost', 'adjustment', 'transfer'].includes(type)) {
    return { backgroundColor: '#f3f4f6', color: '#4b5563' };
  }
  return { backgroundColor: '#fee2e2', color: '#991b1b' };
}

function badge(status) {
  const palette = {
    available:              ['#d1fae5', '#065f46'],
    succeeded:              ['#d1fae5', '#065f46'],
    pending:                ['#fef3c7', '#92400e'],
    warning:                ['#fff7ed', '#c2410c'],
    paid:                   ['#d1fae5', '#065f46'],
    in_transit:             ['#dbeafe', '#1e40af'],
    failed:                 ['#fee2e2', '#991b1b'],
    canceled:               ['#f3f4f6', '#4b5563'],
    needs_response:         ['#fee2e2', '#991b1b'],
    under_review:           ['#fef3c7', '#92400e'],
    won:                    ['#d1fae5', '#065f46'],
    lost:                   ['#fee2e2', '#991b1b'],
    warning_needs_response: ['#fef3c7', '#92400e'],
    charge_refunded:        ['#f3f4f6', '#4b5563'],
  };
  const [bg, color] = palette[status] ?? ['#f3f4f6', '#6b7280'];
  return {
    display: 'inline-block',
    padding: '3px 10px',
    borderRadius: '12px',
    fontSize: '11px',
    fontWeight: '700',
    letterSpacing: '0.3px',
    textTransform: 'uppercase',
    backgroundColor: bg,
    color,
  };
}

function formatFeeCell(fee, currency) {
  if (!fee) return '—';
  if (fee > 0) return `−${fmt(fee, currency)}`;
  return `+${fmt(Math.abs(fee), currency)}`;
}

// ─── Authorization Guard ──────────────────────────────────────────────────────

async function requireAdminSession() {
  const supabaseAuth = await createClient();
  const { data: { user }, error: authError } = await supabaseAuth.auth.getUser();

  if (authError || !user) {
    redirect('/login?redirect=/admin/finance');
  }

  const { data: profile } = await supabaseAuth
    .from('profiles')
    .select('role')
    .eq('id', user.id)
    .maybeSingle();

  if (!profile || !['admin', 'support'].includes(profile.role)) {
    redirect('/dashboard');
  }
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default async function AdminFinancePage() {
  await connection();
  await requireAdminSession();

  const stripeClient = getStripeClient();
  const supabaseAdmin = createAdminClient();

  const {
    fetchedAt,
    stripeConfigured,
    availableBalance,
    pendingBalance,
    transactions,
    transactionSummary,
    refunds,
    payouts,
    latestPayout,
    failedCharges,
    disputes,
    taxStatus,
    shippingRevenue,
    errors,
  } = await fetchAdminFinanceData({ stripeClient, supabaseAdmin });

  const available = availableBalance?.primary ?? null;
  const pending = pendingBalance?.primary ?? null;
  const refreshedLabel = fmtRefreshedAt(fetchedAt);

  return (
    <div className="admin-page">

      {/* ── Header ── */}
      <div className="admin-page-header">
        <h1 className="admin-page-title">Finance</h1>
        <p className="admin-page-subtitle">
          Live financial overview powered by Stripe · Refreshed {refreshedLabel} · Internal use only
        </p>
      </div>

      {!stripeConfigured && (
        <ErrorBanner>
          Stripe secret key is not configured for this environment. Live Stripe balances, transactions, payouts, and tax status are unavailable.
        </ErrorBanner>
      )}

      {/* ══════════════════════════════════════════════
          Section 1 — Balance & Revenue Overview
      ══════════════════════════════════════════════ */}
      <section style={s.section}>
        <h2 style={s.sectionTitle}>Balance Overview</h2>

        {stripeConfigured && errors.balance && (
          <ErrorBanner>Could not load Stripe balance. Data shown below is unavailable rather than zero.</ErrorBanner>
        )}
        {errors.shipments && (
          <ErrorBanner>Could not load shipping revenue records from Supabase.</ErrorBanner>
        )}

        <div style={s.cardGrid}>

          {/* Available */}
          <div style={{ ...s.card, borderTop: `3px solid ${errors.balance ? '#f97316' : '#10b981'}` }}>
            <div style={s.cardLabel}>Available Balance</div>
            <div style={{ ...s.cardAmount, color: errors.balance ? '#c2410c' : '#059669' }}>
              {errors.balance || !available ? 'Unavailable' : fmt(available.amount, available.currency)}
            </div>
            <div style={s.cardSub}>
              {errors.balance || !available
                ? 'Stripe API unavailable'
                : (
                  <>
                    {available.currency.toUpperCase()} · Ready to pay out
                    {availableBalance?.secondary?.length > 0 && (
                      <>
                        {' · '}
                        {availableBalance.secondary
                          .map((b) => fmt(b.amount, b.currency))
                          .join(', ')}
                      </>
                    )}
                  </>
                )}
            </div>
          </div>

          {/* Pending */}
          <div style={{ ...s.card, borderTop: `3px solid ${errors.balance ? '#f97316' : '#f59e0b'}` }}>
            <div style={s.cardLabel}>Pending Balance</div>
            <div style={{ ...s.cardAmount, color: errors.balance ? '#c2410c' : '#d97706' }}>
              {errors.balance || !pending ? 'Unavailable' : fmt(pending.amount, pending.currency)}
            </div>
            <div style={s.cardSub}>
              {errors.balance || !pending
                ? 'Stripe API unavailable'
                : `${pending.currency.toUpperCase()} · Processing · arrives in 2–7 business days`}
            </div>
          </div>

          {/* Latest Payout */}
          <div style={{ ...s.card, borderTop: `3px solid ${errors.payouts ? '#f97316' : '#6366f1'}` }}>
            <div style={s.cardLabel}>Latest Payout</div>
            <div style={{ ...s.cardAmount, color: errors.payouts ? '#c2410c' : '#4f46e5' }}>
              {errors.payouts
                ? 'Unavailable'
                : latestPayout
                  ? fmt(latestPayout.amount, latestPayout.currency)
                  : '—'}
            </div>
            <div style={s.cardSub}>
              {errors.payouts ? (
                'Could not load payouts from Stripe'
              ) : latestPayout ? (
                <>
                  <span style={badge(latestPayout.status)}>
                    {latestPayout.status.replace(/_/g, ' ')}
                  </span>
                  &nbsp;·&nbsp;
                  {fmtDate(latestPayout.arrival_date ?? latestPayout.created)}
                </>
              ) : (
                'No payouts yet'
              )}
            </div>
          </div>

          {/* Shipping Revenue (Supabase) */}
          <div style={{ ...s.card, borderTop: `3px solid ${errors.shipments ? '#f97316' : '#0ea5e9'}` }}>
            <div style={s.cardLabel}>Shipping Revenue</div>
            <div style={{ ...s.cardAmount, color: errors.shipments ? '#c2410c' : '#0284c7' }}>
              {errors.shipments || !shippingRevenue
                ? 'Unavailable'
                : `$${shippingRevenue.total.toFixed(2)}`}
            </div>
            <div style={s.cardSub}>
              {errors.shipments || !shippingRevenue
                ? 'Supabase shipments query failed'
                : `$${shippingRevenue.markup.toFixed(2)} margin · ${shippingRevenue.count} paid shipment${shippingRevenue.count === 1 ? '' : 's'}`}
            </div>
          </div>

        </div>

        {/* Revenue, Refunds & Fees Breakdown (distinguishing Gross vs Refunded vs Fees vs Net) */}
        <div style={{ ...s.cardGrid, marginTop: '16px' }}>

          {/* Gross Revenue */}
          <div style={{ ...s.card, borderTop: `3px solid ${errors.transactions ? '#f97316' : '#10b981'}` }}>
            <div style={s.cardLabel}>Gross Revenue</div>
            <div style={{ ...s.cardAmount, color: errors.transactions ? '#c2410c' : '#059669' }}>
              {errors.transactions || !transactionSummary
                ? 'Unavailable'
                : fmt(transactionSummary.grossRevenueCents, transactionSummary.currency)}
            </div>
            <div style={s.cardSub}>
              {errors.transactions || !transactionSummary
                ? 'Stripe transactions unavailable'
                : `${transactionSummary.paymentCount} payment${transactionSummary.paymentCount === 1 ? '' : 's'} · before refunds & fees`}
            </div>
          </div>

          {/* Refunded Amount */}
          <div style={{ ...s.card, borderTop: `3px solid ${errors.transactions ? '#f97316' : '#ef4444'}` }}>
            <div style={s.cardLabel}>Refunded Amount</div>
            <div style={{ ...s.cardAmount, color: errors.transactions ? '#c2410c' : '#dc2626' }}>
              {errors.transactions || !transactionSummary
                ? 'Unavailable'
                : fmt(transactionSummary.refundedAmountCents, transactionSummary.currency)}
            </div>
            <div style={s.cardSub}>
              {errors.transactions || !transactionSummary
                ? 'Stripe transactions unavailable'
                : `${transactionSummary.refundCount} refund${transactionSummary.refundCount === 1 ? '' : 's'} issued`}
            </div>
          </div>

          {/* Processing Fees */}
          <div style={{ ...s.card, borderTop: `3px solid ${errors.transactions ? '#f97316' : '#6b7280'}` }}>
            <div style={s.cardLabel}>Processing Fees</div>
            <div style={{ ...s.cardAmount, color: errors.transactions ? '#c2410c' : '#374151' }}>
              {errors.transactions || !transactionSummary
                ? 'Unavailable'
                : fmt(transactionSummary.processingFeesCents, transactionSummary.currency)}
            </div>
            <div style={s.cardSub}>
              {errors.transactions || !transactionSummary
                ? 'Stripe transactions unavailable'
                : 'Stripe card, tax & processing fees'}
            </div>
          </div>

          {/* Net Revenue */}
          <div style={{ ...s.card, borderTop: `3px solid ${errors.transactions ? '#f97316' : '#2563eb'}` }}>
            <div style={s.cardLabel}>Net Revenue</div>
            <div
              style={{
                ...s.cardAmount,
                color: errors.transactions
                  ? '#c2410c'
                  : (transactionSummary?.netRevenueCents ?? 0) < 0
                    ? '#dc2626'
                    : '#1d4ed8',
              }}
            >
              {errors.transactions || !transactionSummary
                ? 'Unavailable'
                : fmt(transactionSummary.netRevenueCents, transactionSummary.currency)}
            </div>
            <div style={s.cardSub}>
              {errors.transactions || !transactionSummary
                ? 'Stripe transactions unavailable'
                : `Net sales ${fmt(transactionSummary.netSalesCents, transactionSummary.currency)} minus fees · ${
                    transactionSummary.hasMore
                      ? `latest ${transactionSummary.transactionCount} txns`
                      : `${transactionSummary.transactionCount} txn${transactionSummary.transactionCount === 1 ? '' : 's'}`
                  }`}
            </div>
          </div>

        </div>
      </section>

      {/* ══════════════════════════════════════════════
          Section 2 — Recent Transactions & Refunds
      ══════════════════════════════════════════════ */}
      <section style={s.section}>
        <h2 style={s.sectionTitle}>Recent Transactions</h2>

        {errors.transactions && (
          <ErrorBanner>Could not load Stripe balance transactions. Transaction history is unavailable.</ErrorBanner>
        )}

        {!errors.transactions && transactions.length === 0 && (
          <EmptyState>No transactions yet.</EmptyState>
        )}

        {!errors.transactions && transactions.length > 0 && (
          <div className="admin-table-container">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Type</th>
                  <th>Description</th>
                  <th style={{ textAlign: 'right' }}>Gross</th>
                  <th style={{ textAlign: 'right' }}>Fee</th>
                  <th style={{ textAlign: 'right' }}>Net</th>
                  <th>Status</th>
                  <th>ID</th>
                </tr>
              </thead>
              <tbody>
                {transactions.map(txn => (
                  <tr key={txn.id}>
                    <td style={s.mono}>{fmtDate(txn.created)}</td>
                    <td>
                      <span style={{ ...s.typeTag, ...txnTypeColors(txn.type) }}>
                        {txnLabel(txn.type)}
                      </span>
                    </td>
                    <td style={s.truncate} title={txn.description ?? ''}>
                      {txn.description || '—'}
                    </td>
                    <td style={{ ...s.mono, textAlign: 'right', color: txn.amount >= 0 ? '#059669' : '#dc2626', fontWeight: '600' }}>
                      {fmt(txn.amount, txn.currency)}
                    </td>
                    <td style={{ ...s.mono, textAlign: 'right', color: '#6b7280' }}>
                      {formatFeeCell(txn.fee, txn.currency)}
                    </td>
                    <td style={{ ...s.mono, textAlign: 'right', fontWeight: '700', color: txn.net >= 0 ? '#059669' : '#dc2626' }}>
                      {fmt(txn.net, txn.currency)}
                    </td>
                    <td>
                      <span style={badge(txn.status)}>{txn.status}</span>
                    </td>
                    <td style={{ ...s.mono, fontSize: '11px', color: '#9ca3af' }} title={txn.id}>
                      {txn.id.length > 20 ? `${txn.id.slice(0, 20)}…` : txn.id}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* ══════════════════════════════════════════════
          Section 2B — Refunds
      ══════════════════════════════════════════════ */}
      <section style={s.section}>
        <h2 style={s.sectionTitle}>Refunds</h2>

        {errors.refunds && (
          <ErrorBanner>Could not load Stripe refunds. Refund history is unavailable.</ErrorBanner>
        )}

        {!errors.refunds && refunds.length === 0 && (
          <EmptyState>No refunds issued.</EmptyState>
        )}

        {!errors.refunds && refunds.length > 0 && (
          <div className="admin-table-container">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th style={{ textAlign: 'right' }}>Amount</th>
                  <th>Status</th>
                  <th>Reason</th>
                  <th>Charge</th>
                  <th>Refund ID</th>
                </tr>
              </thead>
              <tbody>
                {refunds.map(ref => (
                  <tr key={ref.id}>
                    <td style={s.mono}>{fmtDate(ref.created)}</td>
                    <td style={{ ...s.mono, textAlign: 'right', color: '#dc2626', fontWeight: '700' }}>
                      −{fmt(ref.amount, ref.currency)}
                    </td>
                    <td>
                      <span style={badge(ref.status)}>{(ref.status || 'unknown').replace(/_/g, ' ')}</span>
                    </td>
                    <td style={{ fontSize: '13px', color: '#374151' }}>
                      {ref.reason ? ref.reason.replace(/_/g, ' ') : '—'}
                    </td>
                    <td style={{ ...s.mono, fontSize: '11px', color: '#6b7280' }}>
                      {typeof ref.charge === 'string'
                        ? (ref.charge.length > 20 ? `${ref.charge.slice(0, 20)}…` : ref.charge)
                        : '—'}
                    </td>
                    <td style={{ ...s.mono, fontSize: '11px', color: '#9ca3af' }} title={ref.id}>
                      {ref.id}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* ══════════════════════════════════════════════
          Section 3 — Payouts
      ══════════════════════════════════════════════ */}
      <section style={s.section}>
        <h2 style={s.sectionTitle}>Payouts</h2>

        {errors.payouts && (
          <ErrorBanner>Could not load Stripe payouts. Payout history is unavailable.</ErrorBanner>
        )}

        {!errors.payouts && payouts.length === 0 && (
          <EmptyState>No payouts yet.</EmptyState>
        )}

        {!errors.payouts && payouts.length > 0 && (
          <div className="admin-table-container">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Initiated</th>
                  <th style={{ textAlign: 'right' }}>Amount</th>
                  <th>Status</th>
                  <th>Arrival Date</th>
                  <th>Payout ID</th>
                </tr>
              </thead>
              <tbody>
                {payouts.map(p => (
                  <tr key={p.id}>
                    <td style={s.mono}>{fmtDate(p.created)}</td>
                    <td style={{ ...s.mono, textAlign: 'right', color: '#4f46e5', fontWeight: '700' }}>
                      {fmt(p.amount, p.currency)}
                    </td>
                    <td>
                      <span style={badge(p.status)}>{p.status.replace(/_/g, ' ')}</span>
                    </td>
                    <td style={s.mono}>
                      {p.arrival_date ? fmtDate(p.arrival_date) : '—'}
                    </td>
                    <td style={{ ...s.mono, fontSize: '11px', color: '#9ca3af' }}>{p.id}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* ══════════════════════════════════════════════
          Section 4 — Tax Collection (Live Stripe Tax Status)
      ══════════════════════════════════════════════ */}
      <section style={s.section}>
        <h2 style={s.sectionTitle}>Tax Collection</h2>
        <div style={{ ...s.card, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '20px', flexWrap: 'wrap' }}>
          <div>
            <div style={s.cardLabel}>Stripe Tax Status</div>
            <div style={{ marginTop: '10px', display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
              <span style={badge(taxStatus.badgeVariant)}>
                {taxStatus.label}
              </span>
              <span style={{ color: '#374151', fontSize: '14px', fontWeight: '500' }}>
                {taxStatus.summary}
              </span>
            </div>
            <div style={{ marginTop: '8px', fontSize: '13px', color: '#6b7280' }}>
              {taxStatus.details}
            </div>
          </div>
          <Link href="/admin/tax" style={s.actionLinkBtn}>
            View Tax Details →
          </Link>
        </div>
      </section>

      {/* ══════════════════════════════════════════════
          Section 5 — Security Alerts
      ══════════════════════════════════════════════ */}
      <section style={s.section}>
        <h2 style={s.sectionTitle}>Security Alerts</h2>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '20px' }}>

          {/* Failed Payments */}
          <div style={s.alertBox}>
            <div style={s.alertHeader}>
              <span style={{ fontSize: '20px' }}>⚠️</span>
              <span style={s.alertTitle}>Failed Payments</span>
              <span
                style={{
                  ...badge(errors.charges ? 'warning' : (failedCharges.length > 0 ? 'failed' : 'available')),
                  marginLeft: 'auto',
                }}
              >
                {errors.charges ? 'Unavailable' : failedCharges.length}
              </span>
            </div>

            {errors.charges && (
              <div style={{ marginTop: '12px', color: '#c2410c', fontSize: '13px' }}>
                Could not load charge data from Stripe.
              </div>
            )}

            {!errors.charges && failedCharges.length === 0 && (
              <div style={s.allClear}>✓ No failed payments</div>
            )}

            {!errors.charges && failedCharges.length > 0 && (
              <div style={{ marginTop: '12px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {failedCharges.slice(0, 5).map(c => (
                  <div key={c.id} style={s.alertRow}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span style={{ fontFamily: 'monospace', fontSize: '12px', color: '#6b7280' }}>
                        {c.id.slice(0, 22)}…
                      </span>
                      <span style={{ fontWeight: '700', color: '#dc2626' }}>
                        {fmt(c.amount, c.currency)}
                      </span>
                    </div>
                    <div style={{ fontSize: '12px', color: '#9ca3af', marginTop: '2px' }}>
                      {fmtDate(c.created)} · {c.failure_message ?? c.failure_code ?? 'Unknown reason'}
                    </div>
                  </div>
                ))}
                {failedCharges.length > 5 && (
                  <div style={{ fontSize: '12px', color: '#6b7280', textAlign: 'center', paddingTop: '4px' }}>
                    +{failedCharges.length - 5} more
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Disputed Payments */}
          <div style={s.alertBox}>
            <div style={s.alertHeader}>
              <span style={{ fontSize: '20px' }}>🛡️</span>
              <span style={s.alertTitle}>Disputed Payments</span>
              <span
                style={{
                  ...badge(errors.disputes ? 'warning' : (disputes.length > 0 ? 'failed' : 'available')),
                  marginLeft: 'auto',
                }}
              >
                {errors.disputes ? 'Unavailable' : disputes.length}
              </span>
            </div>

            {errors.disputes && (
              <div style={{ marginTop: '12px', color: '#c2410c', fontSize: '13px' }}>
                Could not load dispute data from Stripe.
              </div>
            )}

            {!errors.disputes && disputes.length === 0 && (
              <div style={s.allClear}>✓ No disputed payments</div>
            )}

            {!errors.disputes && disputes.length > 0 && (
              <div style={{ marginTop: '12px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {disputes.slice(0, 5).map(d => (
                  <div key={d.id} style={{ ...s.alertRow, borderLeftColor: '#7c3aed' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span style={{ fontFamily: 'monospace', fontSize: '12px', color: '#6b7280' }}>
                        {(d.charge ?? d.id).toString().slice(0, 22)}…
                      </span>
                      <span style={{ fontWeight: '700', color: '#dc2626' }}>
                        {fmt(d.amount, d.currency)}
                      </span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '4px', flexWrap: 'wrap' }}>
                      <span style={badge(d.status)}>{d.status.replace(/_/g, ' ')}</span>
                      <span style={{ fontSize: '12px', color: '#9ca3af' }}>
                        {d.reason.replace(/_/g, ' ')} · {fmtDate(d.created)}
                      </span>
                    </div>
                  </div>
                ))}
                {disputes.length > 5 && (
                  <div style={{ fontSize: '12px', color: '#6b7280', textAlign: 'center', paddingTop: '4px' }}>
                    +{disputes.length - 5} more
                  </div>
                )}
              </div>
            )}
          </div>

        </div>

        {/* Suspicious Activity Placeholder */}
        <div style={{ ...s.alertBox, marginTop: '20px', opacity: 0.65 }}>
          <div style={s.alertHeader}>
            <span style={{ fontSize: '20px' }}>🔍</span>
            <span style={s.alertTitle}>Suspicious Activity Detection</span>
            <span style={{ ...badge('pending'), backgroundColor: '#f3f4f6', color: '#9ca3af', marginLeft: 'auto' }}>
              Coming Soon
            </span>
          </div>
          <div style={{ marginTop: '12px', fontSize: '14px', color: '#9ca3af', lineHeight: '1.6' }}>
            Automated detection for unusual transaction patterns, velocity spikes, and geographic anomalies.
          </div>
        </div>

      </section>
    </div>
  );
}

// ─── Small UI helpers (server-side, no state) ─────────────────────────────────

function EmptyState({ children }) {
  return (
    <div style={{
      padding: '32px',
      textAlign: 'center',
      color: '#9ca3af',
      backgroundColor: '#f9fafb',
      borderRadius: '8px',
      border: '1px solid #e5e7eb',
      fontSize: '14px',
    }}>
      {children}
    </div>
  );
}

function ErrorBanner({ children }) {
  return (
    <div style={{
      marginBottom: '16px',
      padding: '12px 16px',
      backgroundColor: '#fff7ed',
      border: '1px solid #fed7aa',
      borderRadius: '8px',
      color: '#c2410c',
      fontSize: '13px',
      fontWeight: '500',
    }}>
      ⚠️ {children}
    </div>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────

const s = {
  section: {
    marginBottom: '44px',
  },
  sectionTitle: {
    fontSize: '15px',
    fontWeight: '700',
    color: '#111827',
    marginTop: 0,
    marginBottom: '16px',
    paddingBottom: '12px',
    borderBottom: '1px solid #e5e7eb',
  },
  cardGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
    gap: '16px',
  },
  card: {
    backgroundColor: '#fff',
    border: '1px solid #e5e7eb',
    borderRadius: '10px',
    padding: '20px 24px',
    boxShadow: '0 1px 3px rgba(0,0,0,0.04)',
  },
  cardLabel: {
    fontSize: '11px',
    fontWeight: '700',
    color: '#9ca3af',
    textTransform: 'uppercase',
    letterSpacing: '0.6px',
    marginBottom: '10px',
  },
  cardAmount: {
    fontSize: '26px',
    fontWeight: '800',
    letterSpacing: '-0.5px',
    marginBottom: '8px',
    lineHeight: 1,
  },
  cardSub: {
    fontSize: '12px',
    color: '#9ca3af',
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    flexWrap: 'wrap',
    marginTop: '8px',
  },
  mono: {
    fontFamily: '"SF Mono", "Fira Code", monospace',
    fontSize: '13px',
  },
  truncate: {
    maxWidth: '200px',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: '13px',
    color: '#374151',
  },
  typeTag: {
    display: 'inline-block',
    padding: '3px 10px',
    borderRadius: '6px',
    fontSize: '11px',
    fontWeight: '600',
    whiteSpace: 'nowrap',
  },
  actionLinkBtn: {
    display: 'inline-block',
    padding: '10px 18px',
    backgroundColor: '#1f2937',
    color: '#ffffff',
    borderRadius: '8px',
    fontSize: '13px',
    fontWeight: '600',
    textDecoration: 'none',
    whiteSpace: 'nowrap',
    flexShrink: 0,
  },
  alertBox: {
    backgroundColor: '#fff',
    border: '1px solid #e5e7eb',
    borderRadius: '10px',
    padding: '20px 24px',
    boxShadow: '0 1px 3px rgba(0,0,0,0.04)',
  },
  alertHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
  },
  alertTitle: {
    fontSize: '14px',
    fontWeight: '700',
    color: '#111827',
  },
  allClear: {
    marginTop: '14px',
    padding: '12px',
    backgroundColor: '#d1fae5',
    borderRadius: '6px',
    color: '#065f46',
    fontSize: '13px',
    fontWeight: '600',
    textAlign: 'center',
  },
  alertRow: {
    padding: '10px 12px',
    backgroundColor: '#fff7ed',
    borderRadius: '6px',
    borderLeft: '3px solid #f97316',
  },
};
