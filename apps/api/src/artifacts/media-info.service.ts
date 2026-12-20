import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { StorageAdapter } from '@homelab/tool-sdk';
import type { StorageResolver } from '@homelab/storage';
import { parseProbe, type MediaProbe, type Waveform } from '@homelab/shared';
import { ffmpegPath } from '@homelab/tool-media';
import { PrismaService } from '../prisma/prisma.service.js';
import { STORAGE_RESOLVER } from './storage-resolver.provider.js';
import { peaksOf } from './media-info.js';

const WAVEFORM_PER_SECOND = 20;
const WAVEFORM_RATE = 8000;
const FILMSTRIP_TILE_WIDTH = 160;

type Row = { id: string; kind: string; storageKey: string; status: string; backend: string; bucket: string };

/**
 * What the editor's timeline needs to draw a clip (docs/editor.md): its
 * length and size, a strip of thumbnails, and a waveform. Each is made on
 * first ask and kept beside the file — the `PostersService` pattern, and for
 * the same reasons: the prefix delete takes it too, and nothing on the write
 * path runs ffmpeg. Concurrent asks for the same thing share one job.
 */
@Injectable()
export class MediaInfoService {
  private readonly log = new Logger(MediaInfoService.name);
  private readonly inFlight = new Map<string, Promise<Buffer>>();

  constructor(
    private readonly prisma: PrismaService,
    @Inject(STORAGE_RESOLVER) private readonly resolver: StorageResolver,
  ) {}

  async probe(artifactId: string): Promise<MediaProbe> {
    const row = await this.media(artifactId, ['VIDEO', 'AUDIO', 'IMAGE']);
    const bytes = await this.cached(row, `${row.storageKey}.probe.json`, 'application/json', async (source) => {
      const stderr = await run(await ffmpegPath(), ['-hide_banner', '-nostdin', '-i', source], { allowFailure: true });
      return Buffer.from(JSON.stringify(parseProbe(stderr.toString('utf8'))));
    });
    return JSON.parse(bytes.toString('utf8')) as MediaProbe;
  }

  async waveform(artifactId: string): Promise<Waveform> {
    const row = await this.media(artifactId, ['VIDEO', 'AUDIO']);
    const bytes = await this.cached(row, `${row.storageKey}.waveform.json`, 'application/json', async (source) => {
      const pcm = await run(await ffmpegPath(), [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', source,
        '-vn', '-ac', '1', '-ar', String(WAVEFORM_RATE), '-f', 's16le', 'pipe:1',
      ]);
      const waveform: Waveform = { perSecond: WAVEFORM_PER_SECOND, peaks: peaksOf(pcm, WAVEFORM_RATE / WAVEFORM_PER_SECOND) };
      return Buffer.from(JSON.stringify(waveform));
    }, () => Buffer.from(JSON.stringify({ perSecond: WAVEFORM_PER_SECOND, peaks: [] })));
    return JSON.parse(bytes.toString('utf8')) as Waveform;
  }

  /** `frames` thumbnails side by side in one JPEG, evenly spaced through the clip. */
  async filmstrip(artifactId: string, frames: number): Promise<Buffer> {
    const row = await this.media(artifactId, ['VIDEO']);
    const count = Math.max(1, Math.min(40, Math.round(frames)));
    const probe = await this.probe(artifactId);
    const duration = Math.max(0.1, probe.durationSeconds ?? 1);
    return this.cached(row, `${row.storageKey}.filmstrip-${count}.jpg`, 'image/jpeg', async (source) => run(await ffmpegPath(), [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', source,
      '-vf', `fps=${(count / duration).toFixed(6)},scale=${FILMSTRIP_TILE_WIDTH}:-2,tile=${count}x1`,
      '-frames:v', '1', '-q:v', '5', '-f', 'image2', 'pipe:1',
    ]));
  }

  private async media(artifactId: string, kinds: string[]): Promise<Row> {
    const row = await this.prisma.client.artifact.findUnique({
      where: { id: artifactId },
      select: { id: true, kind: true, storageKey: true, status: true, backend: true, bucket: true },
    });
    if (!row || row.status !== 'READY' || !kinds.includes(row.kind)) throw new NotFoundException(`Artifact ${artifactId} has no such media info`);
    return row;
  }

  private async cached(row: Row, key: string, contentType: string, make: (source: string) => Promise<Buffer>, fallback?: () => Buffer): Promise<Buffer> {
    const storage = this.resolver.forRow(row);
    const stored = await storage.stat(key);
    if (stored) return streamToBuffer(await storage.read(key));
    let job = this.inFlight.get(key);
    if (!job) {
      job = this.generate(storage, row.storageKey, key, contentType, make, fallback).finally(() => this.inFlight.delete(key));
      this.inFlight.set(key, job);
    }
    return job;
  }

  private async generate(
    storage: StorageAdapter,
    storageKey: string,
    key: string,
    contentType: string,
    make: (source: string) => Promise<Buffer>,
    fallback?: () => Buffer,
  ): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), 'media-info-'));
    const source = join(dir, 'source');
    try {
      // Through a file: an MP4's index is often at its tail, which a pipe cannot seek to.
      await pipeline(await storage.read(storageKey), createWriteStream(source));
      const bytes = await make(source);
      await storage.write(key, bytes, { contentType });
      return bytes;
    } catch (error) {
      this.log.warn(`${key} could not be made: ${(error as Error).message}`);
      if (fallback) return fallback();
      throw new NotFoundException('That media info could not be generated');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

async function streamToBuffer(body: NodeJS.ReadableStream | Buffer): Promise<Buffer> {
  if (Buffer.isBuffer(body)) return body;
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  return Buffer.concat(chunks);
}

/**
 * Runs ffmpeg and returns stdout — or, with `allowFailure`, stderr whatever
 * the exit code (`ffmpeg -i` with no output always exits 1, and its stderr is
 * the answer).
 */
function run(binary: string, args: string[], options: { allowFailure?: boolean } = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (options.allowFailure) return resolve(Buffer.concat(err));
      const bytes = Buffer.concat(out);
      if (code === 0 && bytes.length > 0) resolve(bytes);
      else reject(new Error(Buffer.concat(err).toString('utf8').trim().slice(-500) || `ffmpeg exited ${code}`));
    });
  });
}
