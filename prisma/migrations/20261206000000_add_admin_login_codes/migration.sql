-- CreateTable: short-lived one-time codes required to complete an admin login.
-- The table was originally created with `prisma db push` (commit 85f9473), so
-- it never reached databases that are updated with `prisma migrate deploy`.
-- Every statement is idempotent so this is safe on databases that already
-- have the table from db push.
CREATE TABLE IF NOT EXISTS "admin_login_codes" (
    "id"        TEXT         NOT NULL,
    "adminId"   TEXT         NOT NULL,
    "codeHash"  TEXT         NOT NULL,
    "attempts"  INTEGER      NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt"    TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_login_codes_pkey" PRIMARY KEY ("id")
);

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'admin_login_codes_adminId_fkey'
  ) THEN
    ALTER TABLE "admin_login_codes"
      ADD CONSTRAINT "admin_login_codes_adminId_fkey"
      FOREIGN KEY ("adminId") REFERENCES "admins"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- Index for fast per-admin lookups
CREATE INDEX IF NOT EXISTS "admin_login_codes_adminId_expiresAt_idx"
  ON "admin_login_codes"("adminId", "expiresAt");
