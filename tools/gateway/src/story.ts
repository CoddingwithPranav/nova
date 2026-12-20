import { z } from 'zod';
import { defineTool, ToolPermanentError, ToolTransientError, ui, type ToolContext } from '@homelab/tool-sdk';
import {
  normaliseUploadKit,
  shotPrompt,
  storyBibleSchema,
  storyChapters,
  storyProblems,
  storySubtitles,
  toolResult,
  TOPIC_VIDEO_MODEL,
  uploadKitSchema,
  withChapters,
  type StoryBible,
} from '@homelab/shared';
import {
  artifactAsDataUri,
  assetsOf,
  gatewayRequest,
  isProviderHiccup,
  pickAsset,
  pollVideoJob,
  resolveGateway,
  storeGatewayAsset,
  withAccountFallback,
  type GatewayVideoJob,
} from '@homelab/gateway-providers';
import { fileOutputSchema, GENERATION_TIMEOUT_MS, gatewayCredentialField, requireArtifact, sourceImageField, unprobedHealth, withOriginality } from './common.js';
import { flowBody, withReferences } from './video.js';

/**
 * A long story, rendered (docs/long-story.md): every shot of a story bible,
 * through Flow's Ingredients, each held to the same faces and places by
 * pictures rather than words — the cast's character sheet, and a plate of the
 * shot's location drawn once here with Gemini.
 *
 * One Job for the whole film, because the shots share their references and
 * their progress: each shot's gateway job id, and then its stored clip, is
 * saved to the checkpoint the moment it exists (ADR 0023), so a worker
 * restart, a deploy or a retry resumes the film where it stood and never pays
 * for a finished shot twice. A few shots are in flight at once; the gateway
 * queues them and paces every account like a person (docs/flow-accounts.md),
 * which is why a film can take most of a day — and why this node is scheduled
 * weekly, not daily.
 */

const inputSchema = z.object({
  bible: z.record(z.string(), z.unknown()).describe("The story bible — bind `story.bible`'s `bible`."),
  castSheet: sourceImageField("The cast's character sheet — every character, drawn once (`apiwrapper.character`'s `sheet`)."),
  model: ui(z.string().optional().describe(`Ignored — every shot renders on ${TOPIC_VIDEO_MODEL}.`), { hidden: true }),
  kit: uploadKitSchema.optional().describe("The film's post (`story.bible`'s `kit`) — its YouTube description gains the chapters."),
  // Two, not three: each shot in flight is a Firefox in the gateway, and two
  // films at three each filled its memory until it was restarted and every
  // render inside was lost (nova, 2026-10-03).
  inFlight: z.number().int().min(1).max(8).default(2).describe('How many shots the gateway holds at once — each is a browser in the gateway. It queues and paces them per account either way.'),
  credentialId: gatewayCredentialField,
});

const outputSchema = z.object({
  clips: z.array(fileOutputSchema).describe('Every shot, in story order.'),
  film: z.array(fileOutputSchema).describe('The cold open, then every shot — bind into the stitch.'),
  subtitles: z.string().describe('SRT, each line over its own shot, after the cold open.'),
  chapters: z.string().describe('"00:00 Sequence" lines.'),
  kit: uploadKitSchema.describe('The post with its chapters — bind it to the review.'),
  shots: z.number(),
});

type Clip = z.infer<typeof fileOutputSchema>;
interface ShotState {
  gatewayJobId?: string;
  clip?: Clip;
  error?: string;
}
interface Progress {
  plates: Record<string, string>;
  shots: Record<string, ShotState>;
}

function progressOf(previous: Readonly<Record<string, unknown>> | null): Progress {
  const state = (previous?.['nodeState'] ?? {}) as Partial<Progress>;
  return { plates: { ...(state.plates ?? {}) }, shots: { ...(state.shots ?? {}) } };
}

