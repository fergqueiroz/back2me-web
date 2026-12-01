import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { createClient, createAdminClient } from '@/lib/supabase/server';
import {
  FINDER_COOKIE_NAME,
  isUuid,
  verifyFinderSession,
  isFinderAuthorizedForTag,
  sanitizeStoragePath,
  detectImageMimeFromBytes,
} from '@/lib/finder-session';

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const tagId = searchParams.get('tagId');
    const objectPath = sanitizeStoragePath(searchParams.get('path'));

    if (!isUuid(tagId) || !objectPath) {
      return NextResponse.json({ error: 'Invalid media parameters.' }, { status: 400 });
    }

    const adminSupabase = createAdminClient();
    const { data: tag, error: tagErr } = await adminSupabase
      .from('tags')
      .select('id, user_id, status')
      .eq('id', tagId)
      .maybeSingle();

    if (tagErr || !tag) {
      return NextResponse.json({ error: 'Not found.' }, { status: 404 });
    }

    // Authorize strictly as:
    // 1. Authenticated admin/support
    // 2. Authenticated tag owner
    // 3. Verified finder holding signed cookie for this active tag AND owning the session folder
    let authorized = false;

    const userSupabase = await createClient();
    const { data: { user } } = await userSupabase.auth.getUser();

    if (user) {
      if (tag.user_id && user.id === tag.user_id) {
        // Owner can access chat photos belonging to their tag
        if (objectPath.startsWith(`${tag.id}/`) || objectPath.startsWith(`${tag.id}_`)) {
          authorized = true;
        }
      } else {
        const { data: profile } = await adminSupabase
          .from('profiles')
          .select('role')
          .eq('id', user.id)
          .maybeSingle();
        if (profile && ['admin', 'support'].includes(profile.role)) {
          if (objectPath.startsWith(`${tag.id}/`) || objectPath.startsWith(`${tag.id}_`)) {
            authorized = true;
          }
        }
      }
    }

    if (!authorized) {
      if (tag.status !== 'active') {
        return NextResponse.json({ error: 'Forbidden.' }, { status: 403 });
      }

      const cookieStore = await cookies();
      const finderToken = cookieStore.get(FINDER_COOKIE_NAME)?.value;
      const finderSession = verifyFinderSession(finderToken);

      if (isFinderAuthorizedForTag(finderSession, tag.id)) {
        // Strict per-session path isolation: finder can only read photos inside `<tagId>/<their-sid>/...`
        if (objectPath.startsWith(`${tag.id}/${finderSession.sid}/`)) {
          authorized = true;
        }
      }
    }

    if (!authorized) {
      return NextResponse.json({ error: 'Forbidden.' }, { status: 403 });
    }

    const { data: blob, error: dlErr } = await adminSupabase.storage
      .from('chat-photos')
      .download(objectPath);

    if (dlErr || !blob) {
      return NextResponse.json({ error: 'Photo not found.' }, { status: 404 });
    }

    const bytes = Buffer.from(await blob.arrayBuffer());
    const contentType = detectImageMimeFromBytes(bytes) || 'application/octet-stream';
    if (!contentType.startsWith('image/')) {
      return NextResponse.json({ error: 'Unsupported media format.' }, { status: 415 });
    }

    return new NextResponse(bytes, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Cache-Control': 'private, no-store, max-age=0',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err) {
    console.error('[media/chat-photo] Error:', err);
    return NextResponse.json({ error: 'Internal server error.' }, { status: 500 });
  }
}
