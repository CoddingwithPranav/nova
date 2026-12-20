import { describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import type { ToolContext } from '@homelab/tool-sdk';
import { musicTrendingTool } from './music-trending.js';

/**
 * The failure of 2026-09-15: Apple's chart did not answer from the server for
 * about a minute, and one 20-second read with a 13-second retry made that a
 * failed job. The read is tried twice inside the tool now, and the tool's own
 * retries are a minute apart.
 */
function ctxWith(http: ToolContext['http']): ToolContext {
  return {
    jobId: 'j',
    logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
    http,
    signal: new AbortController().signal,
    workflowRunId: null,
    nodeId: null,
    credentials: { get: vi.fn(async () => ({})) },
    checkpoint: { previous: null, save: vi.fn(), clear: vi.fn() },
    memory: { recent: vi.fn(async () => []), append: vi.fn() },
    performance: { posts: vi.fn(async () => []), account: vi.fn(async () => ({ followersNow: null, followersHistory: [], monetized: null, estimatedRevenueMicros: null })) },
    reportProgress: vi.fn(),
    saveArtifact: vi.fn(async (data, options) => {
      let bytes = 0;
      for await (const chunk of data as Readable) bytes += (chunk as Buffer).length;
      return { id: 'art', filename: options.filename, kind: options.kind, mimeType: options.mimeType, bytes };
    }),
    readArtifact: vi.fn(),
    shareArtifact: vi.fn(async () => null),
    storage: {} as ToolContext['storage'],
  } as unknown as ToolContext;
}

const json = (value: unknown) => ({ status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' }, url: '', redirects: [], durationMs: 1, body: Buffer.from(JSON.stringify(value)) });

describe('music.trending', () => {
  it('reads the chart again when the first read times out, and stores a preview', async () => {
    vi.useFakeTimers();
    let chartCalls = 0;
    const http = {
      request: vi.fn(async (url: string, options?: { stream?: boolean }) => {
        if (url.includes('rss.marketingtools.apple.com')) {
          chartCalls += 1;
          if (chartCalls === 1) throw new Error('The operation was aborted due to timeout');
          return json({ feed: { results: [{ artistName: 'Karan Aujla', id: '1', name: 'On Top', url: 'https://music.apple.com/in/on-top' }] } });
        }
        if (url.includes('itunes.apple.com/lookup')) return json({ results: [{ previewUrl: 'https://audio-ssl.itunes.apple.com/p.m4a' }] });
        if (url.includes('audio-ssl') && options?.stream) return { status: 200, statusText: 'OK', headers: {}, url, redirects: [], durationMs: 1, stream: Readable.from([Buffer.alloc(10)]) };
        throw new Error(`unexpected ${url}`);
      }),
    } as unknown as ToolContext['http'];

    const run = musicTrendingTool.execute({ storefront: 'in', limit: 1, savePreviews: true, askAiMode: false, language: 'Hindi' }, ctxWith(http));
    await vi.advanceTimersByTimeAsync(5_000);
    const result = (await run) as { output: { tracks: Array<{ title: string; namedBy: string; preview: { size: number } | null }>; sourcesRead: string[] } };
    vi.useRealTimers();

    expect(chartCalls).toBe(2);
    expect(result.output.tracks).toEqual([expect.objectContaining({ title: 'On Top', namedBy: 'apple-chart', preview: expect.objectContaining({ size: 10 }) })]);
    expect(result.output.sourcesRead).toEqual(['apple-chart']);
  });

  it('is patient with a stalled CDN: three attempts a minute apart', () => {
    expect(musicTrendingTool.retry).toEqual({ attempts: 3, backoffMs: 60_000 });
  });
});