/** An establishing plate of one location — the place, empty, in the film's look. */
export function platePrompt(bible: StoryBible, locationId: string): string {
  const place = bible.locations.find((location) => location.id === locationId);
  return `An establishing background plate for an animated film, wide 16:9, with no people or characters in it. ${bible.style} The place: ${place?.look ?? locationId}`;
}

async function drawPlate(ctx: ToolContext, gateway: Awaited<ReturnType<typeof resolveGateway>>, bible: StoryBible, locationId: string): Promise<string> {
  const { result: answer } = await withAccountFallback(ctx, gateway, {
    wrapper: 'gemini',
    label: `Draw the ${locationId} plate`,
    run: (account) =>
      gatewayRequest<{ text?: string | null; assets?: { kind?: string | null; url: string }[] }>(ctx, gateway, {
        wrapper: 'gemini',
        path: '/v1/image',
        body: { prompt: withOriginality(platePrompt(bible, locationId)), model: 'gemini-pro', ...(account ? { account } : {}) },
        timeoutMs: 6 * 60_000,
      }),
    isHiccup: (response) => !(response.data.assets ?? []).length && isProviderHiccup(response.data.text ?? ''),
  });
  const asset = (answer.data.assets ?? []).find((one) => (one.kind ?? 'image').toLowerCase() === 'image');
  if (!asset) throw new ToolTransientError(`Gemini drew no plate for ${locationId}${answer.data.text ? `: ${answer.data.text}` : '.'}`);
  const stored = await storeGatewayAsset(ctx, gateway, {
    wrapper: 'gemini',
    url: asset.url,
    kind: 'IMAGE',
    filename: `plate-${locationId}`,
    // Kept: a plate reaches no review, and a resumed film needs it still here.
    metadata: { kept: true, keptAt: new Date().toISOString(), plate: locationId, story: bible.title },
  });
  return stored.artifactId;
}

