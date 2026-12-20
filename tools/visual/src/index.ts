import { z } from 'zod';
import { asText, defineTool, ToolPermanentError, ToolTransientError, ui, type ToolContext } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import { antigravityCredentialField, askAntigravity, unprobedHealth } from '@homelab/antigravity';
import { extractHtml, fileNameFor, selfContained, titleOf } from './html.js';

/**
 * A visual, designed for the data in hand.
 *
 * Nova answered "what's the weather" with a sentence and a shelf card of raw
 * JSON. This node hands the data to Antigravity with a design brief and stores
 * the one self-contained HTML page it writes; the dashboard renders it in a
 * sandbox wherever a file is shown. The *model* decides the shape — a forecast
 * strip, a chart in inline SVG, a table, a card — which is the point: a new
 * kind of answer needs no new component, only data and a request.
 *
 * The page paints with a fixed set of CSS variables (`--bg`, `--accent`, …)
 * that `HtmlPreview` resolves from the current theme, so a visual follows all
 * ten themes the way every other surface does.
 */

const DESIGN_BRIEF = `You design one small, beautiful, self-contained HTML page that presents data to a person at a glance.

Rules — every one matters:
- Answer with ONE complete HTML document, <!doctype html> to </html>, and nothing else.
- Self-contained: inline <style> and inline <script> only. No external scripts, stylesheets, fonts, images or fetch calls — the page runs offline in a sandbox and anything external will not load. Draw charts and icons with inline SVG or CSS.
- Colours come ONLY from these CSS variables, which the host defines for the current theme: --bg, --panel, --panel-raised, --line, --text, --muted, --faint, --accent, --accent-2, --accent-3, --accent-4, --good, --warn, --bad. Never write a literal colour. Do not define these variables yourself.
- Background var(--bg); cards var(--panel) with 1px var(--line) borders and ~10px radius.
- Responsive from 320px to 900px wide; it is shown in a panel, not a full screen. No horizontal scroll. System font stack.
- Lead with the one number or fact that answers the request, large; supporting detail smaller beneath.
- Use the real values from the data. Never invent numbers that are not there; leave out what is missing.
- Give the document a short <title>.
- Subtle motion is welcome (a CSS fade or a bar growing in); nothing that loops forever.`;

const inputSchema = z.object({
  request: ui(z.string().min(1).max(2_000).describe('What the visual should show, in a sentence'), {
    control: 'textarea',
    placeholder: "Today's weather at home, with the next few hours",
  }),
  data: ui(z.unknown().optional().describe('The data to present — any upstream output, e.g. the weather node'), {
    control: 'textarea',
  }),
  style: z.string().max(1_000).optional().describe('Any direction on the look: "a single big card", "a bar chart"…'),
  credentialId: antigravityCredentialField,
});

const outputSchema = z.object({
  title: z.string(),
  file: z.object({
    type: z.literal('file'),
    artifactId: z.string(),
    filename: z.string(),
    mimeType: z.string(),
    size: z.number(),
  }),
});

/** Data is embedded whole up to here; past it the model gets a truncated copy. */
const MAX_DATA_CHARS = 30_000;

export const visualHtmlTool = defineTool({
  id: 'visual.html',
  name: 'Visual',
  description:
    'Designs a self-contained HTML visual — cards, charts, a forecast strip — for any data, through Antigravity. Shown rendered wherever a file is previewed.',
  version: '1.0.0',
  category: 'ai',
  inputSchema,
  outputSchema,
  timeoutMs: 6 * 60_000,
  retry: { attempts: 3, backoffMs: 15_000 },
  idempotent: false,
  resources: { pool: 'antigravity' },
  healthCheck: unprobedHealth,
  node: { icon: 'LayoutDashboard' },
  execute: async (raw, ctx: ToolContext) => {
    const input = raw as z.infer<typeof inputSchema>;
    const data = input.data === undefined ? '' : asText(input.data);
    const clipped = data.length > MAX_DATA_CHARS ? `${data.slice(0, MAX_DATA_CHARS)}\n…(truncated)` : data;

    await ctx.reportProgress(5, 'Designing the visual');
    const answer = await askAntigravity(ctx, {
      system: DESIGN_BRIEF,
      prompt: [
        `Request: ${input.request}`,
        input.style ? `Direction on the look: ${input.style}` : '',
        clipped ? `Data (JSON or text):\n${clipped}` : 'There is no data beyond the request.',
      ]
        .filter(Boolean)
        .join('\n\n'),
      credentialId: input.credentialId,
      onProgress: (percent, message) => ctx.reportProgress(Math.min(90, percent), message),
    });

    const extracted = extractHtml(answer.text);
    if (!extracted) {
      // The model answered in prose. A second attempt usually complies, and
      // nothing was spent that a retry repeats beyond the question itself.
      throw new ToolTransientError('The model did not answer with an HTML page');
    }
    const { html, removed } = selfContained(extracted);
    if (removed > 0) ctx.logger.info('Removed external resources from the visual', { removed });
    if (html.length > 2_000_000) {
      throw new ToolPermanentError('The visual came back larger than 2 MB', undefined, {
        remediation: 'Ask for something simpler, or pass less data.',
      });
    }

    const title = titleOf(html) ?? input.request.slice(0, 80);
    const filename = fileNameFor(title);
    const stored = await ctx.saveArtifact(Buffer.from(html, 'utf8'), {
      filename,
      kind: 'TEXT',
      mimeType: 'text/html; charset=utf-8',
      metadata: { visual: true, model: answer.effectiveModel },
    });

    await ctx.reportProgress(100, 'Designed');
    return toolResult(
      {
        title,
        file: {
          type: 'file' as const,
          artifactId: stored.id,
          filename: stored.filename,
          mimeType: stored.mimeType,
          size: stored.bytes,
        },
      },
      {
        metadata: { provider: 'antigravity', effectiveModel: answer.effectiveModel, account: answer.accountId },
        metrics: { characters: html.length, providerMs: answer.providerMs, removedExternal: removed },
      },
    );
  },
});
