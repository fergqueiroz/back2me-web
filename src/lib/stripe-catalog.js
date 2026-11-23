// Reusable Stripe catalog product and price IDs created in Phase 1
export const REUSABLE_PRICES = {
  starter: {
    name: "Back2Me Starter Kit — 3 Items",
    productId: "prod_VQsOxbC7gZIKDp",
    month: { priceId: "price_1UeAB4Aos5lVR1lRIcjoKwPk", amount: 490, lookupKey: "b2m_starter_monthly" },
    year:  { priceId: "price_1UeAB4Aos5lVR1lRhSpvETYe", amount: 4900, lookupKey: "b2m_starter_yearly" },
    limit: 3,
  },
  plus: {
    name: "Back2Me Combo Plus — 6 Items",
    productId: "prod_VfVBg2vtnI2Fph",
    month: { priceId: "price_1UeAB5Aos5lVR1lRw7B2SWwy", amount: 690, lookupKey: "b2m_plus_monthly" },
    year:  { priceId: "price_1UeAB5Aos5lVR1lR54bOuyKO", amount: 6900, lookupKey: "b2m_plus_yearly" },
    limit: 6,
  },
  elite: {
    name: "Back2Me Elite 12 — 12 Items",
    productId: "prod_VfVB9671mAZ2qL",
    month: { priceId: "price_1UeAB5Aos5lVR1lRTcXWS5tU", amount: 990, lookupKey: "b2m_elite_monthly" },
    year:  { priceId: "price_1UeAB6Aos5lVR1lRtQgmjFWR", amount: 9900, lookupKey: "b2m_elite_yearly" },
    limit: 12,
  },
  extra_items: {
    name: "Back2Me Extra Item Protection",
    productId: "prod_VfVBJHAJEi999G",
    month: { priceId: "price_1UeAB6Aos5lVR1lRyEXRZclz", amount: 100, lookupKey: "b2m_extra_items_monthly" },
    year:  { priceId: "price_1UeAB6Aos5lVR1lRnme8mIJY", amount: 1000, lookupKey: "b2m_extra_items_yearly" },
    limit: null,
  },
};

export const TAX_CODES = {
  hardware: "txcd_99999999",
  shipping: "txcd_92010001",
  subscription: "txcd_10103000",
  mail_it_back: "txcd_00000000",
};
