// Environment-aware Stripe catalog configuration separating Sandbox (test) and Live modes.
// - Preserves all existing products, prices, billing intervals, plan capacities, and extra-item pricing.
// - Sandbox mode retains the existing verified Stripe Sandbox catalog IDs by default.
// - Live mode strictly requires explicit STRIPE_LIVE_* environment variables and NEVER falls back
//   to Sandbox IDs (fail-closed to prevent cross-mode checkout or capacity reconciliation errors).

const BASE_CATALOG_SPECS = Object.freeze({
  starter: Object.freeze({
    name: "Back2Me Starter Kit — 3 Items",
    limit: 3,
    month: Object.freeze({ amount: 490, lookupKey: "b2m_starter_monthly" }),
    year: Object.freeze({ amount: 4900, lookupKey: "b2m_starter_yearly" }),
  }),
  plus: Object.freeze({
    name: "Back2Me Combo Plus — 6 Items",
    limit: 6,
    month: Object.freeze({ amount: 690, lookupKey: "b2m_plus_monthly" }),
    year: Object.freeze({ amount: 6900, lookupKey: "b2m_plus_yearly" }),
  }),
  elite: Object.freeze({
    name: "Back2Me Elite 12 — 12 Items",
    limit: 12,
    month: Object.freeze({ amount: 990, lookupKey: "b2m_elite_monthly" }),
    year: Object.freeze({ amount: 9900, lookupKey: "b2m_elite_yearly" }),
  }),
  extra_items: Object.freeze({
    name: "Back2Me Extra Item Protection",
    limit: null,
    month: Object.freeze({ amount: 100, lookupKey: "b2m_extra_items_monthly" }),
    year: Object.freeze({ amount: 1000, lookupKey: "b2m_extra_items_yearly" }),
  }),
});

export const SANDBOX_REUSABLE_PRICES = Object.freeze({
  starter: Object.freeze({
    name: BASE_CATALOG_SPECS.starter.name,
    productId: "prod_VQsOxbC7gZIKDp",
    month: Object.freeze({
      priceId: "price_1UeAB4Aos5lVR1lRIcjoKwPk",
      amount: BASE_CATALOG_SPECS.starter.month.amount,
      lookupKey: BASE_CATALOG_SPECS.starter.month.lookupKey,
    }),
    year: Object.freeze({
      priceId: "price_1UeAB4Aos5lVR1lRhSpvETYe",
      amount: BASE_CATALOG_SPECS.starter.year.amount,
      lookupKey: BASE_CATALOG_SPECS.starter.year.lookupKey,
    }),
    limit: BASE_CATALOG_SPECS.starter.limit,
  }),
  plus: Object.freeze({
    name: BASE_CATALOG_SPECS.plus.name,
    productId: "prod_VfVBg2vtnI2Fph",
    month: Object.freeze({
      priceId: "price_1UeAB5Aos5lVR1lRw7B2SWwy",
      amount: BASE_CATALOG_SPECS.plus.month.amount,
      lookupKey: BASE_CATALOG_SPECS.plus.month.lookupKey,
    }),
    year: Object.freeze({
      priceId: "price_1UeAB5Aos5lVR1lR54bOuyKO",
      amount: BASE_CATALOG_SPECS.plus.year.amount,
      lookupKey: BASE_CATALOG_SPECS.plus.year.lookupKey,
    }),
    limit: BASE_CATALOG_SPECS.plus.limit,
  }),
  elite: Object.freeze({
    name: BASE_CATALOG_SPECS.elite.name,
    productId: "prod_VfVB9671mAZ2qL",
    month: Object.freeze({
      priceId: "price_1UeAB5Aos5lVR1lRTcXWS5tU",
      amount: BASE_CATALOG_SPECS.elite.month.amount,
      lookupKey: BASE_CATALOG_SPECS.elite.month.lookupKey,
    }),
    year: Object.freeze({
      priceId: "price_1UeAB6Aos5lVR1lRtQgmjFWR",
      amount: BASE_CATALOG_SPECS.elite.year.amount,
      lookupKey: BASE_CATALOG_SPECS.elite.year.lookupKey,
    }),
    limit: BASE_CATALOG_SPECS.elite.limit,
  }),
  extra_items: Object.freeze({
    name: BASE_CATALOG_SPECS.extra_items.name,
    productId: "prod_VfVBJHAJEi999G",
    month: Object.freeze({
      priceId: "price_1UeAB6Aos5lVR1lRyEXRZclz",
      amount: BASE_CATALOG_SPECS.extra_items.month.amount,
      lookupKey: BASE_CATALOG_SPECS.extra_items.month.lookupKey,
    }),
    year: Object.freeze({
      priceId: "price_1UeAB6Aos5lVR1lRnme8mIJY",
      amount: BASE_CATALOG_SPECS.extra_items.year.amount,
      lookupKey: BASE_CATALOG_SPECS.extra_items.year.lookupKey,
    }),
    limit: BASE_CATALOG_SPECS.extra_items.limit,
  }),
});

