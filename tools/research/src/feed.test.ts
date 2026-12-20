import { describe, expect, it } from 'vitest';
import { FeedParseError, parseFeed, stripHtml, toIso } from './feed.js';
import { filterSince, order } from './rss.js';

const RSS = `<?xml version="1.0"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"
     xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>Lab News</title>
    <description>Things that happened</description>
    <link>https://lab.test</link>
    <item>
      <title>Second</title>
      <link>https://lab.test/2</link>
      <guid isPermaLink="false">item-2</guid>
      <pubDate>Wed, 27 Aug 2026 10:00:00 GMT</pubDate>
      <dc:creator>Ada</dc:creator>
      <description>&lt;p&gt;A &lt;b&gt;teaser&lt;/b&gt;&lt;/p&gt;</description>
      <content:encoded>The whole article.</content:encoded>
      <category>ai</category>
      <category>agents</category>
    </item>
    <item>
      <title>First</title>
      <link>https://lab.test/1</link>
      <pubDate>Mon, 25 Aug 2026 10:00:00 GMT</pubDate>
    </item>
  </channel>
</rss>`;

const ATOM = `<?xml version="1.0"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Atom Lab</title>
  <subtitle>Subtitle</subtitle>
  <link rel="self" href="https://lab.test/feed.xml"/>
  <link rel="alternate" href="https://lab.test"/>
  <entry>
    <title>Entry one</title>
    <id>urn:uuid:1</id>
    <link rel="self" href="https://lab.test/feed.xml#1"/>
    <link rel="alternate" href="https://lab.test/entry-1"/>
    <updated>2026-08-26T09:00:00Z</updated>
    <author><name>Grace</name></author>
    <summary>A summary</summary>
    <content>Full content</content>
    <category term="research"/>
  </entry>
</feed>`;

const JSON_FEED = JSON.stringify({
  version: 'https://jsonfeed.org/version/1.1',
  title: 'JSON Lab',
  description: 'Described',
  home_page_url: 'https://lab.test',
  items: [
    {
      id: 'j1',
      url: 'https://lab.test/j1',
      title: 'JSON entry',
      date_published: '2026-08-24T12:00:00Z',
      authors: [{ name: 'Linus' }],
      summary: 'Short',
      content_html: '<p>Long</p>',
      tags: ['json'],
    },
  ],
});

describe('parseFeed', () => {
  it('reads RSS', () => {
    const feed = parseFeed(RSS);
    expect(feed).toMatchObject({ title: 'Lab News', format: 'rss', link: 'https://lab.test' });
    expect(feed.items).toHaveLength(2);
    expect(feed.items[0]).toMatchObject({
      title: 'Second',
      link: 'https://lab.test/2',
      guid: 'item-2',
      author: 'Ada',
      publishedAt: '2026-08-27T10:00:00.000Z',
      categories: ['ai', 'agents'],
    });
  });

  it('prefers content:encoded, which is the whole article', () => {
    // `description` is only a teaser when a feed publishes both.
    const [item] = parseFeed(RSS).items;
    expect(item?.content).toBe('The whole article.');
    expect(item?.description).toBe('A teaser');
  });

  it('falls back to the link when an item has no guid', () => {
    // A feed without a guid still needs a stable key for de-duplicating.
    expect(parseFeed(RSS).items[1]?.guid).toBe('https://lab.test/1');
  });

  it('reads Atom, and takes the alternate link rather than the feed’s own', () => {
    // `rel="self"` is the feed URL. A reader that took the first link would
    // send every item to the feed instead of to the article.
    const feed = parseFeed(ATOM);
    expect(feed).toMatchObject({ title: 'Atom Lab', format: 'atom', link: 'https://lab.test' });
    expect(feed.items[0]).toMatchObject({
      link: 'https://lab.test/entry-1',
      author: 'Grace',
      guid: 'urn:uuid:1',
      categories: ['research'],
      publishedAt: '2026-08-26T09:00:00.000Z',
    });
  });

  it('reads JSON Feed', () => {
    const feed = parseFeed(JSON_FEED);
    expect(feed).toMatchObject({ title: 'JSON Lab', format: 'json' });
    expect(feed.items[0]).toMatchObject({
      title: 'JSON entry',
      link: 'https://lab.test/j1',
      author: 'Linus',
      content: '<p>Long</p>',
      categories: ['json'],
    });
  });

  it('normalises all three to the same item shape', () => {
    // The point of doing this by hand: a workflow cannot tell which format it
    // is reading.
    const shapes = [RSS, ATOM, JSON_FEED].map((body) =>
      Object.keys(parseFeed(body).items[0]!).sort(),
    );
    expect(shapes[0]).toEqual(shapes[1]);
    expect(shapes[1]).toEqual(shapes[2]);
  });

  it('handles a feed with exactly one item', () => {
    // XML cannot say "this is a list": one item parses to an object and two
    // parse to an array. The bug this prevents works in testing and breaks on
    // the first single-item feed.
    const single = RSS.replace(/<item>\s*<title>First[\s\S]*?<\/item>/, '');
    expect(parseFeed(single).items).toHaveLength(1);
  });

  it('refuses something that is not a feed', () => {
    expect(() => parseFeed('<html><body>Hello</body></html>')).toThrow(FeedParseError);
    expect(() => parseFeed('{"not":"a feed"}')).toThrow(FeedParseError);
    expect(() => parseFeed('<<<')).toThrow(FeedParseError);
  });
});

