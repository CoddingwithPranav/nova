import { z } from 'zod';
import { defineTool, ui, ToolPermanentError } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import { findModel, musicAdapter, repoOf, MUSIC_MODELS } from '@homelab/kaggle';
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
 * Long-form music, on Kaggle's GPUs.
 *
 * **The node owns the segmentation.** No music model generates twenty minutes
 * in one call, so a long track is always several generations stitched
 * together. Doing that across workflow nodes would need a fan-out primitive
 * the engine does not have, and would pay a Kaggle cold start — minutes of
 * weight loading — per segment against an account with roughly thirty
 * GPU-hours a week. Here it is one job, one loaded model, N segments, one
 * file, and the operator watches one thing.
 *
 * It also buys musical continuity: MusicGen can be continued from its own
 * output, which only works while the weights are still resident. Independent
 * segments from the same prompt share a genre and change key every thirty
 * seconds, which no crossfade hides.
 */

/** The lengths worth offering. Anything is accepted; these are the presets. */
const DURATION_MINUTES = [5, 10, 15, 20, 30, 60] as const;

const inputSchema = z.object({
  prompt: ui(
    z
      .string()
      .min(1)
      .max(2000)
      .describe('Describe the music — genre, instruments, tempo, mood. Not lyrics.'),
    {
      control: 'textarea',
      placeholder: 'slow lofi hip hop, warm rhodes chords, soft vinyl crackle, brushed drums, 70 bpm',
    },
  ),

  ...commonFields(MUSIC_MODELS, 'musicgen-stereo-medium'),

  targetMinutes: ui(
    z
      .number()
      .min(0.5)
      .max(60)
      .default(20)
      .describe('How long the finished track should be'),
    {
      control: 'searchable-select',
      options: DURATION_MINUTES.map((minutes) => ({
        value: String(minutes),
        label: `${minutes} minutes`,
      })),
    },
  ),

  /**
   * The longest single generation, not necessarily the shape of the track.
   *
   * MusicGen cannot exceed about thirty seconds, so a long track really is
   * stitched. The ceiling is still a field rather than a constant: set at or
   * above the target it collapses to one generation, which is what a short
   * track should be and what a model that can write the whole piece in one
   * call would want.
   */
  segmentSeconds: ui(
    z
      .number()
      .int()
      .min(10)
      .max(360)
      .default(30)
      .describe('The longest single generation. At or above the target length it generates once.'),
    { control: 'number', unit: 's' },
  ),

  crossfadeSeconds: ui(
    z
      .number()
      .min(0)
      .max(15)
      .default(2)
      .describe('Overlap between segments. Zero cuts between them, which is audible.'),
    { control: 'number', unit: 's' },
  ),

  guidanceScale: ui(
    z.number().min(0).max(20).optional().describe('How closely to follow the description'),
    { control: 'number', showWhen: shownFor(MUSIC_MODELS, 'guidanceScale') },
  ),
  seed: ui(
    z.number().int().min(0).optional().describe('Fixes the result. Leave empty for random.'),
    { control: 'number', showWhen: shownFor(MUSIC_MODELS, 'seed') },
  ),
});

const outputSchema = z.object({
  success: z.boolean(),
  files: z.array(fileReferenceSchema),
  /** An alias for `files[0]`, so a downstream node can bind one track. */
  file: fileReferenceSchema.nullable(),
  model: z.string(),
  jobId: z.string(),
  durationMs: z.number(),
  /** What was asked for, in seconds. The file is trimmed to it. */
  durationSeconds: z.number(),
  segments: z.number(),
});

export const kaggleMusicTool = defineTool({
  id: 'kaggle.music',
  name: 'Kaggle Music Generation',
  version: '1.0.0',
  description: 'Generates a long instrumental track in stitched segments on a Kaggle GPU.',
  category: 'generation',
  inputSchema,
  outputSchema,

  /**
   * Longer than any other node here.
   *
   * Twenty minutes of audio is forty MusicGen segments, and generation is
   * roughly real time on a T4 before the weights are even loaded. The default
   * derived from `coldRunMinutes` is not enough on its own, so `execute`
   * scales it with the requested length.
   */
  timeoutMs: 300 * 60_000,
  retry: { attempts: 2, backoffMs: 60_000 },
  idempotent: true,
  resources: { pool: 'kaggle' },
  node: { icon: 'Music', brand: 'kaggle' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    assertSupported(MUSIC_MODELS, input.model, {
      guidanceScale: input.guidanceScale,
      seed: input.seed,
    });

    const model = findModel(MUSIC_MODELS, input.model)!;
    const targetSeconds = Math.round(input.targetMinutes * 60);

    // A crossfade at least as long as a segment leaves nothing of the segment
    // behind, and the segment arithmetic divides by zero or goes negative.
    // Caught here rather than in the notebook, which would find out after the
    // weights had loaded.
    if (input.crossfadeSeconds >= input.segmentSeconds) {
      throw new ToolPermanentError(
        `A ${input.crossfadeSeconds}s crossfade does not fit inside a ${input.segmentSeconds}s segment.`,
        undefined,
        { remediation: 'Shorten the crossfade, or lengthen the segments.' },
      );
    }

    // A target shorter than one segment is one generation. The notebook makes
    // the same decision from the same numbers; this is only so the node can
    // report and budget for it.
    const segmentSeconds = Math.min(input.segmentSeconds, targetSeconds);
    const usable = Math.max(1, segmentSeconds - input.crossfadeSeconds);
    const segments =
      segmentSeconds >= targetSeconds
        ? 1
        : Math.max(1, Math.ceil((targetSeconds - input.crossfadeSeconds) / usable));

    // Generation is roughly real time on a T4, so the budget has to follow the
    // length asked for rather than the model's cold-start estimate alone.
    // Without this a 20-minute track times out at the 25-minute default with
    // the work nearly done — the most expensive way to fail.
    const timeoutMinutes =
      input.timeoutMinutes ?? Math.min(540, timeoutMinutesFor(model) + Math.ceil(targetSeconds / 30));

    await ctx.logger.info?.('Planning the track', {
      segments,
      segmentSeconds: input.segmentSeconds,
      targetSeconds,
    });

    const { files, execution } = await runGeneration({
      ctx,
      adapter: musicAdapter(input.model),
      artifactKind: 'AUDIO',
      credentialId: resolveKaggleCredential(ctx, input.credentialId),
      timeoutMinutes,
      params: {
        repo: repoOf(model),
        prompt: input.prompt,
        target_seconds: targetSeconds,
        segment_seconds: segmentSeconds,
        crossfade_seconds: input.crossfadeSeconds,
        guidance_scale: input.guidanceScale ?? null,
        seed: input.seed ?? null,
      },
    });

    return toolResult(
      {
        success: true,
        files,
        file: files[0] ?? null,
        model: model.id,
        jobId: execution.jobId,
        durationMs: execution.durationMs,
        durationSeconds: targetSeconds,
        segments,
      },
      {
        metadata: {
          kernelUrl: execution.kernelUrl,
          accelerator: model.accelerator,
          verified: model.verified,
          logTail: execution.logTail,
        },
        metrics: { segments, targetSeconds, durationMs: execution.durationMs },
      },
    );
  },
});

export default kaggleMusicTool;
