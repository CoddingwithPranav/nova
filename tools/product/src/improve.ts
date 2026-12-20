import { z } from 'zod';
import { defineTool, ToolPermanentError, ui, type ToolContext } from '@homelab/tool-sdk';
import { productDocumentSchema, toolResult, type ProductDocument, type ProductSection } from '@homelab/shared';
import { extractJsonBy, jsonStrings, jsonText, unprobedHealth } from '@homelab/antigravity';
import {
  documentAsText,
  documentFrom,
  JSON_ONLY,
  LESSONS_SCOPE,
  lessonsLine,
  normaliseSection,
  outlineFrom,
  recentLessons,
  unreadable,
  write,
  writerFields,
} from './common.js';
import { BLOCK_GUIDE } from './write-document.js';

/**
 * Product Improvement Agent: a quality report (and a person's feedback) in,
 * a better product out — and the lesson kept for every product after it.
 *
 * It rewrites only the parts with issues, one question per part (the same
 * reason the workbook writes a part at a time), and leaves the rest byte for
 * byte, so a good part is never made worse by a second pass. What it learned
 * is appended to `product:lessons` (ADR 0029), which the outline, workbook,
 * template and mini-app writers all read first — that is the "update its
 * knowledge" half: the next product starts where this one ended.
 */

const inputSchema = z.object({
  document: ui(z.unknown().describe('The product to improve — bind to the Quality Checker\'s "document" or the Workbook\'s.'), { control: 'json' }),
  report: ui(z.unknown().optional().describe('The Quality Checker\'s issues (or its whole output) — what gets fixed.'), { control: 'json' }),
  decision: z.string().max(20).optional().describe('The Quality Checker\'s decision. PASS with no feedback leaves the document as it is.'),
  feedback: ui(z.string().max(4000).optional().describe('What a person wants changed — an approval\'s comment, say.'), { control: 'textarea' }),
  outline: ui(z.unknown().optional().describe('The outline, so fixes keep to the promise (optional).'), { control: 'json' }),
  maxParts: z.number().int().min(1).max(14).default(6).describe('At most this many parts are rewritten.'),
  learn: z.boolean().default(true).describe('Remember the lessons so future products avoid these issues.'),
  skipWhenPassed: z.boolean().default(true).describe('Pass the document through unchanged when the Quality Checker said PASS and there is no feedback.'),
  ...writerFields,
});

const changeSchema = z.object({ part: z.string(), change: z.string() });

const outputSchema = z.object({
  document: productDocumentSchema,
  changes: z.array(changeSchema),
  lessons: z.array(z.string()),
  rewritten: z.number(),
});

interface Issue {
  severity: string;
  where: string;
  problem: string;
  fix: string;
}

export function issuesFrom(report: unknown): Issue[] {
  let raw: unknown = report;
  if (typeof raw === 'string') {
    const text = raw.trim();
    try {
      raw = JSON.parse(text);
    } catch {
      return text ? [{ severity: 'major', where: '', problem: text.slice(0, 2000), fix: '' }] : [];
    }
  }
  const list = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>)['issues'] : raw;
  return (Array.isArray(list) ? list : [])
    .map((entry) => (entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : null))
    .filter((entry): entry is Record<string, unknown> => entry !== null)
    .map((entry) => ({ severity: jsonText(entry['severity'], 20) || 'minor', where: jsonText(entry['where'], 200), problem: jsonText(entry['problem'], 800), fix: jsonText(entry['fix'], 800) }))
    .filter((issue) => issue.problem !== '');
}

/** Whether the report is a Quality Checker's PASS — so a straight-line graph can always run this node. */
export function passed(report: unknown): boolean {
  return Boolean(report && typeof report === 'object' && (report as Record<string, unknown>)['decision'] === 'PASS');
}

/** Which parts an issue names; an issue naming no part applies to all of them. */
export function partsToFix(document: ProductDocument, issues: Issue[], feedback: string, maxParts: number): number[] {
  const hits = new Map<number, number>();
  const weight = (severity: string) => (severity === 'critical' ? 5 : severity === 'major' ? 3 : 1);
  for (const issue of issues) {
    const where = issue.where.toLowerCase();
    const matched = document.sections.map((section, index) => ({ index, heading: section.heading.toLowerCase() })).filter(({ heading, index }) => where && (where.includes(heading) || heading.includes(where) || where.includes(`part ${index + 1}`)));
    const targets = matched.length > 0 ? matched.map(({ index }) => index) : document.sections.map((_, index) => index);
    for (const index of targets) hits.set(index, (hits.get(index) ?? 0) + weight(issue.severity) / (matched.length > 0 ? 1 : document.sections.length));
  }
  if (feedback.trim() && hits.size === 0) document.sections.forEach((_, index) => hits.set(index, 1));
  return [...hits.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxParts)
    .map(([index]) => index)
    .sort((a, b) => a - b);
}

const SYSTEM =
  'You improve digital products. You fix exactly what the review found — nothing more — and keep what already works. You write the real content in typed JSON blocks, never a description of it.';

