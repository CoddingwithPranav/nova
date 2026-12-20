-- Stored Settings snapshots (docs/settings-backup.md). Sealed under the vault key.

-- CreateEnum
CREATE TYPE "SettingsBackupReason" AS ENUM ('MANUAL', 'DAILY', 'BEFORE_RESTORE');

-- CreateTable
CREATE TABLE "settings_backup" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT,
    "reason" "SettingsBackupReason" NOT NULL,
    "summary" JSONB NOT NULL,
    "ciphertext" BYTEA NOT NULL,
    "iv" BYTEA NOT NULL,
    "authTag" BYTEA NOT NULL,
    "keyId" TEXT NOT NULL,
    CONSTRAINT "settings_backup_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "settings_backup_createdAt_idx" ON "settings_backup"("createdAt");

-- CreateIndex
CREATE INDEX "settings_backup_reason_createdAt_idx" ON "settings_backup"("reason", "createdAt");
