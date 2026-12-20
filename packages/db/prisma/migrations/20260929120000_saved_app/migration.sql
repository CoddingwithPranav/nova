-- CreateTable
CREATE TABLE "saved_app" (
    "id" TEXT NOT NULL,
    "artifactId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastOpenedAt" TIMESTAMP(3),
    "openCount" INTEGER NOT NULL DEFAULT 0,
    "fixJobId" TEXT,
    "fixError" TEXT,
    "previousArtifactId" TEXT,
    CONSTRAINT "saved_app_pkey" PRIMARY KEY ("id")
);
-- CreateIndex
CREATE UNIQUE INDEX "saved_app_artifactId_key" ON "saved_app"("artifactId");
-- CreateIndex
CREATE INDEX "saved_app_lastOpenedAt_idx" ON "saved_app"("lastOpenedAt");
-- AddForeignKey
ALTER TABLE "saved_app" ADD CONSTRAINT "saved_app_artifactId_fkey" FOREIGN KEY ("artifactId") REFERENCES "artifact"("id") ON DELETE CASCADE ON UPDATE CASCADE;
