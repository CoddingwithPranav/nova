import { askAntigravity, type ChatContentPart } from '@homelab/antigravity';
import { toolResult } from '@homelab/shared';
import {
  artifactIdsOf,
  asText,
  defineTool,
  fileReferenceList,
  ToolPermanentError,
  ui,
  type ToolContext,
} from '@homelab/tool-sdk';
import { z } from 'zod';
import { antigravityCredentialField, unprobedHealth } from './common.js';

/**
 * A question put to a signed-in Google Antigravity account.
 *
 * This is the richer sibling of the generic `ai.chat.*` nodes, and it exists
 * because `AIProvider` cannot express what Antigravity actually offers:
 * reasoning effort per request, Google's own grounded search, and — most
 * importantly — an account that is *named* rather than routed to. The lab
 * never moves an Antigravity request from one account to another, so a node
 * that hid which account it used would be hiding the one thing that matters.
 */

/** A gateway generation is minutes, and the transport's own budget is the real one. */
const TOOL_TIMEOUT_MS = 6 * 60_000;

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const inputSchema = z.object({
  // `unknown`, not `string`: the commonest chain in this repo is "fetch
  // something, then ask a model about it", and the something is usually an
  // object. `asText` renders it.
  prompt: ui(z.unknown().default('').describe('The task, or any upstream output'), {
    control: 'textarea',
    placeholder: 'Summarise this release in five bullet points.',
  }),
  system: ui(
    z
      .string()
      .max(8_000)
      .optional()
      .describe('Sets the behaviour. Sent as a real system instruction, not prepended.'),
    { control: 'textarea', placeholder: 'Answer as a terse release-notes editor.' },
  ),
  model: ui(
    z
      .string()
      .min(1)
      .optional()
      .describe('Leave empty for the account default. Model ids are not a stable contract.'),
    {
      control: 'searchable-select',
      // Not scoped to the account: the list is the client library's own
      // registry, read locally. Which of them an account is *entitled* to is a
      // separate question with no route that answers it, so scoping the
      // dropdown to a credential would imply an accuracy it does not have.
      optionsSource: 'antigravity-models',
    },
  ),
  // No `.default()`. Zod applies one whether or not the operator touched the
  // field, which would make "Balanced" indistinguishable from a chosen value —
  // and the transport refuses an effort the model does not advertise, so a
  // default would turn that gate into a failure on every run of a model
  // without variants.
  reasoningEffort: ui(
    z
      .enum(['low', 'medium', 'high'])
      .optional()
      .describe('Fast, Balanced or Deep. Only on a model that advertises the choice.'),
    { control: 'select', label: 'Reasoning' },
  ),
  webSearch: z
    .boolean()
    .default(false)
    .describe(
      "Grounds the answer in Google's own search. Cannot be combined with tools, and citations are not yet extracted.",
    ),
  images: fileReferenceList({
    kinds: ['IMAGE'],
    label: 'Images',
    describe: 'Pictures to ask about. Sent inline, so each must be under 8 MB.',
  }).optional(),
  credentialId: antigravityCredentialField,
});

const outputSchema = z.object({
  text: z.string(),
  /** What actually answered, which is not always what was asked for. */
  model: z.string(),
  /** Which connected account spent the quota. */
  accountId: z.string(),
  /** The model's reasoning, when it produced any and the effort asked for it. */
  thoughts: z.string().nullable(),
  finishReason: z.string().nullable(),
});

async function imageParts(
  references: readonly unknown[],
  ctx: ToolContext,
): Promise<ChatContentPart[]> {
  const parts: ChatContentPart[] = [];

  for (const reference of references) {
    for (const artifactId of artifactIdsOf(reference)) {
      const artifact = await ctx.readArtifact(artifactId);
      if (artifact.bytes > MAX_IMAGE_BYTES) {
        // Checked before reading: the point is not to pull 40 MB into the
        // worker to discover it cannot be sent.
        artifact.stream.destroy();
        throw new ToolPermanentError(
          `"${artifact.filename}" is ${Math.round(artifact.bytes / 1_048_576)} MB, over the ${MAX_IMAGE_BYTES / 1_048_576} MB inline limit.`,
          undefined,
          { remediation: 'Resize it with the Thumbnail node, or attach a smaller picture.' },
        );
      }

      const chunks: Buffer[] = [];
      for await (const chunk of artifact.stream) chunks.push(chunk as Buffer);
      // Base64, not a URL: the artifact route is authenticated and Google
      // cannot reach this lab.
      const base64 = Buffer.concat(chunks).toString('base64');
      parts.push({
        type: 'image_url',
        image_url: { url: `data:${artifact.mimeType};base64,${base64}` },
      });
    }
  }

  return parts;
}

export const antigravityChatTool = defineTool({
  id: 'antigravity.chat',
  name: 'Antigravity Chat',
  description:
    "Asks a signed-in Google Antigravity account, with reasoning effort and Google's own grounded search. The account is named, never routed to.",
  version: '1.0.0',
  category: 'ai',
  inputSchema,
  outputSchema,
  timeoutMs: TOOL_TIMEOUT_MS,
  // Three, not two: a 429 is now a transient failure carrying Google's own
  // wait, so the budget has to be able to spend one attempt on waiting.
  retry: { attempts: 3, backoffMs: 15_000 },
  // A personal Google account on an unofficial client: a second attempt is a
  // second question asked of a quota somebody is living within.
  idempotent: false,
  // One account answers one generation at a time. No lane — a Gemini turn and
  // a Claude turn on one account contend for the same session.
  resources: { pool: 'antigravity' },
  healthCheck: unprobedHealth,
  node: { icon: 'MessagesSquare', brand: 'antigravity' },
  execute: async (raw, ctx: ToolContext) => {
    const input = raw as z.infer<typeof inputSchema>;

    const images = input.images ? await imageParts(input.images, ctx) : [];

    const answer = await askAntigravity(ctx, {
      prompt: asText(input.prompt),
      system: input.system,
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      webSearch: input.webSearch,
      images,
      credentialId: input.credentialId,
      onProgress: (percent, message) => ctx.reportProgress(percent, message),
    });

    await ctx.reportProgress(100, 'Answered');

    return toolResult(
      {
        text: answer.text,
        model: answer.effectiveModel,
        accountId: answer.accountId,
        thoughts: answer.thoughts,
        finishReason: answer.finishReason,
      },
      {
        metadata: {
          provider: 'antigravity',
          requestedModel: answer.requestedModel,
          effectiveModel: answer.effectiveModel,
          account: answer.accountId,
          webSearch: input.webSearch,
          reasoningEffort: input.reasoningEffort ?? null,
          images: images.length,
          usage: answer.usage,
        },
        metrics: { characters: answer.text.length, providerMs: answer.providerMs },
      },
    );
  },
});
