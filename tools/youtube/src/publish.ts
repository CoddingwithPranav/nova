import { z } from 'zod';
import {
  artifactIdOf,
  credential,
  defineTool,
  fileReference,
  ToolPermanentError,
  ui,
  type ToolContext,
} from '@homelab/tool-sdk';
import { publishedPostSchema, toolResult } from '@homelab/shared';
import { callYouTube, type Auth } from './client.js';
import { resumableUpload, uploadThumbnail } from './upload.js';

/**
 * Publish a video to YouTube.
 *
 * The one node here with a genuinely irreversible side effect, and it is
 * written accordingly: `idempotent: false`, so the worker never auto-retries
 * once `execute` has begun. A retried upload is a duplicate public video, and
 * no amount of tidying afterwards makes that not have happened.
 *
 * **Quota, verified 2026-08-28.** `videos.insert` costs 1 unit against a
 * separate bucket capped at **100 uploads a day** — not the ~1600 units of the
 * general pool that the older documentation describes. The expensive calls here
 * are the ones that follow: `thumbnails.set`, `playlistItems.insert` and
 * `videos.update` are 50 units each from the general 10 000-unit pool.
 */


const inputSchema = z.object({
  account: credential('google-youtube', { label: 'YouTube account' }),

  video: fileReference({ kinds: ['VIDEO'], describe: 'The video file' }),

  title: z.string().min(1).max(100).describe('Video title — YouTube allows 100 characters'),

  description: ui(
    z.string().max(5000).default('').describe('Description — 5,000 characters'),
    { control: 'textarea' },
  ),

  tags: z
    .string()
    .max(500)
    .default('')
    .describe('Comma-separated tags. YouTube counts 500 characters in total.'),

  categoryId: ui(
    z.string().default('22').describe('YouTube category'),
    {
      control: 'select',
      options: [
        { value: '1', label: 'Film & Animation' },
        { value: '2', label: 'Autos & Vehicles' },
        { value: '10', label: 'Music' },
        { value: '15', label: 'Pets & Animals' },
        { value: '17', label: 'Sports' },
        { value: '20', label: 'Gaming' },
        { value: '22', label: 'People & Blogs' },
        { value: '23', label: 'Comedy' },
        { value: '24', label: 'Entertainment' },
        { value: '25', label: 'News & Politics' },
        { value: '26', label: 'Howto & Style' },
        { value: '27', label: 'Education' },
        { value: '28', label: 'Science & Technology' },
      ],
    },
  ),

  /**
   * Private by default, and deliberately.
   *
   * A publishing node whose default is `public` turns a mistake in any upstream
   * node into something the internet has already seen. Private is recoverable;
   * public is not.
   */
  privacy: ui(
    z.enum(['private', 'unlisted', 'public']).default('private').describe('Who can see it'),
    { control: 'select' },
  ),

  publishAt: ui(
    z
      .string()
      .optional()
      .describe('Schedule it. Requires privacy to be private until then.'),
    { control: 'datetime' },
  ),

  thumbnail: fileReference({
    kinds: ['IMAGE'],
    describe: 'A custom thumbnail — needs a verified channel',
  }).optional(),

  playlistId: z.string().max(80).optional().describe('Add it to this playlist'),

  madeForKids: z
    .boolean()
    .default(false)
    .describe('Declare whether this is made for children — YouTube requires an answer'),

  /**
   * On by default, because everything the templates upload is generated.
   * YouTube requires the disclosure for realistic altered or synthetic
   * content, and an undisclosed AI video is what gets a channel a strike.
   */
  syntheticMedia: z
    .boolean()
    .default(true)
    .describe('Disclose altered or synthetic (AI-generated) content — YouTube requires it for realistic AI media'),

  language: ui(
    z.string().max(8).optional().describe('The spoken language'),
    { control: 'searchable-select', optionsSource: 'languages' },
  ),
});

const outputSchema = z.object({
  videoId: z.string(),
  url: z.string(),
  status: z.string(),
  publishedAt: z.string().nullable(),
  /**
   * What YouTube actually set, read back after the upload. Differs from the
   * `privacy` asked for when YouTube overrode it — an API project that has
   * not passed Google's compliance audit can have every upload locked private.
   */
  effectivePrivacy: z.enum(['private', 'unlisted', 'public']).nullable(),
  thumbnailUploaded: z.boolean(),
  addedToPlaylist: z.boolean(),
  /** What the worker records for the Performance page (docs/adr/0024). */
  published: publishedPostSchema,
});

