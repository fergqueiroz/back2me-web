-- =============================================================================
-- BACK2ME GLOBAL — ADDITIVE FINDER LOCATION CONSENT & OWNER PROJECTION MIGRATION
-- =============================================================================
-- AUTHORIZED TARGET EXCLUSIVELY:
--   Project:    back2me-development
--   Project ID: lufwrwiguzoaxvyjlaep
--
-- Verify in the Supabase Dashboard URL bar that your active project ref is
-- `lufwrwiguzoaxvyjlaep` BEFORE clicking Run. Do NOT run on production.
--
-- Safe, additive, idempotent migration:
--   1. Preserves all historical public.scan_events records and coordinates
--      without deleting coordinates or retroactively marking consent as granted.
--   2. Adds explicit consent columns + CHECK constraint to public.scan_events:
--        - location_consent_status (TEXT NOT NULL DEFAULT 'pending')
--        - location_consent_at (TIMESTAMPTZ, nullable)
--   3. Locks down public.scan_events completely from PUBLIC, anon, and
--      authenticated, and removes public.scan_events from supabase_realtime so
--      unconsented historical coordinates can NEVER be read by Owners via
--      direct DB queries, PostgREST, or Realtime payloads.
--   4. Creates a consent-safe owner projection table public.owner_scan_alerts
--      (RLS-protected, SELECT-only for authenticated, published to
--      supabase_realtime) with a database-level CHECK constraint guaranteeing
--      latitude and longitude are ALWAYS NULL unless location_consent_status =
--      'granted', synced automatically from public.scan_events via trigger.
--   5. Adds an authenticated SECURITY DEFINER RPC mark_owner_scans_read(uuid[])
--      so Owners can mark their own scan alerts as read without direct UPDATE
--      access to public.scan_events.
-- =============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Additive consent columns & constraint on public.scan_events
--    (Does NOT modify or delete any historical latitude/longitude data)
-- ---------------------------------------------------------------------------
ALTER TABLE public.scan_events
  ADD COLUMN IF NOT EXISTS location_consent_status text DEFAULT 'pending'::text NOT NULL;

ALTER TABLE public.scan_events
  ADD COLUMN IF NOT EXISTS location_consent_at timestamp with time zone;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint c
      JOIN pg_class r ON r.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = r.relnamespace
     WHERE n.nspname = 'public'
       AND r.relname = 'scan_events'
       AND c.conname = 'scan_events_location_consent_status_check'
  ) THEN
    ALTER TABLE public.scan_events
      ADD CONSTRAINT scan_events_location_consent_status_check
      CHECK ((location_consent_status = ANY (ARRAY['pending'::text, 'granted'::text, 'declined'::text, 'dismissed'::text, 'unavailable'::text])));
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- 2. Consent-safe Owner projection table: public.owner_scan_alerts
--    - Excludes unconsented historical coordinates, city, country, and
--      finder_session_id.
--    - Enforces at the DB level that coordinates are NULL whenever
--      location_consent_status <> 'granted'.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.owner_scan_alerts (
  id uuid PRIMARY KEY REFERENCES public.scan_events(id) ON DELETE CASCADE,
  tag_id uuid NOT NULL REFERENCES public.tags(id) ON DELETE CASCADE,
  latitude double precision,
  longitude double precision,
  is_read boolean NOT NULL DEFAULT false,
  location_consent_status text NOT NULL DEFAULT 'pending'::text,
  location_consent_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT owner_scan_alerts_location_consent_status_check
    CHECK ((location_consent_status = ANY (ARRAY['pending'::text, 'granted'::text, 'declined'::text, 'dismissed'::text, 'unavailable'::text]))),
  CONSTRAINT owner_scan_alerts_consented_coords_check
    CHECK ((location_consent_status = 'granted'::text OR (latitude IS NULL AND longitude IS NULL)))
);

CREATE INDEX IF NOT EXISTS idx_owner_scan_alerts_tag_id
  ON public.owner_scan_alerts USING btree (tag_id);

CREATE INDEX IF NOT EXISTS idx_owner_scan_alerts_created_at
  ON public.owner_scan_alerts USING btree (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_owner_scan_alerts_unread
  ON public.owner_scan_alerts USING btree (tag_id, is_read)
  WHERE (is_read = false);

ALTER TABLE public.owner_scan_alerts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Owners read own scan alerts" ON public.owner_scan_alerts;
CREATE POLICY "Owners read own scan alerts"
  ON public.owner_scan_alerts
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
        FROM public.tags
       WHERE tags.id = owner_scan_alerts.tag_id
         AND tags.user_id = auth.uid()
    )
  );

REVOKE ALL ON TABLE public.owner_scan_alerts FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.owner_scan_alerts TO authenticated;
GRANT ALL ON TABLE public.owner_scan_alerts TO service_role;

-- ---------------------------------------------------------------------------
-- 3. One-way sync trigger from public.scan_events -> public.owner_scan_alerts
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sync_owner_scan_alert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_has_granted_coords boolean := (
    NEW.location_consent_status = 'granted'
    AND NEW.latitude IS NOT NULL
    AND NEW.longitude IS NOT NULL
    AND NEW.latitude BETWEEN -90 AND 90
    AND NEW.longitude BETWEEN -180 AND 180
  );
