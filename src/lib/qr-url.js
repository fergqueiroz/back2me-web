/**
 * Environment-aware QR code scan URL builder.
 *
 * - In local development, preview, or staging (including dedicated Vercel staging
 *   projects running with NODE_ENV=production and VERCEL_ENV=production), newly
 *   generated QR codes use the configured `NEXT_PUBLIC_APP_URL` (defaulting to
 *   `http://localhost:3000`).
 * - In canonical production, newly generated QR codes always use
 *   `https://www.back2meglobal.com`.
 */

import { CANONICAL_PRODUCTION_ORIGIN, resolveAppEnvironment } from './app-env.js';

export const CANONICAL_PRODUCTION_QR_BASE_URL = CANONICAL_PRODUCTION_ORIGIN;

export function getQrScanBaseUrl(envOverride = null) {
  const resolved = resolveAppEnvironment(envOverride);

  if (resolved.isProduction) {
    return CANONICAL_PRODUCTION_QR_BASE_URL;
  }

  const configured = resolved.configuredAppUrl;
  if (configured && /^https?:\/\//i.test(configured)) {
    try {
      const parsed = new URL(configured);
      // Never accidentally emit canonical production origin from a non-production env
      if (parsed.hostname.toLowerCase() !== 'www.back2meglobal.com' && parsed.hostname.toLowerCase() !== 'back2meglobal.com') {
        return configured;
      }
    } catch {
      // Fall through to safe local fallback
    }
  }

  return 'http://localhost:3000';
}

export function buildQrScanUrl(qrCode, envOverride = null) {
  const cleanCode = String(qrCode || '').trim();
  const baseUrl = getQrScanBaseUrl(envOverride);
  return `${baseUrl}/scan/${encodeURIComponent(cleanCode)}`;
}
