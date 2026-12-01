-- =============================================================================
-- BACK2ME GLOBAL — READ-ONLY NOTIFICATION MIGRATION VERIFICATION SCRIPT
-- =============================================================================
-- AUTHORIZED TARGET EXCLUSIVELY:
--   Project:    back2me-development
--   Project ID: lufwrwiguzoaxvyjlaep
--
-- Purpose:
--   Strictly read-only (SELECT-only) verification checklist to execute in the
--   Supabase SQL Editor AFTER running `migration_chat_unread_tracking.sql`.
--
-- Behavior:
--   - Performs ZERO writes, DDL, or mutations.
--   - Returns all 20 PASS/FAIL checks and 1 informational row-count snapshot
--     in one unified result grid.
-- =============================================================================

WITH checks AS (
  -- 1. New Column on public.chat_sessions
  SELECT
    10 AS sort_order,
    'migration_objects' AS check_group,
    'chat_sessions_owner_last_read_at_column' AS check_name,
    'timestamp with time zone (nullable)' AS expected,
    COALESCE(
      (
        SELECT data_type || ' (nullable=' || is_nullable || ')'
          FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'chat_sessions'
           AND column_name = 'owner_last_read_at'
      ),
      'MISSING'
    ) AS actual,
    CASE WHEN EXISTS (
      SELECT 1
        FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'chat_sessions'
         AND column_name = 'owner_last_read_at'
         AND data_type = 'timestamp with time zone'
         AND is_nullable = 'YES'
    ) THEN 'PASS' ELSE 'FAIL' END AS status

  -- 2. New Unread Lookup Index on public.messages
  UNION ALL
  SELECT
    20,
    'migration_objects',
    'messages_unread_lookup_index',
    'idx_messages_unread_lookup on (tag_id, finder_session_id, sender_type, created_at)',
    COALESCE(
      (
        SELECT indexdef
          FROM pg_indexes
         WHERE schemaname = 'public'
           AND tablename = 'messages'
           AND indexname = 'idx_messages_unread_lookup'
      ),
      'MISSING'
    ),
    CASE WHEN EXISTS (
      SELECT 1
        FROM pg_indexes
       WHERE schemaname = 'public'
         AND tablename = 'messages'
         AND indexname = 'idx_messages_unread_lookup'
         AND indexdef LIKE '%(tag_id, finder_session_id, sender_type, created_at)%'
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 3. New Cooldown Table & Constraints
  UNION ALL
  SELECT
    30,
    'migration_objects',
    'notification_email_cooldowns_table_exists',
    'BASE TABLE',
    COALESCE(
      (
        SELECT table_type
          FROM information_schema.tables
         WHERE table_schema = 'public'
           AND table_name = 'notification_email_cooldowns'
      ),
      'MISSING'
    ),
    CASE WHEN EXISTS (
      SELECT 1
        FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = 'notification_email_cooldowns'
         AND table_type = 'BASE TABLE'
    ) THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    31,
    'migration_objects',
    'notification_email_cooldowns_constraints',
    '3 constraints (PK, FK, CHECK)',
    (
      SELECT COUNT(*)::text
        FROM pg_constraint c
        JOIN pg_class r ON r.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = r.relnamespace
       WHERE n.nspname = 'public'
         AND r.relname = 'notification_email_cooldowns'
         AND c.contype IN ('p', 'f', 'c')
    ),
    CASE WHEN (
      SELECT COUNT(*)
        FROM pg_constraint c
        JOIN pg_class r ON r.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = r.relnamespace
       WHERE n.nspname = 'public'
         AND r.relname = 'notification_email_cooldowns'
         AND c.contype IN ('p', 'f', 'c')
    ) = 3 THEN 'PASS' ELSE 'FAIL' END

  -- 4. RLS Enabled on Cooldown Table & All Public Tables
  UNION ALL
  SELECT
    40,
    'rls_security',
    'cooldown_table_rls_enabled',
    'true',
    COALESCE(
      (
        SELECT rowsecurity::text
          FROM pg_tables
         WHERE schemaname = 'public'
           AND tablename = 'notification_email_cooldowns'
      ),
      'MISSING'
    ),
    CASE WHEN EXISTS (
      SELECT 1
        FROM pg_tables
       WHERE schemaname = 'public'
         AND tablename = 'notification_email_cooldowns'
         AND rowsecurity = true
    ) THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    41,
    'rls_security',
    'cooldown_table_service_role_only_policy',
    'Service role only for notification email cooldowns (qual=false)',
    COALESCE(
      (
        SELECT policyname || ' (qual=' || COALESCE(qual, 'null') || ')'
          FROM pg_policies
         WHERE schemaname = 'public'
           AND tablename = 'notification_email_cooldowns'
         LIMIT 1
      ),
      'MISSING'
    ),
    CASE WHEN EXISTS (
      SELECT 1
        FROM pg_policies
       WHERE schemaname = 'public'
         AND tablename = 'notification_email_cooldowns'
         AND policyname = 'Service role only for notification email cooldowns'
         AND qual = 'false'
    ) THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    42,
    'rls_security',
    'all_public_tables_rls_enabled',
    '0 tables without RLS',
    (
      SELECT COUNT(*)::text || ' tables without RLS'
        FROM pg_tables
       WHERE schemaname = 'public'
         AND rowsecurity = false
    ),
    CASE WHEN (
      SELECT COUNT(*)
        FROM pg_tables
       WHERE schemaname = 'public'
         AND rowsecurity = false
    ) = 0 THEN 'PASS' ELSE 'FAIL' END

  -- 5. Direct Table Access Blocked for anon, authenticated, and PUBLIC (ACL grantee = 0)
  UNION ALL
  SELECT
    50,
    'privileges',
    'cooldown_table_blocked_for_anon_authenticated_and_public',
    '0 privileges for anon, authenticated, and PUBLIC (ACL grantee=0)',
    (
      'anon_priv=' || (
        has_table_privilege('anon', 'public.notification_email_cooldowns', 'SELECT')
        OR has_table_privilege('anon', 'public.notification_email_cooldowns', 'INSERT')
        OR has_table_privilege('anon', 'public.notification_email_cooldowns', 'UPDATE')
        OR has_table_privilege('anon', 'public.notification_email_cooldowns', 'DELETE')
      )::text ||
      ', auth_priv=' || (
        has_table_privilege('authenticated', 'public.notification_email_cooldowns', 'SELECT')
        OR has_table_privilege('authenticated', 'public.notification_email_cooldowns', 'INSERT')
        OR has_table_privilege('authenticated', 'public.notification_email_cooldowns', 'UPDATE')
        OR has_table_privilege('authenticated', 'public.notification_email_cooldowns', 'DELETE')
      )::text ||
      ', public_acl_grants=' || (
        SELECT COUNT(*)::text
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) AS a
         WHERE n.nspname = 'public'
           AND c.relname = 'notification_email_cooldowns'
           AND a.grantee = 0::oid
      )
    ),
    CASE WHEN NOT has_table_privilege('anon', 'public.notification_email_cooldowns', 'SELECT')
          AND NOT has_table_privilege('anon', 'public.notification_email_cooldowns', 'INSERT')
          AND NOT has_table_privilege('anon', 'public.notification_email_cooldowns', 'UPDATE')
          AND NOT has_table_privilege('anon', 'public.notification_email_cooldowns', 'DELETE')
          AND NOT has_table_privilege('authenticated', 'public.notification_email_cooldowns', 'SELECT')
          AND NOT has_table_privilege('authenticated', 'public.notification_email_cooldowns', 'INSERT')
          AND NOT has_table_privilege('authenticated', 'public.notification_email_cooldowns', 'UPDATE')
          AND NOT has_table_privilege('authenticated', 'public.notification_email_cooldowns', 'DELETE')
          AND NOT EXISTS (
            SELECT 1
              FROM pg_class c
              JOIN pg_namespace n ON n.oid = c.relnamespace
              CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) AS a
             WHERE n.nspname = 'public'
               AND c.relname = 'notification_email_cooldowns'
               AND a.grantee = 0::oid
          )
    THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    51,
    'privileges',
    'cooldown_table_granted_to_service_role',
    'service_role has SELECT/INSERT/UPDATE/DELETE',
    CASE WHEN has_table_privilege('service_role', 'public.notification_email_cooldowns', 'SELECT')
          AND has_table_privilege('service_role', 'public.notification_email_cooldowns', 'INSERT')
          AND has_table_privilege('service_role', 'public.notification_email_cooldowns', 'UPDATE')
          AND has_table_privilege('service_role', 'public.notification_email_cooldowns', 'DELETE')
    THEN 'ALL GRANTED' ELSE 'MISSING GRANT' END,
    CASE WHEN has_table_privilege('service_role', 'public.notification_email_cooldowns', 'SELECT')
          AND has_table_privilege('service_role', 'public.notification_email_cooldowns', 'INSERT')
          AND has_table_privilege('service_role', 'public.notification_email_cooldowns', 'UPDATE')
          AND has_table_privilege('service_role', 'public.notification_email_cooldowns', 'DELETE')
    THEN 'PASS' ELSE 'FAIL' END

  -- 6. All Three New RPCs Exist, Are SECURITY DEFINER, and Strictly service_role Only
  UNION ALL
  SELECT
    60,
    'rpcs',
    'three_new_rpcs_exist_security_definer',
    '3 functions (SECURITY DEFINER, search_path=public)',
    (
      SELECT COUNT(*)::text
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN (
           'advance_chat_session_read_watermark',
           'claim_owner_notification_email',
           'release_owner_notification_email_claim'
         )
         AND p.prosecdef = true
         AND array_to_string(COALESCE(p.proconfig, ARRAY[]::text[]), ',') ~ 'search_path="?public"?'
    ),
    CASE WHEN (
      SELECT COUNT(*)
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN (
           'advance_chat_session_read_watermark',
           'claim_owner_notification_email',
           'release_owner_notification_email_claim'
         )
         AND p.prosecdef = true
         AND array_to_string(COALESCE(p.proconfig, ARRAY[]::text[]), ',') ~ 'search_path="?public"?'
    ) = 3 THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    61,
    'rpcs',
    'new_rpcs_execute_blocked_for_anon_authenticated_and_public',
    '0 EXECUTE grants for anon, authenticated, and PUBLIC (ACL grantee=0) across all 3 RPCs',
    (
      'role_blocked=' || (
        SELECT COUNT(*)::text
          FROM (
            VALUES
              ('public.advance_chat_session_read_watermark(uuid, uuid, uuid)'),
              ('public.claim_owner_notification_email(text, text, uuid, text, uuid, integer)'),
              ('public.release_owner_notification_email_claim(text, uuid)')
          ) AS fn_list(sig)
          CROSS JOIN (VALUES ('anon'), ('authenticated')) AS role_list(rol)
         WHERE NOT has_function_privilege(role_list.rol, fn_list.sig, 'EXECUTE')
      ) || '/6, public_acl_exec_grants=' || (
        SELECT COUNT(*)::text
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS a
         WHERE n.nspname = 'public'
           AND p.proname IN (
             'advance_chat_session_read_watermark',
             'claim_owner_notification_email',
             'release_owner_notification_email_claim'
           )
           AND a.grantee = 0::oid
           AND a.privilege_type = 'EXECUTE'
      )
    ),
    CASE WHEN (
      SELECT COUNT(*)
        FROM (
          VALUES
            ('public.advance_chat_session_read_watermark(uuid, uuid, uuid)'),
            ('public.claim_owner_notification_email(text, text, uuid, text, uuid, integer)'),
            ('public.release_owner_notification_email_claim(text, uuid)')
        ) AS fn_list(sig)
        CROSS JOIN (VALUES ('anon'), ('authenticated')) AS role_list(rol)
       WHERE NOT has_function_privilege(role_list.rol, fn_list.sig, 'EXECUTE')
    ) = 6
    AND NOT EXISTS (
      SELECT 1
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS a
       WHERE n.nspname = 'public'
         AND p.proname IN (
           'advance_chat_session_read_watermark',
           'claim_owner_notification_email',
           'release_owner_notification_email_claim'
         )
         AND a.grantee = 0::oid
         AND a.privilege_type = 'EXECUTE'
    )
    THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    62,
    'rpcs',
    'new_rpcs_execute_granted_to_service_role',
    'true for service_role on all 3 RPCs',
    (
      SELECT COUNT(*)::text || ' of 3 granted to service_role'
        FROM (
          VALUES
            ('public.advance_chat_session_read_watermark(uuid, uuid, uuid)'),
            ('public.claim_owner_notification_email(text, text, uuid, text, uuid, integer)'),
            ('public.release_owner_notification_email_claim(text, uuid)')
        ) AS svc_fn(sig)
       WHERE has_function_privilege('service_role', svc_fn.sig, 'EXECUTE')
    ),
    CASE WHEN (
      SELECT COUNT(*)
        FROM (
          VALUES
            ('public.advance_chat_session_read_watermark(uuid, uuid, uuid)'),
            ('public.claim_owner_notification_email(text, text, uuid, text, uuid, integer)'),
            ('public.release_owner_notification_email_claim(text, uuid)')
        ) AS svc_fn(sig)
       WHERE has_function_privilege('service_role', svc_fn.sig, 'EXECUTE')
    ) = 3 THEN 'PASS' ELSE 'FAIL' END

  -- 7. Existing Security Policies & Column-Level Grants Unchanged
  UNION ALL
  SELECT
    70,
    'existing_security',
    'messages_remains_non_updatable_by_authenticated_and_blocked_for_anon',
    'authenticated UPDATE/DELETE=false, anon SELECT/INSERT=false',
    (
      'auth_upd=' || has_table_privilege('authenticated', 'public.messages', 'UPDATE')::text ||
      ', auth_del=' || has_table_privilege('authenticated', 'public.messages', 'DELETE')::text ||
      ', anon_sel=' || has_table_privilege('anon', 'public.messages', 'SELECT')::text ||
      ', anon_ins=' || has_table_privilege('anon', 'public.messages', 'INSERT')::text
    ),
    CASE WHEN NOT has_table_privilege('authenticated', 'public.messages', 'UPDATE')
          AND NOT has_table_privilege('authenticated', 'public.messages', 'DELETE')
          AND NOT has_table_privilege('anon', 'public.messages', 'SELECT')
          AND NOT has_table_privilege('anon', 'public.messages', 'INSERT')
    THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    71,
    'existing_security',
    'chat_sessions_authenticated_update_excludes_owner_last_read_at',
    'status, updated_at',
    COALESCE(
      (
        SELECT string_agg(column_name, ', ' ORDER BY column_name)
          FROM information_schema.column_privileges
         WHERE table_schema = 'public'
           AND table_name = 'chat_sessions'
           AND grantee = 'authenticated'
           AND privilege_type = 'UPDATE'
      ),
      'NONE'
    ),
    CASE WHEN COALESCE(
      (
        SELECT string_agg(column_name, ', ' ORDER BY column_name)
          FROM information_schema.column_privileges
         WHERE table_schema = 'public'
           AND table_name = 'chat_sessions'
           AND grantee = 'authenticated'
           AND privilege_type = 'UPDATE'
      ),
      'NONE'
    ) = 'status, updated_at' THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    72,
    'existing_security',
    'chat_sessions_close_only_rls_policy_intact',
    'Owners close own chat sessions (status = closed)',
    COALESCE(
      (
        SELECT policyname || ' -> ' || COALESCE(with_check, 'null')
          FROM pg_policies
         WHERE schemaname = 'public'
           AND tablename = 'chat_sessions'
           AND policyname = 'Owners close own chat sessions'
      ),
      'MISSING'
    ),
    CASE WHEN EXISTS (
      SELECT 1
        FROM pg_policies
       WHERE schemaname = 'public'
         AND tablename = 'chat_sessions'
         AND policyname = 'Owners close own chat sessions'
         AND with_check LIKE '%closed%'
    ) THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    73,
    'existing_security',
    'scan_events_authenticated_update_limited_to_is_read',
    'is_read',
    COALESCE(
      (
        SELECT string_agg(column_name, ', ' ORDER BY column_name)
          FROM information_schema.column_privileges
         WHERE table_schema = 'public'
           AND table_name = 'scan_events'
           AND grantee = 'authenticated'
           AND privilege_type = 'UPDATE'
      ),
      'NONE'
    ),
    CASE WHEN COALESCE(
      (
        SELECT string_agg(column_name, ', ' ORDER BY column_name)
          FROM information_schema.column_privileges
         WHERE table_schema = 'public'
           AND table_name = 'scan_events'
           AND grantee = 'authenticated'
           AND privilege_type = 'UPDATE'
      ),
      'NONE'
    ) = 'is_read' THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    74,
    'existing_security',
    'profiles_privileged_columns_still_protected',
    '0 privileged columns updatable by authenticated',
    (
      SELECT COUNT(*)::text
        FROM information_schema.column_privileges
       WHERE table_schema = 'public'
         AND table_name = 'profiles'
         AND grantee = 'authenticated'
         AND privilege_type = 'UPDATE'
         AND column_name IN ('id', 'email', 'role', 'plan', 'plan_status', 'tag_limit', 'stripe_customer_id', 'subscription_id', 'support_flag', 'support_notes')
    ),
    CASE WHEN (
      SELECT COUNT(*)
        FROM information_schema.column_privileges
       WHERE table_schema = 'public'
         AND table_name = 'profiles'
         AND grantee = 'authenticated'
         AND privilege_type = 'UPDATE'
         AND column_name IN ('id', 'email', 'role', 'plan', 'plan_status', 'tag_limit', 'stripe_customer_id', 'subscription_id', 'support_flag', 'support_notes')
    ) = 0 THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    75,
    'existing_security',
    'realtime_publication_tables_intact',
    'chat_sessions, messages, scan_events',
    COALESCE(
      (
        SELECT string_agg(tablename, ', ' ORDER BY tablename)
          FROM pg_publication_tables
         WHERE pubname = 'supabase_realtime'
           AND schemaname = 'public'
           AND tablename IN ('chat_sessions', 'messages', 'scan_events')
      ),
      'MISSING'
    ),
    CASE WHEN (
      SELECT COUNT(*)
        FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime'
         AND schemaname = 'public'
         AND tablename IN ('chat_sessions', 'messages', 'scan_events')
    ) = 3 THEN 'PASS' ELSE 'FAIL' END

  -- 8. Existing Development Data Presence & Current Snapshot
  UNION ALL
  SELECT
    80,
    'data_integrity',
    'dev_auth_users_and_profiles_intact',
    'auth.users >= 2, profiles >= 2, dev.owner active starter (limit 3)',
    (
      'auth.users=' || (SELECT COUNT(*)::text FROM auth.users) ||
      ', profiles=' || (SELECT COUNT(*)::text FROM public.profiles) ||
      ', dev_owner_ok=' || EXISTS (
        SELECT 1
          FROM public.profiles
         WHERE email = 'dev.owner@back2me.test'
           AND role = 'user'
           AND plan = 'starter'
           AND plan_status = 'active'
           AND tag_limit = 3
      )::text
    ),
    CASE WHEN (SELECT COUNT(*) FROM auth.users) >= 2
          AND (SELECT COUNT(*) FROM public.profiles) >= 2
          AND EXISTS (
            SELECT 1
              FROM public.profiles
             WHERE email = 'dev.owner@back2me.test'
               AND role = 'user'
               AND plan = 'starter'
               AND plan_status = 'active'
               AND tag_limit = 3
          )
    THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    81,
    'data_integrity',
    'dev_test_tag_B2M_DEV_0001_intact',
    'active orange child wristband',
    COALESCE(
      (
        SELECT status || ' ' || COALESCE(color, '') || ' ' || COALESCE(category, '') || ' ' || type
          FROM public.tags
         WHERE qr_code = 'B2M-DEV-0001'
      ),
      'MISSING'
    ),
    CASE WHEN EXISTS (
      SELECT 1
        FROM public.tags
       WHERE qr_code = 'B2M-DEV-0001'
         AND status = 'active'
         AND color = 'orange'
         AND category = 'child'
         AND type = 'wristband'
    ) THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    90,
    'data_counts_info',
    'current_development_row_counts_snapshot',
    'Informational current snapshot (not a pre/post migration diff)',
    (
      'chat_sessions=' || (SELECT COUNT(*)::text FROM public.chat_sessions) ||
      ', messages=' || (SELECT COUNT(*)::text FROM public.messages) ||
      ', scan_events=' || (SELECT COUNT(*)::text FROM public.scan_events) ||
      ', emergency_contacts=' || (SELECT COUNT(*)::text FROM public.emergency_contacts) ||
      ', cooldowns=' || (SELECT COUNT(*)::text FROM public.notification_email_cooldowns)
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
