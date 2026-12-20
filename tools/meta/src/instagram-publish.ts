import { z } from 'zod';
import {
  artifactIdOf,
  credential,
  defineTool,
  fileReference,
  ToolPermanentError,
  ToolTransientError,
  ui,
  type ToolContext,
} from '@homelab/tool-sdk';
import { publishedPostSchema, toolResult } from '@homelab/shared';
import { graph, IG_GRAPH, wait } from './graph.js';

/**
 * Publish a Reel to an Instagram professional account.
 *
 * **There is no private option.** The API publishes to the account's grid and
 * Reels tab or not at all, so this node has no privacy field — a review gate
 * upstream is the only place to stop a Reel going public.
 *
 * `video_url`, fetched by Instagram from a link the lab signs. The resumable
 * upload to `rupload.facebook.com` exists only for apps on Facebook Login;
 * the Instagram Login API this credential speaks (graph.instagram.com)
 * accepted `upload_type=resumable`, ignored it, and answered "The parameter
 * video_url is required". Nothing here is publicly reachable, so the link is
 * a signed, expiring one the API serves without a session
 * (`ctx.shareArtifact`) — which needs `API_PUBLIC_URL` to be the lab's real
 * address. Three steps — a container, Instagram's processing, then
 * `media_publish`.
 *
 * Each step's id is saved to `ctx.checkpoint` the moment it is issued
 * (ADR 0023), so a retry carries on from where the last attempt got to rather
 * than creating a second container — and, crucially, never publishes twice: a
 * container Instagram reports as already `PUBLISHED` ends the node rather than
 * starting over.
 */

const inputSchema = z.object({
  account: credential('instagram', { label: 'Instagram account' }),
  video: fileReference({ kinds: ['VIDEO'], describe: 'The Reel — MP4, 9:16, 3 to 90 seconds' }),
  caption: ui(
    z.string().max(2200).default('').describe('Caption, with hashtags — Instagram allows 2,200 characters'),
    { control: 'textarea' },
  ),
  shareToFeed: z
    .boolean()
    .default(true)
    .describe('Also show it on the profile grid, not only in the Reels tab'),
  coverAtSeconds: z
    .number()
    .min(0)
    .max(900)
    .optional()
    .describe('Use the frame at this second as the cover (leave empty for Instagram to choose)'),
});

const outputSchema = z.object({
  mediaId: z.string(),
  url: z.string().nullable(),
  published: publishedPostSchema,
});

interface Checkpoint {
  containerId?: string;
  mediaId?: string;
}

/** How long Instagram has to fetch the video; its processing rarely takes two minutes. */
const SHARE_TTL_MS = 30 * 60_000;

/** Instagram's processing is usually under two minutes; ten is generous. */
const PROCESS_BUDGET_MS = 10 * 60_000;
const POLL_MS = 6_000;

