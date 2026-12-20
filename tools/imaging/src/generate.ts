import { z } from 'zod';
import { defineTool, ToolPermanentError, ToolTransientError, ui } from '@homelab/tool-sdk';
import { isTransientStatus, rateLimitWait, toolResult } from '@homelab/shared';
import { fileOutput, fileOutputSchema } from './common.js';

/**
 * Text → image through Pollinations' anonymous endpoint: free, no key, no
 * account.
 *
 * In the browser this endpoint refuses any request carrying an `Origin`
 * (403 "Missing Turnstile token") or a `Referer` (500), so vectorize-studio
 * could only *show* the picture. From the worker neither header is sent and
 * the bytes come back like any other GET (checked 2026-09-26: 200, JPEG, 0.7 s).
 *
 * The anonymous tier serves one model (`sana`), roughly one image per 15 s,
 * and stamps a small "pollinations.ai" mark. A 429 goes back to the scheduler
 * with the wait rather than being slept through.
 */

export const POLLINATIONS_BASE = 'https://image.pollinations.ai/prompt/';

export const ASPECT_PIXELS = {
  '1:1': [1024, 1024],
  '16:9': [1344, 768],
  '9:16': [768, 1344],
  '4:3': [1152, 864],
  '3:4': [864, 1152],
} as const satisfies Record<string, readonly [number, number]>;

type Aspect = keyof typeof ASPECT_PIXELS;
const ASPECTS = Object.keys(ASPECT_PIXELS) as [Aspect, ...Aspect[]];

/** The anonymous image URL. Pure. */
export function pollinationsUrl(prompt: string, options: { aspect: Aspect; seed: number; model: string }): string {
  const [width, height] = ASPECT_PIXELS[options.aspect];
  const query = new URLSearchParams({
    width: String(width),
    height: String(height),
    seed: String(options.seed),
    model: options.model,
    nologo: 'true',
  });
  return `${POLLINATIONS_BASE}${encodeURIComponent(prompt)}?${query}`;
}

const inputSchema = z.object({
  prompt: ui(z.string().min(1).max(1500).describe('What the picture shows'), { control: 'textarea' }),

  aspect: ui(z.enum(ASPECTS).default('1:1').describe('Shape of the picture'), {
    control: 'select',
    options: [
      { value: '1:1', label: 'Square 1:1' },
      { value: '16:9', label: 'Landscape 16:9' },
      { value: '9:16', label: 'Portrait 9:16' },
      { value: '4:3', label: 'Photo 4:3' },
      { value: '3:4', label: 'Photo 3:4' },
    ],
  }),

  seed: z
    .number()
    .int()
    .min(0)
    .max(2_147_483_647)
    .optional()
    .describe('The same seed and prompt give the same picture. Random when empty.'),

  model: ui(z.enum(['sana']).default('sana').describe('The anonymous tier serves one model'), { control: 'select' }),
});

const outputSchema = z.object({
  file: fileOutputSchema,
  width: z.number(),
  height: z.number(),
  seed: z.number(),
  model: z.string(),
});

export const generateImageTool = defineTool({
  id: 'image.generate',
  name: 'Generate Image (Pollinations)',
  version: '1.0.0',
  description: 'Text to image, free and without an account, through Pollinations — about one picture every 15 seconds.',
  category: 'image',
  inputSchema,
  outputSchema,

  timeoutMs: 3 * 60_000,
  // Spaced past the anonymous tier's ~15 s between requests.
  retry: { attempts: 3, backoffMs: 16_000 },
  idempotent: true,
  // One at a time: the anonymous tier is per IP, so a second concurrent
  // request only earns both a 429.
  resources: { concurrency: 1 },
  node: { icon: 'Sparkles', label: 'Generate Image' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const started = Date.now();
    const seed = input.seed ?? Math.floor(Math.random() * 1_000_000_000);
    const [width, height] = ASPECT_PIXELS[input.aspect];

    await ctx.reportProgress(10, 'Asking Pollinations');
    const response = await ctx.http.request(pollinationsUrl(input.prompt.trim(), { aspect: input.aspect, seed, model: input.model }), {
      method: 'GET',
      headers: { accept: 'image/*' },
      signal: ctx.signal,
      timeoutMs: 150_000,
      maxResponseBytes: 32 * 1024 * 1024,
    });

    const bytes = response.body ?? Buffer.alloc(0);
    const mimeType = (response.headers['content-type'] ?? '').split(';')[0]!.trim();
    if (response.status !== 200) {
      const stated = bytes.toString('utf8').slice(0, 300);
      if (response.status === 429) {
        const wait = rateLimitWait({ attempt: 1, headers: response.headers });
        throw new ToolTransientError(`Pollinations is rate limiting — about one image per 15 s`, undefined, {
          retryAfterMs: Math.max(wait.waitMs, 15_000),
        });
      }
      if (isTransientStatus(response.status)) throw new ToolTransientError(`Pollinations answered ${response.status}`);
      throw new ToolPermanentError(`Pollinations refused the prompt (${response.status}): ${stated}`, undefined, {
        remediation: 'Reword the prompt.',
      });
    }
    if (!mimeType.startsWith('image/') || bytes.length === 0) {
      throw new ToolTransientError(`Pollinations answered with ${mimeType || 'nothing'} rather than an image`);
    }

    await ctx.reportProgress(85, 'Storing the image');
    const extension = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'jpg';
    const stored = await ctx.saveArtifact(bytes, {
      filename: `pollinations-${seed}.${extension}`,
      kind: 'IMAGE',
      mimeType,
      metadata: { provider: 'pollinations', model: input.model, seed: String(seed), prompt: input.prompt.slice(0, 500) },
    });

    await ctx.reportProgress(100, 'Done');
    return toolResult(
      { file: fileOutput(stored), width, height, seed, model: input.model },
      {
        metadata: { provider: 'pollinations', aspect: input.aspect },
        metrics: { durationMs: Date.now() - started, bytes: stored.bytes },
      },
    );
  },
});
