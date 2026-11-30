-- ═══════════════════════════════════════════════════════════════════════════
-- BACK2ME GLOBAL — Persistent Payment Fulfillment Locks Migration
-- Purpose: Concurrency-safe, lease-based idempotency protection for
--          existing-subscriber PaymentIntent fulfillment across concurrent
--          webhook and frontend confirmation requests.
-- ═══════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.payment_fulfillment_locks (
  payment_intent_id TEXT PRIMARY KEY,
  user_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  subscription_id TEXT,
  status TEXT NOT NULL DEFAULT 'processing'
    CHECK (status IN ('processing', 'completed', 'failed')),
  lease_token UUID NOT NULL DEFAULT gen_random_uuid(),
  lease_expires_at TIMESTAMPTZ NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  result_json JSONB,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_payment_fulfillment_locks_status_expires
  ON public.payment_fulfillment_locks (status, lease_expires_at);

ALTER TABLE public.payment_fulfillment_locks ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role only for payment fulfillment locks"
  ON public.payment_fulfillment_locks;

CREATE POLICY "Service role only for payment fulfillment locks"
  ON public.payment_fulfillment_locks
  FOR ALL
  USING (false);
