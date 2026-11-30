-- CreateTable: short-lived one-time codes for admin password resets.
CREATE TABLE "admin_password_reset_codes" (
    "id"        TEXT         NOT NULL,
    "adminId"   TEXT         NOT NULL,
    "codeHash"  TEXT         NOT NULL,
    "attempts"  INTEGER      NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt"    TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_password_reset_codes_pkey" PRIMARY KEY ("id")
);

-- AddForeignKey
ALTER TABLE "admin_password_reset_codes"
  ADD CONSTRAINT "admin_password_reset_codes_adminId_fkey"
  FOREIGN KEY ("adminId") REFERENCES "admins"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Index for fast per-admin lookups
CREATE INDEX "admin_password_reset_codes_adminId_expiresAt_idx"
  ON "admin_password_reset_codes"("adminId", "expiresAt");
