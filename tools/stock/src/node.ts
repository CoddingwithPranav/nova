import { z } from 'zod';
import { credential, defineTool, ToolPermanentError, ui, type ToolDefinition } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import type { StockAsset, StockProvider } from '@homelab/stock-providers';

/**
 * One node per stock library, built from one definition.
 *
 * The same factory argument as the AI and email nodes: an operator picks Pexels
 * or Unsplash deliberately, and they are different accounts with different
 * limits — but searching and downloading are identical, and one factory is what
 * stops them drifting.
 *
 * **Searching never downloads.** A search returns metadata and preview URLs;
 * a separate `download` operation fetches exactly one chosen asset into object
 * storage. The alternative — pulling twenty full-resolution videos to answer a
 * query — would spend the rate limit, the disk and several minutes on
 * nineteen assets nobody wanted.
 */

const OPERATIONS = ['searchPhotos', 'searchVideos', 'getPhoto', 'getVideo', 'download'] as const;

const inputSchema = (provider: StockProvider) =>
  z.object({
    apiKey: credential(provider.id, { label: `${provider.label} account` }),

    operation: ui(
      z.enum(OPERATIONS).default('searchPhotos').describe('What to do'),
      {
        control: 'select',
        options: [
          { value: 'searchPhotos', label: 'Search photos' },
          ...(provider.supportsVideo ? [{ value: 'searchVideos', label: 'Search videos' }] : []),
          { value: 'getPhoto', label: 'Get one photo' },
          ...(provider.supportsVideo ? [{ value: 'getVideo', label: 'Get one video' }] : []),
          { value: 'download', label: 'Download an asset into storage' },
        ],
      },
    ),

    query: ui(z.string().max(200).optional().describe('What to search for'), {
      placeholder: 'city at night',
      showWhen: { field: 'operation', equals: ['searchPhotos', 'searchVideos'] },
    }),

    assetId: ui(
      z.string().max(80).optional().describe('The asset id, from a search result'),
      { showWhen: { field: 'operation', equals: ['getPhoto', 'getVideo', 'download'] } },
    ),

    kind: ui(
      z.enum(['photo', 'video']).default('photo').describe('What the asset is'),
      { control: 'select', showWhen: { field: 'operation', equals: ['download'] } },
    ),

    orientation: ui(
      z
        .enum(['landscape', 'portrait', 'square'])
        .optional()
        .describe('Shape of the result'),
      {
        control: 'select',
        showWhen: { field: 'operation', equals: ['searchPhotos', 'searchVideos'] },
      },
    ),

    count: z.number().int().min(1).max(80).default(15).describe('How many results'),
    page: z.number().int().min(1).max(100).default(1).describe('Which page of results'),
  });

const assetSchema = z.object({
  id: z.string(),
  kind: z.string(),
  sourceUrl: z.string(),
  author: z.string(),
  authorUrl: z.string(),
  width: z.number(),
  height: z.number(),
  duration: z.number(),
  previewUrl: z.string(),
  downloadUrl: z.string(),
  description: z.string(),
  provider: z.string(),
  attribution: z.string(),
});

const outputSchema = z.object({
  assets: z.array(assetSchema),
  total: z.number(),
  count: z.number(),
  file: z
    .object({
      type: z.literal('file'),
      artifactId: z.string(),
      filename: z.string(),
      mimeType: z.string(),
      size: z.number(),
      previewable: z.boolean(),
    })
    .nullable(),
});

/** A stock video at full resolution. Beyond this it is not b-roll. */
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;

