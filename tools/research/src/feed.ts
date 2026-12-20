import { XMLParser } from 'fast-xml-parser';

/**
 * RSS, Atom and JSON Feed, normalised to one item shape.
 *
 * Parsed here rather than with a feed library, and the reason is the
 * architecture rather than taste: every published feed reader fetches the URL
 * itself, which would take the request out of `ctx.http` and with it the SSRF
 * guard, the size cap, the redirect limit and cancellation. A feed URL is
 * exactly the kind of value that arrives from a webhook payload or an upstream
 * node, so that is not a guard to opt out of.
 *
 * `fast-xml-parser` is a parser and nothing else — it opens no sockets. The
 * normalising below is the part a library would have given us, and it is about
 * a hundred lines.
 *
 * > `rss-parser`, the obvious choice, was last published in April 2023 and its
 * > repository is gone. `@extractus/feed-extractor` is maintained but fetches.
 */

export interface FeedItem {
  title: string;
  link: string;
  publishedAt: string | null;
  author: string | null;
  description: string;
  content: string;
  /** The feed's own identifier, for de-duplicating across runs. */
  guid: string;
  categories: string[];
}

export interface Feed {
  title: string;
  description: string;
  link: string;
  format: 'rss' | 'atom' | 'json';
  items: FeedItem[];
}

export class FeedParseError extends Error {}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  // Text nodes keep a stable key whether or not the element has attributes,
  // which is what stops every accessor needing two shapes.
  textNodeName: '#text',
  trimValues: true,
  // Left as strings on purpose: a `guid` of `0012` is not the number 12, and a
  // pubDate is never a number at all.
  parseTagValue: false,
  parseAttributeValue: false,
});

export function parseFeed(body: string): Feed {
  const trimmed = body.trim();

  if (trimmed.startsWith('{')) return parseJsonFeed(trimmed);

  let document: Record<string, unknown>;
  try {
    document = parser.parse(trimmed) as Record<string, unknown>;
  } catch (error) {
    throw new FeedParseError(
      `This is not a readable feed: ${error instanceof Error ? error.message : 'unparseable XML'}`,
    );
  }

  const rss = asRecord(document['rss']);
  if (rss) return parseRss(asRecord(rss['channel']) ?? {});

  // RSS 1.0 (RDF) puts the channel at the top level beside the items.
  const rdf = asRecord(document['rdf:RDF']) ?? asRecord(document['RDF']);
  if (rdf) return parseRdf(rdf);

  const atom = asRecord(document['feed']);
  if (atom) return parseAtom(atom);

  throw new FeedParseError('This is not an RSS, Atom or JSON feed.');
}

function parseRss(channel: Record<string, unknown>): Feed {
  return {
    title: text(channel['title']),
    description: text(channel['description']),
    link: text(channel['link']),
    format: 'rss',
    items: arrayOf(channel['item']).map((raw) => {
      const item = asRecord(raw) ?? {};
      const guid = item['guid'];
      return {
        title: text(item['title']),
        link: text(item['link']),
        publishedAt: toIso(text(item['pubDate']) || text(item['dc:date'])),
        author: nullable(text(item['author']) || text(item['dc:creator'])),
        description: stripHtml(text(item['description'])),
        // `content:encoded` is where the full article lives when a feed
        // publishes one; `description` is then only a teaser.
        content: text(item['content:encoded']) || text(item['description']),
        // Falling back to the link: a feed without a guid still needs a stable
        // key for de-duplicating across runs, and the link is the next most
        // stable thing it has.
        guid: text(guid) || text(item['link']),
        categories: arrayOf(item['category']).map(text).filter(Boolean),
      };
    }),
  };
}

function parseRdf(rdf: Record<string, unknown>): Feed {
  const channel = asRecord(rdf['channel']) ?? {};
  return {
    ...parseRss({ ...channel, item: rdf['item'] }),
    format: 'rss',
  };
}

