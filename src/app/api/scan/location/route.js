import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { createAdminClient } from '@/lib/supabase/server';
import {
  FINDER_COOKIE_NAME,
  verifyFinderSession,
  isFinderAuthorizedForTag,
} from '@/lib/finder-session';
import { getClientIp, checkRateLimit } from '@/lib/rate-limit';
import {
  validateScanLocationPayload,
  isScanOwnedByFinder,
} from '@/lib/scan-location-consent';

/**
 * Authorized Finder endpoint for atomically finalizing an explicit per-scan
 * location consent decision and (only when granted) attaching coordinates to
 * the EXISTING scan_events row.
 *
 * Security & privacy guarantees:
 *   - Requires a valid HMAC-signed HttpOnly `b2m_finder_token` cookie authorized for `tagId`.
 *   - Verifies the target `scan_events` row belongs strictly to the same `finder_session_id`
 *     and `tag_id` (prevents one Finder from modifying another Finder's scan event).
 *   - Enforces active tag status (`tags.status === 'active'`).
 *   - Performs an ATOMIC conditional database UPDATE requiring:
 *       id = scanId
 *       AND tag_id = tagId
 *       AND finder_session_id = session.sid
 *       AND location_consent_status = 'pending'
 *       AND latitude IS NULL
 *       AND longitude IS NULL
 *     so concurrent requests can NEVER overwrite a finalized decision or historical coordinates.
 *   - Returns HTTP 409 Conflict when the decision has already been finalized.
 *   - Never creates a duplicate `scan_events` row and never sends a duplicate Scan Alert email.
 *   - Never falls back to IP-based geolocation and never echoes coordinates in responses.
 */
export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const validated = validateScanLocationPayload(body);
    if (!validated.valid) {
      return NextResponse.json({ error: validated.error }, { status: 400 });
    }

    const { scanId, tagId, decision, latitude, longitude } = validated;

    const cookieStore = await cookies();
    const token = cookieStore.get(FINDER_COOKIE_NAME)?.value;
    const session = verifyFinderSession(token);
    if (!session || !isFinderAuthorizedForTag(session, tagId)) {
      return NextResponse.json(
        { error: 'Unauthorized finder session. Please re-scan the tag.' },
        { status: 401 }
      );
    }

    const ip = getClientIp(request.headers);
    const rl = checkRateLimit('scan-location', `${ip}:${session.sid}`, {
      limit: 20,
      windowMs: 5 * 60 * 1000,
    });
    if (!rl.allowed) {
      return NextResponse.json(
        { error: 'Too many requests. Please wait a moment.' },
        { status: 429, headers: { 'Retry-After': String(rl.retryAfterSeconds) } }
      );
    }

    const adminSupabase = createAdminClient();

    // Ensure tag is active
    const { data: tag, error: tagErr } = await adminSupabase
      .from('tags')
      .select('id, status')
      .eq('id', tagId)
      .maybeSingle();

    if (tagErr || !tag) {
      return NextResponse.json({ error: 'Tag not found.' }, { status: 404 });
    }
    if (tag.status !== 'active') {
      return NextResponse.json({ error: 'This tag is not active.' }, { status: 403 });
    }

    // Fetch existing scan event and strictly verify ownership by this Finder session
    const { data: scanRow, error: scanErr } = await adminSupabase
      .from('scan_events')
      .select('id, tag_id, finder_session_id, latitude, longitude, location_consent_status, location_consent_at')
      .eq('id', scanId)
      .maybeSingle();

    if (scanErr || !scanRow) {
      return NextResponse.json({ error: 'Scan event not found.' }, { status: 404 });
    }

    if (!isScanOwnedByFinder(scanRow, { tagId, finderSessionId: session.sid })) {
      return NextResponse.json(
        { error: 'Forbidden: you are not authorized to update this scan event.' },
        { status: 403 }
      );
    }

    // Fast-path conflict check (also enforced atomically by the conditional UPDATE below)
    if (
      scanRow.location_consent_status !== 'pending' ||
      scanRow.latitude !== null ||
      scanRow.longitude !== null
    ) {
      return NextResponse.json(
        {
          ok: false,
          alreadyRecorded: true,
          error: 'Location consent decision has already been finalized for this scan.',
          scanId,
          decision: scanRow.location_consent_status,
          consentAt: scanRow.location_consent_at || null,
        },
        { status: 409 }
      );
    }

    const consentAt = new Date().toISOString();
    const updatePayload = {
      latitude: decision === 'granted' ? latitude : null,
      longitude: decision === 'granted' ? longitude : null,
      location_consent_status: decision,
      location_consent_at: consentAt,
      // When a Finder genuinely shares location (pending -> granted), mark the
      // existing Scan Alert unread again so the Owner does not miss the newly
      // available coordinates (if already unread, remains false without double-counting).
      ...(decision === 'granted' ? { is_read: false } : {}),
    };

    // ATOMIC conditional UPDATE: guarantees concurrent requests cannot overwrite a
    // finalized consent decision or any historical scan event containing coordinates.
    const { data: updatedRows, error: updateErr } = await adminSupabase
      .from('scan_events')
      .update(updatePayload)
      .eq('id', scanId)
      .eq('tag_id', tagId)
      .eq('finder_session_id', session.sid)
      .eq('location_consent_status', 'pending')
      .is('latitude', null)
      .is('longitude', null)
      .select('id, location_consent_status, location_consent_at');

    if (updateErr) {
      console.error('[scan/location] Atomic update error:', updateErr.message);
      return NextResponse.json({ error: 'Failed to save location preference.' }, { status: 500 });
    }

    if (!Array.isArray(updatedRows) || updatedRows.length === 0) {
      // Another concurrent request won the row lock and finalized consent first
      const { data: latestRow } = await adminSupabase
        .from('scan_events')
        .select('location_consent_status, location_consent_at')
        .eq('id', scanId)
        .eq('tag_id', tagId)
        .eq('finder_session_id', session.sid)
        .maybeSingle();

      return NextResponse.json(
        {
          ok: false,
          alreadyRecorded: true,
          error: 'Location consent decision has already been finalized for this scan.',
          scanId,
          decision: latestRow?.location_consent_status || 'pending',
          consentAt: latestRow?.location_consent_at || null,
        },
        { status: 409 }
      );
    }

    const finalized = updatedRows[0];
    return NextResponse.json({
      ok: true,
      scanId: finalized.id,
      decision: finalized.location_consent_status,
      locationShared: finalized.location_consent_status === 'granted',
      consentAt: finalized.location_consent_at || consentAt,
    });
  } catch (err) {
    console.error('[scan/location] Unexpected error:', err);
    return NextResponse.json({ error: 'Internal server error.' }, { status: 500 });
  }
}
