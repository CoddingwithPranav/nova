-- CreateIndex
CREATE INDEX "job_event_createdAt_idx" ON "job_event"("createdAt");

-- CreateIndex
CREATE INDEX "job_event_level_createdAt_idx" ON "job_event"("level", "createdAt");
