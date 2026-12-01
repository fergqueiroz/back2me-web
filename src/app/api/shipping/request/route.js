import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { createAdminClient } from '@/lib/supabase/server';
import {
  FINDER_COOKIE_NAME,
  isUuid,
  verifyFinderSession,
  isFinderAuthorizedForTag,
} from '@/lib/finder-session';
import { getClientIp, checkRateLimit } from '@/lib/rate-limit';

export async function POST(request) {
  try {
    const { tagId, finderAddress, parcelSize } = await request.json();

    if (!isUuid(tagId) || !finderAddress || !finderAddress.street1 || !finderAddress.city || !finderAddress.zip) {
      return NextResponse.json({ error: 'Missing required shipment details.' }, { status: 400 });
    }

    const ip = getClientIp(request.headers);
    const rl = checkRateLimit('shipping-request', `${ip}:${tagId}`, {
      limit: 5,
      windowMs: 15 * 60 * 1000,
    });
    if (!rl.allowed) {
      return NextResponse.json(
        { error: 'Too many shipping requests. Please try again later.' },
        { status: 429, headers: { 'Retry-After': String(rl.retryAfterSeconds) } }
      );
    }

    // Verify server-signed finder session cookie bound to this tag
    const cookieStore = await cookies();
    const finderToken = cookieStore.get(FINDER_COOKIE_NAME)?.value;
    const finderSession = verifyFinderSession(finderToken);

    if (!finderSession || !isFinderAuthorizedForTag(finderSession, tagId)) {
      return NextResponse.json(
        { error: 'Unauthorized session. Please re-scan the tag to submit a return request.' },
        { status: 401 }
      );
    }

    const adminSupabase = createAdminClient();

    // 1. Verify tag exists, has an owner, and is strictly `active`
    const { data: tag, error: tagErr } = await adminSupabase
      .from('tags')
      .select('id, user_id, status')
      .eq('id', tagId)
      .maybeSingle();

    if (tagErr || !tag) {
      return NextResponse.json({ error: 'Tag not found.' }, { status: 404 });
    }

    if (tag.status !== 'active' || !tag.user_id) {
      return NextResponse.json(
        { error: 'Return shipping requests are only allowed for active tags.' },
        { status: 403 }
      );
    }

    // 2. Verify chat session status for this finder (block closed conversations)
    let { data: chatSession } = await adminSupabase
      .from('chat_sessions')
      .select('id, status')
      .eq('tag_id', tagId)
      .eq('finder_session_id', finderSession.sid)
      .maybeSingle();

    if (chatSession && chatSession.status === 'closed') {
      return NextResponse.json(
        { error: 'This conversation has been closed by the owner.' },
        { status: 403 }
      );
    }

    if (!chatSession) {
      const { data: createdSession } = await adminSupabase
        .from('chat_sessions')
        .insert({
          tag_id: tagId,
          finder_session_id: finderSession.sid,
          status: 'active',
        })
        .select('id, status')
        .single();
      chatSession = createdSession;
    }

    const allowedSizes = ['envelope', 'small', 'medium', 'large'];
    const safeParcelSize = allowedSizes.includes(parcelSize) ? parcelSize : 'small';
    const sanitizedAddress = {
      name: String(finderAddress.name || '').trim().slice(0, 120),
      street1: String(finderAddress.street1 || '').trim().slice(0, 200),
      city: String(finderAddress.city || '').trim().slice(0, 100),
      state: String(finderAddress.state || '').trim().slice(0, 50),
      zip: String(finderAddress.zip || '').trim().slice(0, 30),
      country: String(finderAddress.country || 'US').trim().slice(0, 10),
      parcel_size: safeParcelSize,
    };

    // 3. Update existing pending request for this same finder session (never overwrite another finder's request)
    const { data: existingShipment } = await adminSupabase
      .from('shipments')
      .select('id')
      .eq('tag_id', tagId)
      .eq('chat_session_id', chatSession?.id)
      .eq('status', 'awaiting_owner_payment')
      .maybeSingle();

    if (existingShipment) {
      const { error: updateErr } = await adminSupabase
        .from('shipments')
        .update({ finder_address: sanitizedAddress, updated_at: new Date().toISOString() })
        .eq('id', existingShipment.id);

      if (updateErr) {
        return NextResponse.json({ error: 'Failed to update existing request.' }, { status: 500 });
      }

      return NextResponse.json({ success: true, shipmentId: existingShipment.id });
    }

    // 4. Create the Shipment Request
    const { data: shipment, error: insertError } = await adminSupabase
      .from('shipments')
      .insert({
        tag_id: tagId,
        owner_id: tag.user_id,
        chat_session_id: chatSession?.id || null,
        finder_address: sanitizedAddress,
        status: 'awaiting_owner_payment',
      })
      .select('id')
      .single();

    if (insertError) {
      console.error('Shipment DB Error:', insertError);
      return NextResponse.json({ error: 'Failed to create shipment request.' }, { status: 500 });
    }

    // 5. Notify owner in the associated finder chat thread using valid schema columns
    if (chatSession?.id) {
      await adminSupabase.from('messages').insert({
        tag_id: tagId,
        finder_session_id: finderSession.sid,
        sender_type: 'finder',
        type: 'text',
        content: {
          text: '📦 I have submitted a Mail It Back shipping request! Please check your Owner Dashboard to review shipping rates and generate a prepaid label.',
        },
      });
    }

    return NextResponse.json({ success: true, shipmentId: shipment.id });
  } catch (error) {
    console.error('Route error:', error);
    return NextResponse.json({ error: 'Internal server error.' }, { status: 500 });
  }
}
