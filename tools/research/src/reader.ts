import { z } from 'zod';
import {
  credential,
  defineTool,
  ToolPermanentError,
  ToolTransientError,
  ui,
} from '@homelab/tool-sdk';
import { rateLimitWait, toolResult } from '@homelab/shared';
import { assertPublicUrl } from './url-policy.js';

/**
 * Read a web page as clean text.
 *
 * Jina Reader does the extraction: it renders the page where it needs to,
 * strips the navigation and the cookie banners, and returns markdown. The
 * alternative is a scraping engine in this repo, which is a large thing to
 * maintain badly — and `browser.screenshot` already exists for the cases that
 * genuinely need a browser.
 *
 * Used heavily by the research half of the content pipeline: article
 * extraction, fact gathering, competitor pages, documentation.
 */

const READER_BASE = 'https://r.jina.ai/';

const inputSchema = z.object({
  url: ui(z.string().url().describe('The page to read'), {
    control: 'url',
    placeholder: 'https://example.com/article',
  }),

  /**
   * Optional. Unkeyed works and is limited to about 20 requests a minute; a
   * free key raises that to 500 and comes with 10 million tokens. A research
   * workflow reading a page per article will notice the difference.
   */
  apiKey: credential('jina', { label: 'Jina account', optional: true }),

  format: ui(
    z
      .enum(['markdown', 'text', 'html'])
      .default('markdown')
      .describe('How the page should come back'),
    { control: 'select' },
  ),

  withLinks: z
    .boolean()
    .default(false)
    .describe('Append a summary of the links on the page'),

  withImages: z
    .boolean()
    .default(false)
    .describe('Append a summary of the images on the page'),

  targetSelector: z
    .string()
    .max(200)
    .optional()
    .describe('Read only this CSS selector, e.g. `article`'),

  removeSelector: z
    .string()
    .max(200)
    .optional()
    .describe('Drop these elements first, e.g. `nav, .comments`'),

  timeoutSeconds: ui(
    z.number().int().min(5).max(180).default(45).describe('How long to let the page load'),
    { control: 'duration', unit: 's' },
  ),
});

const outputSchema = z.object({
  url: z.string(),
  title: z.string(),
  content: z.string(),
  markdown: z.string(),
  characters: z.number(),
});

/** A page beyond this is a download, not an article. */
const MAX_BYTES = 8 * 1024 * 1024;

interface ReaderPayload {
  code?: number;
  status?: number;
  data?: { title?: string; url?: string; content?: string; description?: string };
  message?: string;
}