BEGIN
  INSERT INTO public.owner_scan_alerts (
    id,
    tag_id,
    latitude,
    longitude,
    is_read,
    location_consent_status,
    location_consent_at,
    created_at
  )
  VALUES (
    NEW.id,
    NEW.tag_id,
    CASE WHEN v_has_granted_coords THEN NEW.latitude ELSE NULL END,
    CASE WHEN v_has_granted_coords THEN NEW.longitude ELSE NULL END,
    COALESCE(NEW.is_read, false),
    NEW.location_consent_status,
    NEW.location_consent_at,
    COALESCE(NEW.created_at, now())
  )
  ON CONFLICT (id) DO UPDATE SET
    tag_id = EXCLUDED.tag_id,
    latitude = EXCLUDED.latitude,
    longitude = EXCLUDED.longitude,
    is_read = EXCLUDED.is_read,
    location_consent_status = EXCLUDED.location_consent_status,
    location_consent_at = EXCLUDED.location_consent_at,
    created_at = EXCLUDED.created_at;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_owner_scan_alert() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_owner_scan_alert() TO service_role;

DROP TRIGGER IF EXISTS trg_sync_owner_scan_alert ON public.scan_events;
CREATE TRIGGER trg_sync_owner_scan_alert
  AFTER INSERT OR UPDATE ON public.scan_events
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_owner_scan_alert();

-- ---------------------------------------------------------------------------
-- 4. Idempotent backfill of public.owner_scan_alerts from existing scan_events
--    (Preserves historical public.scan_events untouched; strips unconsented
--    coordinates from the Owner projection)
-- ---------------------------------------------------------------------------
INSERT INTO public.owner_scan_alerts (
  id,
  tag_id,
  latitude,
  longitude,
  is_read,
  location_consent_status,
  location_consent_at,
  created_at
)
SELECT
  se.id,
  se.tag_id,
  CASE
    WHEN se.location_consent_status = 'granted'
     AND se.latitude IS NOT NULL
     AND se.longitude IS NOT NULL
     AND se.latitude BETWEEN -90 AND 90
     AND se.longitude BETWEEN -180 AND 180
    THEN se.latitude
    ELSE NULL
  END,
  CASE
    WHEN se.location_consent_status = 'granted'
     AND se.latitude IS NOT NULL
     AND se.longitude IS NOT NULL
     AND se.latitude BETWEEN -90 AND 90
     AND se.longitude BETWEEN -180 AND 180
    THEN se.longitude
    ELSE NULL
  END,
  COALESCE(se.is_read, false),
  se.location_consent_status,
  se.location_consent_at,
  COALESCE(se.created_at, now())
FROM public.scan_events se
ON CONFLICT (id) DO UPDATE SET
  tag_id = EXCLUDED.tag_id,
  latitude = EXCLUDED.latitude,
  longitude = EXCLUDED.longitude,
  is_read = EXCLUDED.is_read,
  location_consent_status = EXCLUDED.location_consent_status,
  location_consent_at = EXCLUDED.location_consent_at,
  created_at = EXCLUDED.created_at;

-- ---------------------------------------------------------------------------
-- 5. Authenticated RPC for marking Owner scan alerts as read
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.mark_owner_scans_read(p_scan_ids uuid[])
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_updated integer := 0;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;

  IF p_scan_ids IS NULL OR COALESCE(array_length(p_scan_ids, 1), 0) = 0 THEN
    RETURN 0;
  END IF;

  UPDATE public.scan_events se
     SET is_read = true
   WHERE se.id = ANY(p_scan_ids)
     AND se.is_read IS DISTINCT FROM true
     AND EXISTS (
       SELECT 1
         FROM public.tags t
        WHERE t.id = se.tag_id
          AND t.user_id = v_uid
     );

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated;
END;
$$;

REVOKE ALL ON FUNCTION public.mark_owner_scans_read(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mark_owner_scans_read(uuid[]) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 6. Lock down public.scan_events from direct Owner/anon/PUBLIC access
--    (including explicit revocation of all column-level privileges such as
--    UPDATE(is_read)) and switch Supabase Realtime from scan_events to
--    owner_scan_alerts
-- ---------------------------------------------------------------------------
ALTER TABLE public.scan_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Owners read own scans" ON public.scan_events;
DROP POLICY IF EXISTS "Owners update own scans" ON public.scan_events;

-- Explicitly revoke the previously granted column-level UPDATE(is_read) privilege
-- and any other column-level privileges across every column of public.scan_events
REVOKE ALL (is_read) ON TABLE public.scan_events FROM PUBLIC, anon, authenticated;

DO $$
DECLARE
  v_col record;
BEGIN
  FOR v_col IN
    SELECT a.attname
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname = 'scan_events'
       AND a.attnum > 0
       AND NOT a.attisdropped
  LOOP
    EXECUTE format(
      'REVOKE ALL (%I) ON TABLE public.scan_events FROM PUBLIC, anon, authenticated;',
      v_col.attname
    );
  END LOOP;
END
$$;

REVOKE ALL ON TABLE public.scan_events FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.scan_events TO service_role;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_publication_tables
     WHERE pubname = 'supabase_realtime'
       AND schemaname = 'public'
       AND tablename = 'scan_events'
  ) THEN
    ALTER PUBLICATION supabase_realtime DROP TABLE public.scan_events;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_publication_tables
     WHERE pubname = 'supabase_realtime'
       AND schemaname = 'public'
       AND tablename = 'owner_scan_alerts'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.owner_scan_alerts;
  END IF;
END
$$;

COMMIT;
