-- AlterEnum
ALTER TYPE "ScheduleKind" ADD VALUE 'CRON';

-- AlterTable
ALTER TABLE "workflow_schedule" ADD COLUMN     "cronExpression" TEXT;

