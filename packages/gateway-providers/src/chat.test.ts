import { describe, expect, it } from 'vitest';
import { normaliseSources } from './chat.js';

describe('normaliseSources', () => {
  it('reads the trio\'s links', () => {
    expect(normaliseSources([{ text: 'A page', href: 'https://www.example.com/a' }])).toEqual([
      {
        title: 'A page',
        url: 'https://www.example.com/a',
        snippet: '',
        // `www.` stripped, as `search.web` does, so two citations of one site
        // group together in the run view.
        source: 'example.com',
        publishedAt: null,
      },
    ]);
  });

  it('reads AI Mode\'s citations, keeping the published date', () => {
    const [source] = normaliseSources([
      { text: 'News', href: 'https://news.example/x', published: '2026-09-04' },
    ]);
    expect(source?.publishedAt).toBe('2026-09-04');
  });

  it('reads a research job\'s title/url pairs', () => {
    const [source] = normaliseSources([{ id: 3, title: 'Regulation', url: 'https://eur-lex/1' }]);
    expect(source).toMatchObject({ title: 'Regulation', url: 'https://eur-lex/1' });
  });

  it('drops a citation with no address and never throws on a junk one', () => {
    // A driven page yields odd rows — an empty href, a relative fragment. None
    // of that is worth failing a completed answer over.
    expect(normaliseSources([{ text: 'no link' }, { href: 'not a url' }])).toEqual([
      { title: 'not a url', url: 'not a url', snippet: '', source: '', publishedAt: null },
    ]);
    expect(normaliseSources(undefined)).toEqual([]);
  });

  it('collapses a title scraped from a rendered page', () => {
    // Observed live: ChatGPT reports its link label as "Space\n+1", where the
    // "+1" is the badge for the citations grouped under it.
    const [source] = normaliseSources([{ text: 'Space\n+1', href: 'https://www.space.com/x' }]);
    expect(source?.title).toBe('Space +1');
  });

  it('falls back to the url as the title, so no citation renders blank', () => {
    const [source] = normaliseSources([{ href: 'https://example.com/deep/page' }]);
    expect(source?.title).toBe('https://example.com/deep/page');
  });
});

/**
 * Google AI Mode's answer arrives inside the rendered answer panel.
 *
 * The strings here are shortened from a real run: a 456-character answer that
 * came back inside 1,826 characters, the rest being the share widget and every
 * citation card repeated as flowed text.
 */
