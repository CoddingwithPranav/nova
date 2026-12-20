import { z } from 'zod';
import { artifactIdOf, defineTool, fileReference, ToolCancelledError, ToolPermanentError, ui, type ToolContext } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import { findExecutable, renderHtmlToPdf } from '@homelab/browser';
import { documentFrom, fileOutputSchema, readArtifactBytes, readArtifactText, saveFile, slugOf } from './common.js';
import { FONT_PAIRS, footerTemplate, PAGE_SIZES, PRINT_THEMES, renderDocument } from './print.js';

/**
 * PDF Design / Layout: a product document printed as a finished PDF.
 *
 * No model is asked anything: the document's blocks are drawn by the print
 * renderer in the chosen theme, fonts and page size, with a cover, a contents
 * page and page numbers, then printed by Chromium. So a new look is a second
 * run of this node, seconds long, and never a rewrite. An HTML file can be
 * printed instead — the Mini App's page, or anything from the library.
 */

const inputSchema = z.object({
  document: ui(z.unknown().optional().describe('The product document — bind to the Workbook or Template Generator\'s "document".'), { control: 'json' }),
  htmlFile: fileReference({ kinds: ['TEXT', 'OTHER'], describe: 'Or an HTML file to print as it is, when no document is bound.' }).optional(),
  theme: ui(z.enum(PRINT_THEMES).default('clean').describe('Colour theme.'), { control: 'select' }),
  fonts: ui(z.enum(FONT_PAIRS).default('modern').describe('Heading and body fonts.'), { control: 'select' }),
  accent: ui(z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe('Your brand colour, replacing the theme\'s accent (#RRGGBB).'), { control: 'text', placeholder: '#3558d6' }),
  pageSize: ui(z.enum(PAGE_SIZES).default('A4').describe('Page size. Letter for US buyers.'), { control: 'select' }),
  cover: z.boolean().default(true).describe('Start with a cover page.'),
  coverImage: fileReference({ kinds: ['IMAGE'], describe: 'A picture for the cover (optional).' }).optional(),
  contents: z.boolean().default(true).describe('Add a contents page.'),
  pageNumbers: z.boolean().default(true).describe('Page numbers in the footer.'),
  author: z.string().max(120).optional().describe('Overrides the author on the cover.'),
  filename: z.string().max(120).default('').describe('Name for the PDF (optional).'),
});

const outputSchema = z.object({
  pdf: fileOutputSchema,
  html: fileOutputSchema,
  pages: z.number(),
  title: z.string(),
});

async function layout(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  const document = documentFrom(input.document);
  const htmlId = artifactIdOf(input.htmlFile);
  if (!document && !htmlId) {
    throw new ToolPermanentError('There is nothing to lay out', undefined, { remediation: 'Bind "document" to the Workbook or Template Generator, or pick an HTML file.' });
  }

  await ctx.reportProgress(10, 'Designing the pages');
  let html: string;
  let title: string;
  if (document) {
    if (input.author !== undefined) document.author = input.author;
    const coverId = artifactIdOf(input.coverImage);
    const cover = coverId ? await readArtifactBytes(ctx, coverId) : null;
    html = renderDocument(document, {
      theme: input.theme,
      fonts: input.fonts,
      pageSize: input.pageSize,
      accent: input.accent,
      cover: input.cover,
      contents: input.contents,
      coverImage: cover && cover.mimeType.startsWith('image/') ? `data:${cover.mimeType};base64,${cover.bytes.toString('base64')}` : undefined,
      webFonts: true,
    });
    title = document.title;
  } else {
    const file = await readArtifactText(ctx, input.htmlFile, 'htmlFile');
    html = file.text;
    title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() || file.filename.replace(/\.html?$/i, '');
  }

  if (ctx.signal.aborted) throw new ToolCancelledError(ctx.jobId);
  await ctx.reportProgress(35, 'Printing the PDF');
  const bytes = await renderHtmlToPdf(html, {
    format: input.pageSize,
    marginMm: 14,
    printBackground: true,
    ...(input.pageNumbers ? { footerTemplate: footerTemplate(title), headerTemplate: '<span></span>' } : {}),
    timeoutMs: 60_000,
  });
  const pages = await countPages(bytes);

  await ctx.reportProgress(85, `Storing ${pages} pages`);
  const name = (input.filename.trim() || slugOf(title)).replace(/\.pdf$/i, '');
  const pdf = await saveFile(ctx, bytes, { filename: `${name}.pdf`, mimeType: 'application/pdf', kind: 'OTHER', metadata: { product: title, pages, theme: input.theme } });
  const htmlFile = await saveFile(ctx, html, { filename: `${name}.html`, mimeType: 'text/html; charset=utf-8', kind: 'TEXT', metadata: { product: title, role: 'layout' } });
  await ctx.reportProgress(100, `${pages} pages`);
  return toolResult({ pdf: { ...pdf }, html: htmlFile, pages, title }, { metadata: { theme: input.theme, fonts: input.fonts, pageSize: input.pageSize }, metrics: { pages, bytes: pdf.size } });
}

async function countPages(bytes: Buffer): Promise<number> {
  try {
    const { PDFDocument } = await import('pdf-lib');
    return (await PDFDocument.load(bytes)).getPageCount();
  } catch {
    return 0;
  }
}

export const layoutTool = defineTool({
  id: 'product.layout',
  name: 'PDF Design / Layout',
  version: '1.0.0',
  description:
    'Prints a product document as a finished PDF — cover, contents, themed pages, fonts, your brand colour and page numbers — plus the matching HTML. Re-run it to try another look; nothing is rewritten.',
  category: 'product',
  inputSchema,
  outputSchema,
  resources: { memoryMb: 700, cpuCores: 1 },
  timeoutMs: 3 * 60_000,
  retry: { attempts: 2, backoffMs: 3000 },
  idempotent: true,
  node: { icon: 'BookOpenText', brand: 'chromium' },
  async healthCheck() {
    const executable = findExecutable();
    return executable
      ? { status: 'HEALTHY' as const, message: `Using ${executable}`, checkedAt: new Date().toISOString() }
      : { status: 'UNAVAILABLE' as const, message: 'No Chromium found — nothing can be printed.', checkedAt: new Date().toISOString() };
  },
  execute: (input, ctx) => layout(input, ctx),
});
