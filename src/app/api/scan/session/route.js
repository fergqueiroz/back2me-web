import { NextResponse, after } from 'next/server';
import { cookies } from 'next/headers';
import { createAdminClient } from '@/lib/supabase/server';
import { sendOwnerScanAlertEmail } from '@/lib/email-service';
import {
  FINDER_COOKIE_NAME,
  isUuid,
  verifyFinderSession,
  createFinderSessionPayload,
  signFinderSession,
  buildFinderCookieOptions,
} from '@/lib/finder-session';
import {
  getClientIp,
  checkQrScanAllowed,
  recordQrScanMiss,
  checkRateLimit,
} from '@/lib/rate-limit';

export async function POST(request) {
  try {
    const ip = getClientIp(request.headers);

    const scanGate = checkQrScanAllowed(ip);
    if (!scanGate.allowed) {
      return NextResponse.json(
        { error: 'Too many scan requests. Please try again later.' },
        { status: 429, headers: { 'Retry-After': String(scanGate.retryAfterSeconds) } }
      );
    }

    const sessionLimit = checkRateLimit('scan-session', ip, {
      limit: 20,
      windowMs: 5 * 60 * 1000,
    });
    if (!sessionLimit.allowed) {
      return NextResponse.json(
        { error: 'Too many scan session requests. Please try again later.' },
        { status: 429, headers: { 'Retry-After': String(sessionLimit.retryAfterSeconds) } }
      );
    }

    const body = await request.json().catch(() => ({}));
    const rawIdentifier = String(body.identifier || body.tagId || body.qrCode || '').trim();
    if (!rawIdentifier || rawIdentifier.length > 128) {
      return NextResponse.json({ error: 'Valid tag identifier is required.' }, { status: 400 });
    }

    const adminSupabase = createAdminClient();
    const lookupByUuid = isUuid(rawIdentifier);
    const { data: tag, error: tagErr } = lookupByUuid
      ? await adminSupabase.from('tags').select('id, qr_code, status, user_id, type').eq('id', rawIdentifier).maybeSingle()
      : await adminSupabase.from('tags').select('id, qr_code, status, user_id, type').eq('qr_code', rawIdentifier).maybeSingle();

    if (tagErr || !tag) {
      recordQrScanMiss(ip, rawIdentifier);
      return NextResponse.json({ error: 'Tag not found.' }, { status: 404 });
    }

    // Never issue a finder session or log scan events for non-active tags
    if (tag.status !== 'active') {
      return NextResponse.json(
        { ok: false, authorized: false, status: tag.status },
        { status: 403 }
      );
    }

    const cookieStore = await cookies();
    const existingToken = cookieStore.get(FINDER_COOKIE_NAME)?.value;
    const existingSession = verifyFinderSession(existingToken);
    const nextPayload = createFinderSessionPayload(existingSession, tag.id);
    const signedToken = signFinderSession(nextPayload);

    // Record scan event server-side when requested (default true on initial scan)
    if (body.recordScan !== false) {
      const lat = typeof body.latitude === 'number' && Number.isFinite(body.latitude) && body.latitude >= -90 && body.latitude <= 90
        ? body.latitude
        : null;
      const lng = typeof body.longitude === 'number' && Number.isFinite(body.longitude) && body.longitude >= -180 && body.longitude <= 180
        ? body.longitude
        : null;

      const { data: insertedScan } = await adminSupabase
        .from('scan_events')
        .insert({
          tag_id: tag.id,
          finder_session_id: nextPayload.sid,
          latitude: lat,
          longitude: lng,
        })
        .select('id, created_at')
        .single();

      if (insertedScan?.id && tag.user_id) {
        after(async () => {
          try {
            await sendOwnerScanAlertEmail({
              scanId: insertedScan.id,
              tagId: tag.id,
              tagType: tag.type,
              ownerUserId: tag.user_id,
              finderSessionId: nextPayload.sid,
              scannedAt: insertedScan.created_at,
            });
          } catch (notifyErr) {
            console.error('[scan/session] Post-response scan email error:', notifyErr?.message);
          }
        });
      }
    }

    const response = NextResponse.json({
      ok: true,
      authorized: true,
      tagId: tag.id,
      status: tag.status,
    });

    response.cookies.set(FINDER_COOKIE_NAME, signedToken, buildFinderCookieOptions());
    return response;
  } catch (err) {
    console.error('[scan/session] Error:', err);
    return NextResponse.json({ error: 'Failed to establish scan session.' }, { status: 500 });
  }
}
