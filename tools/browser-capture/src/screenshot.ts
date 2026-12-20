import { z } from 'zod';
import { defineTool, ToolPermanentError, ui } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import { findExecutable, withPage } from '@homelab/browser';
import { checkUrlAllowed } from './url-policy.js';
import { loadPage } from './capture.js';

/**
 * Screenshot a web page.
 *
 * The browser is shared and lazily launched (`@homelab/browser`), and the node
 * declares the memory it needs so admission rations it like any other job — a
 * screenshot competing with a GPU task for RAM is exactly what the resource
 * scheduler exists to arbitrate.
 *
 * The image is streamed into object storage rather than returned, so a
 * full-page capture of a long article never sits in the worker's heap.
 */

const inputSchema = z.object({
  url: ui(z.string().min(1).max(2048).describe('The page to capture'), {
    control: 'url',
    placeholder: 'https://example.com',
  }),

  viewportWidth: z.number().int().min(200).max(3840).default(1280).describe('Viewport width'),
  viewportHeight: z.number().int().min(200).max(2160).default(800).describe('Viewport height'),

  fullPage: z
    .boolean()
    .default(false)
    .describe('Capture the whole scrollable page, not just the viewport'),

  format: ui(z.enum(['png', 'jpeg']).default('png').describe('Image format'), {
    control: 'select',
  }),
  quality: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(85)
    .describe('JPEG quality. Ignored for PNG.'),

  deviceScaleFactor: z
    .number()
    .min(1)
    .max(3)
    .default(1)
    .describe('Pixel density. 2 gives a retina-resolution image.'),

  waitUntil: ui(
    z
      .enum(['load', 'domcontentloaded', 'networkidle'])
      .default('networkidle')
      .describe('How finished the page must be'),
    { control: 'select' },
  ),
  waitForSelector: z
    .string()
    .max(200)
    .optional()
    .describe('Wait for this CSS selector before capturing'),
  settleMs: ui(
    z.number().int().min(0).max(30_000).default(0).describe('Extra wait after loading'),
    { control: 'duration', unit: 's' },
  ),
  hideSelectors: z
    .string()
    .max(500)
    .default('')
    .describe('CSS selectors to hide, comma separated — cookie banners and the like'),

  timeoutMs: ui(
    z.number().int().min(5000).max(120_000).default(30_000).describe('Page load budget'),
    { control: 'duration', unit: 's' },
  ),
});

const outputSchema = z.object({
  file: z.object({
    type: z.literal('file'),
    artifactId: z.string(),
    filename: z.string(),
    mimeType: z.string(),
    size: z.number(),
    previewable: z.boolean(),
  }),
  width: z.number(),
  height: z.number(),
  url: z.string(),
  title: z.string(),
  status: z.number(),
});

export const screenshotTool = defineTool({
  id: 'browser.screenshot',
  name: 'Screenshot',
  version: '1.0.0',
  description: 'Capture a web page as an image.',
  category: 'browser',
  inputSchema,
  outputSchema,

  /**
   * A Chromium page is the most memory-hungry thing this lab runs that is not
   * a model. Declaring it means the scheduler will not admit five screenshots
   * at once on a machine that can hold two.
   */
  resources: { memoryMb: 700, cpuCores: 1 },
  timeoutMs: 150_000,
  retry: { attempts: 2, backoffMs: 3000 },
  idempotent: true,
  node: { icon: 'Camera', brand: 'chromium' },

  async healthCheck() {
    const executable = findExecutable();
    return executable
      ? {
          status: 'HEALTHY' as const,
          message: `Using ${executable}`,
          checkedAt: new Date().toISOString(),
        }
      : {
          // Unavailable rather than an exception: a lab with no browser should
          // see one unhealthy tool, not a crashing health sweep.
          status: 'UNAVAILABLE' as const,
          message: 'No Chromium found. Install one or set BROWSER_EXECUTABLE_PATH.',
          checkedAt: new Date().toISOString(),
        };
  },

  async execute(input, ctx) {
    // The same policy the HTTP node is held to. A browser pointed at
    // 169.254.169.254 renders the metadata endpoint into a PNG, which is a
    // slower but entirely effective way to exfiltrate it.
    checkUrlAllowed(input.url);

    const hidden = input.hideSelectors
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);

    return withPage(
      {
        viewportWidth: input.viewportWidth,
        viewportHeight: input.viewportHeight,
        deviceScaleFactor: input.deviceScaleFactor,
      },
      async (page) => {
        ctx.logger.info('Capturing', { url: input.url, fullPage: input.fullPage });

        const { status } = await loadPage(page, {
          url: input.url,
          waitUntil: input.waitUntil,
          timeoutMs: input.timeoutMs,
          waitForSelector: input.waitForSelector,
          settleMs: input.settleMs,
          injectCss: hidden.length
            ? `${hidden.join(', ')} { display: none !important; }`
            : undefined,
        });

        const buffer = await page.screenshot({
          fullPage: input.fullPage,
          type: input.format,
          ...(input.format === 'jpeg' ? { quality: input.quality } : {}),
        });

        // Evaluated as a string rather than a closure: the code runs inside
        // the page, where `document` exists, and this package's TypeScript lib
        // is Node's — a closure would need the DOM lib loaded here to describe
        // globals that only exist somewhere else.
        const dimensions = (await page.evaluate(
          '({ width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight })',
        )) as { width: number; height: number };
        const title = await page.title();

        const filename = `${slug(input.url)}.${input.format === 'jpeg' ? 'jpg' : 'png'}`;
        const mimeType = input.format === 'jpeg' ? 'image/jpeg' : 'image/png';

        // Handed to storage immediately and not referenced again, so the
        // buffer becomes collectable as soon as the upload has consumed it.
        const stored = await ctx.saveArtifact(buffer, {
          filename,
          kind: 'IMAGE',
          mimeType,
          metadata: { sourceUrl: input.url, fullPage: input.fullPage },
        });

        ctx.logger.info('Captured', { artifactId: stored.id, bytes: stored.bytes });

        return toolResult(
          {
            file: {
              type: 'file' as const,
              artifactId: stored.id,
              filename: stored.filename,
              mimeType: stored.mimeType,
              size: stored.bytes,
              previewable: true,
            },
            width: input.fullPage ? dimensions.width : input.viewportWidth,
            height: input.fullPage ? dimensions.height : input.viewportHeight,
            url: page.url(),
            title,
            status,
          },
          {
            metadata: {
              title,
              status,
              finalUrl: page.url(),
              viewport: `${input.viewportWidth}×${input.viewportHeight}`,
              fullPage: input.fullPage,
            },
            metrics: {
              bytes: stored.bytes,
              pageWidth: dimensions.width,
              pageHeight: dimensions.height,
            },
          },
        );
      },
    );
  },
});

/** A readable filename from a URL — the host and path, trimmed. */
export function slug(url: string): string {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/\/+$/, '').replace(/[^A-Za-z0-9]+/g, '-');
    return `${parsed.hostname}${path}`.replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 80);
  } catch {
    return 'screenshot';
  }
}

export { ToolPermanentError };
