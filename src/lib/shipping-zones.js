// Exact preserved shipping zone pricing and timings
export const shippingZones = {
  domestic_eua: { name: "Domestic EUA", standard: 5.90, express: 21.90, std_time: "3-5 days", exp_time: "1-2 days", free_eligible: true },
  canada: { name: "Canada", standard: 15.00, express: 44.90, std_time: "7-14 days", exp_time: "3-5 days", free_eligible: false },
  mexico: { name: "Mexico", standard: 15.00, express: 47.90, std_time: "10-21 days", exp_time: "5-7 days", free_eligible: false },
  europe: { name: "Europe", standard: 20.00, express: 64.90, std_time: "10-21 days", exp_time: "3-5 days", free_eligible: false },
  south_america: { name: "South America", standard: 20.00, express: 74.90, std_time: "15-30 days", exp_time: "5-7 days", free_eligible: false },
  oceania: { name: "Oceania", standard: 22.00, express: 84.90, std_time: "15-30 days", exp_time: "7-10 days", free_eligible: false },
  africa_asia: { name: "Africa / Asia", standard: 25.00, express: 94.90, std_time: "15-30 days", exp_time: "7-10 days", free_eligible: false },
};

// ISO 3166-1 alpha-2 Countries mapped to shipping zones
export const COUNTRIES = [
  // North America
  { code: "US", name: "United States", zone: "domestic_eua" },
  { code: "CA", name: "Canada", zone: "canada" },
  { code: "MX", name: "Mexico", zone: "mexico" },

  // Europe
  { code: "GB", name: "United Kingdom", zone: "europe" },
  { code: "DE", name: "Germany", zone: "europe" },
  { code: "FR", name: "France", zone: "europe" },
  { code: "IT", name: "Italy", zone: "europe" },
  { code: "ES", name: "Spain", zone: "europe" },
  { code: "NL", name: "Netherlands", zone: "europe" },
  { code: "IE", name: "Ireland", zone: "europe" },
  { code: "PT", name: "Portugal", zone: "europe" },
  { code: "BE", name: "Belgium", zone: "europe" },
  { code: "CH", name: "Switzerland", zone: "europe" },
  { code: "AT", name: "Austria", zone: "europe" },
  { code: "SE", name: "Sweden", zone: "europe" },
  { code: "NO", name: "Norway", zone: "europe" },
  { code: "DK", name: "Denmark", zone: "europe" },
  { code: "FI", name: "Finland", zone: "europe" },
  { code: "PL", name: "Poland", zone: "europe" },
  { code: "GR", name: "Greece", zone: "europe" },

  // South America
  { code: "BR", name: "Brazil", zone: "south_america" },
  { code: "AR", name: "Argentina", zone: "south_america" },
  { code: "CL", name: "Chile", zone: "south_america" },
  { code: "CO", name: "Colombia", zone: "south_america" },
  { code: "PE", name: "Peru", zone: "south_america" },
  { code: "UY", name: "Uruguay", zone: "south_america" },

  // Oceania
  { code: "AU", name: "Australia", zone: "oceania" },
  { code: "NZ", name: "New Zealand", zone: "oceania" },

  // Africa / Asia
  { code: "JP", name: "Japan", zone: "africa_asia" },
  { code: "SG", name: "Singapore", zone: "africa_asia" },
  { code: "KR", name: "South Korea", zone: "africa_asia" },
  { code: "AE", name: "United Arab Emirates", zone: "africa_asia" },
  { code: "IL", name: "Israel", zone: "africa_asia" },
  { code: "ZA", name: "South Africa", zone: "africa_asia" },
  { code: "IN", name: "India", zone: "africa_asia" },
  { code: "HK", name: "Hong Kong", zone: "africa_asia" },
  { code: "TW", name: "Taiwan", zone: "africa_asia" },
  { code: "TH", name: "Thailand", zone: "africa_asia" },
  { code: "MY", name: "Malaysia", zone: "africa_asia" },
  { code: "PH", name: "Philippines", zone: "africa_asia" },
  { code: "SA", name: "Saudi Arabia", zone: "africa_asia" },
];

