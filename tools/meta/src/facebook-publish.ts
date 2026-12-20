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
import { FB_GRAPH, graph, GRAPH_VERSION, RUPLOAD, ruploadVideo, wait } from './graph.js';

/**
 * Publish a Reel to a Facebook Page.
 *
 * One Facebook connection manages several Pages, so the account and the Page
 * are two fields: the connection, then which of its Pages. The Page's own
 * token does the publishing — read once at connect and never expiring — so a
 * connection made months ago still publishes.
 *
 * The Reels publishing API, in three phases: `start` issues a video id, the
 * bytes go to `rupload.facebook.com`, `finish` sets the description and state.
 * The video id is checkpointed the moment it exists (ADR 0023), so a retry
 * resumes the upload from the byte Facebook already has instead of creating a
 * second Reel.
 */

const inputSchema = z.object({
  account: credential('facebook-pages', { label: 'Facebook connection' }),
  page: ui(z.string().min(1).describe('Which Page to publish to'), {
    control: 'searchable-select',
    optionsSource: 'facebook-pages',
    optionsParams: { credentialId: 'account' },
  }),
  video: fileReference({ kinds: ['VIDEO'], describe: 'The Reel — MP4, 9:16, 3 to 90 seconds' }),
  description: ui(
    z.string().max(5000).default('').describe('Description, with hashtags'),
    { control: 'textarea' },
  ),
  state: ui(
    z
      .enum(['PUBLISHED', 'DRAFT'])
      .default('PUBLISHED')
      .describe('Publish now, or leave it as a draft on the Page to publish by hand'),
    { control: 'select' },
  ),
});

const outputSchema = z.object({
  videoId: z.string(),
  url: z.string().nullable(),
  state: z.string(),
  published: publishedPostSchema,
});

interface Checkpoint {
  videoId?: string;
  finished?: boolean;
}

const PROCESS_BUDGET_MS = 15 * 60_000;
const POLL_MS = 8_000;

