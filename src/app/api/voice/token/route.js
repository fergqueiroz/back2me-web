import twilio from 'twilio';
import { cookies } from 'next/headers';
import { createAdminClient } from '@/lib/supabase/server';
import {
  FINDER_COOKIE_NAME,
  isUuid,
  verifyFinderSession,
  isFinderAuthorizedForTag,
} from '@/lib/finder-session';
import { getClientIp } from '@/lib/rate-limit';
import {
  evaluateTwilioGuard,
  isDestinationPhoneAllowedByGuard,
  normalizeE164Phone,
  validateTwilioVoiceEnv,
} from '@/lib/twilio-guard';
import {
  VOICE_LIMITS,
  checkSharedVoiceRateLimit,
  signVoiceCallAuthToken,
} from '@/lib/voice-security';

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

function jsonNoStore(payload, status, extraHeaders = {}) {
  return Response.json(payload, {
    status,
    headers: { ...NO_STORE_HEADERS, ...extraHeaders },
  });
}

export async function POST(req) {
  try {
    const twilioGuard = evaluateTwilioGuard();
    if (twilioGuard.blocked) {
      return Response.json(
        {
          error: 'Masked voice calls are currently unavailable in this environment.',
          blocked: true,
          voiceDisabledInDev: true,
        },
        { status: 503, headers: NO_STORE_HEADERS }
      );
    }

    const twilioEnv = validateTwilioVoiceEnv(process.env, { requireApiKey: true });
    if (!twilioEnv.valid) {
      console.error('[voice/token] Twilio voice configuration incomplete:', {
        missing: twilioEnv.missing,
        invalid: twilioEnv.invalid,
      });
      return jsonNoStore(
        { error: 'Masked voice calling is temporarily unavailable. Please use the website chat.' },
        503
      );
    }

    const body = await req.json().catch(() => ({}));
    const tagId = typeof body?.tagId === 'string' ? body.tagId.trim() : '';

    if (!isUuid(tagId)) {
      return jsonNoStore({ error: 'Valid tagId is required.' }, 400);
    }

    const adminSupabase = createAdminClient();
    const ip = getClientIp(req.headers);

    // Shared PostgreSQL rate limit (fail-closed in staging/production):
    // max 5 voice token requests per IP + tag per 10 minutes.
    const rl = await checkSharedVoiceRateLimit(`${ip}:${tagId}`, {
      supabase: adminSupabase,
      bucket: 'voice-token-ip-tag',
      limit: VOICE_LIMITS.TOKEN_RATE_LIMIT,
      windowSeconds: VOICE_LIMITS.TOKEN_RATE_WINDOW_SECONDS,
    });
    if (!rl.allowed) {
      const isUnavailable = rl.reason === 'rate_limit_service_unavailable';
      return jsonNoStore(
        {
          error: isUnavailable
            ? 'Voice calling is temporarily unavailable. Please try again in a moment.'
            : 'Too many call requests. Please wait before trying again.',
        },
        isUnavailable ? 503 : 429,
        { 'Retry-After': String(rl.retryAfterSeconds || 30) }
      );
    }

    // Verify cryptographically signed Finder session cookie for this specific tag
    const cookieStore = await cookies();
    const finderToken = cookieStore.get(FINDER_COOKIE_NAME)?.value;
    const finderSession = verifyFinderSession(finderToken);

    if (!finderSession || !isFinderAuthorizedForTag(finderSession, tagId)) {
      return jsonNoStore(
        { error: 'Unauthorized voice session. Please re-scan the tag.' },
        401
      );
    }

    // Distinguish transient database lookup failures (503) from missing tags (404)
    let tag = null;
    let tagErr = null;
    try {
      const res = await adminSupabase
        .from('tags')
        .select('id, user_id, phone, status')
        .eq('id', tagId)
        .maybeSingle();
      tag = res?.data ?? null;
      tagErr = res?.error ?? null;
    } catch (err) {
      tagErr = err;
    }

    if (tagErr) {
      console.error('[voice/token] Tag lookup failed:', tagErr?.message || tagErr);
      return jsonNoStore(
        { error: 'Unable to verify this tag right now. Please try again in a moment.' },
        503,
        { 'Retry-After': '15' }
      );
    }

    if (!tag) {
      return jsonNoStore({ error: 'Tag not found.' }, 404);
    }

    if (tag.status !== 'active') {
      return jsonNoStore(
        { error: 'Calling is disabled because this tag is no longer active.' },
        403
      );
    }

    // Block calls if owner already closed the conversation with this Finder (fail closed on DB error)
    let closedSession = null;
    let sessionErr = null;
    try {
      const res = await adminSupabase
        .from('chat_sessions')
        .select('id, status')
        .eq('tag_id', tagId)
        .eq('finder_session_id', finderSession.sid)
        .eq('status', 'closed')
        .maybeSingle();
      closedSession = res?.data ?? null;
      sessionErr = res?.error ?? null;
    } catch (err) {
      sessionErr = err;
    }

    if (sessionErr) {
      console.error('[voice/token] Chat session check failed:', sessionErr?.message || sessionErr);
      return jsonNoStore(
        { error: 'Unable to verify your conversation right now. Please try again in a moment.' },
        503,
        { 'Retry-After': '15' }
      );
    }

    if (closedSession) {
      return jsonNoStore(
        { error: 'This conversation has been closed by the owner.' },
        403
      );
    }

    // Resolve and validate owner phone strictly server-side (never returned to client)
    let rawDestinationPhone = tag.phone;
    if (!rawDestinationPhone && tag.user_id) {
      let profile = null;
      let profErr = null;
      try {
        const res = await adminSupabase
          .from('profiles')
          .select('phone')
          .eq('id', tag.user_id)
          .maybeSingle();
        profile = res?.data ?? null;
        profErr = res?.error ?? null;
      } catch (err) {
        profErr = err;
      }

      if (profErr) {
        console.error('[voice/token] Owner profile lookup failed:', profErr?.message || profErr);
        return jsonNoStore(
          { error: 'Unable to initialize the voice call right now. Please try again in a moment.' },
          503,
          { 'Retry-After': '15' }
        );
      }

      rawDestinationPhone = profile?.phone || null;
    }

    const normalizedDestinationPhone = normalizeE164Phone(rawDestinationPhone);
    if (!normalizedDestinationPhone) {
      return jsonNoStore(
        {
          error:
            'The owner of this item has not registered a valid contact number. Please use the website chat.',
        },
        422
      );
    }

    // Enforce staging destination phone allowlist (NEVER applies to canonical production)
    if (
      twilioGuard.mode === 'staging_allowlist' &&
      !isDestinationPhoneAllowedByGuard(twilioGuard, normalizedDestinationPhone)
    ) {
      return jsonNoStore(
        {
          error: 'Masked voice calls in staging are restricted to authorized test phone numbers.',
          blocked: true,
          stagingAllowlistBlocked: true,
        },
        403
      );
    }

    // Bind Twilio caller identity strictly to the server-verified Finder session ID
    const identity = finderSession.sid;

    // Mint short-lived HMAC call authorization bound to (sid, tagId), max 120s
    const callAuth = signVoiceCallAuthToken({
      sid: identity,
      tagId,
      ttlSeconds: VOICE_LIMITS.CALL_AUTH_MAX_TTL_SECONDS,
    });

    const AccessToken = twilio.jwt.AccessToken;
    const VoiceGrant = AccessToken.VoiceGrant;

    const voiceGrant = new VoiceGrant({
      outgoingApplicationSid: twilioEnv.config.twimlAppSid,
      incomingAllow: false,
    });

    const token = new AccessToken(
      twilioEnv.config.accountSid,
      twilioEnv.config.apiKey,
      twilioEnv.config.apiSecret,
      { identity, ttl: VOICE_LIMITS.VOICE_JWT_TTL_SECONDS }
    );

    token.addGrant(voiceGrant);

    return jsonNoStore(
      {
        token: token.toJwt(),
        callAuth: callAuth.token,
        identity,
      },
      200
    );
  } catch (err) {
    console.error('[voice/token] Error initializing voice session:', err?.message || 'Unexpected error');
    return jsonNoStore({ error: 'Failed to initialize voice session.' }, 500);
  }
}
