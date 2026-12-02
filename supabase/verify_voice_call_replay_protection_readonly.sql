-- =============================================================================
-- BACK2ME GLOBAL — READ-ONLY VOICE REPLAY PROTECTION VERIFICATION
-- =============================================================================
-- AUTHORIZED TARGET EXCLUSIVELY:
--   Project:    back2me-development
--   Project ID: lufwrwiguzoaxvyjlaep
--
-- Purpose:
--   Strictly read-only (SELECT-only) verification checklist to execute in the
--   Supabase SQL Editor AFTER running `migration_voice_call_replay_protection.sql`.
--
-- Guarantees:
--   - Performs ZERO writes, DDL, or mutations.
--   - Uses NULL and cardinality > 0 guards around every aclexplode() call.
--   - Never returns personal information, emails, phone numbers, or credentials.
-- =============================================================================

WITH target_rpcs AS (
  SELECT
    p.oid,
    p.proname,
    p.prosecdef,
    p.proconfig,
    p.proacl,
    pg_get_functiondef(p.oid) AS fn_def,
    -- Default NULL proacl in PostgreSQL implicitly grants EXECUTE to PUBLIC.
    (
      p.proacl IS NULL
      OR (
        cardinality(p.proacl) > 0
        AND EXISTS (
          SELECT 1
            FROM aclexplode(p.proacl) a
           WHERE a.grantee = 0::oid
             AND a.privilege_type = 'EXECUTE'
        )
      )
    ) AS public_can_execute,
    has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_can_execute,
    has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_can_execute,
    has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role_can_execute
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname IN (
      'claim_voice_call_authorization',
      'cleanup_expired_voice_call_authorizations'
    )
),
table_cols AS (
  SELECT
    column_name,
    data_type,
    is_nullable
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'voice_call_authorizations'
),
checks AS (
  -- 1. Table exists with exact expected 7 non-PII columns and types
  SELECT
    10 AS sort_order,
    'schema' AS check_group,
    'voice_call_authorizations_table_and_columns' AS check_name,
    '7 exact columns (jti_hash, call_sid_hash, finder_sid_hash, attempt_count, claimed_at, expires_at, updated_at)' AS expected,
    COALESCE((
      SELECT string_agg(column_name || ':' || data_type, ', ' ORDER BY ordinal_position)
        FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'voice_call_authorizations'
    ), 'MISSING') AS actual,
    CASE WHEN (
      (SELECT COUNT(*) FROM table_cols) = 7
      AND EXISTS (SELECT 1 FROM table_cols WHERE column_name = 'jti_hash' AND data_type = 'text' AND is_nullable = 'NO')
      AND EXISTS (SELECT 1 FROM table_cols WHERE column_name = 'call_sid_hash' AND data_type = 'text' AND is_nullable = 'NO')
      AND EXISTS (SELECT 1 FROM table_cols WHERE column_name = 'finder_sid_hash' AND data_type = 'text' AND is_nullable = 'NO')
      AND EXISTS (SELECT 1 FROM table_cols WHERE column_name = 'attempt_count' AND data_type = 'integer' AND is_nullable = 'NO')
      AND EXISTS (SELECT 1 FROM table_cols WHERE column_name = 'claimed_at' AND data_type = 'timestamp with time zone' AND is_nullable = 'NO')
      AND EXISTS (SELECT 1 FROM table_cols WHERE column_name = 'expires_at' AND data_type = 'timestamp with time zone' AND is_nullable = 'NO')
      AND EXISTS (SELECT 1 FROM table_cols WHERE column_name = 'updated_at' AND data_type = 'timestamp with time zone' AND is_nullable = 'NO')
    ) THEN 'PASS' ELSE 'FAIL' END AS status

  -- 2. Primary key, unique constraint, 4 CHECK constraints, and expires_at index
  UNION ALL
  SELECT
    20,
    'schema',
    'voice_call_authorizations_constraints_and_index',
    'pk=1 (jti_hash), uq=1 (call_sid_hash), checks=4, expires_idx=1',
    format(
      'pk=%s, uq=%s, checks=%s, expires_idx=%s',
      (
        SELECT COUNT(*)
          FROM pg_constraint c
          JOIN pg_class r ON r.oid = c.conrelid
          JOIN pg_namespace n ON n.oid = r.relnamespace
         WHERE n.nspname = 'public'
           AND r.relname = 'voice_call_authorizations'
           AND c.contype = 'p'
           AND c.conname = 'voice_call_authorizations_pkey'
      ),
      (
        SELECT COUNT(*)
          FROM pg_constraint c
          JOIN pg_class r ON r.oid = c.conrelid
          JOIN pg_namespace n ON n.oid = r.relnamespace
         WHERE n.nspname = 'public'
           AND r.relname = 'voice_call_authorizations'
           AND c.contype = 'u'
           AND c.conname = 'voice_call_authorizations_call_sid_unique'
      ),
      (
        SELECT COUNT(*)
          FROM pg_constraint c
          JOIN pg_class r ON r.oid = c.conrelid
          JOIN pg_namespace n ON n.oid = r.relnamespace
         WHERE n.nspname = 'public'
           AND r.relname = 'voice_call_authorizations'
           AND c.contype = 'c'
           AND c.conname IN (
             'voice_call_authorizations_jti_hash_len_check',
             'voice_call_authorizations_call_sid_hash_len_check',
             'voice_call_authorizations_finder_sid_hash_len_check',
             'voice_call_authorizations_attempt_count_check'
           )
      ),
      (
        SELECT COUNT(*)
          FROM pg_indexes
         WHERE schemaname = 'public'
           AND tablename = 'voice_call_authorizations'
           AND indexname = 'idx_voice_call_authorizations_expires_at'
      )
    ),
    CASE WHEN (
      EXISTS (
        SELECT 1 FROM pg_constraint c
        JOIN pg_class r ON r.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = r.relnamespace
        WHERE n.nspname = 'public' AND r.relname = 'voice_call_authorizations'
          AND c.contype = 'p' AND c.conname = 'voice_call_authorizations_pkey'
      )
      AND EXISTS (
        SELECT 1 FROM pg_constraint c
        JOIN pg_class r ON r.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = r.relnamespace
        WHERE n.nspname = 'public' AND r.relname = 'voice_call_authorizations'
          AND c.contype = 'u' AND c.conname = 'voice_call_authorizations_call_sid_unique'
      )
      AND (
        SELECT COUNT(*)
          FROM pg_constraint c
          JOIN pg_class r ON r.oid = c.conrelid
          JOIN pg_namespace n ON n.oid = r.relnamespace
         WHERE n.nspname = 'public'
           AND r.relname = 'voice_call_authorizations'
           AND c.contype = 'c'
           AND c.conname IN (
             'voice_call_authorizations_jti_hash_len_check',
             'voice_call_authorizations_call_sid_hash_len_check',
             'voice_call_authorizations_finder_sid_hash_len_check',
             'voice_call_authorizations_attempt_count_check'
           )
      ) = 4
      AND EXISTS (
        SELECT 1 FROM pg_indexes
         WHERE schemaname = 'public'
           AND tablename = 'voice_call_authorizations'
           AND indexname = 'idx_voice_call_authorizations_expires_at'
      )
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 3. RLS enabled and zero client policies
  UNION ALL
  SELECT
    30,
    'rls',
    'voice_call_authorizations_rls_and_zero_policies',
    'rls=true, policies=0',
    format(
      'rls=%s, policies=%s',
      COALESCE((
        SELECT c.relrowsecurity::text
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = 'voice_call_authorizations'
      ), 'MISSING'),
      (SELECT COUNT(*)::text FROM pg_policies WHERE schemaname = 'public' AND tablename = 'voice_call_authorizations')
    ),
    CASE WHEN (
      EXISTS (
        SELECT 1 FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname = 'voice_call_authorizations'
          AND c.relrowsecurity = true
      )
      AND (SELECT COUNT(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'voice_call_authorizations') = 0
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 4. PUBLIC, anon, and authenticated have ZERO table or column privileges; service_role has access
  UNION ALL
  SELECT
    40,
    'table_privileges',
    'voice_call_authorizations_table_and_column_lockdown',
    'PUBLIC=false, anon=false, authenticated=false, col_grants_non_sr=0, service_role=true',
    format(
      'PUBLIC=%s, anon=%s, authenticated=%s, col_grants_non_sr=%s, service_role=%s',
      COALESCE((
        SELECT
          CASE
            WHEN c.relacl IS NOT NULL AND cardinality(c.relacl) > 0 THEN
              EXISTS (SELECT 1 FROM aclexplode(c.relacl) a WHERE a.grantee = 0::oid)
            ELSE false
          END
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'voice_call_authorizations'
      ), true)::text,
      (
        has_table_privilege('anon', 'public.voice_call_authorizations', 'SELECT')
        OR has_table_privilege('anon', 'public.voice_call_authorizations', 'INSERT')
        OR has_table_privilege('anon', 'public.voice_call_authorizations', 'UPDATE')
        OR has_table_privilege('anon', 'public.voice_call_authorizations', 'DELETE')
      )::text,
      (
        has_table_privilege('authenticated', 'public.voice_call_authorizations', 'SELECT')
        OR has_table_privilege('authenticated', 'public.voice_call_authorizations', 'INSERT')
        OR has_table_privilege('authenticated', 'public.voice_call_authorizations', 'UPDATE')
        OR has_table_privilege('authenticated', 'public.voice_call_authorizations', 'DELETE')
      )::text,
      (
        SELECT COUNT(*)
          FROM pg_attribute att
          JOIN pg_class c ON c.oid = att.attrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname = 'voice_call_authorizations'
           AND att.attnum > 0
           AND NOT att.attisdropped
           AND att.attacl IS NOT NULL
           AND cardinality(att.attacl) > 0
           AND EXISTS (
             SELECT 1
               FROM aclexplode(att.attacl) a
              WHERE a.grantee = 0::oid
                 OR a.grantee = 'anon'::regrole::oid
                 OR a.grantee = 'authenticated'::regrole::oid
           )
      ),
      (
        has_table_privilege('service_role', 'public.voice_call_authorizations', 'SELECT')
        AND has_table_privilege('service_role', 'public.voice_call_authorizations', 'INSERT')
        AND has_table_privilege('service_role', 'public.voice_call_authorizations', 'UPDATE')
        AND has_table_privilege('service_role', 'public.voice_call_authorizations', 'DELETE')
      )::text
    ),
    CASE WHEN (
      NOT COALESCE((
        SELECT
          CASE
            WHEN c.relacl IS NOT NULL AND cardinality(c.relacl) > 0 THEN
              EXISTS (SELECT 1 FROM aclexplode(c.relacl) a WHERE a.grantee = 0::oid)
            ELSE false
          END
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'voice_call_authorizations'
      ), true)
      AND NOT has_table_privilege('anon', 'public.voice_call_authorizations', 'SELECT')
      AND NOT has_table_privilege('anon', 'public.voice_call_authorizations', 'INSERT')
      AND NOT has_table_privilege('anon', 'public.voice_call_authorizations', 'UPDATE')
      AND NOT has_table_privilege('anon', 'public.voice_call_authorizations', 'DELETE')
      AND NOT has_table_privilege('authenticated', 'public.voice_call_authorizations', 'SELECT')
      AND NOT has_table_privilege('authenticated', 'public.voice_call_authorizations', 'INSERT')
      AND NOT has_table_privilege('authenticated', 'public.voice_call_authorizations', 'UPDATE')
      AND NOT has_table_privilege('authenticated', 'public.voice_call_authorizations', 'DELETE')
      AND (
        SELECT COUNT(*)
          FROM pg_attribute att
          JOIN pg_class c ON c.oid = att.attrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname = 'voice_call_authorizations'
           AND att.attnum > 0
           AND NOT att.attisdropped
           AND att.attacl IS NOT NULL
           AND cardinality(att.attacl) > 0
           AND EXISTS (
             SELECT 1
               FROM aclexplode(att.attacl) a
              WHERE a.grantee = 0::oid
                 OR a.grantee = 'anon'::regrole::oid
                 OR a.grantee = 'authenticated'::regrole::oid
           )
      ) = 0
      AND has_table_privilege('service_role', 'public.voice_call_authorizations', 'SELECT')
      AND has_table_privilege('service_role', 'public.voice_call_authorizations', 'INSERT')
      AND has_table_privilege('service_role', 'public.voice_call_authorizations', 'UPDATE')
      AND has_table_privilege('service_role', 'public.voice_call_authorizations', 'DELETE')
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 5. Both new RPCs exist as SECURITY DEFINER with search_path locked to public
  UNION ALL
  SELECT
    50,
    'rpc_permissions',
    'voice_rpcs_present_security_definer_search_path',
    'count=2, secdef=2, search_path_public=2',
    format(
      'count=%s, secdef=%s, search_path_public=%s',
      (SELECT COUNT(*) FROM target_rpcs),
      (SELECT COUNT(*) FROM target_rpcs WHERE prosecdef = true),
      (SELECT COUNT(*) FROM target_rpcs WHERE proconfig IS NOT NULL AND 'search_path=public' = ANY(proconfig))
    ),
    CASE WHEN (
      (SELECT COUNT(*) FROM target_rpcs) = 2
      AND (SELECT COUNT(*) FROM target_rpcs WHERE prosecdef = true) = 2
      AND (SELECT COUNT(*) FROM target_rpcs WHERE proconfig IS NOT NULL AND 'search_path=public' = ANY(proconfig)) = 2
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 6. Effective EXECUTE privileges on claim_voice_call_authorization
  UNION ALL
  SELECT
    60,
    'rpc_permissions',
    'claim_voice_call_authorization_effective_privileges',
    'PUBLIC=false, anon=false, authenticated=false, service_role=true',
    COALESCE((
      SELECT format(
        'PUBLIC=%s, anon=%s, authenticated=%s, service_role=%s',
        public_can_execute, anon_can_execute, authenticated_can_execute, service_role_can_execute
      )
      FROM target_rpcs WHERE proname = 'claim_voice_call_authorization' LIMIT 1
    ), 'MISSING'),
    CASE WHEN EXISTS (
      SELECT 1 FROM target_rpcs
       WHERE proname = 'claim_voice_call_authorization'
         AND NOT public_can_execute
         AND NOT anon_can_execute
         AND NOT authenticated_can_execute
         AND service_role_can_execute
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 7. Effective EXECUTE privileges on cleanup_expired_voice_call_authorizations
  UNION ALL
  SELECT
    70,
    'rpc_permissions',
    'cleanup_expired_voice_call_authorizations_effective_privileges',
    'PUBLIC=false, anon=false, authenticated=false, service_role=true',
    COALESCE((
      SELECT format(
        'PUBLIC=%s, anon=%s, authenticated=%s, service_role=%s',
        public_can_execute, anon_can_execute, authenticated_can_execute, service_role_can_execute
      )
      FROM target_rpcs WHERE proname = 'cleanup_expired_voice_call_authorizations' LIMIT 1
    ), 'MISSING'),
    CASE WHEN EXISTS (
      SELECT 1 FROM target_rpcs
       WHERE proname = 'cleanup_expired_voice_call_authorizations'
         AND NOT public_can_execute
         AND NOT anon_can_execute
         AND NOT authenticated_can_execute
         AND service_role_can_execute
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 8. Atomic replay protection & idempotency logic verified in RPC definition
  UNION ALL
  SELECT
    80,
    'replay_logic',
    'claim_rpc_atomic_insert_unique_violation_and_outcomes',
    'atomic INSERT + unique_violation + FOR UPDATE + claimed/idempotent_retry/replay_rejected/duplicate_call_sid + 64-hex validation',
    COALESCE((
      SELECT format(
        'hex_check=%s, unique_violation=%s, for_update=%s, all_outcomes=%s',
        (fn_def LIKE '%^[a-f0-9]{64}$%')::text,
        (fn_def ILIKE '%unique_violation%')::text,
        (fn_def ILIKE '%FOR UPDATE%')::text,
        (
          fn_def LIKE '%''claimed''%'
          AND fn_def LIKE '%''idempotent_retry''%'
          AND fn_def LIKE '%''replay_rejected''%'
          AND fn_def LIKE '%''duplicate_call_sid''%'
        )::text
      )
      FROM target_rpcs WHERE proname = 'claim_voice_call_authorization' LIMIT 1
    ), 'MISSING'),
    CASE WHEN EXISTS (
      SELECT 1 FROM target_rpcs
       WHERE proname = 'claim_voice_call_authorization'
         AND fn_def LIKE '%^[a-f0-9]{64}$%'
         AND fn_def ILIKE '%unique_violation%'
         AND fn_def ILIKE '%FOR UPDATE%'
         AND fn_def LIKE '%''claimed''%'
         AND fn_def LIKE '%''idempotent_retry''%'
         AND fn_def LIKE '%''replay_rejected''%'
         AND fn_def LIKE '%''duplicate_call_sid''%'
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 9. Authorization expiration & bounded cleanup verified in both RPCs
  UNION ALL
  SELECT
    90,
    'retention',
    'expiration_ttl_bounds_and_bounded_cleanup',
    'claim TTL clamped (60..3600) + opportunistic LIMIT 100 cleanup + cleanup RPC bounded (1..5000)',
    format(
      'claim_ttl_and_opportunistic=%s, cleanup_bounded=%s',
      EXISTS (
        SELECT 1 FROM target_rpcs
         WHERE proname = 'claim_voice_call_authorization'
           AND fn_def ILIKE '%make_interval(secs => v_ttl_seconds)%'
           AND fn_def ILIKE '%expires_at < (v_now - interval ''5 minutes'')%'
           AND fn_def ILIKE '%LIMIT 100%'
      )::text,
      EXISTS (
        SELECT 1 FROM target_rpcs
         WHERE proname = 'cleanup_expired_voice_call_authorizations'
           AND fn_def ILIKE '%expires_at < (now() - interval ''5 minutes'')%'
           AND fn_def ILIKE '%LIMIT v_limit%'
      )::text
    ),
    CASE WHEN (
      EXISTS (
        SELECT 1 FROM target_rpcs
         WHERE proname = 'claim_voice_call_authorization'
           AND fn_def ILIKE '%make_interval(secs => v_ttl_seconds)%'
           AND fn_def ILIKE '%expires_at < (v_now - interval ''5 minutes'')%'
           AND fn_def ILIKE '%LIMIT 100%'
      )
      AND EXISTS (
        SELECT 1 FROM target_rpcs
         WHERE proname = 'cleanup_expired_voice_call_authorizations'
           AND fn_def ILIKE '%expires_at < (now() - interval ''5 minutes'')%'
           AND fn_def ILIKE '%LIMIT v_limit%'
      )
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 10. Zero raw phone numbers, JWTs, callAuth tokens, or PII stored (schema + data check)
  UNION ALL
  SELECT
    100,
    'privacy',
    'no_raw_phones_tokens_or_pii_in_schema_or_rows',
    'pii_columns=0, non_hex64_rows=0',
    format(
      'pii_columns=%s, non_hex64_rows=%s',
      (
        SELECT COUNT(*)
          FROM table_cols
         WHERE column_name ~* '(phone|email|name|jwt|token|secret|ip|address|call_auth)'
      ),
      (
        SELECT COUNT(*)
          FROM public.voice_call_authorizations
         WHERE jti_hash !~ '^[a-f0-9]{64}$'
            OR call_sid_hash !~ '^[a-f0-9]{64}$'
            OR finder_sid_hash !~ '^[a-f0-9]{64}$'
      )
    ),
    CASE WHEN (
      (
        SELECT COUNT(*)
          FROM table_cols
         WHERE column_name ~* '(phone|email|name|jwt|token|secret|ip|address|call_auth)'
      ) = 0
      AND (
        SELECT COUNT(*)
          FROM public.voice_call_authorizations
         WHERE jti_hash !~ '^[a-f0-9]{64}$'
            OR call_sid_hash !~ '^[a-f0-9]{64}$'
            OR finder_sid_hash !~ '^[a-f0-9]{64}$'
      ) = 0
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 11. Existing development test user, active tags, and chat sessions preserved
  UNION ALL
  SELECT
    110,
    'preservation',
    'dev_user_tags_and_chat_sessions_intact',
    'alex_profile=exists, B2M-DEV-0001=active, B2M-DEV-ACT-0002=active, active_chat_sessions>=2',
    format(
      'alex_profile=%s, B2M-DEV-0001=%s, B2M-DEV-ACT-0002=%s, active_chat_sessions=%s',
      CASE WHEN EXISTS (
        SELECT 1 FROM public.profiles
         WHERE id = 'a7039b85-ebeb-4d4c-86c4-8004b351e5a5'
      ) THEN 'exists' ELSE 'MISSING' END,
      COALESCE((SELECT status FROM public.tags WHERE qr_code = 'B2M-DEV-0001' LIMIT 1), 'MISSING'),
      COALESCE((SELECT status FROM public.tags WHERE qr_code = 'B2M-DEV-ACT-0002' LIMIT 1), 'MISSING'),
      (SELECT COUNT(*)::text FROM public.chat_sessions WHERE status = 'active')
    ),
    CASE WHEN (
      EXISTS (SELECT 1 FROM public.profiles WHERE id = 'a7039b85-ebeb-4d4c-86c4-8004b351e5a5')
      AND EXISTS (SELECT 1 FROM public.tags WHERE qr_code = 'B2M-DEV-0001' AND status = 'active')
      AND EXISTS (SELECT 1 FROM public.tags WHERE qr_code = 'B2M-DEV-ACT-0002' AND status = 'active')
      AND (SELECT COUNT(*) FROM public.chat_sessions WHERE status = 'active') >= 2
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 12. Informational snapshot
  UNION ALL
  SELECT
    120,
    'snapshot',
    'voice_call_authorizations_row_count',
    'informational',
    format('rows=%s', (SELECT COUNT(*) FROM public.voice_call_authorizations)),
    'INFO'
)
SELECT
  sort_order,
  check_group,
  check_name,
  expected,
  actual,
  status
FROM checks
ORDER BY sort_order;
