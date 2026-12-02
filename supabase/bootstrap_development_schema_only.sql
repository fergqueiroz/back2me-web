-- =============================================================================
-- BACK2ME GLOBAL — DEVELOPMENT DATABASE SCHEMA-ONLY BOOTSTRAP (SECURITY-HARDENED)
-- =============================================================================
-- Purpose:
--   Reproduce the authoritative Back2Me Global database structure in a brand-new,
--   empty Supabase development project (`back2me-development`) with targeted
--   security hardening for all six audited findings, without copying any
--   production customer data, authentication records, real QR codes, orders,
--   payments, personal information, uploaded files, credentials, or production
--   project identifiers.
--
-- Security Hardening Included:
--   1. Profile privilege escalation prevention (column-level UPDATE grants +
--      BEFORE UPDATE trigger protecting role, plan, plan_status, tag_limit,
--      stripe_customer_id, subscription_id, email, support_flag, support_notes).
--   2. Public tag & phone isolation (removed public table SELECT; replaced with
--      narrow single-tag SECURITY DEFINER RPC `get_public_tag_scan` returning
--      zero raw phone numbers, user_ids, order_ids, or non-active personal data).
--   3. Emergency contact privacy (removed bulk public SELECT; single-tag active
--      RPC `get_public_tag_emergency_contacts` only).
--   4. Finder chat isolation (Option A: removed `finder_session_id IS NOT NULL`
--      policies and anon table grants; owner-only direct RLS with strict sender
--      identity, active-tag, and active-session enforcement; finder chat runs
--      through server-authorized API routes with HMAC-signed HttpOnly cookies).
--   5. Storage privacy (both `tag-photos` and `chat-photos` private with 5 MB /
--      image MIME restrictions; zero public `storage.objects` SELECT policies;
--      owner-folder-scoped `tag-photos` policies; authorized server media proxy).
--   6. Protected lifecycle, payment & scan privacy fields (column-level UPDATE +
--      trigger on `tags` for 6 editable fields on active tags only; revoked `UPDATE`
--      on `shipments` for authenticated users; `scan_events` locked down completely
--      from PUBLIC/anon/authenticated with consent-safe `owner_scan_alerts`
--      projection + `mark_owner_scans_read` RPC).
--
-- Target Project Expectations (`back2me-development`):
--   - Fresh empty Supabase PostgreSQL 17 project
--   - Data API enabled
--   - Automatic API access grants for new tables DISABLED (all grants explicit)
--   - Automatic RLS on new tables ENABLED (RLS explicitly enabled on all 16 tables)
--
-- IMPORTANT — MANUAL TARGET VERIFICATION REQUIRED BEFORE RUNNING:
--   SQL-level limitation: Supabase SQL Editor always reports current_database()
--   as `postgres` and does not expose the Supabase project ref as a built-in SQL
--   GUC. Before executing this script, manually verify in your browser that:
--     1. The active Supabase Dashboard project is `back2me-development`.
--     2. The browser URL project ref matches your NEW development project (NOT
--        your production project).
--     3. Table Editor (`public`), Authentication -> Users, and Storage are empty.
--
-- Execution Safety:
--   - Wrapped in a single transaction (`BEGIN; ... COMMIT;`).
--   - Step 0 aborts immediately if ANY Back2Me public table already exists, or if
--     `auth.users` or `storage.objects` contains any rows.
-- =============================================================================

BEGIN;

-- =============================================================================
-- 0. TARGET-PROJECT SAFETY GUARD (ABORT ON NON-EMPTY / EXISTING DATABASE)
-- =============================================================================
DO $$
DECLARE
  v_existing_tables text;
  v_auth_user_count bigint;
  v_storage_obj_count bigint;
BEGIN
  SELECT string_agg(table_name, ', ' ORDER BY table_name)
    INTO v_existing_tables
    FROM information_schema.tables
   WHERE table_schema = 'public'
     AND table_name IN (
       'admin_audit_logs',
       'chat_sessions',
       'emergency_contacts',
       'inquiries',
       'inventory_ledger',
       'inventory_skus',
       'marketing_sessions',
       'messages',
       'notification_email_cooldowns',
       'orders',
       'owner_scan_alerts',
       'payment_fulfillment_locks',
       'profiles',
       'scan_events',
       'scan_rate_limits',
       'shipments',
       'tags',
       'voice_call_authorizations'
     );

  IF v_existing_tables IS NOT NULL THEN
    RAISE EXCEPTION
      'SAFETY ABORT: Existing Back2Me public table(s) detected (%). Refusing to run fresh development bootstrap against an initialized or production database.',
      v_existing_tables;
  END IF;

  SELECT COUNT(*) INTO v_auth_user_count FROM auth.users;
  IF v_auth_user_count > 0 THEN
    RAISE EXCEPTION
      'SAFETY ABORT: auth.users already contains % row(s). Refusing to run fresh development bootstrap against a populated or production project.',
      v_auth_user_count;
  END IF;

  SELECT COUNT(*) INTO v_storage_obj_count FROM storage.objects;
  IF v_storage_obj_count > 0 THEN
    RAISE EXCEPTION
      'SAFETY ABORT: storage.objects already contains % row(s). Refusing to run fresh development bootstrap against a populated or production project.',
      v_storage_obj_count;
  END IF;
END
$$;

-- =============================================================================
-- 1. REQUIRED EXTENSIONS (SUPABASE-MANAGED `extensions` SCHEMA)
-- =============================================================================
CREATE EXTENSION IF NOT EXISTS "pgcrypto" WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;

-- =============================================================================
-- 2. PUBLIC TABLES (14 TABLES IN FOREIGN-KEY DEPENDENCY ORDER)
-- =============================================================================

-- 2.1 profiles (extends auth.users)
CREATE TABLE public.profiles (
  id uuid NOT NULL,
  email text,
  name text,
  avatar_url text,
  stripe_customer_id text,
  subscription_id text,
  plan text DEFAULT 'starter'::text,
  plan_status text DEFAULT 'incomplete'::text,
  tag_limit integer DEFAULT 3,
  created_at timestamp with time zone DEFAULT now(),
  updated_at timestamp with time zone DEFAULT now(),
  phone text,
  shipping_name text,
  shipping_street text,
  shipping_city text,
  shipping_state text,
  shipping_zip text,
  shipping_country text DEFAULT 'US'::text,
  role text DEFAULT 'user'::text,
  support_flag boolean DEFAULT false,
  support_notes text,
  CONSTRAINT profiles_pkey PRIMARY KEY (id),
  CONSTRAINT profiles_id_fkey FOREIGN KEY (id) REFERENCES auth.users(id) ON DELETE CASCADE,
  CONSTRAINT profiles_plan_check CHECK ((plan = ANY (ARRAY['starter'::text, 'plus'::text, 'elite'::text]))),
  CONSTRAINT profiles_plan_status_check CHECK ((plan_status = ANY (ARRAY['active'::text, 'past_due'::text, 'cancelled'::text, 'incomplete'::text]))),
  CONSTRAINT profiles_role_check CHECK ((role = ANY (ARRAY['user'::text, 'admin'::text, 'support'::text])))
);

