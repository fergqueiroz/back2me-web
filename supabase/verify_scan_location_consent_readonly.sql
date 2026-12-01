-- =============================================================================
-- BACK2ME GLOBAL — READ-ONLY FINDER LOCATION CONSENT VERIFICATION SCRIPT
-- =============================================================================
-- AUTHORIZED TARGET EXCLUSIVELY:
--   Project:    back2me-development
--   Project ID: lufwrwiguzoaxvyjlaep
--
-- Purpose:
--   Strictly read-only (SELECT-only) verification checklist to execute in the
--   Supabase SQL Editor AFTER running `migration_scan_location_consent.sql`.
--
-- Behavior:
--   - Performs ZERO writes, DDL, or mutations.
--   - Verifies both table-level AND effective column-level privileges (including
--     confirming UPDATE(is_read) and all other column privileges are revoked on
--     public.scan_events).
--   - Uses PostgreSQL ACL inspection (aclexplode + grantee = 0::oid) for PUBLIC
--     privilege verification (never passes 'public' to has_*_privilege()), with
--     NULL and empty-array (cardinality > 0) guards on every aclexplode() call
--     to prevent 22023 ("ACL arrays must be one-dimensional").
--   - Returns 13 PASS/FAIL checks and 1 informational snapshot row in one
--     unified result grid.
-- =============================================================================