export const STRIPE_LIVE_CATALOG_ENV_VARS = Object.freeze({
  starter: Object.freeze({
    productId: "STRIPE_LIVE_PRODUCT_STARTER",
    monthPriceId: "STRIPE_LIVE_PRICE_STARTER_MONTHLY",
    yearPriceId: "STRIPE_LIVE_PRICE_STARTER_YEARLY",
  }),
  plus: Object.freeze({
    productId: "STRIPE_LIVE_PRODUCT_PLUS",
    monthPriceId: "STRIPE_LIVE_PRICE_PLUS_MONTHLY",
    yearPriceId: "STRIPE_LIVE_PRICE_PLUS_YEARLY",
  }),
  elite: Object.freeze({
    productId: "STRIPE_LIVE_PRODUCT_ELITE",
    monthPriceId: "STRIPE_LIVE_PRICE_ELITE_MONTHLY",
    yearPriceId: "STRIPE_LIVE_PRICE_ELITE_YEARLY",
  }),
  extra_items: Object.freeze({
    productId: "STRIPE_LIVE_PRODUCT_EXTRA_ITEMS",
    monthPriceId: "STRIPE_LIVE_PRICE_EXTRA_ITEMS_MONTHLY",
    yearPriceId: "STRIPE_LIVE_PRICE_EXTRA_ITEMS_YEARLY",
  }),
});

const STRIPE_PRODUCT_ID_REGEX = /^prod_[A-Za-z0-9]+$/;
const STRIPE_PRICE_ID_REGEX = /^price_[A-Za-z0-9]+$/;

// Stripe's "Copy to live mode" legitimately preserves prod_* Product IDs while
// generating distinct price_* Price IDs. Collision detection therefore applies
// strictly to Sandbox Price IDs so copied Live Product IDs are accepted while
// accidental Sandbox Price ID reuse in Live mode remains blocked.
const SANDBOX_PRICE_ID_SET = new Set(
  Object.values(SANDBOX_REUSABLE_PRICES).flatMap((entry) => [
    entry.month.priceId,
    entry.year.priceId,
  ])
);

function readTrimmedEnv(env, key) {
  const raw = env?.[key];
  if (typeof raw !== "string") return "";
  return raw.trim();
}

/**
 * Determines the active Stripe operating mode from configured credentials.
 * - Returns `'live'` when a live Stripe secret/restricted/publishable key is configured.
 * - Returns `'sandbox'` for test keys or local/offline environments without live credentials.
 */
export function getStripeMode(env = process.env) {
  const secretKey = readTrimmedEnv(env, "STRIPE_SECRET_KEY");
  if (secretKey.startsWith("sk_live_") || secretKey.startsWith("rk_live_")) {
    return "live";
  }
  if (secretKey.startsWith("sk_test_") || secretKey.startsWith("rk_test_")) {
    return "sandbox";
  }

  const publishableKey = readTrimmedEnv(env, "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY");
  if (publishableKey.startsWith("pk_live_")) {
    return "live";
  }

  return "sandbox";
}

export function isStripeLiveMode(env = process.env) {
  return getStripeMode(env) === "live";
}

