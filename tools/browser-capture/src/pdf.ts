import { z } from 'zod';
import { artifactIdOf, defineTool, fileReference, ToolPermanentError, ui, type ToolContext } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import { findExecutable, renderHtmlToPdf, withPage } from '@homelab/browser';
import { checkUrlAllowed } from './url-policy.js';
import { loadPage } from './capture.js';
import { slug } from './screenshot.js';

/**
 * Make a PDF.
 *
 * Generation reuses the screenshot node's browser: `page.pdf()` is Chromium's
 * own renderer, which already handles CSS, web fonts, page breaks and
 * `@media print` correctly. A dedicated PDF library would be a second heavy
 * dependency producing worse output.
 *
 * `pdf-lib` is used only for merge and split, where no browser is involved —
 * it is pure JavaScript with no native build and no browser of its own.
 */

const inputSchema = z.object({
  operation: ui(
    z
      .enum(['from-url', 'from-html', 'merge'])
      .default('from-url')
      .describe('What to do'),
    { control: 'select' },
  ),

  url: ui(
    z.string().max(2048).default('').describe('Page to render. For "from URL".'),
    { control: 'url', showWhen: { field: 'operation', equals: ['from-url'] } },
  ),

  html: ui(
    z.string().max(2_000_000).default('').describe('HTML to render. For "from HTML".'),
    { control: 'code', language: 'html', showWhen: { field: 'operation', equals: ['from-html'] } },
  ),

  /** An HTML file from the library or an upstream node — `visual.html`, `product.layout`. Used when "html" is empty. */
  htmlFile: ui(
    fileReference({ kinds: ['TEXT', 'OTHER'], describe: 'An HTML file to render instead of typed HTML. For "from HTML".' }).optional(),
    { showWhen: { field: 'operation', equals: ['from-html'] } },
  ),

  /** Bound to upstream file references. For "merge". */
  sources: ui(
    z.unknown().optional().describe('PDF file references to merge, in order'),
    { control: 'json', showWhen: { field: 'operation', equals: ['merge'] } },
  ),

  filename: z.string().max(120).default('').describe('Name for the produced file'),

  format: ui(
    z.enum(['A4', 'Letter', 'Legal', 'A3', 'A5']).default('A4').describe('Page size'),
    { control: 'select' },
  ),
  landscape: z.boolean().default(false).describe('Landscape orientation'),
  printBackground: z.boolean().default(true).describe('Include background colours and images'),
  marginMm: z.number().min(0).max(50).default(10).describe('Page margin in millimetres'),
  scale: z.number().min(0.1).max(2).default(1).describe('Render scale'),

  waitUntil: ui(
    z
      .enum(['load', 'domcontentloaded', 'networkidle'])
      .default('networkidle')
      .describe('How finished the page must be'),
    { control: 'select' },
  ),
  timeoutMs: ui(
    z.number().int().min(5000).max(180_000).default(45_000).describe('Render budget'),
    { control: 'duration', unit: 's' },
  ),
});

const outputSchema = z.object({
  file: z.object({
    type: z.literal('file'),
    artifactId: z.string(),
    filename: z.string(),
    mimeType: z.string(),
    size: z.number(),
    previewable: z.boolean(),
  }),
  pages: z.number(),
});

export const pdfTool = defineTool({
  id: 'pdf.create',
  name: 'PDF',
  version: '1.0.0',
  description: 'Render a URL or HTML to PDF, or merge existing PDFs.',
  category: 'document',
  inputSchema,
  outputSchema,

  // Rendering needs the browser; merging does not. The declaration is for the
  // heavier case, because the scheduler admits on what a job might use.
  resources: { memoryMb: 700, cpuCores: 1 },
  timeoutMs: 200_000,
  retry: { attempts: 2, backoffMs: 3000 },
  idempotent: true,
  node: { icon: 'FileText', brand: 'chromium' },

  async healthCheck() {
    const executable = findExecutable();
    return executable
      ? { status: 'HEALTHY' as const, message: `Using ${executable}`, checkedAt: new Date().toISOString() }
      : {
          // Merge still works without a browser, so this is degraded rather
          // than unavailable — saying "broken" would be wrong for half the node.
          status: 'DEGRADED' as const,
          message: 'No Chromium found — merge works, rendering does not.',
          checkedAt: new Date().toISOString(),
        };
  },

  async execute(input, ctx) {
    const produced =
      input.operation === 'merge'
        ? await mergePdfs(input, ctx)
        : await renderPdf(input, ctx);

    const filename = (input.filename.trim() || produced.defaultName).replace(/\.pdf$/i, '') + '.pdf';

    const stored = await ctx.saveArtifact(produced.bytes, {
      filename,
      kind: 'OTHER',
      mimeType: 'application/pdf',
      metadata: { operation: input.operation, pages: produced.pages },
    });

    ctx.logger.info('PDF written', {
      artifactId: stored.id,
      bytes: stored.bytes,
      pages: produced.pages,
    });

    return toolResult(
      {
        file: {
          type: 'file' as const,
          artifactId: stored.id,
          filename: stored.filename,
          mimeType: 'application/pdf',
          size: stored.bytes,
          previewable: true,
        },
        pages: produced.pages,
      },
      {
        metadata: { operation: input.operation, format: input.format, ...produced.detail },
        metrics: { bytes: stored.bytes, pages: produced.pages },
      },
    );
  },
});

