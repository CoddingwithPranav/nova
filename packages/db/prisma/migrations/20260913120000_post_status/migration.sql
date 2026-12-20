-- CreateEnum
CREATE TYPE "PostStatus" AS ENUM ('LIVE', 'LOCKED', 'REMOVED', 'BLOCKED');
-- AlterTable
ALTER TABLE "published_post" ADD COLUMN     "status" "PostStatus" NOT NULL DEFAULT 'LIVE',
ADD COLUMN     "statusNote" TEXT NOT NULL DEFAULT '';
