'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';

/**
 * A page Nova (or any tool) wrote, rendered — not shown as its source.
 *
 * **Sandboxed with `allow-scripts` and nothing else.** No `allow-same-origin`,
 * so the document runs in an opaque origin: it cannot read the lab's cookies,
 * call its API with the operator's session, or reach into this page. That is
 * why it is fed through `srcDoc` from a fetched copy rather than pointed at
 * `/content`, whose CSP (`sandbox`, `default-src 'none'`) would strip the very
 * styles and scripts that make it a visual. Never open it in a tab of its own
 * as a blob URL: that is same-origin, and the sandbox would be gone.
 *
 * The page follows the theme. The visual tool is told to paint with a fixed
 * set of variables (`--bg`, `--accent`, …); they are resolved from the current
 * theme's tokens and injected ahead of the page's own styles, and re-injected
 * when `data-theme` changes.
 */

/** The variables a visual may use, and the lab tokens they stand for. */
export const VISUAL_VARIABLES: Record<string, string> = {
  '--bg': '--color-ink',
  '--panel': '--color-panel',
  '--panel-raised': '--color-panel-raised',
  '--line': '--color-line',
  '--text': '--color-text',
  '--muted': '--color-text-dim',
  '--faint': '--color-text-faint',
  '--accent': '--color-signal',
  '--accent-2': '--color-trace-gpu',
  '--accent-3': '--color-trace-memory',
  '--accent-4': '--color-trace-cpu',
  '--good': '--color-state-completed',
  '--warn': '--color-state-cancelled',
  '--bad': '--color-state-failed',
};

function themeStyle(): string {
  const styles = getComputedStyle(document.documentElement);
  const lines = Object.entries(VISUAL_VARIABLES)
    .map(([name, token]) => {
      const value = styles.getPropertyValue(token).trim();
      return value ? `${name}:${value};` : '';
    })
    .join('');
  return `<style>:root{${lines}}html,body{margin:0;background:var(--bg);color:var(--text)}</style>`;
}

/** The theme's variables, placed first in `<head>` so the page's own rules win. */
function withTheme(html: string): string {
  const style = themeStyle();
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (head) => `${head}${style}`);
  if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, (tag) => `${tag}<head>${style}</head>`);
  return `${style}${html}`;
}

export function HtmlPreview({
  artifactId,
  title,
  className,
}: {
  artifactId: string;
  title: string;
  className?: string;
}) {
  const [source, setSource] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [theme, setTheme] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void api.artifacts
      .blob(artifactId)
      .then((blob) => blob.text())
      .then((text) => {
        if (!cancelled) setSource(text);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : 'Could not load the page.');
      });
    return () => {
      cancelled = true;
    };
  }, [artifactId]);

  useEffect(() => {
    const watcher = new MutationObserver(() => setTheme((n) => n + 1));
    watcher.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => watcher.disconnect();
  }, []);

  if (error) return <p className="p-4 text-sm text-state-failed">{error}</p>;
  if (source === null) return <div className="h-full w-full animate-pulse bg-panel-raised" />;

  return (
    <iframe
      key={theme}
      title={title}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      srcDoc={withTheme(source)}
      className={className ?? 'h-full w-full border-0 bg-ink'}
    />
  );
}

/** Whether a stored file is a page to render rather than text to read. */
export function isHtml(mimeType: string | null | undefined, filename?: string): boolean {
  return /^text\/html\b/i.test(mimeType ?? '') || /\.html?$/i.test(filename ?? '');
}
