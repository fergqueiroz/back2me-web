-- =============================================================================
-- BACK2ME GLOBAL — READ-ONLY DEVELOPMENT SCHEMA & SECURITY VERIFICATION SCRIPT
-- =============================================================================
-- Purpose:
--   Strictly read-only (SELECT-only) verification checklist to run in the
--   Supabase SQL Editor on `back2me-development` AFTER executing
--   `supabase/bootstrap_development_schema_only.sql`.
--
-- Behavior:
--   - Performs ZERO writes, DDL, or mutations.
--   - Executes as a single unified SELECT query so every PASS/FAIL schema,
--     security, column-grant, private-storage, and clean-data assertion appears
--     together in one result grid in the Supabase SQL Editor.
-- =============================================================================

WITH
table_counts AS (
  SELECT 'admin_audit_logs' AS tbl, COUNT(*)::bigint AS cnt FROM public.admin_audit_logs
  UNION ALL SELECT 'chat_sessions', COUNT(*)::bigint FROM public.chat_sessions
  UNION ALL SELECT 'emergency_contacts', COUNT(*)::bigint FROM public.emergency_contacts
  UNION ALL SELECT 'inquiries', COUNT(*)::bigint FROM public.inquiries
  UNION ALL SELECT 'inventory_ledger', COUNT(*)::bigint FROM public.inventory_ledger
  UNION ALL SELECT 'inventory_skus', COUNT(*)::bigint FROM public.inventory_skus
  UNION ALL SELECT 'marketing_sessions', COUNT(*)::bigint FROM public.marketing_sessions
  UNION ALL SELECT 'messages', COUNT(*)::bigint FROM public.messages
  UNION ALL SELECT 'notification_email_cooldowns', COUNT(*)::bigint FROM public.notification_email_cooldowns
  UNION ALL SELECT 'orders', COUNT(*)::bigint FROM public.orders
  UNION ALL SELECT 'owner_scan_alerts', COUNT(*)::bigint FROM public.owner_scan_alerts
  UNION ALL SELECT 'payment_fulfillment_locks', COUNT(*)::bigint FROM public.payment_fulfillment_locks
  UNION ALL SELECT 'profiles', COUNT(*)::bigint FROM public.profiles
  UNION ALL SELECT 'scan_events', COUNT(*)::bigint FROM public.scan_events
  UNION ALL SELECT 'scan_rate_limits', COUNT(*)::bigint FROM public.scan_rate_limits
  UNION ALL SELECT 'shipments', COUNT(*)::bigint FROM public.shipments
  UNION ALL SELECT 'tags', COUNT(*)::bigint FROM public.tags
  UNION ALL SELECT 'voice_call_authorizations', COUNT(*)::bigint FROM public.voice_call_authorizations
),
checks AS (
  -- 1. Schema Structure
  SELECT
    10 AS sort_order,
    'structure' AS check_group,
    'public_table_count' AS check_name,
    '18' AS expected,
    (SELECT COUNT(*)::text FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE') AS actual,
    CASE WHEN (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE') = 18 THEN 'PASS' ELSE 'FAIL' END AS status

  UNION ALL
  SELECT
    11,
    'structure',
    'public_pk_unique_fk_constraints',
    '45',
    (SELECT COUNT(*)::text FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public' AND c.contype IN ('p', 'u', 'f')),
    CASE WHEN (SELECT COUNT(*) FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public' AND c.contype IN ('p', 'u', 'f')) = 45 THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    12,
    'structure',
    'public_named_check_constraints',
    '31',
    (SELECT COUNT(*)::text FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public' AND c.contype = 'c'),
    CASE WHEN (SELECT COUNT(*) FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public' AND c.contype = 'c') = 31 THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    13,
    'structure',
    'public_secondary_indexes',
    '21',
    (SELECT COUNT(*)::text FROM pg_indexes WHERE schemaname = 'public' AND indexname LIKE 'idx_%'),
    CASE WHEN (SELECT COUNT(*) FROM pg_indexes WHERE schemaname = 'public' AND indexname LIKE 'idx_%') = 21 THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    14,
    'structure',
    'required_extensions_installed',
    'pgcrypto, uuid-ossp',
    COALESCE((SELECT string_agg(extname, ', ' ORDER BY extname) FROM pg_extension WHERE extname IN ('pgcrypto', 'uuid-ossp')), 'NONE'),
    CASE WHEN (SELECT COUNT(*) FROM pg_extension WHERE extname IN ('pgcrypto', 'uuid-ossp')) = 2 THEN 'PASS' ELSE 'FAIL' END

  -- 2. Functions, Triggers & Scoped RPCs
  UNION ALL
  SELECT
    20,
    'functions_triggers',
    'public_custom_functions_and_rpcs',
    '17',
    (
      SELECT COUNT(*)::text
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN (
           'advance_chat_session_read_watermark',
           'check_and_consume_scan_rate_limit',
           'claim_owner_notification_email',
           'claim_voice_call_authorization',
           'cleanup_expired_scan_rate_limits',
           'cleanup_expired_voice_call_authorizations',
           'enforce_permanent_tag_deactivation',
           'get_public_tag_emergency_contacts',
           'get_public_tag_scan',
           'handle_new_user',
           'handle_orders_updated_at',
           'mark_owner_scans_read',
           'protect_profile_privileged_fields',
           'protect_tag_lifecycle_fields',
           'record_scan_enumeration_miss',
           'release_owner_notification_email_claim',
           'sync_owner_scan_alert'
         )
    ),
    CASE WHEN (
      SELECT COUNT(*)
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN (
           'advance_chat_session_read_watermark',
           'check_and_consume_scan_rate_limit',
           'claim_owner_notification_email',
           'claim_voice_call_authorization',
           'cleanup_expired_scan_rate_limits',
           'cleanup_expired_voice_call_authorizations',
           'enforce_permanent_tag_deactivation',
           'get_public_tag_emergency_contacts',
           'get_public_tag_scan',
           'handle_new_user',
           'handle_orders_updated_at',
           'mark_owner_scans_read',
           'protect_profile_privileged_fields',
           'protect_tag_lifecycle_fields',
           'record_scan_enumeration_miss',
           'release_owner_notification_email_claim',
           'sync_owner_scan_alert'
         )
    ) = 17 THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    21,
    'functions_triggers',
    'custom_triggers_installed',
    '6',
    (
      SELECT COUNT(*)::text
        FROM pg_trigger t
       WHERE NOT t.tgisinternal
         AND t.tgname IN (
           'on_auth_user_created',
           'trg_orders_updated_at',
           'trg_enforce_permanent_tag_deactivation',
           'trg_protect_profile_privileged_fields',
           'trg_protect_tag_lifecycle_fields',
           'trg_sync_owner_scan_alert'
         )
    ),
    CASE WHEN (
      SELECT COUNT(*)
        FROM pg_trigger t
       WHERE NOT t.tgisinternal
         AND t.tgname IN (
           'on_auth_user_created',
           'trg_orders_updated_at',
           'trg_enforce_permanent_tag_deactivation',
           'trg_protect_profile_privileged_fields',
           'trg_protect_tag_lifecycle_fields',
           'trg_sync_owner_scan_alert'
         )
    ) = 6 THEN 'PASS' ELSE 'FAIL' END

  -- 3. Row Level Security & Hardened Policies
  UNION ALL
  SELECT
    30,
    'rls_policies',
    'rls_enabled_on_all_18_public_tables',
    '18',
    (SELECT COUNT(*)::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity = true),
    CASE WHEN (SELECT COUNT(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity = true) = 18 THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    31,
    'rls_policies',
    'no_vulnerable_legacy_public_policies',
    '0',
    (
      SELECT COUNT(*)::text
        FROM pg_policies
       WHERE (schemaname = 'public' AND policyname IN (
         'Anyone can read all tags',
         'Public read contacts of active tags',
         'Finders read own chat sessions',
         'Finders read by session',
         'Finders insert chat sessions',
         'Insert messages if session is not closed',
         'Owners update shipments',
         'Owners manage own tags'
       ))
          OR (schemaname = 'storage' AND tablename = 'objects' AND policyname IN (
         'Allow public read access to tag photos',
         'Allow public read access to chat photos'
       ))
    ),
    CASE WHEN (
      SELECT COUNT(*)
        FROM pg_policies
       WHERE (schemaname = 'public' AND policyname IN (
         'Anyone can read all tags',
         'Public read contacts of active tags',
         'Finders read own chat sessions',
         'Finders read by session',
         'Finders insert chat sessions',
         'Insert messages if session is not closed',
         'Owners update shipments',
         'Owners manage own tags'
       ))
          OR (schemaname = 'storage' AND tablename = 'objects' AND policyname IN (
         'Allow public read access to tag photos',
         'Allow public read access to chat photos'
       ))
    ) = 0 THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    32,
    'rls_policies',
    'public_rls_policy_count',
    '21',
    (SELECT COUNT(*)::text FROM pg_policies WHERE schemaname = 'public'),
    CASE WHEN (SELECT COUNT(*) FROM pg_policies WHERE schemaname = 'public') = 21 THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    33,
    'rls_policies',
    'storage_object_owner_scoped_policies_only',
    '4',
    (
      SELECT COUNT(*)::text
        FROM pg_policies
       WHERE schemaname = 'storage'
         AND tablename = 'objects'
         AND policyname IN (
           'Allow authenticated users to upload own tag photos',
           'Allow users to read their own tag photos',
           'Allow users to update their own tag photos',
           'Allow users to delete their own tag photos'
         )
    ),
    CASE WHEN (
      SELECT COUNT(*)
        FROM pg_policies
       WHERE schemaname = 'storage'
         AND tablename = 'objects'
         AND policyname IN (
           'Allow authenticated users to upload own tag photos',
           'Allow users to read their own tag photos',
           'Allow users to update their own tag photos',
           'Allow users to delete their own tag photos'
         )
    ) = 4 THEN 'PASS' ELSE 'FAIL' END

  -- 4. Realtime & Private Storage
  UNION ALL
  SELECT
    40,
    'realtime_storage',
    'supabase_realtime_public_tables',
    'chat_sessions, messages, owner_scan_alerts',
    COALESCE((SELECT string_agg(tablename, ', ' ORDER BY tablename) FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public'), 'NONE'),
    CASE WHEN (SELECT string_agg(tablename, ', ' ORDER BY tablename) FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public') = 'chat_sessions, messages, owner_scan_alerts' THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    41,
    'realtime_storage',
    'private_storage_buckets_with_5mb_image_limits',
    'chat-photos (public=false, limit=5242880), tag-photos (public=false, limit=5242880)',
    COALESCE((SELECT string_agg(id || ' (public=' || public::text || ', limit=' || COALESCE(file_size_limit::text, 'NULL') || ')', ', ' ORDER BY id) FROM storage.buckets WHERE id IN ('tag-photos', 'chat-photos')), 'NONE'),
    CASE WHEN (
      SELECT COUNT(*)
        FROM storage.buckets
       WHERE id IN ('tag-photos', 'chat-photos')
         AND public = false
         AND file_size_limit = 5242880
         AND allowed_mime_types IS NOT NULL
         AND NOT ('image/svg+xml' = ANY(allowed_mime_types))
    ) = 2 THEN 'PASS' ELSE 'FAIL' END

  -- 5. Clean Seed Data & Zero Production Leakage
  UNION ALL
  SELECT
    50,
    'clean_seed_data',
    'inventory_skus_seed_rows',
    '10',
    (SELECT cnt::text FROM table_counts WHERE tbl = 'inventory_skus'),
    CASE WHEN (SELECT cnt FROM table_counts WHERE tbl = 'inventory_skus') = 10 THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    51,
    'clean_seed_data',
    'inventory_skus_zero_stock_and_sold',
    'stock=0, sold=0',
    (SELECT 'stock=' || COALESCE(SUM(stock_level), 0)::text || ', sold=' || COALESCE(SUM(sold_level), 0)::text FROM public.inventory_skus),
    CASE WHEN (SELECT COALESCE(SUM(stock_level), 0) + COALESCE(SUM(sold_level), 0) FROM public.inventory_skus) = 0 THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    52,
    'clean_seed_data',
    'other_13_public_tables_total_rows',
    '0',
    (SELECT SUM(cnt)::text FROM table_counts WHERE tbl <> 'inventory_skus'),
    CASE WHEN (SELECT SUM(cnt) FROM table_counts WHERE tbl <> 'inventory_skus') = 0 THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    53,
    'clean_seed_data',
    'auth_users_row_count',
    '0',
    (SELECT COUNT(*)::text FROM auth.users),
    CASE WHEN (SELECT COUNT(*) FROM auth.users) = 0 THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    54,
    'clean_seed_data',
    'storage_objects_row_count',
    '0',
    (SELECT COUNT(*)::text FROM storage.objects),
    CASE WHEN (SELECT COUNT(*) FROM storage.objects) = 0 THEN 'PASS' ELSE 'FAIL' END

  -- 6. Hardened Column-Level & Role-Level API Grants Audit
  UNION ALL
  SELECT
    60,
    'api_grants',
    'anon_zero_table_grants_outside_marketing_insert',
    '0',
    (
      SELECT COUNT(*)::text
        FROM information_schema.role_table_grants
       WHERE table_schema = 'public'
         AND grantee = 'anon'
         AND NOT (table_name = 'marketing_sessions' AND privilege_type = 'INSERT')
    ),
    CASE WHEN (
      SELECT COUNT(*)
        FROM information_schema.role_table_grants
       WHERE table_schema = 'public'
         AND grantee = 'anon'
         AND NOT (table_name = 'marketing_sessions' AND privilege_type = 'INSERT')
    ) = 0 THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    61,
    'api_grants',
    'authenticated_zero_update_on_privileged_profile_columns',
    '0',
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
    62,
    'api_grants',
    'authenticated_zero_update_on_protected_tag_columns',
    '0',
    (
      SELECT COUNT(*)::text
        FROM information_schema.column_privileges
       WHERE table_schema = 'public'
         AND table_name = 'tags'
         AND grantee = 'authenticated'
         AND privilege_type = 'UPDATE'
         AND column_name IN ('id', 'user_id', 'qr_code', 'type', 'color', 'size', 'status', 'order_id', 'created_at', 'activated_at', 'deactivated_at')
    ),
    CASE WHEN (
      SELECT COUNT(*)
        FROM information_schema.column_privileges
       WHERE table_schema = 'public'
         AND table_name = 'tags'
         AND grantee = 'authenticated'
         AND privilege_type = 'UPDATE'
         AND column_name IN ('id', 'user_id', 'qr_code', 'type', 'color', 'size', 'status', 'order_id', 'created_at', 'activated_at', 'deactivated_at')
    ) = 0 THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    63,
    'api_grants',
    'authenticated_zero_update_on_shipments',
    '0',
    (
      SELECT COUNT(*)::text
        FROM information_schema.role_table_grants
       WHERE table_schema = 'public'
         AND table_name = 'shipments'
         AND grantee = 'authenticated'
         AND privilege_type IN ('INSERT', 'UPDATE', 'DELETE')
    ),
    CASE WHEN (
      SELECT COUNT(*)
        FROM information_schema.role_table_grants
       WHERE table_schema = 'public'
         AND table_name = 'shipments'
         AND grantee = 'authenticated'
         AND privilege_type IN ('INSERT', 'UPDATE', 'DELETE')
    ) = 0 THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    64,
    'api_grants',
    'authenticated_zero_grants_on_service_only_tables',
    '0',
    (
      SELECT COUNT(*)::text
        FROM information_schema.role_table_grants
       WHERE table_schema = 'public'
         AND grantee = 'authenticated'
         AND table_name IN ('inventory_ledger', 'admin_audit_logs', 'payment_fulfillment_locks', 'inquiries', 'scan_events', 'notification_email_cooldowns', 'scan_rate_limits', 'voice_call_authorizations')
    ),
    CASE WHEN (
      SELECT COUNT(*)
        FROM information_schema.role_table_grants
       WHERE table_schema = 'public'
         AND grantee = 'authenticated'
         AND table_name IN ('inventory_ledger', 'admin_audit_logs', 'payment_fulfillment_locks', 'inquiries', 'scan_events', 'notification_email_cooldowns', 'scan_rate_limits', 'voice_call_authorizations')
    ) = 0 THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    65,
    'api_grants',
    'no_ddl_or_truncate_grants_for_anon_or_authenticated',
    '0',
    (
      SELECT COUNT(*)::text
        FROM information_schema.role_table_grants
       WHERE table_schema = 'public'
         AND grantee IN ('anon', 'authenticated')
         AND privilege_type IN ('TRUNCATE', 'REFERENCES', 'TRIGGER')
    ),
    CASE WHEN (
      SELECT COUNT(*)
        FROM information_schema.role_table_grants
       WHERE table_schema = 'public'
         AND grantee IN ('anon', 'authenticated')
         AND privilege_type IN ('TRUNCATE', 'REFERENCES', 'TRIGGER')
    ) = 0 THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    66,
    'api_grants',
    'service_role_tables_granted',
    '18',
    (
      SELECT COUNT(DISTINCT table_name)::text
        FROM information_schema.role_table_grants
       WHERE table_schema = 'public'
         AND grantee = 'service_role'
    ),
    CASE WHEN (
      SELECT COUNT(DISTINCT table_name)
        FROM information_schema.role_table_grants
       WHERE table_schema = 'public'
         AND grantee = 'service_role'
    ) = 18 THEN 'PASS' ELSE 'FAIL' END

  UNION ALL
  SELECT
    67,
    'api_grants',
    'scan_ratelimit_and_voice_rpcs_service_role_only',
    '7 service_role-only RPCs',
    (
      SELECT COUNT(*)::text
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN (
           'get_public_tag_scan',
           'get_public_tag_emergency_contacts',
           'check_and_consume_scan_rate_limit',
           'record_scan_enumeration_miss',
           'cleanup_expired_scan_rate_limits',
           'claim_voice_call_authorization',
           'cleanup_expired_voice_call_authorizations'
         )
         AND p.proacl IS NOT NULL
         AND NOT (
           cardinality(p.proacl) > 0
           AND EXISTS (
             SELECT 1 FROM aclexplode(p.proacl) a
              WHERE a.grantee = 0::oid AND a.privilege_type = 'EXECUTE'
           )
         )
         AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
         AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')
         AND has_function_privilege('service_role', p.oid, 'EXECUTE')
    ),
    CASE WHEN (
      SELECT COUNT(*)
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN (
           'get_public_tag_scan',
           'get_public_tag_emergency_contacts',
           'check_and_consume_scan_rate_limit',
           'record_scan_enumeration_miss',
           'cleanup_expired_scan_rate_limits',
           'claim_voice_call_authorization',
           'cleanup_expired_voice_call_authorizations'
         )
         AND p.proacl IS NOT NULL
         AND NOT (
           cardinality(p.proacl) > 0
           AND EXISTS (
             SELECT 1 FROM aclexplode(p.proacl) a
              WHERE a.grantee = 0::oid AND a.privilege_type = 'EXECUTE'
           )
         )
         AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
         AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')
         AND has_function_privilege('service_role', p.oid, 'EXECUTE')
    ) = 7 THEN 'PASS' ELSE 'FAIL' END

  -- 7. Effective Grant Matrix Snapshot (informational per-table summary)
  UNION ALL
  SELECT
    70 + ROW_NUMBER() OVER (ORDER BY t.table_name),
    'effective_grants_matrix',
    t.table_name,
    'anon=[' || COALESCE((
      SELECT string_agg(privilege_type, ',' ORDER BY privilege_type)
        FROM information_schema.role_table_grants g
       WHERE g.table_schema = 'public' AND g.table_name = t.table_name AND g.grantee = 'anon'
    ), 'NONE') || ']',
    'authenticated=[' || COALESCE((
      SELECT string_agg(privilege_type, ',' ORDER BY privilege_type)
        FROM information_schema.role_table_grants g
       WHERE g.table_schema = 'public' AND g.table_name = t.table_name AND g.grantee = 'authenticated'
    ), 'NONE') || '] | service_role=[' || COALESCE((
      SELECT string_agg(privilege_type, ',' ORDER BY privilege_type)
        FROM information_schema.role_table_grants g
       WHERE g.table_schema = 'public' AND g.table_name = t.table_name AND g.grantee = 'service_role'
    ), 'NONE') || ']',
    'INFO'
  FROM information_schema.tables t
  WHERE t.table_schema = 'public'
    AND t.table_type = 'BASE TABLE'
)
SELECT check_group, check_name, expected, actual, status
  FROM checks
 ORDER BY sort_order;
