/**
 * The brand marks the dashboard can draw.
 *
 * The vocabulary lives here rather than beside the SVGs because three places
 * need to agree on it and only one of them is the dashboard: a tool declares
 * `node.brand`, a credential type declares `icon`, and `scripts/verify-nodes.ts`
 * checks both at build time. A script reaching into `apps/dashboard` for the
 * list would invert the dependency direction the repo is built on.
 *
 * The artwork is in `apps/dashboard/src/components/brand/brand-mark.tsx`, and
 * it types its registry as `Record<BrandId, …>` — so adding an id here without
 * drawing it, or drawing one that is not here, fails `typecheck` rather than
 * falling back silently on the canvas.
 */
export const BRAND_IDS = [
  // AI vendors reached through the gateway's browser sessions
  'gemini',
  'chatgpt',
  'copilot',
  'qwen',
  'flow',
  'perchance',
  'api-wrapper',

  // Reached over a provider's own private transport, in this lab's process
  'antigravity',

  // AI vendors with an API
  'groq',
  'cloudflare',
  'kaggle',

  // Search and reading
  'serper',
  'tavily',
  'jina',
  'rss',

  // Publishing, delivery and source control
  'youtube',
  'instagram',
  'facebook',
  'tiktok',
  'discord',
  'github',
  'maileroo',

  // Where the archive tier lives
  'google-drive',

  // Stock media
  'pexels',
  'unsplash',

  // Local software the lab drives, which is still a vendor to name
  'ffmpeg',
  'chromium',
  'kokoro',
] as const;

export type BrandId = (typeof BRAND_IDS)[number];

export function isBrandId(value: unknown): value is BrandId {
  return typeof value === 'string' && (BRAND_IDS as readonly string[]).includes(value);
}
