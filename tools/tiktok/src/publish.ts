import type { Readable } from 'node:stream';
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
import { chunkPlan, chunkRange, tiktok, wait } from './client.js';

/**
 * Post a video to TikTok, directly (not to the drafts inbox).
 *
 * **Private until audited.** TikTok restricts every post from an unaudited app
 * to `SELF_ONLY` — only the account holder can see it — and the privacy
 * dropdown here is read from the account's own `creator_info`, so it only ever
 * offers what TikTok will accept. That is also TikTok's rule: the choice must
 * come from `creator_info`, not from a fixed list.
 *
 * Direct Post with `FILE_UPLOAD`: `init` returns a publish id and an upload URL,
 * the bytes go up in ordered chunks (5–64 MB, the remainder riding on the last),
 * and the status endpoint says when TikTok has published it. The publish id is
 * checkpointed the moment it is issued (ADR 0023), so a retry polls the post it
 * already made rather than making another.
 */

const inputSchema = z.object({
  account: credential('tiktok', { label: 'TikTok account' }),
  video: fileReference({ kinds: ['VIDEO'], describe: 'The video — MP4, WebM or MOV' }),
  caption: ui(
    z.string().max(2200).default('').describe('Caption, with hashtags and @mentions'),
    { control: 'textarea' },
  ),
  privacy: ui(z.string().default('SELF_ONLY').describe('Who can see it — the account decides what is allowed'), {
    control: 'searchable-select',
    optionsSource: 'tiktok-privacy',
    optionsParams: { credentialId: 'account' },
  }),
  allowComments: z.boolean().default(true).describe('Let people comment'),
  allowDuet: z.boolean().default(false).describe('Let people duet it'),
  allowStitch: z.boolean().default(false).describe('Let people stitch it'),
  aiGenerated: z
    .boolean()
    .default(true)
    .describe('Label it as AI-generated content — TikTok requires this for realistic AI media'),
  coverAtSeconds: z.number().min(0).max(600).optional().describe('Use the frame at this second as the cover'),
});

const outputSchema = z.object({
  publishId: z.string(),
  postId: z.string().nullable(),
  status: z.string(),
  url: z.string().nullable(),
  published: publishedPostSchema,
});

interface Checkpoint {
  publishId?: string;
  uploaded?: boolean;
}

const PROCESS_BUDGET_MS = 15 * 60_000;
const POLL_MS = 7_000;

