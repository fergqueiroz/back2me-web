-- =============================================================================
-- BACK2ME GLOBAL — TWILIO MASKED VOICE REPLAY PROTECTION & WEBHOOK IDEMPOTENCY
-- =============================================================================
-- FOR REVIEW ONLY — DO NOT EXECUTE WITHOUT EXPLICIT APPROVAL.
--
-- Target when approved:
--   First: back2me-development (lufwrwiguzoaxvyjlaep) for controlled staging tests
--   Later: production only after staging verification passes and separate approval
--
-- Why this migration is required:
--   - `public.scan_rate_limits` natively supports voice rate-limit buckets
--     (`voice-token-ip-tag`, `voice-call-session`, `voice-call-tag`) without
--     schema changes.
--   - However, cross-instance replay protection and Twilio webhook idempotency
--     must atomically bind each one-time call authorization token (`jti_hash`)
--     to a single Twilio `CallSid` (`call_sid_hash`) so that:
--       1. Replaying a `callAuth` token with a different `CallSid` is rejected
--          across all Vercel serverless instances and cold starts.
--       2. A legitimate Twilio webhook retry with the exact same `(jti, CallSid)`
--          is recognized idempotently without triggering duplicate outbound dialing
--          or double-consuming rate limits.
--       3. Reusing the same `CallSid` with a different token is rejected.
--
-- Privacy & Security:
--   - Stores ONLY 64-character keyed HMAC-SHA256 digests (`jti_hash`,
--     `call_sid_hash`, `finder_sid_hash`) — zero phone numbers, zero raw tokens,
--     zero raw CallSids, and zero PII.
--   - RLS enabled with ZERO client policies; revoked from PUBLIC, anon, and
--     authenticated; granted strictly to `service_role`.
--   - Bounded opportunistic cleanup + explicit bounded cleanup RPC prevent
--     unbounded table growth.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 1. Persistent Voice Call Authorization Claims Table (service_role only)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.voice_call_authorizations (
  jti_hash text NOT NULL,
  call_sid_hash text NOT NULL,
  finder_sid_hash text NOT NULL,
  attempt_count integer NOT NULL DEFAULT 1,
  claimed_at timestamp with time zone NOT NULL DEFAULT now(),
  expires_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT voice_call_authorizations_pkey PRIMARY KEY (jti_hash),
  CONSTRAINT voice_call_authorizations_call_sid_unique UNIQUE (call_sid_hash),
  CONSTRAINT voice_call_authorizations_jti_hash_len_check CHECK ((length(jti_hash) = 64)),
  CONSTRAINT voice_call_authorizations_call_sid_hash_len_check CHECK ((length(call_sid_hash) = 64)),
  CONSTRAINT voice_call_authorizations_finder_sid_hash_len_check CHECK ((length(finder_sid_hash) = 64)),
  CONSTRAINT voice_call_authorizations_attempt_count_check CHECK ((attempt_count >= 1))
);

CREATE INDEX IF NOT EXISTS idx_voice_call_authorizations_expires_at
  ON public.voice_call_authorizations USING btree (expires_at);

ALTER TABLE public.voice_call_authorizations ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.voice_call_authorizations FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.voice_call_authorizations TO service_role;

