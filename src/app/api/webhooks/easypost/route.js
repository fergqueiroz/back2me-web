import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/server';
import EasyPostClient from '@easypost/api';

export const dynamic = 'force-dynamic';

function getEasyPostValidatorClient() {
  return new EasyPostClient(process.env.EASYPOST_API_KEY || 'easypost-webhook-verifier');
}

export async function POST(request) {
  const webhookSecret = (process.env.EASYPOST_WEBHOOK_SECRET || '').trim();
  if (!webhookSecret) {
    console.error('[EasyPost Webhook] ❌ EASYPOST_WEBHOOK_SECRET is not configured — failing closed');
    return NextResponse.json(
      { error: 'Webhook verification is not configured' },
      { status: 503 }
    );
  }

  let event;
  try {
    const rawBodyBuffer = Buffer.from(await request.arrayBuffer());
    const headers = Object.fromEntries(request.headers.entries());
    const easypost = getEasyPostValidatorClient();

    // Official @easypost/api HMAC-SHA256 webhook signature verification
    event = easypost.Utils.validateWebhook(rawBodyBuffer, headers, webhookSecret);
  } catch (sigError) {
    console.error('[EasyPost Webhook] ⚠️ Signature verification failed:', sigError?.message || 'Invalid signature');
    return NextResponse.json({ error: 'Invalid webhook signature' }, { status: 401 });
  }

  try {
    if (event?.description === 'tracker.updated') {
      const tracker = event.result;
      const trackingCode = tracker?.tracking_code;
      const status = tracker?.status; // 'unknown', 'pre_transit', 'in_transit', 'out_for_delivery', 'delivered', 'available_for_pickup', 'return_to_sender', 'failure', 'cancelled', 'error'

      let back2meStatus = 'label_generated';
      if (['in_transit', 'out_for_delivery'].includes(status)) {
        back2meStatus = 'in_transit';
      } else if (status === 'delivered') {
        back2meStatus = 'delivered';
      }

      if (trackingCode && back2meStatus !== 'label_generated') {
        const adminClient = createAdminClient();
        await adminClient
          .from('shipments')
          .update({ status: back2meStatus })
          .eq('tracking_code', trackingCode);

        console.log(`[EasyPost Webhook] Updated tracking ${trackingCode} to ${back2meStatus}`);
      }
    }

    return NextResponse.json({ received: true });
  } catch (error) {
    console.error('[EasyPost Webhook] Error:', error);
    return NextResponse.json({ error: 'Webhook handler failed' }, { status: 500 });
  }
}
