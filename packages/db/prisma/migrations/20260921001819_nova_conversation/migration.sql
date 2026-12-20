-- CreateTable
CREATE TABLE "nova_conversation" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "reasoningEffort" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "nova_conversation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "nova_message" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "role" TEXT NOT NULL,
    "content" TEXT,
    "status" TEXT NOT NULL DEFAULT 'complete',
    "toolCalls" JSONB,
    "toolCallId" TEXT,
    "name" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "nova_message_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "nova_conversation_updatedAt_idx" ON "nova_conversation"("updatedAt" DESC);

-- CreateIndex
CREATE INDEX "nova_conversation_credentialId_idx" ON "nova_conversation"("credentialId");

-- CreateIndex
CREATE INDEX "nova_message_conversationId_position_idx" ON "nova_message"("conversationId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "nova_message_conversationId_position_key" ON "nova_message"("conversationId", "position");

-- AddForeignKey
ALTER TABLE "nova_message" ADD CONSTRAINT "nova_message_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "nova_conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
