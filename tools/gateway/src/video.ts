import { z } from 'zod';
import { defineTool, FailureCode, fileReferenceList, ToolPermanentError, ToolTransientError, ui, type ToolContext } from '@homelab/tool-sdk';
import { FLOW_VIDEO_MODEL, FLOW_VIDEO_SECONDS, toolResult } from '@homelab/shared';
import {
  artifactAsDataUri,
  assetsOf,
  isContentRefusal,
  pickAsset,
  pollVideoJob,
  submitOrResume,
  resolveGateway,
  storeGatewayAsset,
  type GatewayVideoJob,
  type WrapperPrefix,
} from '@homelab/gateway-providers';
import {
  fileOutputSchema,
  gatewayCredentialField,
  FLOW_QUEUE_WAIT_MS,
  FLOW_VIDEO_TOOL_TIMEOUT_MS,
  gatewayMetadata,
  GENERATION_TIMEOUT_MS,
  redesignRequested,
  rewriteAfterFrame,
  unsafeRefusal,
  withOriginality,
  liveFlowSetting,
  promptField,
  requireArtifact,
  sourceImageField,
  TOOL_TIMEOUT_MS,
  unprobedHealth,
} from './common.js';
import { withRefusalRewrite } from './refusal.js';

/**
 * Text to video and image to video, one pair of nodes per account.
 *
 * Four nodes, not two nodes with a provider dropdown — the same reasoning the
 * chat nodes and Gemini's own video pair already follow (`gemini.ts`): Flow
 * and Qwen answer the same question with different controls, so a single node
 * either shows a control that does nothing for the other provider or hides it
 * behind a `showWhen` that makes the node's real shape invisible until a
 * provider is picked. Splitting them also gives each node its own fixed
 * `node.brand`, so the automation canvas, the node inspector and the palette
 * all show the vendor's mark up front instead of a mark that only resolves
 * once a `provider` field is filled in.
 *
 * - **Flow** drives Google's Veo and Omni models through the Flow composer, so
 *   it accepts a model, a clip length, a render resolution, an aspect ratio, a
 *   variation count and a composer mode — and those panel settings, not the
 *   prompt's wording, are what actually decide the output.
 * - **Qwen** takes a prompt and an optional image and nothing else. Wan's
 *   shape is fixed, and the gateway's own request schema has exactly those two
 *   fields.
 *
 * **This was rewritten against the gateway's current OpenAPI document.** The
 * previous version spoke a contract that no longer existed: it sent a required
 * `download_quality` and a `character_ids` list to a route that has neither,
 * and because FastAPI discards a field it does not know, every clip came back
 * at the project's own sticky settings while the node reported success.
 * `packages/gateway-providers/src/contract.test.ts` now asserts the shape
 * these bodies are built to.
 */

/**
 * Flow's own settings.
 *
 * All optional, and none carries a `.default()`. Unset means "leave the
 * project's composer as it is", which is what the gateway documents — the panel
 * is sticky per project, and a Zod default would be indistinguishable from a
 * chosen value and would silently overwrite a setting the operator made in
 * Flow. `GET /flow/v1/options` is what reports the current state of it.
 *
 * `outputCount` is the field worth reading twice. Flow's `x1`–`x4` control
 * decides how many takes **one submission** produces, and each take is a
 * separate charge against the account's credits. Left unset it keeps whatever
 * the project was last on, so a request that looks like one generation can
 * quietly cost four. It is defaulted in `execute` rather than here — see the
 * comment there.
 */
