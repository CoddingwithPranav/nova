import { describe, expect, it } from 'vitest';
import {
  contentDisposition,
  contentTypeFor,
  etagFor,
  inlineSafeForSharing,
  isFresh,
  parseRange,
} from './content-headers.js';

describe('parseRange', () => {
  it('serves the whole file when no range is asked for', () => {
    expect(parseRange(undefined, 100)).toEqual({ kind: 'full' });
  });

  it('reads a closed range inclusively, as HTTP defines it', () => {
    expect(parseRange('bytes=0-9', 100)).toEqual({ kind: 'partial', range: { start: 0, end: 9 } });
  });

  it('treats an open-ended range as running to the last byte', () => {
    expect(parseRange('bytes=90-', 100)).toEqual({
      kind: 'partial',
      range: { start: 90, end: 99 },
    });
  });

  it('reads a suffix range as the final bytes of the file', () => {
    expect(parseRange('bytes=-10', 100)).toEqual({
      kind: 'partial',
      range: { start: 90, end: 99 },
    });
  });

  it('clamps a suffix longer than the file to the whole file', () => {
    expect(parseRange('bytes=-500', 100)).toEqual({
      kind: 'partial',
      range: { start: 0, end: 99 },
    });
  });

  it('clamps an end past EOF rather than refusing the request', () => {
    expect(parseRange('bytes=50-999', 100)).toEqual({
      kind: 'partial',
      range: { start: 50, end: 99 },
    });
  });

  it('refuses a start at or past the end of the file', () => {
    expect(parseRange('bytes=100-', 100)).toEqual({ kind: 'unsatisfiable' });
    expect(parseRange('bytes=250-300', 100)).toEqual({ kind: 'unsatisfiable' });
  });

  it('refuses any range against an empty file', () => {
    expect(parseRange('bytes=0-0', 0)).toEqual({ kind: 'unsatisfiable' });
  });

  it('refuses a range whose end precedes its start', () => {
    expect(parseRange('bytes=50-10', 100)).toEqual({ kind: 'unsatisfiable' });
  });

  it('falls back to the whole file for a multi-range request', () => {
    expect(parseRange('bytes=0-9,20-29', 100)).toEqual({ kind: 'full' });
  });

  it('ignores a unit it does not serve', () => {
    expect(parseRange('items=0-9', 100)).toEqual({ kind: 'full' });
  });
});

describe('contentDisposition', () => {
  it('sends a plain name unchanged in both forms', () => {
    expect(contentDisposition('attachment', 'report.pdf')).toBe(
      `attachment; filename="report.pdf"; filename*=UTF-8''report.pdf`,
    );
  });

  it('escapes a quote so it cannot terminate the header value early', () => {
    const value = contentDisposition('attachment', 'my"file".txt');
    expect(value).toContain('filename="my_file_.txt"');
    expect(value).toContain("filename*=UTF-8''my%22file%22.txt");
  });

  it('escapes a backslash for the same reason', () => {
    expect(contentDisposition('inline', 'a\\b.txt')).toContain('filename="a_b.txt"');
  });

  it('keeps a non-ASCII name in filename* and degrades the fallback', () => {
    const value = contentDisposition('attachment', 'résumé.pdf');
    expect(value).toContain('filename="r_sum_.pdf"');
    expect(value).toContain("filename*=UTF-8''r%C3%A9sum%C3%A9.pdf");
  });

  it('percent-encodes the characters encodeURIComponent leaves alone', () => {
    expect(contentDisposition('inline', "it's (1)*.txt")).toContain(
      "filename*=UTF-8''it%27s%20%281%29%2A.txt",
    );
  });
});

describe('contentTypeFor', () => {
  it('never lets a download be served as an executable type', () => {
    expect(contentTypeFor('text/html', 'attachment')).toBe('application/octet-stream');
    expect(contentTypeFor('image/svg+xml', 'attachment')).toBe('application/octet-stream');
  });

  it('keeps the real type inline, where the preview needs it', () => {
    expect(contentTypeFor('video/mp4', 'inline')).toBe('video/mp4');
  });

  it('falls back to a generic type when none was recorded', () => {
    expect(contentTypeFor('', 'inline')).toBe('application/octet-stream');
  });
});

describe('etagFor', () => {
  it('changes when the bytes are rewritten under the same id', () => {
    const first = etagFor('abc', 100, new Date(1000));
    const second = etagFor('abc', 100, new Date(2000));
    expect(first).not.toBe(second);
  });

  it('is stable for the same file', () => {
    expect(etagFor('abc', 100, new Date(1000))).toBe(etagFor('abc', 100, new Date(1000)));
  });
});

describe('isFresh', () => {
  const etag = etagFor('abc', 100, new Date(1000));

  it('is not fresh when the client sent no tag', () => {
    expect(isFresh(undefined, etag)).toBe(false);
  });

  it('matches a tag the client already holds', () => {
    expect(isFresh(etag, etag)).toBe(true);
  });

  it('matches within a list of tags', () => {
    expect(isFresh(`"other", ${etag}`, etag)).toBe(true);
  });

  it('ignores a weak validator prefix', () => {
    expect(isFresh(`W/${etag}`, etag)).toBe(true);
  });

  it('treats a wildcard as fresh', () => {
    expect(isFresh('*', etag)).toBe(true);
  });

  it('is not fresh for an unrelated tag', () => {
    expect(isFresh('"something-else"', etag)).toBe(false);
  });
});

describe('inlineSafeForSharing', () => {
  it('lets a phone play what a phone plays', () => {
    for (const type of ['video/mp4', 'audio/wav', 'image/jpeg', 'image/png', 'VIDEO/MP4', 'audio/mpeg; charset=x']) {
      expect(inlineSafeForSharing(type)).toBe(true);
    }
  });

  it('never renders script-capable or unknown types inline to an anonymous link holder', () => {
    // The shared route has no session. `attachment` was the whole defence
    // against a stored HTML or SVG artifact running on the API's origin, and
    // the Watch link's inline switch must not remove it.
    for (const type of ['text/html', 'image/svg+xml', 'application/pdf', 'application/json', 'text/plain', 'application/octet-stream', '', 'image/svg+xml; charset=utf-8']) {
      expect(inlineSafeForSharing(type)).toBe(false);
    }
  });

  it('matches exact subtypes, not prefixes — svg starts with image/ and is script', () => {
    expect(inlineSafeForSharing('image/svg+xml')).toBe(false);
    expect(inlineSafeForSharing('image/png')).toBe(true);
  });
});
