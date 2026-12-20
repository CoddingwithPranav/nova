-- An idea an automation run took and made into a video.
ALTER TYPE "IdeaStatus" ADD VALUE 'USED';

-- What a review is about (an automated topic), for the phone's grouping.
ALTER TABLE "approval_request" ADD COLUMN "category" TEXT;
