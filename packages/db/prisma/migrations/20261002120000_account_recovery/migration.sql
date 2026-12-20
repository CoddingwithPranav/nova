-- CreateTable
CREATE TABLE "account_recovery" (
    "id" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "account" TEXT NOT NULL,
    "auto" BOOLEAN,
    "state" TEXT NOT NULL DEFAULT 'idle',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "lastAttemptAt" TIMESTAMP(3),
    "lastStep" TEXT,
    "lastDetail" TEXT,
    "recoveredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "account_recovery_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "account_recovery_state_nextAttemptAt_idx" ON "account_recovery"("state", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "account_recovery_credentialId_provider_account_key" ON "account_recovery"("credentialId", "provider", "account");

