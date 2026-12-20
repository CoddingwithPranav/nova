import {
  ToolPermanentError,
  ToolTransientError,
  type ToolContext,
} from '@homelab/tool-sdk';
import { extensionOf, type ArtifactKind } from '@homelab/shared';
import { FILE_TIMEOUT_MS, type Gateway, type WrapperPrefix } from './gateway.js';

/**
 * Moving bytes between the gateway and this lab's own storage.
 *
 * The gateway keeps what it generates in its own output directory and serves it
 * at `/<wrapper>/files/<name>`. That is a temporary address on a machine this
 * lab does not own: it disappears when that directory is cleaned, and it is not
 * reachable from anywhere the dashboard runs. So nothing downstream is ever
 * given one — the bytes are pulled into MinIO and what travels is an artifact
 * id (docs/artifacts.md).
 */

/** A 512 MB clip is a plausible 10-second 720p generation; more is not. */
export const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;

/**
 * The gateway's own cap on an inbound image, from its `media.py`. Checked here
 * so an oversized reference fails in a second with a remediation, rather than
 * after a base64 encode and an upload.
 */
export const MAX_IMAGE_BYTES = 32 * 1024 * 1024;

/**
 * The extension to give a file the gateway named without one.
 *
 * A route that *is* the file — `/v1/characters/{id}/image` — has no name to
 * take an extension from, so the declared content type is the only thing that
 * knows. Without this a character's reference image is stored as
 * `flow-character-nina` with no suffix: it still previews, because the stored
 * MIME type is what the content route serves, but every copy of it that leaves
 * this lab is a file nothing will open by double-clicking.
 */
const EXTENSION_BY_MIME: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'image/gif': 'gif',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
};

const MIME_BY_EXTENSION: Record<string, string> = {
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  gif: 'image/gif',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
};

/**
 * Turns the `/files/<name>` a job reports into a URL that can actually be
 * fetched.
 *
 * The gateway returns the path **without its wrapper prefix** — a Flow clip is
 * reported as `/files/x.mp4` and served at `/flow/files/x.mp4`. Fetching the
 * reported path verbatim gets a 404 from the gateway root, which is a confusing
 * way to discover this.
 */
export function assetUrl(gateway: Gateway, wrapper: WrapperPrefix, url: string): string {
  if (url.startsWith('http://') || url.startsWith('https://')) return url;
  const path = url.startsWith('/') ? url : `/${url}`;
  if (path.startsWith(`/${wrapper}/`)) return `${gateway.baseUrl}${path}`;
  return `${gateway.baseUrl}/${wrapper}${path}`;
}

export interface StoredMedia {
  type: 'file';
  artifactId: string;
  filename: string;
  mimeType: string;
  size: number;
  previewable: boolean;
}

/**
 * Downloads one generated file into this lab's storage and returns a reference.
 *
 * Streamed: the response goes socket → bucket, so a 200 MB clip is never
 * resident in the worker. The reference shape is the one every other tool's
 * file output already uses, so a downstream node binds to it unchanged.
 */
export async function storeGatewayAsset(
  ctx: ToolContext,
  gateway: Gateway,
  options: {
    wrapper: WrapperPrefix;
    url: string;
    kind: ArtifactKind;
    /** Used when the gateway's own name is unhelpful. Extension is preserved. */
    filename?: string;
    metadata?: Record<string, unknown>;
  },
): Promise<StoredMedia> {
  const url = assetUrl(gateway, options.wrapper, options.url);
  const remoteName = url.split('/').pop()?.split('?')[0] || 'download';
  // "A URL starting with https:// (some Gemini images) is a Google-hosted
  // link. Fetch it without the gateway key, and expect it to expire." (§A9)
  // Sending the key to a third party would leak it for nothing.
  const onGateway = url.startsWith(`${gateway.baseUrl}/`);

  const startedAt = Date.now();
  const response = await ctx.http.request(url, {
    method: 'GET',
    ...(gateway.apiKey && onGateway ? { headers: { 'x-api-key': gateway.apiKey } } : {}),
    signal: ctx.signal,
    timeoutMs: FILE_TIMEOUT_MS,
    maxResponseBytes: MAX_DOWNLOAD_BYTES,
    // CDN → bucket. The worker never holds the file.
    stream: true,
  });

  if (response.status !== 200 || !response.stream) {
    // The generation happened; only the fetch failed. A gateway file is still
    // there after a blip, so the *node* may be retried — but a retry re-runs
    // the generation, which is why the message says to check the gateway's
    // output folder first. An expired third-party link is a different case.
    if (!onGateway && response.status === 404) {
      throw new ToolPermanentError(
        `The provider's hosted file at ${url} has already expired.`,
        undefined,
        { remediation: 'Google-hosted links are short-lived. Run the node again; the new link is fetched immediately.' },
      );
    }
    throw new ToolTransientError(
      `The gateway answered ${response.status} for the generated file at ${url}.`,
      undefined,
      {
        remediation:
          'The generation succeeded but its file could not be fetched — the file may have been cleaned from the gateway\'s var/output, or the gateway was restarting. Re-running the node generates again.',
      },
    );
  }
  ctx.logger.info(`GET ${url} → 200 in ${Date.now() - startedAt}ms, streaming to storage`);

  const declared = (response.headers['content-type'] ?? '').split(';')[0]?.trim() ?? '';
  // The URL's own extension first — providers mislabel content types
  // constantly — and the declared type only when the URL had nothing to say,
  // which is what a route that *is* the file looks like.
  const extension = extensionOf(remoteName) || (EXTENSION_BY_MIME[declared] ?? '');
  const named = options.filename ?? remoteName;
  const filename =
    extensionOf(named) === '' && extension ? `${named}.${extension}` : named;

  const stored = await ctx.saveArtifact(response.stream, {
    filename,
    kind: options.kind,
    // The extension wins over the declared type: the gateway proxies whatever
    // the provider's CDN said, and providers mislabel constantly.
    mimeType: MIME_BY_EXTENSION[extension] ?? (declared || 'application/octet-stream'),
    ...(options.metadata ? { metadata: options.metadata } : {}),
    maxBytes: MAX_DOWNLOAD_BYTES,
  });

  return {
    type: 'file',
    artifactId: stored.id,
    filename: stored.filename,
    mimeType: stored.mimeType,
    size: stored.bytes,
    previewable: true,
  };
}

/**
 * Reads an artifact and returns it as a `data:` URI for the gateway.
 *
 * Base64 rather than a URL, because there is no URL that would work: this lab's
 * artifact route is authenticated and its host is very often not reachable from
 * the gateway's machine at all. The gateway accepts base64 for exactly this
 * (`media.py`), and caps it at 32 MB.
 */
export async function artifactAsDataUri(ctx: ToolContext, artifactId: string): Promise<string> {
  const artifact = await ctx.readArtifact(artifactId);

  if (artifact.bytes > MAX_IMAGE_BYTES) {
    artifact.stream.destroy();
    throw new ToolPermanentError(
      `"${artifact.filename}" is ${Math.round(artifact.bytes / (1024 * 1024))} MB, over the gateway's 32 MB limit for a source image.`,
      undefined,
      { remediation: 'Resize the image, or put a Thumbnail node in front of this one.' },
    );
  }

  const chunks: Buffer[] = [];
  for await (const chunk of artifact.stream) chunks.push(Buffer.from(chunk as Buffer));
  const bytes = Buffer.concat(chunks);

  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new ToolPermanentError(
      `"${artifact.filename}" is over the gateway's 32 MB limit for a source image.`,
    );
  }

  return `data:${artifact.mimeType};base64,${bytes.toString('base64')}`;
}
