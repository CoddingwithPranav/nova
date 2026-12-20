import type { Prisma, PrismaClient } from '@homelab/db';
import { resolveLabSettings, TOPIC_VIDEO_MODEL, topicSwitches } from '@homelab/shared';
import type { ClaimedIdea, ToolIdeas } from '@homelab/tool-sdk';

type Client = Pick<PrismaClient, 'contentIdea' | 'labSetting'>;

/**
 * `ctx.ideas` — an automated topic's queue (docs/ideas-studio.md, Automation).
 *
 * The oldest new-or-saved idea of the topic that is not an example becomes
 * `USED`, with this run recorded on it. Two things make that safe:
 *
 * - **A compare-and-swap on the status.** The update names the status it read,
 *   so when two runs reach for the same idea only one update matches; the other
 *   moves on to the next candidate.
 * - **A retry takes nothing new.** The same job asking again — a worker lost
 *   mid-render, *Retry failed nodes* — is handed the idea it already took, so
 *   an outage never burns through the topic.
 *
 * Examples are the operator's reference for research, never a video to make.
 */
export function createIdeaClaimer(prisma: Client, owner: { jobId: string; workflowRunId: string | null }): ToolIdeas {
  return {
    async claimNext(topicKey: string): Promise<ClaimedIdea | null> {
      const label = await topicOf(prisma, topicKey);

      const mine = await prisma.contentIdea.findFirst({
        where: { nicheKey: topicKey, status: 'USED', payload: { path: ['usedBy', 'jobId'], equals: owner.jobId } },
      });
      if (mine) return claimed(mine, label);

      // A few rounds, in case other runs keep winning the race for the head of the queue.
      for (let round = 0; round < 3; round += 1) {
        const rows = await prisma.contentIdea.findMany({
          where: { nicheKey: topicKey, status: { in: ['NEW', 'SAVED'] } },
          orderBy: { createdAt: 'asc' },
          take: 40,
        });
        // Filtered here, not in SQL: a JSON-path NOT drops every row whose
        // payload has no `example` key at all, which is nearly all of them.
        const candidates = rows.filter((row) => payloadOf(row.payload)['example'] !== true);
        if (!candidates.length) return null;
        for (const row of candidates) {
          const payload = {
            ...payloadOf(row.payload),
            usedBy: { jobId: owner.jobId, workflowRunId: owner.workflowRunId, at: new Date().toISOString() },
          };
          const { count } = await prisma.contentIdea.updateMany({
            where: { id: row.id, status: row.status },
            data: { status: 'USED', payload: payload as Prisma.InputJsonValue },
          });
          if (count === 1) return claimed({ ...row, payload }, label);
        }
      }
      return null;
    },
  };
}

function payloadOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

type Topic = Pick<ClaimedIdea, 'format' | 'videoModel' | 'originality' | 'language' | 'cast' | 'musicBed' | 'stills' | 'narrator' | 'visual' | 'particles' | 'direction'> & { label: string };

function claimed(row: { id: string; nicheKey: string; title: string; hook: string; story: string; payload: unknown }, topic: Topic): ClaimedIdea {
  const prompt = payloadOf(row.payload)['videoPrompt'];
  return {
    id: row.id,
    topicKey: row.nicheKey,
    topicLabel: topic.label,
    format: topic.format,
    videoModel: topic.videoModel,
    originality: topic.originality,
    language: topic.language,
    cast: topic.cast,
    musicBed: topic.musicBed,
    stills: topic.stills,
    narrator: topic.narrator,
    visual: topic.visual,
    particles: topic.particles,
    direction: topic.direction,
    title: row.title,
    hook: row.hook,
    story: row.story,
    videoPrompt: typeof prompt === 'string' ? prompt : '',
  };
}

async function topicOf(prisma: Client, topicKey: string): Promise<Topic> {
  const row = await prisma.labSetting.findUnique({ where: { key: 'ideas' } });
  const topic = resolveLabSettings(row ? [row] : []).ideas.niches.find((entry) => entry.key === topicKey);
  return {
    label: topic?.label ?? topicKey,
    format: topic?.format ?? 'story',
    videoModel: topic?.videoModel ?? TOPIC_VIDEO_MODEL,
    originality: topic?.originality ?? 'original',
    language: topic?.language ?? 'English',
    cast: topic?.cast ?? '',
    // A particle topic always has a bed, a narrator and stills (`topicSwitches`).
    ...topicSwitches({ ...topic, language: topic?.language ?? 'English' }),
    direction: topic?.direction ?? '',
  };
}
