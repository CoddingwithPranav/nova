-- CreateTable
CREATE TABLE "account_metric_snapshot" (
    "id" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "platform" "SocialPlatform" NOT NULL,
    "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "followers" INTEGER,

    CONSTRAINT "account_metric_snapshot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "account_metric_snapshot_credentialId_capturedAt_idx" ON "account_metric_snapshot"("credentialId", "capturedAt");

-- CreateIndex
CREATE INDEX "account_metric_snapshot_platform_capturedAt_idx" ON "account_metric_snapshot"("platform", "capturedAt");

-- AddForeignKey
ALTER TABLE "account_metric_snapshot" ADD CONSTRAINT "account_metric_snapshot_credentialId_fkey" FOREIGN KEY ("credentialId") REFERENCES "credential"("id") ON DELETE CASCADE ON UPDATE CASCADE;

