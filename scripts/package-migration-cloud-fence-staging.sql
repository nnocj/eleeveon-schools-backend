-- STAGING ONLY. Run after the additive migration in a disposable staging DB.
-- No live school credentials/data. Do not install this trigger in production
-- before PostgreSQL concurrency and performance acceptance testing.
BEGIN;
CREATE OR REPLACE FUNCTION public.eleeveon_package_migration_sync_fence_v1()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE a text; until_at timestamp(3);
BEGIN
  -- An update that changes tenant identity must check BOTH tenants in a
  -- deterministic order. Every writer participates in the same row lock,
  -- including writers whose transaction started before the fence was acquired.
  FOR a IN SELECT DISTINCT x FROM unnest(CASE TG_OP WHEN 'INSERT' THEN ARRAY[NEW."accountId"] WHEN 'DELETE' THEN ARRAY[OLD."accountId"] ELSE ARRAY[OLD."accountId",NEW."accountId"] END) AS t(x) ORDER BY x LOOP
    -- Parent-account cascade deletion is outside migration SyncRecord fencing.
    IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM public."Account" WHERE "id"=a) THEN CONTINUE; END IF;
    INSERT INTO public."PackageMigrationSyncFence" ("accountId") VALUES (a) ON CONFLICT ("accountId") DO NOTHING;
    SELECT "expiresAt" INTO until_at FROM public."PackageMigrationSyncFence" WHERE "accountId"=a FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Migration fence coordination unavailable' USING ERRCODE='55000'; END IF;
    IF until_at IS NOT NULL AND until_at > (clock_timestamp() AT TIME ZONE 'UTC') THEN RAISE EXCEPTION 'Cloud school synchronization suspended for package migration' USING ERRCODE='55000'; END IF;
  END LOOP;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS eleeveon_package_migration_sync_fence_v1 ON public."SyncRecord";
CREATE TRIGGER eleeveon_package_migration_sync_fence_v1 BEFORE INSERT OR UPDATE OR DELETE ON public."SyncRecord" FOR EACH ROW EXECUTE FUNCTION public.eleeveon_package_migration_sync_fence_v1();
COMMIT;
