-- AlterTable
ALTER TABLE "device" ADD COLUMN     "reviewTopics" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "reviewUncategorised" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "reviewsEnabled" BOOLEAN NOT NULL DEFAULT true;

-- Review pushes became opt-in per topic. A phone registered before that rang
-- for every phone review, so it keeps every topic seen so far — shipping
-- opt-in must not silently mute it. Keys match `topicKey` in shared.
UPDATE "device" SET
  "reviewUncategorised" = true,
  "reviewTopics" = COALESCE((
    SELECT array_agg(DISTINCT lower(regexp_replace(btrim("category"), '\s+', ' ', 'g')))
    FROM "approval_request"
    WHERE "provider" = 'mobile' AND "category" IS NOT NULL AND btrim("category") <> ''
  ), ARRAY[]::TEXT[]);
