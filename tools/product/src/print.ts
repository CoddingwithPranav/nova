import type { ProductBlock, ProductDocument } from '@homelab/shared';

/**
 * A product document drawn as a printable page.
 *
 * Pure: blocks in, one HTML document out, so the layout is tested rather than
 * eyeballed, and the same document can be re-themed without asking the model
 * anything. The page carries its own colours — a printed PDF has no dashboard
 * theme to borrow — and prints through Chromium (`renderHtmlToPdf`).
 */

export const PRINT_THEMES = ['clean', 'warm', 'bold', 'pastel', 'forest', 'mono'] as const;
export type PrintTheme = (typeof PRINT_THEMES)[number];

export const FONT_PAIRS = ['modern', 'editorial', 'friendly', 'classic', 'handwritten'] as const;
export type FontPair = (typeof FONT_PAIRS)[number];

export const PAGE_SIZES = ['A4', 'Letter', 'A5'] as const;
export type PageSize = (typeof PAGE_SIZES)[number];

export interface Palette {
  ink: string;
  muted: string;
  paper: string;
  accent: string;
  soft: string;
  line: string;
}

const PALETTES: Record<PrintTheme, Palette> = {
  clean: { ink: '#1d2330', muted: '#5b6477', paper: '#ffffff', accent: '#3558d6', soft: '#eef2fd', line: '#d7dce6' },
  warm: { ink: '#2d2118', muted: '#76655a', paper: '#fffaf4', accent: '#c8582b', soft: '#fbeadf', line: '#e8d8ca' },
  bold: { ink: '#111111', muted: '#4a4a4a', paper: '#ffffff', accent: '#e0245e', soft: '#fde7ee', line: '#d9d9d9' },
  pastel: { ink: '#33304a', muted: '#6e6a88', paper: '#fdfcff', accent: '#8b6fd6', soft: '#f1ecfd', line: '#e2dcf3' },
  forest: { ink: '#1c2a22', muted: '#5a6b60', paper: '#fbfdfb', accent: '#2f7d55', soft: '#e6f3ec', line: '#d3e2d8' },
  mono: { ink: '#161616', muted: '#5c5c5c', paper: '#ffffff', accent: '#161616', soft: '#f1f1f1', line: '#d0d0d0' },
};

export const FONTS: Record<FontPair, { heading: string; body: string; google: string }> = {
  modern: { heading: "'Inter', system-ui, sans-serif", body: "'Inter', system-ui, sans-serif", google: 'Inter:wght@400;600;800' },
  editorial: {
    heading: "'Playfair Display', Georgia, serif",
    body: "'Source Sans 3', system-ui, sans-serif",
    google: 'Playfair+Display:wght@600;800&family=Source+Sans+3:wght@400;600',
  },
  friendly: { heading: "'Poppins', system-ui, sans-serif", body: "'Nunito', system-ui, sans-serif", google: 'Poppins:wght@600;800&family=Nunito:wght@400;700' },
  classic: { heading: "'Lora', Georgia, serif", body: "'Open Sans', system-ui, sans-serif", google: 'Lora:wght@600;700&family=Open+Sans:wght@400;600' },
  handwritten: { heading: "'Caveat', cursive", body: "'Nunito', system-ui, sans-serif", google: 'Caveat:wght@600;700&family=Nunito:wght@400;700' },
};

export interface PrintOptions {
  theme: PrintTheme;
  fonts: FontPair;
  pageSize: PageSize;
  /** A hex colour that replaces the theme's accent. */
  accent?: string | undefined;
  cover: boolean;
  contents: boolean;
  /** A data: URL drawn on the cover. */
  coverImage?: string | undefined;
  /** Fetch Google Fonts. Off, the system stacks are used — for a renderer with no network. */
  webFonts: boolean;
}

export const DEFAULT_PRINT: PrintOptions = { theme: 'clean', fonts: 'modern', pageSize: 'A4', cover: true, contents: true, webFonts: true };

export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Escaped text with `**bold**` and `*italic*` — the only markdown a model reliably writes inside a string. */
export function inline(value: string): string {
  return escapeHtml(value)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w*])\*([^*\s][^*]*?)\*(?![\w*])/g, '$1<em>$2</em>');
}

