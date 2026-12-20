import { z } from 'zod';
import {
  artifactIdsOf,
  credential,
  defineTool,
  fileReferenceList,
  ToolPermanentError,
  ui,
  type ToolContext,
} from '@homelab/tool-sdk';
import { publishedPostSchema, toolResult } from '@homelab/shared';
import { pageToken } from './facebook-publish.js';
import { FB_GRAPH, graph } from './graph.js';

/**
 * A post on a Facebook Page's timeline — words, a link, or photos.
 *
 * The Reel publisher puts a video in the Page's *Reels* tab; this is what
 * fills its *Posts*. Three shapes, from the inputs rather than a mode switch:
 *
 * - no photos → `POST /{page}/feed` with the message (and link, if any);
 * - one photo → `POST /{page}/photos` with the caption, which is a post;
 * - several → each uploaded unpublished, then one `/feed` post that
 *   attaches them all.
 *
 * Photos reach Facebook as signed, expiring links to this lab
 * (`ctx.shareArtifact`), the same way the Instagram Reel does, so the lab
 * needs its public address. Each Graph id is checkpointed the moment it
 * exists (ADR 0023): a retry reuses uploaded photos and never posts twice.
 */

const inputSchema = z.object({
  account: credential('facebook-pages', { label: 'Facebook connection' }),
  page: ui(z.string().min(1).describe('Which Page to post on'), {
    control: 'searchable-select',
    optionsSource: 'facebook-pages',
    optionsParams: { credentialId: 'account' },
  }),
  message: ui(z.string().max(63_206).default('').describe('What the post says'), { control: 'textarea' }),
  photos: fileReferenceList({
    kinds: ['IMAGE'],
    label: 'Photos',
    describe: 'Up to ten pictures, in order. Leave empty for a text or link post.',
    min: 0,
    max: 10,
  }).optional(),
  link: z.string().url().max(2000).optional().describe('A link to attach — ignored when there are photos'),
  scheduleAt: ui(
    z.string().optional().describe('Publish later, 10 minutes to 30 days from now. Empty publishes at once.'),
    { control: 'datetime' },
  ),
});

const outputSchema = z.object({
  postId: z.string(),
  url: z.string().nullable(),
  scheduled: z.boolean(),
  published: publishedPostSchema,
});

interface Checkpoint {
  photoIds?: string[];
  postId?: string;
}

const SHARE_TTL_MS = 30 * 60_000;
const MIN_SCHEDULE_MS = 10 * 60_000;
const MAX_SCHEDULE_MS = 30 * 24 * 60 * 60_000;

