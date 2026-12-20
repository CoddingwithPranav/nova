-- AlterTable
ALTER TABLE "account_metric_snapshot" ADD COLUMN     "channelStatus" TEXT;

-- AlterTable
ALTER TABLE "credential" ADD COLUMN     "banClearedAt" TIMESTAMP(3),
ADD COLUMN     "banReason" TEXT,
ADD COLUMN     "bannedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "credential_bannedAt_idx" ON "credential"("bannedAt");