export function defineStockNode(provider: StockProvider): ToolDefinition {
  const schema = inputSchema(provider);

  return defineTool({
    id: provider.id,
    name: provider.label,
    version: '1.0.0',
    description: `Search ${provider.label} for ${provider.supportsVideo ? 'photos and videos' : 'photos'}, and download the one you choose.`,
    category: 'media',
    inputSchema: schema,
    outputSchema,

    timeoutMs: 300_000,
    retry: { attempts: 3, backoffMs: 3000 },
    idempotent: true,
    node: { icon: 'Images', brand: provider.id },

    async healthCheck() {
      return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
    },

    async execute(input, ctx) {
      const parsed = input as z.infer<ReturnType<typeof inputSchema>>;
      const credentials = { ...(await ctx.credentials.get(parsed.apiKey, provider.id)) };
      const context = { http: ctx.http, credentials, signal: ctx.signal };
      const started = Date.now();

      if (parsed.operation === 'searchPhotos' || parsed.operation === 'searchVideos') {
        const response = await provider.search(
          {
            query: require_(parsed.query, 'query'),
            kind: parsed.operation === 'searchVideos' ? 'video' : 'photo',
            count: parsed.count,
            page: parsed.page,
            orientation: parsed.orientation,
          },
          context,
        );

        return toolResult(
          { assets: response.assets, total: response.total, count: response.assets.length, file: null },
          {
            metadata: {
              provider: provider.label,
              // Repeated on every search so it reaches whoever writes the
              // description, rather than living only in a doc page.
              attribution: provider.attributionGuidance,
            },
            metrics: { durationMs: Date.now() - started, returned: response.assets.length },
          },
        );
      }

      if (parsed.operation === 'getPhoto' || parsed.operation === 'getVideo') {
        const asset = await provider.get(
          require_(parsed.assetId, 'assetId'),
          parsed.operation === 'getVideo' ? 'video' : 'photo',
          context,
        );
        return toolResult(
          { assets: [asset], total: 1, count: 1, file: null },
          {
            metadata: { provider: provider.label, attribution: asset.attribution },
            metrics: { durationMs: Date.now() - started, returned: 1 },
          },
        );
      }

      // download
      const asset = await provider.get(require_(parsed.assetId, 'assetId'), parsed.kind, context);
      if (!asset.downloadUrl) {
        throw new ToolPermanentError(`${provider.label} offers no download for that asset.`);
      }

      await ctx.reportProgress(30, `Fetching from ${provider.label}`);
      const stored = await downloadAsset(asset, ctx);

      /**
       * Fired after the bytes are in storage.
       *
       * Unsplash counts a download here, which is a condition of its API terms
       * and the most common reason production access is revoked. Doing it after
       * the fetch means a failed download is not counted as a use.
       */
      await provider.noteDownload?.(asset, context);

      return toolResult(
        { assets: [asset], total: 1, count: 1, file: stored },
        {
          metadata: {
            provider: provider.label,
            attribution: asset.attribution,
            sourceUrl: asset.sourceUrl,
            author: asset.author,
            downloadCounted: Boolean(provider.noteDownload),
          },
          metrics: { durationMs: Date.now() - started, bytes: stored.size },
        },
      );
    },
  }) as ToolDefinition;
}

async function downloadAsset(
  asset: StockAsset,
  ctx: Parameters<NonNullable<ToolDefinition['execute']>>[1],
): Promise<z.infer<typeof outputSchema>['file'] & object> {
  const response = await ctx.http.request(asset.downloadUrl, {
    method: 'GET',
    signal: ctx.signal,
    timeoutMs: 240_000,
    maxResponseBytes: MAX_DOWNLOAD_BYTES,
    // Streamed from the CDN straight into the bucket: a 4K clip is hundreds of
    // megabytes and is never resident in the worker.
    stream: true,
  });

  if (response.status !== 200 || !response.stream) {
    throw new ToolPermanentError(
      `The asset could not be downloaded (${response.status}).`,
      undefined,
      { remediation: 'The library may have removed it. Search again and pick another.' },
    );
  }

  const contentType = response.headers['content-type'] ?? '';
  const extension = extensionFor(contentType, asset.kind);

  const stored = await ctx.saveArtifact(response.stream, {
    filename: `${asset.provider}-${asset.id}.${extension}`,
    kind: asset.kind === 'video' ? 'VIDEO' : 'IMAGE',
    mimeType: contentType.split(';')[0] || (asset.kind === 'video' ? 'video/mp4' : 'image/jpeg'),
    // Written onto the artifact, so the credit survives into the finished
    // video's provenance rather than living only in this job's output.
    metadata: {
      attribution: asset.attribution,
      author: asset.author,
      sourceUrl: asset.sourceUrl,
      provider: asset.provider,
    },
    maxBytes: MAX_DOWNLOAD_BYTES,
  });

  return {
    type: 'file' as const,
    artifactId: stored.id,
    filename: stored.filename,
    mimeType: stored.mimeType,
    size: stored.bytes,
    previewable: true,
  };
}

function extensionFor(contentType: string, kind: 'photo' | 'video'): string {
  if (contentType.includes('png')) return 'png';
  if (contentType.includes('webp')) return 'webp';
  if (contentType.includes('mp4')) return 'mp4';
  if (contentType.includes('quicktime')) return 'mov';
  return kind === 'video' ? 'mp4' : 'jpg';
}

function require_(value: string | undefined, field: string): string {
  const trimmed = value?.trim();
  if (!trimmed) throw new ToolPermanentError(`This operation needs "${field}".`);
  return trimmed;
}
