import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { createClient, createAdminClient } from '@/lib/supabase/server';
import {
  FINDER_COOKIE_NAME,
  isUuid,
  verifyFinderSession,
  isFinderAuthorizedForTag,
  validateUploadedImage,
  buildChatPhotoProxyUrl,
} from '@/lib/finder-session';
import { getClientIp, checkRateLimit } from '@/lib/rate-limit';

export async function POST(request) {
  try {
    const formData = await request.formData();
    const file = formData.get('file');
    const tagId = formData.get('tagId');
    const requestedFinderSessionId = formData.get('finderSessionId');

    if (!file || !isUuid(tagId)) {
      return NextResponse.json({ error: 'Missing or invalid upload parameters.' }, { status: 400 });
    }

    const adminSupabase = createAdminClient();
    const { data: tag, error: tagErr } = await adminSupabase
      .from('tags')
      .select('id, user_id, status')
      .eq('id', tagId)
      .maybeSingle();

    if (tagErr || !tag) {
      return NextResponse.json({ error: 'Tag not found.' }, { status: 404 });
    }

    if (tag.status !== 'active') {
      return NextResponse.json(
        { error: 'Photo uploads are disabled for inactive or deactivated tags.' },
        { status: 403 }
      );
    }

    // Determine caller identity strictly on the server:
    // 1. Authenticated tag owner uploading to a specific existing active finder thread
    // 2. Verified finder holding signed HttpOnly cookie for this tag (never trust body finderSessionId)
    let effectiveFinderSessionId = null;

    const userSupabase = await createClient();
    const { data: { user } } = await userSupabase.auth.getUser();

    if (user && tag.user_id === user.id && typeof requestedFinderSessionId === 'string' && requestedFinderSessionId.trim()) {
      effectiveFinderSessionId = requestedFinderSessionId.trim();
    } else {
      const cookieStore = await cookies();
      const finderToken = cookieStore.get(FINDER_COOKIE_NAME)?.value;
      const finderSession = verifyFinderSession(finderToken);
      if (isFinderAuthorizedForTag(finderSession, tag.id)) {
        effectiveFinderSessionId = finderSession.sid;
      }
    }

    if (!effectiveFinderSessionId) {
      return NextResponse.json({ error: 'Unauthorized upload session.' }, { status: 401 });
    }

    const ip = getClientIp(request.headers);
    const rl = checkRateLimit('chat-upload', `${ip}:${effectiveFinderSessionId}`, {
      limit: 10,
      windowMs: 10 * 60 * 1000,
    });
    if (!rl.allowed) {
      return NextResponse.json(
        { error: 'Upload rate limit exceeded. Please try again later.' },
        { status: 429, headers: { 'Retry-After': String(rl.retryAfterSeconds) } }
      );
    }

    // Require an existing active chat session (block uploads to nonexistent or closed threads)
    const { data: session } = await adminSupabase
      .from('chat_sessions')
      .select('id, status')
      .eq('tag_id', tagId)
      .eq('finder_session_id', effectiveFinderSessionId)
      .maybeSingle();

    if (!session || session.status !== 'active') {
      return NextResponse.json({ error: 'Active chat session required for photo uploads.' }, { status: 403 });
    }

    // Validate image bytes, size (<= 5 MB), and MIME allowlist
    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const validation = validateUploadedImage(buffer, file.type);
    if (!validation.valid) {
      return NextResponse.json({ error: validation.error }, { status: 400 });
    }

    // Store strictly scoped inside `<tagId>/<finderSessionId>/<uuid>.<ext>` in private `chat-photos` bucket
    const objectPath = `${tagId}/${effectiveFinderSessionId}/${crypto.randomUUID()}.${validation.extension}`;

    const { error: uploadError } = await adminSupabase.storage
      .from('chat-photos')
      .upload(objectPath, buffer, {
        contentType: validation.mimeType,
        upsert: false,
      });

    if (uploadError) {
      console.error('Upload Error:', uploadError);
      return NextResponse.json({ error: 'Failed to upload photo.' }, { status: 500 });
    }

    // Return authorized private media proxy URL (never a public bucket URL)
    const proxyUrl = buildChatPhotoProxyUrl(tagId, objectPath);
    return NextResponse.json({ success: true, url: proxyUrl, path: objectPath });
  } catch (error) {
    console.error('Chat photo upload error:', error);
    return NextResponse.json({ error: 'Internal server error.' }, { status: 500 });
  }
}