export const instagramPublishTool = defineTool({
  id: 'instagram.publish',
  name: 'Instagram Reel',
  version: '1.0.0',
  description: 'Publish a video as a Reel to an Instagram professional account. Always public.',
  category: 'publishing',
  inputSchema,
  outputSchema,
  timeoutMs: 75 * 60_000,
  retry: { attempts: 1, backoffMs: 0 },
  idempotent: false,
  resources: { concurrency: 2 },
  node: { icon: 'Instagram', brand: 'instagram', label: 'Instagram Reel' },
  social: { platform: 'INSTAGRAM', role: 'publish' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const values = await ctx.credentials.get(input.account, 'instagram');
    const token = values['accessToken'];
    if (!token) {
      throw new ToolPermanentError('That Instagram account is not connected.', undefined, {
        remediation: 'Press Connect on it in Settings → Integrations.',
      });
    }
    const userId = values['accountId'] || (await whoAmI(ctx, token));

    const artifactId = artifactIdOf(input.video);
    if (!artifactId) {
      throw new ToolPermanentError('The video input is not a file reference.', undefined, {
        remediation: 'Bind it to the video a previous node produced.',
      });
    }

    const state: Checkpoint = { ...(ctx.checkpoint.previous as Checkpoint | null) };
    const save = () => ctx.checkpoint.save({ ...state });

    if (state.mediaId) {
      await ctx.reportProgress(95, 'Already published by an earlier attempt');
      return finish(ctx, token, input, state.mediaId);
    }

    // A container from an earlier attempt is reused if Instagram still has
    // it; one that expired or failed is abandoned for a fresh one.
    if (state.containerId) {
      const status = await containerStatus(ctx, token, state.containerId);
      if (status.code === 'PUBLISHED') {
        throw new ToolPermanentError(
          'An earlier attempt already published this Reel, but its id was lost before it could be recorded.',
          undefined,
          { remediation: 'It is on the account — check the Reels tab. Nothing was published twice.' },
        );
      }
      if (status.code === 'ERROR' || status.code === 'EXPIRED') {
        state.containerId = undefined;
      }
    }

    if (!state.containerId) {
      const videoUrl = await ctx.shareArtifact(artifactId, { ttlMs: SHARE_TTL_MS });
      if (!videoUrl) {
        throw new ToolPermanentError(
          'Instagram fetches the video from a public link, and this lab has no public address to give it.',
          undefined,
          {
            remediation:
              'Set API_PUBLIC_URL to the address the internet reaches this lab at (deploy.sh sets it), and INTERNAL_API_TOKEN, then restart the worker.',
          },
        );
      }
      await ctx.reportProgress(5, 'Creating the Reel on Instagram');
      const created = await graph(ctx, {
        url: `${IG_GRAPH}/${userId}/media`,
        method: 'POST',
        token,
        what: 'Creating the Reel',
        form: {
          media_type: 'REELS',
          video_url: videoUrl,
          caption: input.caption,
          share_to_feed: input.shareToFeed,
          ...(input.coverAtSeconds !== undefined ? { thumb_offset: Math.round(input.coverAtSeconds * 1000) } : {}),
        },
      });
      state.containerId = String(created['id'] ?? '');
      if (!state.containerId) throw new ToolTransientError('Instagram created no container.');
      await save();
    }

    await ctx.reportProgress(60, 'Instagram is processing the video');
    await untilFinished(ctx, token, state.containerId);

    await ctx.reportProgress(85, 'Publishing');
    const published = await graph(ctx, {
      url: `${IG_GRAPH}/${userId}/media_publish`,
      method: 'POST',
      token,
      what: 'Publishing the Reel',
      form: { creation_id: state.containerId },
    });
    state.mediaId = String(published['id'] ?? '');
    if (!state.mediaId) throw new ToolPermanentError('Instagram published the Reel but returned no id.');
    // Saved before anything else can fail: this is the id that stops a retry
    // from publishing the same video a second time.
    await save();

    return finish(ctx, token, input, state.mediaId);
  },
});

async function finish(
  ctx: ToolContext,
  token: string,
  input: z.infer<typeof inputSchema>,
  mediaId: string,
) {
  // The permalink is a nicety; a published Reel without one is still published.
  const media = await graph(ctx, {
    url: `${IG_GRAPH}/${mediaId}`,
    token,
    what: 'Reading the published Reel',
    query: { fields: 'permalink,timestamp' },
  }).catch(() => ({}) as Record<string, unknown>);

  const url = typeof media['permalink'] === 'string' ? media['permalink'] : null;
  await ctx.reportProgress(100, 'Published');
  return toolResult({
    mediaId,
    url,
    published: {
      platform: 'INSTAGRAM' as const,
      credentialId: input.account,
      externalId: mediaId,
      url,
      title: firstLine(input.caption),
      caption: input.caption,
      kind: 'REEL' as const,
      publishedAt: typeof media['timestamp'] === 'string' ? media['timestamp'] : new Date().toISOString(),
    },
  });
}

async function whoAmI(ctx: ToolContext, token: string): Promise<string> {
  const me = await graph(ctx, { url: `${IG_GRAPH}/me`, token, what: 'Reading the account', query: { fields: 'user_id' } });
  const id = me['user_id'] ?? me['id'];
  if (!id) throw new ToolPermanentError('Could not tell which Instagram account this is. Press Connect again.');
  return String(id);
}

async function containerStatus(ctx: ToolContext, token: string, containerId: string) {
  const status = await graph(ctx, {
    url: `${IG_GRAPH}/${containerId}`,
    token,
    what: 'Checking the upload',
    query: { fields: 'status_code,status' },
  });
  return { code: String(status['status_code'] ?? ''), detail: String(status['status'] ?? '') };
}

/** Polls the container until Instagram has processed the video. */
async function untilFinished(ctx: ToolContext, token: string, containerId: string): Promise<void> {
  const deadline = Date.now() + PROCESS_BUDGET_MS;
  while (Date.now() < deadline) {
    const status = await containerStatus(ctx, token, containerId);
    if (status.code === 'FINISHED') return;
    if (status.code === 'ERROR') {
      throw new ToolPermanentError(`Instagram could not process the video: ${status.detail}`, undefined, {
        remediation: 'Reels want MP4 (H.264, AAC), 9:16, 3–90 seconds, 23–60 fps, under 300 MB.',
      });
    }
    if (status.code === 'EXPIRED') throw new ToolTransientError('The upload expired before it was published.');
    await wait(POLL_MS, ctx.signal);
  }
  throw new ToolTransientError('Instagram is still processing the video after ten minutes.');
}

function firstLine(caption: string): string {
  return (caption.split('\n')[0] ?? '').replace(/#\S+/g, '').trim().slice(0, 120);
}
