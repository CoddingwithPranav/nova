-- Artifact rows learn which store holds their bytes, and whether the bytes
-- actually got there. See docs/adr/0010 and docs/storage.md.

-- CreateEnum
CREATE TYPE "ArtifactStatus" AS ENUM ('PENDING', 'READY', 'DELETING');

-- AlterTable
ALTER TABLE "artifact" ADD COLUMN     "backend" TEXT NOT NULL DEFAULT 'local',
ADD COLUMN     "bucket" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "checksum" TEXT,
ADD COLUMN     "status" "ArtifactStatus" NOT NULL DEFAULT 'PENDING',
ALTER COLUMN "bytes" SET DEFAULT 0,
ALTER COLUMN "bytes" SET DATA TYPE BIGINT;

-- Existing rows are READY, not PENDING. The old write path created a row only
-- after its bytes were on disk, so every row that predates this migration has
-- its file. Leaving them at the column default would hide every artifact in the
-- lab from the Files view, which filters on READY.
UPDATE "artifact" SET "status" = 'READY';

-- The unique index below cannot be created over duplicate keys, and the old
-- write path could produce them: a retried job re-ran execute() and wrote a
-- second row against the same kind/job/filename key. Fail with something an
-- operator can act on rather than a bare constraint violation. Deduplicating is
-- deliberately not done here — choosing which row to destroy is not a decision
-- a migration should make silently.
DO $$
DECLARE duplicates INT;
BEGIN
  SELECT count(*) INTO duplicates FROM (
    SELECT 1 FROM "artifact" GROUP BY "backend", "bucket", "storageKey" HAVING count(*) > 1
  ) d;
  IF duplicates > 0 THEN
    RAISE EXCEPTION
      'artifact has % duplicated (backend, bucket, storageKey) group(s). Resolve them before migrating: SELECT "backend", "bucket", "storageKey", count(*) FROM "artifact" GROUP BY 1,2,3 HAVING count(*) > 1;',
      duplicates;
  END IF;
END $$;

-- CreateIndex
CREATE INDEX "artifact_status_idx" ON "artifact"("status");

-- CreateIndex
CREATE UNIQUE INDEX "artifact_backend_bucket_storageKey_key" ON "artifact"("backend", "bucket", "storageKey");
