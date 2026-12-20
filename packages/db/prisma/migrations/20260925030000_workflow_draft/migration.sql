-- Nova's one-off graphs run as drafts: hidden from Automation, deleted at
-- draftExpiresAt unless saved from Nova's save card.

-- AlterTable
ALTER TABLE "workflow" ADD COLUMN     "draft" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "draftExpiresAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "workflow_draft_draftExpiresAt_idx" ON "workflow"("draft", "draftExpiresAt");
