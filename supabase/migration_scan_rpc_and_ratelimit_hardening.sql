-- =============================================================================
-- BACK2ME GLOBAL — SCAN RPC LOCKDOWN & SHARED POSTGRESQL RATE LIMITING MIGRATION
-- =============================================================================
-- AUTHORIZED TARGET EXCLUSIVELY (DO NOT RUN ON PRODUCTION WITHOUT SEPARATE APPROVAL):
--   Project:    back2me-development
--   Project ID: lufwrwiguzoaxvyjlaep
--
-- Purpose:
--   1. Restrict public.get_public_tag_scan(text) and
--      public.get_public_tag_emergency_contacts(text) strictly to server-side
--      `service_role` execution so anonymous/authenticated callers cannot bypass
--      Next.js or Vercel Firewall rate limiting via direct Supabase RPC calls.
--   2. Create `public.scan_rate_limits` (`service_role` only, RLS enabled with
--      zero client policies) storing ONLY 64-char keyed HMAC-SHA256 hashes of IP
--      keys and attempted QR identifiers (zero raw IPs or raw QR codes).
--   3. Add atomic `SECURITY DEFINER` RPCs for cross-instance, cold-start-proof
--      rate limiting, QR enumeration blocking, and bounded retention cleanup.
--
-- Safety:
--   - Strictly additive & idempotent; preserves all existing tables, tags,
--     active Finder chat sessions, scan_events, owner_scan_alerts, and profiles.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. Shared PostgreSQL Rate-Limit Table (service_role only; zero raw IPs/QRs)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.scan_rate_limits (
  bucket text NOT NULL,
  key_hash text NOT NULL,
  hit_count integer NOT NULL DEFAULT 0,
  missed_hashes text[] NOT NULL DEFAULT '{}'::text[],
  window_started_at timestamp with time zone NOT NULL DEFAULT now(),
  window_expires_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT scan_rate_limits_pkey PRIMARY KEY (bucket, key_hash),
  CONSTRAINT scan_rate_limits_key_hash_len_check CHECK ((length(key_hash) = 64)),
  CONSTRAINT scan_rate_limits_hit_count_check CHECK ((hit_count >= 0)),
  CONSTRAINT scan_rate_limits_missed_hashes_bound_check CHECK ((COALESCE(array_length(missed_hashes, 1), 0) <= 50))
);

CREATE INDEX IF NOT EXISTS idx_scan_rate_limits_expires_at
  ON public.scan_rate_limits USING btree (window_expires_at);

ALTER TABLE public.scan_rate_limits ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.scan_rate_limits FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.scan_rate_limits TO service_role;

