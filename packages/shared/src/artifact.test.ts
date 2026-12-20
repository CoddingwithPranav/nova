import { describe, expect, it } from 'vitest';
import {
  artifactIdSchema,
  createArtifactId,
  bulkDeleteArtifactsSchema,
  extensionOf,
  listArtifactsQuerySchema,
  previewKindFor,
  renameArtifactSchema,
  type PreviewKind,
} from './artifact.js';

describe('previewKindFor', () => {
  const cases: Array<[string, string, PreviewKind]> = [
    // The MIME type says something useful.
    ['image/png', 'a.png', 'image'],
    ['image/svg+xml', 'logo.svg', 'image'],
    ['video/mp4', 'clip.mp4', 'video'],
    ['audio/mpeg', 'track.mp3', 'audio'],
    ['application/pdf', 'report.pdf', 'pdf'],
    ['text/plain', 'notes.txt', 'text'],
    ['text/csv; charset=utf-8', 'rows.csv', 'text'],
    ['application/json', 'output.json', 'text'],
    ['application/ld+json', 'graph.jsonld', 'text'],
    ['application/atom+xml', 'feed.atom', 'text'],

    // The MIME type is generic, so the extension decides.
    ['application/octet-stream', 'song.flac', 'audio'],
    ['application/octet-stream', 'song.wav', 'audio'],
    ['application/octet-stream', 'song.ogg', 'audio'],
    ['application/octet-stream', 'movie.mov', 'video'],
    ['application/octet-stream', 'movie.webm', 'video'],
    ['application/octet-stream', 'movie.avi', 'video'],
    ['application/octet-stream', 'photo.jpeg', 'image'],
    ['application/octet-stream', 'photo.webp', 'image'],
    ['application/octet-stream', 'photo.gif', 'image'],
    ['application/octet-stream', 'manual.pdf', 'pdf'],
    ['application/octet-stream', 'README.md', 'text'],
    ['application/octet-stream', 'server.log', 'text'],
    ['application/octet-stream', 'index.ts', 'text'],

    // Nothing can render these, so they get metadata and a download.
    ['application/zip', 'bundle.zip', 'none'],
    ['application/octet-stream', 'bundle.7z', 'none'],
    ['application/octet-stream', 'bundle.rar', 'none'],
    ['application/octet-stream', 'archive.tar.gz', 'none'],
    ['application/octet-stream', 'sheet.xlsx', 'none'],
    ['application/octet-stream', 'deck.pptx', 'none'],
    ['application/msword', 'letter.docx', 'none'],
    ['application/octet-stream', 'no-extension', 'none'],
  ];

  for (const [mimeType, filename, expected] of cases) {
    it(`shows ${filename} (${mimeType}) as ${expected}`, () => {
      expect(previewKindFor(mimeType, filename)).toBe(expected);
    });
  }

  it('trusts the mime type over a misleading extension', () => {
    expect(previewKindFor('image/png', 'screenshot.zip')).toBe('image');
  });

  it('falls back to the extension when the mime type is empty', () => {
    expect(previewKindFor('', 'clip.mp4')).toBe('video');
  });
});

describe('extensionOf', () => {
  it('takes the final extension of a multi-part name', () => {
    expect(extensionOf('archive.tar.gz')).toBe('gz');
  });

  it('ignores directory components', () => {
    expect(extensionOf('images/job1/out.PNG')).toBe('png');
  });

  it('returns empty for a dotfile with no extension', () => {
    expect(extensionOf('.env')).toBe('');
  });
});

describe('listArtifactsQuerySchema', () => {
  it('defaults to the newest first', () => {
    const query = listArtifactsQuerySchema.parse({});
    expect(query.sort).toBe('createdAt');
    expect(query.order).toBe('desc');
    expect(query.take).toBe(60);
  });

  it('coerces take from a string, as the query string supplies it', () => {
    expect(listArtifactsQuerySchema.parse({ take: '25' }).take).toBe(25);
  });

  it('refuses a page size that would let one request drain the table', () => {
    expect(() => listArtifactsQuerySchema.parse({ take: '5000' })).toThrow();
  });

  it('rejects a sort field that is not indexed or whitelisted', () => {
    expect(() => listArtifactsQuerySchema.parse({ sort: 'storageKey' })).toThrow();
  });
});

describe('artifactIdSchema', () => {
  it('accepts a cuid', () => {
    expect(artifactIdSchema.parse('cmt8tej720000gxm65qmqbbgk')).toBeTruthy();
  });

  it('rejects a traversal attempt rather than passing it to the database', () => {
    expect(() => artifactIdSchema.parse('../../etc/passwd')).toThrow();
  });

  it('rejects an id with a path separator', () => {
    expect(() => artifactIdSchema.parse('images/job1')).toThrow();
  });
});

describe('renameArtifactSchema', () => {
  it('rejects an empty name', () => {
    expect(() => renameArtifactSchema.parse({ filename: '' })).toThrow();
  });

  it('rejects a name longer than the storage layer will keep', () => {
    expect(() => renameArtifactSchema.parse({ filename: 'a'.repeat(201) })).toThrow();
  });
});

describe('bulkDeleteArtifactsSchema', () => {
  it('requires at least one id', () => {
    expect(() => bulkDeleteArtifactsSchema.parse({ ids: [] })).toThrow();
  });

  it('rejects a batch containing a malformed id', () => {
    expect(() =>
      bulkDeleteArtifactsSchema.parse({ ids: ['cmt8tej720000gxm65qmqbbgk', '../x'] }),
    ).toThrow();
  });
});

describe('createArtifactId', () => {
  it('mints an id the id schema accepts', () => {
    // The generator and the validator sit together precisely so this holds; an
    // id that fails here would 400 on every route that takes one.
    for (let i = 0; i < 50; i += 1) {
      expect(artifactIdSchema.safeParse(createArtifactId()).success).toBe(true);
    }
  });

  it('does not repeat itself', () => {
    const ids = new Set(Array.from({ length: 500 }, () => createArtifactId()));
    expect(ids.size).toBe(500);
  });
});
