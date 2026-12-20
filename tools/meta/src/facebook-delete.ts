import { z } from 'zod';
import { credential, defineTool, ToolPermanentError } from '@homelab/tool-sdk';
import { deletedPostSchema, toolResult } from '@homelab/shared';
import { FB_GRAPH, graph, MetaAppRestrictedError, MetaObjectGoneError } from './graph.js';
import { pageTokens } from './facebook-stats.js';

/**
 * Deletes a Reel or a timeline post from a Page — the Performance page's
 * Delete button.
 *
 * A post belongs to one Page and only that Page's token may delete it, so each
 * Page's token is tried in turn, the way `facebook.stats` reads. A post Meta
 * says is gone — deleted in the app first — is the same outcome, reported as
 * `alreadyGone`. An app restriction is not: the post is still up, and saying
 * otherwise would hide it from the one page that shows it exists.
 *
 * Instagram has no equivalent here. Deleting media is a Facebook Login
 * capability and this lab connects Instagram through Instagram Login.
 */
const inputSchema = z.object({
  account: credential('facebook-pages', { label: 'Facebook connection' }),
  postId: z.string().min(1).describe('The Reel or post to delete, for good'),
});

const outputSchema = z.object({ deleted: deletedPostSchema });

export const facebookDeleteTool = defineTool({
  id: 'facebook.delete',
  name: 'Delete Facebook Post',
  version: '1.0.0',
  description: 'Deletes a Reel or a post from a Page, permanently. The Performance page records it as removed.',
  category: 'publishing',
  inputSchema,
  outputSchema,
  timeoutMs: 60_000,
  // A second delete of the same post answers "does not exist", which is
  // reported as already gone rather than as a failure.
  retry: { attempts: 3, backoffMs: 10_000 },
  idempotent: true,
  node: { icon: 'Trash2', brand: 'facebook', label: 'Delete Facebook Post' },
  social: { platform: 'FACEBOOK', role: 'delete' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const tokens = Object.values(pageTokens(await ctx.credentials.get(input.account, 'facebook-pages')));
    if (tokens.length === 0) {
      throw new ToolPermanentError('This Facebook connection has no Page tokens.', undefined, {
        remediation: 'Press Connect on it in Settings → Integrations and tick the Page the post is on.',
      });
    }

    await ctx.reportProgress(20, 'Deleting the post');
    let last: Error = new Error('No Page could delete it');
    for (const token of tokens) {
      try {
        await graph(ctx, { url: `${FB_GRAPH}/${input.postId}`, method: 'DELETE', token, what: `Deleting ${input.postId}` });
        await ctx.reportProgress(100, 'Deleted');
        return toolResult({ deleted: { platform: 'FACEBOOK' as const, externalId: input.postId, alreadyGone: false } });
      } catch (error) {
        if (error instanceof MetaObjectGoneError) {
          await ctx.reportProgress(100, 'It was already gone');
          return toolResult({ deleted: { platform: 'FACEBOOK' as const, externalId: input.postId, alreadyGone: true } });
        }
        // A restricted app is restricted for every Page; trying the others
        // would only repeat Meta's answer.
        if (error instanceof MetaAppRestrictedError || !(error instanceof ToolPermanentError)) throw error;
        last = error;
      }
    }
    throw last;
  },
});