-- -----------------------------------------------------------------------------
-- 2. Atomic Shared Rate-Limit Check & Consume RPC (service_role only)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.check_and_consume_scan_rate_limit(
  p_bucket text,
  p_key_hash text,
  p_limit integer DEFAULT 60,
  p_window_seconds integer DEFAULT 300,
  p_miss_bucket text DEFAULT 'qr-enum-misses',
  p_miss_limit integer DEFAULT 10
)
RETURNS TABLE (
  allowed boolean,
  reason text,
  remaining integer,
  retry_after_seconds integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_now timestamp with time zone := now();
  v_limit integer := GREATEST(COALESCE(p_limit, 60), 1);
  v_window_seconds integer := GREATEST(COALESCE(p_window_seconds, 300), 1);
  v_miss_limit integer := GREATEST(COALESCE(p_miss_limit, 10), 1);
  v_miss_count integer := 0;
  v_miss_expires timestamp with time zone;
  v_hit_count integer := 0;
  v_expires_at timestamp with time zone;
BEGIN
  IF p_bucket IS NULL OR btrim(p_bucket) = '' THEN
    RAISE EXCEPTION 'Invalid rate-limit bucket';
  END IF;
  IF p_key_hash IS NULL OR p_key_hash !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Rate-limit key must be a 64-char hex HMAC digest';
  END IF;

  -- 1. Check shared QR enumeration miss block first (without incrementing general hit counter)
  IF p_miss_bucket IS NOT NULL AND btrim(p_miss_bucket) <> '' THEN
    SELECT COALESCE(array_length(s.missed_hashes, 1), 0), s.window_expires_at
      INTO v_miss_count, v_miss_expires
      FROM public.scan_rate_limits s
     WHERE s.bucket = p_miss_bucket
       AND s.key_hash = p_key_hash
       AND s.window_expires_at > v_now;

    IF FOUND AND v_miss_count >= v_miss_limit THEN
      RETURN QUERY
      SELECT
        false AS allowed,
        'qr_enumeration_blocked'::text AS reason,
        0 AS remaining,
        GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_miss_expires - v_now)))::integer) AS retry_after_seconds;
      RETURN;
    END IF;
  END IF;

  -- 2. Single-statement atomic upsert for the requested general rate-limit bucket
  INSERT INTO public.scan_rate_limits (
    bucket,
    key_hash,
    hit_count,
    missed_hashes,
    window_started_at,
    window_expires_at,
    updated_at
  )
  VALUES (
    p_bucket,
    p_key_hash,
    1,
    '{}'::text[],
    v_now,
    v_now + make_interval(secs => v_window_seconds),
    v_now
  )
  ON CONFLICT (bucket, key_hash) DO UPDATE
  SET
    hit_count = CASE
      WHEN public.scan_rate_limits.window_expires_at <= v_now THEN 1
      ELSE LEAST(public.scan_rate_limits.hit_count + 1, v_limit + 1)
    END,
    window_started_at = CASE
      WHEN public.scan_rate_limits.window_expires_at <= v_now THEN v_now
      ELSE public.scan_rate_limits.window_started_at
    END,
    window_expires_at = CASE
      WHEN public.scan_rate_limits.window_expires_at <= v_now THEN v_now + make_interval(secs => v_window_seconds)
      ELSE public.scan_rate_limits.window_expires_at
    END,
    updated_at = v_now
  RETURNING public.scan_rate_limits.hit_count, public.scan_rate_limits.window_expires_at
    INTO v_hit_count, v_expires_at;

  -- 3. Bounded opportunistic retention cleanup (at most 100 expired rows)
  IF (EXTRACT(SECOND FROM v_now)::integer % 20) = 0 THEN
    DELETE FROM public.scan_rate_limits
     WHERE ctid IN (
       SELECT ctid
         FROM public.scan_rate_limits
        WHERE window_expires_at < (v_now - interval '5 minutes')
        LIMIT 100
     );
  END IF;

  IF v_hit_count > v_limit THEN
    RETURN QUERY
    SELECT
      false AS allowed,
      'rate_limit_exceeded'::text AS reason,
      0 AS remaining,
      GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_expires_at - v_now)))::integer) AS retry_after_seconds;
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    true AS allowed,
    NULL::text AS reason,
    GREATEST(0, v_limit - v_hit_count) AS remaining,
    GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_expires_at - v_now)))::integer) AS retry_after_seconds;
END;
$function$;