function parseAtom(feed: Record<string, unknown>): Feed {
  return {
    title: text(feed['title']),
    description: text(feed['subtitle']),
    link: hrefOf(feed['link']),
    format: 'atom',
    items: arrayOf(feed['entry']).map((raw) => {
      const entry = asRecord(raw) ?? {};
      const author = asRecord(entry['author']);
      return {
        title: text(entry['title']),
        link: hrefOf(entry['link']),
        // `published` is when it first appeared; `updated` is required by the
        // spec and is the only date many feeds actually set.
        publishedAt: toIso(text(entry['published']) || text(entry['updated'])),
        author: nullable(author ? text(author['name']) : ''),
        description: stripHtml(text(entry['summary'])),
        content: text(entry['content']) || text(entry['summary']),
        guid: text(entry['id']) || hrefOf(entry['link']),
        categories: arrayOf(entry['category'])
          .map((category) => {
            const record = asRecord(category);
            return record ? text(record['@term']) : text(category);
          })
          .filter(Boolean),
      };
    }),
  };
}

function parseJsonFeed(body: string): Feed {
  let document: Record<string, unknown>;
  try {
    document = JSON.parse(body) as Record<string, unknown>;
  } catch {
    throw new FeedParseError('This is not a readable feed: unparseable JSON.');
  }

  if (typeof document['version'] !== 'string' || !Array.isArray(document['items'])) {
    throw new FeedParseError('This is not an RSS, Atom or JSON feed.');
  }

  return {
    title: text(document['title']),
    description: text(document['description']),
    link: text(document['home_page_url']),
    format: 'json',
    items: document['items'].map((raw) => {
      const item = asRecord(raw) ?? {};
      const authors = Array.isArray(item['authors']) ? item['authors'] : [];
      const author = asRecord(authors[0]) ?? asRecord(item['author']);
      return {
        title: text(item['title']),
        link: text(item['url']),
        publishedAt: toIso(text(item['date_published']) || text(item['date_modified'])),
        author: nullable(author ? text(author['name']) : ''),
        description: stripHtml(text(item['summary']) || text(item['content_text'])),
        content: text(item['content_html']) || text(item['content_text']),
        guid: text(item['id']) || text(item['url']),
        categories: (Array.isArray(item['tags']) ? item['tags'] : []).map(text).filter(Boolean),
      };
    }),
  };
}

// ─── Reading a shape three specs disagree about ──────────────────────────────

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * One element or many, always as an array.
 *
 * XML has no way to say "this is a list", so a feed with one item parses to an
 * object and a feed with two parses to an array. Every accessor would otherwise
 * need to handle both, and the one that forgot would work in testing and break
 * on the first single-item feed.
 */
function arrayOf(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

/** An element's text, whether it parsed as a string or as an attributed node. */
function text(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  const record = asRecord(value);
  if (record) {
    const inner = record['#text'];
    if (typeof inner === 'string') return inner.trim();
  }
  return '';
}

/** Atom links are attributes, and a feed usually has several. */
function hrefOf(value: unknown): string {
  const links = arrayOf(value);

  // `rel="alternate"` is the human-readable page. Preferring it matters because
  // `rel="self"` is the feed's own URL, and a reader that took the first link
  // would send every item to the feed instead of to the article.
  const alternate = links.find((link) => {
    const record = asRecord(link);
    const rel = record ? text(record['@rel']) : '';
    return rel === 'alternate' || rel === '';
  });

  const chosen = asRecord(alternate ?? links[0]);
  if (chosen) return text(chosen['@href']) || text(chosen);
  return text(links[0]);
}

function nullable(value: string): string | null {
  return value === '' ? null : value;
}

/**
 * A date as ISO 8601, or null.
 *
 * Null rather than the original string: `publishedAt` promises a timestamp, and
 * a workflow sorting on one would silently misbehave given `"Tuesday"`.
 */
export function toIso(value: string): string | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

/** Feed descriptions are routinely HTML. `description` promises text. */
export function stripHtml(value: string): string {
  return value
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}
