import twilio from 'twilio';
import { createAdminClient } from '@/lib/supabase/server';
import {
  evaluateTwilioGuard,
  isDestinationPhoneAllowedByGuard,
  normalizeE164Phone,
  validateTwilioVoiceEnv,
} from '@/lib/twilio-guard';
import {
  VOICE_LIMITS,
  buildTrustedVoiceWebhookUrls,
  checkSharedVoiceRateLimit,
  claimVoiceCallAuthorization,
  parseTwilioFormBody,
  verifyTwilioCallMetadata,
  verifyTwilioWebhookSignature,
  verifyVoiceCallAuthToken,
} from '@/lib/voice-security';

const VoiceResponse = twilio.twiml.VoiceResponse;

function xmlResponse(twiml, extraHeaders = {}, status = 200) {
  return new Response(twiml.toString(), {
    status,
    headers: {
      'Content-Type': 'text/xml',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

function hangupWithMessage(message, extraHeaders = {}) {
  const twiml = new VoiceResponse();
  if (message) {
    twiml.say(message);
  }
  twiml.hangup();
  return xmlResponse(twiml, extraHeaders, 200);
}

export async function POST(req) {
  const twilioGuard = evaluateTwilioGuard();
  if (twilioGuard.blocked) {
    const twiml = new VoiceResponse();
    twiml.say('Masked voice calling is disabled in this environment.');
    twiml.hangup();
    return xmlResponse(twiml, { 'X-Twilio-Dev-Blocked': 'true' }, 200);
  }

  // 1. Validate required Twilio server configuration before signature check or DB lookup
  const twilioEnv = validateTwilioVoiceEnv(process.env, { requireApiKey: false });
  if (!twilioEnv.valid) {
    console.error('[voice] Twilio voice configuration incomplete:', {
      missing: twilioEnv.missing,
      invalid: twilioEnv.invalid,
    });
    return new Response('Voice service misconfigured', {
      status: 503,
      headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' },
    });
  }

  const trustedWebhookUrls = buildTrustedVoiceWebhookUrls(process.env, twilioGuard);
  if (trustedWebhookUrls.length === 0) {
    console.error('[voice] No trusted Twilio webhook URLs configured; failing closed.');
    return new Response('Voice service misconfigured', {
      status: 503,
      headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' },
    });
  }

  // 2. Parse form-urlencoded body and enforce mandatory Twilio signature validation
  //    BEFORE any database lookup or dialing TwiML response.
  let rawBody = '';
  try {
    rawBody = await req.text();
  } catch {
    return new Response('Invalid request body', {
      status: 400,
      headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' },
    });
  }

  const params = parseTwilioFormBody(rawBody);
  const signature = req.headers.get('x-twilio-signature') || '';
  const sigCheck = verifyTwilioWebhookSignature({
    validateRequest: twilio.validateRequest,
    authToken: twilioEnv.config.authToken,
    signature,
    candidateUrls: trustedWebhookUrls,
    params,
  });

  if (!sigCheck.valid) {
    return new Response('Forbidden', {
      status: 403,
      headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' },
    });
  }

  // 3. Validate Twilio AccountSid, ApplicationSid, CallSid, client:finder_* identity,
  //    UUID tagId, and cryptographically bound short-lived callAuth token BEFORE any DB query.
  const meta = verifyTwilioCallMetadata(params, process.env);
  if (!meta.valid) {
    return hangupWithMessage(
      'This call could not be authorized. Please start a new call from the tag page.',
      { 'X-Voice-Auth-Rejected': 'true' }
    );
  }

  const authCheck = verifyVoiceCallAuthToken(meta.callAuth, {
    expectedSid: meta.callerSid,
    expectedTagId: meta.tagId,
  });

  if (!authCheck.valid) {
    return hangupWithMessage(
      'This call authorization has expired or is invalid. Please tap Call again from the tag page.',
      { 'X-Voice-Auth-Rejected': 'true' }
    );
  }

  try {
    const supabaseAdmin = createAdminClient();

    // 4. Atomic cross-instance replay protection & webhook idempotency.
    //    Runs before rate-limit consumption so legitimate Twilio webhook retries
    //    do not double-consume rate limits or trigger duplicate outbound dialing.
    const claim = await claimVoiceCallAuthorization({
      supabase: supabaseAdmin,
      jti: authCheck.payload.jti,
      callSid: meta.callSid,
      finderSid: meta.callerSid,
      ttlSeconds: VOICE_LIMITS.CALL_AUTH_REPLAY_RETENTION_SECONDS,
    });

    if (claim.outcome === 'idempotent_retry') {
      return hangupWithMessage(
        'This call request has already been processed. Please tap Call again if the call did not connect.',
        { 'X-Voice-Webhook-Idempotent': 'true' }
      );
    }

    if (claim.outcome === 'replay_rejected' || claim.outcome === 'duplicate_call_sid') {
      return hangupWithMessage(
        'This call authorization has already been used. Please start a new call from the tag page.',
        { 'X-Voice-Replay-Blocked': 'true' }
      );
    }

    if (claim.outcome !== 'claimed') {
      return hangupWithMessage(
        'Our calling service is temporarily unavailable. Please try again in a moment or use the website chat.',
        { 'X-Voice-Service-Unavailable': 'true' }
      );
    }

    // 5. Shared PostgreSQL rate limiting (fail-closed in staging & production):
    //    - Max 3 outbound calls per Finder session per 10 minutes
    //    - Max 5 outbound calls per tag per 15 minutes
    const sessionRl = await checkSharedVoiceRateLimit(`session:${meta.callerSid}`, {
      supabase: supabaseAdmin,
      bucket: 'voice-call-session',
      limit: VOICE_LIMITS.SESSION_CALL_RATE_LIMIT,
      windowSeconds: VOICE_LIMITS.SESSION_CALL_RATE_WINDOW_SECONDS,
    });

    if (!sessionRl.allowed) {
      if (sessionRl.reason === 'rate_limit_service_unavailable') {
        return hangupWithMessage(
          'Our calling service is temporarily unavailable. Please try again in a moment or use the website chat.',
          { 'X-Voice-Service-Unavailable': 'true' }
        );
      }
      return hangupWithMessage(
        'Too many call attempts right now. Please wait a few minutes or use the website chat.',
        { 'X-Voice-Rate-Limited': 'true' }
      );
    }

    const tagRl = await checkSharedVoiceRateLimit(`tag:${meta.tagId}`, {
      supabase: supabaseAdmin,
      bucket: 'voice-call-tag',
      limit: VOICE_LIMITS.TAG_CALL_RATE_LIMIT,
      windowSeconds: VOICE_LIMITS.TAG_CALL_RATE_WINDOW_SECONDS,
    });

    if (!tagRl.allowed) {
      if (tagRl.reason === 'rate_limit_service_unavailable') {
        return hangupWithMessage(
          'Our calling service is temporarily unavailable. Please try again in a moment or use the website chat.',
          { 'X-Voice-Service-Unavailable': 'true' }
        );
      }
      return hangupWithMessage(
        'Too many call attempts for this item right now. Please wait a few minutes or use the website chat.',
        { 'X-Voice-Rate-Limited': 'true' }
      );
    }

    // 6. Look up tag and distinguish transient DB failures from missing/inactive tags
    let tag = null;
    let tagErr = null;
    try {
      const res = await supabaseAdmin
        .from('tags')
        .select('user_id, phone, status')
        .eq('id', meta.tagId)
        .maybeSingle();
      tag = res?.data ?? null;
      tagErr = res?.error ?? null;
    } catch (err) {
      tagErr = err;
    }

    if (tagErr) {
      console.error('[voice] Tag lookup failed:', tagErr?.message || tagErr);
      return hangupWithMessage(
        'Our calling service is temporarily unavailable. Please try again in a moment or use the website chat.',
        { 'X-Voice-Service-Unavailable': 'true' }
      );
    }

    if (!tag) {
      return hangupWithMessage('This tag could not be found.');
    }

    if (tag.status === "deactivated") {
      return hangupWithMessage(
        'This tag has been permanently deactivated. Calling the owner is disabled.'
      );
    }

    if (tag.status !== "active") {
      return hangupWithMessage('This tag is not active. The call cannot be completed.');
    }

    // 7. Validate Finder conversation is not closed (strictly required `client:finder_*` identity)
    let closedSession = null;
    let sessionErr = null;
    try {
      const res = await supabaseAdmin
        .from('chat_sessions')
        .select('id')
        .eq('tag_id', meta.tagId)
        .eq('finder_session_id', meta.callerSid)
        .eq('status', 'closed')
        .maybeSingle();
      closedSession = res?.data ?? null;
      sessionErr = res?.error ?? null;
    } catch (err) {
      sessionErr = err;
    }

    if (sessionErr) {
      console.error('[voice] Chat session lookup failed:', sessionErr?.message || sessionErr);
      return hangupWithMessage(
        'Our calling service is temporarily unavailable. Please try again in a moment or use the website chat.',
        { 'X-Voice-Service-Unavailable': 'true' }
      );
    }

    if (closedSession) {
      return hangupWithMessage('This conversation has been closed by the owner.');
    }

    // 8. Resolve tag phone or owner profile fallback phone & validate worldwide E.164 format
    let rawDestinationPhone = tag.phone;
    if (!rawDestinationPhone && tag.user_id) {
      let profile = null;
      let profErr = null;
      try {
        const res = await supabaseAdmin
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
        console.error('[voice] Owner profile lookup failed:', profErr?.message || profErr);
        return hangupWithMessage(
          'Our calling service is temporarily unavailable. Please try again in a moment or use the website chat.',
          { 'X-Voice-Service-Unavailable': 'true' }
        );
      }

      rawDestinationPhone = profile?.phone || null;
    }

    const numberToDial = normalizeE164Phone(rawDestinationPhone);
    if (!numberToDial) {
      return hangupWithMessage(
        'The owner of this item has not registered a valid contact number. Please hang up and use the website chat.'
      );
    }

    // 9. Enforce staging destination allowlist (NEVER applied in canonical production)
    if (
      twilioGuard.mode === 'staging_allowlist' &&
      !isDestinationPhoneAllowedByGuard(twilioGuard, numberToDial)
    ) {
      return hangupWithMessage(
        'Masked voice calling in staging is restricted to authorized test phone numbers.',
        { 'X-Twilio-Staging-Blocked': 'true' }
      );
    }

    // 10. Place masked outbound call with 180s cap, 25s ring timeout, and answerOnBridge=true
    const twiml = new VoiceResponse();
    const dial = twiml.dial({
      callerId: twilioEnv.config.callerId,
      timeLimit: VOICE_LIMITS.MAX_CALL_DURATION_SECONDS,
      timeout: VOICE_LIMITS.RING_TIMEOUT_SECONDS,
      answerOnBridge: true,
    });
    dial.number(numberToDial);

    return xmlResponse(twiml, {}, 200);
  } catch (error) {
    console.error('[voice] Twilio routing error:', error?.message || 'Unexpected error');
    return hangupWithMessage(
      'We encountered a system error connecting the call. Please try the website chat.'
    );
  }
}
