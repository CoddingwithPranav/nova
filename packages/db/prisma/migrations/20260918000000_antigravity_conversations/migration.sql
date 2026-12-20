-- CreateTable
CREATE TABLE "antigravity_conversation" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "reasoningEffort" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "antigravity_conversation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "antigravity_message" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "role" TEXT NOT NULL,
    "content" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'complete',
    "toolCalls" JSONB,
    "toolCallId" TEXT,
    "name" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "antigravity_message_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "antigravity_conversation_updatedAt_idx" ON "antigravity_conversation"("updatedAt" DESC);

-- CreateIndex
CREATE INDEX "antigravity_conversation_credentialId_idx" ON "antigravity_conversation"("credentialId");

-- CreateIndex
CREATE INDEX "antigravity_message_conversationId_position_idx" ON "antigravity_message"("conversationId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "antigravity_message_conversationId_position_key" ON "antigravity_message"("conversationId", "position");

-- AddForeignKey
ALTER TABLE "antigravity_message" ADD CONSTRAINT "antigravity_message_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "antigravity_conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

