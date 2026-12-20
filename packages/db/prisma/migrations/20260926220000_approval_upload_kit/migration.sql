-- The upload kit shown on an approval card (docs/upload-kit.md).
ALTER TABLE "approval_request" ADD COLUMN "kit" JSONB;
