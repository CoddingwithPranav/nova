-- CreateEnum
CREATE TYPE "ArtifactSource" AS ENUM ('JOB', 'UPLOAD');

-- AlterTable
ALTER TABLE "artifact" ADD COLUMN     "source" "ArtifactSource" NOT NULL DEFAULT 'JOB',
ALTER COLUMN "jobId" DROP NOT NULL;

-- CreateIndex
CREATE INDEX "artifact_source_createdAt_idx" ON "artifact"("source", "createdAt" DESC);
