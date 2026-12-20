-- AlterTable
ALTER TABLE "job" ADD COLUMN     "outageSince" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "job_outageSince_idx" ON "job"("outageSince");
