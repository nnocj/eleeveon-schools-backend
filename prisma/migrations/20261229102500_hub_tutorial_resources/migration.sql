-- Records the resource registry already installed in Supabase on 29 December.
BEGIN;
CREATE TABLE IF NOT EXISTS public."SupportHelpResource" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "tutorialId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "mimeType" TEXT NOT NULL,
  "sizeBytes" INTEGER NOT NULL,
  "storageKey" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "createdBy" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "SupportHelpResource_storageKey_key"
  ON public."SupportHelpResource" ("storageKey");
CREATE INDEX IF NOT EXISTS "SupportHelpResource_tutorialId_status_idx"
  ON public."SupportHelpResource" ("tutorialId","status");
ALTER TABLE public."SupportHelpResource" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public."SupportHelpResource" FROM PUBLIC, anon, authenticated;
COMMIT;