function flowFields() {
  return {
    // Kept in the schema only so graphs saved with a model or a clip length
    // still validate; both are hidden and neither is sent. Every Flow video
    // is Omni 1.2 at 15 s and there is no other choice (operator, 2026-11-07:
    // "omni 1.2 as 15 sec video, only use it, dont have any other options").
    model: ui(
      z.string().optional().describe(`Ignored — every Flow video renders on ${FLOW_VIDEO_MODEL}.`),
      { hidden: true },
    ),
    duration: ui(
      z.number().optional().describe(`Ignored — every Flow video is ${FLOW_VIDEO_SECONDS} seconds.`),
      { hidden: true },
    ),
    resolution: ui(
      z.enum(['360p', '720p']).optional().describe('What Flow renders at.'),
      liveFlowSetting('flow-video-resolution'),
    ),
    aspectRatio: ui(
      z
        .enum(['16:9', '9:16'])
        .optional()
        .describe('Landscape or portrait. 9:16 is the shape a Short is published in.'),
      liveFlowSetting('flow-video-aspect_ratio'),
    ),
    outputCount: ui(
      z
        .literal([1, 2, 3, 4])
        .optional()
        .describe(
          'How many variations one submission produces (Flow\'s x1-x4). Each is a separate charge, and left unset the project keeps whatever it was last on — so this node sends 1 unless you choose otherwise.',
        ),
      { ...liveFlowSetting('flow-video-output_count'), label: 'Variations' },
    ),
    originality: ui(
      z
        .enum(['original', 'fan-art'])
        .optional()
        .describe(
          "fan-art: the prompt names existing characters on purpose, so it is sent without the lab's \"original designs only\" line. Expect refusals; a refused prompt is rewritten to describe the character's look instead. Original when unset.",
        ),
      { control: 'select' },
    ),
    mode: ui(
      z
        .enum(['agent', 'direct'])
        .optional()
        .describe(
          "How to drive Flow's composer. 'direct' turns the creation agent off first, which is what this node sends: the agent decides for itself what to build, demands an approval click before spending credits, and its chat panel covers the settings above.",
        ),
      { control: 'select' },
    ),
  };
}

const outputSchema = z.object({
  success: z.boolean(),
  video: fileOutputSchema,
  /** Beside the reference, because a downstream HTTP node wants the bare id. */
  artifactId: z.string(),
  provider: z.string(),
  prompt: z.string(),
  /**
   * What was actually submitted, when it was not `prompt`: the provider's
   * content filter refused the prompt and the node rewrote it (`refusal.ts`).
   * Absent otherwise, so a review can tell at a glance.
   */
  sentPrompt: z.string().optional(),
  gatewayJobId: z.string(),
});

const flowTextInput = z.object({
  prompt: promptField('a cinematic city street at night, neon reflections in the rain'),
  ...flowFields(),
  credentialId: gatewayCredentialField,
});

const qwenTextInput = z.object({
  prompt: promptField('a cinematic city street at night, neon reflections in the rain'),
  credentialId: gatewayCredentialField,
});

const flowImageInput = z.object({
  image: sourceImageField('The still to animate'),
  // Flow's Frames mode has an End slot beside the Start one: given both, the
  // clip animates from one picture to the other (proved live, 2026-10-02).
  lastFrame: sourceImageField(
    'Optional: the picture the clip ends on. Flow animates from the first image to this one — a transformation, a reveal, a sunrise.',
  ).optional(),
  prompt: promptField('slow push in, the fabric moves in the wind'),
  ...flowFields(),
  credentialId: gatewayCredentialField,
});

/**
 * Flow's Ingredients mode: up to three reference pictures — a character sheet,
 * an object, a location — that hold the subject and style while the prompt
 * says what happens. Not a first frame: nothing is animated *from* them.
 */
const flowIngredientsInput = z.object({
  references: fileReferenceList({
    kinds: ['IMAGE'],
    label: 'Reference images',
    describe:
      'One to three pictures Flow keeps the subject and style of — a character sheet, a prop, a place. Name them in the prompt in this order ("reference 1 is…").',
    min: 1,
    max: 3,
  }),
  prompt: promptField('reference 1 walks into the kitchen in reference 2 and picks up reference 3'),
  ...flowFields(),
  credentialId: gatewayCredentialField,
});

/**
 * Said ahead of an Ingredients prompt on the wire: which pictures are attached
 * and what they are for. The gateway's own lesson (AGENTS.md 88) — a reference
 * the prompt never mentions is one the model is free to ignore.
 */
export function withReferences(prompt: string, count: number): string {
  if (count === 0 || /\breference (image|picture)s?\b/i.test(prompt)) return prompt;
  const which = count === 1 ? 'Reference image 1 is attached' : `Reference images 1–${count} are attached, in order`;
  return `${which}: keep each subject exactly as pictured. ${prompt}`;
}

const qwenImageInput = z.object({
  image: sourceImageField('The still to animate'),
  prompt: promptField('slow push in, the fabric moves in the wind'),
  credentialId: gatewayCredentialField,
});

