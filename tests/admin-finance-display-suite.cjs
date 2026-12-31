/**
 * Targeted Admin Finance Display, Dynamic Rendering, Security & Stripe Tax Status Suite
 * Strictly offline (mocked Stripe/Supabase clients) — zero live API calls or side effects.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const swc = require('next/dist/build/swc');

const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     ${err.stack || err.message}`);
  }
}

async function loadEsm(relPath, customRequire, envOverrides = {}) {
  const fullPath = path.join(ROOT, relPath);
  const src = fs.readFileSync(fullPath, 'utf8');
  const transformed = await swc.transform(src, {
    filename: fullPath,
    module: { type: 'commonjs' },
    jsc: {
      parser: { syntax: 'ecmascript', jsx: true },
      transform: { react: { runtime: 'automatic' } },
      target: 'es2022',
    },
  });

  const savedEnv = {};
  for (const [k, v] of Object.entries(envOverrides)) {
    savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  const mod = { exports: {} };
  const fn = new vm.Script(
    `(function(require, module, exports, __filename, __dirname) {\n${transformed.code}\n})`,
    { filename: fullPath }
  ).runInThisContext();

  try {
    fn(customRequire, mod, mod.exports, fullPath, path.dirname(fullPath));
    return mod.exports;
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function makeSupabaseShipmentsMock({ data = [], error = null, rejectWith = null } = {}) {
  return {
    from(table) {
      assert.strictEqual(table, 'shipments');
      return {
        select() {
          return {
            neq() {
              return {
                async order() {
                  if (rejectWith) throw rejectWith;
                  return { data, error };
                },
              };
            },
          };
        },
      };
    },
  };
}

async function main() {
  console.log('\n💰 Targeted Admin Finance Display & Security Suite\n');
  await swc.loadBindings();

  const financeLib = await loadEsm('src/lib/admin-finance.js', (id) => require(id));

  // =========================================================================
  // 1. Balance Zero vs Unavailable Distinction
  // =========================================================================
  console.log('1) Balance Zero vs API Unavailable Handling');

  await runTest('Genuine zero balance ($0.00) and empty balance bucket return zero without error', async () => {
    const balance = {
      available: [{ amount: 0, currency: 'usd' }],
      pending: [],
    };
    const avail = financeLib.extractBalanceSummary(balance, 'available');
    const pend = financeLib.extractBalanceSummary(balance, 'pending');

    assert.deepStrictEqual(avail, {
      primary: { amount: 0, currency: 'usd' },
      secondary: [],
    });
    assert.deepStrictEqual(pend, {
      primary: { amount: 0, currency: 'usd' },
      secondary: [],
    });
  });

  await runTest('Multi-currency Stripe balance selects USD primary and preserves secondary currencies', async () => {
    const balance = {
      available: [
        { amount: 1500, currency: 'eur' },
        { amount: 4200, currency: 'usd' },
        { amount: 800, currency: 'gbp' },
      ],
    };
    const avail = financeLib.extractBalanceSummary(balance, 'available');
    assert.deepStrictEqual(avail.primary, { amount: 4200, currency: 'usd' });
    assert.deepStrictEqual(avail.secondary, [
      { amount: 1500, currency: 'eur' },
      { amount: 800, currency: 'gbp' },
    ]);
  });

  await runTest('Null/unavailable balance returns null (never coerced to $0.00)', async () => {
    assert.strictEqual(financeLib.extractBalanceSummary(null, 'available'), null);
    assert.strictEqual(financeLib.extractBalanceSummary(undefined, 'pending'), null);
    assert.strictEqual(financeLib.getStripeClient(''), null);
    assert.strictEqual(financeLib.getStripeClient(undefined), null);
  });

  // =========================================================================
  // 2. Gross Revenue vs Refunded Amount vs Processing Fees vs Net Revenue
  // =========================================================================
  console.log('\n2) Gross Revenue, Refunds, Fees & Net Revenue Accounting');

  await runTest('Full refund scenario cleanly separates Gross, Refunded, Processing Fees, Net Sales, and Net Revenue', async () => {
    const txns = [
      { id: 'txn_pay_1', type: 'charge', amount: 2635, fee: 106, net: 2529, currency: 'usd', status: 'available' },
      { id: 'txn_ref_1', type: 'refund', amount: -2635, fee: 0, net: -2635, currency: 'usd', status: 'available' },
    ];
    const summary = financeLib.summarizeBalanceTransactions(txns, false);

    assert.strictEqual(summary.currency, 'usd');
    assert.strictEqual(summary.grossRevenueCents, 2635);
    assert.strictEqual(summary.paymentCount, 1);
    assert.strictEqual(summary.refundedAmountCents, 2635);
    assert.strictEqual(summary.refundCount, 1);
    assert.strictEqual(summary.processingFeesCents, 106);
    assert.strictEqual(summary.netSalesCents, 0);
    assert.strictEqual(summary.netRevenueCents, -106);
    assert.strictEqual(summary.hasMore, false);
  });

  await runTest('Payouts do not distort revenue while standalone Stripe/tax fees are captured in processing fees', async () => {
    const txns = [
      { id: 'txn_1', type: 'charge', amount: 10000, fee: 320, net: 9680, currency: 'usd' },
      { id: 'txn_2', type: 'payment', amount: 5000, fee: 175, net: 4825, currency: 'usd' },
      { id: 'txn_3', type: 'payment_refund', amount: -2000, fee: 0, net: -2000, currency: 'usd' },
      { id: 'txn_4', type: 'tax_fee', amount: -50, fee: 0, net: -50, currency: 'usd' },
      { id: 'txn_5', type: 'payout', amount: -8000, fee: 0, net: -8000, currency: 'usd' },
    ];
    const summary = financeLib.summarizeBalanceTransactions(txns, true);

    assert.strictEqual(summary.grossRevenueCents, 15000);
    assert.strictEqual(summary.paymentCount, 2);
    assert.strictEqual(summary.refundedAmountCents, 2000);
    assert.strictEqual(summary.refundCount, 1);
    assert.strictEqual(summary.processingFeesCents, 545); // 320 + 175 + 50
    assert.strictEqual(summary.netSalesCents, 13000);     // 15000 - 2000
    assert.strictEqual(summary.netRevenueCents, 12455);   // 13000 - 545
    assert.strictEqual(summary.payoutTotalCents, 8000);
    assert.strictEqual(summary.payoutCount, 1);
    assert.strictEqual(summary.hasMore, true);
  });

  // =========================================================================
  // 3. Real Stripe Tax Status Resolution
  // =========================================================================
  console.log('\n3) Real Stripe Tax Configuration Status Resolution');

  await runTest('Active Stripe Tax resolves to Active with Head Office, registrations, and tax behavior', async () => {
    const status = financeLib.resolveStripeTaxStatus({
      settings: {
        status: 'active',
        head_office: { address: { city: 'Ashburn', state: 'VA', country: 'US' } },
        defaults: { tax_behavior: 'exclusive' },
      },
      registrations: [
        { id: 'taxreg_1', status: 'active', country: 'US', country_options: { us: { state: 'VA' } } },
      ],
      settingsError: false,
      registrationsError: false,
    });

    assert.strictEqual(status.state, 'active');
    assert.strictEqual(status.label, 'Active');
    assert.strictEqual(status.badgeVariant, 'available');
    assert.strictEqual(status.registrationsCount, 1);
    assert.deepStrictEqual(status.registrationLabels, ['US-VA']);
    assert(status.details.includes('Ashburn, VA, US'));
    assert(status.details.includes('US-VA'));
    assert(status.details.includes('exclusive'));
  });

  await runTest('Active Stripe Tax remains Active even if registrations.list fails', async () => {
    const status = financeLib.resolveStripeTaxStatus({
      settings: { status: 'active' },
      registrations: [],
      settingsError: false,
      registrationsError: true,
    });

    assert.strictEqual(status.state, 'active');
    assert.strictEqual(status.label, 'Active');
    assert.strictEqual(status.registrationsCount, null);
    assert(status.details.includes('temporarily unavailable'));
  });

  await runTest('Pending, Not Configured, and API Unavailable tax states are clearly distinguished', async () => {
    const pending = financeLib.resolveStripeTaxStatus({
      settings: {
        status: 'pending',
        status_details: { pending: { missing_fields: ['head_office'] } },
      },
    });
    assert.strictEqual(pending.state, 'pending');
    assert.strictEqual(pending.label, 'Pending Setup');
    assert(pending.details.includes('head_office'));

    const notConfigured = financeLib.resolveStripeTaxStatus({
      settings: { status: 'inactive' },
    });
    assert.strictEqual(notConfigured.state, 'not_configured');
    assert.strictEqual(notConfigured.label, 'Not Configured');

    const unavailable = financeLib.resolveStripeTaxStatus({
      settings: null,
      settingsError: true,
    });
    assert.strictEqual(unavailable.state, 'unavailable');
    assert.strictEqual(unavailable.label, 'Unavailable');
  });

  // =========================================================================
  // 4. End-to-End Data Fetcher (Missing Key, Partial Failure, Full Live Data)
  // =========================================================================
  console.log('\n4) Live Data Fetcher Error Isolation & Preservation');

  await runTest('Missing Stripe client marks all Stripe sections unavailable without faking zero while preserving Supabase shipping revenue', async () => {
    const result = await financeLib.fetchAdminFinanceData({
      stripeClient: null,
      supabaseAdmin: makeSupabaseShipmentsMock({
        data: [{ final_price: '14.50', markup_amount: '4.00', status: 'shipped' }],
      }),
    });

    assert.strictEqual(result.stripeConfigured, false);
    assert.strictEqual(result.availableBalance, null);
    assert.strictEqual(result.pendingBalance, null);
    assert.strictEqual(result.transactionSummary, null);
    assert.strictEqual(result.taxStatus.state, 'unavailable');
    assert.strictEqual(result.errors.balance, true);
    assert.strictEqual(result.errors.transactions, true);
    assert.strictEqual(result.errors.refunds, true);
    assert.strictEqual(result.errors.payouts, true);
    assert.strictEqual(result.errors.taxSettings, true);
    assert.strictEqual(result.errors.shipments, false);
    assert.deepStrictEqual(result.shippingRevenue, { total: 14.5, markup: 4, count: 1 });
  });

  await runTest('Partial Stripe/Supabase failures isolate only the failed sections and preserve all healthy live data', async () => {
    const mockStripe = {
      balance: {
        retrieve: async () => ({
          available: [{ amount: 0, currency: 'usd' }],
          pending: [{ amount: 2529, currency: 'usd' }],
        }),
      },
      balanceTransactions: {
        list: async () => ({
          data: [
            { id: 'txn_a', type: 'charge', amount: 2635, fee: 106, net: 2529, currency: 'usd', status: 'pending' },
          ],
          has_more: false,
        }),
      },
      refunds: {
        list: async () => ({
          data: [{ id: 're_1', amount: 2635, currency: 'usd', status: 'succeeded', created: 1735600000 }],
        }),
      },
      payouts: {
        list: async () => {
          throw new Error('Stripe payouts temporarily unavailable');
        },
      },
      charges: {
        list: async () => ({ data: [] }),
      },
      disputes: {
        list: async () => ({ data: [] }),
      },
      tax: {
        settings: {
          retrieve: async () => ({ status: 'active' }),
        },
        registrations: {
          list: async () => ({
            data: [{ id: 'taxreg_va', status: 'active', country: 'US', country_options: { us: { state: 'VA' } } }],
          }),
        },
      },
    };

    const result = await financeLib.fetchAdminFinanceData({
      stripeClient: mockStripe,
      supabaseAdmin: makeSupabaseShipmentsMock({ error: { message: 'DB error' } }),
    });

    assert.strictEqual(result.errors.balance, false);
    assert.strictEqual(result.availableBalance.primary.amount, 0);
    assert.strictEqual(result.pendingBalance.primary.amount, 2529);
    assert.strictEqual(result.errors.transactions, false);
    assert.strictEqual(result.transactionSummary.grossRevenueCents, 2635);
    assert.strictEqual(result.errors.refunds, false);
    assert.strictEqual(result.refunds.length, 1);
    assert.strictEqual(result.errors.payouts, true);
    assert.strictEqual(result.errors.taxSettings, false);
    assert.strictEqual(result.taxStatus.state, 'active');
    assert.strictEqual(result.errors.shipments, true);
    assert.strictEqual(result.shippingRevenue, null);
  });

  // =========================================================================
  // 5. Page Authorization Guard, Dynamic Rendering & No Hardcoded Placeholder
  // =========================================================================
  console.log('\n5) Admin Finance Page Auth Guard, Dynamic Exports & Placeholder Removal');

  async function loadFinancePage({ user = null, role = null }) {
    const calls = {
      connectionCalled: false,
      redirectTarget: null,
      fetchedFinanceData: false,
    };

    const supabaseServerMock = {
      async createClient() {
        return {
          auth: {
            async getUser() {
              return { data: { user }, error: null };
            },
          },
          from(table) {
            assert.strictEqual(table, 'profiles');
            return {
              select() {
                return {
                  eq() {
                    return {
                      async maybeSingle() {
                        return { data: role ? { role } : null, error: null };
                      },
                    };
                  },
                };
              },
            };
          },
        };
      },
      createAdminClient() {
        return makeSupabaseShipmentsMock();
      },
    };

    const adminFinanceMock = {
      getStripeClient: () => null,
      async fetchAdminFinanceData() {
        calls.fetchedFinanceData = true;
        return {
          fetchedAt: '2026-12-31T16:00:00.000Z',
          stripeConfigured: true,
          availableBalance: { primary: { amount: 0, currency: 'usd' }, secondary: [] },
          pendingBalance: { primary: { amount: 0, currency: 'usd' }, secondary: [] },
          transactions: [],
          transactionSummary: financeLib.summarizeBalanceTransactions([]),
          refunds: [],
          payouts: [],
          latestPayout: null,
          failedCharges: [],
          disputes: [],
          taxStatus: financeLib.resolveStripeTaxStatus({ settings: { status: 'active' } }),
          shippingRevenue: { total: 0, markup: 0, count: 0 },
          errors: {
            balance: false,
            transactions: false,
            refunds: false,
            payouts: false,
            charges: false,
            disputes: false,
            taxSettings: false,
            taxRegistrations: false,
            shipments: false,
          },
        };
      },
    };

    const mod = await loadEsm('src/app/admin/finance/page.js', (id) => {
      if (id === 'next/link') return { default: () => null };
      if (id === 'next/navigation') {
        return {
          redirect(target) {
            calls.redirectTarget = target;
            const err = new Error(`NEXT_REDIRECT:${target}`);
            err.isRedirect = true;
            throw err;
          },
        };
      }
      if (id === 'next/server') {
        return {
          async connection() {
            calls.connectionCalled = true;
          },
        };
      }
      if (id === '@/lib/supabase/server') return supabaseServerMock;
      if (id === '@/lib/admin-finance') return adminFinanceMock;
      return require(id);
    });

    return { mod, calls };
  }

  await runTest('AdminFinancePage exports dynamic="force-dynamic" and revalidate=0', async () => {
    const { mod } = await loadFinancePage({ user: { id: 'a1' }, role: 'admin' });
    assert.strictEqual(mod.dynamic, 'force-dynamic');
    assert.strictEqual(mod.revalidate, 0);
  });

  await runTest('Unauthenticated visitor is redirected to /login?redirect=/admin/finance BEFORE fetching Stripe data', async () => {
    const { mod, calls } = await loadFinancePage({ user: null, role: null });
    let threwRedirect = false;
    try {
      await mod.default();
    } catch (err) {
      threwRedirect = Boolean(err.isRedirect);
    }
    assert.strictEqual(threwRedirect, true);
    assert.strictEqual(calls.connectionCalled, true);
    assert.strictEqual(calls.redirectTarget, '/login?redirect=/admin/finance');
    assert.strictEqual(calls.fetchedFinanceData, false, 'Must never fetch financial data for unauthenticated users');
  });

  await runTest('Authenticated customer (non-admin) is redirected to /dashboard BEFORE fetching Stripe data', async () => {
    const { mod, calls } = await loadFinancePage({ user: { id: 'cust-1' }, role: 'customer' });
    let threwRedirect = false;
    try {
      await mod.default();
    } catch (err) {
      threwRedirect = Boolean(err.isRedirect);
    }
    assert.strictEqual(threwRedirect, true);
    assert.strictEqual(calls.connectionCalled, true);
    assert.strictEqual(calls.redirectTarget, '/dashboard');
    assert.strictEqual(calls.fetchedFinanceData, false, 'Must never fetch financial data for non-admin users');
  });

  await runTest('Authorized admin fetches live financial data after connection() and session verification', async () => {
    const { mod, calls } = await loadFinancePage({ user: { id: 'adm-1' }, role: 'admin' });
    const tree = await mod.default();
    assert(tree, 'Admin render should return JSX element');
    assert.strictEqual(calls.connectionCalled, true);
    assert.strictEqual(calls.redirectTarget, null);
    assert.strictEqual(calls.fetchedFinanceData, true);
  });

  await runTest('Hardcoded "Stripe Tax Not Configured" placeholder and disabled button are removed from src/app/admin/finance/page.js', async () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/app/admin/finance/page.js'), 'utf8');
    assert(!src.includes('Stripe Tax is not yet enabled for this account.'), 'Hardcoded Tax Not Configured placeholder must be removed');
    assert(!src.includes('Configure Tax Collection'), 'Disabled Tax placeholder button must be removed');
    assert(src.includes("export const dynamic = 'force-dynamic'"));
    assert(src.includes('export const revalidate = 0'));
    assert(src.includes('await connection()'));
    assert(src.includes('await requireAdminSession()'));
  });

  console.log(`\n📊 Summary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal suite error:', err);
  process.exit(1);
});
