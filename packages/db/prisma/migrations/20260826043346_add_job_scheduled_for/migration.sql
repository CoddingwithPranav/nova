-- AlterTable
ALTER TABLE "job" ADD COLUMN     "scheduledFor" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "job_status_scheduledFor_idx" ON "job"("status", "scheduledFor");

