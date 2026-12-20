import { z } from 'zod';
import { defineTool, ToolPermanentError, ui } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import {
  findModel,
  repoOf,
  framesAreLegal,
  nearestLegalFrames,
  videoAdapter,
  VIDEO_MODELS,
  VIDEO_SHAPES,
  videoFpsBounds,
  videoFrameBounds,
} from '@homelab/kaggle';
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
 * Text to video, on Kaggle's GPUs.
 *
 * Its own node rather than a mode of the image one. The parameters barely
 * overlap, the runtime is three to five times longer, and the models'
 * constraints are hard: each produces one fixed resolution. Width and height
 * are therefore *not offered at all* — a field that accepts 1024 and silently
 * produces 720 is worse than no field.
 *
 * None of frames, fps, steps or guidance carries a Zod `.default()`, because
 * the right value differs per model and Zod applies a default whether or not
 * the operator touched the field. Unset means "use the model's shape", and
 * `VIDEO_SHAPES` supplies it in `execute` where the model is known.
 */

const FRAME_BOUNDS = videoFrameBounds();
const FPS_BOUNDS = videoFpsBounds();

const inputSchema = z.object({
  prompt: ui(z.string().min(1).max(2000).describe('What to generate'), {
    control: 'textarea',
    placeholder: 'a paper boat drifting down a rain gutter',
  }),

  negativePrompt: ui(z.string().max(2000).optional().describe('What to avoid'), {
    control: 'textarea',
    showWhen: shownFor(VIDEO_MODELS, 'negativePrompt'),
  }),

  ...commonFields(VIDEO_MODELS, 'wan2.1-t2v-1.3b'),

  // Bounds from the registry, not literals: these have to be the *union*
  // across every model, and the per-model lattice is checked in `execute`
  // where the model is known. A hand-written `.max(81)` survived the addition
  // of LTX-Video, which goes to 161, and rejected a legal request before the
  // capability check ever saw it.
  frames: ui(
    z
      .number()
      .int()
      .min(FRAME_BOUNDS.min)
      .max(FRAME_BOUNDS.max)
      .optional()
      .describe('How many frames. Each model accepts its own counts; leave empty for its best.'),
    { control: 'number', showWhen: shownFor(VIDEO_MODELS, 'frames') },
  ),
  fps: ui(
    z
      .number()
      .int()
      .min(FPS_BOUNDS.min)
      .max(FPS_BOUNDS.max)
      .optional()
      .describe('Playback rate of the written file'),
    { control: 'number', showWhen: shownFor(VIDEO_MODELS, 'fps') },
  ),
  steps: ui(
    z.number().int().min(1).max(100).optional().describe('Denoising steps. More is slower.'),
    { control: 'number', showWhen: shownFor(VIDEO_MODELS, 'steps') },
  ),
  guidanceScale: ui(
    z.number().min(0).max(20).optional().describe('How closely to follow the prompt'),
    { control: 'number', showWhen: shownFor(VIDEO_MODELS, 'guidanceScale') },
  ),
  seed: ui(
    z.number().int().min(0).optional().describe('Fixes the result. Leave empty for random.'),
    { control: 'number', showWhen: shownFor(VIDEO_MODELS, 'seed') },
  ),

  /**
   * Your own notebook, on your own Kaggle account.
   *
   * Shown only for the "Custom Kaggle notebook" model. It runs through the
   * same executor as the built-in templates, so it inherits the run marker,
   * the parameters cell, artifact streaming, admission and the worker pool —
   * none of which a notebook launched by hand has.
   */
  notebookBody: ui(
    z
      .string()
      .max(20_000)
      .optional()
      .describe(
        'Python. Your parameters arrive as PARAMS; write a .mp4 into /kaggle/working.',
      ),
    {
      control: 'code',
      language: 'python',
      showWhen: { field: 'model', equals: ['custom'] },
    },
  ),
  pipInstall: ui(
    z
      .string()
      .max(2000)
      .optional()
      .describe('Packages to pip install first, one per line. Pin them.'),
    { control: 'textarea', showWhen: { field: 'model', equals: ['custom'] } },
  ),
});