export const US_STATES = [
  { code: "AL", name: "Alabama" }, { code: "AK", name: "Alaska" }, { code: "AZ", name: "Arizona" },
  { code: "AR", name: "Arkansas" }, { code: "CA", name: "California" }, { code: "CO", name: "Colorado" },
  { code: "CT", name: "Connecticut" }, { code: "DE", name: "Delaware" }, { code: "DC", name: "District of Columbia" },
  { code: "FL", name: "Florida" }, { code: "GA", name: "Georgia" }, { code: "HI", name: "Hawaii" },
  { code: "ID", name: "Idaho" }, { code: "IL", name: "Illinois" }, { code: "IN", name: "Indiana" },
  { code: "IA", name: "Iowa" }, { code: "KS", name: "Kansas" }, { code: "KY", name: "Kentucky" },
  { code: "LA", name: "Louisiana" }, { code: "ME", name: "Maine" }, { code: "MD", name: "Maryland" },
  { code: "MA", name: "Massachusetts" }, { code: "MI", name: "Michigan" }, { code: "MN", name: "Minnesota" },
  { code: "MS", name: "Mississippi" }, { code: "MO", name: "Missouri" }, { code: "MT", name: "Montana" },
  { code: "NE", name: "Nebraska" }, { code: "NV", name: "Nevada" }, { code: "NH", name: "New Hampshire" },
  { code: "NJ", name: "New Jersey" }, { code: "NM", name: "New Mexico" }, { code: "NY", name: "New York" },
  { code: "NC", name: "North Carolina" }, { code: "ND", name: "North Dakota" }, { code: "OH", name: "Ohio" },
  { code: "OK", name: "Oklahoma" }, { code: "OR", name: "Oregon" }, { code: "PA", name: "Pennsylvania" },
  { code: "RI", name: "Rhode Island" }, { code: "SC", name: "South Carolina" }, { code: "SD", name: "South Dakota" },
  { code: "TN", name: "Tennessee" }, { code: "TX", name: "Texas" }, { code: "UT", name: "Utah" },
  { code: "VT", name: "Vermont" }, { code: "VA", name: "Virginia" }, { code: "WA", name: "Washington" },
  { code: "WV", name: "West Virginia" }, { code: "WI", name: "Wisconsin" }, { code: "WY", name: "Wyoming" }
];

export const CA_PROVINCES = [
  { code: "AB", name: "Alberta" }, { code: "BC", name: "British Columbia" }, { code: "MB", name: "Manitoba" },
  { code: "NB", name: "New Brunswick" }, { code: "NL", name: "Newfoundland and Labrador" }, { code: "NS", name: "Nova Scotia" },
  { code: "NT", name: "Northwest Territories" }, { code: "NU", name: "Nunavut" }, { code: "ON", name: "Ontario" },
  { code: "PE", name: "Prince Edward Island" }, { code: "QC", name: "Quebec" }, { code: "SK", name: "Saskatchewan" },
  { code: "YT", name: "Yukon" }
];

export function validateAddress(addr) {
  const errors = {};
  if (!addr.name || addr.name.trim().length < 2) {
    errors.name = "Full name is required";
  }
  if (!addr.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr.email.trim())) {
    errors.email = "Valid email is required";
  }
  if (!addr.street || addr.street.trim().length < 4) {
    errors.street = "Street address is required";
  }
  if (!addr.city || addr.city.trim().length < 2) {
    errors.city = "City is required";
  }
  if (!addr.country) {
    errors.country = "Country is required";
  }
  if (!addr.state || addr.state.trim().length < 2) {
    errors.state = addr.country === "US" ? "Please select a US state" : "State / Province is required";
  }
  if (!addr.zip || addr.zip.trim().length < 2) {
    errors.zip = "Postal code is required";
  } else if (addr.country === "US" && !/^\d{5}(-\d{4})?$/.test(addr.zip.trim())) {
    errors.zip = "US ZIP must be 5 digits (e.g. 20152)";
  } else if (addr.country === "CA" && !/^[A-Za-z]\d[A-Za-z][ -]?\d[A-Za-z]\d$/.test(addr.zip.trim())) {
    errors.zip = "Canadian Postal Code format: A1A 1A1";
  }

  const isValid = Object.keys(errors).length === 0;
  return { isValid, errors };
}

/**
 * Authoritative shipping rate calculation shared by frontend previews and backend checkout APIs.
 * Preserves all established Back2Me shipping zones, rates, and US free standard shipping (>= $15.00).
 */
export function calculateShippingRate({ country = "US", method = "standard", hardwareSubtotalCents = 0 } = {}) {
  const countryCode = String(country || "US").trim().toUpperCase();
  const countryObj = COUNTRIES.find(c => c.code === countryCode);
  const zoneKey = countryObj ? countryObj.zone : (countryCode === "US" ? "domestic_eua" : "africa_asia");
  const zone = shippingZones[zoneKey] || shippingZones.domestic_eua;

  const isExpress = String(method || "").toLowerCase().includes("express");
  const methodKey = isExpress ? "express" : "standard";
  const methodName = isExpress ? "Priority Express" : "Standard Economy";
  const days = isExpress ? zone.exp_time : zone.std_time;

  const safeHardwareCents = Math.max(0, Math.round(Number(hardwareSubtotalCents) || 0));
  if (safeHardwareCents === 0) {
    return {
      zoneKey,
      zoneName: zone.name,
      methodKey,
      methodName,
      days,
      shippingCents: 0,
      shippingDollars: 0,
      isFree: false,
    };
  }

  const isFree = methodKey === "standard" && Boolean(zone.free_eligible) && safeHardwareCents >= 1500;
  const shippingCents = isFree
    ? 0
    : Math.round((isExpress ? zone.express : zone.standard) * 100);

  return {
    zoneKey,
    zoneName: zone.name,
    methodKey,
    methodName,
    days,
    shippingCents,
    shippingDollars: Number((shippingCents / 100).toFixed(2)),
    isFree,
  };
}
