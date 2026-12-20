import { webVoiceFileUrl, type WebVoiceModel } from '@homelab/shared';

/**
 * Where the browser keeps Nova's voice models: the Cache Storage API.
 *
 * Not OPFS: Safari writes to it only from a worker, and not IndexedDB: a
 * cached `Response` is the shape the bytes arrive in and leave in. Each file
 * is keyed by its SHA-256, so a new revision is a new entry and a file can
 * never be half-replaced. Bytes are verified before they are stored — a
 * download that does not match its pin is never kept — and `persist()` is
 * asked for once, so the browser does not evict a few hundred MB the next
 * time the disk is tight.
 *
 * Everything here can throw on a private window or blocked site data; the
 * callers report that as "can't keep models in this browser" rather than
 * downloading the same files on every visit.
 */

const CACHE = 'homelab-voice-models-v1';

export interface StoredFile {
  name: string;
  buffer: ArrayBuffer;
}

export type Progress = (received: number, total: number) => void;

function keyOf(sha256: string): string {
  // A same-origin URL that is never fetched: the cache only needs a key.
  return `/__voice-models/${sha256}`;
}

async function open(): Promise<Cache> {
  if (typeof caches === 'undefined') throw new Error('This browser cannot keep voice models (no Cache Storage — is this an http:// page?)');
  return caches.open(CACHE);
}

/** Which of a model's files are already here. */
export async function isStored(model: WebVoiceModel): Promise<boolean> {
  try {
    const cache = await open();
    const hits = await Promise.all(model.files.map((file) => cache.match(keyOf(file.sha256))));
    return hits.every(Boolean);
  } catch {
    return false;
  }
}

async function sha256Of(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Fetches whatever of `model` is missing, verifying every file.
 * `progress` counts the whole model's bytes, including files already stored.
 */
export async function download(model: WebVoiceModel, progress?: Progress, signal?: AbortSignal): Promise<void> {
  const cache = await open();
  const total = model.files.reduce((sum, file) => sum + file.bytes, 0);
  let done = 0;
  void navigator.storage?.persist?.().catch(() => false);

  for (const file of model.files) {
    if (await cache.match(keyOf(file.sha256))) {
      done += file.bytes;
      progress?.(done, total);
      continue;
    }
    const response = await fetch(webVoiceFileUrl(model, file), { signal, credentials: 'omit' });
    if (!response.ok || !response.body) throw new Error(`${model.label}: ${file.name} answered ${response.status}`);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    for (;;) {
      const { done: finished, value } = await reader.read();
      if (finished) break;
      chunks.push(value);
      received += value.byteLength;
      progress?.(done + received, total);
    }
    const bytes = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const got = await sha256Of(bytes.buffer);
    if (got !== file.sha256) throw new Error(`${model.label}: ${file.name} is not the pinned file (SHA-256 ${got.slice(0, 12)}…)`);
    await cache.put(keyOf(file.sha256), new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } }));
    done += file.bytes;
    progress?.(done, total);
  }
}

/** A stored model's files, for handing to a worker. Throws if any is missing. */
export async function read(model: WebVoiceModel): Promise<StoredFile[]> {
  const cache = await open();
  return Promise.all(
    model.files.map(async (file) => {
      const hit = await cache.match(keyOf(file.sha256));
      if (!hit) throw new Error(`${model.label} is not downloaded`);
      return { name: file.name, buffer: await hit.arrayBuffer() };
    }),
  );
}

/** Removes a model's files, keeping any another stored model shares. */
export async function remove(model: WebVoiceModel, keep: readonly WebVoiceModel[]): Promise<void> {
  const cache = await open();
  const shared = new Set(keep.flatMap((other) => (other.id === model.id ? [] : other.files.map((file) => file.sha256))));
  await Promise.all(model.files.filter((file) => !shared.has(file.sha256)).map((file) => cache.delete(keyOf(file.sha256))));
}

/** How much this origin holds and may hold, when the browser says. */
export async function usage(): Promise<{ used: number; quota: number } | null> {
  try {
    const estimate = await navigator.storage?.estimate?.();
    return estimate ? { used: estimate.usage ?? 0, quota: estimate.quota ?? 0 } : null;
  } catch {
    return null;
  }
}
