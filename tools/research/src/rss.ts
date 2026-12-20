import { z } from 'zod';
import { defineTool, ToolPermanentError, ToolTransientError, ui } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import { FeedParseError, parseFeed, type FeedItem } from './feed.js';

/**
 * Read an RSS, Atom or JSON feed.
 *
 * The cheapest way to watch a topic: a feed is published for exactly this
 * purpose, costs one request, needs no key, and is not rate limited the way a
 * search API is. For news and competitor monitoring it is strictly better than
 * searching the same query every hour.
 */

const inputSchema = z.object({
  url: ui(z.string().url().describe('The feed URL'), {
    control: 'url',
    placeholder: 'https://example.com/feed.xml',
  }),

  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .default(20)
    .describe('Newest items to return'),

  since: ui(
    z
      .string()
      .optional()
      .describe('Only items published after this. Undated items are always included.'),
    { control: 'datetime' },
  ),

  /**
   * Feeds routinely lie about ordering — several publish oldest-first, and a
   * few are in no order at all. Sorting makes `limit` mean "the newest N"
   * rather than "the first N the publisher happened to emit".
   */
  sort: ui(
    z.enum(['newest', 'feed-order']).default('newest').describe('How to order items'),
    { control: 'select' },
  ),
});

const itemSchema = z.object({
  title: z.string(),
  link: z.string(),
  publishedAt: z.string().nullable(),
  author: z.string().nullable(),
  description: z.string(),
  content: z.string(),
  guid: z.string(),
  categories: z.array(z.string()),
});

const outputSchema = z.object({
  title: z.string(),
  description: z.string(),
  link: z.string(),
  format: z.string(),
  count: z.number(),
  items: z.array(itemSchema),
});

/** A feed larger than this is a mirror or an archive, not a feed to poll. */
const MAX_FEED_BYTES = 16 * 1024 * 1024;

export const rssReadTool = defineTool({
  id: 'rss.read',
  name: 'RSS Reader',
  version: '1.0.0',
  description: 'Read an RSS, Atom or JSON feed and return its items, normalised.',
  category: 'network',
  inputSchema,
  outputSchema,

  timeoutMs: 60_000,
  retry: { attempts: 3, backoffMs: 2000 },
  idempotent: true,
  node: { icon: 'Rss', brand: 'rss' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const started = Date.now();

    const response = await ctx.http.request(input.url, {
      method: 'GET',
      headers: {
        // Several publishers serve HTML to anything that does not say it wants
        // a feed, and a few block a default user agent outright.
        accept: 'application/rss+xml, application/atom+xml, application/feed+json, application/xml, text/xml, application/json;q=0.9, */*;q=0.8',
        'user-agent': 'homelab-agents/1.0 (+feed reader)',
      },
      signal: ctx.signal,
      timeoutMs: 45_000,
      maxResponseBytes: MAX_FEED_BYTES,
    });

    if (response.status === 404 || response.status === 410) {
      throw new ToolPermanentError(`The feed is gone (${response.status}).`, undefined, {
        remediation: 'Check the URL — many sites move their feed without redirecting.',
      });
    }
    if (response.status === 401 || response.status === 403) {
      throw new ToolPermanentError(`The feed refused the request (${response.status}).`, undefined, {
        remediation:
          'Some publishers block automated readers. Try the HTTP Request node with a different user agent, or read the site through the Web Reader node instead.',
      });
    }
    if (response.status !== 200) {
      throw new ToolTransientError(`The feed answered ${response.status}`);
    }

    let feed;
    try {
      feed = parseFeed((response.body ?? Buffer.alloc(0)).toString('utf8'));
    } catch (error) {
      if (error instanceof FeedParseError) {
        // Permanent: the same bytes will not parse differently on a retry, and
        // three attempts would spend three reservations proving it.
        throw new ToolPermanentError(error.message, error, {
          remediation:
            'Check the URL points at a feed rather than a page. Many sites link theirs from a <link rel="alternate"> tag.',
        });
      }
      throw error;
    }

    const items = order(filterSince(feed.items, input.since), input.sort).slice(0, input.limit);

    return toolResult(
      {
        title: feed.title,
        description: feed.description,
        link: feed.link,
        format: feed.format,
        count: items.length,
        items,
      },
      {
        metadata: {
          format: feed.format,
          url: response.url,
          totalInFeed: feed.items.length,
          ...(response.redirects.length > 0
            ? { redirectedTo: response.url }
            : {}),
        },
        metrics: {
          durationMs: Date.now() - started,
          returned: items.length,
          totalInFeed: feed.items.length,
        },
      },
    );
  },
});

/**
 * Items after a cutoff.
 *
 * An undated item is **kept**, deliberately. Dropping it would silently hide
 * everything from feeds that publish no dates at all — of which there are many
 * — and a monitoring workflow that quietly sees nothing is worse than one that
 * occasionally sees an item twice.
 */
export function filterSince(items: FeedItem[], since: string | undefined): FeedItem[] {
  if (!since) return items;
  const cutoff = Date.parse(since);
  if (Number.isNaN(cutoff)) return items;

  return items.filter((item) => {
    if (!item.publishedAt) return true;
    return Date.parse(item.publishedAt) > cutoff;
  });
}

export function order(items: FeedItem[], sort: 'newest' | 'feed-order'): FeedItem[] {
  if (sort === 'feed-order') return items;

  // Undated items sort last rather than first: without a date there is no
  // claim they are new, and putting them at the top would push real news out
  // of a `limit`.
  return [...items].sort((a, b) => {
    const left = a.publishedAt ? Date.parse(a.publishedAt) : Number.NEGATIVE_INFINITY;
    const right = b.publishedAt ? Date.parse(b.publishedAt) : Number.NEGATIVE_INFINITY;
    return right - left;
  });
}