type FlowInput = {
  prompt: string;
  model?: string | undefined;
  duration?: number | undefined;
  resolution?: string | undefined;
  aspectRatio?: string | undefined;
  outputCount?: number | undefined;
  mode?: string | undefined;
};

/**
 * Flow's request body, whose names are snake_case and not this schema's.
 *
 * Two fields are sent whether or not the operator touched them, and both are
 * deliberate departures from "leave the composer alone":
 *
 * - `output_count` defaults to **1**. The panel is sticky, so an untouched
 *   project on `x2` turns every request into two generations and two charges.
 *   There is no reading of "unset" that makes silently doubling the bill the
 *   safer default.
 * - `mode` defaults to **direct**. Agent mode hands the prompt to Flow's
 *   creation agent, which decides for itself what to build and then waits for
 *   an approval click that nothing here can give — so a run left on it hangs
 *   until the node's own timeout.
 *
 * Both are defaulted here rather than with `.default()` on the field, because
 * a Zod default is applied whether or not the operator chose it and would make
 * a chosen value indistinguishable from an untouched one.
 */
export function flowBody(input: FlowInput) {
  return {
    prompt: input.prompt,
    output_count: input.outputCount ?? 1,
    mode: input.mode ?? 'direct',
    model: FLOW_VIDEO_MODEL,
    duration: FLOW_VIDEO_SECONDS,
    ...(input.resolution ? { resolution: input.resolution } : {}),
    ...(input.aspectRatio ? { aspect_ratio: input.aspectRatio } : {}),
  };
}

async function submitAndStore(
  ctx: ToolContext,
  gateway: Awaited<ReturnType<typeof resolveGateway>>,
  wrapper: WrapperPrefix,
  body: Record<string, unknown>,
  input: { prompt: string; model?: string | undefined; outputCount?: number | undefined },
  label: string,
  facts: { redesign?: boolean } = {},
) {
  const startedAt = Date.now();
  // Or resumed: an earlier attempt of this job may already have submitted
  // and saved the gateway's job id, in which case nothing is paid — the
  // render is asked about, not ordered again. Nothing is paced here either:
  // the gateway queues Flow video and paces every account itself, so a
  // submission is always a 202 and the wait happens in `queued`.
  const submitted = await submitOrResume<GatewayVideoJob>(ctx, gateway, {
    wrapper,
    path: '/v1/video',
    body,
    label,
  });
  const jobId = submitted.jobId;

  const finished = await pollVideoJob(ctx, gateway, {
    wrapper,
    jobId,
    timeoutMs: GENERATION_TIMEOUT_MS,
    // Only Flow queues. Qwen's `queued` is momentary, and its budget stays
    // counted from the submit.
    ...(wrapper === 'flow' ? { maxQueueMs: FLOW_QUEUE_WAIT_MS, movesStalePins: true, abandonsStuckRenders: true } : {}),
    label,
    // Flow's `model` is matched on a display-name prefix, and an Omni model
    // is genuinely omni-modal — it picks image vs. video from how the prompt
    // reads, not from which node called it. The gateway already reports this
    // exact failure with a good diagnostic ("the saved bytes are .jpeg …");
    // this is the durable fix so the *next* occurrence gets it too, not just
    // this one job's error text.
    ...(wrapper === 'flow'
      ? {
          failureRemediation:
            "If the account produced a still image instead of a clip, its agent chose the media type from the prompt's wording. Otherwise, check the provider still has quota and its session is signed in, then run the node again.",
        }
      : {}),
  });

  const assets = assetsOf(finished);
  const asset = pickAsset(assets, 'video');
  if (!asset) {
    throw new ToolPermanentError(
      `The ${wrapper} job ${jobId} completed without returning a clip${finished.text ? `: ${finished.text}` : '.'}`,
      undefined,
      {
        ...(isContentRefusal(finished.text) ? { code: FailureCode.CONTENT_REFUSED } : {}),
        remediation:
          'The provider answered with text rather than a video — usually a refusal or a composer left in agent mode. Rephrase the prompt; the gateway response is kept in this node\'s metadata.',
      },
    );
  }

  await ctx.reportProgress(85, 'Downloading the clip');
  const video = await storeGatewayAsset(ctx, gateway, {
    wrapper,
    url: asset.url,
    kind: 'VIDEO',
    metadata: {
      provider: wrapper,
      prompt: input.prompt,
      gatewayJobId: jobId,
      ...(asset.revised_prompt ? { revisedPrompt: asset.revised_prompt } : {}),
    },
  });
  await ctx.reportProgress(100, 'Stored');

  return toolResult(
    {
      success: true,
      video,
      artifactId: video.artifactId,
      provider: wrapper,
      prompt: input.prompt,
      gatewayJobId: jobId,
    },
    {
      metadata: gatewayMetadata({
        provider: wrapper,
        route: `POST /${wrapper}/v1/video`,
        account: finished.account ?? submitted.account,
        gatewayJobId: jobId,
        model: input.model,
        response: finished,
        extra: {
          ...(finished.text ? { note: finished.text } : {}),
          ...(asset.revised_prompt ? { revisedPrompt: asset.revised_prompt } : {}),
          // What it cost, in the unit the account is billed in. Recorded
          // because it is the field most able to surprise somebody.
          ...(wrapper === 'flow' ? { variations: input.outputCount ?? 1 } : {}),
          ...(assets.length > 1 ? { assetsReturned: assets.length } : {}),
          // This attempt collected a render an earlier one had paid for.
          ...(submitted.resumed ? { resumed: true } : {}),
          // Rendered again with the redesign instruction, after a downstream
          // scene was refused for the frame this one produced.
          ...(facts.redesign ? { redesigned: true } : {}),
        },
      }),
      metrics: {
        bytes: video.size,
        gatewayMs: Date.now() - startedAt,
        ...(submitted.submitMs === null ? {} : { submitMs: submitted.submitMs }),
      },
    },
  );
}

