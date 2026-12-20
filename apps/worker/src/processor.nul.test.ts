import { describe, expect, it } from 'vitest';
import { withoutNulChars } from './processor.js';

describe('withoutNulChars', () => {
  it('strips NUL from every string in a value, and leaves the rest alone', () => {
    const out = withoutNulChars({ caption: 'Tiny\u0000 feast', posts: [{ title: 'a\u0000b', views: 3 }], ok: true, none: null });
    expect(out).toEqual({ caption: 'Tiny feast', posts: [{ title: 'ab', views: 3 }], ok: true, none: null });
    expect(JSON.stringify(out)).not.toContain('\\u0000');
  });
});
