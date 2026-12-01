import twilio from 'twilio';
import { cookies } from 'next/headers';
import { createAdminClient } from '@/lib/supabase/server';
import {
  FINDER_COOKIE_NAME,
  isUuid,
  verifyFinderSession,
  isFinderAuthorizedForTag,
} from '@/lib/finder-session';
import { getClientIp, checkRateLimit } from '@/lib/rate-limit';
import { evaluateTwilioGuard } from '@/lib/twilio-guard';

export async function POST(req) {
  try {
    const twilioGuard = evaluateTwilioGuard();
    if (twilioGuard.blocked) {
      return Response.json(
        {
          error: 'Masked voice calls are disabled in the local development environment.',
          blocked: true,
          voiceDisabledInDev: true,
        },
        { status: 503 }
      );
    }
    const body = await req.json().catch(() => ({}));
    const tagId = body.tagId;

    if (!isUuid(tagId)) {
      return Response.json({ error: 'Valid tagId is required.' }, { status: 400 });
    }

    const ip = getClientIp(req.headers);
    const rl = checkRateLimit('voice-token', `${ip}:${tagId}`, {
      limit: 5,
      windowMs: 10 * 60 * 1000,
    });
    if (!rl.allowed) {
      return Response.json(
        { error: 'Too many call requests. Please wait before trying again.' },
        { status: 429, headers: { 'Retry-After': String(rl.retryAfterSeconds) } }
      );
    }

    // Verify cryptographically signed finder session cookie for this specific tag
    const cookieStore = await cookies();
    const finderToken = cookieStore.get(FINDER_COOKIE_NAME)?.value;
    const finderSession = verifyFinderSession(finderToken);

    if (!finderSession || !isFinderAuthorizedForTag(finderSession, tagId)) {
      return Response.json(
        { error: 'Unauthorized voice session. Please re-scan the tag.' },
        { status: 401 }
      );
    }

    const adminSupabase = createAdminClient();
    const { data: tag, error: tagErr } = await adminSupabase
      .from('tags')
      .select('id, status')
      .eq('id', tagId)
      .maybeSingle();

    if (tagErr || !tag) {
      return Response.json({ error: 'Tag not found.' }, { status: 404 });
    }

    if (tag.status !== 'active') {
      return Response.json(
        { error: 'Calling is disabled because this tag is no longer active.' },
        { status: 403 }
      );
    }

    // Block calls if owner already closed the conversation with this finder
    const { data: closedSession } = await adminSupabase
      .from('chat_sessions')
      .select('id, status')
      .eq('tag_id', tagId)
      .eq('finder_session_id', finderSession.sid)
      .eq('status', 'closed')
      .maybeSingle();

    if (closedSession) {
      return Response.json(
        { error: 'This conversation has been closed by the owner.' },
        { status: 403 }
      );
    }

    // Bind Twilio caller identity strictly to the server-verified finder session ID
    const identity = finderSession.sid;

    const AccessToken = twilio.jwt.AccessToken;
    const VoiceGrant = AccessToken.VoiceGrant;

    const voiceGrant = new VoiceGrant({
      outgoingApplicationSid: process.env.TWILIO_TWIML_APP_SID,
      incomingAllow: false,
    });

    const token = new AccessToken(
      process.env.TWILIO_ACCOUNT_SID,
      process.env.TWILIO_API_KEY,
      process.env.TWILIO_API_SECRET,
      { identity, ttl: 900 }
    );

    token.addGrant(voiceGrant);

    return Response.json({ token: token.toJwt(), identity });
  } catch (err) {
    console.error('Twilio Token Error:', err);
    return Response.json({ error: 'Failed to initialize voice session.' }, { status: 500 });
  }
}