export const webReaderTool = defineTool({
  id: 'web.reader',
  name: 'Web Reader',
  version: '1.0.0',
  description: 'Read a web page as clean markdown, with the navigation and boilerplate removed.',
  category: 'network',
  inputSchema,
  outputSchema,

  timeoutMs: 240_000,
  retry: { attempts: 3, backoffMs: 4000 },
  idempotent: true,
  node: { icon: 'BookOpen', brand: 'jina' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    /**
     * Checked here, before the URL is handed to Jina.
     *
     * `ctx.http` guards the request *this* node makes, and that request goes to
     * `r.jina.ai` — a perfectly public host. It cannot guard the request Jina
     * then makes on our behalf. Without this check the node would be a way to
     * ask a third party to fetch `169.254.169.254` and read the result back,
     * which is the same hole the browser nodes close in `url-policy.ts`.
     */
    assertPublicUrl(input.url);

    const started = Date.now();
    const apiKey = input.apiKey
      ? (await ctx.credentials.get(input.apiKey, 'jina'))['apiKey']
      : undefined;

    const response = await ctx.http.request(`${READER_BASE}${input.url}`, {
      method: 'GET',
      headers: {
        // JSON rather than the default plain response, so the title arrives as
        // a field instead of having to be guessed out of the first heading.
        accept: 'application/json',
        'x-return-format': input.format,
        'x-timeout': String(input.timeoutSeconds),
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        ...(input.withLinks ? { 'x-with-links-summary': 'true' } : {}),
        ...(input.withImages ? { 'x-with-images-summary': 'true' } : {}),
        ...(input.targetSelector ? { 'x-target-selector': input.targetSelector } : {}),
        ...(input.removeSelector ? { 'x-remove-selector': input.removeSelector } : {}),
      },
      signal: ctx.signal,
      // Comfortably beyond the page timeout above, so a slow page fails with
      // Jina's own message rather than ours.
      timeoutMs: (input.timeoutSeconds + 30) * 1000,
      maxResponseBytes: MAX_BYTES,
    });

    const raw = (response.body ?? Buffer.alloc(0)).toString('utf8');
    let payload: ReaderPayload = {};
    try {
      payload = JSON.parse(raw) as ReaderPayload;
    } catch {
      if (response.status === 200) {
        throw new ToolTransientError('The reader returned a body that was not JSON');
      }
    }

    assertOk(response.status, response.headers, payload, input.url);

    const content = payload.data?.content ?? '';
    if (!content.trim()) {
      // A page that renders to nothing is usually a paywall, a consent wall, or
      // a client-side app the reader could not run.
      throw new ToolPermanentError('The reader found no readable content on that page.', undefined, {
        remediation:
          'The page may be behind a paywall or built entirely client-side. Try the Screenshot node, or a `targetSelector` naming the article element.',
      });
    }

    return toolResult(
      {
        url: payload.data?.url ?? input.url,
        title: payload.data?.title ?? '',
        content,
        // Both fields, because `format` decides what `content` holds and a
        // workflow bound to `markdown` should not silently receive HTML.
        markdown: input.format === 'markdown' ? content : '',
        characters: content.length,
      },
      {
        metadata: {
          format: input.format,
          authenticated: Boolean(apiKey),
          description: payload.data?.description ?? null,
        },
        metrics: { durationMs: Date.now() - started, characters: content.length },
      },
    );
  },
});

function assertOk(
  status: number,
  headers: Record<string, string>,
  payload: ReaderPayload,
  url: string,
): void {
  // Jina answers 200 with an error code in the body as well as failing
  // outright, so both are checked.
  const stated = payload.message;
  const effective = status === 200 ? (payload.code ?? payload.status ?? 200) : status;
  if (effective === 200) return;

  if (effective === 401 || effective === 403) {
    throw new ToolPermanentError(stated ?? 'The reader rejected the API key', undefined, {
      remediation: 'Check the Jina credential in Settings → Integrations, or remove it to use the unkeyed tier.',
    });
  }
  if (effective === 429) {
    // Jina is not documented to send `Retry-After`, so this is usually the
    // backoff talking rather than the provider.
    const wait = rateLimitWait({ attempt: 1, headers });
    throw new ToolTransientError(
      `The reader is rate limiting — retry in about ${Math.ceil(wait.waitMs / 1000)}s`,
      undefined,
      {
        remediation:
          'Unkeyed reading is limited to about 20 requests a minute. Add a free Jina key in Settings → Integrations to raise it.',
      },
    );
  }
  if (effective === 404 || effective === 410) {
    throw new ToolPermanentError(`That page is gone (${effective}): ${url}`, undefined, {
      remediation: 'Check the URL.',
    });
  }
  if (effective === 451) {
    throw new ToolPermanentError('That page is blocked for legal reasons.', undefined, {
      remediation: 'Nothing here can read it. Choose a different source.',
    });
  }
  if (effective >= 500 || effective === 408 || effective === 524) {
    throw new ToolTransientError(stated ?? `The reader answered ${effective}`);
  }

  throw new ToolPermanentError(stated ?? `The reader answered ${effective}`, undefined, {
    remediation: 'The site may be refusing automated readers. Try the Screenshot node instead.',
  });
}