function paragraphs(value: string): string {
  return value
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .map((paragraph) => `<p>${inline(paragraph).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

function ruled(lines: number): string {
  return `<div class="lines">${'<div class="line"></div>'.repeat(Math.max(1, Math.min(40, lines)))}</div>`;
}

export function renderBlock(block: ProductBlock): string {
  const title = block.title ? `<h4>${inline(block.title)}</h4>` : '';
  switch (block.type) {
    case 'text':
      return `<div class="block text">${title}${paragraphs(block.text ?? '')}</div>`;
    case 'list':
      return `<div class="block list">${title}<ul>${(block.items ?? []).map((item) => `<li>${inline(item)}</li>`).join('')}</ul></div>`;
    case 'checklist':
      return `<div class="block checklist">${title}<ul>${(block.items ?? []).map((item) => `<li><span class="box"></span><span>${inline(item)}</span></li>`).join('')}</ul></div>`;
    case 'exercise':
      return `<div class="block exercise">${title || '<h4>Your turn</h4>'}${paragraphs(block.text ?? '')}${ruled(block.lines ?? 4)}</div>`;
    case 'table': {
      const head = (block.columns ?? []).map((column) => `<th>${inline(column)}</th>`).join('');
      const rows = (block.rows ?? []).map((row) => `<tr>${(block.columns ?? []).map((_, index) => `<td>${inline(row[index] ?? '')}</td>`).join('')}</tr>`).join('');
      return `<div class="block table">${title}<table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
    }
    case 'tracker': {
      const columns = block.columns ?? [];
      const head = columns.map((column) => `<th>${inline(column)}</th>`).join('');
      const empty = `<tr>${columns.map(() => '<td>&nbsp;</td>').join('')}</tr>`;
      return `<div class="block tracker">${title}<table><thead><tr>${head}</tr></thead><tbody>${empty.repeat(Math.max(1, Math.min(40, block.lines ?? 10)))}</tbody></table></div>`;
    }
    case 'callout':
      return `<div class="block callout">${title}${paragraphs(block.text ?? '')}</div>`;
    case 'quote':
      return `<blockquote class="block quote">${paragraphs(block.text ?? '')}${block.title ? `<cite>— ${inline(block.title)}</cite>` : ''}</blockquote>`;
    case 'notes':
      return `<div class="block notes">${title || '<h4>Notes</h4>'}${ruled(block.lines ?? 8)}</div>`;
    case 'pagebreak':
      return '<div class="pagebreak"></div>';
  }
}

