-- Additive rate-limit storage only. No existing accounts or memberships are changed.
CREATE TABLE "SchoolsGoogleLinkRate" (
    "key" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SchoolsGoogleLinkRate_pkey" PRIMARY KEY ("key")
);
CREATE INDEX "SchoolsGoogleLinkRate_expiresAt_idx" ON "SchoolsGoogleLinkRate"("expiresAt");
