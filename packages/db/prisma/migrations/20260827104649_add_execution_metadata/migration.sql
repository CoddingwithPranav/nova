-- AlterTable
ALTER TABLE "job" ADD COLUMN     "errorCode" TEXT,
ADD COLUMN     "metadata" JSONB,
ADD COLUMN     "remediation" TEXT;

-- AlterTable
ALTER TABLE "node_run" ADD COLUMN     "durationMs" INTEGER,
ADD COLUMN     "errorCode" TEXT,
ADD COLUMN     "metadata" JSONB,
ADD COLUMN     "remediation" TEXT;