-- 2.2 orders
CREATE TABLE public.orders (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  order_number text NOT NULL,
  stripe_payment_id text NOT NULL,
  user_id uuid,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  shipping_address jsonb DEFAULT '{}'::jsonb NOT NULL,
  items jsonb DEFAULT '[]'::jsonb NOT NULL,
  hardware_subtotal numeric(10,2) DEFAULT 0.00 NOT NULL,
  subscription_charges numeric(10,2) DEFAULT 0.00 NOT NULL,
  shipping_cost numeric(10,2) DEFAULT 0.00 NOT NULL,
  shipping_method text DEFAULT 'Standard Economy'::text,
  tax_amount numeric(10,2) DEFAULT 0.00 NOT NULL,
  total_amount numeric(10,2) DEFAULT 0.00 NOT NULL,
  stripe_payment_intent_id text,
  stripe_invoice_id text,
  stripe_subscription_id text,
  order_type text DEFAULT 'initial_checkout'::text,
  payment_status text DEFAULT 'paid'::text,
  fulfillment_status text DEFAULT 'unfulfilled'::text,
  scanned_tags jsonb DEFAULT '[]'::jsonb NOT NULL,
  carrier text,
  tracking_number text,
  shipped_at timestamp with time zone,
  created_at timestamp with time zone DEFAULT now(),
  updated_at timestamp with time zone DEFAULT now(),
  CONSTRAINT orders_pkey PRIMARY KEY (id),
  CONSTRAINT orders_order_number_key UNIQUE (order_number),
  CONSTRAINT orders_stripe_payment_id_key UNIQUE (stripe_payment_id),
  CONSTRAINT orders_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE SET NULL,
  CONSTRAINT orders_fulfillment_status_check CHECK ((fulfillment_status = ANY (ARRAY['unfulfilled'::text, 'partially_scanned'::text, 'ready_to_ship'::text, 'shipped'::text, 'cancelled'::text]))),
  CONSTRAINT orders_order_type_check CHECK ((order_type = ANY (ARRAY['initial_checkout'::text, 'existing_subscriber_hardware'::text]))),
  CONSTRAINT orders_payment_status_check CHECK ((payment_status = ANY (ARRAY['paid'::text, 'refunded'::text, 'failed'::text])))
);

-- 2.3 tags
CREATE TABLE public.tags (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  user_id uuid,
  qr_code text NOT NULL,
  type text NOT NULL,
  color text,
  size text,
  status text DEFAULT 'unregistered'::text,
  assigned_to text,
  category text,
  owner_message text,
  medical_info text,
  photo_url text,
  created_at timestamp with time zone DEFAULT now(),
  activated_at timestamp with time zone,
  phone text,
  deactivated_at timestamp with time zone,
  order_id uuid,
  CONSTRAINT tags_pkey PRIMARY KEY (id),
  CONSTRAINT tags_qr_code_key UNIQUE (qr_code),
  CONSTRAINT tags_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE SET NULL,
  CONSTRAINT tags_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders(id) ON DELETE SET NULL,
  CONSTRAINT tags_category_check CHECK ((category = ANY (ARRAY['child'::text, 'pet'::text, 'luggage'::text, 'personal'::text, 'equipment'::text, 'other'::text]))),
  CONSTRAINT tags_color_check CHECK ((color = ANY (ARRAY['orange'::text, 'navy'::text]))),
  CONSTRAINT tags_size_check CHECK ((size = ANY (ARRAY['1x1'::text, '2x2'::text]))),
  CONSTRAINT tags_status_check CHECK ((status = ANY (ARRAY['unregistered'::text, 'generated'::text, 'manufactured'::text, 'in_stock'::text, 'sold'::text, 'shipped'::text, 'active'::text, 'inactive'::text, 'deactivated'::text]))),
  CONSTRAINT tags_type_check CHECK ((type = ANY (ARRAY['wristband'::text, 'pet_tag'::text, 'luggage_tag'::text, 'sticker'::text])))
);

-- 2.4 emergency_contacts
CREATE TABLE public.emergency_contacts (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  tag_id uuid NOT NULL,
  name text NOT NULL,
  phone text NOT NULL,
  relation text,
  display_order integer DEFAULT 0,
  created_at timestamp with time zone DEFAULT now(),
  CONSTRAINT emergency_contacts_pkey PRIMARY KEY (id),
  CONSTRAINT emergency_contacts_tag_id_fkey FOREIGN KEY (tag_id) REFERENCES public.tags(id) ON DELETE CASCADE
);

-- 2.5 scan_events (server-side / service_role only; Owners read consent-safe owner_scan_alerts)
CREATE TABLE public.scan_events (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  tag_id uuid NOT NULL,
  finder_session_id text NOT NULL,
  latitude double precision,
  longitude double precision,
  city text,
  country text,
  is_read boolean DEFAULT false,
  location_consent_status text DEFAULT 'pending'::text NOT NULL,
  location_consent_at timestamp with time zone,
  created_at timestamp with time zone DEFAULT now(),
  CONSTRAINT scan_events_pkey PRIMARY KEY (id),
  CONSTRAINT scan_events_tag_id_fkey FOREIGN KEY (tag_id) REFERENCES public.tags(id) ON DELETE CASCADE,
  CONSTRAINT scan_events_location_consent_status_check CHECK ((location_consent_status = ANY (ARRAY['pending'::text, 'granted'::text, 'declined'::text, 'dismissed'::text, 'unavailable'::text])))
);

-- 2.5b owner_scan_alerts (consent-safe Owner projection table; coordinates NULL unless granted)
CREATE TABLE public.owner_scan_alerts (
  id uuid NOT NULL,
  tag_id uuid NOT NULL,
  latitude double precision,
  longitude double precision,
  is_read boolean DEFAULT false NOT NULL,
  location_consent_status text DEFAULT 'pending'::text NOT NULL,
  location_consent_at timestamp with time zone,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT owner_scan_alerts_pkey PRIMARY KEY (id),
  CONSTRAINT owner_scan_alerts_id_fkey FOREIGN KEY (id) REFERENCES public.scan_events(id) ON DELETE CASCADE,
  CONSTRAINT owner_scan_alerts_tag_id_fkey FOREIGN KEY (tag_id) REFERENCES public.tags(id) ON DELETE CASCADE,
  CONSTRAINT owner_scan_alerts_location_consent_status_check CHECK ((location_consent_status = ANY (ARRAY['pending'::text, 'granted'::text, 'declined'::text, 'dismissed'::text, 'unavailable'::text]))),
  CONSTRAINT owner_scan_alerts_consented_coords_check CHECK ((location_consent_status = 'granted'::text OR (latitude IS NULL AND longitude IS NULL)))
);

