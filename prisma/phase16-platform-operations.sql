-- Additive only. Execute against the Eleeveon backend database before deploying Phase 16.
BEGIN;
SET LOCAL search_path TO public, pg_catalog;
CREATE TABLE IF NOT EXISTS "PlatformOperationsRecord" (
 "id" TEXT PRIMARY KEY, "accountId" TEXT NOT NULL, "kind" TEXT NOT NULL,
 "departmentId" TEXT, "teamId" TEXT, "assigneeId" TEXT, "schoolRecordId" TEXT,
 "ownerUserId" TEXT NOT NULL, "data" JSONB NOT NULL, "version" INTEGER NOT NULL DEFAULT 1,
 "isDeleted" BOOLEAN NOT NULL DEFAULT FALSE, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX IF NOT EXISTS "PlatformOperationsRecord_accountId_kind_isDeleted_idx" ON "PlatformOperationsRecord"("accountId","kind","isDeleted");
CREATE INDEX IF NOT EXISTS "PlatformOperationsRecord_accountId_teamId_idx" ON "PlatformOperationsRecord"("accountId","teamId");
CREATE INDEX IF NOT EXISTS "PlatformOperationsRecord_accountId_assigneeId_idx" ON "PlatformOperationsRecord"("accountId","assigneeId");
CREATE INDEX IF NOT EXISTS "PlatformOperationsRecord_accountId_schoolRecordId_idx" ON "PlatformOperationsRecord"("accountId","schoolRecordId");
CREATE INDEX IF NOT EXISTS "PlatformOperationsRecord_review_page_idx" ON "PlatformOperationsRecord"("accountId","kind","isDeleted","createdAt","id");
CREATE TABLE IF NOT EXISTS "PlatformOperationsAudit" (
 "id" TEXT PRIMARY KEY, "accountId" TEXT NOT NULL, "recordId" TEXT NOT NULL, "kind" TEXT NOT NULL,
 "actorUserId" TEXT NOT NULL, "action" TEXT NOT NULL, "version" INTEGER NOT NULL, "teamId" TEXT,
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "PlatformOperationsAudit_accountId_createdAt_idx" ON "PlatformOperationsAudit"("accountId","createdAt");
CREATE INDEX IF NOT EXISTS "PlatformOperationsAudit_accountId_recordId_idx" ON "PlatformOperationsAudit"("accountId","recordId");
-- Supabase public API clients must never read or write internal platform records.
ALTER TABLE "PlatformOperationsRecord" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PlatformOperationsAudit" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON "PlatformOperationsRecord","PlatformOperationsAudit" FROM PUBLIC;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
  REVOKE ALL ON "PlatformOperationsRecord","PlatformOperationsAudit" FROM anon;
 END IF;
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
  REVOKE ALL ON "PlatformOperationsRecord","PlatformOperationsAudit" FROM authenticated;
 END IF;
END $$;
COMMIT;
