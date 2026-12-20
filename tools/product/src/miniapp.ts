import { z } from 'zod';
import { artifactIdOf, defineTool, fileReference, ToolPermanentError, ui, type ToolContext } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import { extractHtml, fileNameFor, selfContained, titleOf, unprobedHealth } from '@homelab/antigravity';
import { fileOutputSchema, lessonsLine, outlineFrom, readArtifactText, recentLessons, saveFile, unreadable, write, writerFields } from './common.js';

/**
 * Build Mini App: a small interactive tool a buyer opens in a browser — a
 * calculator, a quiz, a planner that remembers, a generator.
 *
 * One self-contained HTML file with inline CSS and JavaScript, which is both
 * the product (it works offline, double-clicked from a download) and its own
 * preview (the dashboard renders it in its sandbox, `HtmlPreview`). A
 * multi-file app with a build step belongs to the coding-agent nodes
 * (`claude.code`, `codex.code`), which run in a sandbox with a live preview.
 */

const SYSTEM = `You build small, polished, genuinely useful single-page web apps that people pay for.

Rules — every one matters:
- Answer with ONE complete HTML document, <!doctype html> to </html>, and nothing else.
- Self-contained: inline <style> and inline <script> only. No external scripts, stylesheets, fonts, images or network calls — it must work offline when opened from a file.
- Save the user's data with localStorage (wrapped in try/catch) so it is there next time; include a clear "Reset" control.
- Accessible: labels on every input, keyboard usable, visible focus, sufficient contrast.
- Responsive from 320px to desktop; no horizontal scroll. A clean, modern look with one accent colour and the system font stack.
- Include export where it makes sense (copy to clipboard, download as CSV/JSON, print).
- Validate input and never throw an uncaught error. Give the document a short <title>.`;

const inputSchema = z.object({
  idea: ui(z.string().min(3).max(3000).describe('What the app does — "a meal-plan generator that builds a shopping list", "a savings-goal calculator".'), {
    control: 'textarea',
  }),
  outline: ui(z.unknown().optional().describe('A product outline to build the app for (optional) — its promise and sections become features.'), { control: 'json' }),
  style: z.string().max(500).default('').describe('Look and feel — "soft pastel, rounded", "dark and minimal".'),
  ...writerFields,
});

const outputSchema = z.object({
  title: z.string(),
  app: fileOutputSchema,
  /** How much was stripped because it would not load offline. */
  removedExternal: z.number(),
});

async function miniapp(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  if (!input.idea.trim()) throw new ToolPermanentError('Say what the app should do');
  const outline = outlineFrom(input.outline);
  const lessons = await recentLessons(ctx);
  await ctx.reportProgress(5, 'Building the app');
  const prompt = [
    `Build this app: ${input.idea.trim()}`,
    outline ? `It is part of the product "${outline.title}" — ${outline.promise}. For: ${outline.audience}. Features should follow its parts: ${outline.sections.map((section) => section.heading).join('; ')}.` : null,
    input.style.trim() ? `Look and feel: ${input.style.trim()}` : null,
    `All text in ${input.language}.`,
    lessonsLine(lessons),
  ]
    .filter((line) => line !== null)
    .join('\n');
  const answer = await write(ctx, { system: SYSTEM, prompt, model: input.model, credentialId: input.credentialId, band: [10, 90] });
  const extracted = extractHtml(answer.text);
  if (!extracted || !/<script[\s>]/i.test(extracted)) throw unreadable('a working HTML app', answer.text);
  const { html, removed } = selfContained(extracted);
  const title = titleOf(html) ?? outline?.title ?? 'Mini app';
  const app = await saveFile(ctx, html, { filename: fileNameFor(title), mimeType: 'text/html; charset=utf-8', kind: 'TEXT', metadata: { product: title, role: 'mini-app' } });
  await ctx.reportProgress(100, title);
  return toolResult({ title, app, removedExternal: removed }, { metadata: { provider: 'antigravity', account: answer.accountId, model: answer.effectiveModel }, metrics: { bytes: app.size } });
}

