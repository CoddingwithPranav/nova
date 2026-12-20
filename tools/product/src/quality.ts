import { z } from 'zod';
import { defineTool, fileReference, ToolPermanentError, ui, type ToolContext } from '@homelab/tool-sdk';
import {
  productDocumentSchema,
  QUALITY_DECISIONS,
  qualityIssueSchema,
  toolResult,
  type ProductDocument,
  type ProductOutline,
  type QualityIssue,
} from '@homelab/shared';
import { screenshotPages } from '@homelab/browser';
import { extractJsonBy, jsonNumber, jsonStrings, jsonText } from '@homelab/antigravity';
import { documentAsText, documentFrom, documentStats, JSON_ONLY, outlineFrom, readArtifactText, unreadable, write, writerFields } from './common.js';
import { DEFAULT_PRINT, renderDocument } from './print.js';

/**
 * Product Quality Checker: would a stranger who paid for this be glad they did?
 *
 * Two kinds of check. The rules here are counted, not judged — empty parts, a
 * workbook with nothing to write in, placeholder text, a part the outline
 * promised and the document forgot. Then the model *reads* it, and *looks* at
 * it: the pages are screenshotted top to bottom and attached, so an
 * overflowing table or a cramped page counts against it the way it would for
 * a buyer. The decision is `PASS` or `REVISE`, and edges route on it
 * (ADR 0019) — `REVISE` goes to the Improvement Agent.
 */

const inputSchema = z.object({
  document: ui(z.unknown().optional().describe('The product document — bind to the Workbook or Template Generator\'s "document".'), { control: 'json' }),
  htmlFile: fileReference({ kinds: ['TEXT', 'OTHER'], describe: 'Or an HTML file to check — a Mini App, or a laid-out page.' }).optional(),
  outline: ui(z.unknown().optional().describe('The outline it was written from, to check every promise was kept (optional).'), { control: 'json' }),
  passScore: z.number().int().min(40).max(100).default(75).describe('The score at or above which it passes.'),
  look: z.boolean().default(true).describe('Screenshot the pages and let the reviewer see them, not only read them.'),
  ...writerFields,
});

const outputSchema = z.object({
  decision: z.enum(QUALITY_DECISIONS),
  score: z.number(),
  verdict: z.string(),
  strengths: z.array(z.string()),
  issues: z.array(qualityIssueSchema),
  checks: z.record(z.string(), z.number()),
  /** The document checked, passed through so the next node binds to one place. */
  document: productDocumentSchema.optional(),
});

const SEVERITY_COST: Record<QualityIssue['severity'], number> = { critical: 25, major: 8, minor: 2 };