WITH checks AS (
  -- 1. New consent status column on public.scan_events
  SELECT
    10 AS sort_order,
    'migration_objects' AS check_group,
    'scan_events_location_consent_status_column' AS check_name,
    'text NOT NULL default pending' AS expected,
    COALESCE(
      (
        SELECT data_type || ' nullable=' || is_nullable || ' default=' || COALESCE(column_default, 'none')
          FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'scan_events'
           AND column_name = 'location_consent_status'
      ),
      'MISSING'
    ) AS actual,
    CASE WHEN EXISTS (
      SELECT 1
        FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'scan_events'
         AND column_name = 'location_consent_status'
         AND data_type = 'text'
         AND is_nullable = 'NO'
         AND column_default LIKE '%pending%'
    ) THEN 'PASS' ELSE 'FAIL' END AS status

  -- 2. New consent timestamp column on public.scan_events
  UNION ALL
  SELECT
    20,
    'migration_objects',
    'scan_events_location_consent_at_column',
    'timestamp with time zone (nullable)',
    COALESCE(
      (
        SELECT data_type || ' (nullable=' || is_nullable || ')'
          FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'scan_events'
           AND column_name = 'location_consent_at'
      ),
      'MISSING'
    ),
    CASE WHEN EXISTS (
      SELECT 1
        FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'scan_events'
         AND column_name = 'location_consent_at'
         AND data_type = 'timestamp with time zone'
         AND is_nullable = 'YES'
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 3. CHECK constraint on public.scan_events.location_consent_status
  UNION ALL
  SELECT
    30,
    'migration_objects',
    'scan_events_location_consent_status_check_constraint',
    'scan_events_location_consent_status_check present',
    COALESCE(
      (
        SELECT pg_get_constraintdef(c.oid)
          FROM pg_constraint c
          JOIN pg_class r ON r.oid = c.conrelid
          JOIN pg_namespace n ON n.oid = r.relnamespace
         WHERE n.nspname = 'public'
           AND r.relname = 'scan_events'
           AND c.conname = 'scan_events_location_consent_status_check'
      ),
      'MISSING'
    ),
    CASE WHEN EXISTS (
      SELECT 1
        FROM pg_constraint c
        JOIN pg_class r ON r.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = r.relnamespace
       WHERE n.nspname = 'public'
         AND r.relname = 'scan_events'
         AND c.conname = 'scan_events_location_consent_status_check'
         AND c.contype = 'c'
         AND pg_get_constraintdef(c.oid) LIKE '%granted%'
         AND pg_get_constraintdef(c.oid) LIKE '%declined%'
         AND pg_get_constraintdef(c.oid) LIKE '%dismissed%'
         AND pg_get_constraintdef(c.oid) LIKE '%unavailable%'
         AND pg_get_constraintdef(c.oid) LIKE '%pending%'
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 4. Consent-safe owner_scan_alerts table, RLS, and DB-level coordinate CHECK constraint
  UNION ALL
  SELECT
    40,
    'migration_objects',
    'owner_scan_alerts_table_rls_and_coords_check',
    'table exists, RLS=true, consented_coords_check present, no city/country/finder_session_id',
    (
      'rls=' || COALESCE(
        (
          SELECT rowsecurity::text
            FROM pg_tables
           WHERE schemaname = 'public'
             AND tablename = 'owner_scan_alerts'
        ),
        'MISSING'
      ) ||
      ', coords_check=' || EXISTS (
        SELECT 1
          FROM pg_constraint c
          JOIN pg_class r ON r.oid = c.conrelid
          JOIN pg_namespace n ON n.oid = r.relnamespace
         WHERE n.nspname = 'public'
           AND r.relname = 'owner_scan_alerts'
           AND c.conname = 'owner_scan_alerts_consented_coords_check'
      )::text ||
      ', excluded_cols_absent=' || (NOT EXISTS (
        SELECT 1
          FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'owner_scan_alerts'
           AND column_name IN ('city', 'country', 'finder_session_id')
      ))::text
    ),
    CASE WHEN EXISTS (
      SELECT 1
        FROM pg_tables
       WHERE schemaname = 'public'
         AND tablename = 'owner_scan_alerts'
         AND rowsecurity = true
    )
    AND EXISTS (
      SELECT 1
        FROM pg_constraint c
        JOIN pg_class r ON r.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = r.relnamespace
       WHERE n.nspname = 'public'
         AND r.relname = 'owner_scan_alerts'
         AND c.conname = 'owner_scan_alerts_consented_coords_check'
         AND c.contype = 'c'
    )
    AND NOT EXISTS (
      SELECT 1
        FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'owner_scan_alerts'
         AND column_name IN ('city', 'country', 'finder_session_id')
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 5. Sync trigger and mark_owner_scans_read RPC exist with SECURITY DEFINER + search_path=''
  UNION ALL
  SELECT
    45,
    'migration_objects',
    'sync_trigger_and_read_rpc_defined',
    'trg_sync_owner_scan_alert + 2 SECURITY DEFINER functions (search_path="")',
    (
      'trigger=' || EXISTS (
        SELECT 1
          FROM pg_trigger tg
          JOIN pg_class r ON r.oid = tg.tgrelid
          JOIN pg_namespace n ON n.oid = r.relnamespace
         WHERE n.nspname = 'public'
           AND r.relname = 'scan_events'
           AND tg.tgname = 'trg_sync_owner_scan_alert'
           AND NOT tg.tgisinternal
      )::text ||
      ', secure_fns=' || (
        SELECT COUNT(*)::text
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.proname IN ('sync_owner_scan_alert', 'mark_owner_scans_read')
           AND p.prosecdef = true
           AND array_to_string(p.proconfig, ',') LIKE '%search_path=""%'
      )
    ),
    CASE WHEN EXISTS (
      SELECT 1
        FROM pg_trigger tg
        JOIN pg_class r ON r.oid = tg.tgrelid
        JOIN pg_namespace n ON n.oid = r.relnamespace
       WHERE n.nspname = 'public'
         AND r.relname = 'scan_events'
         AND tg.tgname = 'trg_sync_owner_scan_alert'
         AND NOT tg.tgisinternal
    )
    AND (
      SELECT COUNT(*)
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN ('sync_owner_scan_alert', 'mark_owner_scans_read')
         AND p.prosecdef = true
         AND array_to_string(p.proconfig, ',') LIKE '%search_path=""%'
    ) = 2 THEN 'PASS' ELSE 'FAIL' END

  -- 6. public.scan_events TABLE-LEVEL lockdown from PUBLIC, anon, and authenticated (RLS + 0 policies + 0 table grants)
  UNION ALL
  SELECT
    50,
    'privileges',
    'scan_events_table_privileges_locked',
    'RLS=true, 0 policies, 0 table grants for PUBLIC/anon/authenticated, service_role intact',
    (
      'rls=' || COALESCE(
        (SELECT rowsecurity::text FROM pg_tables WHERE schemaname = 'public' AND tablename = 'scan_events'),
        'MISSING'
      ) ||
      ', policies=' || (
        SELECT COUNT(*)::text FROM pg_policies WHERE schemaname = 'public' AND tablename = 'scan_events'
      ) ||
      ', anon_or_auth_tbl_priv=' || (
        has_table_privilege('anon', 'public.scan_events', 'SELECT')
        OR has_table_privilege('anon', 'public.scan_events', 'INSERT')
        OR has_table_privilege('anon', 'public.scan_events', 'UPDATE')
        OR has_table_privilege('anon', 'public.scan_events', 'DELETE')
        OR has_table_privilege('authenticated', 'public.scan_events', 'SELECT')
        OR has_table_privilege('authenticated', 'public.scan_events', 'INSERT')
        OR has_table_privilege('authenticated', 'public.scan_events', 'UPDATE')
        OR has_table_privilege('authenticated', 'public.scan_events', 'DELETE')
      )::text ||
      ', public_tbl_acl=' || (
        SELECT COUNT(*)::text
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname = 'scan_events'
           AND CASE
                 WHEN COALESCE(c.relacl, acldefault('r', c.relowner)) IS NOT NULL
                  AND cardinality(COALESCE(c.relacl, acldefault('r', c.relowner))) > 0 THEN
                   EXISTS (
                     SELECT 1
                       FROM aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) AS a
                      WHERE a.grantee = 0::oid
                   )
                 ELSE false
               END
      ) ||
      ', service_role_ok=' || (
        has_table_privilege('service_role', 'public.scan_events', 'SELECT')
        AND has_table_privilege('service_role', 'public.scan_events', 'INSERT')
        AND has_table_privilege('service_role', 'public.scan_events', 'UPDATE')
        AND has_table_privilege('service_role', 'public.scan_events', 'DELETE')
      )::text
    ),
    CASE WHEN EXISTS (
      SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'scan_events' AND rowsecurity = true
    )
    AND (SELECT COUNT(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'scan_events') = 0
    AND NOT has_table_privilege('anon', 'public.scan_events', 'SELECT')
    AND NOT has_table_privilege('anon', 'public.scan_events', 'INSERT')
    AND NOT has_table_privilege('anon', 'public.scan_events', 'UPDATE')
    AND NOT has_table_privilege('anon', 'public.scan_events', 'DELETE')
    AND NOT has_table_privilege('authenticated', 'public.scan_events', 'SELECT')
    AND NOT has_table_privilege('authenticated', 'public.scan_events', 'INSERT')
    AND NOT has_table_privilege('authenticated', 'public.scan_events', 'UPDATE')
    AND NOT has_table_privilege('authenticated', 'public.scan_events', 'DELETE')
    AND NOT EXISTS (
      SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relname = 'scan_events'
         AND CASE
               WHEN COALESCE(c.relacl, acldefault('r', c.relowner)) IS NOT NULL
                AND cardinality(COALESCE(c.relacl, acldefault('r', c.relowner))) > 0 THEN
                 EXISTS (
                   SELECT 1
                     FROM aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) AS a
                    WHERE a.grantee = 0::oid
                 )
               ELSE false
             END
    )
    AND has_table_privilege('service_role', 'public.scan_events', 'SELECT')
    AND has_table_privilege('service_role', 'public.scan_events', 'INSERT')
    AND has_table_privilege('service_role', 'public.scan_events', 'UPDATE')
    AND has_table_privilege('service_role', 'public.scan_events', 'DELETE')
    THEN 'PASS' ELSE 'FAIL' END

  -- 7. public.scan_events EFFECTIVE COLUMN-LEVEL privileges (verifies UPDATE(is_read) and ALL column grants revoked)
  UNION ALL
  SELECT
    52,
    'privileges',
    'scan_events_column_privileges_locked',
    '0 effective column privileges for anon/authenticated (incl. is_read) and 0 PUBLIC column ACLs',
    (
      'eff_col_privs_anon_auth=' || (
        SELECT COUNT(*)::text
          FROM pg_attribute a
          JOIN pg_class c ON c.oid = a.attrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname = 'scan_events'
           AND a.attnum > 0
           AND NOT a.attisdropped
           AND (
             has_column_privilege('anon', 'public.scan_events', a.attname, 'SELECT')
             OR has_column_privilege('anon', 'public.scan_events', a.attname, 'INSERT')
             OR has_column_privilege('anon', 'public.scan_events', a.attname, 'UPDATE')
             OR has_column_privilege('anon', 'public.scan_events', a.attname, 'REFERENCES')
             OR has_column_privilege('authenticated', 'public.scan_events', a.attname, 'SELECT')
             OR has_column_privilege('authenticated', 'public.scan_events', a.attname, 'INSERT')
             OR has_column_privilege('authenticated', 'public.scan_events', a.attname, 'UPDATE')
             OR has_column_privilege('authenticated', 'public.scan_events', a.attname, 'REFERENCES')
           )
      ) ||
      ', public_col_acl=' || (
        SELECT COUNT(*)::text
          FROM pg_attribute a
          JOIN pg_class c ON c.oid = a.attrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname = 'scan_events'
           AND a.attnum > 0
           AND NOT a.attisdropped
           AND CASE
                 WHEN a.attacl IS NOT NULL AND cardinality(a.attacl) > 0 THEN
                   EXISTS (
                     SELECT 1
                       FROM aclexplode(a.attacl) AS acl
                      WHERE acl.grantee = 0::oid
                   )
                 ELSE false
               END
      ) ||
      ', info_schema_col_grants=' || (
        SELECT COUNT(*)::text
          FROM information_schema.column_privileges
         WHERE table_schema = 'public'
           AND table_name = 'scan_events'
           AND grantee IN ('PUBLIC', 'anon', 'authenticated')
      )
    ),
    CASE WHEN (
      SELECT COUNT(*)
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relname = 'scan_events'
         AND a.attnum > 0
         AND NOT a.attisdropped
         AND (
           has_column_privilege('anon', 'public.scan_events', a.attname, 'SELECT')
           OR has_column_privilege('anon', 'public.scan_events', a.attname, 'INSERT')
           OR has_column_privilege('anon', 'public.scan_events', a.attname, 'UPDATE')
           OR has_column_privilege('anon', 'public.scan_events', a.attname, 'REFERENCES')
           OR has_column_privilege('authenticated', 'public.scan_events', a.attname, 'SELECT')
           OR has_column_privilege('authenticated', 'public.scan_events', a.attname, 'INSERT')
           OR has_column_privilege('authenticated', 'public.scan_events', a.attname, 'UPDATE')
           OR has_column_privilege('authenticated', 'public.scan_events', a.attname, 'REFERENCES')
         )
    ) = 0
    AND NOT EXISTS (
      SELECT 1
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relname = 'scan_events'
         AND a.attnum > 0
         AND NOT a.attisdropped
         AND CASE
               WHEN a.attacl IS NOT NULL AND cardinality(a.attacl) > 0 THEN
                 EXISTS (
                   SELECT 1
                     FROM aclexplode(a.attacl) AS acl
                    WHERE acl.grantee = 0::oid
                 )
               ELSE false
             END
    )
    AND (
      SELECT COUNT(*)
        FROM information_schema.column_privileges
       WHERE table_schema = 'public'
         AND table_name = 'scan_events'
         AND grantee IN ('PUBLIC', 'anon', 'authenticated')
    ) = 0
    THEN 'PASS' ELSE 'FAIL' END

  -- 8. public.owner_scan_alerts TABLE + EFFECTIVE COLUMN privileges: SELECT-only for authenticated, 0 for anon/PUBLIC, ALL for service_role
  UNION ALL
  SELECT
    55,
    'privileges',
    'owner_scan_alerts_table_and_column_privileges',
    'authenticated SELECT-only (table & all cols) + owner policy, 0 for anon/PUBLIC, service_role ALL',
    (
      'auth_sel=' || has_table_privilege('authenticated', 'public.owner_scan_alerts', 'SELECT')::text ||
      ', auth_write_tbl_or_col=' || (
        has_table_privilege('authenticated', 'public.owner_scan_alerts', 'INSERT')
        OR has_table_privilege('authenticated', 'public.owner_scan_alerts', 'UPDATE')
        OR has_table_privilege('authenticated', 'public.owner_scan_alerts', 'DELETE')
        OR EXISTS (
          SELECT 1
            FROM pg_attribute a
            JOIN pg_class c ON c.oid = a.attrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public'
             AND c.relname = 'owner_scan_alerts'
             AND a.attnum > 0
             AND NOT a.attisdropped
             AND (
               has_column_privilege('authenticated', 'public.owner_scan_alerts', a.attname, 'INSERT')
               OR has_column_privilege('authenticated', 'public.owner_scan_alerts', a.attname, 'UPDATE')
               OR has_column_privilege('authenticated', 'public.owner_scan_alerts', a.attname, 'REFERENCES')
             )
        )
      )::text ||
      ', anon_tbl_or_col=' || (
        has_table_privilege('anon', 'public.owner_scan_alerts', 'SELECT')
        OR has_table_privilege('anon', 'public.owner_scan_alerts', 'INSERT')
        OR has_table_privilege('anon', 'public.owner_scan_alerts', 'UPDATE')
        OR has_table_privilege('anon', 'public.owner_scan_alerts', 'DELETE')
        OR EXISTS (
          SELECT 1
            FROM pg_attribute a
            JOIN pg_class c ON c.oid = a.attrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public'
             AND c.relname = 'owner_scan_alerts'
             AND a.attnum > 0
             AND NOT a.attisdropped
             AND (
               has_column_privilege('anon', 'public.owner_scan_alerts', a.attname, 'SELECT')
               OR has_column_privilege('anon', 'public.owner_scan_alerts', a.attname, 'INSERT')
               OR has_column_privilege('anon', 'public.owner_scan_alerts', a.attname, 'UPDATE')
               OR has_column_privilege('anon', 'public.owner_scan_alerts', a.attname, 'REFERENCES')
             )
        )
      )::text ||
      ', public_tbl_or_col_acl=' || (
        (
          SELECT COUNT(*)
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public'
             AND c.relname = 'owner_scan_alerts'
             AND CASE
                   WHEN COALESCE(c.relacl, acldefault('r', c.relowner)) IS NOT NULL
                    AND cardinality(COALESCE(c.relacl, acldefault('r', c.relowner))) > 0 THEN
                     EXISTS (
                       SELECT 1
                         FROM aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) AS a
                        WHERE a.grantee = 0::oid
                     )
                   ELSE false
                 END
        ) + (
          SELECT COUNT(*)
            FROM pg_attribute a
            JOIN pg_class c ON c.oid = a.attrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public'
             AND c.relname = 'owner_scan_alerts'
             AND a.attnum > 0
             AND NOT a.attisdropped
             AND CASE
                   WHEN a.attacl IS NOT NULL AND cardinality(a.attacl) > 0 THEN
                     EXISTS (
                       SELECT 1
                         FROM aclexplode(a.attacl) AS acl
                        WHERE acl.grantee = 0::oid
                     )
                   ELSE false
                 END
        )
      )::text ||
      ', owner_policy=' || EXISTS (
        SELECT 1
          FROM pg_policies
         WHERE schemaname = 'public'
           AND tablename = 'owner_scan_alerts'
           AND policyname = 'Owners read own scan alerts'
           AND cmd = 'SELECT'
      )::text
    ),
    CASE WHEN has_table_privilege('authenticated', 'public.owner_scan_alerts', 'SELECT')
          AND NOT has_table_privilege('authenticated', 'public.owner_scan_alerts', 'INSERT')
          AND NOT has_table_privilege('authenticated', 'public.owner_scan_alerts', 'UPDATE')
          AND NOT has_table_privilege('authenticated', 'public.owner_scan_alerts', 'DELETE')
          AND NOT EXISTS (
            SELECT 1
              FROM pg_attribute a
              JOIN pg_class c ON c.oid = a.attrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public'
               AND c.relname = 'owner_scan_alerts'
               AND a.attnum > 0
               AND NOT a.attisdropped
               AND (
                 has_column_privilege('authenticated', 'public.owner_scan_alerts', a.attname, 'INSERT')
                 OR has_column_privilege('authenticated', 'public.owner_scan_alerts', a.attname, 'UPDATE')
                 OR has_column_privilege('authenticated', 'public.owner_scan_alerts', a.attname, 'REFERENCES')
               )
          )
          AND NOT has_table_privilege('anon', 'public.owner_scan_alerts', 'SELECT')
          AND NOT has_table_privilege('anon', 'public.owner_scan_alerts', 'INSERT')
          AND NOT has_table_privilege('anon', 'public.owner_scan_alerts', 'UPDATE')
          AND NOT has_table_privilege('anon', 'public.owner_scan_alerts', 'DELETE')
          AND NOT EXISTS (
            SELECT 1
              FROM pg_attribute a
              JOIN pg_class c ON c.oid = a.attrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public'
               AND c.relname = 'owner_scan_alerts'
               AND a.attnum > 0
               AND NOT a.attisdropped
               AND (
                 has_column_privilege('anon', 'public.owner_scan_alerts', a.attname, 'SELECT')
                 OR has_column_privilege('anon', 'public.owner_scan_alerts', a.attname, 'INSERT')
                 OR has_column_privilege('anon', 'public.owner_scan_alerts', a.attname, 'UPDATE')
                 OR has_column_privilege('anon', 'public.owner_scan_alerts', a.attname, 'REFERENCES')
               )
          )
          AND NOT EXISTS (
            SELECT 1
              FROM pg_class c
              JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public'
               AND c.relname = 'owner_scan_alerts'
               AND CASE
                     WHEN COALESCE(c.relacl, acldefault('r', c.relowner)) IS NOT NULL
                      AND cardinality(COALESCE(c.relacl, acldefault('r', c.relowner))) > 0 THEN
                       EXISTS (
                         SELECT 1
                           FROM aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) AS a
                          WHERE a.grantee = 0::oid
                       )
                     ELSE false
                   END
          )
          AND NOT EXISTS (
            SELECT 1
              FROM pg_attribute a
              JOIN pg_class c ON c.oid = a.attrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public'
               AND c.relname = 'owner_scan_alerts'
               AND a.attnum > 0
               AND NOT a.attisdropped
               AND CASE
                     WHEN a.attacl IS NOT NULL AND cardinality(a.attacl) > 0 THEN
                       EXISTS (
                         SELECT 1
                           FROM aclexplode(a.attacl) AS acl
                          WHERE acl.grantee = 0::oid
                       )
                     ELSE false
                   END
          )
          AND has_table_privilege('service_role', 'public.owner_scan_alerts', 'SELECT')
          AND has_table_privilege('service_role', 'public.owner_scan_alerts', 'INSERT')
          AND has_table_privilege('service_role', 'public.owner_scan_alerts', 'UPDATE')
          AND has_table_privilege('service_role', 'public.owner_scan_alerts', 'DELETE')
          AND EXISTS (
            SELECT 1
              FROM pg_policies
             WHERE schemaname = 'public'
               AND tablename = 'owner_scan_alerts'
               AND policyname = 'Owners read own scan alerts'
               AND cmd = 'SELECT'
          )
    THEN 'PASS' ELSE 'FAIL' END

  -- 9. Function EXECUTE privileges (ACL grantee=0 for PUBLIC)
  UNION ALL
  SELECT
    58,
    'privileges',
    'new_function_execute_privileges',
    '0 PUBLIC/anon grants; sync_owner_scan_alert service_role-only; mark_owner_scans_read auth+service_role',
    (
      'public_fn_acl=' || (
        SELECT COUNT(*)::text
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.proname IN ('sync_owner_scan_alert', 'mark_owner_scans_read')
           AND CASE
                 WHEN COALESCE(p.proacl, acldefault('f', p.proowner)) IS NOT NULL
                  AND cardinality(COALESCE(p.proacl, acldefault('f', p.proowner))) > 0 THEN
                   EXISTS (
                     SELECT 1
                       FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS a
                      WHERE a.grantee = 0::oid
                   )
                 ELSE false
               END
      ) ||
      ', anon_exec=' || (
        has_function_privilege('anon', 'public.sync_owner_scan_alert()', 'EXECUTE')
        OR has_function_privilege('anon', 'public.mark_owner_scans_read(uuid[])', 'EXECUTE')
      )::text ||
      ', auth_sync_exec=' || has_function_privilege('authenticated', 'public.sync_owner_scan_alert()', 'EXECUTE')::text ||
      ', auth_read_exec=' || has_function_privilege('authenticated', 'public.mark_owner_scans_read(uuid[])', 'EXECUTE')::text ||
      ', sr_exec=' || (
        has_function_privilege('service_role', 'public.sync_owner_scan_alert()', 'EXECUTE')
        AND has_function_privilege('service_role', 'public.mark_owner_scans_read(uuid[])', 'EXECUTE')
      )::text
    ),
    CASE WHEN NOT EXISTS (
      SELECT 1
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN ('sync_owner_scan_alert', 'mark_owner_scans_read')
         AND CASE
               WHEN COALESCE(p.proacl, acldefault('f', p.proowner)) IS NOT NULL
                AND cardinality(COALESCE(p.proacl, acldefault('f', p.proowner))) > 0 THEN
                 EXISTS (
                   SELECT 1
                     FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS a
                    WHERE a.grantee = 0::oid
                 )
               ELSE false
             END
    )
    AND NOT has_function_privilege('anon', 'public.sync_owner_scan_alert()', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.mark_owner_scans_read(uuid[])', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.sync_owner_scan_alert()', 'EXECUTE')
    AND has_function_privilege('authenticated', 'public.mark_owner_scans_read(uuid[])', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.sync_owner_scan_alert()', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.mark_owner_scans_read(uuid[])', 'EXECUTE')
    THEN 'PASS' ELSE 'FAIL' END

  -- 10. Realtime publication publishes owner_scan_alerts (NOT raw scan_events) alongside chat_sessions & messages
  UNION ALL
  SELECT
    60,
    'realtime_security',
    'realtime_publication_uses_owner_scan_alerts_only',
    'chat_sessions, messages, owner_scan_alerts (and NOT scan_events)',
    COALESCE(
      (
        SELECT string_agg(tablename, ', ' ORDER BY tablename)
          FROM pg_publication_tables
         WHERE pubname = 'supabase_realtime'
           AND schemaname = 'public'
      ),
      'NONE'
    ),
    CASE WHEN EXISTS (
      SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'chat_sessions'
    )
    AND EXISTS (
      SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'messages'
    )
    AND EXISTS (
      SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'owner_scan_alerts'
    )
    AND NOT EXISTS (
      SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'scan_events'
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 11. Historical/unconsented coordinates are NEVER exposed in owner_scan_alerts AND row counts match scan_events
  UNION ALL
  SELECT
    65,
    'privacy_integrity',
    'owner_scan_alerts_zero_unconsented_coords_and_backfill_parity',
    '0 unconsented coords in owner_scan_alerts; row count matches scan_events',
    (
      'unconsented_coords_in_alerts=' || (
        SELECT COUNT(*)::text
          FROM public.owner_scan_alerts
         WHERE location_consent_status <> 'granted'
           AND (latitude IS NOT NULL OR longitude IS NOT NULL)
      ) ||
      ', scan_events_rows=' || (SELECT COUNT(*)::text FROM public.scan_events) ||
      ', owner_scan_alerts_rows=' || (SELECT COUNT(*)::text FROM public.owner_scan_alerts)
    ),
    CASE WHEN (
      SELECT COUNT(*)
        FROM public.owner_scan_alerts
       WHERE location_consent_status <> 'granted'
         AND (latitude IS NOT NULL OR longitude IS NOT NULL)
    ) = 0
    AND (SELECT COUNT(*) FROM public.scan_events) = (SELECT COUNT(*) FROM public.owner_scan_alerts)
    THEN 'PASS' ELSE 'FAIL' END

  -- 12. Existing notification migration objects remain intact
  UNION ALL
  SELECT
    70,
    'existing_security',
    'previous_notification_objects_intact',
    'owner_last_read_at + notification_email_cooldowns + 3 RPCs',
    (
      'watermark_col=' || EXISTS (
        SELECT 1
          FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'chat_sessions'
           AND column_name = 'owner_last_read_at'
      )::text ||
      ', cooldown_tbl=' || EXISTS (
        SELECT 1
          FROM information_schema.tables
         WHERE table_schema = 'public'
           AND table_name = 'notification_email_cooldowns'
      )::text ||
      ', rpcs=' || (
        SELECT COUNT(*)::text
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.proname IN (
             'advance_chat_session_read_watermark',
             'claim_owner_notification_email',
             'release_owner_notification_email_claim'
           )
      )
    ),
    CASE WHEN EXISTS (
      SELECT 1
        FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'chat_sessions'
         AND column_name = 'owner_last_read_at'
    )
    AND EXISTS (
      SELECT 1
        FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = 'notification_email_cooldowns'
    )
    AND (
      SELECT COUNT(*)
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN (
           'advance_chat_session_read_watermark',
           'claim_owner_notification_email',
           'release_owner_notification_email_claim'
         )
    ) = 3 THEN 'PASS' ELSE 'FAIL' END

  -- 13. Existing test tag B2M-DEV-0001 and dev owner remain present
  UNION ALL
  SELECT
    80,
    'data_integrity',
    'dev_owner_and_test_tag_present',
    'dev.owner@back2me.test active + B2M-DEV-0001 active',
    (
      'dev_owner=' || EXISTS (
        SELECT 1
          FROM public.profiles
         WHERE email = 'dev.owner@back2me.test'
           AND role = 'user'
           AND plan_status = 'active'
      )::text ||
      ', tag_B2M_DEV_0001=' || EXISTS (
        SELECT 1
          FROM public.tags
         WHERE qr_code = 'B2M-DEV-0001'
           AND status = 'active'
      )::text
    ),
    CASE WHEN EXISTS (
      SELECT 1
        FROM public.profiles
       WHERE email = 'dev.owner@back2me.test'
         AND role = 'user'
         AND plan_status = 'active'
    )
    AND EXISTS (
      SELECT 1
        FROM public.tags
       WHERE qr_code = 'B2M-DEV-0001'
         AND status = 'active'
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 14. Informational current scan_events & owner_scan_alerts snapshot
  UNION ALL
  SELECT
    90,
    'data_counts_info',
    'current_scan_consent_and_projection_snapshot',
    'Informational current snapshot (not a pre/post migration diff)',
    (
      'scan_events=' || (SELECT COUNT(*)::text FROM public.scan_events) ||
      ', raw_with_coords=' || (SELECT COUNT(*)::text FROM public.scan_events WHERE latitude IS NOT NULL AND longitude IS NOT NULL) ||
      ', owner_alerts=' || (SELECT COUNT(*)::text FROM public.owner_scan_alerts) ||
      ', owner_visible_coords=' || (SELECT COUNT(*)::text FROM public.owner_scan_alerts WHERE latitude IS NOT NULL AND longitude IS NOT NULL) ||
      ', pending=' || (SELECT COUNT(*)::text FROM public.scan_events WHERE location_consent_status = 'pending') ||
      ', granted=' || (SELECT COUNT(*)::text FROM public.scan_events WHERE location_consent_status = 'granted') ||
      ', declined=' || (SELECT COUNT(*)::text FROM public.scan_events WHERE location_consent_status = 'declined') ||
      ', dismissed=' || (SELECT COUNT(*)::text FROM public.scan_events WHERE location_consent_status = 'dismissed') ||
      ', unavailable=' || (SELECT COUNT(*)::text FROM public.scan_events WHERE location_consent_status = 'unavailable')
    ),
    'INFO'
)
SELECT
  check_group,
  check_name,
  expected,
  actual,
  status
FROM checks
ORDER BY sort_order;
