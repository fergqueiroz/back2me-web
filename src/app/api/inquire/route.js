import { createAdminClient } from '@/lib/supabase/server';
import { sendAdminInquiryNotification } from '@/lib/email-service';

export async function POST(request) {
  try {
    const body = await request.json();
    const email = typeof body?.email === 'string' ? body.email.trim() : '';
    const message = typeof body?.message === 'string' ? body.message.trim() : '';

    if (!email || !message) {
      return Response.json({ error: 'Email and message are required' }, { status: 400 });
    }

    const supabase = createAdminClient();

    const { data: inquiry, error: insertError } = await supabase
      .from('inquiries')
      .insert({ email, message })
      .select('id, email, message, created_at')
      .single();

    if (insertError || !inquiry) {
      console.error('Inquiry persistence error:', insertError);
      return Response.json({ error: 'Failed to save inquiry' }, { status: 500 });
    }

    // Strictly non-blocking admin email notification via Resend (never fails saved inquiry)
    let emailStatus = 'skipped';
    try {
      const emailResult = await sendAdminInquiryNotification(inquiry, { supabase });
      emailStatus = emailResult?.status || (emailResult?.ok ? 'sent' : 'failed');
    } catch (emailErr) {
      console.error('Non-blocking inquiry email notification error:', emailErr?.message);
      emailStatus = 'failed';
    }

    return Response.json({
      ok: true,
      inquiryId: inquiry.id,
      emailStatus,
    });
  } catch (err) {
    console.error('Inquiry error:', err);
    return Response.json({ error: 'Failed to send inquiry' }, { status: 500 });
  }
}
