-- CreateEnum
CREATE TYPE "WorkflowRunStatus" AS ENUM ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "WorkflowTrigger" AS ENUM ('MANUAL', 'API', 'WEBHOOK', 'SCHEDULE', 'EVENT');

-- CreateEnum
CREATE TYPE "NodeRunStatus" AS ENUM ('PENDING', 'QUEUED', 'RESERVED', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED', 'SKIPPED');

-- AlterEnum
ALTER TYPE "JobStatus" ADD VALUE 'RESERVED';

-- AlterTable
ALTER TABLE "job" ADD COLUMN     "blockedReason" TEXT,
ADD COLUMN     "idempotencyKey" TEXT,
ADD COLUMN     "nodeRunId" TEXT;

-- CreateTable
CREATE TABLE "workflow" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "userId" TEXT,
    "currentVersion" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "workflow_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workflow_version" (
    "id" TEXT NOT NULL,
    "workflowId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "graph" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workflow_version_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workflow_run" (
    "id" TEXT NOT NULL,
    "workflowId" TEXT NOT NULL,
    "workflowVersionId" TEXT NOT NULL,
    "status" "WorkflowRunStatus" NOT NULL DEFAULT 'QUEUED',
    "trigger" "WorkflowTrigger" NOT NULL DEFAULT 'MANUAL',
    "triggerPayload" JSONB,
    "priority" INTEGER NOT NULL DEFAULT 5,
    "error" TEXT,
    "userId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "workflow_run_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "node_run" (
    "id" TEXT NOT NULL,
    "workflowRunId" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "toolId" TEXT NOT NULL,
    "status" "NodeRunStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "resolvedInput" JSONB,
    "output" JSONB,
    "error" TEXT,
    "queuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "node_run_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "resource_lease" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "toolId" TEXT NOT NULL,
    "cpuCores" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "memoryMb" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "vramMb" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "gpu" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "resource_lease_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "workflow_userId_idx" ON "workflow"("userId");

-- CreateIndex
CREATE INDEX "workflow_updatedAt_idx" ON "workflow"("updatedAt" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "workflow_version_workflowId_version_key" ON "workflow_version"("workflowId", "version");

-- CreateIndex
CREATE INDEX "workflow_run_workflowId_createdAt_idx" ON "workflow_run"("workflowId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "workflow_run_status_createdAt_idx" ON "workflow_run"("status", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "workflow_run_createdAt_idx" ON "workflow_run"("createdAt" DESC);

-- CreateIndex
CREATE INDEX "node_run_workflowRunId_status_idx" ON "node_run"("workflowRunId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "node_run_workflowRunId_nodeId_key" ON "node_run"("workflowRunId", "nodeId");

-- CreateIndex
CREATE UNIQUE INDEX "resource_lease_jobId_key" ON "resource_lease"("jobId");

-- CreateIndex
CREATE INDEX "resource_lease_expiresAt_idx" ON "resource_lease"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "job_nodeRunId_key" ON "job"("nodeRunId");

-- CreateIndex
CREATE INDEX "job_status_priority_createdAt_idx" ON "job"("status", "priority", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "job_toolId_idempotencyKey_key" ON "job"("toolId", "idempotencyKey");

-- AddForeignKey
ALTER TABLE "job" ADD CONSTRAINT "job_nodeRunId_fkey" FOREIGN KEY ("nodeRunId") REFERENCES "node_run"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow" ADD CONSTRAINT "workflow_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_version" ADD CONSTRAINT "workflow_version_workflowId_fkey" FOREIGN KEY ("workflowId") REFERENCES "workflow"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_run" ADD CONSTRAINT "workflow_run_workflowId_fkey" FOREIGN KEY ("workflowId") REFERENCES "workflow"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_run" ADD CONSTRAINT "workflow_run_workflowVersionId_fkey" FOREIGN KEY ("workflowVersionId") REFERENCES "workflow_version"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workflow_run" ADD CONSTRAINT "workflow_run_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "node_run" ADD CONSTRAINT "node_run_workflowRunId_fkey" FOREIGN KEY ("workflowRunId") REFERENCES "workflow_run"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "resource_lease" ADD CONSTRAINT "resource_lease_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "job"("id") ON DELETE CASCADE ON UPDATE CASCADE;

