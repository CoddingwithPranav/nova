import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { defineTool, ToolCancelledError } from '@homelab/tool-sdk';

const inputSchema = z.object({
  message: z.string().min(1).max(2000).describe('Text to echo back'),
  repeat: z.number().int().min(1).max(20).default(1).describe('How many times to repeat it'),
  delayMs: z
    .number()
    .int()
    .min(0)
    .max(10_000)
    .default(600)
    .describe('Pause between steps, to make progress visible'),
  saveArtifact: z.boolean().default(true).describe('Write the result as a text artifact'),
});

const outputSchema = z.object({
  message: z.string(),
  steps: z.number().int(),
  artifactId: z.string().nullable().describe('The id of the saved artifact, or null when none was written'),
});

/**
 * Reference implementation of the Tool contract, and the fixture the job
 * pipeline is verified against end to end: staged progress, cancellation, and
 * artifact writing, with no external service required.
 */
export const echoTool = defineTool({
  id: 'echo',
  name: 'Echo',
  version: '1.0.0',
  description: 'Repeats a message with simulated progress. Used to verify the job pipeline.',
  category: 'utility',
  inputSchema,
  outputSchema,

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const lines: string[] = [];

    for (let step = 0; step < input.repeat; step += 1) {
      if (ctx.signal.aborted) throw new ToolCancelledError(ctx.jobId);
      await delay(input.delayMs, undefined, { signal: ctx.signal }).catch(() => {
        throw new ToolCancelledError(ctx.jobId);
      });

      lines.push(`[${step + 1}/${input.repeat}] ${input.message}`);
      const percent = Math.round(((step + 1) / input.repeat) * 100);
      await ctx.reportProgress(percent, `Echoed ${step + 1} of ${input.repeat}`);
    }

    const body = lines.join('\n');
    let artifactId: string | null = null;

    if (input.saveArtifact) {
      const stored = await ctx.saveArtifact(Buffer.from(body, 'utf8'), {
        filename: 'echo.txt',
        kind: 'TEXT',
        mimeType: 'text/plain; charset=utf-8',
        metadata: { repeat: input.repeat },
      });
      artifactId = stored.id;
    }

    return { message: body, steps: input.repeat, artifactId };
  },
});

export default echoTool;
