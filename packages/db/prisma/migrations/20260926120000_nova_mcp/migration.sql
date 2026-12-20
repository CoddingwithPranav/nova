-- AlterTable
ALTER TABLE "nova_message" ADD COLUMN     "credentialId" TEXT,
ADD COLUMN     "model" TEXT;

-- CreateTable
CREATE TABLE "mcp_server" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "auth" TEXT NOT NULL DEFAULT 'none',
    "credentialId" TEXT,
    "toolPolicy" JSONB NOT NULL DEFAULT '{}',
    "tools" JSONB,
    "toolsAt" TIMESTAMP(3),
    "transport" TEXT,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "mcp_server_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "mcp_server_name_key" ON "mcp_server"("name");
