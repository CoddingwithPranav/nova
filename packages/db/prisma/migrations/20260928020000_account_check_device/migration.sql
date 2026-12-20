-- CreateTable
CREATE TABLE "account_check" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "account" TEXT NOT NULL,
    "email" TEXT,
    "state" TEXT NOT NULL,
    "detail" TEXT,
    "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "account_check_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "device" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "device_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "account_check_checkedAt_idx" ON "account_check"("checkedAt" DESC);

-- CreateIndex
CREATE INDEX "account_check_provider_account_checkedAt_idx" ON "account_check"("provider", "account", "checkedAt" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "device_token_key" ON "device"("token");

-- CreateIndex
CREATE INDEX "device_userId_idx" ON "device"("userId");

-- AddForeignKey
ALTER TABLE "device" ADD CONSTRAINT "device_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

