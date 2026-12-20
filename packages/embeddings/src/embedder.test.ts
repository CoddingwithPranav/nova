import { describe, expect, it } from 'vitest';
import { cosine, toVectorLiteral, EMBEDDING_DIMENSIONS } from './embedder.js';

/**
 * The pure half of the embedder. The model itself is exercised by
 * `pnpm --filter @homelab/embeddings verify`, which downloads weights and so
 * has no place in a unit run.
 */

describe('toVectorLiteral', () => {
  it('formats the shape pgvector parses', () => {
    expect(toVectorLiteral([1, 2, 3])).toBe('[1,2,3]');
    expect(toVectorLiteral(new Float32Array([0.5, -0.25]))).toBe('[0.5,-0.25]');
  });

  it('handles an empty vector without producing invalid SQL', () => {
    expect(toVectorLiteral([])).toBe('[]');
  });
});

describe('cosine', () => {
  it('is 1 for identical vectors and -1 for opposite ones', () => {
    expect(cosine([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosine([1, 0], [-1, 0])).toBeCloseTo(-1);
  });

  it('is 0 for orthogonal vectors', () => {
    expect(cosine([1, 0], [0, 1])).toBeCloseTo(0);
  });

  it('ignores magnitude, which is the point of using it', () => {
    expect(cosine([3, 0], [0.01, 0])).toBeCloseTo(1);
  });

  it('is 0 rather than NaN against a zero vector', () => {
    // A zero vector divides by zero. Returning NaN would poison a ranking
    // silently; 0 sorts it last, which is what it deserves.
    expect(cosine([0, 0], [1, 1])).toBe(0);
  });
});

describe('the contract with the schema', () => {
  it('matches the column width', () => {
    // `vector(384)` in the migration. A mismatch is an insert error at runtime
    // and nothing catches it earlier.
    expect(EMBEDDING_DIMENSIONS).toBe(384);
  });
});
