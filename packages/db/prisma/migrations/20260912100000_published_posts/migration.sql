-- CreateEnum
CREATE TYPE "SocialPlatform" AS ENUM ('YOUTUBE', 'INSTAGRAM', 'FACEBOOK', 'TIKTOK');

-- CreateEnum
CREATE TYPE "PostKind" AS ENUM ('SHORT', 'VIDEO', 'REEL', 'POST');

-- CreateTable
CREATE TABLE "published_post" (
    "id" TEXT NOT NULL,
    "platform" "SocialPlatform" NOT NULL,
    "externalId" TEXT NOT NULL,
    "url" TEXT,
    "title" TEXT NOT NULL DEFAULT '',
    "caption" TEXT NOT NULL DEFAULT '',
    "kind" "PostKind" NOT NULL DEFAULT 'VIDEO',
    "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "credentialId" TEXT,
    "accountLabel" TEXT NOT NULL DEFAULT '',
    "jobId" TEXT,
    "workflowRunId" TEXT,
    "videoArtifactId" TEXT,
    "thumbnailArtifactId" TEXT,
    "nextStatsAt" TIMESTAMP(3),
    "lastStatsAt" TIMESTAMP(3),
    "latest" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "published_post_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "post_metric_snapshot" (
    "id" TEXT NOT NULL,
    "postId" TEXT NOT NULL,
    "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "views" INTEGER,
    "likes" INTEGER,
    "comments" INTEGER,
    "shares" INTEGER,
    "saves" INTEGER,
    "reach" INTEGER,
    "impressions" INTEGER,
    "watchTimeSeconds" DOUBLE PRECISION,
    "avgViewSeconds" DOUBLE PRECISION,
    "followersGained" INTEGER,
    "extra" JSONB,

    CONSTRAINT "post_metric_snapshot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "published_post_publishedAt_idx" ON "published_post"("publishedAt" DESC);

-- CreateIndex
CREATE INDEX "published_post_platform_publishedAt_idx" ON "published_post"("platform", "publishedAt" DESC);

-- CreateIndex
CREATE INDEX "published_post_credentialId_publishedAt_idx" ON "published_post"("credentialId", "publishedAt" DESC);

-- CreateIndex
CREATE INDEX "published_post_nextStatsAt_idx" ON "published_post"("nextStatsAt");

-- CreateIndex
CREATE UNIQUE INDEX "published_post_platform_externalId_key" ON "published_post"("platform", "externalId");

-- CreateIndex
CREATE INDEX "post_metric_snapshot_postId_capturedAt_idx" ON "post_metric_snapshot"("postId", "capturedAt");

-- CreateIndex
CREATE INDEX "post_metric_snapshot_capturedAt_idx" ON "post_metric_snapshot"("capturedAt");

-- AddForeignKey
ALTER TABLE "published_post" ADD CONSTRAINT "published_post_credentialId_fkey" FOREIGN KEY ("credentialId") REFERENCES "credential"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "published_post" ADD CONSTRAINT "published_post_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "job"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "published_post" ADD CONSTRAINT "published_post_workflowRunId_fkey" FOREIGN KEY ("workflowRunId") REFERENCES "workflow_run"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "post_metric_snapshot" ADD CONSTRAINT "post_metric_snapshot_postId_fkey" FOREIGN KEY ("postId") REFERENCES "published_post"("id") ON DELETE CASCADE ON UPDATE CASCADE;

