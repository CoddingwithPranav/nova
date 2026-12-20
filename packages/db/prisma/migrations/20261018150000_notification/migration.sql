-- CreateTable
CREATE TABLE "notification" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT,
    "url" TEXT,
    "imageUrl" TEXT,
    "platform" TEXT,
    "credentialId" TEXT,
    "postId" TEXT,
    "readAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "notification_postId_key" ON "notification"("postId");

-- CreateIndex
CREATE INDEX "notification_createdAt_idx" ON "notification"("createdAt" DESC);

-- CreateIndex
CREATE INDEX "notification_readAt_idx" ON "notification"("readAt");
