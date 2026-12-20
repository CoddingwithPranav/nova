import { ToolPermanentError } from '@homelab/tool-sdk';
import { DEMO_DAILY_CAPS, demoDay, demoToolVerdict, isDemoMode } from '@homelab/shared';

/** The slice of Redis the gate uses, so a test can hand it a fake. */
export interface DemoCounter {
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
  /** Sets `key` only if absent (SET NX EX); true when this call set it. */
  claim(key: string, seconds: number): Promise<boolean>;
}

/** Adapts an ioredis client. */
export function redisDemoCounter(redis: {
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
  set(key: string, value: string, ex: 'EX', seconds: number, nx: 'NX'): Promise<unknown>;
}): DemoCounter {
  return {
    incr: (key) => redis.incr(key),
    expire: (key, seconds) => redis.expire(key, seconds),
    claim: async (key, seconds) => (await redis.set(key, '1', 'EX', seconds, 'NX')) === 'OK',
  };
}

const TWO_DAYS = 2 * 24 * 60 * 60;

/**
 * The public demo's last gate before `tool.execute`.
 *
 * Every job, workflow node and Nova tool call reaches a tool through the
 * worker, so refusing here covers all of them at once — including a graph
 * saved through the API, or a Nova tool call a visitor confirmed. Off the
 * allowlist: a permanent failure (no retries). Over a daily cap: the same,
 * with a message that says when it resets. A job is counted once, on its first
 * attempt: retries after an upstream outage do not spend the day's allowance.
 */
export function createDemoGate(counter: DemoCounter, env: Record<string, string | undefined> = process.env) {
  const enabled = isDemoMode(env);

  return {
    enabled,
    async check(toolId: string, jobId?: string, now: Date = new Date()): Promise<void> {
      if (!enabled) return;
      const verdict = demoToolVerdict(toolId);
      if (!verdict.allowed) {
        throw new ToolPermanentError(verdict.reason, undefined, {
          remediation: 'Try one of the seeded workflows, or a keyless tool such as Weather or HTTP Request.',
        });
      }
      if (verdict.family === 'free') return;
      // A retry of a job already let through is not a new call.
      if (jobId && !(await counter.claim(`demo:quota:job:${jobId}`, TWO_DAYS))) return;

      const cap = DEMO_DAILY_CAPS[verdict.family];
      const key = `demo:quota:${verdict.family}:${demoDay(now)}`;
      const used = await counter.incr(key);
      if (used === 1) await counter.expire(key, TWO_DAYS);
      if (used > cap) {
        throw new ToolPermanentError(
          `The public demo's daily limit for ${verdict.family === 'video' ? 'video generation' : 'AI calls'} (${cap}) is used up.`,
          undefined,
          { remediation: 'It resets at 00:00 UTC. The seeded runs show what this node produces.' },
        );
      }
    },
  };
}

export type DemoGate = ReturnType<typeof createDemoGate>;
