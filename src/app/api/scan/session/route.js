import { NextResponse, after } from 'next/server';
import { cookies } from 'next/headers';
import { createAdminClient } from '@/lib/supabase/server';
import { sendOwnerScanAlertEmail } from '@/lib/email-service';
import {
  FINDER_COOKIE_NAME,
  isUuid,
  verifyFinderSession,
  isFinderAuthorizedForTag,
  createFinderSessionPayload,
  signFinderSession,
  buildFinderCookieOptions,
} from '@/lib/finder-session';
import {
  getClientIp,
  checkSharedQrScanAllowed,
  recordSharedQrScanMiss,
  DEFAULT_SCAN_SESSION_LIMIT,
  DEFAULT_SCAN_WINDOW_SECONDS,
  DEFAULT_QR_MISS_LIMIT,
  DEFAULT_QR_MISS_WINDOW_SECONDS,
} from '@/lib/rate-limit';

export async function POST(request) {
  try {
    const ip = getClientIp(request.headers);
    const adminSupabase = createAdminClient();

    // Shared PostgreSQL-backed rate limit: separate general bucket ('qr-scan-session')
    // prevents double-counting a single legitimate QR scan alongside /scan/[tagId],
    // while sharing the exact same 'qr-enum-misses' enumeration block across instances.
    const scanGate = await checkSharedQrScanAllowed(ip, {
      supabase: adminSupabase,
      bucket: 'qr-scan-session',
      limit: DEFAULT_SCAN_SESSION_LIMIT,
      windowSeconds: DEFAULT_SCAN_WINDOW_SECONDS,
      missLimit: DEFAULT_QR_MISS_LIMIT,
    });

    if (!scanGate.allowed) {
      const isUnavailable = scanGate.reason === 'rate_limit_service_unavailable';
      return NextResponse.json(
        {
          error: isUnavailable
            ? 'Scan verification is temporarily unavailable. Please try again in a moment.'
            : 'Too many scan requests. Please try again later.',
        },
        {
          status: scanGate.statusCode || (isUnavailable ? 503 : 429),
          headers: { 'Retry-After': String(scanGate.retryAfterSeconds) },
        }
      );
    }

    const body = await request.json().catch(() => ({}));
    const rawIdentifier = String(body.identifier || body.tagId || body.qrCode || '').trim();
    if (!rawIdentifier || rawIdentifier.length > 128) {
      return NextResponse.json({ error: 'Valid tag identifier is required.' }, { status: 400 });
    }

    let tag = null;
    let tagErr = null;
    try {
      const lookupRes = await adminSupabase
        .rpc('get_public_tag_scan', { p_identifier: rawIdentifier })
        .maybeSingle();
      tag = lookupRes?.data ?? null;
      tagErr = lookupRes?.error ?? null;
    } catch (err) {
      tagErr = err;
    }

    if (tagErr) {
      console.error('[scan/session] Tag lookup error:', tagErr?.message || tagErr);
      return NextResponse.json(
        { error: 'Unable to verify this tag right now. Please try again in a moment.' },
        { status: 503, headers: { 'Retry-After': '15' } }
      );
    }

    if (!tag) {
      await recordSharedQrScanMiss(ip, rawIdentifier, {
        supabase: adminSupabase,
        missLimit: DEFAULT_QR_MISS_LIMIT,
        missWindowSeconds: DEFAULT_QR_MISS_WINDOW_SECONDS,
      });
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

    // Record scan event immediately WITHOUT any geographic location or IP geolocation.
    // Coordinates may ONLY be attached afterward via POST /api/scan/location after
    // explicit Finder consent for this scan session.
    //
    // Reload-safe reuse: if the client sends `reuseScanId` after a browser reload,
    // we NEVER trust client storage alone — we verify server-side that:
    //   1. The HMAC-signed HttpOnly Finder cookie is valid and authorized for this tag, AND
    //   2. `scan_events` has a row matching (id = reuseScanId, tag_id = tag.id,
    //      finder_session_id = existingSession.sid).
    // Only when proven on the server do we reuse that scan without inserting a duplicate.
    let scanId = null;
    let locationConsentStatus = 'pending';
    let locationConsentAt = null;
    let reused = false;

    if (body.recordScan !== false) {
      const requestedReuseScanId =
        typeof body.reuseScanId === 'string' ? body.reuseScanId.trim() : '';

      if (
        isUuid(requestedReuseScanId) &&
        existingSession &&
        isFinderAuthorizedForTag(existingSession, tag.id)
      ) {
        const reuseRes = await adminSupabase
          .from('scan_events')
          .select('id, tag_id, finder_session_id, location_consent_status, location_consent_at')
          .eq('id', requestedReuseScanId)
          .eq('tag_id', tag.id)
          .eq('finder_session_id', existingSession.sid)
          .maybeSingle();

        if (!reuseRes.error && reuseRes.data?.id) {
          scanId = reuseRes.data.id;
          locationConsentStatus = reuseRes.data.location_consent_status || 'pending';
          locationConsentAt = reuseRes.data.location_consent_at || null;
          reused = true;
        }
      }

      if (!reused) {
        const insertRes = await adminSupabase
          .from('scan_events')
          .insert({
            tag_id: tag.id,
            finder_session_id: nextPayload.sid,
            latitude: null,
            longitude: null,
            location_consent_status: 'pending',
            location_consent_at: null,
          })
          .select('id, created_at, location_consent_status, location_consent_at')
          .single();

        if (insertRes.error) {
          console.error('[scan/session] Failed to insert scan_events row:', insertRes.error.message);
          return NextResponse.json({ error: 'Failed to record scan event.' }, { status: 500 });
        }

        const insertedScan = insertRes.data || null;
        scanId = insertedScan?.id || null;
        locationConsentStatus = insertedScan?.location_consent_status || 'pending';
        locationConsentAt = insertedScan?.location_consent_at || null;

        if (insertedScan?.id) {
          const { data: ownerTagRow } = await adminSupabase
            .from('tags')
            .select('user_id')
            .eq('id', tag.id)
            .maybeSingle();

          if (ownerTagRow?.user_id) {
            after(async () => {
              try {
                await sendOwnerScanAlertEmail({
                  scanId: insertedScan.id,
                  tagId: tag.id,
                  tagType: tag.type,
                  ownerUserId: ownerTagRow.user_id,
                  finderSessionId: nextPayload.sid,
                  scannedAt: insertedScan.created_at,
                });
              } catch (notifyErr) {
                console.error('[scan/session] Post-response scan email error:', notifyErr?.message);
              }
            });
          }
        }
      }
    }

    const response = NextResponse.json({
      ok: true,
      authorized: true,
      tagId: tag.id,
      status: tag.status,
      ownerFirstName: tag.owner_first_name || 'The Owner',
      scanId,
      locationConsentStatus,
      locationConsentAt,
      reused,
    });

    response.cookies.set(FINDER_COOKIE_NAME, signedToken, buildFinderCookieOptions());
    return response;
  } catch (err) {
    console.error('[scan/session] Error:', err);
    return NextResponse.json({ error: 'Failed to establish scan session.' }, { status: 500 });
  }
}
