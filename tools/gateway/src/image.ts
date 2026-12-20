import { z } from 'zod';
import {
  artifactIdOf,
  defineTool,
  fileReferenceList,
  ToolPermanentError,
  ToolTransientError,
  ui,
  type ToolContext,
} from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import {
  artifactAsDataUri,
  gatewayRequest,
  isImageQuotaSpent,
  isImageToolUnavailable,
  isProviderHiccup,
  resolveGateway,
  storeGatewayAsset,
  withAccountFallback,
  type StoredMedia,
  type WrapperPrefix,
} from '@homelab/gateway-providers';
import {
  fileOutputSchema,
  gatewayCredentialField,
  gatewayMetadata,
  liveFlowSetting,
  paceFlow,
  withOriginality,
  promptField,
  requireArtifact,
  sourceImageField,
  unprobedHealth,
  redesignRequested,
  unsafeRefusal,
} from './common.js';

/** Flow is the only one of the four whose composer has any settings at all. */
const flowOnly = { field: 'provider', equals: ['flow'] };
/** The two whose image routes take a source picture to edit. */
const editsImages = { field: 'provider', equals: ['gemini', 'chatgpt'] };

/**
 * Image generation through whichever account is signed in.
 *
 * Five providers, one node: they take a prompt and return a picture, and none
 * of them accepts anything else. `n`, `size` and `quality` are **deliberately
 * not exposed** — the gateway accepts all three on the OpenAI-shaped route and
 * ignores them, because it is driving a web app whose composer has no such
 * controls. A size dropdown here would be a control with nothing behind it.
 *
 * **Image + prompt → image, on Gemini and ChatGPT only.** Both routes take an
 * optional `image` (2026-09-19): Gemini's uploads it beside a short natural
 * request the way its video route does, ChatGPT's attaches it through the
 * composer's file input. Flow's image route and Qwen's take a prompt alone —
 * Flow's only image control, `Ingredients`, supplies style references and
 * edits nothing — so the field is hidden for them. The picture goes to the
 * gateway as base64 (`artifactAsDataUri`): the gateway cannot fetch from this
 * lab, whose artifact route is authenticated.
 */

const providerField = ui(
  z
    .enum(['flow', 'gemini', 'chatgpt', 'qwen'])
    .default('gemini')
    .describe('Which account draws the image'),
  {
    control: 'select',
    options: [
      { value: 'gemini', label: 'Gemini', detail: "the account's image tool" },
      { value: 'flow', label: 'Google Flow', detail: "Imagen, from Flow's composer" },
      { value: 'chatgpt', label: 'ChatGPT', detail: "the account's image tool, slower" },
      { value: 'qwen', label: 'Qwen', detail: 'prompt only' },
    ],
  },
);

const inputSchema = z.object({
  provider: providerField,
  prompt: promptField('a brass orrery on a walnut desk, single window light'),
  image: ui(
    sourceImageField(
      'A picture to edit or restyle as the prompt says. Leave empty to draw from scratch.',
    ).optional(),
    { showWhen: editsImages },
  ),
  references: ui(
    fileReferenceList({ kinds: ['IMAGE'], max: 3 })
      .optional()
      .describe('Up to three more pictures to hold to — a location map, an object — attached after the picture above. Gemini only.'),
    { showWhen: { field: 'provider', equals: ['gemini'] } },
  ),
  // There is deliberately no `model` here. Every image route on the gateway
  // ignores one — ChatGPT's `/v1/images/generations` echoes it back and draws
  // with whatever the account is on — and the dropdown that used to fill it
  // opened a ChatGPT browser on every inspector open just to list models
  // nothing would honour. A dead control is worse than none (see the header).
  /**
   * Flow's only two composer settings for images, and the only two of these
   * providers that has any.
   *
   * Its image mode offers five frame shapes where video offers two — which is
   * why a portrait thumbnail for a Short is possible here at all. Hidden for
   * everyone else, because none of the other routes has the field: the
   * OpenAI-shaped ones accept `size` and ignore it, which is the dead control
   * this file's header is about.
   */
  aspectRatio: ui(
    z
      .enum(['16:9', '9:16', '4:3', '3:4', '1:1'])
      .optional()
      .describe('Frame shape. 9:16 is the shape a Short or a Reel is published in.'),
    // Image mode's own list, not video's: it publishes five frame shapes where
    // video publishes two, which is why these are separate option sets.
    { ...liveFlowSetting('flow-image-aspect_ratio'), showWhen: flowOnly },
  ),
  outputCount: ui(
    z
      .literal([1, 2, 3, 4])
      .optional()
      .describe(
        "How many images one submission produces (Flow's x1-x4). Left unset the project keeps whatever it was last on, so this node sends 1.",
      ),
    { ...liveFlowSetting('flow-image-output_count'), label: 'Variations', showWhen: flowOnly },
  ),
  credentialId: gatewayCredentialField,
});

