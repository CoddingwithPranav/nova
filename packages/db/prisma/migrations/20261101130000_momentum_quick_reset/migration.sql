
-- CreateTable
CREATE TABLE "mo_reset" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "feeling" TEXT,
    "category" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "topic" TEXT,
    "minutes" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'ai',
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "helpful" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mo_reset_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "mo_reset_userId_createdAt_idx" ON "mo_reset"("userId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "mo_reset_userId_category_completedAt_idx" ON "mo_reset"("userId", "category", "completedAt");

