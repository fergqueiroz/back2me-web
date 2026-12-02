import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/server';
import { NextResponse } from 'next/server';
import {
  isUuid,
  extractTagPhotoStoragePath,
  isTagPhotoPathOwnedBy,
  buildTagPhotoProxyUrl,
} from '@/lib/finder-session';
import {
  getClientIp,
  checkSharedQrScanAllowed,
  recordSharedQrScanMiss,
} from '@/lib/rate-limit';

const UNACTIVATED_STATUSES = ['unregistered', 'generated', 'manufactured', 'in_stock', 'sold', 'shipped'];

/**
 * Authenticated, rate-limited UUID -> QR code resolver for legacy camera-scanned
 * activation QR codes. Strictly resolves ONLY unactivated tags so active/other
 * owners' tags can never be enumerated.
 */
export async function GET(request) {
  try {
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const id = String(searchParams.get('id') || '').trim();
    if (!isUuid(id)) {
      return NextResponse.json({ error: 'Valid tag UUID is required.' }, { status: 400 });
    }

    const adminSupabase = createAdminClient();
    const ip = getClientIp(request.headers);
    const gate = await checkSharedQrScanAllowed(`activate:${user.id}:${ip}`, {
      supabase: adminSupabase,
      bucket: 'tag-activate-resolve',
      limit: 30,
      windowSeconds: 300,
      missBucket: 'tag-activate-misses',
      missLimit: 10,
    });

    if (!gate.allowed) {
      const isUnavailable = gate.reason === 'rate_limit_service_unavailable';
      return NextResponse.json(
        {
          error: isUnavailable
            ? 'Tag lookup is temporarily unavailable. Please try again in a moment.'
            : 'Too many lookup requests. Please wait a moment.',
        },
        {
          status: gate.statusCode || (isUnavailable ? 503 : 429),
          headers: { 'Retry-After': String(gate.retryAfterSeconds) },
        }
      );
    }

    let tag = null;
    let tagError = null;
    try {
      const lookupRes = await adminSupabase
        .from('tags')
        .select('qr_code, status')
        .eq('id', id)
        .maybeSingle();
      tag = lookupRes?.data ?? null;
      tagError = lookupRes?.error ?? null;
    } catch (err) {
      tagError = err;
    }

    if (tagError) {
      console.error('[tags/activate GET] Tag lookup error:', tagError?.message || tagError);
      return NextResponse.json(
        { error: 'Unable to look up this tag right now. Please try again in a moment.' },
        { status: 503, headers: { 'Retry-After': '15' } }
      );
    }

    if (!tag || !UNACTIVATED_STATUSES.includes(tag.status)) {
      await recordSharedQrScanMiss(`activate:${user.id}:${ip}`, id, {
        supabase: adminSupabase,
        missBucket: 'tag-activate-misses',
        missLimit: 10,
        missWindowSeconds: 600,
      });
      return NextResponse.json({ error: 'Unactivated tag not found.' }, { status: 404 });
    }

    return NextResponse.json({ qrCode: tag.qr_code });
  } catch (err) {
    console.error('[tags/activate GET] Error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const { qrCode, assignedTo, category, ownerMessage, medicalInfo, photoUrl, phone } = await request.json();

    if (!qrCode) {
      return NextResponse.json({ error: 'QR Code is required' }, { status: 400 });
    }

    // 1. Get current authenticated user
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // 2. Use admin client to bypass RLS for checking and updating the unregistered tag
    const adminSupabase = createAdminClient();

    // Check if tag exists and is unregistered
    const { data: tag, error: tagError } = await adminSupabase
      .from('tags')
      .select('*')
      .eq('qr_code', qrCode.toUpperCase().trim())
      .single();

    if (tagError || !tag) {
      return NextResponse.json({ error: 'Invalid QR Code. Please check the code on your tag.' }, { status: 404 });
    }

    // Permanently block reactivation or reassignment of deactivated tags
    if (tag.status === 'deactivated') {
      return NextResponse.json(
        { error: 'This tag has been permanently deactivated and cannot be reactivated or reassigned.' },
        { status: 400 }
      );
    }

    const unactivatedStatuses = ['unregistered', 'generated', 'manufactured', 'in_stock', 'sold', 'shipped'];
    if (!unactivatedStatuses.includes(tag.status)) {
      return NextResponse.json({ error: 'This tag has already been activated.' }, { status: 400 });
    }

    // Check user's tag limit
    const { data: profile } = await adminSupabase
      .from('profiles')
      .select('tag_limit')
      .eq('id', user.id)
      .single();

    // Slot count: all customer-owned Not Activated and Active tags, excluding Deactivated tags
    const { count: slotsUsed } = await adminSupabase
      .from('tags')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', user.id)
      .neq('status', 'deactivated');

    if (profile && slotsUsed >= profile.tag_limit) {
      return NextResponse.json(
        { error: `You have reached your limit of ${profile.tag_limit} tag slots on your current plan.` },
        { status: 403 }
      );
    }

    // Validate optional photo path belongs strictly to the activating user
    let safePhotoUrl = null;
    if (photoUrl) {
      const extractedPath = extractTagPhotoStoragePath(photoUrl);
      if (!extractedPath || !isTagPhotoPathOwnedBy(extractedPath, user.id, { allowLegacyRootFile: false })) {
        return NextResponse.json(
          { error: 'Invalid photo reference. Please re-upload your tag photo.' },
          { status: 400 }
        );
      }
      safePhotoUrl = buildTagPhotoProxyUrl(tag.id, extractedPath);
    }

    // 3. Activate the tag
    const { data: updatedTag, error: updateError } = await adminSupabase
      .from('tags')
      .update({
        user_id: user.id,
        status: 'active',
        assigned_to: assignedTo || null,
        category: category || null,
        owner_message: ownerMessage || null,
        medical_info: medicalInfo || null,
        photo_url: safePhotoUrl,
        phone: phone || null,
        activated_at: new Date().toISOString()
      })
      .eq('id', tag.id)
      .select()
      .single();

    if (updateError) {
      console.error('Failed to activate tag:', updateError);
      return NextResponse.json({ error: 'Failed to activate tag' }, { status: 500 });
    }

    return NextResponse.json({ success: true, tag: updatedTag });

  } catch (error) {
    console.error('Activation error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
