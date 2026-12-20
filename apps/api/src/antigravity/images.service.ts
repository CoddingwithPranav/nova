import { Readable } from 'node:stream';
import { BadRequestException, Injectable } from '@nestjs/common';
import { GuardedHttpClient, loadSsrfPolicy } from '@homelab/http-client';
import { HttpBlockedError, type HttpClient } from '@homelab/tool-sdk';
import type { AntigravityContentPart } from '@homelab/shared';
import { ArtifactsService } from '../artifacts/artifacts.service.js';

/**
 * Pictures attached to a conversation.
 *
 * The standalone server had a whole media subsystem for this: its own `0600`
 * file store, its own magic-byte sniffing, and 112 lines of SSRF guard for the
 * remote-import case. **None of it is ported**, because the lab already owns
 * every part of it and better:
 *
 * - An upload is an ordinary `Artifact` through `POST /artifacts/upload`,
 *   which already has the busboy `limit` guard and the extension fallback for
 *   the `application/octet-stream` a browser sends for a `.webp`.
 * - A remote import goes through `@homelab/http-client`, the one guarded
 *   outbound client. It enforces the SSRF policy at connect time, pins the
 *   resolved address, bounds redirects and size, and checks literal IPs at the
 *   URL level — which is the hole a connect-time-only guard leaves open, and
 *   the reason `169.254.169.254` was once reachable.
 *
 * What remains here is the two things neither of those can know: that an
 * import must actually be an image, and that a stored image becomes base64
 * only at the provider boundary.
 */

/** What Google's inline-data part accepts, and nothing else. */
const ALLOWED = new Map<string, string>([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
]);

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/**
 * Magic bytes, because a `Content-Type` is a claim.
 *
 * A server that serves HTML with `content-type: image/png` is either
 * misconfigured or hostile, and either way the bytes are what gets sent to
 * Google. The four signatures are the four formats above; WebP needs both its
 * RIFF prefix and the `WEBP` tag eight bytes in, since RIFF alone is also a
 * WAV.
 */
export function sniffImageMime(bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

@Injectable()
export class AntigravityImagesService {
  /**
   * The one guarded outbound client, built the way `CredentialsService`
   * builds its own: from the SSRF policy in the environment. Constructed here
   * rather than injected because nothing in the API registers `HttpClient`
   * as a provider — every module that needs one makes it from the policy, so
   * a second construction is the established shape, not a shortcut.
   */
  private readonly http: HttpClient = new GuardedHttpClient({ policy: loadSsrfPolicy() });

  constructor(private readonly artifacts: ArtifactsService) {}

  /**
   * Fetches a remote picture and stores it as an artifact.
   *
   * Every network guard belongs to the client. What this adds is the content
   * check: the bytes are sniffed and the declared type is ignored unless it
   * agrees, so an import cannot put something that is not an image in front of
   * the provider.
   */
  async import(url: string, actor: string): Promise<{ artifactId: string; url: string }> {
    let response;
    try {
      response = await this.http.request(url, {
        // Refused mid-transfer, so an endless body cannot fill the heap
        // before the size is known.
        maxResponseBytes: MAX_IMAGE_BYTES,
        timeoutMs: 20_000,
        headers: { accept: [...ALLOWED.keys()].join(',') },
      });
    } catch (error) {
      if (error instanceof HttpBlockedError) {
        // The guard refused it on purpose, and its reason is the useful part —
        // "that address is private" is actionable where "fetch failed" is not.
        throw new BadRequestException(`That image URL was refused: ${error.message}`);
      }
      throw new BadRequestException(
        `That image could not be fetched: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (response.status < 200 || response.status >= 300) {
      throw new BadRequestException(`That image URL answered ${response.status}`);
    }

    const bytes = Buffer.isBuffer(response.body)
      ? response.body
      : Buffer.from(String(response.body ?? ''));
    if (bytes.length === 0) throw new BadRequestException('That image URL returned nothing');

    const sniffed = sniffImageMime(bytes);
    if (!sniffed) {
      throw new BadRequestException(
        'That URL does not point at a PNG, JPEG, GIF or WebP. What it served is not an image.',
      );
    }

    const artifact = await this.artifacts.upload(
      {
        filename: filenameFor(url, sniffed),
        mimeType: sniffed,
        kind: 'IMAGE',
        stream: Readable.from(bytes),
      },
      actor,
      MAX_IMAGE_BYTES,
    );

    return { artifactId: artifact.id, url: `artifact:${artifact.id}` };
  }

  /**
   * Turns stored references into what the provider takes.
   *
   * Base64, and only here. Google cannot fetch from this lab — the artifact
   * route is authenticated and the host is usually not reachable from
   * Google's side — so the bytes have to travel inline. Keeping that to this
   * one method is what stops a transcript growing megabytes of base64 it then
   * has to carry forever.
   */
  async expand(parts: AntigravityContentPart[]): Promise<AntigravityContentPart[]> {
    const expanded: AntigravityContentPart[] = [];

    for (const part of parts) {
      if (part.type !== 'image_url') {
        expanded.push(part);
        continue;
      }

      const artifactId = part.image_url.url.startsWith('artifact:')
        ? part.image_url.url.slice('artifact:'.length)
        : null;

      // A data URL the browser produced passes through untouched; only the
      // lab's own references need opening.
      if (!artifactId) {
        expanded.push(part);
        continue;
      }

      const handle = await this.artifacts.openContent(artifactId);
      if (handle.size > MAX_IMAGE_BYTES) {
        throw new BadRequestException(
          `"${handle.filename}" is over the ${MAX_IMAGE_BYTES / 1_048_576} MB inline limit.`,
        );
      }

      const chunks: Buffer[] = [];
      for await (const chunk of await handle.open()) chunks.push(chunk as Buffer);
      expanded.push({
        type: 'image_url',
        image_url: {
          url: `data:${handle.mimeType};base64,${Buffer.concat(chunks).toString('base64')}`,
        },
      });
    }

    return expanded;
  }
}

function filenameFor(url: string, mimeType: string): string {
  const extension = ALLOWED.get(mimeType) ?? 'bin';
  try {
    // `basename` semantics, so a path in the URL cannot walk out of the key.
    const name = decodeURIComponent(new URL(url).pathname).split('/').pop() ?? '';
    const cleaned = name.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 80);
    if (cleaned && /\.[A-Za-z0-9]+$/.test(cleaned)) return cleaned;
    if (cleaned) return `${cleaned}.${extension}`;
  } catch {
    // An unparseable URL never reaches here — the client refused it first.
  }
  return `imported-image.${extension}`;
}
