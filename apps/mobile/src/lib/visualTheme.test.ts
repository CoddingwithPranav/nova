import { isHtmlFile, withVisualTheme } from './visualTheme';

const colors = {
  ink: '#000001',
  panel: '#000002',
  panelRaised: '#000003',
  line: '#000004',
  text: '#000005',
  textDim: '#000006',
  textFaint: '#000007',
  signal: '#000008',
  trace: { cpu: '#00000a', gpu: '#00000b', memory: '#00000c' },
  state: { completed: '#00000d', cancelled: '#00000e', failed: '#00000f' },
} as unknown as Parameters<typeof withVisualTheme>[1];

describe('withVisualTheme', () => {
  it('defines the variables inside an existing head, before the page’s own styles', () => {
    const html = withVisualTheme('<!doctype html><html><head><style>body{color:var(--accent)}</style></head><body>x</body></html>', colors);
    expect(html.indexOf('--accent:#000008')).toBeLessThan(html.indexOf('color:var(--accent)'));
    expect(html).toContain('--bg:#000001');
  });

  it('adds a head to a page that has none, and handles a bare fragment', () => {
    expect(withVisualTheme('<html><body>x</body></html>', colors)).toMatch(/^<html><head><meta/);
    expect(withVisualTheme('<div>x</div>', colors)).toMatch(/^<meta[^>]*><style>/);
  });
});

describe('isHtmlFile', () => {
  it('knows a page by its type or its name', () => {
    expect(isHtmlFile('text/html; charset=utf-8', 'x')).toBe(true);
    expect(isHtmlFile('application/octet-stream', 'card.HTML')).toBe(true);
    expect(isHtmlFile('text/plain', 'notes.txt')).toBe(false);
  });
});
