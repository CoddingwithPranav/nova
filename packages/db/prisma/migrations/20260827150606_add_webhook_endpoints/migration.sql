-- CreateEnum
CREATE TYPE "WebhookAuthMode" AS ENUM ('NONE', 'HMAC_SHA256', 'BEARER');

-- CreateEnum
CREATE TYPE "WebhookResponseMode" AS ENUM ('ASYNC', 'SYNC');

-- CreateTable
CREATE TABLE "webhook_endpoint" (
    "id" TEXT NOT NULL,
    "workflowId" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "methods" TEXT[] DEFAULT ARRAY['POST']::TEXT[],
    "authMode" "WebhookAuthMode" NOT NULL DEFAULT 'NONE',
    "secretCiphertext" BYTEA,
    "secretIv" BYTEA,
    "secretAuthTag" BYTEA,
    "secretKeyId" TEXT,
    "signatureHeader" TEXT NOT NULL DEFAULT 'x-homelab-signature',
    "timestampHeader" TEXT NOT NULL DEFAULT 'x-homelab-timestamp',
    "toleranceSec" INTEGER NOT NULL DEFAULT 300,
    "responseMode" "WebhookResponseMode" NOT NULL DEFAULT 'ASYNC',
    "waitTimeoutMs" INTEGER NOT NULL DEFAULT 30000,
    "priority" INTEGER NOT NULL DEFAULT 5,
    "lastCalledAt" TIMESTAMP(3),
    "callCount" INTEGER NOT NULL DEFAULT 0,
    "rotatedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "webhook_endpoint_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "webhook_endpoint_token_key" ON "webhook_endpoint"("token");

-- CreateIndex
CREATE INDEX "webhook_endpoint_workflowId_idx" ON "webhook_endpoint"("workflowId");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_endpoint_workflowId_nodeId_key" ON "webhook_endpoint"("workflowId", "nodeId");

-- AddForeignKey
ALTER TABLE "webhook_endpoint" ADD CONSTRAINT "webhook_endpoint_workflowId_fkey" FOREIGN KEY ("workflowId") REFERENCES "workflow"("id") ON DELETE CASCADE ON UPDATE CASCADE;

