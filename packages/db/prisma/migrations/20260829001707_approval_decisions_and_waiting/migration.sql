-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "ApprovalDecision" ADD VALUE 'REGENERATE';
ALTER TYPE "ApprovalDecision" ADD VALUE 'CHANGES_REQUESTED';
ALTER TYPE "ApprovalDecision" ADD VALUE 'EXPIRED';
ALTER TYPE "ApprovalDecision" ADD VALUE 'CANCELLED';

-- AlterEnum
ALTER TYPE "JobStatus" ADD VALUE 'WAITING';

-- AlterTable
ALTER TABLE "approval_request" ADD COLUMN     "channelId" TEXT,
ADD COLUMN     "messageId" TEXT,
ADD COLUMN     "provider" TEXT NOT NULL DEFAULT 'dashboard',
ADD COLUMN     "reviewerName" TEXT;

