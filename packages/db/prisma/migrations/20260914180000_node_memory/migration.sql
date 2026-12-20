-- CreateTable
CREATE TABLE "node_memory" (
    "id" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "jobId" TEXT,
    "workflowRunId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "node_memory_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "node_memory_scope_createdAt_idx" ON "node_memory"("scope", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "node_memory_workflowRunId_idx" ON "node_memory"("workflowRunId");

