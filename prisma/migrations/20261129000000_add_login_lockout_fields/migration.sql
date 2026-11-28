-- AddColumn: loginAttempts and lockedUntil on admins table
ALTER TABLE "admins"
  ADD COLUMN IF NOT EXISTS "loginAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "lockedUntil"   TIMESTAMP(3);

-- AddColumn: loginAttempts and lockedUntil on users table
ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "loginAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "lockedUntil"   TIMESTAMP(3);

-- Index to allow fast lookup when checking lockout status (optional but helpful)
CREATE INDEX IF NOT EXISTS "admins_email_idx" ON "admins"("email");
CREATE INDEX IF NOT EXISTS "users_email_idx"  ON "users"("email");
