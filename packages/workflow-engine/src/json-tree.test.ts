import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LIMITS,
  describePath,
  fingerprint,
  isWildcardPath,
  normalizePath,
  pathsOf,
  summarizeValue,
} from './json-tree.js';
import { readPath, outputPaths } from './resolve.js';
import { hasOutputPath } from './graph.js';

/**
 * The shape from the brief: deeply nested, with the useful value inside an
 * array. This is the case the schema-derived picker could not reach.
 */
const deep = {
  data: {
    result: {
      response: {
        generated: {
          files: [
            { url: 'https://example.test/a.png', metadata: { mimeType: 'image/png' } },
            { url: 'https://example.test/b.png', metadata: { mimeType: 'image/png' } },
          ],
        },
      },
    },
  },
};

describe('the nesting the picker used to stop at', () => {
  it('offers the path all the way to a URL inside an array', () => {
    const paths = pathsOf(summarizeValue(deep));
    expect(paths).toContain('data.result.response.generated.files.0.url');
    expect(paths).toContain('data.result.response.generated.files.0.metadata.mimeType');
  });

  it('resolves that path against the real value', () => {
    expect(readPath(deep, 'data.result.response.generated.files.0.url')).toBe(
      'https://example.test/a.png',
    );
  });

  it('accepts the bracket form a person would type', () => {
    expect(readPath(deep, 'data.result.response.generated.files[0].url')).toBe(
      'https://example.test/a.png',
    );
    expect(readPath(deep, '$.data.result.response.generated.files[1].url')).toBe(
      'https://example.test/b.png',
    );
  });

  it('validates that path instead of rejecting the index', () => {
    // The old hasOutputPath looked `0` up in `properties`, found nothing, and
    // called a perfectly resolvable path invalid.
    const schema = {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          items: { type: 'object', properties: { url: { type: 'string' } } },
        },
      },
    };
    expect(hasOutputPath(schema, 'files.0.url')).toBe(true);
    expect(hasOutputPath(schema, 'files[0].url')).toBe(true);
    expect(hasOutputPath(schema, 'files.0.nope')).toBe(false);
  });

  it('offers array paths from a schema too, for a node that has not run', () => {
    const schema = {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          items: { type: 'object', properties: { url: { type: 'string' } } },
        },
      },
    };
    expect(outputPaths(schema)).toContain('files.0.url');
  });
});

describe('arrays', () => {
  it('numbers each element so it can be picked', () => {
    const tree = summarizeValue({ users: [{ name: 'a' }, { name: 'b' }] });
    expect(pathsOf(tree)).toEqual(expect.arrayContaining(['users.0.name', 'users.1.name']));
  });

  it('reports the real length even when it keeps fewer', () => {
    const tree = summarizeValue({ items: Array.from({ length: 100 }, (_, i) => i) });
    const items = tree.children![0]!;
    expect(items.childCount).toBe(100);
    expect(items.children).toHaveLength(DEFAULT_LIMITS.maxArrayItems);
    // Marked, so nobody picks [19] believing it is the last one.
    expect(items.truncated).toBe(true);
  });

  it('does not break when the output is an array at the root', () => {
    const tree = summarizeValue([{ id: 1 }, { id: 2 }]);
    expect(tree.kind).toBe('array');
    expect(pathsOf(tree)).toContain('0.id');
    expect(readPath([{ id: 1 }, { id: 2 }], '1.id')).toBe(2);
  });

  it('fans out with an explicit wildcard', () => {
    expect(readPath(deep, 'data.result.response.generated.files.*.url')).toEqual([
      'https://example.test/a.png',
      'https://example.test/b.png',
    ]);
    expect(readPath(deep, 'data.result.response.generated.files[*].url')).toHaveLength(2);
  });

  it('drops elements a wildcard cannot resolve rather than emitting holes', () => {
    const mixed = { rows: [{ id: 1 }, { other: 2 }, { id: 3 }] };
    expect(readPath(mixed, 'rows.*.id')).toEqual([1, 3]);
  });

  it('refuses a wildcard over something that is not an array', () => {
    expect(readPath({ a: { b: 1 } }, 'a.*.b')).toBeUndefined();
  });

  it('says which paths are wildcards, so a caller can require an array field', () => {
    expect(isWildcardPath('files[*].url')).toBe(true);
    expect(isWildcardPath('files[0].url')).toBe(false);
  });
});