/**
 * Steers Flow toward a video, on the wire, whenever the model is not
 * unambiguously one.
 *
 * Flow's composer picks the media type from how the prompt reads unless a
 * Veo model is named: the account's default model is omni-modal, and the same
 * plain scene description on the same account produced an MP4 at 03:48 and a
 * JPEG at 04:20 — the gateway reported "Flow produced image rather than video
 * for this prompt … say what you want explicitly". So unless a Veo model is
 * chosen, or the prompt already says so, the request says it: a video for
 * text-to-video, an animation of the attached image for image-to-video.
 *
 * Prepended only on the wire request. The stored `prompt` output, and what a
 * downstream binding or a re-run sees, stays exactly what was typed.
 */
const VIDEO_HINT = 'Generate a video clip, not a still image: ';
const ANIMATE_HINT = 'Animate this image into a video: ';

export function withVideoHint(prompt: string, _model: string | undefined, hasImage: boolean): string {
  if (/\b(video|animat\w*|clip|footage)\b/i.test(prompt)) return prompt;
  return `${hasImage ? ANIMATE_HINT : VIDEO_HINT}${prompt}`;
}

/**
 * The one Flow failure worth a second submission: the composer chose a still
 * for a video prompt. It is the wording, not the account or the quota, and
 * the retry goes out with the hint above — so it is transient, and the tool's
 * two attempts give it exactly one more go.
 */
function producedImageInstead(error: unknown): boolean {
  return /produced image rather than video/i.test((error as Error).message ?? '');
}

/**
 * The composer read the gateway could not complete: "Flow's composer does
 * not offer model=Veo 3.1 - Fast" — from the account that had rendered with
 * exactly that model twenty minutes earlier. The dropdown is read from a live
 * page and the read comes and goes, so this is the page, not the input, and
 * costs no credits: transient.
 */
function composerReadFailed(error: unknown): boolean {
  return /composer does not offer model=/i.test((error as Error).message ?? '');
}

