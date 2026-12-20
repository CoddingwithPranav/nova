import { z } from 'zod';
import { credential, defineTool, ToolPermanentError } from '@homelab/tool-sdk';
import { deletedPostSchema, toolResult } from '@homelab/shared';
import { callYouTube } from './client.js';

/**
 * Deletes a video from the channel — the Performance page's Delete button.
 *
 * `videos.delete` is 50 units from the general pool and needs the `youtube`
 * scope, which the connect already asks for. A 404 is a video already gone —
 * deleted in Studio first — and is the same outcome, reported as such rather
 * than as a failure that would leave the post on the page.
 */
const inputSchema = z.object({
  account: credential('google-youtube', { label: 'YouTube account' }),
  videoId: z.string().min(1).describe('The video to delete, for good'),
});

const outputSchema = z.object({ deleted: deletedPostSchema });

export const youtubeDeleteTool = defineTool({
  id: 'youtube.delete',
  name: 'Delete YouTube Video',
  version: '1.0.0',
  description: 'Deletes a video from the connected channel, permanently. The Performance page records it as removed.',
  category: 'publishing',
  inputSchema,
  outputSchema,
  timeoutMs: 60_000,
  // Deleting twice is harmless — the second answers 404, "already gone".
  retry: { attempts: 3, backoffMs: 10_000 },
  idempotent: true,
  node: { icon: 'Trash2', brand: 'youtube', label: 'Delete YouTube Video' },
  social: { platform: 'YOUTUBE', role: 'delete' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const { accessToken } = await ctx.credentials.get(input.account, 'google-youtube');
    if (!accessToken) {
      throw new ToolPermanentError('That YouTube account is not connected.', undefined, {
        remediation: 'Press Connect on the credential in Settings → Integrations.',
      });
    }
    await ctx.reportProgress(20, 'Deleting the video');
    const answer = (await callYouTube(ctx, {
      path: '/videos',
      method: 'DELETE',
      operation: 'videos.delete',
      auth: { accessToken },
      query: { id: input.videoId },
      accept: [404],
    })) as { status?: number } | null;
    const alreadyGone = answer?.status === 404;
    await ctx.reportProgress(100, alreadyGone ? 'It was already gone' : 'Deleted');
    return toolResult(
      { deleted: { platform: 'YOUTUBE' as const, externalId: input.videoId, alreadyGone } },
      { metadata: { quotaSpent: '50 units from the general pool' } },
    );
  },
});