-- 2.6 chat_sessions
CREATE TABLE public.chat_sessions (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  tag_id uuid NOT NULL,
  finder_session_id text NOT NULL,
  status text DEFAULT 'active'::text,
  owner_last_read_at timestamp with time zone,
  created_at timestamp with time zone DEFAULT now(),
  updated_at timestamp with time zone DEFAULT now(),
  CONSTRAINT chat_sessions_pkey PRIMARY KEY (id),
  CONSTRAINT chat_sessions_tag_id_finder_session_id_key UNIQUE (tag_id, finder_session_id),
  CONSTRAINT chat_sessions_tag_id_fkey FOREIGN KEY (tag_id) REFERENCES public.tags(id) ON DELETE CASCADE,
  CONSTRAINT chat_sessions_status_check CHECK ((status = ANY (ARRAY['active'::text, 'closed'::text])))
);

-- 2.7 messages
CREATE TABLE public.messages (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  tag_id uuid NOT NULL,
  scan_id uuid,
  sender_type text NOT NULL,
  finder_session_id text,
  type text DEFAULT 'text'::text,
  content jsonb DEFAULT '{}'::jsonb NOT NULL,
  created_at timestamp with time zone DEFAULT now(),
  CONSTRAINT messages_pkey PRIMARY KEY (id),
  CONSTRAINT messages_tag_id_fkey FOREIGN KEY (tag_id) REFERENCES public.tags(id) ON DELETE CASCADE,
  CONSTRAINT messages_scan_id_fkey FOREIGN KEY (scan_id) REFERENCES public.scan_events(id) ON DELETE CASCADE,
  CONSTRAINT messages_sender_type_check CHECK ((sender_type = ANY (ARRAY['finder'::text, 'owner'::text]))),
  CONSTRAINT messages_type_check CHECK ((type = ANY (ARRAY['text'::text, 'location'::text, 'photo'::text])))
);

-- 2.8 shipments (Mail It Back feature)
CREATE TABLE public.shipments (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  tag_id uuid,
  owner_id uuid,
  chat_session_id uuid,
  finder_address jsonb,
  easypost_shipment_id text,
  stripe_payment_intent_id text,
  selected_rate_id text,
  tracking_code text,
  label_url text,
  status text DEFAULT 'awaiting_owner_payment'::text,
  created_at timestamp with time zone DEFAULT now(),
  updated_at timestamp with time zone DEFAULT now(),
  base_cost numeric(10,2),
  markup_amount numeric(10,2),
  final_price numeric(10,2),
  CONSTRAINT shipments_pkey PRIMARY KEY (id),
  CONSTRAINT shipments_tag_id_fkey FOREIGN KEY (tag_id) REFERENCES public.tags(id) ON DELETE CASCADE,
  CONSTRAINT shipments_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES public.profiles(id) ON DELETE CASCADE,
  CONSTRAINT shipments_chat_session_id_fkey FOREIGN KEY (chat_session_id) REFERENCES public.chat_sessions(id) ON DELETE SET NULL,
  CONSTRAINT shipments_status_check CHECK ((status = ANY (ARRAY['awaiting_owner_payment'::text, 'label_generated'::text, 'in_transit'::text, 'delivered'::text])))
);

-- 2.9 inventory_skus
CREATE TABLE public.inventory_skus (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  name text NOT NULL,
  type text NOT NULL,
  color text NOT NULL,
  size text,
  stock_level integer DEFAULT 0,
  sold_level integer DEFAULT 0,
  created_at timestamp with time zone DEFAULT now(),
  updated_at timestamp with time zone DEFAULT now(),
  CONSTRAINT inventory_skus_pkey PRIMARY KEY (id),
  CONSTRAINT inventory_skus_type_color_size_key UNIQUE (type, color, size),
  CONSTRAINT inventory_skus_color_check CHECK ((color = ANY (ARRAY['orange'::text, 'navy'::text, 'blue'::text]))),
  CONSTRAINT inventory_skus_size_check CHECK ((size = ANY (ARRAY['1x1'::text, '2x2'::text, NULL::text]))),
  CONSTRAINT inventory_skus_type_check CHECK ((type = ANY (ARRAY['wristband'::text, 'sticker'::text, 'luggage_tag'::text, 'pet_tag'::text])))
);

-- 2.10 inventory_ledger
CREATE TABLE public.inventory_ledger (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  sku_id uuid,
  admin_id uuid,
  action_type text NOT NULL,
  qty_change integer NOT NULL,
  previous_stock integer NOT NULL,
  new_stock integer NOT NULL,
  notes text,
  created_at timestamp with time zone DEFAULT now(),
  CONSTRAINT inventory_ledger_pkey PRIMARY KEY (id),
  CONSTRAINT inventory_ledger_sku_id_fkey FOREIGN KEY (sku_id) REFERENCES public.inventory_skus(id) ON DELETE CASCADE,
  CONSTRAINT inventory_ledger_admin_id_fkey FOREIGN KEY (admin_id) REFERENCES public.profiles(id) ON DELETE SET NULL,
  CONSTRAINT inventory_ledger_action_type_check CHECK ((action_type = ANY (ARRAY['production_add'::text, 'manual_adjustment'::text, 'sold_deduction'::text, 'loss_damage'::text])))
);

-- 2.11 admin_audit_logs
CREATE TABLE public.admin_audit_logs (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  admin_id uuid,
  action text NOT NULL,
  target_type text,
  target_id text,
  metadata jsonb DEFAULT '{}'::jsonb,
  created_at timestamp with time zone DEFAULT now(),
  CONSTRAINT admin_audit_logs_pkey PRIMARY KEY (id),
  CONSTRAINT admin_audit_logs_admin_id_fkey FOREIGN KEY (admin_id) REFERENCES public.profiles(id) ON DELETE SET NULL
);

-- 2.12 marketing_sessions
CREATE TABLE public.marketing_sessions (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  session_token uuid NOT NULL,
  channel text DEFAULT 'Direct'::text,
  referrer text,
  utm_source text,
  utm_medium text,
  utm_campaign text,
  converted_user_id uuid,
  created_at timestamp with time zone DEFAULT now(),
  updated_at timestamp with time zone DEFAULT now(),
  CONSTRAINT marketing_sessions_pkey PRIMARY KEY (id),
  CONSTRAINT marketing_sessions_session_token_key UNIQUE (session_token),
  CONSTRAINT marketing_sessions_converted_user_id_fkey FOREIGN KEY (converted_user_id) REFERENCES public.profiles(id) ON DELETE SET NULL
);

