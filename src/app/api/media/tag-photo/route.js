import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { createClient, createAdminClient } from '@/lib/supabase/server';
import {
  FINDER_COOKIE_NAME,
  isUuid,
  verifyFinderSession,
  isFinderAuthorizedForTag,
  verifyTagPhotoToken,
  extractTagPhotoStoragePath,
  isTagPhotoPathOwnedBy,
  detectImageMimeFromBytes,
} from '@/lib/finder-session';

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const tagId = searchParams.get('tagId');
    const shortToken = searchParams.get('st');

    if (!isUuid(tagId)) {
      return NextResponse.json({ error: 'Invalid tagId.' }, { status: 400 });
    }

    const adminSupabase = createAdminClient();
    const { data: tag, error: tagErr } = await adminSupabase
      .from('tags')
      .select('id, user_id, status, photo_url')
      .eq('id', tagId)
      .maybeSingle();

    if (tagErr || !tag || !tag.photo_url) {
      return NextResponse.json({ error: 'Photo not found.' }, { status: 404 });
    }

    // Check caller authorization:
    // 1. Authenticated owner or admin/support (allowed regardless of status for dashboard/admin review)
    // 2. Active-tag public finder with signed finder session cookie OR short-lived SSR scan token
    let authorized = false;

    const userSupabase = await createClient();
    const { data: { user } } = await userSupabase.auth.getUser();

    if (user) {
      if (tag.user_id && user.id === tag.user_id) {
        authorized = true;
      } else {
        const { data: profile } = await adminSupabase
          .from('profiles')
          .select('role')
          .eq('id', user.id)
          .maybeSingle();
        if (profile && ['admin', 'support'].includes(profile.role)) {
          authorized = true;
        }
      }
    }

    if (!authorized) {
      // Strictly block non-owner access whenever tag is not active (including deactivated/inactive)
      if (tag.status !== 'active') {
        return NextResponse.json({ error: 'Tag photo is not available.' }, { status: 403 });
      }

      const cookieStore = await cookies();
      const finderToken = cookieStore.get(FINDER_COOKIE_NAME)?.value;
      const finderSession = verifyFinderSession(finderToken);

      if (isFinderAuthorizedForTag(finderSession, tag.id) || verifyTagPhotoToken(shortToken, tag.id)) {
        authorized = true;
      }
    }

    if (!authorized) {
      return NextResponse.json({ error: 'Forbidden.' }, { status: 403 });
    }

    // Always resolve storage path from authoritative DB record (never trust caller-supplied `p` param)
    const objectPath = extractTagPhotoStoragePath(tag.photo_url);
    if (!objectPath || !isTagPhotoPathOwnedBy(objectPath, tag.user_id, { allowLegacyRootFile: true })) {
      return NextResponse.json({ error: 'Invalid photo reference.' }, { status: 404 });
    }

    const { data: blob, error: dlErr } = await adminSupabase.storage
      .from('tag-photos')
      .download(objectPath);

    if (dlErr || !blob) {
      return NextResponse.json({ error: 'Photo could not be retrieved.' }, { status: 404 });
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
    console.error('[media/tag-photo] Error:', err);
    return NextResponse.json({ error: 'Internal server error.' }, { status: 500 });
  }
}
