/**
 * Centralized fail-closed safeguard for all Twilio masked voice operations
 * (Voice SDK access tokens and masked outbound voice call routing).
 *
 * Blocks real Twilio voice operations in local development, preview, staging
 * (including dedicated Vercel staging projects where NODE_ENV=production and
 * VERCEL_ENV=production), invalid/contradictory environment configurations,
 * or whenever TWILIO_VOICE_DISABLED === 'true'.
 *
 * Canonical production (`www.back2meglobal.com`) remains completely unchanged.
 */

import { resolveAppEnvironment } from './app-env.js';

export function evaluateTwilioGuard(env = process.env) {
  const voiceExplicitlyDisabled =
    String(env?.TWILIO_VOICE_DISABLED || '').trim().toLowerCase() === 'true';

  if (voiceExplicitlyDisabled) {
    return {
      allowed: false,
      blocked: true,
      environment: 'disabled',
      reason: 'Twilio masked voice operations are explicitly disabled by configuration.',
    };
  }

  const resolved = resolveAppEnvironment(env);

  if (!resolved.isProduction) {
    return {
      allowed: false,
      blocked: true,
      environment: resolved.environment,
      reason: `Twilio masked voice operations are disabled in the ${resolved.environment} environment to prevent real calls or production webhook routing.`,
    };
  }

  return {
    allowed: true,
    blocked: false,
    environment: 'production',
    reason: null,
  };
}
