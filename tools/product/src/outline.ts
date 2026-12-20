import { z } from 'zod';
import { defineTool, ToolPermanentError, ui, type ToolContext } from '@homelab/tool-sdk';
import { PRODUCT_FORMATS, productOutlineSchema, toolResult, type ProductFormat } from '@homelab/shared';
import { extractJsonBy, unprobedHealth } from '@homelab/antigravity';
import { JSON_ONLY, lessonsLine, normaliseOutline, problemFrom, recentLessons, unreadable, write, writerFields } from './common.js';

/**
 * Product Outline Generator: a problem in, the product that fixes it out.
 *
 * The outline is the contract every later node writes against — the promise,
 * who it is for, the sections and what each must achieve, and a price with
 * its reason. Lessons the quality checker and improvement agent recorded on
 * earlier products are read first (`product:lessons`), so the loop compounds.
 */

const inputSchema = z.object({
  problem: ui(
    z.unknown().describe('The problem to solve — bind to the Problem Finder\'s "top", or type it in a sentence or two.'),
    { control: 'textarea' },
  ),
  format: ui(z.enum(PRODUCT_FORMATS).default('workbook').describe('What kind of product to make.'), { control: 'select' }),
  sections: z.number().int().min(3).max(14).default(7).describe('How many parts it has.'),
  audience: z.string().max(500).optional().describe('Who it is for, if not the problem\'s own "who".'),
  tone: z.string().max(200).default('warm, practical, encouraging').describe('How it should sound.'),
  direction: ui(z.string().max(3000).optional().describe('Anything else it must do or avoid.'), { control: 'textarea' }),
  ...writerFields,
});

const outputSchema = z.object({ outline: productOutlineSchema });

const SYSTEM =
  'You are a digital product strategist who turns a real customer problem into a product people buy and finish. You design for a clear promise, a visible transformation and quick wins in the first part. You are concrete: every section has one goal the buyer can check off.';

export function outlinePrompt(input: {
  problemText: string;
  format: ProductFormat;
  sections: number;
  audience?: string | undefined;
  tone: string;
  direction?: string | undefined;
  language: string;
}, lessons: string[]): string {
  return [
    `Design a ${input.format.replace('-', ' ')} that solves this problem:\n${input.problemText}`,
    input.audience?.trim() ? `It is for: ${input.audience.trim()}` : null,
    `Tone: ${input.tone}. Language: ${input.language}.`,
    input.direction?.trim() ? `Direction:\n${input.direction.trim()}` : null,
    lessonsLine(lessons),
    '',
    `Give it exactly ${input.sections} sections in the order the buyer works through them, starting with a quick win. Price it for a first-time buyer on Gumroad or Etsy.`,
    '',
    JSON_ONLY,
    `{"title": a specific, benefit-led title under 60 characters, "subtitle": one line, "format": "${input.format}", "audience": who exactly, "promise": what they get in one sentence, "transformation": before → after in one sentence, "sections": [{"heading": short, "goal": what the buyer can do after it, "points": [three to six things it covers]}], "bonuses": [up to three small extras], "priceUsd": a number, "priceReason": one sentence, "language": "${input.language}"}`,
  ]
    .filter((line) => line !== null)
    .join('\n');
}

async function outline(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  const problem = problemFrom(input.problem);
  if (!problem) {
    throw new ToolPermanentError('There is no problem to design for', undefined, { remediation: 'Type the problem, or bind "problem" to the Problem Finder\'s "top".' });
  }
  const problemText = [problem.title, problem.problem, problem.who && `Who: ${problem.who}`, problem.currentSolutions && `Today they: ${problem.currentSolutions}`, problem.productAngles.length ? `Angles: ${problem.productAngles.join('; ')}` : '']
    .filter(Boolean)
    .join('\n');
  await ctx.reportProgress(5, 'Designing the product');
  const lessons = await recentLessons(ctx);
  const answer = await write(ctx, {
    system: SYSTEM,
    prompt: outlinePrompt({ ...input, problemText }, lessons),
    model: input.model,
    credentialId: input.credentialId,
    band: [10, 90],
  });
  const parsed = extractJsonBy(answer.text, ['title', 'sections', 'promise', 'audience']);
  const result = parsed ? normaliseOutline(parsed, input.format) : null;
  if (!result || result.sections.length < 2) throw unreadable('an outline', answer.text);
  result.format = input.format;
  result.language = input.language;
  await ctx.reportProgress(100, result.title);
  return toolResult(
    { outline: result },
    { metadata: { provider: 'antigravity', account: answer.accountId, model: answer.effectiveModel, lessons: lessons.length }, metrics: { sections: result.sections.length } },
  );
}

export const outlineTool = defineTool({
  id: 'product.outline',
  name: 'Product Outline Generator',
  version: '1.0.0',
  description:
    'Turns a customer problem into a product outline — title, promise, audience, transformation, sections with goals, bonuses and a price — for a workbook, template pack, planner, ebook, checklist, guide or mini app.',
  category: 'product',
  inputSchema,
  outputSchema,
  timeoutMs: 8 * 60_000,
  retry: { attempts: 3, backoffMs: 20_000 },
  idempotent: true,
  resources: { pool: 'antigravity' },
  node: { icon: 'ListTree', brand: 'gemini' },
  healthCheck: unprobedHealth,
  execute: (input, ctx) => outline(input, ctx),
});