export const youtubePublishTool = defineTool({
  id: 'youtube.publish',
  name: 'YouTube Publisher',
  version: '1.0.0',
  description: 'Upload a video with its metadata, thumbnail, playlist and publication time.',
  category: 'publishing',
  inputSchema,
  outputSchema,

  // Four hours: a long video over a domestic uplink genuinely takes this.
  timeoutMs: 14_400_000,
  /**
   * One attempt. The worker honours this because `idempotent` is false, and a
   * retried upload is a duplicate public video.
   */
  retry: { attempts: 1, backoffMs: 0 },
  idempotent: false,
  node: { icon: 'Youtube', brand: 'youtube' },
  social: { platform: 'YOUTUBE', role: 'publish' },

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
    const auth: Auth = { accessToken };
    const started = Date.now();

    const artifactId = artifactIdOf(input.video);
    if (!artifactId) {
      throw new ToolPermanentError('The video input is not a file reference.', undefined, {
        remediation: 'Bind it to the video a previous node produced.',
      });
    }

    if (input.publishAt && input.privacy !== 'private') {
      // YouTube ignores `publishAt` unless the video is private, and the
      // result is a video that goes public immediately — the exact opposite of
      // what scheduling was asked for.
      throw new ToolPermanentError(
        'A scheduled video must be private until its publication time.',
        undefined,
        { remediation: 'Set privacy to Private, or clear the publication time.' },
      );
    }

    const video = await ctx.readArtifact(artifactId);
    // The stream is opened again inside the upload, so this one is closed
    // rather than left dangling on the socket.
    video.stream.destroy();

    await ctx.reportProgress(10, `Starting the upload — ${megabytes(video.bytes)} MB`);

    const uploaded = await resumableUpload(ctx, {
      artifactId,
      mimeType: video.mimeType || 'video/*',
      totalBytes: video.bytes,
      accessToken,
      metadata: {
        snippet: {
          title: input.title,
          description: input.description,
          tags: parseTags(input.tags),
          categoryId: input.categoryId,
          ...(input.language ? { defaultLanguage: input.language } : {}),
        },
        status: {
          privacyStatus: input.privacy,
          ...(input.publishAt ? { publishAt: new Date(input.publishAt).toISOString() } : {}),
          selfDeclaredMadeForKids: input.madeForKids,
          containsSyntheticMedia: input.syntheticMedia,
        },
      },
      onProgress: (percent, message) => ctx.reportProgress(percent, message),
    });

    const videoId = String(uploaded['id'] ?? '');
    if (!videoId) {
      throw new ToolPermanentError('YouTube accepted the upload but returned no video id.');
    }

    await ctx.reportProgress(70, 'Uploaded — finishing up');

    /**
     * Everything past this point is a *separate* API call against a video that
     * already exists.
     *
     * Each is attempted independently and its failure recorded rather than
     * thrown: the irreversible thing has already happened, and turning "the
     * thumbnail needs a verified channel" into a failed node would hide a
     * successful publish behind a red box.
     */
    const notes: Array<{ level: 'WARN'; message: string }> = [];

    let thumbnailUploaded = false;
    const thumbnailId = input.thumbnail ? artifactIdOf(input.thumbnail) : null;
    if (thumbnailId) {
      try {
        await uploadThumbnail(ctx, { videoId, artifactId: thumbnailId, accessToken });
        thumbnailUploaded = true;
      } catch (error) {
        notes.push({
          level: 'WARN',
          message: `The video published, but the thumbnail did not: ${
            error instanceof Error ? error.message : 'unknown error'
          }`,
        });
      }
    }

    let addedToPlaylist = false;
    if (input.playlistId) {
      try {
        await callYouTube(ctx, {
          path: '/playlistItems',
          method: 'POST',
          operation: 'playlistItems.insert',
          auth,
          query: { part: 'snippet' },
          body: {
            snippet: {
              playlistId: input.playlistId,
              resourceId: { kind: 'youtube#video', videoId },
            },
          },
        });
        addedToPlaylist = true;
      } catch (error) {
        notes.push({
          level: 'WARN',
          message: `The video published, but the playlist add did not: ${
            error instanceof Error ? error.message : 'unknown error'
          }`,
        });
      }
    }

    const status = (uploaded['status'] as Record<string, unknown> | undefined) ?? {};

    const effectivePrivacy = await readBackPrivacy(ctx, auth, videoId);
    if (effectivePrivacy && effectivePrivacy !== input.privacy) {
      notes.push({ level: 'WARN', message: privacyOverridden(input.privacy, effectivePrivacy) });
    }

    return toolResult(
      {
        videoId,
        url: `https://www.youtube.com/watch?v=${videoId}`,
        status: String(status['uploadStatus'] ?? 'uploaded'),
        publishedAt: (status['publishAt'] as string | undefined) ?? null,
        effectivePrivacy,
        thumbnailUploaded,
        addedToPlaylist,
        published: {
          platform: 'YOUTUBE' as const,
          credentialId: input.account,
          externalId: videoId,
          url: `https://www.youtube.com/watch?v=${videoId}`,
          title: input.title,
          caption: input.description,
          // YouTube decides what is a Short from the file (vertical, three
          // minutes or less), and the upload response does not say. The tag is
          // the signal the templates put there; the stats reader corrects it.
          kind: /#shorts?\b/i.test(`${input.title} ${input.description} ${input.tags}`)
            ? ('SHORT' as const)
            : ('VIDEO' as const),
          publishedAt: (status['publishAt'] as string | undefined) ?? new Date().toISOString(),
        },
      },
      {
        metadata: {
          privacy: input.privacy,
          effectivePrivacy,
          syntheticMedia: input.syntheticMedia,
          scheduled: Boolean(input.publishAt),
          bytes: video.bytes,
          // Named so an operator can see what a run cost against a bucket of
          // only a hundred a day.
          quotaSpent: describeQuota({ thumbnail: thumbnailUploaded, playlist: addedToPlaylist }),
        },
        metrics: {
          durationMs: Date.now() - started,
          bytes: video.bytes,
          uploadQuotaCalls: 1,
        },
        logs: notes,
      },
    );
  },
});

