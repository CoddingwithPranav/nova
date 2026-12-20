-- AlterTable
ALTER TABLE "credential" ADD COLUMN     "poolSlots" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "resource_lease" ADD COLUMN     "pool" TEXT,
ADD COLUMN     "poolCredentialId" TEXT;

