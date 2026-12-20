import { z } from 'zod';
import { defineTool, ui } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import { findModel, repoOf, ttsAdapter, TTS_MODELS } from '@homelab/kaggle';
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
 * Text to speech, on Kaggle's GPUs.
 *
 * This replaces the self-hosted Kokoro node. Narration was the one step of the
 * content pipeline that wanted a GPU on this machine, and it was the only
 * reason the lab ran a model server at all — so moving it to Kaggle removed a
 * compose service, a package and a credential rather than adding to them.
 *
 * The three models here disagree sharply about what they accept — Kokoro picks
 * a preset voice and takes a real `speed`, Chatterbox is English-only with an
 * expressive dial, Qwen is multilingual and steerable but has no tempo control.
 * So no controllable field carries a Zod `.default()`: Zod applies one whether
 * or not the operator touched the field, which makes it indistinguishable from
 * a chosen value and fails the capability gate on every run. Defaults belong in
 * the template, where the model is known.
 */

const inputSchema = z.object({
  text: ui(z.string().min(1).max(20_000).describe('What to say'), {
    control: 'textarea',
    placeholder: 'Welcome back to the channel.',
  }),

  ...commonFields(TTS_MODELS, 'kokoro-82m'),

  voice: ui(
    z
      .string()
      .max(100)
      .optional()
      .describe('Which voice to use — Kokoro presets are af_heart, am_michael, bf_emma…'),
    { control: 'text', showWhen: shownFor(TTS_MODELS, 'voice') },
  ),
  language: ui(z.string().max(10).optional().describe('ISO 639-1 language code'), {
    control: 'text',
    showWhen: shownFor(TTS_MODELS, 'language'),
  }),
  speed: ui(z.number().min(0.5).max(2).optional().describe('Playback speed multiplier'), {
    control: 'number',
    showWhen: shownFor(TTS_MODELS, 'speed'),
  }),
  emotion: ui(
    z
      .string()
      .max(200)
      .optional()
      .describe('How it should be delivered, in words — "warm and unhurried"'),
    { control: 'text', showWhen: shownFor(TTS_MODELS, 'emotion') },
  ),
  seed: ui(
    z.number().int().min(0).optional().describe('Fixes the result. Leave empty for random.'),
    { control: 'number', showWhen: shownFor(TTS_MODELS, 'seed') },
  ),
});

const outputSchema = z.object({
  success: z.boolean(),
  files: z.array(fileReferenceSchema),
  /**
   * The single audio file, for a node downstream that wants exactly one.
   *
   * A convenience alias for `files[0]`, and the reason the FFmpeg node in the
   * YouTube template can bind to this node the way it bound to the one it
   * replaced. Both are present because `files` is the honest plural contract
   * and this is the ergonomic singular one.
   */
  file: fileReferenceSchema.nullable(),
  text: z.string(),
  model: z.string(),
  jobId: z.string(),
  durationMs: z.number(),
});

export const kaggleAudioTool = defineTool({
  id: 'kaggle.audio',
  name: 'Kaggle Audio/TTS Generation',
  version: '1.0.0',
  description: 'Turns text into speech with Kokoro, Chatterbox or Qwen3-TTS on a Kaggle GPU.',
  category: 'generation',
  inputSchema,
  outputSchema,
  timeoutMs: 45 * 60_000,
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
  node: { icon: 'AudioLines', brand: 'kaggle' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    assertSupported(TTS_MODELS, input.model, {
      voice: input.voice,
      language: input.language,
      speed: input.speed,
      emotion: input.emotion,
      seed: input.seed,
    });

    const model = findModel(TTS_MODELS, input.model)!;

    const { files, execution } = await runGeneration({
      ctx,
      adapter: ttsAdapter(input.model),
      artifactKind: 'AUDIO',
      credentialId: resolveKaggleCredential(ctx, input.credentialId),
      timeoutMinutes: input.timeoutMinutes ?? timeoutMinutesFor(model),
      params: {
        repo: repoOf(model),
        text: input.text,
        voice: input.voice ?? null,
        language: input.language ?? null,
        speed: input.speed ?? null,
        emotion: input.emotion ?? null,
        seed: input.seed ?? null,
      },
    });

    return toolResult(
      {
        success: true,
        files,
        file: files[0] ?? null,
        text: input.text,
        model: input.model,
        jobId: execution.jobId,
        durationMs: execution.durationMs,
      },
      {
        metadata: {
          provider: 'kaggle',
          kernelUrl: execution.kernelUrl,
          accelerator: model.accelerator,
          logTail: execution.logTail,
          characters: input.text.length,
        },
        metrics: { durationMs: execution.durationMs, characters: input.text.length },
      },
    );
  },
});
