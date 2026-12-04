-- =============================================================================
-- BACK2ME GLOBAL — READ-ONLY PRODUCTION POST-MIGRATION VERIFICATION
-- =============================================================================
-- TARGET PROJECT:
--   Project:    Back2me-global (PRODUCTION)
--   Project ID: rxspdbcduqhqstzhoyuq
--
-- Purpose:
--   Strictly read-only (SELECT-only) verification checklist to execute in the
--   Supabase SQL Editor AFTER Stage A + Stage B + Stage C are complete.
--
-- Guarantees:
--   - Performs ZERO writes, DDL, or mutations.
--   - Uses NULL and cardinality > 0 guards around every aclexplode() call.
--   - Never outputs personal information, emails, phone numbers, QR codes, or secrets.
-- =============================================================================

WITH checks AS (
  -- 1. All 18 public tables exist
  SELECT
    10 AS sort_order,
    'structure' AS check_group,
    'public_table_count' AS check_name,
    '18' AS expected,
    (SELECT COUNT(*)::text FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE') AS actual,
    CASE WHEN (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE') = 18 THEN 'PASS' ELSE 'FAIL' END AS status

  -- 2. RLS enabled on all 18 public tables
  UNION ALL
  SELECT
    20,
    'rls',
    'rls_enabled_on_all_18_public_tables',
    '18',
    (SELECT COUNT(*)::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity = true),
    CASE WHEN (SELECT COUNT(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity = true) = 18 THEN 'PASS' ELSE 'FAIL' END

  -- 3. All 17 custom functions/RPCs present
  UNION ALL
  SELECT
    30,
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

  -- 4. All 6 custom triggers installed
  UNION ALL
  SELECT
    40,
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

  -- 5. Zero legacy vulnerable RLS or storage policies remain
  UNION ALL
  SELECT
    50,
    'rls',
    'zero_legacy_vulnerable_policies',
    '0',
    (
      SELECT COUNT(*)::text
        FROM pg_policies
       WHERE (schemaname = 'public' AND policyname IN (
         'Anyone can read all tags',
         'Public read contacts of active tags',
         'Anyone can insert scans',
         'Owners read own scans',
         'Owners update own scans',
         'Finders read own chat sessions',
         'Finders read by session',
         'Finders insert chat sessions',
         'Insert messages if session is not closed',
         'Owners update own chat sessions',
         'Owners update shipments',
         'Owners manage own tags'
       ))
          OR (schemaname = 'storage' AND tablename = 'objects' AND policyname IN (
         'Allow public read access to tag photos',
         'Allow public read access to chat photos',
         'Allow authenticated users to upload tag photos'
       ))
    ),
    CASE WHEN (
      SELECT COUNT(*)
        FROM pg_policies
       WHERE (schemaname = 'public' AND policyname IN (
         'Anyone can read all tags',
         'Public read contacts of active tags',
         'Anyone can insert scans',
         'Owners read own scans',
         'Owners update own scans',
         'Finders read own chat sessions',
         'Finders read by session',
         'Finders insert chat sessions',
         'Insert messages if session is not closed',
         'Owners update own chat sessions',
         'Owners update shipments',
         'Owners manage own tags'
       ))
          OR (schemaname = 'storage' AND tablename = 'objects' AND policyname IN (
         'Allow public read access to tag photos',
         'Allow public read access to chat photos',
         'Allow authenticated users to upload tag photos'
       ))
    ) = 0 THEN 'PASS' ELSE 'FAIL' END

  -- 6. Hardened public & storage policy counts (21 public + 4 storage)
  UNION ALL
  SELECT
    60,
    'rls',
    'hardened_policy_counts',
    'public=21, storage_tag_photos=4',
    format(
      'public=%s, storage_tag_photos=%s',
      (SELECT COUNT(*) FROM pg_policies WHERE schemaname = 'public'),
      (SELECT COUNT(*) FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname IN (
        'Allow authenticated users to upload own tag photos',
        'Allow users to read their own tag photos',
        'Allow users to update their own tag photos',
        'Allow users to delete their own tag photos'
      ))
    ),
    CASE WHEN (
      (SELECT COUNT(*) FROM pg_policies WHERE schemaname = 'public') = 21
      AND (SELECT COUNT(*) FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname IN (
        'Allow authenticated users to upload own tag photos',
        'Allow users to read their own tag photos',
        'Allow users to update their own tag photos',
        'Allow users to delete their own tag photos'
      )) = 4
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 7. All 10 service_role-only RPCs strictly locked down (no PUBLIC, anon, or authenticated EXECUTE)
  UNION ALL
  SELECT
    70,
    'rpc_privileges',
    'service_role_only_rpcs_locked',
    '10 service_role-only RPCs',
    (
      SELECT COUNT(*)::text
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN (
           'get_public_tag_scan',
           'get_public_tag_emergency_contacts',
           'advance_chat_session_read_watermark',
           'claim_owner_notification_email',
           'release_owner_notification_email_claim',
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
           'advance_chat_session_read_watermark',
           'claim_owner_notification_email',
           'release_owner_notification_email_claim',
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
    ) = 10 THEN 'PASS' ELSE 'FAIL' END

  -- 8. Authorized Owner RPC mark_owner_scans_read & owner_scan_alerts SELECT preserved
  UNION ALL
  SELECT
    80,
    'owner_permissions',
    'owner_scan_alerts_and_mark_read_rpc',
    'owner_scan_alerts_select=true, owner_scan_alerts_write=false, mark_owner_scans_read_auth=true, anon_all=false',
    format(
      'owner_scan_alerts_select=%s, owner_scan_alerts_write=%s, mark_owner_scans_read_auth=%s, anon_all=%s',
      has_table_privilege('authenticated', 'public.owner_scan_alerts', 'SELECT')::text,
      (
        has_table_privilege('authenticated', 'public.owner_scan_alerts', 'INSERT')
        OR has_table_privilege('authenticated', 'public.owner_scan_alerts', 'UPDATE')
        OR has_table_privilege('authenticated', 'public.owner_scan_alerts', 'DELETE')
      )::text,
      has_function_privilege('authenticated', 'public.mark_owner_scans_read(uuid[])', 'EXECUTE')::text,
      (
        has_table_privilege('anon', 'public.owner_scan_alerts', 'SELECT')
        OR has_function_privilege('anon', 'public.mark_owner_scans_read(uuid[])', 'EXECUTE')
      )::text
    ),
    CASE WHEN (
      has_table_privilege('authenticated', 'public.owner_scan_alerts', 'SELECT')
      AND NOT has_table_privilege('authenticated', 'public.owner_scan_alerts', 'INSERT')
      AND NOT has_table_privilege('authenticated', 'public.owner_scan_alerts', 'UPDATE')
      AND NOT has_table_privilege('authenticated', 'public.owner_scan_alerts', 'DELETE')
      AND has_function_privilege('authenticated', 'public.mark_owner_scans_read(uuid[])', 'EXECUTE')
      AND NOT has_table_privilege('anon', 'public.owner_scan_alerts', 'SELECT')
      AND NOT has_function_privilege('anon', 'public.mark_owner_scans_read(uuid[])', 'EXECUTE')
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 9. Zero anon/authenticated grants on service-only tables (8 tables)
  UNION ALL
  SELECT
    90,
    'table_privileges',
    'zero_client_grants_on_service_only_tables',
    '0',
    (
      SELECT COUNT(*)::text
        FROM information_schema.role_table_grants
       WHERE table_schema = 'public'
         AND grantee IN ('anon', 'authenticated')
         AND table_name IN (
           'admin_audit_logs',
           'inquiries',
           'inventory_ledger',
           'notification_email_cooldowns',
           'payment_fulfillment_locks',
           'scan_events',
           'scan_rate_limits',
           'voice_call_authorizations'
         )
    ),
    CASE WHEN (
      SELECT COUNT(*)
        FROM information_schema.role_table_grants
       WHERE table_schema = 'public'
         AND grantee IN ('anon', 'authenticated')
         AND table_name IN (
           'admin_audit_logs',
           'inquiries',
           'inventory_ledger',
           'notification_email_cooldowns',
           'payment_fulfillment_locks',
           'scan_events',
           'scan_rate_limits',
           'voice_call_authorizations'
         )
    ) = 0 THEN 'PASS' ELSE 'FAIL' END

  -- 10. Realtime publication matches exact consent-safe set (no raw scan_events)
  UNION ALL
  SELECT
    100,
    'realtime',
    'supabase_realtime_public_tables',
    'chat_sessions, messages, owner_scan_alerts',
    COALESCE((
      SELECT string_agg(tablename, ', ' ORDER BY tablename)
        FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime' AND schemaname = 'public'
    ), 'NONE'),
    CASE WHEN (
      SELECT string_agg(tablename, ', ' ORDER BY tablename)
        FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime' AND schemaname = 'public'
    ) = 'chat_sessions, messages, owner_scan_alerts' THEN 'PASS' ELSE 'FAIL' END

  -- 11. Both storage buckets private, 5 MB limit, image-only (no SVG)
  UNION ALL
  SELECT
    110,
    'storage',
    'private_storage_buckets_hardened',
    '2 private buckets (5242880, no SVG)',
    COALESCE((
      SELECT string_agg(id || '(public=' || public::text || ',limit=' || COALESCE(file_size_limit::text, 'NULL') || ')', ', ' ORDER BY id)
        FROM storage.buckets
       WHERE id IN ('tag-photos', 'chat-photos')
    ), 'NONE'),
    CASE WHEN (
      SELECT COUNT(*)
        FROM storage.buckets
       WHERE id IN ('tag-photos', 'chat-photos')
         AND public = false
         AND file_size_limit = 5242880
         AND allowed_mime_types IS NOT NULL
         AND NOT ('image/svg+xml' = ANY(allowed_mime_types))
    ) = 2 THEN 'PASS' ELSE 'FAIL' END

  -- 12. Production inventory, customer data, and owner_scan_alerts backfill integrity
  UNION ALL
  SELECT
    120,
    'data_preservation',
    'production_inventory_and_backfill_intact',
    'tags>=1733, skus=10, ledger>=912, profiles>=6, orders>=5, alerts=scan_events, unconsented_leaks=0',
    format(
      'tags=%s, skus=%s, ledger=%s, profiles=%s, orders=%s, scan_events=%s, owner_scan_alerts=%s, unconsented_leaks=%s',
      (SELECT COUNT(*) FROM public.tags),
      (SELECT COUNT(*) FROM public.inventory_skus),
      (SELECT COUNT(*) FROM public.inventory_ledger),
      (SELECT COUNT(*) FROM public.profiles),
      (SELECT COUNT(*) FROM public.orders),
      (SELECT COUNT(*) FROM public.scan_events),
      (SELECT COUNT(*) FROM public.owner_scan_alerts),
      (SELECT COUNT(*) FROM public.owner_scan_alerts WHERE location_consent_status <> 'granted' AND (latitude IS NOT NULL OR longitude IS NOT NULL))
    ),
    CASE WHEN (
      (SELECT COUNT(*) FROM public.tags) >= 1733
      AND (SELECT COUNT(*) FROM public.inventory_skus) = 10
      AND (SELECT COUNT(*) FROM public.inventory_ledger) >= 912
      AND (SELECT COUNT(*) FROM public.profiles) >= 6
      AND (SELECT COUNT(*) FROM public.orders) >= 5
      AND (SELECT COUNT(*) FROM public.owner_scan_alerts) = (SELECT COUNT(*) FROM public.scan_events)
      AND (SELECT COUNT(*) FROM public.owner_scan_alerts WHERE location_consent_status <> 'granted' AND (latitude IS NOT NULL OR longitude IS NOT NULL)) = 0
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 13. Effective column-level permissions on public.profiles (direct + table + inherited + PUBLIC ACL OID 0)
  UNION ALL
  SELECT
    130,
    'column_privileges',
    'profiles_effective_column_permissions',
    'auth_select=true, auth_update=[avatar_url, name, phone, shipping_city, shipping_country, shipping_name, shipping_state, shipping_street, shipping_zip], auth_other_write=false, anon_any=false, public_acl_any=false',
    format(
      'auth_select=%s, auth_update=[%s], auth_other_write=%s, anon_any=%s, public_acl_any=%s',
      has_table_privilege('authenticated', 'public.profiles', 'SELECT')::text,
      COALESCE((
        SELECT string_agg(a.attname, ', ' ORDER BY a.attname)
          FROM pg_attribute a
         WHERE a.attrelid = 'public.profiles'::regclass
           AND a.attnum > 0
           AND NOT a.attisdropped
           AND has_column_privilege('authenticated', a.attrelid, a.attnum, 'UPDATE')
      ), 'NONE'),
      (
        has_table_privilege('authenticated', 'public.profiles', 'INSERT')
        OR has_table_privilege('authenticated', 'public.profiles', 'DELETE')
        OR has_table_privilege('authenticated', 'public.profiles', 'TRUNCATE')
        OR has_table_privilege('authenticated', 'public.profiles', 'TRIGGER')
        OR EXISTS (
          SELECT 1
            FROM pg_attribute a
           WHERE a.attrelid = 'public.profiles'::regclass
             AND a.attnum > 0
             AND NOT a.attisdropped
             AND has_column_privilege('authenticated', a.attrelid, a.attnum, 'INSERT')
        )
      )::text,
      (
        has_table_privilege('anon', 'public.profiles', 'SELECT')
        OR has_table_privilege('anon', 'public.profiles', 'INSERT')
        OR has_table_privilege('anon', 'public.profiles', 'UPDATE')
        OR has_table_privilege('anon', 'public.profiles', 'DELETE')
        OR has_table_privilege('anon', 'public.profiles', 'TRUNCATE')
        OR has_table_privilege('anon', 'public.profiles', 'REFERENCES')
        OR has_table_privilege('anon', 'public.profiles', 'TRIGGER')
        OR EXISTS (
          SELECT 1
            FROM pg_attribute a
           WHERE a.attrelid = 'public.profiles'::regclass
             AND a.attnum > 0
             AND NOT a.attisdropped
             AND (
               has_column_privilege('anon', a.attrelid, a.attnum, 'SELECT')
               OR has_column_privilege('anon', a.attrelid, a.attnum, 'INSERT')
               OR has_column_privilege('anon', a.attrelid, a.attnum, 'UPDATE')
               OR has_column_privilege('anon', a.attrelid, a.attnum, 'REFERENCES')
             )
        )
      )::text,
      (
        COALESCE((
          SELECT
            CASE
              WHEN c.relacl IS NOT NULL AND cardinality(c.relacl) > 0 THEN
                EXISTS (SELECT 1 FROM aclexplode(c.relacl) acl WHERE acl.grantee = 0::oid)
              ELSE false
            END
          FROM pg_class c
          WHERE c.oid = 'public.profiles'::regclass
        ), true)
        OR EXISTS (
          SELECT 1
            FROM pg_attribute a
           WHERE a.attrelid = 'public.profiles'::regclass
             AND a.attnum > 0
             AND NOT a.attisdropped
             AND a.attacl IS NOT NULL
             AND cardinality(a.attacl) > 0
             AND EXISTS (
               SELECT 1
                 FROM aclexplode(a.attacl) acl
                WHERE acl.grantee = 0::oid
             )
        )
      )::text
    ),
    CASE WHEN (
      has_table_privilege('authenticated', 'public.profiles', 'SELECT')
      AND COALESCE((
        SELECT string_agg(a.attname, ', ' ORDER BY a.attname)
          FROM pg_attribute a
         WHERE a.attrelid = 'public.profiles'::regclass
           AND a.attnum > 0
           AND NOT a.attisdropped
           AND has_column_privilege('authenticated', a.attrelid, a.attnum, 'UPDATE')
      ), 'NONE') = 'avatar_url, name, phone, shipping_city, shipping_country, shipping_name, shipping_state, shipping_street, shipping_zip'
      AND NOT (
        has_table_privilege('authenticated', 'public.profiles', 'INSERT')
        OR has_table_privilege('authenticated', 'public.profiles', 'DELETE')
        OR has_table_privilege('authenticated', 'public.profiles', 'TRUNCATE')
        OR has_table_privilege('authenticated', 'public.profiles', 'TRIGGER')
        OR EXISTS (
          SELECT 1
            FROM pg_attribute a
           WHERE a.attrelid = 'public.profiles'::regclass
             AND a.attnum > 0
             AND NOT a.attisdropped
             AND has_column_privilege('authenticated', a.attrelid, a.attnum, 'INSERT')
        )
      )
      AND NOT (
        has_table_privilege('anon', 'public.profiles', 'SELECT')
        OR has_table_privilege('anon', 'public.profiles', 'INSERT')
        OR has_table_privilege('anon', 'public.profiles', 'UPDATE')
        OR has_table_privilege('anon', 'public.profiles', 'DELETE')
        OR has_table_privilege('anon', 'public.profiles', 'TRUNCATE')
        OR has_table_privilege('anon', 'public.profiles', 'REFERENCES')
        OR has_table_privilege('anon', 'public.profiles', 'TRIGGER')
        OR EXISTS (
          SELECT 1
            FROM pg_attribute a
           WHERE a.attrelid = 'public.profiles'::regclass
             AND a.attnum > 0
             AND NOT a.attisdropped
             AND (
               has_column_privilege('anon', a.attrelid, a.attnum, 'SELECT')
               OR has_column_privilege('anon', a.attrelid, a.attnum, 'INSERT')
               OR has_column_privilege('anon', a.attrelid, a.attnum, 'UPDATE')
               OR has_column_privilege('anon', a.attrelid, a.attnum, 'REFERENCES')
             )
        )
      )
      AND NOT (
        COALESCE((
          SELECT
            CASE
              WHEN c.relacl IS NOT NULL AND cardinality(c.relacl) > 0 THEN
                EXISTS (SELECT 1 FROM aclexplode(c.relacl) acl WHERE acl.grantee = 0::oid)
              ELSE false
            END
          FROM pg_class c
          WHERE c.oid = 'public.profiles'::regclass
        ), true)
        OR EXISTS (
          SELECT 1
            FROM pg_attribute a
           WHERE a.attrelid = 'public.profiles'::regclass
             AND a.attnum > 0
             AND NOT a.attisdropped
             AND a.attacl IS NOT NULL
             AND cardinality(a.attacl) > 0
             AND EXISTS (
               SELECT 1
                 FROM aclexplode(a.attacl) acl
                WHERE acl.grantee = 0::oid
             )
        )
      )
    ) THEN 'PASS' ELSE 'FAIL' END

  -- 14. Effective column-level permissions on public.tags (direct + table + inherited + PUBLIC ACL OID 0)
  UNION ALL
  SELECT
    140,
    'column_privileges',
    'tags_effective_column_permissions',
    'auth_select=true, auth_update=[assigned_to, category, medical_info, owner_message, phone, photo_url], auth_other_write=false, anon_any=false, public_acl_any=false',
    format(
      'auth_select=%s, auth_update=[%s], auth_other_write=%s, anon_any=%s, public_acl_any=%s',
      has_table_privilege('authenticated', 'public.tags', 'SELECT')::text,
      COALESCE((
        SELECT string_agg(a.attname, ', ' ORDER BY a.attname)
          FROM pg_attribute a
         WHERE a.attrelid = 'public.tags'::regclass
           AND a.attnum > 0
           AND NOT a.attisdropped
           AND has_column_privilege('authenticated', a.attrelid, a.attnum, 'UPDATE')
      ), 'NONE'),
      (
        has_table_privilege('authenticated', 'public.tags', 'INSERT')
        OR has_table_privilege('authenticated', 'public.tags', 'DELETE')
        OR has_table_privilege('authenticated', 'public.tags', 'TRUNCATE')
        OR has_table_privilege('authenticated', 'public.tags', 'TRIGGER')
        OR EXISTS (
          SELECT 1
            FROM pg_attribute a
           WHERE a.attrelid = 'public.tags'::regclass
             AND a.attnum > 0
             AND NOT a.attisdropped
             AND has_column_privilege('authenticated', a.attrelid, a.attnum, 'INSERT')
        )
      )::text,
      (
        has_table_privilege('anon', 'public.tags', 'SELECT')
        OR has_table_privilege('anon', 'public.tags', 'INSERT')
        OR has_table_privilege('anon', 'public.tags', 'UPDATE')
        OR has_table_privilege('anon', 'public.tags', 'DELETE')
        OR has_table_privilege('anon', 'public.tags', 'TRUNCATE')
        OR has_table_privilege('anon', 'public.tags', 'REFERENCES')
        OR has_table_privilege('anon', 'public.tags', 'TRIGGER')
        OR EXISTS (
          SELECT 1
            FROM pg_attribute a
           WHERE a.attrelid = 'public.tags'::regclass
             AND a.attnum > 0
             AND NOT a.attisdropped
             AND (
               has_column_privilege('anon', a.attrelid, a.attnum, 'SELECT')
               OR has_column_privilege('anon', a.attrelid, a.attnum, 'INSERT')
               OR has_column_privilege('anon', a.attrelid, a.attnum, 'UPDATE')
               OR has_column_privilege('anon', a.attrelid, a.attnum, 'REFERENCES')
             )
        )
      )::text,
      (
        COALESCE((
          SELECT
            CASE
              WHEN c.relacl IS NOT NULL AND cardinality(c.relacl) > 0 THEN
                EXISTS (SELECT 1 FROM aclexplode(c.relacl) acl WHERE acl.grantee = 0::oid)
              ELSE false
            END
          FROM pg_class c
          WHERE c.oid = 'public.tags'::regclass
        ), true)
        OR EXISTS (
          SELECT 1
            FROM pg_attribute a
           WHERE a.attrelid = 'public.tags'::regclass
             AND a.attnum > 0
             AND NOT a.attisdropped
             AND a.attacl IS NOT NULL
             AND cardinality(a.attacl) > 0
             AND EXISTS (
               SELECT 1
                 FROM aclexplode(a.attacl) acl
                WHERE acl.grantee = 0::oid
             )
        )
      )::text
    ),
    CASE WHEN (
      has_table_privilege('authenticated', 'public.tags', 'SELECT')
      AND COALESCE((
        SELECT string_agg(a.attname, ', ' ORDER BY a.attname)
          FROM pg_attribute a
         WHERE a.attrelid = 'public.tags'::regclass
           AND a.attnum > 0
           AND NOT a.attisdropped
           AND has_column_privilege('authenticated', a.attrelid, a.attnum, 'UPDATE')
      ), 'NONE') = 'assigned_to, category, medical_info, owner_message, phone, photo_url'
      AND NOT (
        has_table_privilege('authenticated', 'public.tags', 'INSERT')
        OR has_table_privilege('authenticated', 'public.tags', 'DELETE')
        OR has_table_privilege('authenticated', 'public.tags', 'TRUNCATE')
        OR has_table_privilege('authenticated', 'public.tags', 'TRIGGER')
        OR EXISTS (
          SELECT 1
            FROM pg_attribute a
           WHERE a.attrelid = 'public.tags'::regclass
             AND a.attnum > 0
             AND NOT a.attisdropped
             AND has_column_privilege('authenticated', a.attrelid, a.attnum, 'INSERT')
        )
      )
      AND NOT (
        has_table_privilege('anon', 'public.tags', 'SELECT')
        OR has_table_privilege('anon', 'public.tags', 'INSERT')
        OR has_table_privilege('anon', 'public.tags', 'UPDATE')
        OR has_table_privilege('anon', 'public.tags', 'DELETE')
        OR has_table_privilege('anon', 'public.tags', 'TRUNCATE')
        OR has_table_privilege('anon', 'public.tags', 'REFERENCES')
        OR has_table_privilege('anon', 'public.tags', 'TRIGGER')
        OR EXISTS (
          SELECT 1
            FROM pg_attribute a
           WHERE a.attrelid = 'public.tags'::regclass
             AND a.attnum > 0
             AND NOT a.attisdropped
             AND (
               has_column_privilege('anon', a.attrelid, a.attnum, 'SELECT')
               OR has_column_privilege('anon', a.attrelid, a.attnum, 'INSERT')
               OR has_column_privilege('anon', a.attrelid, a.attnum, 'UPDATE')
               OR has_column_privilege('anon', a.attrelid, a.attnum, 'REFERENCES')
             )
        )
      )
      AND NOT (
        COALESCE((
          SELECT
            CASE
              WHEN c.relacl IS NOT NULL AND cardinality(c.relacl) > 0 THEN
                EXISTS (SELECT 1 FROM aclexplode(c.relacl) acl WHERE acl.grantee = 0::oid)
              ELSE false
            END
          FROM pg_class c
          WHERE c.oid = 'public.tags'::regclass
        ), true)
        OR EXISTS (
          SELECT 1
            FROM pg_attribute a
           WHERE a.attrelid = 'public.tags'::regclass
             AND a.attnum > 0
             AND NOT a.attisdropped
             AND a.attacl IS NOT NULL
             AND cardinality(a.attacl) > 0
             AND EXISTS (
               SELECT 1
                 FROM aclexplode(a.attacl) acl
                WHERE acl.grantee = 0::oid
             )
        )
      )
    ) THEN 'PASS' ELSE 'FAIL' END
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
