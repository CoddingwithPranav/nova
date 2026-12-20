import { IDEAS_RESEARCH_TOOL_ID, ideasResearchJobInput, type IdeaNiche } from '@homelab/shared';
import type { Prisma, PrismaClient } from '../generated/client/client.js';

/**
 * Queueing a topic's research, in one place (docs/ideas-studio.md). The
 * worker's cadence sweep and the Ideas page's "Research now" wrote the same
 * Job with the same avoid-list by two copies of this code; now both call it.
 * It writes the row only — the caller publishes the `job.status` event on
 * whichever bus it has.
 */

type Client = Pick<PrismaClient, 'job' | 'contentIdea'>;

/**
 * The ideas the operator marked as examples for a topic, as "Title — prompt"
 * lines, newest first. Research follows their kind and tone; they are also
 * held titles, so it never repeats them.
 */
export async function ideaExamples(prisma: Client, topicKey: string, take = 5): Promise<string> {
  const rows = await prisma.contentIdea.findMany({
    where: { nicheKey: topicKey, status: { in: ['NEW', 'SAVED'] }, payload: { path: ['example'], equals: true } },
    orderBy: { createdAt: 'desc' },
    take,
    select: { title: true, hook: true, payload: true },
  });
  return rows
    .map((row) => {
      const prompt = (row.payload as { videoPrompt?: unknown } | null)?.videoPrompt;
      const detail = (typeof prompt === 'string' && prompt.trim()) || row.hook;
      return `${row.title}${detail ? ` — ${detail.replace(/\s+/g, ' ').trim().slice(0, 400)}` : ''}`;
    })
    .join('\n')
    // Inside the research tool's own 3000-character limit on `examples`.
    .slice(0, 2900);
}

/** The titles a topic already holds — new, saved, or made into a video — so a new list asks for others. */
export async function ideaTitlesHeld(prisma: Client, topicKey: string, take = 60): Promise<string> {
  const rows = await prisma.contentIdea.findMany({
    where: { nicheKey: topicKey, status: { in: ['NEW', 'SAVED', 'USED'] } },
    orderBy: { createdAt: 'desc' },
    take,
    select: { title: true },
  });
  return rows.map((row) => row.title).join('\n');
}

export async function queueIdeaResearch(
  prisma: Client,
  topic: IdeaNiche,
  sectionCount: number,
  options: { priority: number; message: string; userId?: string | null },
): Promise<string> {
  const [avoid, examples] = await Promise.all([ideaTitlesHeld(prisma, topic.key), ideaExamples(prisma, topic.key)]);
  const job = await prisma.job.create({
    data: {
      toolId: IDEAS_RESEARCH_TOOL_ID,
      input: ideasResearchJobInput(topic, sectionCount, avoid, examples) as Prisma.InputJsonValue,
      priority: options.priority,
      ...(options.userId ? { userId: options.userId } : {}),
      events: { create: { level: 'INFO', message: options.message, progress: 0 } },
    },
    select: { id: true },
  });
  return job.id;
}

/** Each topic's newest research attempt — the cadence gate, and the Ideas page's "last researched". */
export async function lastIdeaAttempt(prisma: Client, topicKey: string): Promise<{ at: Date; jobId: string; status: string } | null> {
  const row = await prisma.job.findFirst({
    where: { toolId: IDEAS_RESEARCH_TOOL_ID, input: { path: ['nicheKey'], equals: topicKey } },
    orderBy: { createdAt: 'desc' },
    select: { id: true, createdAt: true, status: true },
  });
  return row ? { at: row.createdAt, jobId: row.id, status: row.status } : null;
}