async function generateFlow(
  ctx: ToolContext,
  input: z.infer<typeof flowTextInput> | z.infer<typeof flowImageInput> | z.infer<typeof flowIngredientsInput>,
  label: string,
) {
  const gateway = await resolveGateway(ctx, input.credentialId);

  await ctx.reportProgress(5, 'Preparing the request');
  // The gateway cannot reach this lab's storage — different machine, and the
  // artifact route is authenticated — so a source image travels inline.
  const image =
    'image' in input ? await artifactAsDataUri(ctx, requireArtifact(input.image, 'image')) : null;
  const lastFrame =
    'lastFrame' in input && input.lastFrame ? await artifactAsDataUri(ctx, requireArtifact(input.lastFrame, 'lastFrame')) : null;
  const references =
    'references' in input
      ? await Promise.all(input.references.map((reference, index) => artifactAsDataUri(ctx, requireArtifact(reference, `references.${index}`))))
      : [];

  const redesign = redesignRequested(ctx.checkpoint.previous);
  const unsafe = unsafeRefusal(ctx.checkpoint.previous);
  const submit = (prompt: string) =>
    submitAndStore(
      ctx,
      gateway,
      'flow',
      {
        ...flowBody({
          ...input,
          prompt: withOriginality(withReferences(withVideoHint(prompt, input.model, image !== null || lastFrame !== null), references.length), {
            redesign,
            unsafe,
            fanArt: input.originality === 'fan-art',
          }),
        }),
        ...(image ? { image } : {}),
        ...(lastFrame ? { last_frame: lastFrame } : {}),
        ...(references.length ? { images: references } : {}),
      },
      input,
      label,
      { redesign },
    );

  try {
    // A content refusal of a text prompt is the prompt's, on every account:
    // rewritten and resubmitted rather than walked across the roster
    // (`refusal.ts`). With an image attached it is the *frame's* — the
    // orchestrator regenerates the scene it came from (docs/adr/0030), so
    // no rewrite is tried here.
    return withSentPrompt(
      await withRefusalRewrite(
        ctx,
        gateway,
        {
        prompt: input.prompt,
        label,
        hasImage: image !== null,
        // With a source image the frame is normally what the filter read, so
        // the orchestrator redraws that first and no rewrite happens (ADR
        // 0030). Once it has tried a new frame and been refused again, the
        // wording is all that is left, and it gets exactly one attempt.
        maxRewrites: image ? (rewriteAfterFrame(ctx.checkpoint.previous) ? 1 : 0) : undefined,
      },
        submit,
      ),
    );
  } catch (cause) {
    if (cause instanceof ToolPermanentError && producedImageInstead(cause)) {
      throw new ToolTransientError(cause.message, cause, {
        retryAfterMs: 10_000,
        remediation:
          "Flow's composer read the prompt as a still. It is submitted once more with an explicit video instruction.",
      });
    }
    if (cause instanceof ToolPermanentError && composerReadFailed(cause)) {
      throw new ToolTransientError(cause.message, cause, {
        retryAfterMs: 20_000,
        remediation:
          "The gateway could not find that model in Flow's composer this time — the dropdown is read from a live page and the read comes and goes. Nothing was spent; it is tried again. If it keeps happening, open Flow on the gateway machine and check the model's exact display name.",
      });
    }
    throw cause;
  }
}

async function generateQwen(
  ctx: ToolContext,
  input: z.infer<typeof qwenTextInput> | z.infer<typeof qwenImageInput>,
  label: string,
) {
  const gateway = await resolveGateway(ctx, input.credentialId);

  await ctx.reportProgress(5, 'Preparing the request');
  const image =
    'image' in input ? await artifactAsDataUri(ctx, requireArtifact(input.image, 'image')) : null;

  // Qwen's route takes a prompt and an image. Nothing else is a field on it,
  // so nothing else is sent.
  const redesign = redesignRequested(ctx.checkpoint.previous);
  const unsafe = unsafeRefusal(ctx.checkpoint.previous);
  const submit = (prompt: string) =>
    submitAndStore(ctx, gateway, 'qwen', { prompt: withOriginality(prompt, { redesign, unsafe }), ...(image ? { image } : {}) }, input, label, { redesign });

  return withSentPrompt(
    await withRefusalRewrite(
      ctx,
      gateway,
      {
        prompt: input.prompt,
        label,
        hasImage: image !== null,
        // With a source image the frame is normally what the filter read, so
        // the orchestrator redraws that first and no rewrite happens (ADR
        // 0030). Once it has tried a new frame and been refused again, the
        // wording is all that is left, and it gets exactly one attempt.
        maxRewrites: image ? (rewriteAfterFrame(ctx.checkpoint.previous) ? 1 : 0) : undefined,
      },
      submit,
    ),
  );
}

