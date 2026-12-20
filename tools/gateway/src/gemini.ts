import { z } from 'zod';
import { defineTool, fileReference, ToolPermanentError, type ToolContext } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import {
  artifactAsDataUri,
  assetsOf,
  gatewayRequest,
  pickAsset,
  pollVideoJob,
  resolveGateway,
  storeGatewayAsset,
  submitOrResume,
  type GatewayVideoJob,
} from '@homelab/gateway-providers';
import {
  fileOutputSchema,
  gatewayCredentialField,
  gatewayMetadata,
  GENERATION_TIMEOUT_MS,
  mediaFor,
  promptField,
  redesignRequested,
  withOriginality,
  requireArtifact,
  sourceImageField,
  TOOL_TIMEOUT_MS,
  unprobedHealth,
} from './common.js';

/**
 * Gemini's own video generation, as its own pair of nodes.
 *
 * Not a third option on the Flow/Qwen selector, because the account is
 * different, the quota is different, and the parameter set is smaller than
 * either: the Gemini web app runs Veo through a dedicated mode, and the only
 * things it takes are a prompt and an optional image. A `duration` or
 * `resolution` field here would be a control with nothing behind it.
 *
 * `model` is fixed at `gemini-3-video` because that is the only value the
 * gateway's video route accepts — it is sent explicitly rather than left to the
 * gateway's default so a change on that side is visible here rather than
 * silent.
 */

const GEMINI_VIDEO_MODEL = 'gemini-3-video';

const outputSchema = z.object({
  success: z.boolean(),
  video: fileOutputSchema,
  artifactId: z.string(),
  prompt: z.string(),
  gatewayJobId: z.string(),
});

const textInput = z.object({
  prompt: promptField('a hummingbird at a feeder, filmed at 240fps'),
  credentialId: gatewayCredentialField,
});

const imageInput = z.object({
  image: sourceImageField('The still to animate'),
  prompt: promptField('the camera drifts slowly to the left'),
  credentialId: gatewayCredentialField,
});