export const miniappTool = defineTool({
  id: 'product.miniapp',
  name: 'Build Mini App',
  version: '1.0.0',
  description:
    'Builds a small interactive web app — a calculator, quiz, planner or generator — as one self-contained HTML file that works offline, saves its data and previews right here. For multi-file apps with a live preview, use the Claude Code or Codex nodes.',
  category: 'product',
  inputSchema,
  outputSchema,
  timeoutMs: 10 * 60_000,
  retry: { attempts: 3, backoffMs: 20_000 },
  idempotent: true,
  resources: { pool: 'antigravity' },
  node: { icon: 'AppWindow', brand: 'gemini' },
  healthCheck: unprobedHealth,
  execute: (input, ctx) => miniapp(input, ctx),
});

// ---- Fix Mini App ------------------------------------------------------------

const FIX_SYSTEM = `${SYSTEM}

You are fixing an app that already exists. Change only what the problem needs: keep its look,
its features, its text and — above all — its localStorage keys and data shape, so what the
user has already saved still loads. Answer with the whole corrected document, not a diff.`;

/** The largest app handed back to the model: a mini app is one small file, and a huge one is not one of ours. */
const MAX_APP_CHARS = 400_000;

const fixInputSchema = z.object({
  app: fileReference({ kinds: ['TEXT', 'OTHER'], describe: 'The mini app to fix — its HTML file.' }),
  problem: ui(z.string().min(3).max(3000).describe('What is wrong, as you would say it — "the total does not update when I delete a row", "the Reset button does nothing".'), {
    control: 'textarea',
  }),
  ...writerFields,
});

async function fixMiniapp(input: z.infer<typeof fixInputSchema>, ctx: ToolContext) {
  if (!input.problem.trim()) throw new ToolPermanentError('Say what is wrong with the app');
  const current = await readArtifactText(ctx, input.app, 'app');
  if (!/<script[\s>]/i.test(current.text)) throw new ToolPermanentError('That file is not a mini app — it has no script to fix.');
  if (current.text.length > MAX_APP_CHARS) throw new ToolPermanentError(`That app is ${Math.round(current.text.length / 1000)} kB — too large to fix here. Use the Claude Code or Codex node.`);
  await ctx.reportProgress(5, 'Fixing the app');
  const prompt = [`The problem: ${input.problem.trim()}`, `All text stays in ${input.language}.`, 'The app as it is now:', current.text].join('\n\n');
  const answer = await write(ctx, { system: FIX_SYSTEM, prompt, model: input.model, credentialId: input.credentialId, band: [10, 90] });
  const extracted = extractHtml(answer.text);
  if (!extracted || !/<script[\s>]/i.test(extracted)) throw unreadable('a working HTML app', answer.text);
  const { html, removed } = selfContained(extracted);
  const title = titleOf(html) ?? titleOf(current.text) ?? 'Mini app';
  const app = await saveFile(ctx, html, {
    filename: fileNameFor(title),
    mimeType: 'text/html; charset=utf-8',
    kind: 'TEXT',
    metadata: { product: title, role: 'mini-app', fixedFrom: artifactIdOf(input.app), fix: input.problem.trim().slice(0, 500) },
  });
  await ctx.reportProgress(100, `${title} — fixed`);
  return toolResult({ title, app, removedExternal: removed }, { metadata: { provider: 'antigravity', account: answer.accountId, model: answer.effectiveModel }, metrics: { bytes: app.size } });
}

export const miniappFixTool = defineTool({
  id: 'product.miniapp.fix',
  name: 'Fix Mini App',
  version: '1.0.0',
  description:
    'Fixes a bug in a mini app from Build Mini App: describe what is wrong and it returns the whole app corrected, keeping its look, features and saved data. Saved apps (Apps on the phone and the web) use it from "Fix a bug".',
  category: 'product',
  inputSchema: fixInputSchema,
  outputSchema,
  timeoutMs: 10 * 60_000,
  retry: { attempts: 3, backoffMs: 20_000 },
  idempotent: true,
  resources: { pool: 'antigravity' },
  node: { icon: 'Wrench', brand: 'gemini' },
  healthCheck: unprobedHealth,
  execute: (input, ctx) => fixMiniapp(input, ctx),
});
