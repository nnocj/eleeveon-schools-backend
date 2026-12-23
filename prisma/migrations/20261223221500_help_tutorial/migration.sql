CREATE TABLE "eleeveon_help_tutorial" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "instructions" TEXT NOT NULL DEFAULT '',
    "video" TEXT NOT NULL DEFAULT '',
    "roles" JSONB NOT NULL DEFAULT '[]',
    "published" BOOLEAN NOT NULL DEFAULT false,
    CONSTRAINT "eleeveon_help_tutorial_pkey" PRIMARY KEY ("id")
);
