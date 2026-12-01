import { NextResponse, after } from 'next/server';
import { cookies } from 'next/headers';
import { createAdminClient } from '@/lib/supabase/server';
import { sendOwnerNewMessageAlertEmail } from '@/lib/email-service';
import {
  FINDER_COOKIE_NAME,
  isUuid,
  verifyFinderSession,
  isFinderAuthorizedForTag,
  extractChatPhotoStoragePath,
} from '@/lib/finder-session';
import { getClientIp, checkRateLimit } from '@/lib/rate-limit';

async function authorizeFinderForTag(tagId) {
  if (!isUuid(tagId)) {
    return { error: 'Invalid tagId.', status: 400 };
  }

  const cookieStore = await cookies();
  const token = cookieStore.get(FINDER_COOKIE_NAME)?.value;
  const session = verifyFinderSession(token);
  if (!session || !isFinderAuthorizedForTag(session, tagId)) {
    return { error: 'Unauthorized finder session. Please re-scan the tag.', status: 401 };
  }

  const adminSupabase = createAdminClient();
  const { data: tag, error: tagErr } = await adminSupabase
    .from('tags')
    .select('id, status, user_id, type')
    .eq('id', tagId)
    .maybeSingle();

  if (tagErr || !tag) {
    return { error: 'Tag not found.', status: 404 };
  }

  if (tag.status !== 'active') {
    return {
      error: tag.status === 'deactivated'
        ? 'This tag has been permanently deactivated.'
        : 'This tag is not active.',
      status: 403,
      tagStatus: tag.status,
    };
  }

  return { session, tag, adminSupabase };
}

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const tagId = searchParams.get('tagId');

    const auth = await authorizeFinderForTag(tagId);
    if (auth.error) {
      return NextResponse.json(
        { error: auth.error, tagStatus: auth.tagStatus },
        { status: auth.status }
      );
    }

    const ip = getClientIp(request.headers);
    const rl = checkRateLimit('chat-read', `${ip}:${auth.session.sid}`, {
      limit: 60,
      windowMs: 60 * 1000,
    });
    if (!rl.allowed) {
      return NextResponse.json(
        { error: 'Too many requests.' },
        { status: 429, headers: { 'Retry-After': String(rl.retryAfterSeconds) } }
      );
    }

    const { adminSupabase, session } = auth;

    // Fetch or initialize strictly scoped finder session
    let { data: chatSession } = await adminSupabase
      .from('chat_sessions')
      .select('id, status')
      .eq('tag_id', tagId)
      .eq('finder_session_id', session.sid)
      .maybeSingle();

    if (!chatSession) {
      const { data: inserted, error: insertErr } = await adminSupabase
        .from('chat_sessions')
        .insert({
          tag_id: tagId,
          finder_session_id: session.sid,
          status: 'active',
        })
        .select('id, status')
        .single();

      if (insertErr) {
        // Handle concurrent create race cleanly
        const { data: refetched } = await adminSupabase
          .from('chat_sessions')
          .select('id, status')
          .eq('tag_id', tagId)
          .eq('finder_session_id', session.sid)
          .maybeSingle();
        chatSession = refetched;
      } else {
        chatSession = inserted;
      }
    }

    const { data: messages, error: msgErr } = await adminSupabase
      .from('messages')
      .select('id, tag_id, scan_id, sender_type, type, content, created_at')
      .eq('tag_id', tagId)
      .eq('finder_session_id', session.sid)
      .order('created_at', { ascending: true });

    if (msgErr) {
      return NextResponse.json({ error: 'Failed to load messages.' }, { status: 500 });
    }

    return NextResponse.json({
      sessionStatus: chatSession?.status || 'active',
      messages: messages || [],
    });
  } catch (err) {
    console.error('[chat/finder GET] Error:', err);
    return NextResponse.json({ error: 'Internal server error.' }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const tagId = body.tagId;
    const msgType = body.type || 'text';
    const rawContent = body.content || {};

    const auth = await authorizeFinderForTag(tagId);
    if (auth.error) {
      return NextResponse.json(
        { error: auth.error, tagStatus: auth.tagStatus },
        { status: auth.status }
      );
    }

    const ip = getClientIp(request.headers);
    const rl = checkRateLimit('chat-send', `${ip}:${auth.session.sid}`, {
      limit: 30,
      windowMs: 60 * 1000,
    });
    if (!rl.allowed) {
      return NextResponse.json(
        { error: 'You are sending messages too quickly. Please wait a moment.' },
        { status: 429, headers: { 'Retry-After': String(rl.retryAfterSeconds) } }
      );
    }

    const { adminSupabase, session } = auth;

    // Ensure session exists and is NOT closed
    let { data: chatSession } = await adminSupabase
      .from('chat_sessions')
      .select('id, status')
      .eq('tag_id', tagId)
      .eq('finder_session_id', session.sid)
      .maybeSingle();

    if (!chatSession) {
      const { data: created } = await adminSupabase
        .from('chat_sessions')
        .insert({
          tag_id: tagId,
          finder_session_id: session.sid,
          status: 'active',
        })
        .select('id, status')
        .single();
      chatSession = created;
    }

    if (!chatSession || chatSession.status === 'closed') {
      return NextResponse.json({ error: 'This conversation has been closed.' }, { status: 403 });
    }

    // Validate message type and content strictly
    let sanitizedContent;
    if (msgType === 'text') {
      const text = typeof rawContent.text === 'string' ? rawContent.text.trim() : '';
      if (!text || text.length > 2000) {
        return NextResponse.json({ error: 'Message text must be between 1 and 2000 characters.' }, { status: 400 });
      }
      sanitizedContent = { text };
    } else if (msgType === 'location') {
      const lat = Number(rawContent.lat);
      const lng = Number(rawContent.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        return NextResponse.json({ error: 'Invalid location coordinates.' }, { status: 400 });
      }
      sanitizedContent = { lat, lng };
    } else if (msgType === 'photo') {
      const photoUrl = typeof rawContent.url === 'string' ? rawContent.url.trim() : '';
      const storagePath = extractChatPhotoStoragePath(photoUrl);
      const expectedPrefix = `${tagId}/${session.sid}/`;
      if (!photoUrl.startsWith('/api/media/chat-photo?') || !storagePath || !storagePath.startsWith(expectedPrefix)) {
        return NextResponse.json({ error: 'Invalid or unauthorized chat photo reference.' }, { status: 400 });
      }
      sanitizedContent = { url: photoUrl };
    } else {
      return NextResponse.json({ error: 'Unsupported message type.' }, { status: 400 });
    }

    // Force sender_type = 'finder' and finder_session_id = verified session.sid server-side
    const { data: inserted, error: insertErr } = await adminSupabase
      .from('messages')
      .insert({
        tag_id: tagId,
        scan_id: isUuid(body.scanId) ? body.scanId : null,
        sender_type: 'finder',
        finder_session_id: session.sid,
        type: msgType,
        content: sanitizedContent,
      })
      .select('id, tag_id, scan_id, sender_type, type, content, created_at')
      .single();

    if (insertErr || !inserted) {
      console.error('[chat/finder POST] Insert error:', insertErr);
      return NextResponse.json({ error: 'Failed to send message.' }, { status: 500 });
    }

    // Update session updated_at so owner inbox sorts latest conversations to the top
    await adminSupabase
      .from('chat_sessions')
      .update({ updated_at: new Date().toISOString() })
      .eq('id', chatSession.id);

    // Schedule reliable post-response Owner email alert (Vercel waitUntil via next/server after)
    if (auth.tag?.user_id) {
      after(async () => {
        try {
          await sendOwnerNewMessageAlertEmail({
            messageId: inserted.id,
            messageCreatedAt: inserted.created_at,
            messageType: inserted.type,
            sessionId: chatSession.id,
            tagId,
            tagType: auth.tag.type,
            ownerUserId: auth.tag.user_id,
            finderSessionId: session.sid,
          });
        } catch (notifyErr) {
          console.error('[chat/finder POST] Post-response message email error:', notifyErr?.message);
        }
      });
    }

    return NextResponse.json({ message: inserted });
  } catch (err) {
    console.error('[chat/finder POST] Error:', err);
    return NextResponse.json({ error: 'Internal server error.' }, { status: 500 });
  }
}