describe('toIso', () => {
  it('normalises the several date formats feeds use', () => {
    expect(toIso('Wed, 27 Aug 2026 10:00:00 GMT')).toBe('2026-08-27T10:00:00.000Z');
    expect(toIso('2026-08-27T10:00:00Z')).toBe('2026-08-27T10:00:00.000Z');
  });

  it('answers null rather than passing prose off as a timestamp', () => {
    // `publishedAt` promises ISO 8601, and a workflow sorting on one would
    // silently misbehave given "Tuesday".
    expect(toIso('Tuesday')).toBeNull();
    expect(toIso('')).toBeNull();
  });
});

describe('stripHtml', () => {
  it('leaves readable text', () => {
    expect(stripHtml('<p>Hello&nbsp;<b>there</b></p>')).toBe('Hello there');
  });

  it('drops script and style content entirely', () => {
    expect(stripHtml('<script>evil()</script>Safe')).toBe('Safe');
  });
});

describe('filtering and ordering', () => {
  const items = parseFeed(RSS).items;

  it('returns the newest first, whatever order the feed used', () => {
    // Several publishers emit oldest-first, which would make `limit` mean "the
    // oldest N".
    expect(order([...items].reverse(), 'newest').map((item) => item.title)).toEqual([
      'Second',
      'First',
    ]);
  });

  it('leaves feed order alone when asked to', () => {
    expect(order(items, 'feed-order')).toBe(items);
  });

  it('sorts undated items last, since nothing claims they are new', () => {
    const undated = { ...items[0]!, title: 'Undated', publishedAt: null };
    expect(order([undated, ...items], 'newest').at(-1)?.title).toBe('Undated');
  });

  it('filters to items after a cutoff', () => {
    expect(
      filterSince(items, '2026-08-26T00:00:00Z').map((item) => item.title),
    ).toEqual(['Second']);
  });

  it('keeps undated items through a cutoff', () => {
    // Many feeds publish no dates at all. A monitoring workflow that quietly
    // sees nothing is worse than one that occasionally sees an item twice.
    const undated = { ...items[0]!, title: 'Undated', publishedAt: null };
    expect(filterSince([undated], '2026-08-26T00:00:00Z')).toHaveLength(1);
  });

  it('ignores a cutoff it cannot parse rather than returning nothing', () => {
    expect(filterSince(items, 'not a date')).toHaveLength(2);
  });
});
