import { describe, expect, it } from 'vitest';
import { Readable } from 'node:stream';
import {
  DEFAULT_UPLOAD_LIMIT,
  dispositionFor,
  formatBytes,
  rendersInline,
  splitForMessage,
} from './attachments.js';
import type { ApprovalFile } from './provider.js';

const file = (bytes: number, withPreview: boolean): ApprovalFile => ({
  artifactId: 'a1',
  filename: 'clip.mp4',
  mimeType: 'video/mp4',
  bytes,
  open: async () => Readable.from([]),
  ...(withPreview
    ? { preview: async () => ({ filename: 'preview.mp4', stream: Readable.from([]) }) }
    : {}),
});

describe('dispositionFor', () => {
  it('sends a file that fits', () => {
    expect(dispositionFor(file(1024, false), DEFAULT_UPLOAD_LIMIT)).toEqual({ kind: 'attach' });
  });

  it('previews an oversized file rather than failing the workflow', () => {
    // The normal case for this pipeline: a 20-minute lofi MP4 is 60–100 MB
    // against a 10 MB limit. Failing here would discard everything upstream.
    const result = dispositionFor(file(80 * 1024 * 1024, true), DEFAULT_UPLOAD_LIMIT);
    expect(result.kind).toBe('preview');
    expect(result.kind === 'preview' && result.reason).toContain('80 MB');
    expect(result.kind === 'preview' && result.reason).toContain('10 MB');
  });

  it('describes one it cannot shrink', () => {
    // A PDF or a JSON blob has no smaller form. Naming it beats sending
    // nothing and beats failing.
    expect(dispositionFor(file(80 * 1024 * 1024, false), DEFAULT_UPLOAD_LIMIT).kind).toBe(
      'describe',
    );
  });

  it('treats exactly the limit as sendable', () => {
    expect(dispositionFor(file(DEFAULT_UPLOAD_LIMIT, true), DEFAULT_UPLOAD_LIMIT).kind).toBe(
      'attach',
    );
  });

  it('uses a boosted server’s larger limit', () => {
    // The limit belongs to the server, not the API; generating a preview
    // nobody needed would be a worse review for no reason.
    expect(dispositionFor(file(30 * 1024 * 1024, true), 50 * 1024 * 1024).kind).toBe('attach');
  });
});

describe('rendersInline', () => {
  it('knows what a reviewer can judge without downloading', () => {
    expect(rendersInline('image/png')).toBe(true);
    expect(rendersInline('video/mp4')).toBe(true);
    expect(rendersInline('audio/wav')).toBe(true);
    expect(rendersInline('application/pdf')).toBe(false);
  });
});

describe('splitForMessage', () => {
  it('keeps within Discord’s ten, and reports what it dropped', () => {
    const { send, omitted } = splitForMessage(Array.from({ length: 13 }, (_, i) => i));
    expect(send).toHaveLength(10);
    expect(omitted).toBe(3);
  });

  it('leaves a normal message alone', () => {
    expect(splitForMessage([1, 2]).omitted).toBe(0);
  });
});

describe('formatBytes', () => {
  it('reads the way a person writes a size', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(10 * 1024 * 1024)).toBe('10 MB');
    expect(formatBytes(1536 * 1024)).toBe('1.5 MB');
  });
});