-- -----------------------------------------------------------------------------
-- 3. Atomic Shared QR Enumeration Miss Recorder RPC (service_role only)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_scan_enumeration_miss(
  p_key_hash text,
  p_identifier_hash text,
  p_miss_limit integer DEFAULT 10,
  p_window_seconds integer DEFAULT 600,
  p_bucket text DEFAULT 'qr-enum-misses'
)
RETURNS TABLE (
  distinct_misses integer,
  blocked boolean,
  retry_after_seconds integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_now timestamp with time zone := now();
  v_miss_limit integer := LEAST(GREATEST(COALESCE(p_miss_limit, 10), 1), 49);
  v_max_stored integer := LEAST(v_miss_limit + 1, 50);
  v_window_seconds integer := GREATEST(COALESCE(p_window_seconds, 600), 1);
  v_distinct integer := 0;
  v_expires_at timestamp with time zone;
BEGIN
  IF p_bucket IS NULL OR btrim(p_bucket) = '' THEN
    RAISE EXCEPTION 'Invalid miss bucket';
  END IF;
  IF p_key_hash IS NULL OR p_key_hash !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Key hash must be a 64-char hex HMAC digest';
  END IF;
  IF p_identifier_hash IS NULL OR p_identifier_hash !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Identifier hash must be a 64-char hex HMAC digest';
  END IF;

  INSERT INTO public.scan_rate_limits (
    bucket,
    key_hash,
    hit_count,
    missed_hashes,
    window_started_at,
    window_expires_at,
    updated_at
  )
  VALUES (
    p_bucket,
    p_key_hash,
    1,
    ARRAY[p_identifier_hash],
    v_now,
    v_now + make_interval(secs => v_window_seconds),
    v_now
  )
  ON CONFLICT (bucket, key_hash) DO UPDATE
  SET
    missed_hashes = CASE
      WHEN public.scan_rate_limits.window_expires_at <= v_now THEN ARRAY[p_identifier_hash]
      WHEN p_identifier_hash = ANY(public.scan_rate_limits.missed_hashes) THEN public.scan_rate_limits.missed_hashes
      WHEN COALESCE(array_length(public.scan_rate_limits.missed_hashes, 1), 0) >= v_max_stored THEN public.scan_rate_limits.missed_hashes
      ELSE array_append(public.scan_rate_limits.missed_hashes, p_identifier_hash)
    END,
    hit_count = CASE
      WHEN public.scan_rate_limits.window_expires_at <= v_now THEN 1
      WHEN p_identifier_hash = ANY(public.scan_rate_limits.missed_hashes) THEN COALESCE(array_length(public.scan_rate_limits.missed_hashes, 1), 0)
      WHEN COALESCE(array_length(public.scan_rate_limits.missed_hashes, 1), 0) >= v_max_stored THEN COALESCE(array_length(public.scan_rate_limits.missed_hashes, 1), 0)
      ELSE COALESCE(array_length(public.scan_rate_limits.missed_hashes, 1), 0) + 1
    END,
    window_started_at = CASE
      WHEN public.scan_rate_limits.window_expires_at <= v_now THEN v_now
      ELSE public.scan_rate_limits.window_started_at
    END,
    window_expires_at = CASE
      WHEN public.scan_rate_limits.window_expires_at <= v_now THEN v_now + make_interval(secs => v_window_seconds)
      ELSE public.scan_rate_limits.window_expires_at
    END,
    updated_at = v_now
  RETURNING COALESCE(array_length(public.scan_rate_limits.missed_hashes, 1), 0), public.scan_rate_limits.window_expires_at
    INTO v_distinct, v_expires_at;

  RETURN QUERY
  SELECT
    v_distinct AS distinct_misses,
    (v_distinct >= v_miss_limit) AS blocked,
    GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_expires_at - v_now)))::integer) AS retry_after_seconds;
END;
$function$;

-- -----------------------------------------------------------------------------
-- 4. Bounded Explicit Cleanup RPC for Expired Rate-Limit Rows (service_role only)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cleanup_expired_scan_rate_limits(
  p_batch_size integer DEFAULT 500
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_batch_size, 500), 1), 5000);
  v_deleted integer := 0;
BEGIN
  WITH doomed AS (
    SELECT ctid
      FROM public.scan_rate_limits
     WHERE window_expires_at < (now() - interval '5 minutes')
     LIMIT v_limit
  )
  DELETE FROM public.scan_rate_limits
   WHERE ctid IN (SELECT ctid FROM doomed);

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$function$;

-- -----------------------------------------------------------------------------
-- 5. Restrict Public Tag RPCs & Rate-Limit RPCs Strictly to service_role
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.get_public_tag_scan(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_public_tag_scan(text) TO service_role;

REVOKE ALL ON FUNCTION public.get_public_tag_emergency_contacts(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_public_tag_emergency_contacts(text) TO service_role;

REVOKE ALL ON FUNCTION public.check_and_consume_scan_rate_limit(text, text, integer, integer, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_and_consume_scan_rate_limit(text, text, integer, integer, text, integer) TO service_role;

REVOKE ALL ON FUNCTION public.record_scan_enumeration_miss(text, text, integer, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_scan_enumeration_miss(text, text, integer, integer, text) TO service_role;

REVOKE ALL ON FUNCTION public.cleanup_expired_scan_rate_limits(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_scan_rate_limits(integer) TO service_role;

COMMIT;
