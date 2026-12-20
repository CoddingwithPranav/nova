import { pipeline, env, type FeatureExtractionPipeline } from '@huggingface/transformers';

/**
 * Text to vectors, locally.
 *
 * `bge-small-en-v1.5`: 384 dimensions, about 90 MB, and strong on the short
 * retrieval this needs. It runs in this process on ONNX — no network, no
 * quota, no rate limit and no account that can sign out. For an agent's own
 * memory that is decisive: a lab whose memory depends on a provider is a lab
 * that forgets when the provider is busy.
 *
 * The model is loaded once, lazily, and held for the life of the process.
 * Loading costs a second or two; embedding a chunk afterwards costs
 * milliseconds.
 */

export const EMBEDDING_DIMENSIONS = 384;

const MODEL = 'Xenova/bge-small-en-v1.5';

export interface Embedder {
  /** One vector per input, in the same order. */
  embed(texts: readonly string[]): Promise<Float32Array[]>;
  readonly dimensions: number;
}

export interface EmbedderOptions {
  /**
   * Where the weights live.
   *
   * **This must be writable, and it must not default.** The library's own
   * default is a `.cache` directory inside its own `node_modules`, which in
   * the production image is owned by root while the process runs as `node` —
   * so the first embed died with `EACCES` rather than downloading anything.
   * `EMBEDDINGS_CACHE_DIR` names a volume in compose, so the ~90 MB is
   * fetched once and survives a restart.
   */
  cacheDir?: string;
}

export function localEmbedder(options: EmbedderOptions = {}): Embedder {
  let loading: Promise<FeatureExtractionPipeline> | null = null;

  const load = async (): Promise<FeatureExtractionPipeline> => {
    if (!loading) {
      const cacheDir = options.cacheDir ?? process.env.EMBEDDINGS_CACHE_DIR;
      if (cacheDir) env.cacheDir = cacheDir;
      // Nothing here is a browser. Saying so stops the runtime looking for a
      // WebGPU adapter it will not find.
      env.allowLocalModels = true;
      loading = pipeline('feature-extraction', MODEL, { dtype: 'fp32' });
    }
    return loading;
  };

  return {
    dimensions: EMBEDDING_DIMENSIONS,

    async embed(texts: readonly string[]): Promise<Float32Array[]> {
      if (texts.length === 0) return [];

      const extract = await load();
      // Mean pooling and L2 normalisation are what bge expects, and
      // normalising here rather than at query time is what makes cosine
      // distance and inner product agree — pgvector's `<=>` assumes it.
      const output = await extract(texts as string[], { pooling: 'mean', normalize: true });

      const data = output.data as Float32Array;
      const rows: Float32Array[] = [];
      for (let i = 0; i < texts.length; i += 1) {
        rows.push(
          data.slice(i * EMBEDDING_DIMENSIONS, (i + 1) * EMBEDDING_DIMENSIONS) as Float32Array,
        );
      }
      return rows;
    },
  };
}

/**
 * A vector as pgvector wants it on the wire.
 *
 * Prisma has no vector type, so every write is `$queryRaw` and the value is a
 * string literal. Nothing else in the lab formats one.
 */
export function toVectorLiteral(vector: Float32Array | readonly number[]): string {
  return `[${Array.from(vector).join(',')}]`;
}

/** Cosine similarity, for tests and for scoring a result set in memory. */
export function cosine(a: Float32Array | readonly number[], b: Float32Array | readonly number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }

  const denominator = Math.sqrt(normA) * Math.sqrt(normB);
  return denominator === 0 ? 0 : dot / denominator;
}
