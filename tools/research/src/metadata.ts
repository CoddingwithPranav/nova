import { z } from 'zod';
import { defineTool, ToolPermanentError, ToolTransientError, ui } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';

/**
 * The metadata a page publishes about itself.
 *
 * Open Graph, Twitter cards, the canonical URL, the favicon — the fields that
 * decide how a link looks when it is shared, and the cheapest way to describe a
 * source without reading the whole article.
 *
 * Extracted here with a DOM parser rather than by a metadata library, because
 * every one of them fetches the URL itself. That would take the request out of
 * `ctx.http`, and with it the SSRF guard, the size cap, the redirect limit and
 * cancellation — on a node whose URL routinely comes from a webhook payload or
 * an upstream search result. `cheerio` opens no sockets; it is handed a string.
 */

const inputSchema = z.object({
  url: ui(z.string().url().describe('The page to inspect'), {
    control: 'url',
    placeholder: 'https://example.com/article',
  }),

  timeoutMs: ui(
    z.number().int().min(1000).max(60_000).default(15_000).describe('How long to wait'),
    { control: 'duration', unit: 's' },
  ),
});

const outputSchema = z.object({
  url: z.string(),
  finalUrl: z.string(),
  title: z.string(),
  description: z.string(),
  canonicalUrl: z.string(),
  siteName: z.string(),
  favicon: z.string(),
  image: z.string(),
  author: z.string(),
  publishedAt: z.string().nullable(),
  og: z.object({
    title: z.string(),
    description: z.string(),
    image: z.string(),
    type: z.string(),
    url: z.string(),
  }),
  twitter: z.object({
    title: z.string(),
    description: z.string(),
    image: z.string(),
    card: z.string(),
  }),
});

/**
 * Metadata lives in `<head>`, so a whole page is never needed.
 *
 * 2 MB is generous for a head section and is a hard ceiling on what a hostile
 * or merely enormous page can cost. `ctx.http` counts bytes as it reads rather
 * than trusting `Content-Length`, so this holds even for a chunked response.
 */
const MAX_BYTES = 2 * 1024 * 1024;

export const urlMetadataTool = defineTool({
  id: 'url.metadata',
  name: 'URL Metadata',
  version: '1.0.0',
  description: 'Read a page\'s title, description, canonical URL, favicon and social card tags.',
  category: 'network',
  inputSchema,
  outputSchema,

  timeoutMs: 90_000,
  retry: { attempts: 3, backoffMs: 2000 },
  idempotent: true,
  node: { icon: 'Link' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const started = Date.now();

    // Straight through `ctx.http`: SSRF policy is enforced at connect time, on
    // every redirect hop, for a URL this node did not choose.
    const response = await ctx.http.request(input.url, {
      method: 'GET',
      headers: {
        accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'user-agent': 'homelab-agents/1.0 (+link preview)',
      },
      signal: ctx.signal,
      timeoutMs: input.timeoutMs,
      maxRedirects: 5,
      maxResponseBytes: MAX_BYTES,
    });

    if (response.status === 404 || response.status === 410) {
      throw new ToolPermanentError(`That page is gone (${response.status}).`, undefined, {
        remediation: 'Check the URL.',
      });
    }
    if (response.status === 401 || response.status === 403) {
      throw new ToolPermanentError(
        `That page refused the request (${response.status}).`,
        undefined,
        { remediation: 'The site may block automated readers. Try the Screenshot node.' },
      );
    }
    if (response.status >= 500 || response.status === 429) {
      throw new ToolTransientError(`That page answered ${response.status}`);
    }

    const contentType = response.headers['content-type'] ?? '';
    if (contentType && !/html|xml/i.test(contentType)) {
      // A PDF or an image has no metadata to read, and parsing its bytes as
      // HTML would return an empty object that looks like a successful read.
      throw new ToolPermanentError(
        `That URL is ${contentType.split(';')[0]}, which carries no page metadata.`,
        undefined,
        { remediation: 'Point this node at an HTML page.' },
      );
    }

    const metadata = await extractMetadata(
      (response.body ?? Buffer.alloc(0)).toString('utf8'),
      response.url,
    );

    return toolResult(
      { url: input.url, finalUrl: response.url, ...metadata },
      {
        metadata: {
          status: response.status,
          contentType: contentType || null,
          redirects: response.redirects.length,
        },
        metrics: { durationMs: Date.now() - started, redirects: response.redirects.length },
      },
    );
  },
});

