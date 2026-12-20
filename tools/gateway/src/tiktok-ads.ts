import { z } from 'zod';
import { defineTool, FailureCode, ToolPermanentError, type ToolContext } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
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
} from '@homelab/gateway-providers';
import {
  fileOutputSchema,
  gatewayCredentialField,
  gatewayMetadata,
  GENERATION_TIMEOUT_MS,
  promptField,
  requireArtifact,
  sourceImageField,
  TOOL_TIMEOUT_MS,
  unprobedHealth,
} from './common.js';

/**
 * TikTok Ads Creative Studio (Symphony), two nodes.
 *
 * **Proven live, end to end, multiple times**: real submissions, real
 * rendered clips, real downloads, through the actual gateway contract below
 * — see `docs/tools/gateway.md`'s TikTok Ads section and
 * `gateway/src/wrappers/tiktok_ads/client.py`'s module docstring for the
 * composer quirks that drove its design (a reproducible first-character
 * typing bug, a post-submit navigation to a separate results page, a job-
 * card matching bug that could grab a different job's video).
 *
 * `showcase_product` on `apiwrapper.tiktok-ads.showcase-product` is **not
 * implemented** — checked live and not found anywhere on this account (not
 * the mode dropdown, the Image tab, Trends, or the Products catalog); it
 * may be region- or account-tier-gated. The node exists so the shape is
 * there once it is; calling it raises a clear error rather than silently
 * driving a different mode.
 *
 * Two nodes, not one with a `mode` dropdown — the same reasoning
 * `apiwrapper.flow.*` and `apiwrapper.qwen.*` already follow: Showcase
 * Products always takes a product photo and is never free text alone, so a
 * single node would need a `showWhen` that hides most of its own shape until
 * a mode is picked.
 *
 * - **`apiwrapper.tiktok-ads.video`** — Text to Video (prompt alone) or Image
 *   to Video (prompt + an optional source image), matching TikTok's own
 *   composer which shares one surface for both.
 * - **`apiwrapper.tiktok-ads.showcase-product`** — Showcase Products: a
 *   product photo is required; the prompt only steers the angle/mood.
 *
 * `template` and `duration` are unverified option sets (see `common.ts`'s
 * sibling `liveFlowSetting` for the pattern this should eventually follow —
 * reading real choices off the live composer rather than a hardcoded enum).
 * Left as free-form optional strings/numbers until a live session confirms
 * what TikTok actually offers.
 *
 * Both nodes fold in up to three recent `tiktok-ads:inspiration` memory
 * entries (`node.memory`, written by Settings → Gateway's "Capture
 * template") as style guidance on the *wire* prompt only — pattern, never
 * copied wording, the same reasoning this repo already states for chart
 * songs (`music.inspire`). The stored/returned `prompt` stays exactly what
 * the operator typed.
 */

const outputSchema = z.object({
  success: z.boolean(),
  video: fileOutputSchema,
  artifactId: z.string(),
  prompt: z.string(),
  gatewayJobId: z.string(),
});

const videoInput = z.object({
  prompt: promptField('a 25% off summer sale on running shoes, fast cuts, bold on-screen text'),
  image: sourceImageField('Optional product photo for Image to Video; omit for Text to Video').optional(),
  template: z
    .string()
    .optional()
    .describe('A Templates-tab preset, by name — the real list is unverified; leave empty to use none.'),
  duration: z
    .number()
    .int()
    .optional()
    .describe('Clip length in seconds. Public docs say Text to Video is a fixed 5s; unverified for other modes.'),
  credentialId: gatewayCredentialField,
});

const showcaseInput = z.object({
  image: sourceImageField('The product photo to turn into an ad'),
  prompt: z
    .string()
    .max(4_000)
    .optional()
    .describe('Optional: the angle, mood or setting to ask for. Showcase Products works from the photo first.'),
  credentialId: gatewayCredentialField,
});

const resources = { pool: 'api-wrapper', lane: 'tiktok-ads' } as const;

/** Written by Settings → Gateway's "Capture template" (`GatewayService.captureInspiration`). */
const INSPIRATION_SCOPE = 'tiktok-ads:inspiration';
const INSPIRATION_REMEMBERED = 3;

/**
 * Up to three recent captured templates, folded into one line — pattern
 * only, never the source's wording verbatim (ADR 0029 memory, the same
 * reasoning as `music.inspire`'s "takes what a chart song says, never its
 * words"). `null` when nothing has been captured yet, so a fresh lab's
 * prompt is untouched rather than carrying an empty aside.
 */
async function recentInspiration(ctx: ToolContext): Promise<string | null> {
  const entries = await ctx.memory.recent(INSPIRATION_SCOPE, INSPIRATION_REMEMBERED).catch(() => []);
  const notes = entries
    .map((entry) => entry.value as { category?: string | null; note?: string | null })
    .filter((value): value is { category?: string | null; note: string } => Boolean(value.note))
    .map((value) => (value.category ? `${value.category}: ${value.note}` : value.note));
  return notes.length > 0 ? notes.join(' | ') : null;
}

/** Said ahead of the prompt on the wire only — never in the stored/returned prompt. */
function withInspiration(prompt: string, guidance: string | null): string {
  if (!guidance) return prompt;
  return `Style inspiration from recently captured templates (pattern only, do not copy wording): ${guidance}\n\n${prompt}`;
}

