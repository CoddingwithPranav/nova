-- CreateEnum
CREATE TYPE "ApprovalDecision" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- AlterEnum
ALTER TYPE "NodeRunStatus" ADD VALUE 'WAITING';

-- CreateTable
CREATE TABLE "approval_request" (
    "id" TEXT NOT NULL,
    "nodeRunId" TEXT NOT NULL,
    "workflowRunId" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "instructions" TEXT NOT NULL DEFAULT '',
    "decision" "ApprovalDecision" NOT NULL DEFAULT 'PENDING',
    "context" JSONB,
    "decidedBy" TEXT,
    "decidedAt" TIMESTAMP(3),
    "comment" TEXT,
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "approval_request_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "approval_request_nodeRunId_key" ON "approval_request"("nodeRunId");

-- CreateIndex
CREATE INDEX "approval_request_decision_createdAt_idx" ON "approval_request"("decision", "createdAt");

-- CreateIndex
CREATE INDEX "approval_request_workflowRunId_idx" ON "approval_request"("workflowRunId");

-- CreateIndex
CREATE INDEX "approval_request_decision_expiresAt_idx" ON "approval_request"("decision", "expiresAt");

-- AddForeignKey
ALTER TABLE "approval_request" ADD CONSTRAINT "approval_request_nodeRunId_fkey" FOREIGN KEY ("nodeRunId") REFERENCES "node_run"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approval_request" ADD CONSTRAINT "approval_request_workflowRunId_fkey" FOREIGN KEY ("workflowRunId") REFERENCES "workflow_run"("id") ON DELETE CASCADE ON UPDATE CASCADE;

