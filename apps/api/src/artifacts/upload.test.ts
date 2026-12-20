import { describe, expect, it } from 'vitest';
import { artifactKindFor } from '@homelab/shared';
import { uploadMimeType } from './upload.js';

describe('uploadMimeType', () => {
  it('keeps a type the browser actually knows', () => {
    expect(uploadMimeType('image/png', 'a.png')).toBe('image/png');
    expect(uploadMimeType('video/mp4; codecs=avc1', 'clip.mp4')).toBe('video/mp4');
  });

  it('falls back to the extension when the browser says octet-stream', () => {
    // Chrome sends this for .webp on some platforms; recorded verbatim it
    // would make the file unpreviewable forever.
    expect(uploadMimeType('application/octet-stream', 'photo.webp')).toBe('image/webp');
    expect(uploadMimeType('', 'take.mov')).toBe('video/quicktime');
  });

  it('gives up honestly on an unknown extension', () => {
    expect(uploadMimeType('application/octet-stream', 'archive.xyz')).toBe(
      'application/octet-stream',
    );
  });
});

describe('artifactKindFor', () => {
  it('classifies by MIME type first', () => {
    expect(artifactKindFor('image/png', 'x.bin')).toBe('IMAGE');
    expect(artifactKindFor('video/mp4', 'x.bin')).toBe('VIDEO');
    expect(artifactKindFor('audio/mpeg', 'x.bin')).toBe('AUDIO');
    expect(artifactKindFor('application/json', 'x.bin')).toBe('JSON');
    expect(artifactKindFor('text/plain', 'x.bin')).toBe('TEXT');
  });

  it('falls back to the extension when the type is generic', () => {
    expect(artifactKindFor('application/octet-stream', 'clip.mp4')).toBe('VIDEO');
    expect(artifactKindFor('application/octet-stream', 'notes.md')).toBe('TEXT');
    expect(artifactKindFor('application/octet-stream', 'data.json')).toBe('JSON');
  });

  it('is OTHER for a file nothing recognises', () => {
    expect(artifactKindFor('application/zip', 'bundle.zip')).toBe('OTHER');
    expect(artifactKindFor('application/pdf', 'paper.pdf')).toBe('OTHER');
  });
});
