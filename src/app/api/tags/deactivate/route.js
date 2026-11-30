import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/server';
import { NextResponse } from 'next/server';

export async function POST(request) {
  try {
    const { tagId } = await request.json();

    if (!tagId) {
      return NextResponse.json({ error: 'Tag ID is required' }, { status: 400 });
    }

    // 1. Authenticate user
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // 2. Fetch tag with admin client to verify ownership
    const adminSupabase = createAdminClient();
    const { data: tag, error: tagError } = await adminSupabase
      .from('tags')
      .select('*')
      .eq('id', tagId)
      .single();

    if (tagError || !tag) {
      return NextResponse.json({ error: 'Tag not found' }, { status: 404 });
    }

    // Strict ownership verification: tag must belong to the authenticated customer
    if (tag.user_id !== user.id) {
      return NextResponse.json({ error: 'Forbidden: You do not own this tag' }, { status: 403 });
    }

    // Permanent deactivation guard: already deactivated tags cannot be altered
    if (tag.status === 'deactivated') {
      return NextResponse.json({ error: 'This tag is already permanently deactivated.' }, { status: 400 });
    }

    // 3. Perform permanent deactivation
    const nowIso = new Date().toISOString();
    const { data: updatedTag, error: updateError } = await adminSupabase
      .from('tags')
      .update({
        status: 'deactivated',
        deactivated_at: nowIso
      })
      .eq('id', tag.id)
      .select()
      .single();

    if (updateError) {
      console.error('Failed to deactivate tag:', updateError);
      return NextResponse.json({ error: 'Failed to deactivate tag: ' + updateError.message }, { status: 500 });
    }

    // 4. Record audit log
    try {
      await adminSupabase.from('admin_audit_logs').insert({
        admin_id: user.id,
        action: 'PERMANENT_DEACTIVATE_TAG',
        target_type: 'tag',
        target_id: tag.id,
        details: {
          previous_status: tag.status,
          deactivated_at: nowIso,
          initiated_by: 'customer'
        }
      });
    } catch (auditErr) {
      console.warn('Non-fatal: failed to record audit log for deactivation', auditErr);
    }

    return NextResponse.json({
      success: true,
      message: 'Tag permanently deactivated successfully',
      tag: updatedTag
    });

  } catch (error) {
    console.error('Deactivation API error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