/** The counted checks. Pure, so each rule is a test. */
export function ruleIssues(document: ProductDocument, outline: ProductOutline | null): QualityIssue[] {
  const issues: QualityIssue[] = [];
  const stats = documentStats(document);
  const add = (severity: QualityIssue['severity'], area: string, where: string, problem: string, fix: string) => issues.push({ severity, area, where, problem, fix });

  if (!document.introduction.trim()) add('major', 'completeness', 'Introduction', 'There is no welcome or how-to-use page.', 'Add a short introduction that says what the buyer will get and how to use it.');
  if (!document.closing.trim()) add('minor', 'completeness', 'Closing', 'It ends abruptly, with no next steps.', 'Add a closing page with next steps.');
  if ((document.format === 'workbook' || document.format === 'planner') && stats['exercises']! + stats['trackers']! === 0) {
    add('critical', 'usefulness', 'Whole product', `A ${document.format} with nothing to fill in.`, 'Add exercises with writing lines or trackers to every part.');
  }
  const headings = new Set<string>();
  for (const section of document.sections) {
    const key = section.heading.trim().toLowerCase();
    if (headings.has(key)) add('major', 'structure', section.heading, 'Two parts share this heading.', 'Merge them or give each a distinct heading and purpose.');
    headings.add(key);
    if (section.blocks.length < 2) add('major', 'completeness', section.heading, 'This part is nearly empty.', 'Give it an explanation and at least one thing to do.');
    const text = JSON.stringify(section);
    if (/lorem ipsum|\[insert|\bTODO\b|\bTBD\b|placeholder/i.test(text)) add('critical', 'accuracy', section.heading, 'Placeholder text was left in.', 'Replace every placeholder with real content.');
  }
  if (outline) {
    const written = document.sections.map((section) => section.heading.toLowerCase());
    for (const planned of outline.sections) {
      const words = planned.heading.toLowerCase().split(/\W+/).filter((word) => word.length > 3);
      const found = written.some((heading) => words.length === 0 || words.some((word) => heading.includes(word)));
      if (!found) add('major', 'promise', planned.heading, 'The outline promised this part and the document does not have it.', `Write the part "${planned.heading}".`);
    }
  }
  if (stats['words']! < 400 * Math.max(1, document.sections.length) * 0.4) add('minor', 'depth', 'Whole product', 'It is thin for what it promises.', 'Add worked examples and more specific guidance to each part.');
  return issues;
}

export function scoreWith(modelScore: number, rules: QualityIssue[]): number {
  const penalty = rules.reduce((total, issue) => total + SEVERITY_COST[issue.severity], 0);
  return Math.max(0, Math.min(100, Math.round(modelScore - penalty)));
}

const SYSTEM =
  'You are a demanding reviewer of paid digital products — workbooks, templates, planners, guides and small apps. You judge them as a buyer who paid would: does it keep its promise, is it clear, specific and complete, is it pleasant and easy to use, is anything wrong, confusing, generic or padded. You are specific about where each issue is and exactly how to fix it.';

export function parseReview(reply: string): { score: number; verdict: string; strengths: string[]; issues: QualityIssue[]; checks: Record<string, number> } | null {
  const json = extractJsonBy(reply, ['score', 'verdict', 'issues', 'checks']);
  if (!json || json['score'] === undefined) return null;
  const issues: QualityIssue[] = (Array.isArray(json['issues']) ? json['issues'] : [])
    .map((entry) => (entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : null))
    .filter((entry): entry is Record<string, unknown> => entry !== null)
    .map((entry) => {
      const severity = jsonText(entry['severity'], 20).toLowerCase();
      return {
        severity: (severity === 'critical' || severity === 'major' ? severity : 'minor') as QualityIssue['severity'],
        area: jsonText(entry['area'], 60) || 'general',
        where: jsonText(entry['where'], 200),
        problem: jsonText(entry['problem'], 800),
        fix: jsonText(entry['fix'], 800),
      };
    })
    .filter((issue) => issue.problem !== '')
    .slice(0, 30);
  const checks: Record<string, number> = {};
  if (json['checks'] && typeof json['checks'] === 'object') {
    for (const [key, value] of Object.entries(json['checks'] as Record<string, unknown>)) checks[key.slice(0, 40)] = jsonNumber(value, 0, 10, 5);
  }
  return { score: jsonNumber(json['score'], 0, 100, 50), verdict: jsonText(json['verdict'], 1000), strengths: jsonStrings(json['strengths'], 8, 300), issues, checks };
}

async function check(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  const document = documentFrom(input.document);
  const outline = outlineFrom(input.outline);
  let html: string;
  let content: string;
  if (document) {
    html = renderDocument(document, { ...DEFAULT_PRINT, webFonts: false });
    content = documentAsText(document);
  } else if (input.htmlFile) {
    html = (await readArtifactText(ctx, input.htmlFile, 'htmlFile')).text;
    content = html.length > 60_000 ? `${html.slice(0, 60_000)}\n…(truncated)` : html;
  } else {
    throw new ToolPermanentError('There is nothing to check', undefined, { remediation: 'Bind "document" to the Workbook or Template Generator, or pick an HTML file.' });
  }

  const rules = document ? ruleIssues(document, outline) : [];
  let images: { type: 'image_url'; image_url: { url: string } }[] = [];
  if (input.look) {
    await ctx.reportProgress(10, 'Looking at the pages');
    const shots = await screenshotPages(html, { width: 900, height: 1200, maxShots: 6 }).catch((error: unknown) => {
      ctx.logger.warn(`Could not screenshot the pages: ${error instanceof Error ? error.message : String(error)}`);
      return [] as Buffer[];
    });
    images = shots.map((shot) => ({ type: 'image_url' as const, image_url: { url: `data:image/jpeg;base64,${shot.toString('base64')}` } }));
  }

  await ctx.reportProgress(25, 'Reviewing it as a buyer would');
  const prompt = [
    outline ? `It was meant to deliver: ${outline.promise} For: ${outline.audience}. Planned parts: ${outline.sections.map((section) => section.heading).join('; ')}.` : null,
    images.length > 0 ? `${images.length} screenshots of its pages are attached, top to bottom — judge the design and layout from them.` : null,
    rules.length > 0 ? `Automatic checks already found:\n${rules.map((issue) => `- [${issue.severity}] ${issue.where}: ${issue.problem}`).join('\n')}` : null,
    '',
    document ? 'The product:' : 'The product (an HTML app — read its code as a user would experience it):',
    content,
    '',
    JSON_ONLY,
    '{"score": 0-100 overall, "verdict": two sentences, "strengths": [up to five], "issues": [{"severity": "critical"|"major"|"minor", "area": promise|clarity|accuracy|completeness|design|usability|accessibility|pricing, "where": which part, "problem": what is wrong, "fix": exactly what to change}], "checks": {"promise": 0-10, "clarity": 0-10, "specificity": 0-10, "completeness": 0-10, "design": 0-10, "usability": 0-10}}',
  ]
    .filter((line) => line !== null)
    .join('\n');
  const answer = await write(ctx, { system: SYSTEM, prompt, model: input.model, credentialId: input.credentialId, images, band: [25, 92] });
  const review = parseReview(answer.text);
  if (!review) throw unreadable('a review', answer.text);

  const issues = [...rules, ...review.issues];
  const score = scoreWith(review.score, rules);
  const decision: 'PASS' | 'REVISE' = score >= input.passScore && !issues.some((issue) => issue.severity === 'critical') ? 'PASS' : 'REVISE';
  await ctx.reportProgress(100, `${decision} — ${score}/100`);
  return toolResult(
    { decision, score, verdict: review.verdict, strengths: review.strengths, issues, checks: { ...review.checks, ...(document ? documentStats(document) : {}) }, ...(document ? { document } : {}) },
    {
      metadata: { provider: 'antigravity', account: answer.accountId, model: answer.effectiveModel, screenshots: images.length },
      metrics: { score, issues: issues.length, critical: issues.filter((issue) => issue.severity === 'critical').length },
    },
  );
}

export const qualityTool = defineTool({
  id: 'product.quality',
  name: 'Product Quality Checker',
  version: '1.0.0',
  description:
    'Reviews a product as a paying buyer would — reads it and looks at screenshots of its pages — plus automatic checks for empty parts, placeholders and broken promises. Scores it, lists every issue with its fix, and decides PASS or REVISE so the workflow can route to the Improvement Agent.',
  category: 'product',
  inputSchema,
  outputSchema,
  timeoutMs: 10 * 60_000,
  retry: { attempts: 3, backoffMs: 20_000 },
  idempotent: true,
  resources: { pool: 'antigravity', memoryMb: 700, cpuCores: 1 },
  node: { icon: 'BadgeCheck', brand: 'gemini' },
  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },
  execute: (input, ctx) => check(input, ctx),
});
