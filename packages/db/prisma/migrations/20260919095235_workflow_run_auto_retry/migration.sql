-- AlterTable
ALTER TABLE "workflow_run" ADD COLUMN     "autoRetryAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "workflow_run_autoRetryAt_idx" ON "workflow_run"("autoRetryAt");