async function generate(
  ctx: ToolContext,
  input: z.infer<typeof textInput> | z.infer<typeof imageInput>,
  label: string,
) {
  const gateway = await resolveGateway(ctx, input.credentialId);

  await ctx.reportProgress(5, 'Preparing the request');
  const image =
    'image' in input ? await artifactAsDataUri(ctx, requireArtifact(input.image, 'image')) : null;

  const startedAt = Date.now();
  // Or resumed from an earlier attempt's checkpoint — see `submitOrResume`.
  const submitted = await submitOrResume<GatewayVideoJob>(ctx, gateway, {
    wrapper: 'gemini',
    path: '/v1/video',
    body: {
      prompt: withOriginality(input.prompt, { redesign: redesignRequested(ctx.checkpoint.previous) }),
      model: GEMINI_VIDEO_MODEL,
      ...(image ? { image } : {}),
    },
    label,
  });
  const jobId = submitted.jobId;

  const finished = await pollVideoJob(ctx, gateway, {
    wrapper: 'gemini',
    jobId,
    timeoutMs: GENERATION_TIMEOUT_MS,
    label,
    failureRemediation:
      'Gemini video needs an eligible account, a supported region and remaining daily video quota; its own message above says which. Flow is the working route to Veo from this lab.',
  });

  // Gemini nests its assets under `result`, where Flow and Qwen put them at
  // the top level, and returns the clip *and* its poster frame — so the kind
  // is named, and a `*_thumbnail` is never taken for the video.
  const assets = assetsOf(finished);
  const asset = pickAsset(assets, 'video');
  if (!asset) {
    throw new ToolPermanentError(
      `Gemini completed job ${jobId} without returning a video${finished.result?.text ? `: ${finished.result.text}` : '.'}`,
      undefined,
      { remediation: 'The account may be out of daily video quota, or Gemini answered in text. The gateway response is kept in this node\'s metadata.' },
    );
  }

  await ctx.reportProgress(85, 'Downloading the clip');
  const video = await storeGatewayAsset(ctx, gateway, {
    wrapper: 'gemini',
    url: asset.url,
    kind: 'VIDEO',
    metadata: { provider: 'gemini', prompt: input.prompt, gatewayJobId: jobId },
  });
  await ctx.reportProgress(100, 'Stored');

  return toolResult(
    {
      success: true,
      video,
      artifactId: video.artifactId,
      prompt: input.prompt,
      gatewayJobId: jobId,
    },
    {
      metadata: gatewayMetadata({
        provider: 'gemini',
        route: 'POST /gemini/v1/video',
        account: finished.account ?? submitted.account,
        gatewayJobId: jobId,
        model: GEMINI_VIDEO_MODEL,
        response: finished,
        extra: {
          ...(finished.result?.text ? { note: finished.result.text } : {}),
          ...(assets.length > 1 ? { assetsReturned: assets.length } : {}),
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

const shared = {
  version: '1.1.0',
  category: 'generation',
  timeoutMs: TOOL_TIMEOUT_MS,
  retry: { attempts: 2, backoffMs: 30_000 },
  idempotent: false,
  resources: { pool: 'api-wrapper', lane: 'gemini' },
  healthCheck: unprobedHealth,
  node: { icon: 'Sparkles', brand: 'gemini' },
} as const;

export const geminiTextToVideoTool = defineTool({
  ...shared,
  id: 'apiwrapper.gemini.text-to-video',
  name: 'Gemini Text to Video',
  description: "Generates a video from a prompt with Veo, through a Gemini web account.",
  inputSchema: textInput,
  outputSchema,
  execute: (input, ctx) => generate(ctx, input, 'Gemini text to video'),
});

export const geminiImageToVideoTool = defineTool({
  ...shared,
  id: 'apiwrapper.gemini.image-to-video',
  name: 'Gemini Image to Video',
  description: 'Animates a still image with Veo, through a Gemini web account.',
  inputSchema: imageInput,
  outputSchema,
  execute: (input, ctx) => generate(ctx, input, 'Gemini image to video'),
});

/**
 * Gemini *reading* a video or image, never generating one — the gateway's
 * `/v1/analyze` route, the plain `generate_content` path with a file
 * attached (`gateway/src/wrappers/gemini/service.py`'s `analyze_media`).
 * Unlike the video/image tools above, this spends no Veo or image-tool
 * quota: it is the same account's ordinary chat, asked to look at
 * something.
 *
 * `ideas.reel-inspire` is the first caller — a detailed read of a whole
 * Reel's motion, visual style and sound in one holistic pass, alongside the
 * frame grid and extracted audio it already reads separately.
 */
const analyzeInput = z.object({
  video: fileReference({ kinds: ['VIDEO'] }).optional().describe('The video to analyze.'),
  image: sourceImageField('A still to analyze, instead of a video').optional(),
  prompt: promptField('Describe the motion, visual style, pacing and music of this clip in detail.'),
  credentialId: gatewayCredentialField,
});

const analyzeOutputSchema = z.object({
  text: z.string(),
  model: z.string().nullable(),
});

export const geminiAnalyzeTool = defineTool({
  ...shared,
  id: 'apiwrapper.gemini.analyze',
  name: 'Gemini: Analyze Video or Image',
  description: "Asks a Gemini web account to describe or answer questions about an attached video or image — never generates one.",
  category: 'ai',
  idempotent: true,
  inputSchema: analyzeInput,
  outputSchema: analyzeOutputSchema,
  async execute(input, ctx) {
    const videoArtifactId = input.video ? requireArtifact(input.video, 'video') : null;
    const imageArtifactId = !videoArtifactId && input.image ? requireArtifact(input.image, 'image') : null;
    if (!videoArtifactId && !imageArtifactId) {
      throw new ToolPermanentError('Supply a video or an image to analyze.');
    }

    const gateway = await resolveGateway(ctx, input.credentialId);
    await ctx.reportProgress(10, 'Sending the media to Gemini');
    const video = videoArtifactId ? await mediaFor(ctx, videoArtifactId) : null;
    const image = !video && imageArtifactId ? await artifactAsDataUri(ctx, imageArtifactId) : null;

    const startedAt = Date.now();
    const answer = await gatewayRequest<{ text: string; model?: string | null; account?: string | null }>(ctx, gateway, {
      wrapper: 'gemini',
      path: '/v1/analyze',
      body: {
        prompt: input.prompt,
        ...(video ? { video } : {}),
        ...(image ? { image } : {}),
      },
      timeoutMs: GENERATION_TIMEOUT_MS,
    });

    await ctx.reportProgress(100, 'Read');
    return toolResult(
      { text: answer.data.text, model: answer.data.model ?? null },
      {
        metadata: gatewayMetadata({
          provider: 'gemini',
          route: 'POST /gemini/v1/analyze',
          account: answer.data.account ?? answer.account,
          response: answer.data,
        }),
        metrics: { gatewayMs: Date.now() - startedAt },
      },
    );
  },
});
