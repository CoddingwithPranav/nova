import { describe, expect, it } from 'vitest';
import { sanitizeFilename } from './storage.js';

// The adapters themselves live in `@homelab/storage`, and are covered by the
// conformance suite there — one set of cases run against every implementation.
// What remains here is the part of the contract this package still owns.

describe('sanitizeFilename', () => {
  it('strips path separators so a rename cannot move bytes', () => {
    expect(sanitizeFilename('../../etc/passwd')).toBe('passwd');
  });

  it('replaces characters that would need escaping in a header', () => {
    expect(sanitizeFilename('my "report" (final).pdf')).toBe('my__report___final_.pdf');
  });

  it('falls back to a name rather than returning nothing', () => {
    expect(sanitizeFilename('...')).toBe('artifact');
  });

  it('keeps a name short enough to survive a filesystem', () => {
    expect(sanitizeFilename(`${'a'.repeat(300)}.txt`)).toHaveLength(200);
  });

  it('reduces a unicode name to something a header can carry', () => {
    // The readable original is kept on the row; this is only the stored form.
    expect(sanitizeFilename('отчёт 2026.pdf')).toBe('______2026.pdf');
  });
});