async function render(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  const parsed = storyBibleSchema.safeParse(input.bible);
  if (!parsed.success) throw new ToolPermanentError(`The story bible does not parse: ${parsed.error.issues.slice(0, 3).map((issue) => issue.message).join('; ')}`);
  const bible = parsed.data;
  const problems = storyProblems(bible);
  if (problems.length) throw new ToolPermanentError(`The story bible is not fit to render: ${problems.slice(0, 5).join('; ')}`);

  const gateway = await resolveGateway(ctx, input.credentialId);
  const progress = progressOf(ctx.checkpoint.previous);
  const save = () => ctx.checkpoint.save({ nodeState: progress });

  // The places, drawn once and kept.
  for (const location of bible.locations) {
    if (progress.plates[location.id]) continue;
    await ctx.reportProgress(2, `Drawing the ${location.name} plate`);
    progress.plates[location.id] = await drawPlate(ctx, gateway, bible, location.id);
    await save();
  }

  const cast = await artifactAsDataUri(ctx, requireArtifact(input.castSheet, 'castSheet'));
  const plates = new Map<string, string>();
  const plateOf = async (locationId: string) => {
    if (!plates.has(locationId)) plates.set(locationId, await artifactAsDataUri(ctx, progress.plates[locationId]!));
    return plates.get(locationId)!;
  };

  const total = bible.shots.length;
  const done = () => bible.shots.filter((_, index) => progress.shots[index]?.clip).length;

  const renderShot = async (index: number): Promise<void> => {
    const shot = bible.shots[index]!;
    const state: ShotState = progress.shots[index] ?? {};
    progress.shots[index] = state;
    if (state.clip) return;
    if (!state.gatewayJobId) {
      // The references, in the order the prompt names them: the cast when
      // anyone is on screen, then the place.
      const references = [...(shot.characterIds.length ? [cast] : []), await plateOf(shot.locationId)];
      const prompt = withOriginality(withReferences(shotPrompt(bible, shot), references.length));
      const submitted = await gatewayRequest<GatewayVideoJob>(ctx, gateway, {
        wrapper: 'flow',
        path: '/v1/video',
        body: { ...flowBody({ prompt, model: input.model, duration: bible.shotSeconds, resolution: '720p', aspectRatio: '16:9', outputCount: 1 }), images: references },
      });
      state.gatewayJobId = String((submitted.data as { id?: string }).id ?? '');
      delete state.error;
      await save();
    }
    try {
      // Queued behind the roster's pacing for as long as it takes: the
      // checkpoint holds the place, so the wait costs nothing.
      const finished = await pollVideoJob(ctx, gateway, {
        wrapper: 'flow',
        jobId: state.gatewayJobId!,
        timeoutMs: GENERATION_TIMEOUT_MS,
        maxQueueMs: 24 * 60 * 60_000,
        label: `Shot ${index + 1} of ${total}`,
      });
      const asset = pickAsset(assetsOf(finished), 'video');
      if (!asset) throw new ToolPermanentError(`Shot ${index + 1} came back without a clip${finished.text ? `: ${finished.text}` : '.'}`);
      const stored = await storeGatewayAsset(ctx, gateway, { wrapper: 'flow', url: asset.url, kind: 'VIDEO', filename: `shot-${String(index + 1).padStart(3, '0')}` });
      state.clip = stored as Clip;
      await save();
      await ctx.reportProgress(5 + Math.round((done() / total) * 90), `${done()} of ${total} shots`);
    } catch (cause) {
      // This shot is tried again on the next attempt, from scratch; the others go on.
      delete state.gatewayJobId;
      state.error = (cause as Error).message.slice(0, 300);
      await save();
    }
  };

  const pending = bible.shots.map((_, index) => index).filter((index) => !progress.shots[index]?.clip);
  let next = 0;
  const lane = async () => {
    while (next < pending.length) {
      const index = pending[next++]!;
      await renderShot(index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(input.inFlight, pending.length) }, lane));

  const failed = bible.shots.map((_, index) => index).filter((index) => !progress.shots[index]?.clip);
  if (failed.length) {
    throw new ToolTransientError(
      `${failed.length} of ${total} shots did not render (${failed.slice(0, 5).map((index) => `shot ${index + 1}: ${progress.shots[index]?.error ?? 'unknown'}`).join('; ')}).`,
      undefined,
      { remediation: 'The finished shots are kept; a retry renders only the missing ones.' },
    );
  }
  const clips = bible.shots.map((_, index) => progress.shots[index]!.clip!);
  const film = [...bible.coldOpen.map((number) => clips[number - 1]!), ...clips];
  return toolResult(
    {
      clips,
      film,
      subtitles: storySubtitles(bible),
      chapters: storyChapters(bible).join('\n'),
      kit: withChapters(normaliseUploadKit(input.kit ?? []), storyChapters(bible).join('\n')),
      shots: total,
    },
    { metadata: { story: bible.title, shots: total, plates: progress.plates } },
  );
}

export const storyRenderTool = defineTool({
  id: 'apiwrapper.story-render',
  name: 'Render a long story',
  version: '1.0.0',
  category: 'generation',
  description:
    "Renders every shot of a story bible through Flow's Ingredients — each held to the cast's character sheet and a plate of its location, drawn once — and resumes where it stood after any restart.",
  inputSchema,
  outputSchema,
  // A film is many paced renders: most of a day is normal.
  timeoutMs: 36 * 60 * 60_000,
  // Each attempt resumes from the checkpoint, so one costs nothing already
  // paid for — and every deploy that restarts the worker during a film's
  // day spends one (nova, 2026-10-03: two deploys left BuildBig on its last).
  retry: { attempts: 8, backoffMs: 5 * 60_000 },
  idempotent: true,
  resources: { pool: 'api-wrapper', lane: 'flow' },
  node: { icon: 'Clapperboard', brand: 'flow' },
  healthCheck: unprobedHealth,
  execute: (input, ctx) => render(input, ctx),
});