export const facebookPublishTool = defineTool({
  id: 'facebook.publish',
  name: 'Facebook Reel',
  version: '1.0.0',
  description: 'Publish a video as a Reel to one of your Facebook Pages.',
  category: 'publishing',
  inputSchema,
  outputSchema,
  timeoutMs: 75 * 60_000,
  retry: { attempts: 1, backoffMs: 0 },
  idempotent: false,
  resources: { concurrency: 2 },
  node: { icon: 'Facebook', brand: 'facebook', label: 'Facebook Reel' },
  social: { platform: 'FACEBOOK', role: 'publish' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const values = await ctx.credentials.get(input.account, 'facebook-pages');
    const token = pageToken(values, input.page);

    const artifactId = artifactIdOf(input.video);
    if (!artifactId) {
      throw new ToolPermanentError('The video input is not a file reference.', undefined, {
        remediation: 'Bind it to the video a previous node produced.',
      });
    }

    const state: Checkpoint = { ...(ctx.checkpoint.previous as Checkpoint | null) };
    const save = () => ctx.checkpoint.save({ ...state });

    let offset = 0;
    if (state.videoId && !state.finished) {
      // Resume from what Facebook already has, if the session is still alive.
      const status = await videoStatus(ctx, token, state.videoId).catch(() => null);
      const uploading = status?.['uploading_phase'] as { status?: string; bytes_transferred?: number } | undefined;
      if (!status) state.videoId = undefined;
      else if (uploading?.status === 'complete') offset = -1;
      else offset = Number(uploading?.bytes_transferred ?? 0) || 0;
    }

    if (!state.videoId) {
      await ctx.reportProgress(5, 'Starting the upload');
      const started = await graph(ctx, {
        url: `${FB_GRAPH}/${input.page}/video_reels`,
        method: 'POST',
        token,
        what: 'Starting the Reel upload',
        form: { upload_phase: 'start' },
      });
      state.videoId = String(started['video_id'] ?? '');
      if (!state.videoId) throw new ToolTransientError('Facebook issued no video id.');
      await save();
    }

    if (!state.finished && offset >= 0) {
      await ctx.reportProgress(15, offset > 0 ? 'Resuming the upload' : 'Uploading the video');
      await ruploadVideo(ctx, {
        url: `${RUPLOAD}/video-upload/${GRAPH_VERSION}/${state.videoId}`,
        token,
        artifactId,
        offset,
        what: 'Uploading the video to Facebook',
      });
    }

    if (!state.finished) {
      await ctx.reportProgress(60, input.state === 'DRAFT' ? 'Saving as a draft' : 'Publishing');
      await graph(ctx, {
        url: `${FB_GRAPH}/${input.page}/video_reels`,
        method: 'POST',
        token,
        what: 'Publishing the Reel',
        form: {
          upload_phase: 'finish',
          video_id: state.videoId,
          video_state: input.state,
          description: input.description,
        },
      });
      state.finished = true;
      await save();
    }

    await ctx.reportProgress(70, 'Facebook is processing the video');
    const final = await untilProcessed(ctx, token, state.videoId);

    const url =
      typeof final['permalink_url'] === 'string'
        ? absolute(final['permalink_url'])
        : `https://www.facebook.com/reel/${state.videoId}`;
    await ctx.reportProgress(100, input.state === 'DRAFT' ? 'Saved as a draft' : 'Published');
    return toolResult({
      videoId: state.videoId,
      url,
      state: input.state,
      published: {
        platform: 'FACEBOOK' as const,
        credentialId: input.account,
        externalId: state.videoId,
        url,
        title: (input.description.split('\n')[0] ?? '').replace(/#\S+/g, '').trim().slice(0, 120),
        caption: input.description,
        kind: 'REEL' as const,
        publishedAt: new Date().toISOString(),
      },
    });
  },
});

/** The chosen Page's token, from the ones the connect stored. */
export function pageToken(values: Readonly<Record<string, string>>, pageId: string): string {
  let tokens: Record<string, string> = {};
  try {
    tokens = JSON.parse(values['pageTokens'] ?? '{}') as Record<string, string>;
  } catch {
    // Treated as none, below.
  }
  const token = tokens[pageId];
  if (!token) {
    throw new ToolPermanentError(`This Facebook connection has no access to Page ${pageId}.`, undefined, {
      remediation: 'Press Connect on it in Settings and tick that Page, or choose another Page on the node.',
    });
  }
  return token;
}

async function videoStatus(ctx: ToolContext, token: string, videoId: string) {
  const video = await graph(ctx, {
    url: `${FB_GRAPH}/${videoId}`,
    token,
    what: 'Checking the video',
    query: { fields: 'status,permalink_url' },
  });
  return { ...(video['status'] as Record<string, unknown> | undefined), permalink_url: video['permalink_url'] } as Record<
    string,
    unknown
  >;
}

/** Waits until Facebook has processed and published (or drafted) the Reel. */
async function untilProcessed(ctx: ToolContext, token: string, videoId: string): Promise<Record<string, unknown>> {
  const deadline = Date.now() + PROCESS_BUDGET_MS;
  while (Date.now() < deadline) {
    const status = await videoStatus(ctx, token, videoId);
    const videoState = String(status['video_status'] ?? '');
    const processing = status['processing_phase'] as { status?: string; errors?: Array<{ message?: string }> } | undefined;
    const publishing = status['publishing_phase'] as { status?: string; errors?: Array<{ message?: string }> } | undefined;

    const errors = [...(processing?.errors ?? []), ...(publishing?.errors ?? [])];
    if (videoState === 'error' || processing?.status === 'error' || publishing?.status === 'error') {
      throw new ToolPermanentError(
        `Facebook could not process the video: ${errors.map((error) => error.message).filter(Boolean).join('; ') || videoState}`,
        undefined,
        { remediation: 'Reels want MP4 (H.264, AAC), 9:16, at least 540×960, 3–90 seconds.' },
      );
    }
    if (videoState === 'ready' || publishing?.status === 'complete') return status;
    await wait(POLL_MS, ctx.signal);
  }
  // Uploaded and finished; only the processing is slow. The Reel will appear.
  ctx.logger.warn('Facebook was still processing the Reel when the node stopped waiting');
  return {};
}

function absolute(url: string): string {
  return url.startsWith('http') ? url : `https://www.facebook.com${url}`;
}
