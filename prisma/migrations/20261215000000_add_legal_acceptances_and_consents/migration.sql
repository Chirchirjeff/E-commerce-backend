-- Evidence of terms acceptance and of consent decisions for optional
-- processing. Both tables are append-only. Every statement is idempotent.

-- CreateTable
CREATE TABLE IF NOT EXISTS "legal_acceptances" (
    "id"          TEXT         NOT NULL,
    "userId"      TEXT,
    "documentKey" TEXT         NOT NULL,
    "version"     TEXT         NOT NULL,
    "context"     TEXT         NOT NULL,
    "channel"     TEXT,
    "reference"   TEXT,
    "ipAddress"   TEXT,
    "userAgent"   TEXT,
    "acceptedAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "legal_acceptances_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "consent_records" (
    "id"            TEXT         NOT NULL,
    "userId"        TEXT         NOT NULL,
    "purpose"       TEXT         NOT NULL,
    "granted"       BOOLEAN      NOT NULL,
    "policyVersion" TEXT,
    "channel"       TEXT,
    "ipAddress"     TEXT,
    "userAgent"     TEXT,
    "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "consent_records_pkey" PRIMARY KEY ("id")
);

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'legal_acceptances_userId_fkey'
  ) THEN
    ALTER TABLE "legal_acceptances"
      ADD CONSTRAINT "legal_acceptances_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'consent_records_userId_fkey'
  ) THEN
    ALTER TABLE "consent_records"
      ADD CONSTRAINT "consent_records_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- Indexes
CREATE INDEX IF NOT EXISTS "legal_acceptances_userId_documentKey_idx"
  ON "legal_acceptances"("userId", "documentKey");
CREATE INDEX IF NOT EXISTS "legal_acceptances_reference_idx"
  ON "legal_acceptances"("reference");
CREATE INDEX IF NOT EXISTS "legal_acceptances_acceptedAt_idx"
  ON "legal_acceptances"("acceptedAt");
CREATE INDEX IF NOT EXISTS "consent_records_userId_purpose_createdAt_idx"
  ON "consent_records"("userId", "purpose", "createdAt");
