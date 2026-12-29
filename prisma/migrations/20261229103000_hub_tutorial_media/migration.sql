-- Hub tutorial media configuration only. Existing tutorials keep their current behavior.
BEGIN;
ALTER TABLE public.eleeveon_help_tutorial
  ADD COLUMN IF NOT EXISTS "media" JSONB NOT NULL DEFAULT '{}'::jsonb;
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='eleeveon_help_tutorial'
      AND column_name='media' AND data_type='jsonb' AND is_nullable='NO'
  ) THEN RAISE EXCEPTION 'Hub media column has an incompatible type or nullability.'; END IF;
END $$;
COMMIT;
