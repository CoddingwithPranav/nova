/**
 * The lab's address, as the operator types it and as the app uses it.
 *
 * Two shapes are real: production behind nginx (`https://nova.example.com/api`,
 * every route under `/api`) and a laptop (`http://192.168.1.5:3001`, the API
 * bare). Better Auth answers at `/api/auth` on the *origin* in both — it is
 * mounted with that base path rather than behind the proxy's strip — so the
 * auth URL is derived from the origin, never appended to the API base.
 *
 * Hand-parsed: React Native's `URL` implements too few getters to trust.
 */

export function normalizeServer(input: string): string {
  let value = input.trim().replace(/\/+$/, '');
  if (!value) return '';
  if (!/^https?:\/\//i.test(value)) {
    // A bare IP or localhost is a laptop on the LAN; anything else is a host with TLS.
    const plain = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(value) || /:\d+$/.test(value);
    value = `${plain ? 'http' : 'https'}://${value}`;
  }
  return value;
}

export function originOf(base: string): string {
  const match = /^(https?:\/\/[^/?#]+)/i.exec(base);
  return match?.[1] ?? base;
}

/** Where Better Auth answers for this server. */
export function authBaseOf(base: string): string {
  return `${originOf(base)}/api/auth`;
}

/** `wss://host/api/nova/voice` from `https://host/api` — same host and prefix as the API. */
export function voiceUrlOf(base: string): string {
  return `${base.replace(/^http/i, 'ws')}/nova/voice`;
}

/**
 * What to try, in order, for what was typed. A bare production host is
 * really `host/api`; a laptop's `host:3001` is the API itself. The Connect
 * screen probes each with the public `GET /auth-config` and keeps the first
 * that answers.
 */
export function candidateBases(input: string): string[] {
  const base = normalizeServer(input);
  if (!base) return [];
  const hasPath = /^https?:\/\/[^/]+\/.+/i.test(base);
  return hasPath ? [base] : [`${base}/api`, base];
}

/** The build's default, when there is one (`.env` → EXPO_PUBLIC_API_URL). */
export const DEFAULT_SERVER = process.env.EXPO_PUBLIC_API_URL?.trim() ?? '';