/** A theme's colours, with an operator's accent laid over it when it is a real hex colour. */
export function paletteOf(theme: PrintTheme, accent?: string): Palette {
  return { ...PALETTES[theme], ...(accent && /^#[0-9a-f]{6}$/i.test(accent) ? { accent } : {}) };
}

/** The cover fills one page inside the PDF's 14 mm margins, whatever the size — taller and it spills onto a second. */
const COVER_HEIGHT: Record<PageSize, string> = { A4: '262mm', Letter: '244mm', A5: '176mm' };

function css(options: PrintOptions): string {
  const palette = paletteOf(options.theme, options.accent);
  const fonts = FONTS[options.fonts];
  return `
:root{--ink:${palette.ink};--muted:${palette.muted};--paper:${palette.paper};--accent:${palette.accent};--soft:${palette.soft};--line:${palette.line};--heading:${fonts.heading};--body:${fonts.body}}
@page{size:${options.pageSize}}
*{box-sizing:border-box}
html{-webkit-print-color-adjust:exact;print-color-adjust:exact}
body{margin:0;background:var(--paper);color:var(--ink);font-family:var(--body);font-size:11pt;line-height:1.55}
h1,h2,h3,h4{font-family:var(--heading);line-height:1.2;margin:0 0 .4em}
h2{font-size:22pt;color:var(--ink)}
h4{font-size:12pt;color:var(--accent);margin-top:.2em}
p{margin:0 0 .7em}
.doc{max-width:760px;margin:0 auto;background:var(--paper)}
.cover{min-height:${COVER_HEIGHT[options.pageSize]};display:flex;flex-direction:column;justify-content:center;gap:10mm;padding:10mm;border-left:10px solid var(--accent);background:linear-gradient(160deg,var(--soft),var(--paper) 70%)}
.cover .kicker{font-size:10pt;text-transform:uppercase;letter-spacing:.2em;color:var(--accent);font-weight:700}
.cover h1{font-size:38pt;color:var(--ink)}
.cover .subtitle{font-size:15pt;color:var(--muted);max-width:85%}
.cover .author{margin-top:auto;font-size:11pt;color:var(--muted)}
.cover img{max-width:100%;max-height:95mm;object-fit:cover;border-radius:10px}
.intro,.closing{padding-top:4mm}
.toc+.intro{margin-top:12mm}
.toc ol{padding-left:1.2em}
.toc li{padding:.35em 0;border-bottom:1px dotted var(--line);font-size:12pt}
.section{break-before:page;padding-top:2mm}
.section .number{font-size:10pt;font-weight:700;letter-spacing:.2em;text-transform:uppercase;color:var(--accent)}
.section .lead{font-size:12.5pt;color:var(--muted);margin-bottom:6mm}
.block{margin:0 0 6mm;break-inside:avoid}
.block.text{break-inside:auto}
ul{margin:0;padding-left:1.2em}
li{margin:.25em 0}
.checklist ul{list-style:none;padding:0}
.checklist li{display:flex;gap:.6em;align-items:flex-start}
.box{flex:0 0 auto;width:.95em;height:.95em;margin-top:.25em;border:1.6px solid var(--accent);border-radius:3px}
.exercise{background:var(--soft);border-radius:10px;padding:5mm 6mm}
.lines{margin-top:3mm}
.line{height:9mm;border-bottom:1px solid var(--line)}
table{width:100%;border-collapse:collapse;font-size:10pt}
th{background:var(--accent);color:var(--paper);text-align:left;padding:2.2mm 3mm;font-weight:600}
td{border:1px solid var(--line);padding:2.2mm 3mm;vertical-align:top}
.tracker td{height:9mm}
.callout{border-left:4px solid var(--accent);background:var(--soft);padding:4mm 5mm;border-radius:0 8px 8px 0}
.quote{margin:0 0 6mm;padding:2mm 0 2mm 6mm;border-left:3px solid var(--line);font-family:var(--heading);font-size:14pt;color:var(--muted)}
.quote cite{display:block;font-size:10pt;font-style:normal;margin-top:2mm}
.notes .line{height:8mm}
.pagebreak{break-after:page}
@media screen{body{background:#e9e9ee}.doc{margin:24px auto;padding:18mm 16mm;box-shadow:0 2px 24px rgba(0,0,0,.12)}.section{margin-top:18mm;border-top:1px dashed var(--line);padding-top:12mm}}
`;
}

/** The whole document as one printable HTML page. */
export function renderDocument(document: ProductDocument, options: PrintOptions = DEFAULT_PRINT): string {
  const fonts = FONTS[options.fonts];
  const fontLink = options.webFonts
    ? `<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=${fonts.google}&display=swap">`
    : '';
  const cover = options.cover
    ? `<section class="cover"><div class="kicker">${escapeHtml(document.format.replace('-', ' '))}</div><h1>${inline(document.title)}</h1>${document.subtitle ? `<div class="subtitle">${inline(document.subtitle)}</div>` : ''}${options.coverImage ? `<img src="${escapeHtml(options.coverImage)}" alt="">` : ''}${document.author ? `<div class="author">${inline(document.author)}</div>` : ''}</section>`
    : `<h1>${inline(document.title)}</h1>`;
  const contents =
    options.contents && document.sections.length > 1
      ? `<section class="toc section"><h2>Contents</h2><ol>${document.sections.map((section) => `<li>${inline(section.heading)}</li>`).join('')}</ol></section>`
      : '';
  const intro = document.introduction ? `<section class="intro${contents ? '' : ' section'}"><h2>Before you start</h2>${paragraphs(document.introduction)}</section>` : '';
  const sections = document.sections
    .map(
      (section, index) =>
        `<section class="section"><div class="number">Part ${index + 1}</div><h2>${inline(section.heading)}</h2>${section.intro ? `<div class="lead">${paragraphs(section.intro)}</div>` : ''}${section.blocks.map(renderBlock).join('')}</section>`,
    )
    .join('');
  const closing = document.closing ? `<section class="closing section"><h2>What comes next</h2>${paragraphs(document.closing)}</section>` : '';
  return `<!doctype html><html lang="${escapeHtml(languageCode(document.language))}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(document.title)}</title>${fontLink}<style>${css(options)}</style></head><body><main class="doc">${cover}${contents}${intro}${sections}${closing}</main></body></html>`;
}

/** Page numbers in the PDF footer: Chromium's own template, which needs its font size said outright. */
export function footerTemplate(title: string): string {
  return `<div style="font-size:8px;width:100%;padding:0 12mm;display:flex;justify-content:space-between;color:#8a8f99;font-family:sans-serif"><span>${escapeHtml(title.slice(0, 80))}</span><span><span class="pageNumber"></span> / <span class="totalPages"></span></span></div>`;
}

function languageCode(language: string): string {
  const known: Record<string, string> = { english: 'en', hindi: 'hi', spanish: 'es', french: 'fr', german: 'de', portuguese: 'pt', italian: 'it' };
  return known[language.trim().toLowerCase()] ?? 'en';
}

/** Every table and tracker as a CSV — a template pack's spreadsheet files. */
export function tablesAsCsv(document: ProductDocument): { name: string; csv: string }[] {
  const out: { name: string; csv: string }[] = [];
  const cell = (value: string) => (/[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
  for (const section of document.sections) {
    for (const block of section.blocks) {
      if ((block.type !== 'table' && block.type !== 'tracker') || !block.columns?.length) continue;
      const rows = block.type === 'table' ? (block.rows ?? []) : Array.from({ length: block.lines ?? 10 }, () => block.columns!.map(() => ''));
      const csv = [block.columns, ...rows].map((row) => row.map((value) => cell(value)).join(',')).join('\r\n');
      out.push({ name: block.title || section.heading, csv: `${csv}\r\n` });
    }
  }
  return out;
}
