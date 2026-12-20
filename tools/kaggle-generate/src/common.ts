import type { Readable } from 'node:stream';
import { z } from 'zod';
import { credential, ui, ToolPermanentError, type ToolContext } from '@homelab/tool-sdk';
import {
  executeNotebook,
  findModel,
  type ExecutionResult,
  type KaggleModelSpec,
  type NotebookAdapter,
} from '@homelab/kaggle';
import type { ArtifactKind } from '@homelab/shared';

/**
 * What the three Kaggle nodes share.
 *
 * They are three separate tools on purpose — different workloads, different
 * models, different parameters, and eventually different credentials — but the
 * *shape* of a generation node is identical: choose a model, resolve a
 * credential, run a notebook, store what came back. That shape lives here so
 * the three node files contain only what genuinely differs.
 */

/** The fields every generation node carries, in the order they should render. */
export function commonFields(models: readonly KaggleModelSpec<string>[], defaultModel: string) {
  return {
    /**
     * The model, with its card in the dropdown.
     *
     * `searchable-select` with **inline** options rather than a plain select:
     * the choice is the most consequential one on the node — it decides VRAM,
     * resolution, how long the run takes, and whether it has ever been proven
     * to work — and none of that was visible anywhere before. The options are
     * inline rather than fetched because the registry is compiled in and
     * cannot change while the process lives, so a round trip would buy
     * nothing.
     *
     * The Zod enum stays, so an imported or hand-edited graph naming a model
     * that does not exist is still rejected at submit.
     */
    model: ui(
      z
        .enum(models.map((entry) => entry.id) as [string, ...string[]])
        .default(defaultModel)
        .describe('Which model to run'),
      {
        control: 'searchable-select',
        options: models.map((entry) => ({
          value: entry.id,
          label: entry.label,
          detail: modelCard(entry),
        })),
      },
    ),

    /**
     * Optional, because the scheduler can choose.
     *
     * Left empty, the node runs on whichever pooled Kaggle account is free —
     * which is what makes two configured accounts into two parallel
     * generations. Set, it pins the node to that account, which is what you
     * want when one of them holds a dataset or a Kaggle Secret the other does
     * not (docs/adr/0018).
     */
    credentialId: credential('kaggle', {
      label: 'Kaggle account',
      optional: true,
    }).describe('Leave empty to use whichever configured account is free'),

    timeoutMinutes: ui(
      z
        .number()
        .int()
        .min(5)
        .max(540)
        .optional()
        .describe(
          'Give up after this long. Leave empty to use the chosen model\'s own estimate, ' +
            'which already allows for Kaggle queueing.',
        ),
      { control: 'number', unit: 'm' },
    ),
  };
}

/**
 * The facts worth knowing before spending GPU quota, in one line.
 *
 * VRAM, resolution and expected duration decide whether a model is a
 * reasonable choice, and `verified` decides how much to trust the other three.
 * An entry that has never been run says so here rather than in a doc nobody
 * opens while choosing from a dropdown.
 */
export function modelCard(model: KaggleModelSpec<string>): string {
  const parts = [
    model.recommendedVramGb ? `${model.recommendedVramGb} GB` : null,
    model.quantization ?? null,
    model.maxResolution ?? null,
    `~${model.coldRunMinutes} min`,
    // Only the two states that should give someone pause are shown;
    // "estimated" is the norm and saying so on every row is noise.
    model.verified === 'measured' ? null : model.verified,
  ];
  return parts.filter(Boolean).join(' · ');
}

/**
 * How long to wait when the operator has not said.
 *
 * Twice the model's own cold-run estimate, which is headroom for Kaggle's
 * queue rather than for the model — a run waits behind other Kagglers before
 * it computes anything.
 *
 * This is resolved here, per model, because the field cannot carry a Zod
 * `.default()` and must not be required. A required number field is seeded by
 * the form with the schema's minimum, and five minutes is a guaranteed timeout
 * for every video model in the catalogue: CogVideoX alone needs thirty-five.
 */
export function timeoutMinutesFor(model: KaggleModelSpec<string>): number {
  return Math.min(540, Math.max(5, model.coldRunMinutes * 2));
}

/** The output shape every generation node returns. */
export const fileReferenceSchema = z.object({
  type: z.literal('file'),
  artifactId: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  size: z.number(),
  previewable: z.boolean(),
});

export type FileReference = z.infer<typeof fileReferenceSchema>;

/**
 * Which Kaggle account this run uses.
 *
 * The operator's choice wins; otherwise the scheduler's. Nothing here picks an
 * account on its own — an unassigned pooled job means no account was free,
 * which admission should have prevented, and running against an arbitrary one
 * would be exactly the double-push the pool exists to stop.
 */