-- 2.13 payment_fulfillment_locks (concurrency-safe Stripe fulfillment lease table)
CREATE TABLE public.payment_fulfillment_locks (
  payment_intent_id text NOT NULL,
  user_id uuid,
  subscription_id text,
  status text DEFAULT 'processing'::text NOT NULL,
  lease_token uuid DEFAULT gen_random_uuid() NOT NULL,
  lease_expires_at timestamp with time zone NOT NULL,
  attempt_count integer DEFAULT 1 NOT NULL,
  result_json jsonb,
  last_error text,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  completed_at timestamp with time zone,
  CONSTRAINT payment_fulfillment_locks_pkey PRIMARY KEY (payment_intent_id),
  CONSTRAINT payment_fulfillment_locks_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE SET NULL,
  CONSTRAINT payment_fulfillment_locks_status_check CHECK ((status = ANY (ARRAY['processing'::text, 'completed'::text, 'failed'::text])))
);

-- 2.14 inquiries
CREATE TABLE public.inquiries (
  id uuid DEFAULT gen_random_uuid() NOT NULL,
  email text NOT NULL,
  message text NOT NULL,
  read boolean DEFAULT false,
  created_at timestamp with time zone DEFAULT now(),
  CONSTRAINT inquiries_pkey PRIMARY KEY (id)
);

