import { z } from 'zod';
import { defineTool, ui } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import { findModel, imageAdapter, repoOf, IMAGE_MODELS } from '@homelab/kaggle';
import {
  assertSupported,
  commonFields,
  fileReferenceSchema,
  resolveKaggleCredential,
  runGeneration,
  shownFor,
  timeoutMinutesFor,
} from './common.js';

/**
 * Text to image, on Kaggle's GPUs.
 *
 * A separate node from video and speech, not a mode of one generic "Kaggle AI"
 * node. They are different workloads with different parameters, different
 * runtimes and — eventually — different accounts, and collapsing them would
 * mean a config panel where most fields are inapplicable most of the time.
 *
 * No `resources` are declared. The model runs on Kaggle's machine, so claiming
 * local VRAM would make this node queue behind work it does not compete with —
 * the same reasoning as the hosted AI nodes. What it *does* declare is
 * `concurrency: 1`, because the constraint is the Kaggle account, not this
 * machine.
 */

/** Applied only when the chosen model supports guidance at all. */
const DEFAULT_GUIDANCE = 7;

const inputSchema = z.object({
  prompt: ui(z.string().min(1).max(2000).describe('What to generate'), {
    control: 'textarea',
    placeholder: 'a lighthouse in a storm, oil painting',
  }),

  negativePrompt: ui(z.string().max(2000).optional().describe('What to avoid'), {
    control: 'textarea',
    showWhen: shownFor(IMAGE_MODELS, 'negativePrompt'),
  }),

  ...commonFields(IMAGE_MODELS, 'sdxl-base-1.0'),

  width: ui(
    z.number().int().min(256).max(1536).multipleOf(8).default(1024).describe('Width in pixels'),
    { control: 'number', showWhen: shownFor(IMAGE_MODELS, 'width') },
  ),
  height: ui(
    z.number().int().min(256).max(1536).multipleOf(8).default(1024).describe('Height in pixels'),
    { control: 'number', showWhen: shownFor(IMAGE_MODELS, 'height') },
  ),
  steps: ui(
    z.number().int().min(1).max(100).default(25).describe('Denoising steps. More is slower.'),
    { control: 'number', showWhen: shownFor(IMAGE_MODELS, 'steps') },
  ),
  /**
   * Deliberately without a Zod default.
   *
   * A `.default()` is applied by the parser whether or not the operator
   * touched the field, so a defaulted value is indistinguishable from a chosen
   * one — and the capability check would then reject every SDXL Turbo run for
   * a number nobody typed. Fields that only *some* models support stay
   * optional here and get their default in `execute`, where the model is known.
   */
  guidanceScale: ui(
    z.number().min(0).max(20).optional().describe('How closely to follow the prompt'),
    { control: 'number', showWhen: shownFor(IMAGE_MODELS, 'guidanceScale') },
  ),
  seed: ui(
    z.number().int().min(0).optional().describe('Fixes the result. Leave empty for random.'),
    { control: 'number', showWhen: shownFor(IMAGE_MODELS, 'seed') },
  ),
  count: ui(z.number().int().min(1).max(4).default(1).describe('How many images'), {
    control: 'number',
    showWhen: shownFor(IMAGE_MODELS, 'count'),
  }),
});

const outputSchema = z.object({
  success: z.boolean(),
  files: z.array(fileReferenceSchema),
  model: z.string(),
  jobId: z.string(),
  durationMs: z.number(),
});

export const kaggleImageTool = defineTool({
  id: 'kaggle.image',
  name: 'Kaggle Image Generation',
  version: '1.0.0',
  description: 'Generates images with Stable Diffusion on a Kaggle GPU notebook.',
  category: 'generation',
  inputSchema,
  outputSchema,
  // Cold starts queue behind other Kagglers and then install wheels, so the
  // SDK's 300s default is nowhere near enough. The node's own timeoutMinutes
  // is the real budget; this is the outer bound.
  timeoutMs: 60 * 60_000,
  // Two attempts, widely spaced. A third would mostly spend GPU quota.
  retry: { attempts: 2, backoffMs: 30_000 },
  idempotent: true,
  /**
   * One slot from the Kaggle pool, and no local capacity.
   *
   * This replaces `concurrency: 1`, which capped the whole lab at one run
   * however many accounts it had — the cap was keyed on the tool, not on the
   * account that is actually the scarce thing. A pool slot is a specific
   * credential, held exclusively, so two configured accounts run two
   * generations at once and a third job queues (docs/adr/0018).
   *
   * The model runs on Kaggle's machine, so claiming CPU, memory or VRAM here
   * would make these nodes queue behind local work they do not compete with.
   */
  resources: { pool: 'kaggle' },
  node: { icon: 'Image', brand: 'kaggle' },

  async healthCheck() {
    // Not probed. A health sweep that pushed a notebook would burn the
    // operator's weekly GPU hours; the credential's own Test button checks
    // reachability without spending any.
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    assertSupported(IMAGE_MODELS, input.model, {
      negativePrompt: input.negativePrompt,
      guidanceScale: input.guidanceScale,
    });

    const model = findModel(IMAGE_MODELS, input.model)!;

    const { files, execution } = await runGeneration({
      ctx,
      adapter: imageAdapter(input.model),
      artifactKind: 'IMAGE',
      credentialId: resolveKaggleCredential(ctx, input.credentialId),
      timeoutMinutes: input.timeoutMinutes ?? timeoutMinutesFor(model),
      params: {
        repo: repoOf(model),
        prompt: input.prompt,
        negative_prompt: input.negativePrompt ?? null,
        width: input.width,
        height: input.height,
        num_inference_steps: input.steps,
        // The default lives here, not in the schema, so it is only applied to
        // a model that actually has the control.
        guidance_scale: model.supports.includes('guidanceScale')
          ? (input.guidanceScale ?? DEFAULT_GUIDANCE)
          : null,
        seed: input.seed ?? null,
        count: input.count,
      },
    });

    return toolResult(
      {
        success: true,
        files,
        model: input.model,
        jobId: execution.jobId,
        durationMs: execution.durationMs,
      },
      {
        // Execution detail rides beside the output, not inside it: it is for
        // the run view, and putting it in `output` would widen the contract
        // workflows bind to.
        metadata: {
          provider: 'kaggle',
          kernelUrl: execution.kernelUrl,
          accelerator: model.accelerator,
          logTail: execution.logTail,
        },
        metrics: { imageCount: files.length, durationMs: execution.durationMs },
      },
    );
  },
});