export const facebookPostTool = defineTool({
  id: 'facebook.post',
  name: 'Facebook Post',
  version: '1.0.0',
  description: 'Post words, a link or up to ten photos to a Facebook Page — now, or scheduled.',
  category: 'publishing',
  inputSchema,
  outputSchema,
  timeoutMs: 15 * 60_000,
  retry: { attempts: 1, backoffMs: 0 },
  idempotent: false,
  resources: { concurrency: 2 },
  node: { icon: 'Facebook', brand: 'facebook', label: 'Facebook Post' },
  social: { platform: 'FACEBOOK', role: 'publish' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const values = await ctx.credentials.get(input.account, 'facebook-pages');
    const token = pageToken(values, input.page);
    const photoArtifacts = artifactIdsOf(input.photos ?? []);
    const message = input.message.trim();
    if (!message && photoArtifacts.length === 0 && !input.link) {
      throw new ToolPermanentError('The post has nothing in it.', undefined, {
        remediation: 'Give it a message, a link or at least one photo.',
      });
    }
    const schedule = scheduleOf(input.scheduleAt);

    const state: Checkpoint = { ...(ctx.checkpoint.previous as Checkpoint | null) };
    const save = () => ctx.checkpoint.save({ ...state });

    if (!state.postId) {
      if (photoArtifacts.length === 1) {
        await ctx.reportProgress(20, 'Posting the photo');
        const posted = await graph(ctx, {
          url: `${FB_GRAPH}/${input.page}/photos`,
          method: 'POST',
          token,
          what: 'Posting the photo',
          form: {
            url: await shareOrExplain(ctx, photoArtifacts[0]!),
            ...(message ? { caption: message } : {}),
            ...publishing(schedule),
          },
        });
        // A photo answers with its own id and the post that carries it; the
        // post is what has a permalink and a timeline entry.
        state.postId = String(posted['post_id'] ?? posted['id'] ?? '');
      } else {
        const attached: string[] = [...(state.photoIds ?? [])];
        for (const [index, artifactId] of photoArtifacts.entries()) {
          if (index < attached.length) continue;
          await ctx.reportProgress(10 + Math.round((index / photoArtifacts.length) * 50), `Uploading photo ${index + 1}/${photoArtifacts.length}`);
          const uploaded = await graph(ctx, {
            url: `${FB_GRAPH}/${input.page}/photos`,
            method: 'POST',
            token,
            what: `Uploading photo ${index + 1}`,
            form: { url: await shareOrExplain(ctx, artifactId), published: false },
          });
          attached.push(String(uploaded['id'] ?? ''));
          state.photoIds = attached;
          await save();
        }
        await ctx.reportProgress(70, schedule ? 'Scheduling the post' : 'Posting');
        const form: Record<string, string | number | boolean | undefined> = {
          ...(message ? { message } : {}),
          ...(attached.length === 0 && input.link ? { link: input.link } : {}),
          ...publishing(schedule),
        };
        attached.forEach((id, index) => {
          form[`attached_media[${index}]`] = JSON.stringify({ media_fbid: id });
        });
        const posted = await graph(ctx, { url: `${FB_GRAPH}/${input.page}/feed`, method: 'POST', token, what: 'Posting', form });
        state.postId = String(posted['id'] ?? '');
      }
      if (!state.postId) throw new ToolPermanentError('Facebook accepted the post but returned no id.');
      await save();
    }

    const url = await permalink(ctx, token, state.postId);
    await ctx.reportProgress(100, schedule ? `Scheduled for ${new Date(schedule * 1000).toISOString()}` : 'Posted');
    return toolResult(
      {
        postId: state.postId,
        url,
        scheduled: Boolean(schedule),
        published: {
          platform: 'FACEBOOK' as const,
          credentialId: input.account,
          externalId: state.postId,
          url,
          title: (message.split('\n')[0] ?? '').replace(/#\S+/g, '').trim().slice(0, 120),
          caption: message,
          kind: 'POST' as const,
          publishedAt: schedule ? new Date(schedule * 1000).toISOString() : new Date().toISOString(),
        },
      },
      { metadata: { photos: photoArtifacts.length, scheduled: Boolean(schedule), link: input.link ?? null } },
    );
  },
});

/** Unix seconds to publish at, or null for now. Refuses a time Facebook would. */
export function scheduleOf(value: string | undefined, now = Date.now()): number | null {
  if (!value) return null;
  const at = Date.parse(value);
  if (Number.isNaN(at)) {
    throw new ToolPermanentError(`"${value}" is not a date.`, undefined, { remediation: 'Pick a time in the schedule field.' });
  }
  if (at - now < MIN_SCHEDULE_MS || at - now > MAX_SCHEDULE_MS) {
    throw new ToolPermanentError('Facebook schedules posts between 10 minutes and 30 days ahead.', undefined, {
      remediation: 'Pick a time in that window, or clear the field to post now.',
    });
  }
  return Math.floor(at / 1000);
}

function publishing(schedule: number | null): Record<string, string | number | boolean> {
  return schedule ? { published: false, scheduled_publish_time: schedule } : { published: true };
}

async function shareOrExplain(ctx: ToolContext, artifactId: string): Promise<string> {
  const url = await ctx.shareArtifact(artifactId, { ttlMs: SHARE_TTL_MS });
  if (!url) {
    throw new ToolPermanentError('Facebook fetches photos from a public link, and this lab has no public address to give it.', undefined, {
      remediation: 'Set API_PUBLIC_URL to the address the internet reaches this lab at (deploy.sh sets it), then restart the worker.',
    });
  }
  return url;
}

/** The post's permalink — a nicety: a post without one is still posted. */
async function permalink(ctx: ToolContext, token: string, postId: string): Promise<string | null> {
  try {
    const post = await graph(ctx, { url: `${FB_GRAPH}/${postId}`, token, what: 'Reading the post', query: { fields: 'permalink_url' } });
    return typeof post['permalink_url'] === 'string' ? post['permalink_url'] : null;
  } catch (error) {
    ctx.logger.warn(`Posted, but the permalink could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
