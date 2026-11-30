-- ═══════════════════════════════════════════════════════════════════════════
-- BACK2ME GLOBAL — Physical Order Fulfillment & Inventory Management Migration
-- Architecture: Dedicated Orders Table, Tag-to-Order Fulfillment & Indicator Support
-- ═══════════════════════════════════════════════════════════════════════════

-- 1. Create dedicated orders table
CREATE TABLE IF NOT EXISTS public.orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_number TEXT UNIQUE NOT NULL,
  stripe_payment_id TEXT UNIQUE NOT NULL,
  user_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  shipping_address JSONB NOT NULL DEFAULT '{}'::jsonb,
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  hardware_subtotal NUMERIC(10,2) NOT NULL DEFAULT 0.00,
  subscription_charges NUMERIC(10,2) NOT NULL DEFAULT 0.00,
  shipping_cost NUMERIC(10,2) NOT NULL DEFAULT 0.00,
  shipping_method TEXT DEFAULT 'Standard Economy',
  tax_amount NUMERIC(10,2) NOT NULL DEFAULT 0.00,
  total_amount NUMERIC(10,2) NOT NULL DEFAULT 0.00,
  stripe_payment_intent_id TEXT UNIQUE,
  stripe_invoice_id TEXT,
  stripe_subscription_id TEXT,
  order_type TEXT DEFAULT 'initial_checkout' CHECK (order_type IN ('initial_checkout', 'existing_subscriber_hardware')),
  payment_status TEXT DEFAULT 'paid' CHECK (payment_status IN ('paid', 'refunded', 'failed')),
  fulfillment_status TEXT DEFAULT 'unfulfilled' CHECK (fulfillment_status IN ('unfulfilled', 'partially_scanned', 'ready_to_ship', 'shipped', 'cancelled')),
  scanned_tags JSONB NOT NULL DEFAULT '[]'::jsonb,
  carrier TEXT,
  tracking_number TEXT,
  shipped_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Indexes for fast querying & administrative dashboard filters
CREATE INDEX IF NOT EXISTS idx_orders_user_id ON public.orders(user_id);
CREATE INDEX IF NOT EXISTS idx_orders_fulfillment_status ON public.orders(fulfillment_status);
CREATE INDEX IF NOT EXISTS idx_orders_created_at ON public.orders(created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_stripe_payment_id ON public.orders(stripe_payment_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_stripe_pi_unique ON public.orders(stripe_payment_intent_id) WHERE stripe_payment_intent_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_stripe_inv_unique ON public.orders(stripe_invoice_id) WHERE stripe_invoice_id IS NOT NULL;

-- 2. Add nullable order_id column to tags for physical tag-to-order association
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns 
    WHERE table_name = 'tags' AND column_name = 'order_id'
  ) THEN
    ALTER TABLE public.tags ADD COLUMN order_id UUID REFERENCES public.orders(id) ON DELETE SET NULL;
    CREATE INDEX IF NOT EXISTS idx_tags_order_id ON public.tags(order_id);
  END IF;
END $$;

-- 3. Update tags_status_check constraint to include 'shipped'
-- Preserves all previously approved statuses: 'unregistered', 'generated', 'manufactured', 'in_stock', 'sold', 'shipped', 'active', 'inactive', 'deactivated'
ALTER TABLE public.tags DROP CONSTRAINT IF EXISTS tags_status_check;
ALTER TABLE public.tags ADD CONSTRAINT tags_status_check 
  CHECK (status IN ('unregistered', 'generated', 'manufactured', 'in_stock', 'sold', 'shipped', 'active', 'inactive', 'deactivated'));

-- 4. Enable Row Level Security (RLS) on orders
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;

-- Customers can view their own orders
DROP POLICY IF EXISTS "Users can view own orders" ON public.orders;
CREATE POLICY "Users can view own orders" ON public.orders 
  FOR SELECT USING (auth.uid() = user_id);

-- Admins can view and manage all orders
DROP POLICY IF EXISTS "Admins have full access to orders" ON public.orders;
CREATE POLICY "Admins have full access to orders" ON public.orders 
  FOR ALL USING (
    EXISTS (
      SELECT 1 FROM public.profiles 
      WHERE public.profiles.id = auth.uid() 
      AND public.profiles.role = 'admin'
    )
  );

-- 5. Updated_at trigger for orders table
CREATE OR REPLACE FUNCTION public.handle_orders_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_orders_updated_at ON public.orders;
CREATE TRIGGER trg_orders_updated_at
  BEFORE UPDATE ON public.orders
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_orders_updated_at();
