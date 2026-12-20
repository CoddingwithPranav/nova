import { describe, expect, it } from 'vitest';
import { isoDurationSeconds, parseAppleChart, parseDeezerPreview, parseItunesPreview, parseMostPopular, parseTrendsRss } from './trending-sources.js';
import { briefPrompt, parseBrief } from './trends.js';

// Shapes copied from live responses on 2026-09-15, trimmed.
const TRENDS_RSS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<rss xmlns:atom="http://www.w3.org/2005/Atom" xmlns:ht="https://trends.google.com/trending/rss" version="2.0">
  <channel>
    <title>Daily Search Trends</title>
    <item>
      <title>traffic police</title>
      <ht:approx_traffic>200+</ht:approx_traffic>
      <description/>
      <link>https://trends.google.com/trending/rss?geo=IN</link>
      <pubDate>Mon, 14 Sep 2026 22:10:00 -0700</pubDate>
      <ht:picture>https://encrypted-tbn2.gstatic.com/x</ht:picture>
      <ht:news_item>
        <ht:news_item_title>Traffic police launch new drive</ht:news_item_title>
        <ht:news_item_url>https://example.com/1</ht:news_item_url>
      </ht:news_item>
    </item>
    <item>
      <title>saiyaara</title>
      <ht:approx_traffic>1000+</ht:approx_traffic>
      <pubDate>Mon, 14 Sep 2026 21:00:00 -0700</pubDate>
    </item>
  </channel>
</rss>`;

const APPLE = {
  feed: {
    results: [
      { artistName: 'Sai Abhyankkar', id: '6804643315', name: 'Radhimaa (feat. Sai Smriti)', url: 'https://music.apple.com/in/x', artworkUrl100: 'https://a/100.jpg', genres: [{ name: 'Indian Pop' }] },
      { artistName: 'Aditya Rikhari', id: '1', name: 'Sahiba', url: 'https://music.apple.com/in/y' },
    ],
  },
};

const MOST_POPULAR = {
  items: [
    { id: 'abc', snippet: { title: 'Short one', channelTitle: 'C1', publishedAt: '2026-09-14T00:00:00Z', tags: ['a', 'b'] }, statistics: { viewCount: '12345', likeCount: '10' }, contentDetails: { duration: 'PT58S' } },
    { id: 'long', snippet: { title: 'Long one', channelTitle: 'C2' }, statistics: {}, contentDetails: { duration: 'PT1H2M' } },
  ],
};

describe('trending sources', () => {
  it('reads Google Trends RSS with its namespaced fields', () => {
    const searches = parseTrendsRss(TRENDS_RSS);
    expect(searches).toEqual([
      { query: 'traffic police', traffic: '200+', publishedAt: 'Mon, 14 Sep 2026 22:10:00 -0700', news: ['Traffic police launch new drive'] },
      { query: 'saiyaara', traffic: '1000+', publishedAt: 'Mon, 14 Sep 2026 21:00:00 -0700', news: [] },
    ]);
    expect(parseTrendsRss('not xml at all <<<')).toEqual([]);
  });

  it("reads Apple's chart in rank order", () => {
    const chart = parseAppleChart(APPLE);
    expect(chart[0]).toEqual({ rank: 1, title: 'Radhimaa (feat. Sai Smriti)', artist: 'Sai Abhyankkar', appleId: '6804643315', link: 'https://music.apple.com/in/x', artworkUrl: 'https://a/100.jpg', genre: 'Indian Pop' });
    expect(chart[1]!.genre).toBeNull();
    expect(parseAppleChart({})).toEqual([]);
  });

  it('finds a preview on iTunes, then Deezer', () => {
    expect(parseItunesPreview({ resultCount: 1, results: [{ trackName: 'Sahiba', previewUrl: 'https://audio-ssl.itunes.apple.com/x.m4a' }] })).toEqual({
      url: 'https://audio-ssl.itunes.apple.com/x.m4a',
      source: 'itunes',
      extension: 'm4a',
      mimeType: 'audio/mp4',
      durationSeconds: 30,
    });
    expect(parseItunesPreview({ resultCount: 0, results: [] })).toBeNull();
    expect(parseDeezerPreview({ data: [{ title: 'Saiyaara', preview: 'https://cdnt-preview.dzcdn.net/x.mp3' }] })?.extension).toBe('mp3');
    expect(parseDeezerPreview({ data: [] })).toBeNull();
  });

  it("reads YouTube's most-popular chart and drops long videos", () => {
    const videos = parseMostPopular(MOST_POPULAR, { maxSeconds: 180 });
    expect(videos).toHaveLength(1);
    expect(videos[0]).toMatchObject({ videoId: 'abc', title: 'Short one', views: 12345, likes: 10, durationSeconds: 58, tags: ['a', 'b'], url: 'https://www.youtube.com/watch?v=abc' });
    expect(parseMostPopular(MOST_POPULAR)).toHaveLength(2);
  });

  it('reads ISO durations', () => {
    expect(isoDurationSeconds('PT58S')).toBe(58);
    expect(isoDurationSeconds('PT1H2M')).toBe(3720);
    expect(isoDurationSeconds('P1DT1S')).toBe(86_401);
    expect(isoDurationSeconds('nope')).toBeNull();
  });
});

describe('the trend brief', () => {

  it('lays out every chart and asks for what fits the channel', () => {
    const prompt = briefPrompt({
      niche: 'vegetable cartoon',
      language: 'Hindi',
      youtube: parseMostPopular(MOST_POPULAR),
      searches: parseTrendsRss(TRENDS_RSS),
      web: [{ title: 'Top Reels formats', snippet: 'POV videos…' }],
    });
    expect(prompt).toContain('"Short one" — C1, 12,345 views, 58s');
    expect(prompt).toContain('- saiyaara (1000+)');
    expect(prompt).toContain('Top Reels formats: POV videos');
    expect(prompt).toContain('Keep ONLY what this channel could use naturally');
  });

  it('reads the reply and tolerates missing arrays', () => {
    expect(parseBrief('{"brief":"Ride the Saiyaara hook: Aloo hums it at the mandap.","topics":["Aloo hums Saiyaara"],"sounds":["Saiyaara — Faheem Abdullah"]}')).toEqual({
      brief: 'Ride the Saiyaara hook: Aloo hums it at the mandap.',
      topics: ['Aloo hums Saiyaara'],
      formats: [],
      sounds: ['Saiyaara — Faheem Abdullah'],
    });
    expect(parseBrief('{"topics":[]}')).toBeNull();
  });
});

