-- AlterTable
ALTER TABLE "job" ADD COLUMN     "testNodeId" TEXT,
ADD COLUMN     "testWorkflowId" TEXT;

-- CreateIndex
CREATE INDEX "job_testWorkflowId_testNodeId_status_createdAt_idx" ON "job"("testWorkflowId", "testNodeId", "status", "createdAt" DESC);

-- AddForeignKey
ALTER TABLE "job" ADD CONSTRAINT "job_testWorkflowId_fkey" FOREIGN KEY ("testWorkflowId") REFERENCES "workflow"("id") ON DELETE SET NULL ON UPDATE CASCADE;