export const tiktokPublishTool = defineTool({
  id: 'tiktok.publish',
  name: 'TikTok Post',
  version: '1.0.0',
  description: 'Post a video to a TikTok account. Private (only you) until your TikTok app is audited.',
  category: 'publishing',
  inputSchema,
  outputSchema,
  timeoutMs: 60 * 60_000,
  retry: { attempts: 1, backoffMs: 0 },
  idempotent: false,
  resources: { concurrency: 2 },
  node: { icon: 'Music2', brand: 'tiktok', label: 'TikTok Post' },
  social: { platform: 'TIKTOK', role: 'publish' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const values = await ctx.credentials.get(input.account, 'tiktok');
    const token = values['accessToken'];
    if (!token) {
      throw new ToolPermanentError('That TikTok account is not connected.', undefined, {
        remediation: 'Press Connect on it in Settings → Integrations.',
      });
    }

    const artifactId = artifactIdOf(input.video);
    if (!artifactId) {
      throw new ToolPermanentError('The video input is not a file reference.', undefined, {
        remediation: 'Bind it to the video a previous node produced.',
      });
    }

    const state: Checkpoint = { ...(ctx.checkpoint.previous as Checkpoint | null) };

    if (!state.publishId || !state.uploaded) {
      // An upload URL lives an hour and cannot be resumed across attempts; a
      // publish id whose bytes never all arrived is simply abandoned.
      await ctx.reportProgress(5, 'Checking what this account may post');
      const creator = await tiktok(ctx, {
        path: '/post/publish/creator_info/query/',
        token,
        what: 'Reading the account',
      });
      const allowed = (creator['privacy_level_options'] as string[] | undefined) ?? [];
      if (allowed.length > 0 && !allowed.includes(input.privacy)) {
        throw new ToolPermanentError(
          `TikTok will not accept "${input.privacy}" for this account right now — it allows ${allowed.join(', ')}.`,
          undefined,
          {
            remediation: allowed.includes('SELF_ONLY')
              ? 'Choose "Only me" — an unaudited TikTok app can post privately only.'
              : 'Choose one of the listed privacy levels on the node.',
          },
        );
      }

      const artifact = await ctx.readArtifact(artifactId);
      const plan = chunkPlan(artifact.bytes);

      await ctx.reportProgress(10, 'Starting the post');
      const init = await tiktok(ctx, {
        path: '/post/publish/video/init/',
        token,
        what: 'Starting the post',
        body: {
          post_info: {
            title: input.caption,
            privacy_level: input.privacy,
            disable_comment: !input.allowComments || Boolean(creator['comment_disabled']),
            disable_duet: !input.allowDuet || Boolean(creator['duet_disabled']),
            disable_stitch: !input.allowStitch || Boolean(creator['stitch_disabled']),
            is_aigc: input.aiGenerated,
            ...(input.coverAtSeconds !== undefined
              ? { video_cover_timestamp_ms: Math.round(input.coverAtSeconds * 1000) }
              : {}),
          },
          source_info: {
            source: 'FILE_UPLOAD',
            video_size: artifact.bytes,
            chunk_size: plan.chunkSize,
            total_chunk_count: plan.count,
          },
        },
      });

      const publishId = String(init['publish_id'] ?? '');
      const uploadUrl = String(init['upload_url'] ?? '');
      if (!publishId || !uploadUrl) {
        artifact.stream.destroy();
        throw new ToolTransientError('TikTok issued no publish id or upload URL.');
      }
      state.publishId = publishId;
      state.uploaded = false;
      await ctx.checkpoint.save({ ...state });

      await uploadChunks(ctx, {
        url: uploadUrl,
        stream: artifact.stream,
        size: artifact.bytes,
        mimeType: normaliseMime(artifact.mimeType),
        plan,
      });
      state.uploaded = true;
      await ctx.checkpoint.save({ ...state });
    }

    await ctx.reportProgress(75, 'TikTok is processing the video');
    const result = await untilPublished(ctx, token, state.publishId);
    const postId = result.postId;
    const handle = values['accountHandle']?.replace(/^@/, '');
    const url = postId && handle ? `https://www.tiktok.com/@${handle}/video/${postId}` : null;

    await ctx.reportProgress(100, input.privacy === 'SELF_ONLY' ? 'Posted — visible only to you' : 'Posted');
    return toolResult(
      {
        publishId: state.publishId,
        postId,
        status: result.status,
        url,
        published: {
          platform: 'TIKTOK' as const,
          credentialId: input.account,
          // A private post gets no public id; the publish id is then the only
          // handle there is, marked so the stats reader knows it cannot query it.
          externalId: postId ?? `publish:${state.publishId}`,
          url,
          title: (input.caption.split('\n')[0] ?? '').replace(/#\S+/g, '').trim().slice(0, 120),
          caption: input.caption,
          kind: 'VIDEO' as const,
          publishedAt: new Date().toISOString(),
        },
      },
      { metadata: { privacy: input.privacy } },
    );
  },
});

/** Sends the file in TikTok's chunks, in order, from one pass over the stream. */
async function uploadChunks(
  ctx: ToolContext,
  input: { url: string; stream: Readable; size: number; mimeType: string; plan: { chunkSize: number; count: number } },
): Promise<void> {
  let index = 0;
  let pending: Buffer[] = [];
  let pendingBytes = 0;

  const send = async (chunk: Buffer) => {
    const { start, end } = chunkRange(input.size, input.plan, index);
    if (end - start + 1 !== chunk.length) {
      throw new ToolPermanentError(`Chunk ${index + 1} was ${chunk.length} bytes, expected ${end - start + 1}.`);
    }
    const response = await ctx.http.request(input.url, {
      method: 'PUT',
      headers: {
        'content-type': input.mimeType,
        'content-length': String(chunk.length),
        'content-range': `bytes ${start}-${end}/${input.size}`,
      },
      body: chunk,
      signal: ctx.signal,
      timeoutMs: 10 * 60_000,
      maxResponseBytes: 1024 * 1024,
    });
    // 206 for a chunk accepted, 201 for the last one.
    if (response.status !== 206 && response.status !== 201 && response.status !== 200) {
      const message = `TikTok refused chunk ${index + 1}/${input.plan.count} (${response.status})`;
      throw response.status >= 500 ? new ToolTransientError(message) : new ToolPermanentError(message);
    }
    index += 1;
    await ctx.reportProgress(15 + Math.round((index / input.plan.count) * 55), `Uploaded ${index}/${input.plan.count}`);
  };

  for await (const piece of input.stream) {
    pending.push(piece as Buffer);
    pendingBytes += (piece as Buffer).length;
    // Every chunk but the last is exactly chunkSize; the last takes the rest.
    while (index < input.plan.count - 1 && pendingBytes >= input.plan.chunkSize) {
      const all = Buffer.concat(pending);
      await send(all.subarray(0, input.plan.chunkSize));
      const rest = all.subarray(input.plan.chunkSize);
      pending = [rest];
      pendingBytes = rest.length;
    }
  }
  await send(Buffer.concat(pending));
}

async function untilPublished(ctx: ToolContext, token: string, publishId: string) {
  const deadline = Date.now() + PROCESS_BUDGET_MS;
  while (Date.now() < deadline) {
    const status = await tiktok(ctx, {
      path: '/post/publish/status/fetch/',
      token,
      what: 'Checking the post',
      body: { publish_id: publishId },
    });
    const state = String(status['status'] ?? '');
    const ids = (status['publicaly_available_post_id'] as Array<string | number> | undefined) ?? [];
    if (state === 'PUBLISH_COMPLETE') return { status: state, postId: ids[0] !== undefined ? String(ids[0]) : null };
    if (state === 'FAILED') {
      const reason = String(status['fail_reason'] ?? 'unknown');
      throw new ToolPermanentError(`TikTok could not publish the video: ${reason}`, undefined, {
        remediation: FAIL_REMEDIATION[reason] ?? 'Check the video and try again.',
      });
    }
    await wait(POLL_MS, ctx.signal);
  }
  throw new ToolTransientError('TikTok is still processing the video after fifteen minutes.');
}

const FAIL_REMEDIATION: Record<string, string> = {
  file_format_check_failed: 'TikTok wants MP4 (H.264), WebM or MOV.',
  duration_check_failed: "The video is longer than this account's limit, or shorter than three seconds.",
  frame_rate_check_failed: 'TikTok wants 23 to 60 frames per second.',
  picture_size_check_failed: 'TikTok wants at least 360 pixels on the short side and no more than 4096 on the long.',
  spam_risk_too_many_posts: 'TikTok has capped posting on this account for today. Try again tomorrow.',
  auth_removed: 'The account removed access for this app. Press Connect again.',
};

function normaliseMime(mimeType: string): string {
  if (mimeType === 'video/quicktime' || mimeType === 'video/webm') return mimeType;
  return 'video/mp4';
}