/**
 * Reads the metadata out of a page.
 *
 * `cheerio` is imported here rather than at module scope. The registry imports
 * every tool eagerly at process start — that is what makes a malformed tool a
 * boot failure rather than a surprise — and a DOM parser loaded into both the
 * API and the worker for a node that may never run is exactly the memory this
 * lab is short of.
 */
export async function extractMetadata(
  html: string,
  baseUrl: string,
): Promise<z.infer<typeof outputSchema> extends infer T ? Omit<T, 'url' | 'finalUrl'> : never> {
  const { load } = await import('cheerio');
  const $ = load(html);

  const meta = (selector: string): string => {
    const value = $(selector).attr('content');
    return typeof value === 'string' ? value.trim() : '';
  };

  const og = {
    title: meta('meta[property="og:title"]'),
    description: meta('meta[property="og:description"]'),
    image: meta('meta[property="og:image"]'),
    type: meta('meta[property="og:type"]'),
    url: meta('meta[property="og:url"]'),
  };

  // Twitter's tags are `name=` in the spec and `property=` in about a third of
  // the pages that use them. Checking both is one selector rather than a bug
  // report a year later.
  const twitter = {
    title: meta('meta[name="twitter:title"], meta[property="twitter:title"]'),
    description: meta(
      'meta[name="twitter:description"], meta[property="twitter:description"]',
    ),
    image: meta('meta[name="twitter:image"], meta[property="twitter:image"]'),
    card: meta('meta[name="twitter:card"], meta[property="twitter:card"]'),
  };

  const canonical = $('link[rel="canonical"]').attr('href') ?? '';

  // Most-specific first: a page that troubled to write an og:title meant it.
  const title = og.title || twitter.title || $('title').first().text().trim();
  const description =
    og.description || twitter.description || meta('meta[name="description"]');

  return {
    title,
    description,
    canonicalUrl: absolute(canonical, baseUrl),
    siteName: meta('meta[property="og:site_name"]'),
    favicon: absolute(faviconHref($), baseUrl),
    image: absolute(og.image || twitter.image, baseUrl),
    author:
      meta('meta[name="author"]') ||
      meta('meta[property="article:author"]') ||
      $('[rel="author"]').first().text().trim(),
    publishedAt: toIso(
      meta('meta[property="article:published_time"]') ||
        meta('meta[name="date"]') ||
        $('time[datetime]').first().attr('datetime') ||
        '',
    ),
    og: { ...og, image: absolute(og.image, baseUrl), url: absolute(og.url, baseUrl) },
    twitter: { ...twitter, image: absolute(twitter.image, baseUrl) },
  };
}

function faviconHref($: { (selector: string): { attr(name: string): string | undefined } }): string {
  // In preference order. `apple-touch-icon` is usually the largest and is the
  // one worth having when the favicon is a 16px relic.
  for (const selector of [
    'link[rel="apple-touch-icon"]',
    'link[rel="icon"]',
    'link[rel="shortcut icon"]',
  ]) {
    const href = $(selector).attr('href');
    if (typeof href === 'string' && href.trim()) return href.trim();
  }
  // Every site serves one here whether or not it says so.
  return '/favicon.ico';
}

/**
 * Resolves a possibly-relative URL against the page it came from.
 *
 * Pages routinely write `/og.png`, and a workflow handed that has no way to
 * turn it back into something fetchable — the base it needs is on the response,
 * not on the value.
 */
export function absolute(value: string, baseUrl: string): string {
  if (!value) return '';
  try {
    return new URL(value, baseUrl).toString();
  } catch {
    return '';
  }
}

function toIso(value: string): string | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}
