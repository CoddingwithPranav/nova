import { describe, expect, it } from 'vitest';
import { extractHtml, fileNameFor, selfContained, titleOf } from './html.js';

describe('extractHtml', () => {
  it('takes the document out of a fence and the prose around it', () => {
    const answer = 'Here you go:\n```html\n<!doctype html><html><body><div>21°</div></body></html>\n```\nEnjoy!';
    expect(extractHtml(answer)).toBe('<!doctype html><html><body><div>21°</div></body></html>');
  });

  it('accepts a bare document and cuts anything after </html>', () => {
    expect(extractHtml('<html><body>x</body></html>\nThat is the page.')).toBe('<html><body>x</body></html>');
  });

  it('refuses prose with no markup', () => {
    expect(extractHtml('It is 21 degrees and sunny.')).toBeNull();
  });
});

describe('selfContained', () => {
  it('removes external scripts, stylesheets and imports, keeping inline ones', () => {
    const page = [
      '<script src="https://cdn.jsdelivr.net/npm/chart.js"></script>',
      '<link rel="stylesheet" href="https://fonts.googleapis.com/x">',
      '<style>@import url(https://x/y.css); body{color:var(--text)}</style>',
      '<script>document.body.dataset.ok = "1"</script>',
    ].join('');
    const { html, removed } = selfContained(page);
    expect(removed).toBe(3);
    expect(html).not.toContain('cdn.jsdelivr');
    expect(html).not.toContain('googleapis');
    expect(html).toContain('body{color:var(--text)}');
    expect(html).toContain('dataset.ok');
  });
});

describe('titles and names', () => {
  it('reads the title and slugs it', () => {
    const title = titleOf('<html><head><title> Weather —  Pune </title></head></html>');
    expect(title).toBe('Weather — Pune');
    expect(fileNameFor(title)).toBe('weather-pune.html');
  });

  it('never makes an empty name', () => {
    expect(fileNameFor(null)).toBe('visual.html');
    expect(fileNameFor('—')).toBe('visual.html');
  });
});
