-- CreateTable
CREATE TABLE "lab_setting" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "updatedBy" TEXT,

    CONSTRAINT "lab_setting_pkey" PRIMARY KEY ("key")
);
