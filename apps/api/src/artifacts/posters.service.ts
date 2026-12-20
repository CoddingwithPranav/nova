import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import type { StorageAdapter } from '@homelab/tool-sdk';
import type { StorageResolver } from '@homelab/storage';
import { ffmpegPath } from '@homelab/tool-media';
import { PrismaService } from '../prisma/prisma.service.js';
import { STORAGE_RESOLVER } from './storage-resolver.provider.js';

/**
 * A poster frame for a video artifact, so the Files page shows the clip
 * rather than a generic glyph.
 *
 * Made on first request and kept beside the video — `<storageKey>.poster.jpg`,
 * under the same job prefix, so "delete everything job X produced" takes it
 * too and the reconciler never sees a row it does not have. Lazy rather than
 * at write time because the worker writes videos through one shared path
 * (`write-artifact.ts`) that has no business running ffmpeg, and most videos
 * are looked at on the Files page long after they were made, if at all.
 *
 * The bytes go through a temp file: an MP4 written by ffmpeg carries its
 * index at the end, which a pipe cannot seek to. One download per video,
 * once; concurrent requests for the same id share the one job.
 */
@Injectable()
export class PostersService {
  private readonly log = new Logger(PostersService.name);
  private readonly inFlight = new Map<string, Promise<Buffer>>();

  constructor(
    private readonly prisma: PrismaService,
    @Inject(STORAGE_RESOLVER) private readonly resolver: StorageResolver,
  ) {
  }

  /** The poster's bytes, generating them on the first ask. */
  async open(artifactId: string): Promise<{ body: Readable | Buffer; size: number | null }> {
    const artifact = await this.prisma.client.artifact.findUnique({
      where: { id: artifactId },
      select: { id: true, kind: true, storageKey: true, status: true, backend: true, bucket: true },
    });
    if (!artifact || artifact.kind !== 'VIDEO' || artifact.status !== 'READY') {
      throw new NotFoundException(`Artifact ${artifactId} has no poster`);
    }
    // The poster lives beside its video, on whatever tier the video is on.
    const storage = this.resolver.forRow(artifact);
    const key = posterKeyOf(artifact.storageKey);
    const stored = await storage.stat(key);
    if (stored) return { body: await storage.read(key), size: stored.bytes };

    let job = this.inFlight.get(artifact.id);
    if (!job) {
      job = this.generate(storage, artifact.storageKey, key).finally(() => this.inFlight.delete(artifact.id));
      this.inFlight.set(artifact.id, job);
    }
    const bytes = await job;
    return { body: bytes, size: bytes.length };
  }

  private async generate(storage: StorageAdapter, storageKey: string, posterKey: string): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), 'poster-'));
    const source = join(dir, 'source');
    try {
      await pipeline(await storage.read(storageKey), createWriteStream(source));
      const bytes = await firstFrame(await ffmpegPath(), source);
      await storage.write(posterKey, bytes, { contentType: 'image/jpeg' });
      return bytes;
    } catch (error) {
      this.log.warn(`Poster for ${storageKey} could not be made: ${(error as Error).message}`);
      throw new NotFoundException('The poster could not be generated');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

export function posterKeyOf(storageKey: string): string {
  return `${storageKey}.poster.jpg`;
}

/**
 * One JPEG a second in — past the fade-from-black most generators open on —
 * scaled to a tile's width. Falls back to the first frame for a clip shorter
 * than a second.
 */
function firstFrame(binary: string, source: string): Promise<Buffer> {
  const args = (at: string) => [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-ss', at, '-i', source,
    '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4',
    '-f', 'image2', 'pipe:1',
  ];
  const run = (at: string) =>
    new Promise<Buffer>((resolve, reject) => {
      const child = spawn(binary, args(at), { stdio: ['ignore', 'pipe', 'pipe'] });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
      child.on('error', reject);
      child.on('close', (code) => {
        const bytes = Buffer.concat(out);
        if (code === 0 && bytes.length > 0) resolve(bytes);
        else reject(new Error(Buffer.concat(err).toString('utf8').trim() || `ffmpeg exited ${code} with no frame`));
      });
    });
  return run('1').catch(() => run('0'));
}
