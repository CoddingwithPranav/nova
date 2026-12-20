/**
 * Turning a model's answer into a page that is safe to store and render.
 *
 * Pure, so the rules are tested rather than hoped for. The page is rendered in
 * an opaque-origin sandbox (`HtmlPreview`), which is the real protection; these
 * rules are about the page *working* there — a `<script src>` to a CDN is a
 * blank chart in a sandbox that the model believed would load, and an external
 * stylesheet is an unstyled page. Asking for "self-contained" in the prompt is
 * not enough: models add Chart.js out of habit.
 */

/** The one document in an answer: fenced, bare, or after some prose. */
export function extractHtml(answer: string): string | null {
  const fenced = /```(?:html)?\s*\n([\s\S]*?)```/i.exec(answer);
  const text = (fenced?.[1] ?? answer).trim();

  const start = text.search(/<!doctype html|<html[\s>]/i);
  const body = start >= 0 ? text.slice(start) : text;
  const end = body.search(/<\/html>/i);
  const html = end >= 0 ? body.slice(0, end + '</html>'.length) : body;

  return /<(html|body|div|section|main|svg)[\s>]/i.test(html) ? html : null;
}

/** Strips what cannot load in the sandbox, and says what it took out. */
export function selfContained(html: string): { html: string; removed: number } {
  let removed = 0;
  const count = () => {
    removed += 1;
    return '';
  };
  const cleaned = html
    .replace(/<script\b[^>]*\bsrc\s*=[^>]*>\s*<\/script>/gi, count)
    .replace(/<link\b[^>]*\brel\s*=\s*["']?(?:stylesheet|preload|modulepreload|import)[^>]*>/gi, count)
    .replace(/@import\s+url\([^)]*\)\s*;?/gi, count);
  return { html: cleaned, removed };
}

/** The document's own title, for the file name and the caption. */
export function titleOf(html: string): string | null {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = match?.[1]?.replace(/\s+/g, ' ').trim();
  return title ? title.slice(0, 120) : null;
}

/** A file name from a title: lowercase, dashed, never empty. */
export function fileNameFor(title: string | null): string {
  const slug = (title ?? 'visual')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return `${slug || 'visual'}.html`;
}