const outputSchema = z.object({
  success: z.boolean(),
  files: z.array(fileReferenceSchema),
  model: z.string(),
  jobId: z.string(),
  durationMs: z.number(),
  frames: z.number(),
  fps: z.number(),
});

export const kaggleVideoTool = defineTool({
  id: 'kaggle.video',
  name: 'Kaggle Video Generation',
  version: '1.0.0',
  description: 'Generates short video clips with Wan, CogVideoX or AnimateDiff on a Kaggle GPU.',
  category: 'generation',
  inputSchema,
  outputSchema,
  // Video is the long one. Even with model offload rather than sequential,
  // CogVideoX on a T4 runs for the better part of an hour before Kaggle's own
  // queue is counted.
  timeoutMs: 90 * 60_000,
  retry: { attempts: 2, backoffMs: 60_000 },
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
  node: { icon: 'Clapperboard', brand: 'kaggle' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    assertSupported(VIDEO_MODELS, input.model, {
      negativePrompt: input.negativePrompt,
      frames: input.frames,
      fps: input.fps,
      steps: input.steps,
      guidanceScale: input.guidanceScale,
      seed: input.seed,
    });

    const model = findModel(VIDEO_MODELS, input.model)!;
    const shape = VIDEO_SHAPES[input.model]!;

    // Checked in execute rather than with a Zod refinement, for the same
    // reason every other capability gate is: a graph can be imported or
    // hand-edited, and a refinement spanning two fields fires on the
    // half-filled form as the operator types.
    if (input.model === 'custom' && !input.notebookBody?.trim()) {
      throw new ToolPermanentError(
        'The custom notebook model needs a notebook body.',
        undefined,
        {
          remediation:
            'Paste the Python to run into "Notebook body" on this node, or pick one of the built-in models.',
        },
      );
    }

    // Checked here rather than left to the notebook: an illegal frame count
    // raises inside the pipeline *after* the weights have loaded, so the
    // operator pays twenty minutes of GPU quota to learn they typed 20.
    const frames = input.frames ?? shape.frames;
    if (!framesAreLegal(shape, frames)) {
      throw new ToolPermanentError(`${model.label} cannot generate ${frames} frames.`, undefined, {
        remediation:
          shape.exact !== undefined
            ? `It is trained at exactly ${shape.exact} frames. Use ${shape.exact}.`
            : `It accepts ${shape.minFrames}-${shape.maxFrames} frames in steps of ` +
              `${shape.stride} from 1. The nearest legal value is ` +
              `${nearestLegalFrames(shape, frames)}.`,
      });
    }

    const fps = input.fps ?? shape.fps;

    const { files, execution } = await runGeneration({
      ctx,
      adapter: videoAdapter(
        input.model,
        input.model === 'custom'
          ? {
              body: input.notebookBody ?? '',
              pipInstall: (input.pipInstall ?? '')
                .split('\n')
                .map((line) => line.trim())
                .filter(Boolean),
            }
          : undefined,
      ),
      artifactKind: 'VIDEO',
      credentialId: resolveKaggleCredential(ctx, input.credentialId),
      timeoutMinutes: input.timeoutMinutes ?? timeoutMinutesFor(model),
      params: {
        repo: repoOf(model),
        prompt: input.prompt,
        negative_prompt: input.negativePrompt ?? null,
        num_frames: frames,
        fps,
        num_inference_steps: input.steps ?? shape.steps,
        guidance_scale: input.guidanceScale ?? shape.guidanceScale,
        seed: input.seed ?? null,
      },
    });

    return toolResult(
      {
        success: true,
        files,
        model: input.model,
        jobId: execution.jobId,
        durationMs: execution.durationMs,
        frames,
        fps,
      },
      {
        metadata: {
          provider: 'kaggle',
          kernelUrl: execution.kernelUrl,
          accelerator: model.accelerator,
          logTail: execution.logTail,
        },
        metrics: { durationMs: execution.durationMs, frames },
      },
    );
  },
});
