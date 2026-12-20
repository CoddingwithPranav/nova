-- CreateTable
CREATE TABLE "edit_project" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "aspect" TEXT NOT NULL,
    "timeline" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "posterArtifactId" TEXT,
    "ideaId" TEXT,
    "lastExportJobId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "edit_project_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "edit_project_updatedAt_idx" ON "edit_project"("updatedAt" DESC);

-- CreateIndex
CREATE INDEX "edit_project_ideaId_idx" ON "edit_project"("ideaId");