export const imageOutputSchema = z.object({
  success: z.boolean(),
  image: fileOutputSchema,
  /** Every image the provider returned; usually one. */
  images: z.array(fileOutputSchema),
  artifactId: z.string(),
  /** What the provider rewrote the prompt into, when it says. */
  revisedPrompt: z.string().nullable(),
  provider: z.string(),
  prompt: z.string(),
});

interface ImageResponse {
  model?: string | null;
  data?: { url: string; revised_prompt?: string | null }[];
}

/**
 * Gemini answers on a different route with a different body.
 *
 * `POST /gemini/v1/image` returns the wrapper's generic generation shape —
 * whatever the model said in `text`, and the pictures in `assets` — rather than
 * the OpenAI-shaped `data[]` the other four use. Normalised here so the node
 * has one path through it.
 */
interface GeminiImageResponse {
  text?: string | null;
  model?: string | null;
  assets?: { kind?: string | null; url: string }[];
}

/** Drawing takes minutes on a driven web app, unlike the JSON calls. */
const IMAGE_CALL_TIMEOUT_MS = 660_000;
const TOOL_TIMEOUT_MS = 15 * 60_000;

/**
 * Steers Flow's composer toward a still image, not a clip.
 *
 * There is no `model` field here to check the way the video nodes do — Flow's
 * image route takes no model at all — so this cannot tell whether the
 * account's current default is the same kind of omni-modal model that
 * `apiwrapper.flow.image-to-video` guards against with `withAnimateHint`. The
 * gateway has reported the same failure shape here too, in the other
 * direction: "Flow produced video rather than image for this prompt", for a
 * `thumbnailPrompt` that read as ordinary scene description. Prepended only
 * when the prompt does not already say so, and only on the wire request — the
 * stored/returned `prompt` stays exactly what was typed.
 */
const STILL_IMAGE_HINT = 'Generate a single still image, not a video: ';

function withStillImageHint(prompt: string): string {
  return /\b(video|animat\w*|clip)\b/i.test(prompt) ? prompt : `${STILL_IMAGE_HINT}${prompt}`;
}

/** The drawing path, shared with `apiwrapper.thumbnail`. */
export type ImageInput = z.infer<typeof inputSchema>;
/**
 * `chatgptOnly`: a thumbnail (the operator, 2026-10-04: "the thumbnail
 * generator should use ChatGPT"). Gemini's fallback picture is the design the
 * operator called bad, so a thumbnail waits for ChatGPT's allowance instead.
 */