describe('keeping the sample small and safe', () => {
  it('never carries a data URI, only names it', () => {
    const tree = summarizeValue({ image: `data:image/png;base64,${'A'.repeat(5000)}` });
    const node = tree.children![0]!;
    expect(node.preview).toContain('[image/png data]');
    expect(node.preview.length).toBeLessThan(60);
  });

  it('does not mislabel a long run of text as binary', () => {
    // Guessing at base64 by character shape mislabelled prose, so it was
    // removed: truncation is what keeps the sample small, and it applies to
    // every string regardless.
    const prose = 'the quick brown fox jumps over the lazy dog '.repeat(30);
    expect(summarizeValue({ text: prose }).children![0]!.preview).not.toContain('binary');
  });

  it('leaves an ordinary id readable', () => {
    // Short base64-shaped strings are ids and hashes, not payloads.
    const tree = summarizeValue({ id: 'clx7a9f0000abcdef' });
    expect(tree.children![0]!.preview).toBe('clx7a9f0000abcdef');
  });

  it('truncates a long string but keeps the start', () => {
    const tree = summarizeValue({ text: 'x'.repeat(1000) });
    const preview = tree.children![0]!.preview;
    expect(preview.endsWith('…')).toBe(true);
    expect(preview.length).toBeLessThanOrEqual(DEFAULT_LIMITS.maxStringLength + 1);
  });

  it('stops at the depth limit rather than walking forever', () => {
    // A self-referential value would otherwise never terminate.
    const cyclic: Record<string, unknown> = { name: 'root' };
    cyclic['self'] = cyclic;
    expect(() => summarizeValue(cyclic)).not.toThrow();
  });

  it('marks an artifact reference, which is what people are usually after', () => {
    const tree = summarizeValue({
      file: { type: 'file', artifactId: 'a1', filename: 'x.png', mimeType: 'image/png' },
    });
    expect(tree.children![0]!.fileRef).toBe(true);
  });
});

describe('fingerprint', () => {
  it('is stable when only the values change', () => {
    // A prompt differing between runs is not a structural change and must not
    // warn every time.
    expect(fingerprint({ a: 'one', n: 1 })).toBe(fingerprint({ a: 'two', n: 2 }));
  });

  it('is stable when keys are ordered differently', () => {
    expect(fingerprint({ a: 1, b: 2 })).toBe(fingerprint({ b: 2, a: 1 }));
  });

  it('is stable when an array gets longer', () => {
    expect(fingerprint({ xs: [{ a: 1 }] })).toBe(fingerprint({ xs: [{ a: 1 }, { a: 2 }] }));
  });

  it('changes when a key disappears', () => {
    expect(fingerprint({ a: 1, b: 2 })).not.toBe(fingerprint({ a: 1 }));
  });

  it('changes when a type changes', () => {
    expect(fingerprint({ a: 1 })).not.toBe(fingerprint({ a: 'one' }));
  });
});

describe('normalizePath', () => {
  it('canonicalises every form to the one readPath walks', () => {
    expect(normalizePath('files[0].url')).toBe('files.0.url');
    expect(normalizePath('$.data.files[2]')).toBe('data.files.2');
    expect(normalizePath('items[*].id')).toBe('items.*.id');
    expect(normalizePath('a..b')).toBe('a.b');
    expect(normalizePath('.a.b.')).toBe('a.b');
  });

  it('leaves an already-canonical path alone', () => {
    expect(normalizePath('data.result.0.url')).toBe('data.result.0.url');
  });
});

describe('describePath', () => {
  it('reads the way the inspector shows a binding', () => {
    expect(describePath('data.result.prompt')).toBe('data → result → prompt');
    expect(describePath('files.0.url')).toBe('files → [0] → url');
  });
});
