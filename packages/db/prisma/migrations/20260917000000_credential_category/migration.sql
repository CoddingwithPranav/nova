-- AlterTable
ALTER TABLE "credential" ADD COLUMN     "category" TEXT;

-- CreateIndex
CREATE INDEX "credential_type_category_idx" ON "credential"("type", "category");
