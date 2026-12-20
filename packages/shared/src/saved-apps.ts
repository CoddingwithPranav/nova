import { z } from 'zod';

/**
 * Saved mini apps — Home → Apps on the phone, /apps on the web
 * (docs/tools/product.md). A saved app is a pointer to an HTML artifact
 * `product.miniapp` made; the bytes are the artifact's and never change, so
 * both clients cache them by `artifactId` for ever.
 */

export const savedAppDtoSchema = z.object({
  id: z.string(),
  artifactId: z.string(),
  name: z.string(),
  bytes: z.number(),
  createdAt: z.iso.datetime(),
  lastOpenedAt: z.iso.datetime().nullable(),
  openCount: z.number(),
  /** A "Fix a bug" Job still making the next version; null when none is. */
  fixJobId: z.string().nullable(),
  /** How that Job ended, when it did not complete — shown on the app, cleared by the next fix. */
  fixError: z.string().nullable(),
  /** The version before the last fix, when Undo can put it back. */
  previousArtifactId: z.string().nullable(),
});
export type SavedAppDto = z.infer<typeof savedAppDtoSchema>;

export const saveAppSchema = z.object({
  artifactId: z.string().min(1),
  name: z.string().trim().min(1).max(80).optional(),
});
export type SaveAppInput = z.infer<typeof saveAppSchema>;

export const renameAppSchema = z.object({ name: z.string().trim().min(1).max(80) });
export type RenameAppInput = z.infer<typeof renameAppSchema>;

export const fixAppSchema = z.object({
  problem: z.string().trim().min(3).max(3000),
});
export type FixAppInput = z.infer<typeof fixAppSchema>;

/** Whether a file is a mini app — where the clients ask "Save this app?". */
export function isMiniApp(artifact: { metadata?: Record<string, unknown> | null; mimeType?: string | null }): boolean {
  return artifact.metadata?.['role'] === 'mini-app' && /^text\/html\b/i.test(artifact.mimeType ?? 'text/html');
}

/** The largest state the web player keeps for one app, so a runaway app cannot fill the dashboard's own storage. */
export const APP_STATE_MAX_CHARS = 1_000_000;

/** The message a web-player app posts when its storage changes. */
export const APP_STORAGE_MESSAGE = 'nova-app-storage';

/**
 * The page with a `localStorage` that survives, for the web player.
 *
 * The dashboard runs an app in `sandbox="allow-scripts"` and never
 * `allow-same-origin` (the page is not the lab's to trust), which gives it an
 * opaque origin where the real `localStorage` throws — every app would forget
 * everything. So a small in-memory `Storage` goes in first, seeded with what
 * the app saved last time, and posts its contents to the parent (debounced,
 * and on `pagehide`) for the parent to keep. The sandbox is untouched.
 */
export function withAppStorage(html: string, state: Record<string, string>): string {
  // `<` escaped so a stored value can never close the script early.
  const seed = JSON.stringify(state).replace(/</g, '\\u003c');
  const shim =
    `<script>(function(){var k=Object.create(null),d=${seed},t=null;for(var n in d)k[n]=String(d[n]);` +
    `function send(){t=null;try{parent.postMessage({type:'${APP_STORAGE_MESSAGE}',state:k},'*')}catch(e){}}` +
    `function later(){if(!t)t=setTimeout(send,300)}` +
    `var s={getItem:function(n){n=String(n);return n in k?k[n]:null},setItem:function(n,v){k[String(n)]=String(v);later()},` +
    `removeItem:function(n){delete k[String(n)];later()},clear:function(){k=Object.create(null);later()},` +
    `key:function(i){var a=Object.keys(k);return i<a.length?a[i]:null},get length(){return Object.keys(k).length}};` +
    `try{Object.defineProperty(window,'localStorage',{value:s,configurable:true})}catch(e){}` +
    `addEventListener('pagehide',function(){if(t){clearTimeout(t);send()}})})();</script>`;
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (tag) => `${tag}${shim}`);
  if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, (tag) => `${tag}<head>${shim}</head>`);
  return `${shim}${html}`;
}

/** A posted state the parent may keep: string values only, and not too large. */
export function appStateFrom(message: unknown): Record<string, string> | null {
  if (!message || typeof message !== 'object') return null;
  const { type, state } = message as { type?: unknown; state?: unknown };
  if (type !== APP_STORAGE_MESSAGE || !state || typeof state !== 'object' || Array.isArray(state)) return null;
  const clean: Record<string, string> = {};
  let size = 0;
  for (const [key, value] of Object.entries(state as Record<string, unknown>)) {
    if (typeof value !== 'string') continue;
    size += key.length + value.length;
    if (size > APP_STATE_MAX_CHARS) return null;
    clean[key] = value;
  }
  return clean;
}