async function improve(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  const document = documentFrom(input.document);
  if (!document) throw new ToolPermanentError('There is no document to improve', undefined, { remediation: 'Bind "document" to the Quality Checker or the Workbook Generator.' });
  const issues = issuesFrom(input.report);
  const feedback = input.feedback?.trim() ?? '';
  if ((issues.length === 0 || (input.skipWhenPassed && (input.decision === 'PASS' || passed(input.report)))) && !feedback) {
    await ctx.reportProgress(100, input.decision === 'PASS' || passed(input.report) ? 'It passed — nothing to improve' : 'Nothing to improve');
    return toolResult({ document, changes: [], lessons: [], rewritten: 0 });
  }
  const outline = outlineFrom(input.outline);
  const lessons = await recentLessons(ctx);
  const targets = partsToFix(document, issues, feedback, input.maxParts);
  const saved = ctx.checkpoint.previous;
  const rewritten: Record<string, ProductSection> = saved?.['title'] === document.title && saved['parts'] && typeof saved['parts'] === 'object' ? { ...(saved['parts'] as Record<string, ProductSection>) } : {};
  const changes: { part: string; change: string }[] = Array.isArray(saved?.['changes']) ? (saved['changes'] as { part: string; change: string }[]) : [];
  const issueText = issues.map((issue) => `- [${issue.severity}] ${issue.where || 'whole product'}: ${issue.problem}${issue.fix ? ` → ${issue.fix}` : ''}`).join('\n');

  for (const [step, index] of targets.entries()) {
    if (rewritten[String(index)]) continue;
    const section = document.sections[index]!;
    const from = 5 + Math.round((step * 80) / targets.length);
    await ctx.reportProgress(from, `Improving part ${index + 1}: ${section.heading}`);
    const prompt = [
      `Product: "${document.title}" — ${document.subtitle}.${outline ? ` Promise: ${outline.promise}` : ''}`,
      `Improve part ${index + 1} of ${document.sections.length}, "${section.heading}".`,
      issueText ? `The review found:\n${issueText}` : null,
      feedback ? `The owner asked for:\n${feedback}` : null,
      lessonsLine(lessons),
      '',
      'The part as it is now:',
      JSON.stringify(section),
      '',
      `Rewrite this part so every issue that concerns it is fixed. Keep its heading unless an issue says otherwise. Write in ${document.language}.`,
      BLOCK_GUIDE,
      '',
      JSON_ONLY,
      '{"heading": string, "intro": string, "blocks": [blocks], "changed": one sentence on what you changed}',
    ]
      .filter((line) => line !== null)
      .join('\n');
    const answer = await write(ctx, { system: SYSTEM, prompt, model: input.model, credentialId: input.credentialId, band: [from, from + Math.round(80 / targets.length)] });
    const parsed = extractJsonBy(answer.text, ['heading', 'intro', 'blocks', 'changed']);
    const better = parsed ? normaliseSection(parsed) : null;
    if (!better || better.blocks.length < 2) throw unreadable(`an improved part ${index + 1}`, answer.text);
    rewritten[String(index)] = better;
    changes.push({ part: better.heading, change: jsonText(parsed?.['changed'], 500) || 'Rewritten to address the review.' });
    await ctx.checkpoint.save({ title: document.title, parts: rewritten, changes });
  }

  const improved: ProductDocument = { ...document, sections: document.sections.map((section, index) => rewritten[String(index)] ?? section) };

  let learned: string[] = [];
  if (input.learn) {
    await ctx.reportProgress(88, 'Writing down what to do differently next time');
    const answer = await write(ctx, {
      system: 'You turn one product review into general rules that make the next product better. Each rule is one short imperative sentence that would apply to a different product too — never specific to this one.',
      prompt: [`Review of "${document.title}":`, issueText || '(none)', feedback ? `Owner feedback: ${feedback}` : '', lessonsLine(lessons) ?? '', '', JSON_ONLY, '{"lessons": [up to five new rules, none that repeat the existing lessons]}'].join('\n'),
      model: input.model,
      credentialId: input.credentialId,
      band: [88, 97],
    });
    learned = jsonStrings(extractJsonBy(answer.text, ['lessons'])?.['lessons'], 5, 300);
    if (learned.length > 0) await ctx.memory.append(LESSONS_SCOPE, { product: document.title, lessons: learned });
  }

  await ctx.checkpoint.clear();
  await ctx.reportProgress(100, `${targets.length} parts improved`);
  ctx.logger.debug(`Improved document:\n${documentAsText(improved, 4000)}`);
  return toolResult({ document: improved, changes, lessons: learned, rewritten: targets.length }, { metrics: { rewritten: targets.length, issues: issues.length, lessons: learned.length } });
}

export const improveTool = defineTool({
  id: 'product.improve',
  name: 'Product Improvement Agent',
  version: '1.0.0',
  description:
    'Fixes what the Quality Checker (or a person) found — rewriting only the parts with issues and keeping the rest — and remembers the lessons, so every later outline, workbook, template and mini app avoids the same mistakes.',
  category: 'product',
  inputSchema,
  outputSchema,
  timeoutMs: 40 * 60_000,
  retry: { attempts: 3, backoffMs: 30_000 },
  idempotent: true,
  resources: { pool: 'antigravity' },
  node: { icon: 'Wand2', brand: 'gemini' },
  healthCheck: unprobedHealth,
  execute: (input, ctx) => improve(input, ctx),
});
