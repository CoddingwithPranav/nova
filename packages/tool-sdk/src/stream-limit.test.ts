import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { ArtifactTooLargeError, limitBytes } from './stream-limit.js';
import { isRetryable } from './tool.js';

async function collect(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

describe('limitBytes', () => {
  it('passes a stream through untouched when it fits', async () => {
    const source = Readable.from([Buffer.from('one '), Buffer.from('two')]);
    expect((await collect(limitBytes(source, 100))).toString()).toBe('one two');
  });

  it('allows a stream that lands exactly on the limit', async () => {
    // Off-by-one here would reject every artifact written at its declared size.
    const source = Readable.from([Buffer.from('12345')]);
    expect((await collect(limitBytes(source, 5))).toString()).toBe('12345');
  });

  it('rejects a stream one byte over the limit', async () => {
    const source = Readable.from([Buffer.from('123456')]);
    await expect(collect(limitBytes(source, 5))).rejects.toThrow(ArtifactTooLargeError);
  });

  it('stops on the chunk that crosses the limit, not at the end', async () => {
    // The point of counting in the pipeline: a runaway response must be cut
    // off mid-transfer, not measured after it has all arrived.
    const seen: number[] = [];
    async function* endless() {
      for (let i = 0; i < 1000; i += 1) {
        seen.push(i);
        yield Buffer.alloc(1024);
      }
    }

    await expect(collect(limitBytes(Readable.from(endless()), 4096))).rejects.toThrow(
      ArtifactTooLargeError,
    );
    expect(seen.length).toBeLessThan(20);
  });

  it('destroys the source so the upstream transfer actually stops', async () => {
    const source = Readable.from([Buffer.alloc(10), Buffer.alloc(10)]);
    await expect(collect(limitBytes(source, 5))).rejects.toThrow();
    expect(source.destroyed).toBe(true);
  });

  it('names the file in the message, so the log says which artifact', async () => {
    const source = Readable.from([Buffer.alloc(10)]);
    await expect(collect(limitBytes(source, 5, 'screenshot.png'))).rejects.toThrow(
      /screenshot\.png/,
    );
  });

  it('forwards an error from the source rather than hanging', async () => {
    const source = new Readable({
      read() {
        this.destroy(new Error('upstream reset'));
      },
    });
    await expect(collect(limitBytes(source, 100))).rejects.toThrow('upstream reset');
  });

  it('refuses a nonsensical limit up front', () => {
    const source = Readable.from([Buffer.alloc(1)]);
    expect(() => limitBytes(source, 0)).toThrow();
    expect(() => limitBytes(source, -1)).toThrow();
    expect(() => limitBytes(source, Number.NaN)).toThrow();
  });
});

describe('an oversized artifact is a permanent failure', () => {
  it('is never retried, however idempotent the tool claims to be', () => {
    // The default for an unknown error is to retry when idempotent, so this
    // has to be named explicitly or a 5 GB response is fetched three times.
    const error = new ArtifactTooLargeError(1024, 'big.bin');
    expect(isRetryable(error, { idempotent: true })).toBe(false);
    expect(isRetryable(error, { idempotent: false })).toBe(false);
  });
});
