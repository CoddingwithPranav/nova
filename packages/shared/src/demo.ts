/**
 * Public demo mode (`DEMO_MODE=true`).
 *
 * A demo lab is open to anyone with the shared demo account, and it runs on a
 * real signed-in Google account behind the gateway. So the rules here are
 * deny-by-default: a tool runs only if it is on the allowlist, and the ones
 * that reach a shared account are capped per UTC day across all visitors.
 *
 * The worker enforces the tool rules right before `tool.execute` — the one
 * place every job, workflow node and Nova tool call passes through — and the
 * API enforces the route rules (apps/api/src/demo).
 */

/** Tools a demo visitor may run. Nothing that publishes, deletes, emails, codes or spends. */
export const DEMO_TOOL_ALLOWLIST: ReadonlySet<string> = new Set([
  // Keyless utilities
  'weather.current',
  'time.current',
  'location.current',
  'http.request',
  'rss.read',
  'url.metadata',
  'web.reader',
  'echo',
  'logger',
  'browser.screenshot',
  'pdf.create',
  'visual.html',
  'approval.request',
  // The signed-in Google account, through the gateway (capped below)
  'antigravity.chat',
  'apiwrapper.health',
  'apiwrapper.research',
  'apiwrapper.gemini.analyze',
  'apiwrapper.image',
  'apiwrapper.thumbnail',
  'apiwrapper.flow.text-to-video',
  'apiwrapper.gemini.text-to-video',
]);

export type DemoQuotaFamily = 'video' | 'ai' | 'free';

/** Which daily budget a tool draws from. */
export function demoQuotaFamily(toolId: string): DemoQuotaFamily {
  if (/(^|\.)(flow|gemini)\.(text|image|ingredients)-to-video$/.test(toolId)) return 'video';
  if (toolId.startsWith('apiwrapper.') || toolId.startsWith('antigravity.')) {
    return toolId === 'apiwrapper.health' ? 'free' : 'ai';
  }
  return 'free';
}

/** Executions per UTC day, across every visitor. `free` tools are bounded by rate limits only. */
export const DEMO_DAILY_CAPS: Readonly<Record<Exclude<DemoQuotaFamily, 'free'>, number>> = {
  video: 3,
  ai: 40,
};

export function isDemoMode(env: Record<string, string | undefined> = process.env): boolean {
  return ['true', '1', 'yes', 'on'].includes((env.DEMO_MODE ?? '').trim().toLowerCase());
}

export type DemoToolVerdict =
  | { allowed: true; family: DemoQuotaFamily }
  | { allowed: false; reason: string };

/** The allowlist half of the check; the cap half needs a counter (see the worker's demo gate). */
export function demoToolVerdict(toolId: string): DemoToolVerdict {
  if (!DEMO_TOOL_ALLOWLIST.has(toolId)) {
    return {
      allowed: false,
      reason: `"${toolId}" is switched off in the public demo. It works in a self-hosted Nova.`,
    };
  }
  return { allowed: true, family: demoQuotaFamily(toolId) };
}

/** `YYYY-MM-DD` in UTC: the key a daily cap counts under. */
export function demoDay(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}
