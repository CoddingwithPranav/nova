import { z } from 'zod';
import { defineTool, ToolPermanentError, ToolTransientError, ui, type ToolContext } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import {
  gatewayRequest,
  isProviderHiccup,
  MUSIC_TIMEOUT_MS,
  resolveGateway,
  withAccountFallback,
  storeGatewayAsset,
  type StoredMedia,
} from '@homelab/gateway-providers';
import {
  fileOutputSchema,
  gatewayCredentialField,
  gatewayMetadata,
  promptField,
  TOOL_TIMEOUT_MS,
  unprobedHealth,
} from './common.js';
import { audioFromVideo, needsAudioExtraction } from './music-audio.js';

/**
 * Text to music, through a Gemini account.
 *
 * The one thing to know about this node: **the gateway's music route is
 * synchronous.** It blocks for as long as the generation takes — its watchdog
 * allows fifteen minutes — and then answers `200` with the track. There is no
 * job id, so there is nothing to poll and nothing to resume: if the call is
 * lost, the generation is lost with it. Hence the near-16-minute per-call
 * timeout, well above every other gateway call.
 *
 * Flow Music is deliberately not offered. Its wrapper exists on the gateway and
 * works differently in every respect — an async job, a browser extension rather
 * than a Firefox profile, a signed-in tab that must be left open, and an A/B
 * pair rather than one track — so it is a separate node's job, not a second
 * option on this one.
 */

const inputSchema = z.object({
  prompt: promptField('a slow lo-fi beat, warm tape saturation, no vocals'),
  lyrics: ui(
    z
      .string()
      .max(8_000)
      .optional()
      .describe(
        'Words to sing, one line per lyric line. Sent after the description as the lyrics of the track; leave empty for an instrumental. Bind an idea node\'s `lyrics` here.',
      ),
    { control: 'textarea', placeholder: '[Verse 1]\nRain on the window, tea going cold…' },
  ),
  pro: z
    .boolean()
    .default(true)
    .describe('A full-length track rather than a roughly 30-second clip. Costs more quota.'),
  alsoStoreVideo: ui(
    z
      .boolean()
      .default(false)
      .describe("Also store Gemini's visualiser video beside the audio."),
    { label: 'Keep the visualiser' },
  ),
  credentialId: gatewayCredentialField,
});

const outputSchema = z.object({
  success: z.boolean(),
  audio: fileOutputSchema,
  /** Gemini's visualiser, when it was asked for and returned. */
  video: fileOutputSchema.nullable(),
  artifactId: z.string(),
  provider: z.string(),
  prompt: z.string(),
});

interface GeminiMusicResponse {
  text?: string | null;
  model?: string | null;
  assets?: { kind?: string | null; url: string }[];
}

/**
 * What Gemini's music tool is asked for: the description, and the lyrics
 * under a heading it recognises. Kept as a function so the wire prompt is
 * testable and the stored `prompt` output stays exactly what was typed.
 */
export function musicPrompt(prompt: string, lyrics: string | undefined): string {
  const words = lyrics?.trim();
  if (!words) return prompt;
  // "Original" and "written for this track" are load-bearing: Gemini's music
  // tool is cautious about lyrics that might be someone else's, and answered
  // "I'm taking extra care to avoid generating music with potential
  // copyright" to a plain "Lyrics:" heading over verses written minutes
  // earlier by the idea node.
  return `${prompt.trim()}\n\nSing these original lyrics, written for this track (not from any existing song), in this order:\n${words}`;
}

/** `ctx.memory` scope listing the Gemini accounts that last made a track, newest first. */
const MUSIC_ACCOUNTS_SCOPE = 'gemini:music-accounts';

