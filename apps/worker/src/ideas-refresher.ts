import { lastIdeaAttempt, queueIdeaResearch, type PrismaClient } from '@homelab/db';
import { IDEAS_RESEARCH_TOOL_ID, resolveLabSettings, topicDue, type IdeasSettings } from '@homelab/shared';
import type { Publish } from './publisher.js';

/**
 * One `ideas.research` Job per topic on its own cadence (docs/ideas-studio.md).
 * When a topic is due is `topicDue` in `shared`; the Job it writes is
 * `queueIdeaResearch` in `db` — the Ideas page's Research now writes the same.
 *
 * The same shape as the earnings pass in `stats-refresher.ts`: an ordinary
 * QUEUED Job the scheduler admits like any other, gated on the last
 * *attempt* — a niche whose research failed this morning fails once and says
 * so once, rather than being re-queued every tick — and recorded after the
 * job completes (`ideas-ingest.ts`), never inside the completion write.
 *
 * The topics are managed on the Ideas page and stored in the `ideas`
 * `lab_setting` row, re-read every pass, so a topic added there runs on its
 * next hour without a restart.
 */

export const IDEAS_TOOL_ID = IDEAS_RESEARCH_TOOL_ID;
const IDEAS_PRIORITY = 8;

export interface IdeasRefresherDeps {
  prisma: PrismaClient;
  publish: Publish;
  /** Killswitch; `IDEAS_RESEARCH_ENABLED=false` in the environment when unset. */
  enabled?: boolean;
}

export interface IdeasRefresher {
  /** Queues the next due topic's research. Returns how many Jobs were written. */
  tick(now?: Date): Promise<number>;
}

export function createIdeasRefresher({ prisma, publish, enabled }: IdeasRefresherDeps): IdeasRefresher {
  const on = enabled ?? process.env['IDEAS_RESEARCH_ENABLED'] !== 'false';

  async function settings(): Promise<IdeasSettings> {
    const rows = await prisma.labSetting.findMany({ where: { key: 'ideas' } });
    return resolveLabSettings(rows).ideas;
  }

  return {
    /**
     * **One topic per pass, not every due topic at once.**
     *
     * The first live run queued all three niches in the same tick. They
     * serialise on the `antigravity` pool's single slot, but three questions
     * back to back is still three questions back to back: Google rate-limited
     * the account, every attempt of all three jobs hit the same 60-second
     * cooldown, and the lab's whole daily research failed at once — the
     * automatic path inflicting the rate limit on itself. The sweep runs
     * every minute, so one a pass spaces them a minute apart.
     */
    async tick(now = new Date()) {
      if (!on) return 0;
      const current = await settings();
      if (!current.enabled) return 0;
      for (const topic of current.niches) {
        if (!topicDue(topic, current, (await lastIdeaAttempt(prisma, topic.key))?.at ?? null, now)) continue;
        const jobId = await queueIdeaResearch(prisma, topic, current.count, { priority: IDEAS_PRIORITY, message: `Ideas for ${topic.label}, on its ${topic.cadence} cadence` });
        await publish({ type: 'job.status', jobId, toolId: IDEAS_TOOL_ID, status: 'QUEUED' });
        return 1;
      }
      return 0;
    },
  };
}
