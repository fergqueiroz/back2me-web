-- =============================================================================
-- BACK2ME GLOBAL — READ-ONLY SCAN RPC & RATE-LIMIT HARDENING VERIFICATION
-- =============================================================================
-- AUTHORIZED TARGET EXCLUSIVELY:
--   Project:    back2me-development
--   Project ID: lufwrwiguzoaxvyjlaep
--
-- Purpose:
--   Strictly read-only (SELECT-only) verification checklist to execute in the
--   Supabase SQL Editor AFTER running `migration_scan_rpc_and_ratelimit_hardening.sql`.
--
-- Behavior:
--   - Performs ZERO writes, DDL, or mutations.
--   - Verifies effective EXECUTE privileges for PUBLIC (explicit non-NULL proacl
--     and no grantee = 0::oid EXECUTE entry), anon, authenticated, and service_role
--     on all 5 server-side-only scan & rate-limit RPCs.
--   - Verifies `public.scan_rate_limits` structure, constraints, index, RLS,
--     zero client policies, and revoked table/column privileges.
--   - Uses NULL and cardinality > 0 guards on every aclexplode() expression to
--     prevent PostgreSQL 22023 ("ACL arrays must be one-dimensional").
-- =============================================================================

WITH target_rpcs AS (
  SELECT
    p.oid,
    p.proname,
    p.prosecdef,
    p.proacl,
    pg_get_function_identity_arguments(p.oid) AS args,
    -- Default NULL proacl in Postgres implicitly grants EXECUTE to PUBLIC!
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
      'get_public_tag_scan',
      'get_public_tag_emergency_contacts',
      'check_and_consume_scan_rate_limit',
      'record_scan_enumeration_miss',
      'cleanup_expired_scan_rate_limits'
    )
),
checks AS (
  -- 1. public.scan_rate_limits table, RLS, zero policies, and index
  SELECT
    10 AS sort_order,
    'rate_limit_table' AS check_group,
    'scan_rate_limits_table_rls_and_index' AS check_name,
    'table=exists, rls=true, policies=0, index=exists' AS expected,
    format(
      'table=%s, rls=%s, policies=%s, index=%s',
      CASE WHEN EXISTS (
        SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = 'scan_rate_limits'
      ) THEN 'exists' ELSE 'MISSING' END,
      COALESCE((
        SELECT c.relrowsecurity::text
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = 'scan_rate_limits'
      ), 'MISSING'),
      (SELECT COUNT(*)::text FROM pg_policies WHERE schemaname = 'public' AND tablename = 'scan_rate_limits'),
      CASE WHEN EXISTS (
        SELECT 1 FROM pg_indexes
         WHERE schemaname = 'public'
           AND tablename = 'scan_rate_limits'
           AND indexname = 'idx_scan_rate_limits_expires_at'
      ) THEN 'exists' ELSE 'MISSING' END
    ) AS actual,
    CASE WHEN (
      EXISTS (
        SELECT 1 FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'scan_rate_limits' AND c.relrowsecurity = true
      )
      AND (SELECT COUNT(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'scan_rate_limits') = 0
      AND EXISTS (
        SELECT 1 FROM pg_indexes
        WHERE schemaname = 'public'
          AND tablename = 'scan_rate_limits'
          AND indexname = 'idx_scan_rate_limits_expires_at'
      )
    ) THEN 'PASS' ELSE 'FAIL' END AS status

  -- 2. Hash-length and bounded-array CHECK constraints on public.scan_rate_limits
  UNION ALL
  SELECT
    20,
    'rate_limit_table',
    'scan_rate_limits_check_constraints',
    '3 CHECK constraints (key_hash=64, hit_count>=0, missed_hashes<=50)',
    (
      SELECT COUNT(*)::text
        FROM pg_constraint c
        JOIN pg_class r ON r.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = r.relnamespace
       WHERE n.nspname = 'public'
         AND r.relname = 'scan_rate_limits'
         AND c.contype = 'c'
         AND c.conname IN (
           'scan_rate_limits_key_hash_len_check',
           'scan_rate_limits_hit_count_check',
           'scan_rate_limits_missed_hashes_bound_check'
         )
    ),
    CASE WHEN (
      SELECT COUNT(*)
        FROM pg_constraint c
        JOIN pg_class r ON r.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = r.relnamespace
       WHERE n.nspname = 'public'
         AND r.relname = 'scan_rate_limits'
         AND c.contype = 'c'
         AND c.conname IN (
           'scan_rate_limits_key_hash_len_check',
           'scan_rate_limits_hit_count_check',
           'scan_rate_limits_missed_hashes_bound_check'
         )
    ) = 3 THEN 'PASS' ELSE 'FAIL' END

  -- 3. Table-level & column-level privilege lockdown on public.scan_rate_limits
  UNION ALL
  SELECT
    30,
    'rate_limit_table',
    'scan_rate_limits_table_and_column_privileges',
    'PUBLIC/anon/authenticated=NONE, service_role=FULL',
    format(
      'public_tbl=%s, anon_tbl=%s, auth_tbl=%s, col_grants_non_sr=%s, sr_select=%s',
      (
        SELECT COUNT(*)
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          CROSS JOIN LATERAL aclexplode(c.relacl) a
         WHERE n.nspname = 'public'
           AND c.relname = 'scan_rate_limits'
           AND c.relacl IS NOT NULL
           AND cardinality(c.relacl) > 0
           AND a.grantee = 0::oid
      ),
      (
        has_table_privilege('anon', 'public.scan_rate_limits', 'SELECT')
        OR has_table_privilege('anon', 'public.scan_rate_limits', 'INSERT')
        OR has_table_privilege('anon', 'public.scan_rate_limits', 'UPDATE')
        OR has_table_privilege('anon', 'public.scan_rate_limits', 'DELETE')
      )::text,
      (
        has_table_privilege('authenticated', 'public.scan_rate_limits', 'SELECT')
        OR has_table_privilege('authenticated', 'public.scan_rate_limits', 'INSERT')
        OR has_table_privilege('authenticated', 'public.scan_rate_limits', 'UPDATE')
        OR has_table_privilege('authenticated', 'public.scan_rate_limits', 'DELETE')
      )::text,
      (
        SELECT COUNT(*)
          FROM pg_attribute att
          JOIN pg_class c ON c.oid = att.attrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          CROSS JOIN LATERAL aclexplode(att.attacl) a
         WHERE n.nspname = 'public'
           AND c.relname = 'scan_rate_limits'
           AND att.attnum > 0
           AND NOT att.attisdropped
           AND att.attacl IS NOT NULL
           AND cardinality(att.attacl) > 0
           AND (
             a.grantee = 0::oid
             OR a.grantee = 'anon'::regrole::oid
             OR a.grantee = 'authenticated'::regrole::oid
           )
      ),
      has_table_privilege('service_role', 'public.scan_rate_limits', 'SELECT')::text
    ),
    CASE WHEN (
      (
        SELECT COUNT(*)
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          CROSS JOIN LATERAL aclexplode(c.relacl) a
         WHERE n.nspname = 'public'
           AND c.relname = 'scan_rate_limits'
           AND c.relacl IS NOT NULL
           AND cardinality(c.relacl) > 0
           AND a.grantee = 0::oid
      ) = 0
      AND NOT has_table_privilege('anon', 'public.scan_rate_limits', 'SELECT')
      AND NOT has_table_privilege('anon', 'public.scan_rate_limits', 'INSERT')
      AND NOT has_table_privilege('anon', 'public.scan_rate_limits', 'UPDATE')
      AND NOT has_table_privilege('anon', 'public.scan_rate_limits', 'DELETE')
      AND NOT has_table_privilege('authenticated', 'public.scan_rate_limits', 'SELECT')
      AND NOT has_table_privilege('authenticated', 'public.scan_rate_limits', 'INSERT')
      AND NOT has_table_privilege('authenticated', 'public.scan_rate_limits', 'UPDATE')
      AND NOT has_table_privilege('authenticated', 'public.scan_rate_limits', 'DELETE')
      AND (
        SELECT COUNT(*)
          FROM pg_attribute att
          JOIN pg_class c ON c.oid = att.attrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          CROSS JOIN LATERAL aclexplode(att.attacl) a
         WHERE n.nspname = 'public'
           AND c.relname = 'scan_rate_limits'
           AND att.attnum > 0
           AND NOT att.attisdropped
           AND att.attacl IS NOT NULL
           AND cardinality(att.attacl) > 0
           AND (
             a.grantee = 0::oid
             OR a.grantee = 'anon'::regrole::oid
             OR a.grantee = 'authenticated'::regrole::oid
           )
      ) = 0
      AND has_table_privilege('service_role', 'public.scan_rate_limits', 'SELECT')
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 4. All 5 server-side RPCs exist as SECURITY DEFINER
  UNION ALL
  SELECT
    40,
    'rpc_permissions',
    'all_5_server_rpcs_present_security_definer',
    '5 functions (all SECURITY DEFINER)',
    format(
      'count=%s, secdef=%s',
      (SELECT COUNT(*) FROM target_rpcs),
      (SELECT COUNT(*) FROM target_rpcs WHERE prosecdef = true)
    ),
    CASE WHEN (
      (SELECT COUNT(*) FROM target_rpcs) = 5
      AND (SELECT COUNT(*) FROM target_rpcs WHERE prosecdef = true) = 5
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 5. Effective EXECUTE permissions on get_public_tag_scan(text)
  UNION ALL
  SELECT
    50,
    'rpc_permissions',
    'get_public_tag_scan_effective_privileges',
    'PUBLIC=false, anon=false, authenticated=false, service_role=true',
    COALESCE((
      SELECT format(
        'PUBLIC=%s, anon=%s, authenticated=%s, service_role=%s',
        public_can_execute, anon_can_execute, authenticated_can_execute, service_role_can_execute
      )
      FROM target_rpcs WHERE proname = 'get_public_tag_scan' LIMIT 1
    ), 'MISSING'),
    CASE WHEN EXISTS (
      SELECT 1 FROM target_rpcs
       WHERE proname = 'get_public_tag_scan'
         AND NOT public_can_execute
         AND NOT anon_can_execute
         AND NOT authenticated_can_execute
         AND service_role_can_execute
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 6. Effective EXECUTE permissions on get_public_tag_emergency_contacts(text)
  UNION ALL
  SELECT
    60,
    'rpc_permissions',
    'get_public_tag_emergency_contacts_effective_privileges',
    'PUBLIC=false, anon=false, authenticated=false, service_role=true',
    COALESCE((
      SELECT format(
        'PUBLIC=%s, anon=%s, authenticated=%s, service_role=%s',
        public_can_execute, anon_can_execute, authenticated_can_execute, service_role_can_execute
      )
      FROM target_rpcs WHERE proname = 'get_public_tag_emergency_contacts' LIMIT 1
    ), 'MISSING'),
    CASE WHEN EXISTS (
      SELECT 1 FROM target_rpcs
       WHERE proname = 'get_public_tag_emergency_contacts'
         AND NOT public_can_execute
         AND NOT anon_can_execute
         AND NOT authenticated_can_execute
         AND service_role_can_execute
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 7. Effective EXECUTE permissions on check_and_consume_scan_rate_limit
  UNION ALL
  SELECT
    70,
    'rpc_permissions',
    'check_and_consume_scan_rate_limit_effective_privileges',
    'PUBLIC=false, anon=false, authenticated=false, service_role=true',
    COALESCE((
      SELECT format(
        'PUBLIC=%s, anon=%s, authenticated=%s, service_role=%s',
        public_can_execute, anon_can_execute, authenticated_can_execute, service_role_can_execute
      )
      FROM target_rpcs WHERE proname = 'check_and_consume_scan_rate_limit' LIMIT 1
    ), 'MISSING'),
    CASE WHEN EXISTS (
      SELECT 1 FROM target_rpcs
       WHERE proname = 'check_and_consume_scan_rate_limit'
         AND NOT public_can_execute
         AND NOT anon_can_execute
         AND NOT authenticated_can_execute
         AND service_role_can_execute
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 8. Effective EXECUTE permissions on record_scan_enumeration_miss
  UNION ALL
  SELECT
    80,
    'rpc_permissions',
    'record_scan_enumeration_miss_effective_privileges',
    'PUBLIC=false, anon=false, authenticated=false, service_role=true',
    COALESCE((
      SELECT format(
        'PUBLIC=%s, anon=%s, authenticated=%s, service_role=%s',
        public_can_execute, anon_can_execute, authenticated_can_execute, service_role_can_execute
      )
      FROM target_rpcs WHERE proname = 'record_scan_enumeration_miss' LIMIT 1
    ), 'MISSING'),
    CASE WHEN EXISTS (
      SELECT 1 FROM target_rpcs
       WHERE proname = 'record_scan_enumeration_miss'
         AND NOT public_can_execute
         AND NOT anon_can_execute
         AND NOT authenticated_can_execute
         AND service_role_can_execute
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 9. Effective EXECUTE permissions on cleanup_expired_scan_rate_limits
  UNION ALL
  SELECT
    90,
    'rpc_permissions',
    'cleanup_expired_scan_rate_limits_effective_privileges',
    'PUBLIC=false, anon=false, authenticated=false, service_role=true',
    COALESCE((
      SELECT format(
        'PUBLIC=%s, anon=%s, authenticated=%s, service_role=%s',
        public_can_execute, anon_can_execute, authenticated_can_execute, service_role_can_execute
      )
      FROM target_rpcs WHERE proname = 'cleanup_expired_scan_rate_limits' LIMIT 1
    ), 'MISSING'),
    CASE WHEN EXISTS (
      SELECT 1 FROM target_rpcs
       WHERE proname = 'cleanup_expired_scan_rate_limits'
         AND NOT public_can_execute
         AND NOT anon_can_execute
         AND NOT authenticated_can_execute
         AND service_role_can_execute
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 10. Existing dev test tag & active conversations preserved
  UNION ALL
  SELECT
    100,
    'preservation',
    'dev_tag_and_active_conversations_preserved',
    'B2M-DEV-0001 active and existing active chat_sessions >= 2',
    format(
      'tag_status=%s, active_sessions=%s',
      COALESCE((SELECT status FROM public.tags WHERE qr_code = 'B2M-DEV-0001' LIMIT 1), 'MISSING'),
      (SELECT COUNT(*)::text FROM public.chat_sessions WHERE status = 'active')
    ),
    CASE WHEN (
      EXISTS (SELECT 1 FROM public.tags WHERE qr_code = 'B2M-DEV-0001' AND status = 'active')
      AND (SELECT COUNT(*) FROM public.chat_sessions WHERE status = 'active') >= 2
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 11. Informational snapshot
  UNION ALL
  SELECT
    110,
    'snapshot',
    'scan_rate_limits_row_count',
    'informational',
    format('rows=%s', (SELECT COUNT(*) FROM public.scan_rate_limits)),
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