-- -----------------------------------------------------------------------------
-- 2. Atomic Claim / Idempotency / Replay Protection RPC (service_role only)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.claim_voice_call_authorization(
  p_jti_hash text,
  p_call_sid_hash text,
  p_finder_sid_hash text,
  p_ttl_seconds integer DEFAULT 300
)
RETURNS TABLE (
  outcome text,
  attempt_count integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_now timestamp with time zone := now();
  v_ttl_seconds integer := LEAST(GREATEST(COALESCE(p_ttl_seconds, 300), 60), 3600);
  v_existing_call_sid_hash text;
  v_existing_attempt_count integer;
  v_existing_jti_hash text;
BEGIN
  IF p_jti_hash IS NULL OR p_jti_hash !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'jti_hash must be a 64-char hex HMAC digest';
  END IF;
  IF p_call_sid_hash IS NULL OR p_call_sid_hash !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'call_sid_hash must be a 64-char hex HMAC digest';
  END IF;
  IF p_finder_sid_hash IS NULL OR p_finder_sid_hash !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'finder_sid_hash must be a 64-char hex HMAC digest';
  END IF;

  -- 1. Try atomic first-time claim
  BEGIN
    INSERT INTO public.voice_call_authorizations (
      jti_hash,
      call_sid_hash,
      finder_sid_hash,
      attempt_count,
      claimed_at,
      expires_at,
      updated_at
    )
    VALUES (
      p_jti_hash,
      p_call_sid_hash,
      p_finder_sid_hash,
      1,
      v_now,
      v_now + make_interval(secs => v_ttl_seconds),
      v_now
    );

    -- Bounded opportunistic retention cleanup (at most 100 expired rows)
    IF (EXTRACT(SECOND FROM v_now)::integer % 20) = 0 THEN
      DELETE FROM public.voice_call_authorizations
       WHERE ctid IN (
         SELECT ctid
           FROM public.voice_call_authorizations
          WHERE expires_at < (v_now - interval '5 minutes')
          LIMIT 100
       );
    END IF;

    RETURN QUERY SELECT 'claimed'::text, 1::integer;
    RETURN;
  EXCEPTION
    WHEN unique_violation THEN
      -- Conflict on jti_hash or call_sid_hash; inspect deterministically below.
      NULL;
  END;

  -- 2. Check existing claim by jti_hash (distinguishes idempotent retry vs replay attack)
  SELECT v.call_sid_hash, v.attempt_count
    INTO v_existing_call_sid_hash, v_existing_attempt_count
    FROM public.voice_call_authorizations v
   WHERE v.jti_hash = p_jti_hash
     FOR UPDATE;

  IF FOUND THEN
    IF v_existing_call_sid_hash = p_call_sid_hash THEN
      UPDATE public.voice_call_authorizations
         SET attempt_count = LEAST(public.voice_call_authorizations.attempt_count + 1, 1000),
             updated_at = v_now
       WHERE jti_hash = p_jti_hash
      RETURNING public.voice_call_authorizations.attempt_count
        INTO v_existing_attempt_count;

      RETURN QUERY SELECT 'idempotent_retry'::text, v_existing_attempt_count;
      RETURN;
    END IF;

    RETURN QUERY SELECT 'replay_rejected'::text, v_existing_attempt_count;
    RETURN;
  END IF;

  -- 3. Check existing claim by call_sid_hash (different jti attempting same CallSid)
  SELECT v.jti_hash, v.attempt_count
    INTO v_existing_jti_hash, v_existing_attempt_count
    FROM public.voice_call_authorizations v
   WHERE v.call_sid_hash = p_call_sid_hash;

  IF FOUND THEN
    RETURN QUERY SELECT 'duplicate_call_sid'::text, v_existing_attempt_count;
    RETURN;
  END IF;

  -- Defensive fallback (e.g., concurrent row expiration cleanup race)
  RETURN QUERY SELECT 'replay_rejected'::text, 1::integer;
END;
$function$;

-- -----------------------------------------------------------------------------
-- 3. Bounded Explicit Cleanup RPC (service_role only)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cleanup_expired_voice_call_authorizations(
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
      FROM public.voice_call_authorizations
     WHERE expires_at < (now() - interval '5 minutes')
     LIMIT v_limit
  )
  DELETE FROM public.voice_call_authorizations
   WHERE ctid IN (SELECT ctid FROM doomed);

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$function$;

-- -----------------------------------------------------------------------------
-- 4. Lock Down RPC Permissions Strictly to service_role
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.claim_voice_call_authorization(text, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_voice_call_authorization(text, text, text, integer) TO service_role;

REVOKE ALL ON FUNCTION public.cleanup_expired_voice_call_authorizations(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_voice_call_authorizations(integer) TO service_role;

COMMIT;