/** Records the rewrite a refusal earned, on the output and in the metadata. */
function withSentPrompt<R extends { output: object; metadata?: Record<string, unknown> }>(
  rewritten: { result: R; sentPrompt: string | null; rewrites: number },
): R {
  const { result, sentPrompt, rewrites } = rewritten;
  if (sentPrompt === null) return result;
  return {
    ...result,
    output: { ...result.output, sentPrompt },
    metadata: { ...(result.metadata ?? {}), promptRewrites: rewrites },
  };
}

/**
 * Shared declaration. Everything here is a property of "a generation on
 * somebody else's machine": no local CPU, memory or VRAM is claimed, because
 * claiming it would make these nodes queue behind local work they do not
 * compete with — and one pool slot is taken, because a gateway holds one
 * browser session per provider and two clips at once collide in it
 * (docs/adr/0018).
 */
const shared = {
  version: '1.1.0',
  category: 'generation',
  timeoutMs: TOOL_TIMEOUT_MS,
  // Three attempts, widely spaced. Only a failure the gateway codes as
  // retryable (`busy`, `provider_unavailable`, a lost job), a composer read
  // that failed, or Flow choosing a still for a video prompt is transient at
  // all — see `packages/gateway-providers/errors` — and of those only the
  // last spends credits, once. Everything else fails on the first attempt.
  retry: { attempts: 3, backoffMs: 30_000 },
  // A second run is a second generation and a second charge against the
  // account's quota — never free to repeat.
  idempotent: false,
  healthCheck: unprobedHealth,
} as const;

/** One lane per provider: a Flow render and a Qwen render do not share a session (docs/adr/0021). */
const flowResources = { pool: 'api-wrapper', lane: 'flow' } as const;
/** A Flow video may wait in the gateway's queue — renders ahead, an account's rest — before it renders. */
const flowShared = { ...shared, timeoutMs: FLOW_VIDEO_TOOL_TIMEOUT_MS, resources: flowResources } as const;
const qwenResources = { pool: 'api-wrapper', lane: 'qwen' } as const;

export const flowTextToVideoTool = defineTool({
  ...flowShared,
  id: 'apiwrapper.flow.text-to-video',
  name: 'Flow Text to Video',
  description: 'Generates a 15-second video clip from a prompt, through Google Flow (Omni 1.2).',
  inputSchema: flowTextInput,
  outputSchema,
  node: { icon: 'Clapperboard', brand: 'flow' },
  execute: (input, ctx) => generateFlow(ctx, input, 'Flow text to video'),
});

export const qwenTextToVideoTool = defineTool({
  ...shared,
  resources: qwenResources,
  id: 'apiwrapper.qwen.text-to-video',
  name: 'Qwen Text to Video',
  description: 'Generates a video clip from a prompt, through Qwen (Wan).',
  inputSchema: qwenTextInput,
  outputSchema,
  node: { icon: 'Clapperboard', brand: 'qwen' },
  execute: (input, ctx) => generateQwen(ctx, input, 'Qwen text to video'),
});

export const flowImageToVideoTool = defineTool({
  ...flowShared,
  id: 'apiwrapper.flow.image-to-video',
  name: 'Flow Image to Video',
  description: 'Animates a still image into a 15-second clip, through Google Flow (Omni 1.2).',
  inputSchema: flowImageInput,
  outputSchema,
  node: { icon: 'Film', brand: 'flow' },
  execute: (input, ctx) => generateFlow(ctx, input, 'Flow image to video'),
});

export const flowIngredientsToVideoTool = defineTool({
  ...flowShared,
  id: 'apiwrapper.flow.ingredients-to-video',
  name: 'Flow Ingredients to Video',
  description:
    "Generates a clip that keeps up to three reference pictures' subjects and style — a character sheet, a prop, a place — through Google Flow's Ingredients (Omni 1.2, 15 s).",
  inputSchema: flowIngredientsInput,
  outputSchema,
  node: { icon: 'Layers', brand: 'flow' },
  execute: (input, ctx) => generateFlow(ctx, input, 'Flow ingredients to video'),
});

export const qwenImageToVideoTool = defineTool({
  ...shared,
  resources: qwenResources,
  id: 'apiwrapper.qwen.image-to-video',
  name: 'Qwen Image to Video',
  description: 'Animates a still image, through Qwen (Wan).',
  inputSchema: qwenImageInput,
  outputSchema,
  node: { icon: 'Film', brand: 'qwen' },
  execute: (input, ctx) => generateQwen(ctx, input, 'Qwen image to video'),
});
