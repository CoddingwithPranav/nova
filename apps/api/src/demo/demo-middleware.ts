import type { NextFunction, Request, Response } from 'express';
import { fromNodeHeaders } from 'better-auth/node';
import type { Auth } from '../auth/auth.provider.js';
import { type DemoCost, demoDecision } from './demo-policy.js';

/** Per visitor IP per hour, and across everyone per UTC day. */
export const DEMO_LIMITS: Readonly<Record<DemoCost, { perIpHour: number; globalDay: number }>> = {
  chat: { perIpHour: 10, globalDay: 60 },
  run: { perIpHour: 12, globalDay: 200 },
};

/**
 * In-memory counters: one API process, and the nightly reset restarts it.
 * The worker's own Redis-backed caps on the AI tools sit underneath these.
 */
export class DemoQuota {
  private readonly hits = new Map<string, number[]>();
  private readonly daily = new Map<string, number>();

  take(cost: DemoCost, ip: string, now = Date.now()): string | null {
    const limits = DEMO_LIMITS[cost];
    const day = new Date(now).toISOString().slice(0, 10);
    const dayKey = `${cost}:${day}`;
    if ((this.daily.get(dayKey) ?? 0) >= limits.globalDay) {
      return 'The public demo has used its runs for today. It resets at 00:00 UTC.';
    }
    const ipKey = `${cost}:${ip}`;
    const recent = (this.hits.get(ipKey) ?? []).filter((at) => now - at < 60 * 60 * 1000);
    if (recent.length >= limits.perIpHour) {
      return 'You have reached the demo limit for this hour. Try again later.';
    }
    recent.push(now);
    this.hits.set(ipKey, recent);
    this.daily.set(dayKey, (this.daily.get(dayKey) ?? 0) + 1);
    if (this.hits.size > 10_000) this.prune(now);
    return null;
  }

  private prune(now: number): void {
    for (const [key, list] of this.hits) {
      if (list.every((at) => now - at >= 60 * 60 * 1000)) this.hits.delete(key);
    }
  }
}

/**
 * Better Auth, as seen by a WebSocket upgrade on a demo: only the operator's
 * session counts. The gateway's live sign-in (VNC bridge) uses it, so the
 * operator can re-sign the demo's Google account in, and no visitor can open it.
 */
export function operatorOnlyAuth(auth: Auth, env: Record<string, string | undefined> = process.env): Auth {
  const operatorEmail = env.DEMO_OPERATOR_EMAIL?.trim().toLowerCase() || null;
  const getSession: Auth['api']['getSession'] = (async (...args: Parameters<Auth['api']['getSession']>) => {
    if (!operatorEmail) return null;
    const session = await auth.api.getSession(...args);
    return session?.user?.email?.toLowerCase() === operatorEmail ? session : null;
  }) as Auth['api']['getSession'];
  return { ...auth, api: { ...auth.api, getSession } } as Auth;
}

function clientIp(request: Request): string {
  const real = request.headers['x-real-ip'];
  return (Array.isArray(real) ? real[0] : real) ?? request.socket.remoteAddress ?? 'unknown';
}

/** Came straight to the API on loopback rather than through nginx, which always sets these. */
function isLocal(request: Request): boolean {
  return !request.headers['x-real-ip'] && !request.headers['x-forwarded-for'];
}

/**
 * Mounted first in `main.ts`, ahead of Better Auth, the preview proxy and
 * every Nest guard, so no route is reachable around it.
 *
 * The operator account (`DEMO_OPERATOR_EMAIL`) is exempt: it is how the
 * Google account is signed into Antigravity and the gateway is looked after.
 * Its password is never shown anywhere.
 */
export function createDemoMiddleware(auth: Auth, env: Record<string, string | undefined> = process.env) {
  const operatorEmail = env.DEMO_OPERATOR_EMAIL?.trim().toLowerCase() || null;
  const quota = new DemoQuota();

  async function isOperator(request: Request): Promise<boolean> {
    if (!operatorEmail || !request.headers.cookie) return false;
    try {
      const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
      return session?.user?.email?.toLowerCase() === operatorEmail;
    } catch {
      return false;
    }
  }

  function refuse(response: Response, status: number, message: string): void {
    response.status(status).json({ statusCode: status, error: 'Demo', message });
  }

  return async function demoMiddleware(request: Request, response: Response, next: NextFunction) {
    const decision = demoDecision(request.method, request.originalUrl, isLocal(request));
    if (decision.allow && !decision.cost) return next();
    if (await isOperator(request)) return next();
    if (!decision.allow) return refuse(response, 403, decision.reason);
    const refusal = quota.take(decision.cost!, clientIp(request));
    if (refusal) return refuse(response, 429, refusal);
    return next();
  };
}