-- 2.15 notification_email_cooldowns (concurrency-safe Owner alert email cooldowns)
CREATE TABLE public.notification_email_cooldowns (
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

-- 2.16 scan_rate_limits (shared PostgreSQL rate limiting; service_role only; zero raw IPs/QRs)
CREATE TABLE public.scan_rate_limits (
  bucket text NOT NULL,
  key_hash text NOT NULL,
  hit_count integer DEFAULT 0 NOT NULL,
  missed_hashes text[] DEFAULT '{}'::text[] NOT NULL,
  window_started_at timestamp with time zone DEFAULT now() NOT NULL,
  window_expires_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT scan_rate_limits_pkey PRIMARY KEY (bucket, key_hash),
  CONSTRAINT scan_rate_limits_key_hash_len_check CHECK ((length(key_hash) = 64)),
  CONSTRAINT scan_rate_limits_hit_count_check CHECK ((hit_count >= 0)),
  CONSTRAINT scan_rate_limits_missed_hashes_bound_check CHECK ((COALESCE(array_length(missed_hashes, 1), 0) <= 50))
);

-- 2.17 voice_call_authorizations (masked voice replay protection & webhook idempotency; service_role only; zero PII)
CREATE TABLE public.voice_call_authorizations (
  jti_hash text NOT NULL,
  call_sid_hash text NOT NULL,
  finder_sid_hash text NOT NULL,
  attempt_count integer DEFAULT 1 NOT NULL,
  claimed_at timestamp with time zone DEFAULT now() NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  updated_at timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT voice_call_authorizations_pkey PRIMARY KEY (jti_hash),
  CONSTRAINT voice_call_authorizations_call_sid_unique UNIQUE (call_sid_hash),
  CONSTRAINT voice_call_authorizations_jti_hash_len_check CHECK ((length(jti_hash) = 64)),
  CONSTRAINT voice_call_authorizations_call_sid_hash_len_check CHECK ((length(call_sid_hash) = 64)),
  CONSTRAINT voice_call_authorizations_finder_sid_hash_len_check CHECK ((length(finder_sid_hash) = 64)),
  CONSTRAINT voice_call_authorizations_attempt_count_check CHECK ((attempt_count >= 1))
);

-- =============================================================================
-- 3. INDEXES (21 SECONDARY & PARTIAL UNIQUE INDEXES)
-- =============================================================================
CREATE INDEX idx_emergency_contacts_tag_id ON public.emergency_contacts USING btree (tag_id);
CREATE INDEX idx_messages_scan_id ON public.messages USING btree (scan_id);
CREATE INDEX idx_messages_tag_id ON public.messages USING btree (tag_id);
CREATE INDEX idx_messages_unread_lookup ON public.messages USING btree (tag_id, finder_session_id, sender_type, created_at);
CREATE INDEX idx_orders_created_at ON public.orders USING btree (created_at DESC);
CREATE INDEX idx_orders_fulfillment_status ON public.orders USING btree (fulfillment_status);
CREATE UNIQUE INDEX idx_orders_stripe_inv_unique ON public.orders USING btree (stripe_invoice_id) WHERE (stripe_invoice_id IS NOT NULL);
CREATE UNIQUE INDEX idx_orders_stripe_payment_id ON public.orders USING btree (stripe_payment_id);
CREATE UNIQUE INDEX idx_orders_stripe_pi_unique ON public.orders USING btree (stripe_payment_intent_id) WHERE (stripe_payment_intent_id IS NOT NULL);
CREATE INDEX idx_orders_user_id ON public.orders USING btree (user_id);
CREATE INDEX idx_owner_scan_alerts_created_at ON public.owner_scan_alerts USING btree (created_at DESC);
CREATE INDEX idx_owner_scan_alerts_tag_id ON public.owner_scan_alerts USING btree (tag_id);
CREATE INDEX idx_owner_scan_alerts_unread ON public.owner_scan_alerts USING btree (tag_id, is_read) WHERE (is_read = false);
CREATE INDEX idx_payment_fulfillment_locks_status_expires ON public.payment_fulfillment_locks USING btree (status, lease_expires_at);
CREATE INDEX idx_scan_events_created_at ON public.scan_events USING btree (created_at DESC);
CREATE INDEX idx_scan_events_tag_id ON public.scan_events USING btree (tag_id);
CREATE INDEX idx_scan_rate_limits_expires_at ON public.scan_rate_limits USING btree (window_expires_at);
CREATE INDEX idx_tags_order_id ON public.tags USING btree (order_id);
CREATE INDEX idx_tags_qr_code ON public.tags USING btree (qr_code);
CREATE INDEX idx_tags_user_id ON public.tags USING btree (user_id);
CREATE INDEX idx_voice_call_authorizations_expires_at ON public.voice_call_authorizations USING btree (expires_at);

-- =============================================================================
-- 4. FUNCTIONS, TRIGGERS & NARROWLY SCOPED PUBLIC RPCS
-- =============================================================================

-- 4.1 Auto-create profile row when a new auth.users record is inserted
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
BEGIN
  INSERT INTO public.profiles (id, email, name)
  VALUES (
    NEW.id,
    NEW.email,
    COALESCE(NEW.raw_user_meta_data->>'name', split_part(NEW.email, '@', 1))
  );
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- 4.2 Keep orders.updated_at synchronized on update
CREATE OR REPLACE FUNCTION public.handle_orders_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_orders_updated_at ON public.orders;
CREATE TRIGGER trg_orders_updated_at
  BEFORE UPDATE ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.handle_orders_updated_at();

-- 4.3 Enforce permanent tag deactivation (irreversible status, user_id, qr_code)
CREATE OR REPLACE FUNCTION public.enforce_permanent_tag_deactivation()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  -- If the tag was already deactivated, block any change to its status, user_id, or qr_code
  IF OLD.status = 'deactivated' THEN
    IF NEW.status <> 'deactivated' THEN
      RAISE EXCEPTION 'A deactivated tag cannot be reactivated (permanent deactivation enforced).';
    END IF;
    IF NEW.user_id IS DISTINCT FROM OLD.user_id THEN
      RAISE EXCEPTION 'A deactivated tag cannot be reassigned to another user.';
    END IF;
    IF NEW.qr_code IS DISTINCT FROM OLD.qr_code THEN
      RAISE EXCEPTION 'A deactivated tag QR code cannot be modified.';
    END IF;
  END IF;

  -- When transitioning to deactivated, ensure deactivated_at is set if not provided
  IF NEW.status = 'deactivated' AND OLD.status <> 'deactivated' THEN
    IF NEW.deactivated_at IS NULL THEN
      NEW.deactivated_at := NOW();
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_enforce_permanent_tag_deactivation ON public.tags;
CREATE TRIGGER trg_enforce_permanent_tag_deactivation
  BEFORE UPDATE ON public.tags
  FOR EACH ROW EXECUTE FUNCTION public.enforce_permanent_tag_deactivation();

-- 4.4 Defense-in-depth trigger: block direct client modification of privileged profile fields
CREATE OR REPLACE FUNCTION public.protect_profile_privileged_fields()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  IF current_user IN ('anon', 'authenticated') THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.email IS DISTINCT FROM OLD.email
       OR NEW.role IS DISTINCT FROM OLD.role
       OR NEW.plan IS DISTINCT FROM OLD.plan
       OR NEW.plan_status IS DISTINCT FROM OLD.plan_status
       OR NEW.tag_limit IS DISTINCT FROM OLD.tag_limit
       OR NEW.stripe_customer_id IS DISTINCT FROM OLD.stripe_customer_id
       OR NEW.subscription_id IS DISTINCT FROM OLD.subscription_id
       OR NEW.support_flag IS DISTINCT FROM OLD.support_flag
       OR NEW.support_notes IS DISTINCT FROM OLD.support_notes
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Permission denied: protected profile fields cannot be modified directly.';
    END IF;
    NEW.updated_at := NOW();
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_protect_profile_privileged_fields ON public.profiles;
CREATE TRIGGER trg_protect_profile_privileged_fields
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.protect_profile_privileged_fields();

-- 4.5 Defense-in-depth trigger: block direct client modification of protected tag lifecycle fields
CREATE OR REPLACE FUNCTION public.protect_tag_lifecycle_fields()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  IF current_user IN ('anon', 'authenticated') THEN
    IF OLD.status <> 'active' THEN
      RAISE EXCEPTION 'Permission denied: only active tags can be updated directly by owners.';
    END IF;

    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.user_id IS DISTINCT FROM OLD.user_id
       OR NEW.qr_code IS DISTINCT FROM OLD.qr_code
       OR NEW.type IS DISTINCT FROM OLD.type
       OR NEW.color IS DISTINCT FROM OLD.color
       OR NEW.size IS DISTINCT FROM OLD.size
       OR NEW.status IS DISTINCT FROM OLD.status
       OR NEW.order_id IS DISTINCT FROM OLD.order_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR NEW.activated_at IS DISTINCT FROM OLD.activated_at
       OR NEW.deactivated_at IS DISTINCT FROM OLD.deactivated_at THEN
      RAISE EXCEPTION 'Permission denied: protected tag lifecycle fields cannot be modified directly.';
    END IF;

    -- Prevent cross-account storage path injection on photo_url updates
    IF NEW.photo_url IS DISTINCT FROM OLD.photo_url AND NEW.photo_url IS NOT NULL THEN
      IF NOT (
        NEW.photo_url LIKE ('/api/media/tag-photo?tagId=' || OLD.id::text || '&p=' || OLD.user_id::text || '%2F%')
        OR NEW.photo_url LIKE (OLD.user_id::text || '/%')
      ) THEN
        RAISE EXCEPTION 'Permission denied: tag photo_url must reference a photo owned by the tag owner.';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_protect_tag_lifecycle_fields ON public.tags;
CREATE TRIGGER trg_protect_tag_lifecycle_fields
  BEFORE UPDATE ON public.tags
  FOR EACH ROW EXECUTE FUNCTION public.protect_tag_lifecycle_fields();

-- 4.6 Narrowly scoped single-tag public scan RPC (replaces broad public SELECT on tags)
-- Returns at most 1 row for an exact UUID or QR code. Never returns phone, user_id,
-- order_id, email, or personal fields for non-active tags.
CREATE OR REPLACE FUNCTION public.get_public_tag_scan(p_identifier text)
RETURNS TABLE (
  id uuid,
  qr_code text,
  type text,
  color text,
  status text,
  assigned_to text,
  category text,
  owner_message text,
  medical_info text,
  has_photo boolean,
  owner_first_name text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_clean text;
  v_is_uuid boolean;
BEGIN
  v_clean := btrim(COALESCE(p_identifier, ''));
  IF v_clean = '' OR length(v_clean) > 128 THEN
    RETURN;
  END IF;

  v_is_uuid := (v_clean ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');

  RETURN QUERY
  SELECT
    t.id,
    t.qr_code,
    t.type,
    t.color,
    t.status,
    CASE WHEN t.status = 'active' THEN t.assigned_to ELSE NULL END AS assigned_to,
    CASE WHEN t.status = 'active' THEN t.category ELSE NULL END AS category,
    CASE WHEN t.status = 'active' THEN t.owner_message ELSE NULL END AS owner_message,
    CASE WHEN t.status = 'active' THEN t.medical_info ELSE NULL END AS medical_info,
    CASE WHEN t.status = 'active' THEN (t.photo_url IS NOT NULL AND btrim(t.photo_url) <> '') ELSE false END AS has_photo,
    CASE
      WHEN t.status = 'active' THEN COALESCE(NULLIF(split_part(COALESCE(p.name, ''), ' ', 1), ''), 'The Owner')
      ELSE NULL
    END AS owner_first_name
  FROM public.tags t
  LEFT JOIN public.profiles p ON p.id = t.user_id
  WHERE (
    (v_is_uuid AND t.id = v_clean::uuid)
    OR (NOT v_is_uuid AND t.qr_code = v_clean)
  )
  LIMIT 1;
END;
$function$;

-- 4.7 Narrowly scoped single-tag emergency contacts RPC (replaces bulk public SELECT)
CREATE OR REPLACE FUNCTION public.get_public_tag_emergency_contacts(p_identifier text)
RETURNS TABLE (
  name text,
  phone text,
  relation text,
  display_order integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_clean text;
  v_is_uuid boolean;
  v_tag_id uuid;
BEGIN
  v_clean := btrim(COALESCE(p_identifier, ''));
  IF v_clean = '' OR length(v_clean) > 128 THEN
    RETURN;
  END IF;

  v_is_uuid := (v_clean ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');

  SELECT t.id
    INTO v_tag_id
    FROM public.tags t
   WHERE t.status = 'active'
     AND (
       (v_is_uuid AND t.id = v_clean::uuid)
       OR (NOT v_is_uuid AND t.qr_code = v_clean)
     )
   LIMIT 1;

  IF v_tag_id IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    ec.name,
    ec.phone,
    ec.relation,
    ec.display_order
  FROM public.emergency_contacts ec
  WHERE ec.tag_id = v_tag_id
  ORDER BY ec.display_order ASC, ec.created_at ASC;
END;
$function$;

-- 4.8 Atomic, monotonic chat read-watermark advancer (service_role only)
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

-- 4.9 Atomic cooldown claim for Owner notification emails (service_role only)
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

-- 4.10 Release Owner notification email cooldown claim on transient error (service_role only)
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

-- 4.11 Sync public.scan_events -> consent-safe public.owner_scan_alerts
CREATE OR REPLACE FUNCTION public.sync_owner_scan_alert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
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
$function$;

CREATE TRIGGER trg_sync_owner_scan_alert
  AFTER INSERT OR UPDATE ON public.scan_events
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_owner_scan_alert();

-- 4.12 Authenticated RPC for marking Owner scan alerts as read
CREATE OR REPLACE FUNCTION public.mark_owner_scans_read(p_scan_ids uuid[])
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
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
$function$;

-- 4.13 Atomic shared QR scan rate-limit check & consume RPC (service_role only)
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

-- 4.14 Atomic shared QR enumeration miss recorder RPC (service_role only)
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

-- 4.15 Bounded cleanup RPC for expired rate-limit records (service_role only)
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

-- 4.16 Atomic voice call authorization claim / idempotency / replay protection RPC (service_role only)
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

  RETURN QUERY SELECT 'replay_rejected'::text, 1::integer;
END;
$function$;

-- 4.17 Bounded cleanup RPC for expired voice call authorization claims (service_role only)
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

-- =============================================================================
-- 5. ROW LEVEL SECURITY (ENABLED ON ALL 18 PUBLIC TABLES) & HARDENED POLICIES
-- =============================================================================
ALTER TABLE public.admin_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.emergency_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inquiries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_skus ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.marketing_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notification_email_cooldowns ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.owner_scan_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_fulfillment_locks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scan_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scan_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shipments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tags ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.voice_call_authorizations ENABLE ROW LEVEL SECURITY;

-- 5.1 profiles (authenticated owners only; privileged columns locked by grants + trigger)
CREATE POLICY "Users read own profile"
  ON public.profiles FOR SELECT TO authenticated
  USING ((auth.uid() = id));

CREATE POLICY "Users update own profile"
  ON public.profiles FOR UPDATE TO authenticated
  USING ((auth.uid() = id))
  WITH CHECK ((auth.uid() = id));

-- 5.2 tags (owners only; public single-tag lookup runs via get_public_tag_scan RPC)
CREATE POLICY "Owners read own tags"
  ON public.tags FOR SELECT TO authenticated
  USING ((auth.uid() = user_id));

CREATE POLICY "Owners update own active tags"
  ON public.tags FOR UPDATE TO authenticated
  USING (((auth.uid() = user_id) AND (status = 'active'::text)))
  WITH CHECK (((auth.uid() = user_id) AND (status = 'active'::text)));

-- 5.3 emergency_contacts (owners only; public active single-tag lookup via RPC)
CREATE POLICY "Owners manage contacts"
  ON public.emergency_contacts FOR ALL TO authenticated
  USING ((tag_id IN (SELECT tags.id FROM public.tags WHERE (tags.user_id = auth.uid()))))
  WITH CHECK ((tag_id IN (SELECT tags.id FROM public.tags WHERE (tags.user_id = auth.uid()))));

-- 5.4 scan_events (locked down: ZERO direct client policies; service_role & SECURITY DEFINER RPCs only)
-- 5.4b owner_scan_alerts (consent-safe Owner read-only projection; read-marking runs via mark_owner_scans_read RPC)
CREATE POLICY "Owners read own scan alerts"
  ON public.owner_scan_alerts FOR SELECT TO authenticated
  USING ((EXISTS (SELECT 1 FROM public.tags WHERE ((tags.id = owner_scan_alerts.tag_id) AND (tags.user_id = auth.uid())))));

-- 5.5 chat_sessions (Option A: owner-only direct RLS; finder chat runs via server-authorized API)
CREATE POLICY "Owners read own chat sessions"
  ON public.chat_sessions FOR SELECT TO authenticated
  USING ((tag_id IN (SELECT tags.id FROM public.tags WHERE (tags.user_id = auth.uid()))));

CREATE POLICY "Owners close own chat sessions"
  ON public.chat_sessions FOR UPDATE TO authenticated
  USING ((tag_id IN (SELECT tags.id FROM public.tags WHERE (tags.user_id = auth.uid()))))
  WITH CHECK ((
    (tag_id IN (SELECT tags.id FROM public.tags WHERE (tags.user_id = auth.uid())))
    AND (status = 'closed'::text)
  ));

-- 5.6 messages (Option A: owner-only direct RLS with strict sender/tag/session validation)
CREATE POLICY "Owners read own messages"
  ON public.messages FOR SELECT TO authenticated
  USING ((tag_id IN (SELECT tags.id FROM public.tags WHERE (tags.user_id = auth.uid()))));

CREATE POLICY "Owners insert messages in active sessions"
  ON public.messages FOR INSERT TO authenticated
  WITH CHECK ((
    (sender_type = 'owner'::text)
    AND (finder_session_id IS NOT NULL)
    AND (EXISTS (
      SELECT 1
        FROM public.tags
       WHERE ((tags.id = messages.tag_id)
         AND (tags.user_id = auth.uid())
         AND (tags.status = 'active'::text))
    ))
    AND (EXISTS (
      SELECT 1
        FROM public.chat_sessions cs
       WHERE ((cs.tag_id = messages.tag_id)
         AND (cs.finder_session_id = messages.finder_session_id)
         AND (cs.status = 'active'::text))
    ))
  ));

-- 5.7 shipments (read-only for owners; all writes strictly server-side via service_role)
CREATE POLICY "Owners view shipments"
  ON public.shipments FOR SELECT TO authenticated
  USING ((auth.uid() = owner_id));

-- 5.8 orders
CREATE POLICY "Users can view own orders"
  ON public.orders FOR SELECT TO authenticated
  USING ((auth.uid() = user_id));

CREATE POLICY "Admins have full access to orders"
  ON public.orders FOR ALL TO authenticated
  USING ((EXISTS (
    SELECT 1
      FROM public.profiles
     WHERE ((profiles.id = auth.uid()) AND (profiles.role = 'admin'::text))
  )));

-- 5.9 marketing_sessions (anonymous/authenticated session insert with NULL converted_user_id only)
CREATE POLICY "Public can insert marketing session"
  ON public.marketing_sessions FOR INSERT TO anon, authenticated
  WITH CHECK ((converted_user_id IS NULL));

CREATE POLICY "Admins bypass RLS for marketing"
  ON public.marketing_sessions FOR ALL
  USING (false);

-- 5.10 admin_audit_logs (service_role only)
CREATE POLICY "Admins bypass RLS for audit logs"
  ON public.admin_audit_logs FOR ALL
  USING (false);

-- 5.11 payment_fulfillment_locks (service_role only)
CREATE POLICY "Service role only for payment fulfillment locks"
  ON public.payment_fulfillment_locks FOR ALL
  USING (false);

-- 5.12 inventory_skus (admin SELECT only; all writes via service_role)
CREATE POLICY "Admins can view inventory skus"
  ON public.inventory_skus FOR SELECT TO authenticated
  USING ((EXISTS (
    SELECT 1
      FROM public.profiles
     WHERE ((profiles.id = auth.uid()) AND (profiles.role = 'admin'::text))
  )));

-- 5.13 inventory_ledger (service_role only)
CREATE POLICY "Service role only for inventory ledger"
  ON public.inventory_ledger FOR ALL
  USING (false);

-- 5.14 inquiries (service_role only)
CREATE POLICY "Service role only for inquiries"
  ON public.inquiries FOR ALL
  USING (false);

-- 5.15 notification_email_cooldowns (service_role only)
CREATE POLICY "Service role only for notification email cooldowns"
  ON public.notification_email_cooldowns FOR ALL
  USING (false);

-- =============================================================================
-- 6. EXPLICIT LEAST-PRIVILEGE & COLUMN-LEVEL API PERMISSIONS
--    (Required because automatic API access grants are DISABLED on this project)
-- =============================================================================

-- 6.1 Schema usage
GRANT USAGE ON SCHEMA public TO postgres, anon, authenticated, service_role;

-- 6.2 Baseline revoke so effective privileges are deterministic and minimal
REVOKE ALL ON TABLE
  public.admin_audit_logs,
  public.chat_sessions,
  public.emergency_contacts,
  public.inquiries,
  public.inventory_ledger,
  public.inventory_skus,
  public.marketing_sessions,
  public.messages,
  public.notification_email_cooldowns,
  public.orders,
  public.owner_scan_alerts,
  public.payment_fulfillment_locks,
  public.profiles,
  public.scan_events,
  public.scan_rate_limits,
  public.shipments,
  public.tags,
  public.voice_call_authorizations
FROM PUBLIC, anon, authenticated;

-- 6.3 service_role: full access to all 18 tables (server routes/actions/webhooks)
GRANT ALL ON TABLE
  public.admin_audit_logs,
  public.chat_sessions,
  public.emergency_contacts,
  public.inquiries,
  public.inventory_ledger,
  public.inventory_skus,
  public.marketing_sessions,
  public.messages,
  public.notification_email_cooldowns,
  public.orders,
  public.owner_scan_alerts,
  public.payment_fulfillment_locks,
  public.profiles,
  public.scan_events,
  public.scan_rate_limits,
  public.shipments,
  public.tags,
  public.voice_call_authorizations
TO service_role;

-- 6.4 anon: ZERO direct table grants except marketing_sessions visitor insert
GRANT INSERT (
  session_token,
  channel,
  referrer,
  utm_source,
  utm_medium,
  utm_campaign
) ON TABLE public.marketing_sessions TO anon;
-- Intentionally ZERO table grants for anon on all other 15 public tables:
--   profiles, tags, emergency_contacts, scan_events, owner_scan_alerts,
--   chat_sessions, messages, notification_email_cooldowns, orders, shipments,
--   inventory_skus, inventory_ledger, admin_audit_logs,
--   payment_fulfillment_locks, inquiries

-- 6.5 authenticated: strictly minimal & column-level privileges
GRANT SELECT ON TABLE public.profiles TO authenticated;
GRANT UPDATE (
  name,
  phone,
  avatar_url,
  shipping_name,
  shipping_street,
  shipping_city,
  shipping_state,
  shipping_zip,
  shipping_country
) ON TABLE public.profiles TO authenticated;

GRANT SELECT ON TABLE public.tags TO authenticated;
GRANT UPDATE (
  assigned_to,
  category,
  owner_message,
  medical_info,
  photo_url,
  phone
) ON TABLE public.tags TO authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.emergency_contacts TO authenticated;

-- Consent-safe Owner scan projection (read-only); public.scan_events has ZERO
-- table or column grants for PUBLIC, anon, or authenticated.
GRANT SELECT ON TABLE public.owner_scan_alerts TO authenticated;

GRANT SELECT ON TABLE public.chat_sessions TO authenticated;
GRANT UPDATE (status, updated_at) ON TABLE public.chat_sessions TO authenticated;

GRANT SELECT, INSERT ON TABLE public.messages TO authenticated;

-- Read-only for owners; all shipment payment & fulfillment writes use service_role
GRANT SELECT ON TABLE public.shipments TO authenticated;

GRANT SELECT ON TABLE public.orders TO authenticated;

-- Restricted to admin users by RLS policy "Admins can view inventory skus"
GRANT SELECT ON TABLE public.inventory_skus TO authenticated;

GRANT INSERT (
  session_token,
  channel,
  referrer,
  utm_source,
  utm_medium,
  utm_campaign
) ON TABLE public.marketing_sessions TO authenticated;
-- Intentionally ZERO table or column grants for authenticated on:
--   scan_events, notification_email_cooldowns, inventory_ledger,
--   admin_audit_logs, payment_fulfillment_locks, inquiries

-- 6.6 Function execution permissions
REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.handle_new_user() TO service_role;

REVOKE ALL ON FUNCTION public.handle_orders_updated_at() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.handle_orders_updated_at() TO service_role;

REVOKE ALL ON FUNCTION public.enforce_permanent_tag_deactivation() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.enforce_permanent_tag_deactivation() TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.protect_profile_privileged_fields() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.protect_profile_privileged_fields() TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.protect_tag_lifecycle_fields() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.protect_tag_lifecycle_fields() TO authenticated, service_role;

-- Server-side-only single-tag lookup RPCs (strictly service_role so anon/authenticated
-- cannot bypass application or Vercel Firewall rate limiting via direct PostgREST RPCs)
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

REVOKE ALL ON FUNCTION public.claim_voice_call_authorization(text, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_voice_call_authorization(text, text, text, integer) TO service_role;

REVOKE ALL ON FUNCTION public.cleanup_expired_voice_call_authorizations(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_voice_call_authorizations(integer) TO service_role;

REVOKE ALL ON FUNCTION public.advance_chat_session_read_watermark(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.advance_chat_session_read_watermark(uuid, uuid, uuid) TO service_role;

REVOKE ALL ON FUNCTION public.claim_owner_notification_email(text, text, uuid, text, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_owner_notification_email(text, text, uuid, text, uuid, integer) TO service_role;

REVOKE ALL ON FUNCTION public.release_owner_notification_email_claim(text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_owner_notification_email_claim(text, uuid) TO service_role;

REVOKE ALL ON FUNCTION public.sync_owner_scan_alert() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_owner_scan_alert() TO service_role;

REVOKE ALL ON FUNCTION public.mark_owner_scans_read(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mark_owner_scans_read(uuid[]) TO authenticated, service_role;

-- =============================================================================
-- 7. REALTIME PUBLICATION CONFIGURATION (OWNER-ONLY VIA RLS)
-- =============================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_publication_tables
     WHERE pubname = 'supabase_realtime'
       AND schemaname = 'public'
       AND tablename = 'messages'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.messages;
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

  IF NOT EXISTS (
    SELECT 1
      FROM pg_publication_tables
     WHERE pubname = 'supabase_realtime'
       AND schemaname = 'public'
       AND tablename = 'chat_sessions'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.chat_sessions;
  END IF;
END
$$;

-- =============================================================================
-- 8. PRIVATE STORAGE BUCKETS & OWNER-SCOPED STORAGE POLICIES
-- =============================================================================
-- Both buckets are PRIVATE (`public = false`) with 5 MB size limit and strict
-- image MIME allowlist (excluding SVG/HTML). Zero public listing policies.
--   - `tag-photos`: authenticated owners upload/manage under `<auth.uid()>/...`;
--     public active-scan display is served through authorized `/api/media/tag-photo`
--     which enforces live `status = 'active'` and immediately blocks access after
--     permanent tag deactivation.
--   - `chat-photos`: 100% server-mediated via `/api/chat/upload` and authorized
--     `/api/media/chat-photo` (service_role only; zero client storage policies).
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES
  (
    'tag-photos',
    'tag-photos',
    false,
    5242880,
    ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/gif']::text[]
  ),
  (
    'chat-photos',
    'chat-photos',
    false,
    5242880,
    ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/gif']::text[]
  )
ON CONFLICT (id) DO NOTHING;

-- Drop any legacy broad policies if present
DROP POLICY IF EXISTS "Allow authenticated users to upload tag photos" ON storage.objects;
DROP POLICY IF EXISTS "Allow public read access to chat photos" ON storage.objects;
DROP POLICY IF EXISTS "Allow public read access to tag photos" ON storage.objects;
DROP POLICY IF EXISTS "Allow users to delete their own tag photos" ON storage.objects;
DROP POLICY IF EXISTS "Allow users to update their own tag photos" ON storage.objects;
DROP POLICY IF EXISTS "Allow authenticated users to upload own tag photos" ON storage.objects;
DROP POLICY IF EXISTS "Allow users to read their own tag photos" ON storage.objects;

-- Owner-folder-scoped tag-photos policies (`<auth.uid()>/<filename>`)
CREATE POLICY "Allow authenticated users to upload own tag photos"
  ON storage.objects FOR INSERT TO authenticated
  WITH CHECK ((
    (bucket_id = 'tag-photos'::text)
    AND ((storage.foldername(name))[1] = (auth.uid())::text)
  ));

CREATE POLICY "Allow users to read their own tag photos"
  ON storage.objects FOR SELECT TO authenticated
  USING ((
    (bucket_id = 'tag-photos'::text)
    AND ((storage.foldername(name))[1] = (auth.uid())::text)
  ));

CREATE POLICY "Allow users to update their own tag photos"
  ON storage.objects FOR UPDATE TO authenticated
  USING ((
    (bucket_id = 'tag-photos'::text)
    AND (auth.uid() = owner)
    AND ((storage.foldername(name))[1] = (auth.uid())::text)
  ));

CREATE POLICY "Allow users to delete their own tag photos"
  ON storage.objects FOR DELETE TO authenticated
  USING ((
    (bucket_id = 'tag-photos'::text)
    AND (auth.uid() = owner)
    AND ((storage.foldername(name))[1] = (auth.uid())::text)
  ));

-- Intentionally ZERO anon/authenticated policies on `chat-photos`.

-- =============================================================================
-- 9. ESSENTIAL CATALOG SEED ONLY — 10 INVENTORY SKUS (ZERO STOCK / ZERO SOLD)
--    Zero customer records, zero real QR codes, zero orders, zero PII.
-- =============================================================================
INSERT INTO public.inventory_skus (name, type, color, size, stock_level, sold_level)
SELECT v.name, v.type, v.color, v.size, 0, 0
FROM (
  VALUES
    ('Wristband - Orange',   'wristband',   'orange', NULL::text),
    ('Wristband - Blue',     'wristband',   'navy',   NULL::text),
    ('Sticker - Orange 1x1', 'sticker',     'orange', '1x1'::text),
    ('Sticker - Blue 1x1',   'sticker',     'navy',   '1x1'::text),
    ('Sticker - Orange 2x2', 'sticker',     'orange', '2x2'::text),
    ('Sticker - Blue 2x2',   'sticker',     'navy',   '2x2'::text),
    ('Luggage Tag - Orange', 'luggage_tag', 'orange', NULL::text),
    ('Luggage Tag - Blue',   'luggage_tag', 'navy',   NULL::text),
    ('Pet Tag - Orange',     'pet_tag',     'orange', NULL::text),
    ('Pet Tag - Blue',       'pet_tag',     'navy',   NULL::text)
) AS v(name, type, color, size)
WHERE NOT EXISTS (
  SELECT 1
    FROM public.inventory_skus s
   WHERE s.type = v.type
     AND s.color = v.color
     AND s.size IS NOT DISTINCT FROM v.size
);

COMMIT;
