/**
 * Route policy for the public demo (`DEMO_MODE=true`).
 *
 * Deny by default for anything that changes state: a mutation is allowed only
 * when it is on `MUTATIONS` below. Reads are allowed except for the areas that
 * hold the lab's accounts and keys (`DENY_ANY`), which are refused even to
 * look at. The gateway — the signed-in Google account — is in that list, so a
 * visitor can use it through the allowlisted tools and never reach its
 * sessions, sign-in, export or tokens.
 *
 * Paths are matched as the API receives them: nginx strips `/api` from every
 * route except Better Auth's (`/api/auth/...`) and previews.
 */

export type DemoCost = 'chat' | 'run';

export type DemoDecision =
  | { allow: true; cost?: DemoCost }
  | { allow: false; reason: string };

interface Rule {
  method: string;
  path: RegExp;
  cost?: DemoCost;
}

const ID = '[^/]+';

/** Refused for every method, reads included. */
const DENY_ANY: RegExp[] = [
  /^\/gateway(\/|$)/,
  /^\/coding-agents(\/|$)/,
  /^\/devices(\/|$)/,
  /^\/antigravity\/(login|accounts|images)(\/|$)/,
  /^\/v1(\/|$)/,
  /^\/mcp(\/|$)/,
  /^\/webhooks(\/|$)/,
  /^\/webhook-endpoints(\/|$)/,
  /^\/api-keys(\/|$)/,
  /^\/settings\/(export|import|backups)(\/|$)/,
  /^\/system\/docker(\/|$)/,
  /^\/api\/docs/,
  /^\/api\/docs-json/,
  /^\/(api\/)?previews(\/|$)/,
  new RegExp(`^/workflows/${ID}/webhooks(/|$)`),
  /^\/credentials\/oauth(\/|$)/,
];

/** The only state-changing calls a visitor may make. */
const MUTATIONS: Rule[] = [
  // Workflows: build, edit, run. No deletes — the next visitor should find the seeded ones.
  { method: 'POST', path: /^\/workflows$/ },
  { method: 'POST', path: /^\/workflows\/import$/ },
  { method: 'POST', path: /^\/workflows\/validate$/ },
  { method: 'PUT', path: new RegExp(`^/workflows/${ID}$`) },
  { method: 'POST', path: new RegExp(`^/workflows/${ID}/duplicate$`) },
  { method: 'POST', path: new RegExp(`^/workflows/${ID}/run$`), cost: 'run' },
  { method: 'POST', path: new RegExp(`^/workflows/${ID}/nodes/${ID}/test$`), cost: 'run' },
  { method: 'POST', path: /^\/templates\/[^/]+\/install$/ },
  // Jobs and runs
  { method: 'POST', path: /^\/jobs$/, cost: 'run' },
  { method: 'POST', path: new RegExp(`^/jobs/${ID}/cancel$`) },
  { method: 'POST', path: new RegExp(`^/jobs/${ID}/retry$`), cost: 'run' },
  { method: 'POST', path: new RegExp(`^/runs/${ID}/cancel$`) },
  { method: 'POST', path: new RegExp(`^/runs/${ID}/retry-failed(-external)?$`), cost: 'run' },
  { method: 'POST', path: new RegExp(`^/approvals/${ID}/decide$`) },
  { method: 'POST', path: /^\/notifications\/read$/ },
  // Nova chat
  { method: 'POST', path: /^\/nova\/conversations$/ },
  { method: 'PATCH', path: new RegExp(`^/nova/conversations/${ID}$`) },
  { method: 'POST', path: new RegExp(`^/nova/conversations/${ID}/messages$`), cost: 'chat' },
  { method: 'POST', path: new RegExp(`^/nova/conversations/${ID}/stop$`) },
  { method: 'POST', path: new RegExp(`^/nova/conversations/${ID}/confirm/${ID}$`), cost: 'run' },
  // Better Auth: sign in and out, nothing else (no password/email change, no
  // session listing — the account is shared, and that would show other visitors).
  { method: 'POST', path: /^\/api\/auth\/sign-in\/email$/ },
  { method: 'POST', path: /^\/api\/auth\/sign-out$/ },
];

/** Better Auth reads that are safe on a shared account. Everything else under /api/auth is refused. */
const AUTH_READS = [/^\/api\/auth\/get-session$/, /^\/api\/auth\/ok$/, /^\/api\/auth\/error$/];

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * The path as the router will see it, made hard to dodge: decoded, slashes
 * collapsed, no trailing slash, lower case (Express routes ignore case, so
 * `/GATEWAY` would otherwise reach the gateway controller).
 */
export function normalisePath(rawUrl: string): string | null {
  const pathname = rawUrl.split('?')[0]!.split('#')[0]!;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || /(^|\/)\.\.?(\/|$)/.test(decoded)) return null;
  const collapsed = decoded.replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
  return collapsed.toLowerCase();
}

/**
 * @param local true when the request did not come through nginx (no proxy
 *   headers) — only the seed script on the host does that, since the API port
 *   is bound to 127.0.0.1.
 */
export function demoDecision(method: string, rawUrl: string, local = false): DemoDecision {
  const path = normalisePath(rawUrl);
  if (path === null) return { allow: false, reason: 'Malformed path' };
  const verb = method.toUpperCase();

  if (path.startsWith('/api/auth/sign-up')) {
    return local && verb === 'POST'
      ? { allow: true }
      : { allow: false, reason: 'Sign-up is closed on the public demo.' };
  }

  if (DENY_ANY.some((pattern) => pattern.test(path))) {
    return { allow: false, reason: 'This part of Nova is switched off in the public demo.' };
  }

  if (READ_METHODS.has(verb)) {
    if (path.startsWith('/api/auth/') && !AUTH_READS.some((pattern) => pattern.test(path))) {
      return { allow: false, reason: 'Account settings are switched off in the public demo.' };
    }
    return { allow: true };
  }

  const rule = MUTATIONS.find((candidate) => candidate.method === verb && candidate.path.test(path));
  if (!rule) return { allow: false, reason: 'The public demo is read-only here.' };
  return rule.cost ? { allow: true, cost: rule.cost } : { allow: true };
}
