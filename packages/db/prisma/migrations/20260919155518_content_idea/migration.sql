-- CreateEnum
CREATE TYPE "IdeaStatus" AS ENUM ('NEW', 'SAVED', 'DISMISSED');

-- CreateTable
CREATE TABLE "content_idea" (
    "id" TEXT NOT NULL,
    "nicheKey" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "hook" TEXT NOT NULL,
    "story" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "IdeaStatus" NOT NULL DEFAULT 'NEW',
    "jobId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "content_idea_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "content_idea_nicheKey_status_createdAt_idx" ON "content_idea"("nicheKey", "status", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "content_idea_createdAt_idx" ON "content_idea"("createdAt" DESC);