const shared = {
  version: '1.0.0',
  category: 'generation',
  timeoutMs: TOOL_TIMEOUT_MS,
  resources,
  // Not idempotent: a retry is a second generation and a second charge,
  // exactly like every other gateway video node.
  idempotent: false,
  healthCheck: unprobedHealth,
} as const;

async function submitAndStore(
  ctx: ToolContext,
  gateway: Awaited<ReturnType<typeof resolveGateway>>,
  body: Record<string, unknown>,
  prompt: string,
  label: string,
  sourceImageArtifactId?: string,
) {
  const startedAt = Date.now();
  const submitted = await submitOrResume<GatewayVideoJob>(ctx, gateway, {
    wrapper: 'tiktok-ads',
    path: '/v1/video',
    body,
    label,
  });
  const jobId = submitted.jobId;

  const finished = await pollVideoJob(ctx, gateway, {
    wrapper: 'tiktok-ads',
    jobId,
    timeoutMs: GENERATION_TIMEOUT_MS,
    label,
  });

  const assets = assetsOf(finished);
  const asset = pickAsset(assets, 'video');
  if (!asset) {
    throw new ToolPermanentError(
      `The tiktok-ads job ${jobId} completed without returning a clip${finished.text ? `: ${finished.text}` : '.'}`,
      undefined,
      {
        ...(isContentRefusal(finished.text) ? { code: FailureCode.CONTENT_REFUSED } : {}),
        remediation:
          'TikTok Ads answered with text rather than a video, or the composer automation is not finished (gateway/src/wrappers/tiktok_ads/client.py) — check that file before assuming the account or prompt is at fault.',
      },
    );
  }

  await ctx.reportProgress(85, 'Downloading the clip');
  const video = await storeGatewayAsset(ctx, gateway, {
    wrapper: 'tiktok-ads',
    url: asset.url,
    kind: 'VIDEO',
    metadata: {
      provider: 'tiktok-ads',
      prompt,
      gatewayJobId: jobId,
      ...(sourceImageArtifactId ? { sourceImageArtifactId } : {}),
    },
  });
  await ctx.reportProgress(100, 'Stored');

  return toolResult(
    { success: true, video, artifactId: video.artifactId, prompt, gatewayJobId: jobId },
    {
      metadata: gatewayMetadata({
        provider: 'tiktok-ads',
        route: 'POST /tiktok-ads/v1/video',
        account: finished.account ?? submitted.account,
        gatewayJobId: jobId,
        response: finished,
        extra: {
          ...(finished.text ? { note: finished.text } : {}),
          ...(submitted.resumed ? { resumed: true } : {}),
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

async function generateVideo(ctx: ToolContext, input: z.infer<typeof videoInput>) {
  const gateway = await resolveGateway(ctx, input.credentialId);
  await ctx.reportProgress(5, 'Preparing the request');
  const sourceImageArtifactId = input.image ? requireArtifact(input.image, 'image') : undefined;
  const image = sourceImageArtifactId ? await artifactAsDataUri(ctx, sourceImageArtifactId) : null;
  const guidance = await recentInspiration(ctx);
  return submitAndStore(
    ctx,
    gateway,
    {
      prompt: withInspiration(input.prompt, guidance),
      mode: image ? 'image_to_video' : 'text_to_video',
      ...(image ? { image } : {}),
      ...(input.template ? { template: input.template } : {}),
      ...(input.duration ? { duration: input.duration } : {}),
    },
    input.prompt,
    'TikTok Ads video',
    sourceImageArtifactId,
  );
}

async function generateShowcase(ctx: ToolContext, input: z.infer<typeof showcaseInput>) {
  const gateway = await resolveGateway(ctx, input.credentialId);
  await ctx.reportProgress(5, 'Preparing the request');
  const sourceImageArtifactId = requireArtifact(input.image, 'image');
  const image = await artifactAsDataUri(ctx, sourceImageArtifactId);
  const prompt = input.prompt ?? 'Showcase this product';
  const guidance = await recentInspiration(ctx);
  return submitAndStore(
    ctx,
    gateway,
    { prompt: withInspiration(prompt, guidance), mode: 'showcase_product', image },
    prompt,
    'TikTok Ads showcase product',
    sourceImageArtifactId,
  );
}

export const tiktokAdsVideoTool = defineTool({
  ...shared,
  id: 'apiwrapper.tiktok-ads.video',
  name: 'TikTok Ads: Text/Image to Video',
  description: 'Generates an ad video clip from a prompt, optionally animating a product photo, through TikTok Ads Creative Studio (Symphony).',
  inputSchema: videoInput,
  outputSchema,
  node: { icon: 'Clapperboard', brand: 'tiktok' },
  execute: (input, ctx) => generateVideo(ctx, input),
});

export const tiktokAdsShowcaseProductTool = defineTool({
  ...shared,
  id: 'apiwrapper.tiktok-ads.showcase-product',
  name: 'TikTok Ads: Showcase Product',
  description: 'Turns a product photo directly into an ad clip, through TikTok Ads Creative Studio (Symphony Showcase Products).',
  inputSchema: showcaseInput,
  outputSchema,
  node: { icon: 'PackageSearch', brand: 'tiktok' },
  execute: (input, ctx) => generateShowcase(ctx, input),
});
