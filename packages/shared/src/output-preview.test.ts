import { describe, expect, it } from 'vitest';
import { outputPreview } from './output-preview.js';

describe('outputPreview', () => {
  it('shows the answer a chat node returned', () => {
    expect(outputPreview({ text: 'Two of them.', model: 'gpt-5', provider: 'chatgpt' })).toBe(
      'text: Two of them.',
    );
  });

  it('reaches one level into a result to name the file that was stored', () => {
    // The whole point for a generation node: "Completed" and "Completed —
    // video: clip.mp4" are different amounts of information about whether the
    // run did what was asked.
    expect(
      outputPreview({
        success: true,
        video: { type: 'file', artifactId: 'a1', filename: 'clip.mp4', size: 400 },
        artifactId: 'a1',
        provider: 'flow',
      }),
    ).toBe('video: clip.mp4 · artifactId: a1');
  });

  it('labels a nested value once, not once per level', () => {
    // `video: filename: clip.mp4` is worse than either half alone.
    const preview = outputPreview({ file: { filename: 'lofi.mp4', artifactId: 'z9' } })!;
    expect(preview).toBe('file: lofi.mp4');
    expect(preview).not.toMatch(/filename:/);
  });

  it('says an id once, though a generation node reports it twice', () => {
    // Once inside the file reference and once beside it, which is the shape
    // every generation node in the repo returns.
    expect(outputPreview({ image: { artifactId: 'a1' }, artifactId: 'a1' })).toBe('image: a1');
  });

  it('prefers what a node produced over an id of it', () => {
    // Checked against the real tools rather than guessed: the first version of
    // this list omitted `message` and `data`, so echo and logger both fell
    // through to naming their keys with the value one field away.
    expect(outputPreview({ steps: 1, message: 'hello', artifactId: 'a1' })).toMatch(
      /^message: hello/,
    );
    expect(outputPreview({ data: 'hello', bytes: 5, artifactId: null })).toMatch(/^data: hello/);
  });

  it('counts an array rather than rendering it', () => {
    // Ten search results inline is a wall of text that says less than a count.
    expect(outputPreview([1, 2, 3])).toBe('3 items');
    expect(outputPreview({ text: '', sources: [1, 2] })).toBe('text, sources');
  });

  it('collapses newlines, so one event stays one line in the log', () => {
    expect(outputPreview('first\n\nsecond')).toBe('first second');
  });

  it('truncates, and says that it did', () => {
    const preview = outputPreview('x'.repeat(500))!;
    expect(preview).toHaveLength(180);
    expect(preview.endsWith('…')).toBe(true);
  });

  it('names the keys when it recognises nothing, because a shape is still news', () => {
    // What a binding is about to be written against.
    expect(outputPreview({ alpha: 1, beta: 2 })).toBe('alpha, beta');
  });

  it('is null when there is genuinely nothing to say', () => {
    // The caller appends nothing rather than writing "Completed — ".
    expect(outputPreview(null)).toBeNull();
    expect(outputPreview(undefined)).toBeNull();
    expect(outputPreview({})).toBeNull();
    expect(outputPreview('   ')).toBeNull();
  });

  it('reports false and zero rather than treating them as absent', () => {
    // `success: false` is the single most important thing a preview can say.
    expect(outputPreview({ text: 0 })).toBe('text: 0');
    expect(outputPreview(false)).toBe('false');
  });
});
