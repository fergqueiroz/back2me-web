-- ═══════════════════════════════════════════════════════════════
-- BACK2ME GLOBAL — Minimal Migration: Permanent Tag Deactivation
-- Environment: Development/Test
-- Run this in Supabase SQL Editor (Dashboard → SQL Editor → New Query)
-- ═══════════════════════════════════════════════════════════════

-- 1. Add nullable deactivated_at TIMESTAMPTZ column if it does not already exist
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns 
    WHERE table_name = 'tags' AND column_name = 'deactivated_at'
  ) THEN
    ALTER TABLE tags ADD COLUMN deactivated_at TIMESTAMPTZ;
  END IF;
END $$;

-- 2. Update tags_status_check constraint to add 'deactivated'
-- Preserves all existing statuses: 'unregistered', 'generated', 'manufactured', 'in_stock', 'sold', 'active', 'inactive', 'deactivated'
ALTER TABLE tags DROP CONSTRAINT IF EXISTS tags_status_check;
ALTER TABLE tags ADD CONSTRAINT tags_status_check 
  CHECK (status IN ('unregistered', 'generated', 'manufactured', 'in_stock', 'sold', 'active', 'inactive', 'deactivated'));

-- 3. Database-level trigger to permanently prevent reactivation, reassignment, or alteration of deactivated tags
CREATE OR REPLACE FUNCTION public.enforce_permanent_tag_deactivation()
RETURNS TRIGGER AS $$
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
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_enforce_permanent_tag_deactivation ON tags;
CREATE TRIGGER trg_enforce_permanent_tag_deactivation
  BEFORE UPDATE ON tags
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_permanent_tag_deactivation();