export function resolveKaggleCredential(
  ctx: ToolContext,
  pinned: string | undefined,
): string {
  const chosen = pinned ?? ctx.assignedCredentialId;
  if (!chosen) {
    throw new ToolPermanentError(
      'No Kaggle account was available for this run.',
      undefined,
      {
        remediation:
          'Open Settings → Integrations, add a Kaggle credential and give it at least one worker slot — or pick an account on this node.',
      },
    );
  }
  return chosen;
}

/**
 * The bytes never enter the workflow JSON.
 *
 * A generated video is tens of megabytes. Embedding it — as base64 or
 * otherwise — would put it in `NodeRun.output`, in every run record, and in
 * the binding picker. The reference is what travels; the artifact store holds
 * the file.
 */
export async function runGeneration(options: {
  ctx: ToolContext;
  adapter: NotebookAdapter;
  params: Record<string, unknown>;
  credentialId: string;
  timeoutMinutes: number;
  artifactKind: ArtifactKind;
}): Promise<{ files: FileReference[]; execution: ExecutionResult }> {
  const { ctx } = options;

  const secrets = await ctx.credentials.get(options.credentialId, 'kaggle');
  const username = secrets['username'];
  const key = secrets['key'];

  if (!username || !key) {
    throw new ToolPermanentError(
      'That Kaggle credential is missing a username or key.',
      undefined,
      {
        remediation: 'Open Settings → Integrations and re-enter both values from your kaggle.json.',
      },
    );
  }

  const files: FileReference[] = [];

  const execution = await executeNotebook({
    adapter: options.adapter,
    params: options.params,
    credentials: { username, key },
    http: ctx.http,
    logger: ctx.logger,
    signal: ctx.signal,
    timeoutMs: options.timeoutMinutes * 60_000,
    reportProgress: (percent: number, message?: string) => ctx.reportProgress(percent, message),
    onFile: async (file: { fileName: string }, body: Readable) => {
      const stored = await ctx.saveArtifact(body, {
        filename: file.fileName,
        kind: options.artifactKind,
        mimeType: mimeTypeFor(file.fileName),
        metadata: { source: 'kaggle' },
      });
      files.push({
        type: 'file',
        artifactId: stored.id,
        filename: stored.filename,
        mimeType: stored.mimeType,
        size: stored.bytes,
        previewable: true,
      });
    },
  });

  return { files, execution };
}

const MIME_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  mp4: 'video/mp4',
  webm: 'video/webm',
  gif: 'image/gif',
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
};

export function mimeTypeFor(filename: string): string {
  const extension = filename.split('.').pop()?.toLowerCase() ?? '';
  return MIME_TYPES[extension] ?? 'application/octet-stream';
}

/**
 * Refuses a parameter the chosen model does not support.
 *
 * The UI hides these fields, but a graph can be imported, hand-edited or
 * written by an agent, so the check is enforced here as well — the same
 * argument the model-tier rules make. Silently dropping the value would let a
 * workflow claim a seed it never used.
 */
export function assertSupported<TParam extends string>(
  models: readonly KaggleModelSpec<TParam>[],
  modelId: string,
  supplied: Partial<Record<TParam, unknown>>,
): void {
  const model = findModel(models, modelId);
  if (!model) {
    throw new ToolPermanentError(`Unknown model "${modelId}".`, undefined, {
      remediation: `Choose one of: ${models.map((entry) => entry.id).join(', ')}.`,
    });
  }

  const offered = Object.entries(supplied)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([name]) => name as TParam);

  const unsupported = offered.filter((name) => !model.supports.includes(name));
  if (unsupported.length > 0) {
    throw new ToolPermanentError(
      `${model.label} does not support ${unsupported.join(', ')}.`,
      undefined,
      {
        remediation:
          `Clear ${unsupported.length === 1 ? 'that field' : 'those fields'}, or choose a model ` +
          `that supports ${unsupported.length === 1 ? 'it' : 'them'}. ` +
          `${model.label} accepts: ${model.supports.join(', ') || 'the prompt only'}.`,
      },
    );
  }
}

/** The `showWhen` hint listing the models that offer one field. */
export function shownFor<TParam extends string>(
  models: readonly KaggleModelSpec<TParam>[],
  param: TParam,
): { field: string; equals: string[] } {
  return {
    field: 'model',
    equals: models.filter((entry) => entry.supports.includes(param)).map((entry) => entry.id),
  };
}
