-- Additive staging only. No changes to operational records or entitlements.
CREATE TABLE "PackageMigrationCloudStage" (
    "accountId" TEXT NOT NULL,
    "candidateDigest" TEXT NOT NULL,
    "sourceBinding" TEXT NOT NULL,
    "contentDigest" TEXT NOT NULL,
    "records" JSONB NOT NULL,
    "media" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PackageMigrationCloudStage_pkey" PRIMARY KEY ("accountId"),
    CONSTRAINT "PackageMigrationCloudStage_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- Fence coordination table. The trigger is installed separately in a disposable
-- staging database only, because it changes the SyncRecord write path.
CREATE TABLE "PackageMigrationSyncFence" (
    "accountId" TEXT NOT NULL,
    "token" TEXT,
    "ownerUserId" TEXT,
    "entitlementId" TEXT,
    "entitlementVersion" INTEGER,
    "expiresAt" TIMESTAMP(3),
    CONSTRAINT "PackageMigrationSyncFence_pkey" PRIMARY KEY ("accountId"),
    CONSTRAINT "PackageMigrationSyncFence_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
