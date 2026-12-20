import { z } from 'zod';
import { defineTool, ui, type ToolContext } from '@homelab/tool-sdk';
import { productDocumentSchema, toolResult, type ProductOutline } from '@homelab/shared';
import { unprobedHealth } from '@homelab/antigravity';
import { documentStats, fileOutputSchema, outlineFrom, saveFile, slugOf, writerFields } from './common.js';
import { DEFAULT_PRINT, renderDocument, tablesAsCsv } from './print.js';
import { writeDocument } from './write-document.js';

/**
 * Template Generator: printable pages people fill in, and the spreadsheets
 * behind them.
 *
 * A planner, a tracker, a budget, a checklist pack. Built on an outline when
 * one is bound; otherwise from a topic, with one page per requested page
 * (an outline is made up from the topic without asking the model, since the
 * pages' own titles are all it needs). Every table and tracker also comes out
 * as a CSV, which is what a buyer imports into Sheets, Excel or Notion.
 */

export const TEMPLATE_KINDS = ['planner', 'tracker', 'checklist', 'budget', 'worksheet', 'calendar', 'habit', 'journal', 'custom'] as const;

const KIND_BRIEF: Record<(typeof TEMPLATE_KINDS)[number], string> = {
  planner: 'A planner page: a short how-to line, then trackers and tables laid out to plan with, plus a notes block.',
  tracker: 'A tracker page: one short instruction, then one or two trackers with well-chosen columns and enough rows for a month.',
  checklist: 'A checklist page: grouped checklists with specific, actionable items, and one tip.',
  budget: 'A budget page: a table of example categories with realistic amounts, then a tracker to fill in, then a callout on how to use it.',
  worksheet: 'A worksheet page: a short explanation then three to five exercises with writing lines.',
  calendar: 'A calendar/schedule page: a tracker whose columns are days or time slots, and a notes block.',
  habit: 'A habit page: a tracker with the habit and the days of the month as columns (1–31 split across two trackers if needed), and a checklist of tiny first steps.',
  journal: 'A journal page: two or three prompts as exercises with generous writing lines, and one quote block only if it is real and attributable.',
  custom: 'Design the page that best fits its title.',
};

const inputSchema = z.object({
  kind: ui(z.enum(TEMPLATE_KINDS).default('planner').describe('What kind of template pack.'), { control: 'select' }),
  topic: z.string().max(300).default('').describe('What it is for — "weekly meal planning for a family of four". Used when no outline is bound.'),
  pages: z.number().int().min(1).max(12).default(5).describe('How many different pages, when no outline is bound.'),
  outline: ui(z.unknown().optional().describe('An outline to follow instead — each section becomes a page.'), { control: 'json' }),
  author: z.string().max(120).default('').describe('The name on the cover (optional).'),
  ...writerFields,
});

const outputSchema = z.object({
  document: productDocumentSchema,
  preview: fileOutputSchema,
  spreadsheets: z.array(fileOutputSchema),
  stats: z.record(z.string(), z.number()),
});

/** An outline from a topic alone: page titles are all a template needs. */
export function templateOutline(kind: (typeof TEMPLATE_KINDS)[number], topic: string, pages: number, language: string): ProductOutline {
  const title = topic.trim() ? `${topic.trim().replace(/^./, (letter) => letter.toUpperCase())} ${kind === 'custom' ? 'Templates' : `${kind[0]!.toUpperCase()}${kind.slice(1)} Pack`}` : 'Template Pack';
  return {
    title: title.slice(0, 80),
    subtitle: `${pages} printable ${kind} pages`,
    format: 'template-pack',
    audience: '',
    promise: `Everything you need to ${topic || 'get organised'}, ready to print or fill in.`,
    transformation: '',
    sections: Array.from({ length: pages }, (_, index) => ({ heading: `Page ${index + 1}`, goal: `A distinct, useful ${kind} page for ${topic || 'this topic'}; choose its title yourself and put it in "heading".`, points: [] })),
    bonuses: [],
    priceUsd: 7,
    priceReason: '',
    language,
  };
}

async function template(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  const outline = outlineFrom(input.outline) ?? templateOutline(input.kind, input.topic, input.pages, input.language);
  const { document, accounts } = await writeDocument(
    ctx,
    {
      outline: { ...outline, format: 'template-pack' },
      sectionBrief: `${KIND_BRIEF[input.kind]} Keep prose minimal — this is a template to fill in, not a book. Use realistic example values where a table shows how it is filled.`,
      author: input.author,
      language: input.language,
      model: input.model,
      credentialId: input.credentialId,
    },
    [5, 88],
  );
  await ctx.reportProgress(90, 'Storing the pages and spreadsheets');
  const slug = slugOf(document.title, 'template');
  const preview = await saveFile(ctx, renderDocument(document, DEFAULT_PRINT), { filename: `${slug}.html`, mimeType: 'text/html; charset=utf-8', kind: 'TEXT', metadata: { product: document.title, role: 'preview' } });
  const spreadsheets = [];
  for (const [index, table] of tablesAsCsv(document).slice(0, 20).entries()) {
    spreadsheets.push(await saveFile(ctx, table.csv, { filename: `${slug}-${String(index + 1).padStart(2, '0')}-${slugOf(table.name, 'table')}.csv`, mimeType: 'text/csv; charset=utf-8', kind: 'TEXT', metadata: { product: document.title, role: 'spreadsheet' } }));
  }
  await ctx.checkpoint.clear();
  const stats = documentStats(document);
  await ctx.reportProgress(100, `${stats.sections} pages, ${spreadsheets.length} spreadsheets`);
  return toolResult({ document, preview, spreadsheets, stats }, { metadata: { provider: 'antigravity', accounts }, metrics: { ...stats, spreadsheets: spreadsheets.length } });
}

export const templateTool = defineTool({
  id: 'product.template',
  name: 'Template Generator',
  version: '1.0.0',
  description:
    'Makes a printable template pack — planners, trackers, checklists, budgets, habit and journal pages — from a topic or an outline, plus every table as a CSV spreadsheet for Sheets, Excel or Notion.',
  category: 'product',
  inputSchema,
  outputSchema,
  timeoutMs: 40 * 60_000,
  retry: { attempts: 3, backoffMs: 30_000 },
  idempotent: true,
  resources: { pool: 'antigravity' },
  node: { icon: 'LayoutTemplate', brand: 'gemini' },
  healthCheck: unprobedHealth,
  execute: (input, ctx) => template(input, ctx),
});