async function generate(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  const gateway = await resolveGateway(ctx, input.credentialId);

  await ctx.reportProgress(10, 'Writing the track — Gemini works synchronously');
  const startedAt = Date.now();
  const wirePrompt = musicPrompt(input.prompt, input.lyrics);
  // Whether a Google account can make music is per account, and the gateway
  // rotates them: one of three here produces a track, the other two answer
  // "Something went wrong … try again" — sometimes as a 422, sometimes as a
  // 200 with an apology and no asset. So the node walks the roster itself
  // before calling it a failure (`withAccountFallback`).
  const hasAudio = (body: GeminiMusicResponse) =>
    (body.assets ?? []).some((asset) => (asset.kind ?? '').toLowerCase() === 'audio');
  // Only some accounts can make music, and a four-account walk in roster
  // order kept missing them (WildyPop and SnackGroove failed on 2026-10-18
  // after six refusals while other accounts had made tracks the week before).
  // The accounts that last made one are tried first, and the walk goes on
  // through most of the roster before calling it a refusal.
  const remembered = await ctx.memory.recent(MUSIC_ACCOUNTS_SCOPE, 20).catch(() => []);
  const prefer = [...new Set(remembered.map((entry) => entry.value['account']).filter((id): id is string => typeof id === 'string'))];
  const { result: answer, attempts } = await withAccountFallback(ctx, gateway, {
    wrapper: 'gemini',
    label: 'Text to music',
    prefer,
    maxAttempts: 12,
    run: (account) =>
      gatewayRequest<GeminiMusicResponse>(ctx, gateway, {
        wrapper: 'gemini',
        path: '/v1/music',
        body: {
          prompt: wirePrompt,
          pro: input.pro,
          download_type: input.alsoStoreVideo ? 'both' : 'audio',
          ...(account ? { account } : {}),
        },
        // The gateway's own watchdog allows 900 s; this waits a little past
        // it so the gateway is the one that gives up, and the one that says why.
        timeoutMs: MUSIC_TIMEOUT_MS,
      }).then((response) => ({ ...response, account: response.account })),
    isHiccup: (response) => !hasAudio(response.data) && isProviderHiccup(response.data.text ?? ''),
    // Whether the music tool exists at all is per account — the gateway's
    // 422 for that reads the same whether Gemini apologised or refused — so
    // any of those is worth the next account before it is a failure.
    walkOn: (cause) =>
      cause instanceof ToolTransientError ||
      /did not invoke its music generation tool/i.test((cause as Error).message),
  });
  const body = answer.data;

  await ctx.reportProgress(85, 'Downloading the track');
  let audio: StoredMedia | null = null;
  let video: StoredMedia | null = null;

  for (const asset of body.assets ?? []) {
    const kind = (asset.kind ?? '').toLowerCase();
    // A thumbnail is neither. Gemini returns one per media file with
    // `download_type: both`, and storing it as the track would look like a
    // successful run that produced a 12 KB "song".
    if (kind.endsWith('_thumbnail')) continue;
    const isVideo = kind === 'video';
    // The gateway's `download_type` already decides what it fetches, but it
    // defaults to `both` — so an unwanted visualiser is skipped here too rather
    // than stored and left for someone to wonder about.
    if (isVideo && !input.alsoStoreVideo) continue;
    const stored = await storeGatewayAsset(ctx, gateway, {
      wrapper: 'gemini',
      url: asset.url,
      kind: isVideo ? 'VIDEO' : 'AUDIO',
      metadata: { provider: 'gemini', prompt: input.prompt, kind: asset.kind ?? 'audio' },
    });
    if (isVideo) video = stored;
    else if (!audio) audio = stored;
  }

  // The Gemini app returns its player's MP4 (music_app.py in the gateway):
  // the song is the audio inside it, so that becomes the track and the MP4
  // is kept as the node's video.
  if (audio && needsAudioExtraction(audio)) {
    await ctx.reportProgress(90, 'Lifting the track out of the Gemini app video');
    const wrapped = audio;
    audio = await audioFromVideo(ctx, wrapped, { provider: 'gemini', prompt: input.prompt, kind: 'audio' });
    video ??= wrapped;
  }

  if (!audio) {
    throw new ToolPermanentError(
      `Gemini finished without returning a track${body.text ? `: ${body.text.slice(0, 300)}` : '.'}`,
      undefined,
      {
        remediation:
          'The account may be out of music quota for today, or Gemini answered in text. The gateway response is kept in this node\'s metadata; a retry would spend the quota again.',
      },
    );
  }

  // Remembered so the next track asks this account first (`prefer` above).
  if (answer.account) await ctx.memory.append(MUSIC_ACCOUNTS_SCOPE, { account: answer.account }).catch(() => undefined);

  await ctx.reportProgress(100, 'Stored');

  return toolResult(
    {
      success: true,
      audio,
      video,
      artifactId: audio.artifactId,
      provider: 'gemini',
      prompt: input.prompt,
    },
    {
      metadata: gatewayMetadata({
        provider: 'gemini',
        route: 'POST /gemini/v1/music',
        account: answer.account,
        model: body.model,
        response: body,
        extra: {
          pro: input.pro,
          ...(attempts > 1 ? { accountsTried: attempts } : {}),
          ...(input.lyrics ? { lyricsLines: input.lyrics.split('\n').filter(Boolean).length } : {}),
          ...(body.text ? { note: body.text.slice(0, 500) } : {}),
        },
      }),
      metrics: { bytes: audio.size + (video?.size ?? 0), gatewayMs: Date.now() - startedAt },
    },
  );
}

export const musicTool = defineTool({
  id: 'apiwrapper.music',
  name: 'Text to Music',
  description:
    'Generates a music track from a description, through a Gemini web account, and stores it.',
  version: '1.1.0',
  category: 'generation',
  inputSchema,
  outputSchema,
  timeoutMs: TOOL_TIMEOUT_MS,
  retry: { attempts: 2, backoffMs: 30_000 },
  idempotent: false,
  // Its own lane: a track holds a whole Gemini-app Firefox, not a Gemini call.
  resources: { pool: 'api-wrapper', lane: 'gemini-music' },
  healthCheck: unprobedHealth,
  node: { icon: 'Music', brand: 'gemini' },
  execute: generate,
});
