import { createClient, createAdminClient } from '@/lib/supabase/server';
import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import {
  FINDER_COOKIE_NAME,
  verifyFinderSession,
  isFinderAuthorizedForTag,
} from '@/lib/finder-session';

export async function GET(request, { params }) {
  try {
    const { shipmentId } = await params;
    const adminSupabase = createAdminClient();

    const { data: shipment, error } = await adminSupabase
      .from('shipments')
      .select('id, tag_id, owner_id, chat_session_id, tracking_code, label_url, status')
      .eq('id', shipmentId)
      .single();

    if (error || !shipment || !shipment.tracking_code) {
      return NextResponse.json({ error: 'Label not found' }, { status: 404 });
    }

    // Authorize: tag owner, admin/support, or finder holding signed session for this shipment's tag
    let authorized = false;
    const userSupabase = await createClient();
    const { data: { user } } = await userSupabase.auth.getUser();
    if (user) {
      if (user.id === shipment.owner_id) {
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
      const cookieStore = await cookies();
      const finderSession = verifyFinderSession(cookieStore.get(FINDER_COOKIE_NAME)?.value);
      if (isFinderAuthorizedForTag(finderSession, shipment.tag_id)) {
        authorized = true;
      }
    }

    if (!authorized) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    // Determine carrier from EasyPost shipment data (stored in our record)
    // We'll also check what carrier is associated
    const { data: fullShipment } = await adminSupabase
      .from('shipments')
      .select('easypost_shipment_id')
      .eq('id', shipmentId)
      .single();

    let carrier = 'USPS'; // default
    if (fullShipment?.easypost_shipment_id) {
      try {
        const EasyPostClient = (await import('@easypost/api')).default;
        const easypost = new EasyPostClient(process.env.EASYPOST_API_KEY);
        const ep = await easypost.Shipment.retrieve(fullShipment.easypost_shipment_id);
        if (ep.selected_rate?.carrier) {
          carrier = ep.selected_rate.carrier;
        }
      } catch (e) {
        console.log('[Label API] Could not fetch carrier from EasyPost, using default');
      }
    }

    return NextResponse.json({
      tracking_code: shipment.tracking_code,
      label_url: shipment.label_url,
      status: shipment.status,
      carrier
    });
  } catch (err) {
    console.error('[Label API] Error:', err);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
