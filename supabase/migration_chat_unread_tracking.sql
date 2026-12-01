-- =============================================================================
-- BACK2ME GLOBAL — ADDITIVE CHAT UNREAD WATERMARK & EMAIL COOLDOWN MIGRATION
-- =============================================================================
-- AUTHORIZED TARGET EXCLUSIVELY:
--   Project:    back2me-development
--   Project ID: lufwrwiguzoaxvyjlaep
--
-- Verify in the Supabase Dashboard URL bar that your active project ref is
-- `lufwrwiguzoaxvyjlaep` BEFORE clicking Run. Do NOT run on production.
--
-- Safe, additive, idempotent migration (preserves all existing RLS policies,
-- column-level grants, and existing development data).
--
-- Adds:
--   1. public.chat_sessions.owner_last_read_at (TIMESTAMPTZ, nullable)
--   2. public.idx_messages_unread_lookup index for fast unread counting
--   3. public.notification_email_cooldowns (service_role only, RLS enabled)
--   4. Three service_role-only atomic functions:
--      - public.advance_chat_session_read_watermark(uuid, uuid, uuid)
--      - public.claim_owner_notification_email(text, text, uuid, text, uuid, integer)
--      - public.release_owner_notification_email_claim(text, uuid)
-- =============================================================================

BEGIN;

-- 1. Persistent monotonic read watermark per chat session
ALTER TABLE public.chat_sessions
  ADD COLUMN IF NOT EXISTS owner_last_read_at timestamp with time zone;

-- 2. Composite index for efficient unread Finder message lookups
CREATE INDEX IF NOT EXISTS idx_messages_unread_lookup
  ON public.messages USING btree (tag_id, finder_session_id, sender_type, created_at);

-- 3. Concurrency-safe cooldown & deduplication table for Owner notification emails
CREATE TABLE IF NOT EXISTS public.notification_email_cooldowns (
  dedupe_key text NOT NULL,
  notification_type text NOT NULL,
  tag_id uuid NOT NULL,
  finder_session_id text NOT NULL,
  last_claimed_at timestamp with time zone DEFAULT now() NOT NULL,
  last_event_id uuid,
  email_count integer DEFAULT 1 NOT NULL,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT notification_email_cooldowns_pkey PRIMARY KEY (dedupe_key),
  CONSTRAINT notification_email_cooldowns_tag_id_fkey FOREIGN KEY (tag_id) REFERENCES public.tags(id) ON DELETE CASCADE,
  CONSTRAINT notification_email_cooldowns_type_check CHECK ((notification_type = ANY (ARRAY['owner_scan_alert'::text, 'owner_message_alert'::text])))
);

ALTER TABLE public.notification_email_cooldowns ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role only for notification email cooldowns" ON public.notification_email_cooldowns;
CREATE POLICY "Service role only for notification email cooldowns"
  ON public.notification_email_cooldowns FOR ALL
  USING (false);

REVOKE ALL ON TABLE public.notification_email_cooldowns FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.notification_email_cooldowns TO service_role;

-- 4. Atomic, monotonic read-watermark advancer (bound to an actual displayed Finder message)
--    - Enforces tag ownership (`t.user_id = p_owner_id`).
--    - Enforces message membership in the exact session (`sender_type = 'finder'`).
--    - Uses the persisted message's `created_at` (never NOW() or client timestamps).
--    - Never moves backward (`GREATEST`) and can never mark future messages read.
CREATE OR REPLACE FUNCTION public.advance_chat_session_read_watermark(
  p_session_id uuid,
  p_owner_id uuid,
  p_last_displayed_message_id uuid
)
RETURNS timestamp with time zone
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_msg_created_at timestamp with time zone;
  v_updated_watermark timestamp with time zone;