async function renderPdf(
  input: z.infer<typeof inputSchema>,
  ctx: ToolContext,
): Promise<{ bytes: Buffer; pages: number; defaultName: string; detail: Record<string, unknown> }> {
  const fromUrl = input.operation === 'from-url';
  const fileId = artifactIdOf(input.htmlFile);
  if (!fromUrl && !input.html.trim() && fileId) {
    const artifact = await ctx.readArtifact(fileId);
    const html = (await collect(artifact.stream)).toString('utf8');
    const bytes = await renderHtmlToPdf(html, {
      format: input.format,
      landscape: input.landscape,
      printBackground: input.printBackground,
      scale: input.scale,
      marginMm: input.marginMm,
      waitUntil: input.waitUntil,
      timeoutMs: input.timeoutMs,
    });
    return {
      bytes,
      pages: await countPages(bytes),
      defaultName: artifact.filename.replace(/\.html?$/i, '') || 'document',
      detail: { source: 'html-file', artifactId: fileId },
    };
  }

  if (fromUrl && !input.url.trim()) {
    throw new ToolPermanentError('No URL to render', undefined, {
      remediation: 'Set a URL, or switch the operation to "from HTML".',
    });
  }
  if (!fromUrl && !input.html.trim()) {
    throw new ToolPermanentError('There is no HTML to render', undefined, {
      remediation: 'Type some HTML, pick an HTML file, or bind either to an upstream node that produces it.',
    });
  }
  if (fromUrl) checkUrlAllowed(input.url);

  return withPage({ viewportWidth: 1280, viewportHeight: 1024 }, async (page) => {
    if (fromUrl) {
      await loadPage(page, {
        url: input.url,
        waitUntil: input.waitUntil,
        timeoutMs: input.timeoutMs,
      });
    } else {
      // `setContent` with the same wait condition, so a fragment that pulls in
      // web fonts or images renders with them rather than without.
      await page.setContent(input.html, {
        waitUntil: input.waitUntil === 'networkidle' ? 'networkidle' : input.waitUntil,
        timeout: input.timeoutMs,
      });
    }

    const margin = `${input.marginMm}mm`;
    const bytes = Buffer.from(
      await page.pdf({
        format: input.format,
        landscape: input.landscape,
        printBackground: input.printBackground,
        scale: input.scale,
        margin: { top: margin, right: margin, bottom: margin, left: margin },
      }),
    );

    return {
      bytes,
      pages: await countPages(bytes),
      defaultName: fromUrl ? slug(input.url) : 'document',
      detail: fromUrl ? { sourceUrl: page.url(), title: await page.title() } : { source: 'html' },
    };
  });
}

async function mergePdfs(
  input: z.infer<typeof inputSchema>,
  ctx: ToolContext,
): Promise<{ bytes: Buffer; pages: number; defaultName: string; detail: Record<string, unknown> }> {
  const { parseFileReferences } = await import('./file-reference.js');
  const references = parseFileReferences(input.sources);

  if (references.length < 2) {
    throw new ToolPermanentError('Merging needs at least two PDFs', undefined, {
      remediation: 'Bind "sources" to an array of file references from upstream nodes.',
    });
  }

  // Imported here, not at module load: a lab that never merges a PDF should
  // not carry the library in memory.
  const { PDFDocument } = await import('pdf-lib');
  const merged = await PDFDocument.create();

  for (const reference of references) {
    const artifact = await ctx.readArtifact(reference.artifactId);
    if (artifact.mimeType !== 'application/pdf') {
      artifact.stream.destroy();
      throw new ToolPermanentError(
        `"${artifact.filename}" is ${artifact.mimeType}, not a PDF`,
        undefined,
        { remediation: 'Merge only accepts PDFs. Render other files to PDF first.' },
      );
    }

    // pdf-lib parses a whole document in memory; there is no streaming parser
    // for PDF that could avoid it, which is why merge is bounded by the
    // node's declared memory rather than being unbounded.
    const bytes = await collect(artifact.stream);
    const source = await PDFDocument.load(bytes).catch(() => {
      throw new ToolPermanentError(`"${artifact.filename}" could not be read as a PDF`);
    });

    const pages = await merged.copyPages(source, source.getPageIndices());
    for (const page of pages) merged.addPage(page);
  }

  const bytes = Buffer.from(await merged.save());
  return {
    bytes,
    pages: merged.getPageCount(),
    defaultName: 'merged',
    detail: { merged: references.length },
  };
}

/**
 * How many pages the document has.
 *
 * Read back with pdf-lib rather than trusted from the renderer, because
 * Chromium does not report a page count and counting `/Type /Page` by regex
 * is wrong for documents using object streams.
 */
async function countPages(bytes: Buffer): Promise<number> {
  try {
    const { PDFDocument } = await import('pdf-lib');
    return (await PDFDocument.load(bytes)).getPageCount();
  } catch {
    // A page count is a nicety; failing the job over it would not be.
    return 0;
  }
}

async function collect(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}
