import { NextResponse } from 'next/server';
import { createClient, createAdminClient } from '@/lib/supabase/server';
import { isValidUuid } from '@/lib/owner-notifications';

/**
 * Authenticated Owner-only endpoint to advance a chat session's persistent read watermark.
 *
 * Security & correctness guarantees:
 *   - Verifies authenticated user via Supabase session cookies (`auth.getUser()`).
 *   - Never accepts a client-supplied timestamp — only a persisted Finder `messageId`.
 *   - Delegates to the atomic, service_role-only Postgres RPC
 *     `advance_chat_session_read_watermark(p_session_id, p_owner_id, p_last_displayed_message_id)`,
 *     which enforces tag ownership, session membership, `sender_type = 'finder'`,
 *     and monotonic `GREATEST` updates so watermarks never move backward and can
 *     never mark concurrent/future messages read.
 */
export async function POST(request) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Authentication required.' }, { status: 401 });
    }

    const body = await request.json().catch(() => ({}));
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    const lastDisplayedMessageId =
      typeof body.lastDisplayedMessageId === 'string' ? body.lastDisplayedMessageId.trim() : '';

    if (!isValidUuid(sessionId) || !isValidUuid(lastDisplayedMessageId)) {
      return NextResponse.json(
        { error: 'Valid sessionId and lastDisplayedMessageId are required.' },
        { status: 400 }
      );
    }

    const adminSupabase = createAdminClient();
    const { data: updatedWatermark, error: rpcError } = await adminSupabase.rpc(
      'advance_chat_session_read_watermark',
      {
        p_session_id: sessionId,
        p_owner_id: user.id,
        p_last_displayed_message_id: lastDisplayedMessageId,
      }
    );

    if (rpcError) {
      console.error('[chat/owner/read] RPC error:', rpcError.message);
      return NextResponse.json({ error: 'Failed to update read status.' }, { status: 500 });
    }

    if (!updatedWatermark) {
      return NextResponse.json(
        { error: 'Conversation or message not found for your account.' },
        { status: 404 }
      );
    }

    return NextResponse.json({
      ok: true,
      sessionId,
      ownerLastReadAt: updatedWatermark,
    });
  } catch (err) {
    console.error('[chat/owner/read] Unexpected error:', err);
    return NextResponse.json({ error: 'Internal server error.' }, { status: 500 });
  }
}
