-- CreateEnum
CREATE TYPE "ScheduleKind" AS ENUM ('ONCE', 'INTERVAL', 'DAILY', 'WEEKLY');

-- CreateTable
CREATE TABLE "workflow_schedule" (
    "id" TEXT NOT NULL,
    "workflowId" TEXT NOT NULL,
    "nodeId" TEXT,
    "name" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "kind" "ScheduleKind" NOT NULL,
    "runAt" TIMESTAMP(3),
    "intervalMinutes" INTEGER,
    "hour" INTEGER,
    "minute" INTEGER,
    "weekday" INTEGER,
    "timezone" TEXT NOT NULL DEFAULT 'UTC',
    "priority" INTEGER NOT NULL DEFAULT 5,
    "payload" JSONB,
    "catchUp" BOOLEAN NOT NULL DEFAULT false,
    "nextRunAt" TIMESTAMP(3),
    "lastRunAt" TIMESTAMP(3),
    "lastRunId" TEXT,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "workflow_schedule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "workflow_schedule_enabled_nextRunAt_idx" ON "workflow_schedule"("enabled", "nextRunAt");

-- CreateIndex
CREATE INDEX "workflow_schedule_workflowId_idx" ON "workflow_schedule"("workflowId");

-- AddForeignKey
ALTER TABLE "workflow_schedule" ADD CONSTRAINT "workflow_schedule_workflowId_fkey" FOREIGN KEY ("workflowId") REFERENCES "workflow"("id") ON DELETE CASCADE ON UPDATE CASCADE;

