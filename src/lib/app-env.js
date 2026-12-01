/**
 * Centralized, fail-closed application environment resolver.
 *
 * Safely distinguishes canonical production (`www.back2meglobal.com`) from local
 * development, preview, and dedicated Vercel staging projects (which may run with
 * `NODE_ENV=production` and `VERCEL_ENV=production`).
 *
 * Fail-closed guarantees:
 *   - Missing, invalid, or contradictory configuration NEVER silently enables
 *     production external side effects (Twilio voice, unrestricted emails,
 *     production analytics, or search indexing).
 *   - Canonical production (`www.back2meglobal.com`) continues operating normally
 *     without requiring immediate new environment variables on Vercel production.
 *
 * Uses literal `process.env.NEXT_PUBLIC_*` and `process.env.NODE_ENV` accesses when
 * no override object is passed so Next.js cleanly inlines values in Client Components.
 */

export const CANONICAL_PRODUCTION_ORIGIN = 'https://www.back2meglobal.com';

const CANONICAL_PROD_HOSTS = new Set(['www.back2meglobal.com', 'back2meglobal.com']);
const KNOWN_NON_PROD_ENVS = new Set(['development', 'staging', 'preview', 'test']);
const PRIVATE_OR_LOCAL_HOST_REGEX =
  /^(localhost|127\.0\.0\.1|0\.0\.0\.0|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/i;

function extractHostname(rawUrlOrHost) {
  const trimmed = String(rawUrlOrHost || '').trim();
  if (!trimmed) return { present: false, valid: true, host: null };
  try {
    const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const parsed = new URL(withProto);
    if (!parsed.hostname) return { present: true, valid: false, host: null };
    return { present: true, valid: true, host: parsed.hostname.toLowerCase() };
  } catch {
    return { present: true, valid: false, host: null };
  }
}

function isNonProductionHostname(host) {
  if (!host) return false;
  if (PRIVATE_OR_LOCAL_HOST_REGEX.test(host)) return true;
  if (host.endsWith('.vercel.app')) return true;
  if (host.includes('staging') || host.includes('localhost')) return true;
  return !CANONICAL_PROD_HOSTS.has(host);
}

export function resolveAppEnvironment(envOverride = null) {
  const nodeEnv = String(
    envOverride ? envOverride.NODE_ENV || '' : process.env.NODE_ENV || ''
  )
    .trim()
    .toLowerCase();

  const vercelEnv = String(
    envOverride
      ? envOverride.VERCEL_ENV || envOverride.NEXT_PUBLIC_VERCEL_ENV || ''
      : process.env.VERCEL_ENV || process.env.NEXT_PUBLIC_VERCEL_ENV || ''
  )
    .trim()
    .toLowerCase();

  const explicitAppEnv = String(
    envOverride
      ? envOverride.NEXT_PUBLIC_APP_ENV || envOverride.APP_ENV || ''
      : process.env.NEXT_PUBLIC_APP_ENV || process.env.APP_ENV || ''
  )
    .trim()
    .toLowerCase();

  const configuredAppUrl = String(
    envOverride ? envOverride.NEXT_PUBLIC_APP_URL || '' : process.env.NEXT_PUBLIC_APP_URL || ''
  )
    .trim()
    .replace(/\/+$/, '');

  const vercelProdUrl = String(
    envOverride
      ? envOverride.VERCEL_PROJECT_PRODUCTION_URL || envOverride.NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL || ''
      : process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.NEXT_PUBLIC_VERCEL_PROJECT_PRODUCTION_URL || ''
  ).trim();

  const parsedAppUrl = extractHostname(configuredAppUrl);
  const parsedVercelProd = extractHostname(vercelProdUrl);

  // 1. Explicit non-production or unknown/invalid NEXT_PUBLIC_APP_ENV -> fail closed
  if (explicitAppEnv) {
    if (KNOWN_NON_PROD_ENVS.has(explicitAppEnv)) {
      return {
        environment: explicitAppEnv,
        isProduction: false,
        isStaging: explicitAppEnv === 'staging',
        isDevelopment: explicitAppEnv === 'development' || explicitAppEnv === 'test',
        configuredAppUrl,
        reason: `explicit_app_env_${explicitAppEnv}`,
      };
    }
    if (explicitAppEnv !== 'production') {
      return {
        environment: 'non-production',
        isProduction: false,
        isStaging: false,
        isDevelopment: false,
        configuredAppUrl,
        reason: 'invalid_app_env_value',
      };
    }
  }

  // 2. Non-production NODE_ENV or Vercel Preview/Development -> fail closed
  if (nodeEnv !== 'production') {
    return {
      environment: nodeEnv || 'development',
      isProduction: false,
      isStaging: false,
      isDevelopment: true,
      configuredAppUrl,
      reason: 'non_production_node_env',
    };
  }

  if (vercelEnv === 'development' || vercelEnv === 'preview') {
    return {
      environment: vercelEnv,
      isProduction: false,
      isStaging: vercelEnv === 'preview',
      isDevelopment: vercelEnv === 'development',
      configuredAppUrl,
      reason: `vercel_env_${vercelEnv}`,
    };
  }

  // 3. Invalid or non-production URL / Vercel project production host -> fail closed
  //    (Also catches contradictory configs like NEXT_PUBLIC_APP_ENV=production + staging URL)
  if (parsedAppUrl.present && !parsedAppUrl.valid) {
    return {
      environment: 'non-production',
      isProduction: false,
      isStaging: false,
      isDevelopment: false,
      configuredAppUrl,
      reason: 'invalid_app_url',
    };
  }

  if (parsedAppUrl.host && isNonProductionHostname(parsedAppUrl.host)) {
    const isLocal = PRIVATE_OR_LOCAL_HOST_REGEX.test(parsedAppUrl.host);
    return {
      environment: isLocal ? 'development' : 'staging',
      isProduction: false,
      isStaging: !isLocal,
      isDevelopment: isLocal,
      configuredAppUrl,
      reason: isLocal ? 'local_or_private_host' : 'non_production_app_url',
    };
  }

  if (parsedVercelProd.host && isNonProductionHostname(parsedVercelProd.host)) {
    return {
      environment: 'staging',
      isProduction: false,
      isStaging: true,
      isDevelopment: false,
      configuredAppUrl,
      reason: 'non_production_vercel_project_host',
    };
  }

  // 4. Positive production confirmation required (fail closed when all markers are missing)
  const hasCanonicalAppHost = Boolean(parsedAppUrl.host && CANONICAL_PROD_HOSTS.has(parsedAppUrl.host));
  const hasCanonicalVercelHost = Boolean(
    parsedVercelProd.host && CANONICAL_PROD_HOSTS.has(parsedVercelProd.host)
  );
  const hasExplicitProdEnv = explicitAppEnv === 'production';

  if (hasCanonicalAppHost || hasCanonicalVercelHost || hasExplicitProdEnv) {
    return {
      environment: 'production',
      isProduction: true,
      isStaging: false,
      isDevelopment: false,
      configuredAppUrl,
      reason: null,
    };
  }

  return {
    environment: 'non-production',
    isProduction: false,
    isStaging: false,
    isDevelopment: false,
    configuredAppUrl,
    reason: 'missing_production_identity',
  };
}

export function isCanonicalProductionEnv(envOverride = null) {
  return resolveAppEnvironment(envOverride).isProduction;
}
