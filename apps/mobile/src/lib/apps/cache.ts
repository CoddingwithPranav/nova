import { Directory, File, Paths } from 'expo-file-system';

import { apiUrl, authHeaders } from '@/api/client';
import { ENDPOINTS } from '@/api/endpoints';

import { appFileName, staleAppFiles } from './files';

/**
 * Saved apps live on the phone (docs/mobile.md, Apps): each HTML file is
 * downloaded once into the app's documents and read from there on every
 * open — instant, and it works with no connection. An artifact's bytes never
 * change (a fix is a new artifact), so a file on disk is never re-fetched.
 */

const folder = () => {
  const dir = new Directory(Paths.document, 'apps');
  if (!dir.exists) dir.create({ intermediates: true });
  return dir;
};

const inFlight = new Map<string, Promise<File>>();

/** Whether this version of the app is already on the phone. */
export function hasApp(artifactId: string): boolean {
  return new File(folder(), appFileName(artifactId)).exists;
}

/**
 * The app's file, downloading it once if it is not here yet. Written to a
 * temporary name and moved into place, so a download cut short never becomes
 * the app; concurrent callers share the one download.
 */
export function ensureApp(artifactId: string): Promise<File> {
  const target = new File(folder(), appFileName(artifactId));
  if (target.exists) return Promise.resolve(target);
  const running = inFlight.get(artifactId);
  if (running) return running;
  const download = (async () => {
    const part = new File(folder(), `${appFileName(artifactId)}.part`);
    if (part.exists) part.delete();
    await File.downloadFileAsync(apiUrl(ENDPOINTS.artifacts.content(artifactId)), part, { headers: authHeaders() });
    part.move(target);
    return target;
  })().finally(() => inFlight.delete(artifactId));
  inFlight.set(artifactId, download);
  return download;
}

/** The app's HTML, from the phone. */
export async function readApp(artifactId: string): Promise<string> {
  return (await ensureApp(artifactId)).text();
}

/**
 * Fetches every missing app in the background, `limit` at a time, so the
 * first open of each is already offline. Errors are left for the open to
 * report — a background fill has no one to tell.
 */
export async function fillApps(artifactIds: string[], limit = 2): Promise<void> {
  const missing = artifactIds.filter((id) => !hasApp(id));
  let next = 0;
  const worker = async () => {
    while (next < missing.length) {
      const id = missing[next++]!;
      await ensureApp(id).catch(() => undefined);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, missing.length) }, worker));
}

/** Deletes files no saved app points at any more — an unsaved app, or the version a fix replaced and Undo no longer needs. */
export function pruneApps(keep: string[]): void {
  const dir = folder();
  const names = dir.list().filter((entry): entry is File => entry instanceof File).map((file) => file.name);
  for (const name of staleAppFiles(names, keep)) new File(dir, name).delete();
}
