-- AlterEnum
ALTER TYPE "ScheduleKind" ADD VALUE 'ROTATION';

-- AlterTable
ALTER TABLE "workflow_schedule" ADD COLUMN     "rotationIndex" INTEGER,
ADD COLUMN     "rotationSize" INTEGER,
ADD COLUMN     "skipWeekdays" INTEGER[] DEFAULT ARRAY[]::INTEGER[];