export async function generate(input: ImageInput, ctx: ToolContext, options: { chatgptOnly?: boolean } = {}) {
  const gateway = await resolveGateway(ctx, input.credentialId);
  const wrapper = input.provider as WrapperPrefix;
  // Only where the route takes one; a picture left on the node from another
  // provider is ignored rather than refused, since the field is hidden there.
  const sourceImage =
    input.image && (wrapper === 'gemini' || wrapper === 'chatgpt')
      ? await artifactAsDataUri(ctx, requireArtifact(input.image, 'image'))
      : null;
  // Held to beside the picture being edited — only with one, on Gemini.
  const references: string[] = [];
  if (sourceImage && wrapper === 'gemini') {
    for (const reference of input.references ?? []) {
      const id = artifactIdOf(reference);
      if (id) references.push(await artifactAsDataUri(ctx, id));
    }
  }
  // Drawn again because a clip animated from the last still was refused
  // (docs/adr/0030): the orchestrator walked the `image` binding back to this
  // node and asked for a redesign. With a reference attached the character
  // is the one thing that must *not* change (ADR 0035) — unless the refusal
  // was a safety one, where the character is exactly what was refused and
  // keeping it guarantees the same verdict.
  const redesign = redesignRequested(ctx.checkpoint.previous);
  const unsafe = unsafeRefusal(ctx.checkpoint.previous);
  const wirePrompt = withOriginality(
    wrapper === 'flow' ? withStillImageHint(input.prompt) : input.prompt,
    {
      redesign,
      unsafe,
      hasReference: sourceImage !== null,
    },
  );

  if (wrapper === 'flow') await paceFlow(ctx);
  await ctx.reportProgress(10, `Drawing with ${input.provider}`);
  const startedAt = Date.now();

  let model: string | null;
  let returned: { url: string; revised_prompt?: string | null }[];
  let account: string | null;
  let response: unknown;
  let route: string;
  let note: string | null = null;

  if (wrapper === 'gemini') {
    route = 'POST /gemini/v1/image';
    // Per-account, like music: an account whose image tool answers "try
    // again" is skipped for the next one before this is called a failure.
    const hasImage = (body: GeminiImageResponse) =>
      (body.assets ?? []).some((asset) => (asset.kind ?? 'image').toLowerCase() === 'image');
    const { result: answer } = await withAccountFallback(ctx, gateway, {
      wrapper: 'gemini',
      label: 'Generate image',
      run: (account) =>
        gatewayRequest<GeminiImageResponse>(ctx, gateway, {
          wrapper,
          path: '/v1/image',
          // `gemini-pro` is what invokes the account's image tool; the lighter
          // tiers answer in text instead, which is not what this node is for.
          body: {
            prompt: wirePrompt,
            model: 'gemini-pro',
            ...(sourceImage ? { image: sourceImage } : {}),
            ...(references.length > 0 ? { references } : {}),
            ...(account ? { account } : {}),
          },
          timeoutMs: IMAGE_CALL_TIMEOUT_MS,
        }),
      isHiccup: (response) =>
        !hasImage(response.data) && isProviderHiccup(response.data.text ?? ''),
      // Another account may draw what this one would not: an account not
      // entitled to images is the account's problem, not the sheet's.
      walkOn: (cause) =>
        (cause instanceof ToolTransientError && isProviderHiccup((cause as Error).message)) ||
        isImageToolUnavailable((cause as Error).message),
    });
    const body = answer.data;
    model = body.model ?? null;
    account = answer.account;
    response = body;
    note = body.text ?? null;
    returned = (body.assets ?? [])
      .filter((asset) => (asset.kind ?? 'image').toLowerCase() === 'image')
      .map((asset) => ({ url: asset.url }));
  } else {
    route = `POST /${wrapper}/v1/images/generations`;
    const draw = (account: string | null) =>
      gatewayRequest<ImageResponse & { account?: string | null }>(ctx, gateway, {
        wrapper,
        path: '/v1/images/generations',
        body: {
          prompt: wirePrompt,
          ...(sourceImage ? { image: sourceImage } : {}),
          // No model for anyone: the OpenAI-shaped routes accept one and
          // ignore it, Flow's has no such field.
          ...(wrapper === 'flow'
            ? {
                // Sent even when untouched, for the reason `flowBody` explains:
                // the composer is sticky per project, so an untouched project on
                // x2 draws — and charges for — two images every time.
                output_count: input.outputCount ?? 1,
                ...(input.aspectRatio ? { aspect_ratio: input.aspectRatio } : {}),
              }
            : {}),
          ...(account ? { account } : {}),
        },
        timeoutMs: IMAGE_CALL_TIMEOUT_MS,
      });
    // Flow's image route cannot name a model, and which model the composer is
    // left on is per account — one account's default answered a still-image
    // prompt with a clip twice in a row. So a "video rather than image" from
    // Flow tries the next account before it is a failure, and is transient
    // (one more submission) if every account did the same.
    const producedVideo = (cause: unknown) =>
      cause instanceof ToolPermanentError &&
      /produced video rather than image/i.test(cause.message);
    if (wrapper === 'chatgpt') {
      // Walk the accounts on a spent allowance — the gateway's own pick is
      // one account, and ChatGPT's free plan draws a few images a day each.
      // When every account tried is spent, Gemini's image route draws it:
      // the same prompt, the same reference frame, and an automation that
      // keeps going instead of failing its artwork for most of a day.
      const spent = (cause: unknown) => isImageQuotaSpent((cause as Error)?.message ?? '');
      try {
        const { result } = await withAccountFallback(ctx, gateway, {
          wrapper: 'chatgpt',
          label: 'Generate image',
          run: draw,
          walkOn: (cause) =>
            spent(cause) ||
            (cause instanceof ToolTransientError && isProviderHiccup((cause as Error).message)),
        });
        const body = result.data;
        model = body.model ?? null;
        account = result.account;
        response = body;
        returned = body.data ?? [];
      } catch (cause) {
        if (!spent(cause)) throw cause;
        if (options.chatgptOnly) {
          throw new ToolTransientError(
            "ChatGPT's image allowance is spent on every account — this thumbnail waits for it rather than drawing with Gemini.",
            cause,
            { code: 'RATE_LIMITED', retryAfterMs: 60 * 60_000, remediation: 'It retries by itself within the hour; a ChatGPT allowance comes back within a day.' },
          );
        }
        ctx.logger.warn(
          `ChatGPT's image allowance is spent on every account tried; drawing with Gemini instead. ${(cause as Error).message}`,
        );
        await ctx.reportProgress(15, "ChatGPT's image allowance is spent — drawing with Gemini");
        return generate({ ...input, provider: 'gemini' }, ctx);
      }
    } else {
      const { result: answer } =
        wrapper === 'flow'
          ? await withAccountFallback(ctx, gateway, {
              wrapper: 'flow',
              label: 'Generate image',
              run: draw,
              walkOn: (cause) => producedVideo(cause) || cause instanceof ToolTransientError,
            }).catch((cause: unknown) => {
              if (
                producedVideo(cause) ||
                (cause instanceof ToolPermanentError && producedVideo(cause.cause))
              ) {
                throw new ToolTransientError((cause as Error).message, cause, {
                  retryAfterMs: 10_000,
                  remediation:
                    "Every Flow account's composer read the prompt as a video. It is submitted once more with the explicit still-image instruction; for a thumbnail that must be a picture, Gemini's image route always is.",
                });
              }
              throw cause;
            })
          : { result: await draw(null) };
      const body = answer.data;
      model = body.model ?? null;
      account = answer.account;
      response = body;
      returned = body.data ?? [];
    }
  }

  if (returned.length === 0) {
    throw new ToolPermanentError(
      `${input.provider} answered without an image${note ? `: ${note}` : '.'}`,
      undefined,
      {
        remediation:
          "The account's image tool may be unavailable, out of quota, or it answered in text — usually the prompt needs to read as a picture request. Retrying the same prompt usually fails the same way.",
      },
    );
  }

  await ctx.reportProgress(85, 'Downloading');
  const images: StoredMedia[] = [];
  for (const asset of returned) {
    images.push(
      await storeGatewayAsset(ctx, gateway, {
        wrapper,
        url: asset.url,
        kind: 'IMAGE',
        metadata: {
          provider: input.provider,
          prompt: input.prompt,
          ...(asset.revised_prompt ? { revisedPrompt: asset.revised_prompt } : {}),
          ...(redesign ? { redesigned: true } : {}),
        },
      }),
    );
  }

  const image = images[0]!;
  await ctx.reportProgress(100, 'Stored');

  return toolResult(
    {
      success: true,
      image,
      images,
      artifactId: image.artifactId,
      revisedPrompt: returned[0]?.revised_prompt ?? null,
      provider: input.provider,
      prompt: input.prompt,
    },
    {
      metadata: gatewayMetadata({
        provider: input.provider,
        route,
        account,
        model,
        response,
        extra: {
          images: images.length,
          ...(wirePrompt !== input.prompt ? { wirePrompt } : {}),
          ...(redesign ? { redesigned: true } : {}),
          ...(note ? { note } : {}),
          ...(wrapper === 'flow' ? { variations: input.outputCount ?? 1 } : {}),
        },
      }),
      metrics: {
        bytes: images.reduce((total, one) => total + one.size, 0),
        gatewayMs: Date.now() - startedAt,
      },
    },
  );
}

export const imageTool = defineTool({
  id: 'apiwrapper.image',
  name: 'Text to Image',
  description:
    'Generates an image from a prompt through a signed-in Gemini, Google Flow, ChatGPT or Qwen account — pick the provider on the node — and stores it.',
  version: '1.2.0',
  category: 'generation',
  inputSchema,
  outputSchema: imageOutputSchema,
  timeoutMs: TOOL_TIMEOUT_MS,
  retry: { attempts: 2, backoffMs: 30_000 },
  idempotent: false,
  resources: { pool: 'api-wrapper' },
  // The lane is the provider chosen on the node: a Flow drawing queues behind
  // a Flow render and not behind a Gemini one (docs/adr/0021).
  laneFor: (input) => (typeof input.provider === 'string' ? input.provider : null),
  healthCheck: unprobedHealth,
  node: { icon: 'ImagePlus', brand: 'gemini', brandField: 'provider' },
  execute: generate,
});
