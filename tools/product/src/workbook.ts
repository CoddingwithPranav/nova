import { z } from 'zod';
import { defineTool, ToolPermanentError, ui, type ToolContext } from '@homelab/tool-sdk';
import { productDocumentSchema, productOutlineSchema, toolResult } from '@homelab/shared';
import { unprobedHealth } from '@homelab/antigravity';
import { documentStats, fileOutputSchema, outlineFrom, saveFile, slugOf, writerFields } from './common.js';
import { DEFAULT_PRINT, renderDocument } from './print.js';
import { writeDocument } from './write-document.js';

/**
 * Workbook Generator: an outline in, the whole workbook out.
 *
 * Written a section at a time with checkpoints (`writeDocument`), as typed
 * blocks — explanation, exercises with writing lines, checklists, trackers,
 * tips — so the layout node can print it in any theme. A plain print preview
 * is stored too, so the run shows something readable before any layout.
 */

const DEPTH = {
  light: 'Keep it light: one short explanation, one exercise and one checklist or tip. About one printed page.',
  standard:
    'Teach, then practise: a short explanation with a concrete example, two or three exercises with writing lines, a checklist, and one tip. About two printed pages.',
  deep: 'Go deep: an explanation with worked examples, a table where comparison helps, three or four exercises, a checklist, a tracker when something should be repeated, and a tip. Three printed pages or more.',
} as const;

const inputSchema = z.object({
  outline: ui(z.unknown().describe('The outline to write — bind to the Outline Generator\'s "outline".'), { control: 'json' }),
  depth: ui(z.enum(['light', 'standard', 'deep']).default('standard').describe('How much each part holds.'), { control: 'select' }),
  author: z.string().max(120).default('').describe('The name on the cover (optional).'),
  ...writerFields,
});

const outputSchema = z.object({
  document: productDocumentSchema,
  outline: productOutlineSchema,
  preview: fileOutputSchema,
  stats: z.record(z.string(), z.number()),
});

async function workbook(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  const outline = outlineFrom(input.outline);
  if (!outline) throw new ToolPermanentError('There is no outline to write', undefined, { remediation: 'Bind "outline" to the Outline Generator\'s "outline".' });
  const { document, accounts } = await writeDocument(
    ctx,
    {
      outline,
      sectionBrief: `${DEPTH[input.depth]} This is a workbook: the reader writes in it, so exercises must be specific enough to answer on the page.`,
      author: input.author,
      language: input.language,
      model: input.model,
      credentialId: input.credentialId,
    },
    [5, 92],
  );
  await ctx.reportProgress(94, 'Storing a print preview');
  const preview = await saveFile(ctx, renderDocument(document, DEFAULT_PRINT), {
    filename: `${slugOf(document.title)}.html`,
    mimeType: 'text/html; charset=utf-8',
    kind: 'TEXT',
    metadata: { product: document.title, role: 'preview' },
  });
  await ctx.checkpoint.clear();
  const stats = documentStats(document);
  await ctx.reportProgress(100, `${stats.sections} parts, ${stats.exercises} exercises`);
  return toolResult({ document, outline, preview, stats }, { metadata: { provider: 'antigravity', accounts }, metrics: stats });
}

export const workbookTool = defineTool({
  id: 'product.workbook',
  name: 'Workbook Generator',
  version: '1.0.0',
  description:
    'Writes a complete workbook from an outline, one part at a time — explanations, exercises with writing lines, checklists, trackers and tips — as a document the PDF Layout node prints in any theme. Resumes where it stopped if interrupted.',
  category: 'product',
  inputSchema,
  outputSchema,
  timeoutMs: 45 * 60_000,
  retry: { attempts: 3, backoffMs: 30_000 },
  idempotent: true,
  resources: { pool: 'antigravity' },
  node: { icon: 'NotebookPen', brand: 'gemini' },
  healthCheck: unprobedHealth,
  execute: (input, ctx) => workbook(input, ctx),
});
