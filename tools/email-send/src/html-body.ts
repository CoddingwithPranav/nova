import { Marked } from 'marked';

/**
 * A written body, as the HTML every mail client renders.
 *
 * Nova and the idea chains write markdown, and a `text/plain` part shows it as
 * exactly that — asterisks, pound signs and pipes. So a body that is not
 * already HTML is rendered, wrapped in a small inline-styled document (mail
 * clients strip `<style>` blocks and ignore classes), and sent beside the
 * original as the plain-text alternative a client without HTML falls back to.
 * Plain prose goes through unchanged in meaning: markdown of a paragraph is a
 * paragraph.
 */
const markdown = new Marked({ gfm: true, breaks: true, async: false });

const STYLES: Record<string, string> = {
  h1: 'font-size:22px;margin:0 0 12px;line-height:1.3',
  h2: 'font-size:18px;margin:20px 0 8px;line-height:1.3',
  h3: 'font-size:16px;margin:16px 0 6px',
  p: 'margin:0 0 12px',
  ul: 'margin:0 0 12px;padding-left:22px',
  ol: 'margin:0 0 12px;padding-left:22px',
  li: 'margin:0 0 4px',
  a: 'color:#2563eb',
  blockquote: 'margin:0 0 12px;padding:4px 12px;border-left:3px solid #d4d4d8;color:#52525b',
  code: 'font-family:ui-monospace,Menlo,Consolas,monospace;font-size:13px;background:#f4f4f5;padding:1px 4px;border-radius:3px',
  pre: 'background:#f4f4f5;padding:12px;border-radius:6px;overflow:auto;margin:0 0 12px',
  table: 'border-collapse:collapse;margin:0 0 12px',
  th: 'border:1px solid #e4e4e7;padding:6px 10px;text-align:left;background:#fafafa',
  td: 'border:1px solid #e4e4e7;padding:6px 10px',
  hr: 'border:none;border-top:1px solid #e4e4e7;margin:16px 0',
  img: 'max-width:100%',
};

/** Puts a `style` on every opening tag in `STYLES` that does not already carry one. */
function inlineStyles(html: string): string {
  return html.replace(/<(h1|h2|h3|p|ul|ol|li|a|blockquote|code|pre|table|th|td|hr|img)(\s[^>]*)?>/g, (tag, name: string, attrs = '') =>
    /\sstyle=/i.test(attrs) ? tag : `<${name}${attrs} style="${STYLES[name]}">`,
  );
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

export function renderEmailHtml(body: string, subject: string): string {
  const content = inlineStyles(markdown.parse(body) as string);
  return [
    '<!doctype html>',
    '<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>${escapeHtml(subject)}</title></head>`,
    '<body style="margin:0;padding:0;background:#f4f4f5">',
    '<div style="max-width:640px;margin:0 auto;padding:24px 16px">',
    '<div style="background:#ffffff;border-radius:8px;padding:24px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#18181b">',
    content,
    '</div></div></body></html>',
  ].join('\n');
}
