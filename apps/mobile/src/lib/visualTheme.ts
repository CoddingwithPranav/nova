import type { ThemeColors } from '@/theme/tokens';

/**
 * A lab HTML page — `visual.html`'s card, a Mini App — shown in the phone's
 * theme. The page paints with `--bg`, `--accent` and friends and never a
 * literal colour, and the dashboard's `HtmlPreview` defines them from its
 * theme; this is the same contract, filled from the phone's tokens, so a
 * weather card looks like it belongs on whichever of the ten themes is on.
 */
export function visualVariables(colors: ThemeColors): Record<string, string> {
  return {
    '--bg': colors.ink,
    '--panel': colors.panel,
    '--panel-raised': colors.panelRaised,
    '--line': colors.line,
    '--text': colors.text,
    '--muted': colors.textDim,
    '--faint': colors.textFaint,
    '--accent': colors.signal,
    '--accent-2': colors.trace.gpu,
    '--accent-3': colors.trace.memory,
    '--accent-4': colors.trace.cpu,
    '--good': colors.state.completed,
    '--warn': colors.state.cancelled,
    '--bad': colors.state.failed,
  };
}

/** The page with the theme's variables defined first, and a viewport that fits a phone. */
export function withVisualTheme(html: string, colors: ThemeColors): string {
  const lines = Object.entries(visualVariables(colors))
    .map(([name, value]) => `${name}:${value};`)
    .join('');
  const head = `<meta name="viewport" content="width=device-width,initial-scale=1"><style>:root{${lines}}html,body{margin:0;background:var(--bg);color:var(--text)}</style>`;
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (tag) => `${tag}${head}`);
  if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, (tag) => `${tag}<head>${head}</head>`);
  return `${head}${html}`;
}

/** An HTML file, by type or by name — `previewKindFor` calls it text, which is right for the source and wrong for the page. */
export function isHtmlFile(mimeType: string, filename: string): boolean {
  return /^text\/html\b/i.test(mimeType) || /\.html?$/i.test(filename);
}