BEGIN
  IF p_session_id IS NULL OR p_owner_id IS NULL OR p_last_displayed_message_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT m.created_at
    INTO v_msg_created_at
    FROM public.chat_sessions cs
    JOIN public.tags t
      ON t.id = cs.tag_id
     AND t.user_id = p_owner_id
    JOIN public.messages m
      ON m.id = p_last_displayed_message_id
     AND m.tag_id = cs.tag_id
     AND m.finder_session_id = cs.finder_session_id
     AND m.sender_type = 'finder'
   WHERE cs.id = p_session_id
   LIMIT 1;

  IF v_msg_created_at IS NULL THEN
    RETURN NULL;
  END IF;

  UPDATE public.chat_sessions
     SET owner_last_read_at = GREATEST(
       COALESCE(owner_last_read_at, '-infinity'::timestamp with time zone),
       v_msg_created_at
     )
   WHERE id = p_session_id
  RETURNING owner_last_read_at INTO v_updated_watermark;

  RETURN v_updated_watermark;
END;
$function$;

REVOKE ALL ON FUNCTION public.advance_chat_session_read_watermark(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.advance_chat_session_read_watermark(uuid, uuid, uuid) TO service_role;

-- 5. Atomic cooldown claim for Owner notification emails (single-statement upsert)
--    Guarantees at most one concurrent caller wins the cooldown window per dedupe_key.
CREATE OR REPLACE FUNCTION public.claim_owner_notification_email(
  p_dedupe_key text,
  p_notification_type text,
  p_tag_id uuid,
  p_finder_session_id text,
  p_event_id uuid,
  p_cooldown_seconds integer
)
RETURNS TABLE (
  claimed boolean,
  email_count integer,
  last_claimed_at timestamp with time zone
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_count integer;
  v_claimed_at timestamp with time zone;
  v_cooldown integer := GREATEST(COALESCE(p_cooldown_seconds, 0), 0);
BEGIN
  INSERT INTO public.notification_email_cooldowns (
    dedupe_key,
    notification_type,
    tag_id,
    finder_session_id,
    last_claimed_at,
    last_event_id,
    email_count
  )
  VALUES (
    p_dedupe_key,
    p_notification_type,
    p_tag_id,
    p_finder_session_id,
    NOW(),
    p_event_id,
    1
  )
  ON CONFLICT (dedupe_key) DO UPDATE
    SET last_claimed_at = NOW(),
        last_event_id = EXCLUDED.last_event_id,
        email_count = public.notification_email_cooldowns.email_count + 1
  WHERE public.notification_email_cooldowns.last_claimed_at <= NOW() - make_interval(secs => v_cooldown)
  RETURNING
    public.notification_email_cooldowns.email_count,
    public.notification_email_cooldowns.last_claimed_at
  INTO v_count, v_claimed_at;

  IF FOUND THEN
    RETURN QUERY SELECT true, v_count, v_claimed_at;
  ELSE
    RETURN QUERY SELECT false, NULL::integer, NULL::timestamp with time zone;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.claim_owner_notification_email(text, text, uuid, text, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_owner_notification_email(text, text, uuid, text, uuid, integer) TO service_role;

-- 6. Release a cooldown claim if a transient delivery error occurred for that exact event
CREATE OR REPLACE FUNCTION public.release_owner_notification_email_claim(
  p_dedupe_key text,
  p_event_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_deleted integer := 0;
  v_updated integer := 0;
BEGIN
  IF p_dedupe_key IS NULL OR p_event_id IS NULL THEN
    RETURN false;
  END IF;

  DELETE FROM public.notification_email_cooldowns
   WHERE dedupe_key = p_dedupe_key
     AND last_event_id = p_event_id
     AND email_count <= 1;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  IF v_deleted > 0 THEN
    RETURN true;
  END IF;

  UPDATE public.notification_email_cooldowns
     SET email_count = GREATEST(email_count - 1, 0),
         last_claimed_at = '-infinity'::timestamp with time zone
   WHERE dedupe_key = p_dedupe_key
     AND last_event_id = p_event_id
     AND email_count > 1;
  GET DIAGNOSTICS v_updated = ROW_COUNT;

  RETURN v_updated > 0;
END;
$function$;

REVOKE ALL ON FUNCTION public.release_owner_notification_email_claim(text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_owner_notification_email_claim(text, uuid) TO service_role;

COMMIT;
