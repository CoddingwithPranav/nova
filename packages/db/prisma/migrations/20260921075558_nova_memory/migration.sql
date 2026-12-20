-- pgvector. The image is `pgvector/pgvector:pg18` in both compose files;
-- `postgres:18-alpine` does not ship this extension.
CREATE EXTENSION IF NOT EXISTS vector;

-- CreateTable
CREATE TABLE "nova_memory" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "embedding" vector(384) NOT NULL,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "nova_memory_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "nova_memory_kind_idx" ON "nova_memory"("kind");
CREATE INDEX "nova_memory_source_idx" ON "nova_memory"("source");

-- Approximate nearest neighbour, cosine. HNSW rather than IVFFlat: it needs no
-- training pass over existing rows, which matters when the table starts empty
-- and is filled by a reindex.
CREATE INDEX "nova_memory_embedding_idx" ON "nova_memory"
  USING hnsw ("embedding" vector_cosine_ops);
