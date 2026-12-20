import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { ToolPermanentError, type ToolContext } from '@homelab/tool-sdk';
import type { EmailProvider } from '@homelab/email-providers';
import { parseFileReferences, resolveAttachments } from './attachments.js';

describe('parseFileReferences', () => {
  it('accepts a full file reference from an upstream node', () => {
    expect(
      parseFileReferences({
        type: 'file',
        artifactId: 'art_1',
        filename: 'report.pdf',
        mimeType: 'application/pdf',
      }),
    ).toEqual([{ artifactId: 'art_1', filename: 'report.pdf', mimeType: 'application/pdf' }]);
  });

  it('accepts a bare id string', () => {
    // Someone binding to `file.artifactId` rather than `file` should not be
    // told the node is broken.
    expect(parseFileReferences('art_1')).toEqual([{ artifactId: 'art_1' }]);
  });

  it('accepts an array of either shape', () => {
    expect(parseFileReferences(['art_1', { artifactId: 'art_2' }])).toEqual([
      { artifactId: 'art_1' },
      { artifactId: 'art_2' },
    ]);
  });

  it('accepts `id` as well as `artifactId`', () => {
    expect(parseFileReferences({ id: 'art_1' })).toEqual([{ artifactId: 'art_1' }]);
  });

  it('is empty for nothing, and drops entries with no id', () => {
    expect(parseFileReferences(undefined)).toEqual([]);
    expect(parseFileReferences(null)).toEqual([]);
    expect(parseFileReferences('')).toEqual([]);
    expect(parseFileReferences([{ filename: 'orphan.pdf' }, 42, null])).toEqual([]);
  });
});

function ctxWith(artifacts: Record<string, { bytes: number; filename?: string }>) {
  return {
    readArtifact: vi.fn(async (id: string) => {
      const found = artifacts[id];
      if (!found) throw new Error(`no artifact ${id}`);
      return {
        id,
        filename: found.filename ?? 'file.bin',
        mimeType: 'application/pdf',
        bytes: found.bytes,
        kind: 'OTHER' as const,
        stream: Readable.from([Buffer.alloc(Math.min(found.bytes, 1024))]),
      };
    }),
  } as unknown as ToolContext;
}

const streaming: EmailProvider = {
  id: 'smtp',
  label: 'SMTP',
  buffersAttachments: false,
  maxAttachmentBytes: 25 * 1024 * 1024,
  send: vi.fn(),
};

const buffering: EmailProvider = {
  id: 'api',
  label: 'API provider',
  buffersAttachments: true,
  maxAttachmentBytes: 10 * 1024 * 1024,
  send: vi.fn(),
};

describe('resolveAttachments', () => {
  it('hands a streaming provider the stream, unread', async () => {
    // The whole point: bytes go from the bucket to the socket without ever
    // being held, so an attachment may be larger than the worker's heap.
    const ctx = ctxWith({ art_1: { bytes: 1024, filename: 'report.pdf' } });
    const [attachment] = await resolveAttachments([{ artifactId: 'art_1' }], streaming, ctx);

    expect(attachment?.content).toBeInstanceOf(Readable);
    expect(attachment?.filename).toBe('report.pdf');
    expect(attachment?.contentType).toBe('application/pdf');
  });

  it('buffers for a provider that must base64-encode', async () => {
    const ctx = ctxWith({ art_1: { bytes: 512 } });
    const [attachment] = await resolveAttachments([{ artifactId: 'art_1' }], buffering, ctx);
    expect(Buffer.isBuffer(attachment?.content)).toBe(true);
  });

  it('prefers a filename from the reference over the stored one', async () => {
    const ctx = ctxWith({ art_1: { bytes: 10, filename: 'stored.bin' } });
    const [attachment] = await resolveAttachments(
      [{ artifactId: 'art_1', filename: 'nicer-name.pdf' }],
      streaming,
      ctx,
    );
    expect(attachment?.filename).toBe('nicer-name.pdf');
  });

  it('refuses a single file over the provider ceiling', async () => {
    const ctx = ctxWith({ art_1: { bytes: 20 * 1024 * 1024, filename: 'huge.pdf' } });
    await expect(
      resolveAttachments([{ artifactId: 'art_1' }], buffering, ctx),
    ).rejects.toThrow(ToolPermanentError);
    await expect(
      resolveAttachments([{ artifactId: 'art_1' }], buffering, ctx),
    ).rejects.toThrow(/20\.0 MB/);
  });

  it('suggests the streaming node when a buffering one is too small', async () => {
    // Actionable advice, rather than a limit with no way past it.
    const ctx = ctxWith({ art_1: { bytes: 20 * 1024 * 1024 } });
    await expect(resolveAttachments([{ artifactId: 'art_1' }], buffering, ctx)).rejects.toMatchObject(
      { remediation: expect.stringContaining('SMTP') },
    );
  });

  it('refuses a set that is individually fine but too big together', async () => {
    const ctx = ctxWith({
      a: { bytes: 6 * 1024 * 1024 },
      b: { bytes: 6 * 1024 * 1024 },
    });
    await expect(
      resolveAttachments([{ artifactId: 'a' }, { artifactId: 'b' }], buffering, ctx),
    ).rejects.toThrow(/total/);
  });

  it('allows a set that fits', async () => {
    const ctx = ctxWith({ a: { bytes: 1024 }, b: { bytes: 2048 } });
    expect(
      await resolveAttachments([{ artifactId: 'a' }, { artifactId: 'b' }], buffering, ctx),
    ).toHaveLength(2);
  });

  it('resolves nothing for no references, without touching storage', async () => {
    const ctx = ctxWith({});
    expect(await resolveAttachments([], streaming, ctx)).toEqual([]);
    expect(ctx.readArtifact).not.toHaveBeenCalled();
  });
});