function buildLiveCatalog(env = process.env) {
  const catalog = {};

  for (const tierKey of Object.keys(BASE_CATALOG_SPECS)) {
    const spec = BASE_CATALOG_SPECS[tierKey];
    const envKeys = STRIPE_LIVE_CATALOG_ENV_VARS[tierKey];
    const productId = readTrimmedEnv(env, envKeys.productId) || null;
    const monthPriceId = readTrimmedEnv(env, envKeys.monthPriceId) || null;
    const yearPriceId = readTrimmedEnv(env, envKeys.yearPriceId) || null;

    catalog[tierKey] = {
      name: spec.name,
      productId,
      month: {
        priceId: monthPriceId,
        amount: spec.month.amount,
        lookupKey: spec.month.lookupKey,
      },
      year: {
        priceId: yearPriceId,
        amount: spec.year.amount,
        lookupKey: spec.year.lookupKey,
      },
      limit: spec.limit,
    };
  }

  return catalog;
}

/**
 * Returns the active Stripe catalog for the current environment (`sandbox` or `live`).
 * Live mode reads strictly from STRIPE_LIVE_* environment variables and never falls back to Sandbox IDs.
 */
export function getStripeCatalog(env = process.env) {
  if (isStripeLiveMode(env)) {
    return buildLiveCatalog(env);
  }
  return SANDBOX_REUSABLE_PRICES;
}

/**
 * Validates that all required Stripe product and price IDs for the active mode are
 * configured, well-formed, and (in live mode) that no Live Price ID collides with
 * any Sandbox Price ID. Copied Live Product IDs that match Sandbox Product IDs are
 * permitted because Stripe preserves Product IDs when copying products to Live mode.
 * Returns only env var / catalog field names (never secret values).
 */
export function validateStripeCatalogConfig(env = process.env) {
  const mode = getStripeMode(env);
  const catalog = getStripeCatalog(env);
  const missing = [];
  const invalid = [];
  const sandboxCollision = [];

  for (const tierKey of Object.keys(BASE_CATALOG_SPECS)) {
    const entry = catalog[tierKey];
    const envKeys = STRIPE_LIVE_CATALOG_ENV_VARS[tierKey];

    const checks = [
      {
        kind: "product",
        label: mode === "live" ? envKeys.productId : `${tierKey}.productId`,
        value: entry?.productId,
        regex: STRIPE_PRODUCT_ID_REGEX,
      },
      {
        kind: "price",
        label: mode === "live" ? envKeys.monthPriceId : `${tierKey}.month.priceId`,
        value: entry?.month?.priceId,
        regex: STRIPE_PRICE_ID_REGEX,
      },
      {
        kind: "price",
        label: mode === "live" ? envKeys.yearPriceId : `${tierKey}.year.priceId`,
        value: entry?.year?.priceId,
        regex: STRIPE_PRICE_ID_REGEX,
      },
    ];

    for (const check of checks) {
      if (!check.value) {
        missing.push(check.label);
      } else if (!check.regex.test(check.value)) {
        invalid.push(check.label);
      } else if (mode === "live" && check.kind === "price" && SANDBOX_PRICE_ID_SET.has(check.value)) {
        sandboxCollision.push(check.label);
      }
    }
  }

  return {
    valid: missing.length === 0 && invalid.length === 0 && sandboxCollision.length === 0,
    mode,
    missing,
    invalid,
    sandboxCollision,
  };
}

// Backward-compatible dynamic catalog export that resolves against the active Stripe mode at read time.
export const REUSABLE_PRICES = new Proxy(
  {},
  {
    get(_target, prop) {
      return getStripeCatalog()[prop];
    },
    has(_target, prop) {
      return prop in getStripeCatalog();
    },
    ownKeys() {
      return Reflect.ownKeys(getStripeCatalog());
    },
    getOwnPropertyDescriptor(_target, prop) {
      const catalog = getStripeCatalog();
      if (!(prop in catalog)) return undefined;
      return {
        enumerable: true,
        configurable: true,
        value: catalog[prop],
      };
    },
  }
);

export const TAX_CODES = {
  hardware: "txcd_99999999",
  shipping: "txcd_92010001",
  subscription: "txcd_10103000",
  mail_it_back: "txcd_00000000",
};
