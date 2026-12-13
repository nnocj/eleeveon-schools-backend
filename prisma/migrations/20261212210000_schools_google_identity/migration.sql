CREATE TABLE "SchoolsGoogleIdentity" (
  "subject" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SchoolsGoogleIdentity_pkey" PRIMARY KEY ("subject")
);
CREATE UNIQUE INDEX "SchoolsGoogleIdentity_userId_key" ON "SchoolsGoogleIdentity"("userId");
ALTER TABLE "SchoolsGoogleIdentity" ADD CONSTRAINT "SchoolsGoogleIdentity_userId_fkey" FOREIGN KEY ("userId") REFERENCES "AppUser"("id") ON DELETE CASCADE ON UPDATE CASCADE;
CREATE TABLE "SchoolsGoogleChallenge" (
  "nonceHash" TEXT NOT NULL,
  "browserHash" TEXT NOT NULL,
  "purpose" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SchoolsGoogleChallenge_pkey" PRIMARY KEY ("nonceHash")
);
CREATE INDEX "SchoolsGoogleChallenge_expiresAt_idx" ON "SchoolsGoogleChallenge"("expiresAt");