type Privacy = 'private' | 'unlisted' | 'public';

const READBACK_POLLS = 6;
const READBACK_INTERVAL_MS = 10_000;

/**
 * Reads the video's status back once YouTube has processed it.
 *
 * The insert response echoes what was *asked for*. What YouTube *did* shows
 * only after processing — and for an API project that has not passed Google's
 * compliance audit it is always `private`, however the request was phrased.
 * Reporting the requested value as success is how the lab told an operator
 * for a week that their videos were public.
 *
 * Bounded to a minute: a video still processing after that is reported from
 * whatever the last read said, and `youtube.stats` corrects it later.
 */
async function readBackPrivacy(ctx: ToolContext, auth: Auth, videoId: string): Promise<Privacy | null> {
  let last: Privacy | null = null;
  for (let poll = 0; poll < READBACK_POLLS; poll += 1) {
    let payload: unknown;
    try {
      payload = await callYouTube(ctx, {
        path: '/videos',
        operation: 'videos.list',
        auth,
        query: { part: 'status', id: videoId },
      });
    } catch (error) {
      ctx.logger.warn('Could not read the video back after upload', {
        error: error instanceof Error ? error.message : String(error),
      });
      return last;
    }
    const item = ((payload as { items?: Array<Record<string, unknown>> } | null)?.items ?? [])[0];
    const status = (item?.['status'] as Record<string, unknown> | undefined) ?? undefined;
    if (!status) return last;
    const privacy = status['privacyStatus'];
    if (privacy === 'private' || privacy === 'unlisted' || privacy === 'public') last = privacy;
    if (status['uploadStatus'] === 'processed' || poll === READBACK_POLLS - 1) return last;
    await wait(READBACK_INTERVAL_MS, ctx.signal);
  }
  return last;
}

export function privacyOverridden(requested: Privacy, effective: Privacy): string {
  return (
    `YouTube set this video to ${effective}, not ${requested}. Uploads from an API project that has not ` +
    'passed Google\'s compliance audit are locked private — apply at ' +
    'https://developers.google.com/youtube/v3/guides/quota_and_compliance_audits, or change it by hand in YouTube Studio.'
  );
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

function describeQuota(done: { thumbnail: boolean; playlist: boolean }): string {
  const general = (done.thumbnail ? 50 : 0) + (done.playlist ? 50 : 0);
  return `1 of 100 daily uploads; ${general} units from the general pool`;
}

function parseTags(raw: string): string[] {
  return raw
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean)
    .slice(0, 30);
}


function megabytes(bytes: number): number {
  return Math.round(bytes / 1024 / 1024);
}
