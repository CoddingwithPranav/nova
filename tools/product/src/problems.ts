import { z } from 'zod';
import { defineTool, ui, type ToolContext } from '@homelab/tool-sdk';
import { productProblemSchema, toolResult, type ProductProblem } from '@homelab/shared';
import { extractJsonBy, extractJsonObjects, jsonStrings, unprobedHealth } from '@homelab/antigravity';
import { JSON_ONLY, normaliseProblem, problemsScope, unreadable, write, writerFields } from './common.js';

/**
 * Customer Problem Finder — the first node of a digital product.
 *
 * A product that sells solves a problem people already complain about and
 * already pay to fix. This asks Antigravity with web search on to read where
 * people complain — forums, Reddit, reviews, Q&A — and bring back problems
 * with the evidence quoted and linked, scored on pain and willingness to pay.
 * Problems already found for this niche are remembered (`ctx.memory`) and
 * asked to be avoided, so a scheduled run finds new ones.
 */

const inputSchema = z.object({
  niche: ui(z.string().min(3).max(500).describe('Who and what — "busy parents planning family meals", "freelance designers pricing work".'), {
    control: 'textarea',
  }),
  audience: z.string().max(500).optional().describe('Anything more about the buyer: age, job, country, budget.'),
  count: z.number().int().min(3).max(15).default(8).describe('How many problems to bring back.'),
  sources: ui(z.string().max(4000).optional().describe('Places to read first — URLs or community names, one per line (optional).'), {
    control: 'textarea',
  }),
  region: z.string().max(40).default('worldwide').describe('Where the buyers are.'),
  remember: z.boolean().default(true).describe('Remember these problems and look for new ones next time.'),
  ...writerFields,
});

const outputSchema = z.object({
  niche: z.string(),
  problems: z.array(productProblemSchema),
  /** The highest-scoring problem — what the outline node binds to by default. */
  top: productProblemSchema,
  researched: z.array(z.string()),
});

const SYSTEM =
  'You are a product researcher who finds problems people will pay to solve with a digital product (a workbook, template, planner, guide or small app). You read what real people write — forums, Reddit, reviews of existing products, Q&A sites, comments — and you quote them. You never invent a quote or a link; if you cannot find evidence for a problem, say so by leaving evidence empty and scoring it lower.';

export function problemsPrompt(input: { niche: string; audience?: string | undefined; count: number; sources?: string | undefined; region: string; language: string }, avoid: string[]): string {
  return [
    `Research the most painful, recurring problems for this audience, ${input.region}: ${input.niche}`,
    input.audience?.trim() ? `More about the buyer: ${input.audience.trim()}` : null,
    input.sources?.trim() ? `Read these first:\n${input.sources.trim()}` : null,
    avoid.length > 0 ? `Already found — bring back different problems:\n${avoid.map((title) => `- ${title}`).join('\n')}` : null,
    '',
    `Bring back ${input.count} distinct problems, most valuable first. Prefer problems that are specific, frequent, emotionally charged and where people already spend money or time on bad fixes. Write in ${input.language}.`,
    '',
    JSON_ONLY,
    '{"researched": [three to six short strings — where you looked], "problems": [objects, each {"title": the problem in under 10 words, "problem": two or three sentences in the buyer\'s own terms, "who": exactly who has it, "evidence": [up to four short real quotes or paraphrases from what you read], "sources": [the URLs you read them at], "currentSolutions": what they do about it today and why it falls short, "severity": 1-5, "willingnessToPay": 1-5, "productAngles": [two or three digital products that would fix it, each one line]}]}',
  ]
    .filter((line) => line !== null)
    .join('\n');
}

export function parseProblems(reply: string): { problems: ProductProblem[]; researched: string[] } {
  const wrapper = extractJsonBy(reply, ['researched', 'problems']);
  const researched = jsonStrings(wrapper?.['researched'], 8, 300);
  const seen = new Set<string>();
  const problems: ProductProblem[] = [];
  const candidates = Array.isArray(wrapper?.['problems']) ? (wrapper['problems'] as unknown[]) : extractJsonObjects(reply, ['title', 'problem']);
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    const problem = normaliseProblem(candidate as Record<string, unknown>);
    if (!problem) continue;
    const key = problem.title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    problems.push(problem);
  }
  problems.sort((a, b) => b.score - a.score);
  return { problems, researched };
}

async function find(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  await ctx.reportProgress(5, 'Reading what people complain about');
  const scope = problemsScope(input.niche);
  const remembered = input.remember ? await ctx.memory.recent(scope, 10).catch(() => []) : [];
  const avoid = remembered.flatMap((entry) => jsonStrings(entry.value['titles'], 20, 160)).slice(-40);

  const answer = await write(ctx, {
    system: SYSTEM,
    prompt: problemsPrompt(input, avoid),
    model: input.model,
    credentialId: input.credentialId,
    webSearch: true,
    band: [10, 85],
  });
  const { problems, researched } = parseProblems(answer.text);
  if (problems.length < Math.min(3, input.count)) throw unreadable('a list of problems', answer.text);

  const kept = problems.slice(0, input.count);
  if (input.remember) await ctx.memory.append(scope, { niche: input.niche, titles: kept.map((problem) => problem.title) });
  await ctx.reportProgress(100, `${kept.length} problems, top: ${kept[0]!.title}`);
  return toolResult(
    { niche: input.niche, problems: kept, top: kept[0]!, researched },
    {
      metadata: { provider: 'antigravity', account: answer.accountId, model: answer.effectiveModel, avoided: avoid.length },
      metrics: { problems: kept.length, topScore: kept[0]!.score },
    },
  );
}

export const problemsTool = defineTool({
  id: 'product.problems',
  name: 'Customer Problem Finder',
  version: '1.0.0',
  description:
    'Researches a niche on the web and brings back the problems people complain about and would pay to fix — each with quoted evidence, links, a pain and willingness-to-pay score, and product ideas. Remembers what it found so the next run finds new problems.',
  category: 'product',
  inputSchema,
  outputSchema,
  timeoutMs: 10 * 60_000,
  retry: { attempts: 3, backoffMs: 20_000 },
  idempotent: true,
  resources: { pool: 'antigravity' },
  node: { icon: 'SearchCheck', brand: 'gemini' },
  healthCheck: unprobedHealth,
  execute: (input, ctx) => find(input, ctx),
});
