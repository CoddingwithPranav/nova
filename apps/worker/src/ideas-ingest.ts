import type { Prisma, PrismaClient } from '@homelab/db';
import { screenPrompt } from '@homelab/shared';
import { artifactIdOf } from '@homelab/tool-sdk';
import { IDEAS_TOOL_ID } from './ideas-refresher.js';

/**
 * Records a completed `ideas.research` Job's list as `ContentIdea` rows.
 *
 * After the completion write, never inside it (the `revenue-ingest.ts`
 * pattern): the question has been asked and answered, and a failure here
 * must not fail — and so re-ask — the job. A title the niche already holds,
 * in any status, is skipped: a dismissed idea is a tombstone, and the same
 * concept coming back tomorrow under the same name stays gone.
 *
 * An idea whose video prompt carries a cue the video model refuses
 * (`screenPrompt`) is filed `DISMISSED`, the cues on its payload: an automated
 * topic would otherwise spend a render — and a day's video — finding out. It
 * stays a tombstone, so research does not bring the same title back.
 */

export function isIdeasResearch(toolId: string): boolean {
  return toolId === IDEAS_TOOL_ID;
}

const REEL_INSPIRE_TOOL_ID = 'ideas.reel-inspire';

export function isReelInspire(toolId: string): boolean {
  return toolId === REEL_INSPIRE_TOOL_ID;
}

interface IdeaRow {
  title: string;
  hook: string;
  story: string;
  emotion: string;
  food: string;
  payoff: string;
  loop: string;
  videoPrompt: string;
}

function ideasOf(output: unknown): IdeaRow[] {
  const list = output && typeof output === 'object' ? (output as Record<string, unknown>)['ideas'] : null;
  if (!Array.isArray(list)) return [];
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  return list
    .map((entry) => (entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {}))
    .map((entry) => ({
      title: text(entry['title']),
      hook: text(entry['hook']),
      story: text(entry['story']),
      emotion: text(entry['emotion']),
      food: text(entry['food']),
      payoff: text(entry['payoff']),
      loop: text(entry['loop']),
      videoPrompt: text(entry['videoPrompt']),
    }))
    .filter((idea) => idea.title !== '' && idea.hook !== '');
}

/**
 * Records a completed `ideas.reel-inspire` Job as one `ContentIdea` row —
 * tagged `origin: 'reel-inspired'` with the source Reel's URL for internal
 * lineage only (never shown publicly, never fed back into a prompt). Same
 * tombstone rule as `ingestIdeasOutput`: a title the niche already holds in
 * any status is skipped rather than duplicated. The tool already ran
 * `screenPrompt` on its own `videoPrompt` and reports the cues on `screened`
 * — filed `DISMISSED` here exactly as a researched idea with a refused cue
 * would be, so a risky reel-inspired idea never reaches an automated topic's
 * queue.
 */
export async function ingestReelInspireOutput(
  prisma: PrismaClient,
  job: { id: string; input: unknown; output: unknown; workflowRunId?: string | null },
): Promise<string | null> {
  const input = (job.input ?? {}) as Record<string, unknown>;
  const output = (job.output ?? {}) as Record<string, unknown>;
  const nicheKey = typeof input['nicheKey'] === 'string' ? input['nicheKey'] : null;
  const title = typeof output['title'] === 'string' ? output['title'].trim() : '';
  if (!nicheKey || !title) return null;

  // Looked up here rather than trusted from the caller: a run observed with
  // the right nodeRunId/workflowRunId in the database still wrote no
  // `inspiredRunId` once, so whatever the caller passed was not reliable at
  // the moment this ran. One read, not a behavior change for callers that
  // already pass it correctly.
  const workflowRunId =
    job.workflowRunId ??
    (
      await prisma.job.findUnique({
        where: { id: job.id },
        select: { nodeRun: { select: { workflowRunId: true } } },
      })
    )?.nodeRun?.workflowRunId ??
    null;

  const existing = await prisma.contentIdea.findFirst({
    where: { nicheKey, title: { equals: title, mode: 'insensitive' } },
    select: { status: true },
  });
  if (existing) return `"${title}" is already in ${nicheKey} (${existing.status.toLowerCase()})`;

  const screened = Array.isArray(output['screened']) ? (output['screened'] as unknown[]).filter((v): v is string => typeof v === 'string') : [];
  // The downloaded Reel itself (`media.import-url`'s output, bound into this
  // tool's own `video` input) — kept past the intermediate sweep (ADR 0027)
  // so the operator can watch it beside the idea it inspired, the same way
  // `apiwrapper.character` keeps the cast sheet. Best-effort: an idea is
  // still worth recording even if this one write fails.
  const sourceVideoArtifactId = artifactIdOf(input['video']);
  if (sourceVideoArtifactId) {
    try {
      const video = await prisma.artifact.findUnique({ where: { id: sourceVideoArtifactId }, select: { metadata: true } });
      const metadata = { ...((video?.metadata ?? {}) as Record<string, unknown>), kept: true, keptAt: new Date().toISOString() };
      await prisma.artifact.update({ where: { id: sourceVideoArtifactId }, data: { metadata: metadata as Prisma.InputJsonValue } });
    } catch {
      // Gone or unreadable — the idea is recorded without a video to show.
    }
  }
  await prisma.contentIdea.create({
    data: {
      nicheKey,
      title: title.slice(0, 120),
      hook: typeof output['hook'] === 'string' ? output['hook'].slice(0, 400) : '',
      story: typeof output['story'] === 'string' ? output['story'].slice(0, 2000) : '',
      payload: {
        emotion: output['emotion'] ?? '',
        food: output['food'] ?? '',
        payoff: output['payoff'] ?? '',
        loop: output['loop'] ?? '',
        videoPrompt: output['videoPrompt'] ?? '',
        origin: 'reel-inspired',
        sourceUrl: typeof output['sourceUrl'] === 'string' ? output['sourceUrl'] : (typeof input['sourceUrl'] === 'string' ? input['sourceUrl'] : ''),
        ...(sourceVideoArtifactId ? { sourceVideoArtifactId } : {}),
        // The run that is still rendering (or has rendered) this idea's own
        // video — the mobile/dashboard "inspired reel" card polls this run
        // for progress, then reads its `reel-review` approval for the
        // finished clip once it completes.
        ...(workflowRunId ? { inspiredRunId: workflowRunId } : {}),
        styleBrief: output['styleBrief'] ?? '',
        musicStyle: output['musicStyle'] ?? '',
        whyItWorks: output['whyItWorks'] ?? '',
        // The source's movement and the idea's point — `automateFromReel`
        // carries both into the standing topic's direction.
        motionBeats: typeof output['motionBeats'] === 'string' ? output['motionBeats'] : '',
        point: typeof output['point'] === 'string' ? output['point'] : '',
        genre: typeof output['genre'] === 'string' ? output['genre'] : '',
        // The new cast's fixed looks — the standing topic's `cast` when the
        // import run left none (`automateFromReel`).
        characterLook: typeof output['characterLook'] === 'string' ? output['characterLook'] : '',
        // The source's length, so the standing topic's videos run as long (operator, 2026-10-24).
        sourceSeconds: typeof input['durationSeconds'] === 'number' ? input['durationSeconds'] : null,
        analyzedBy: output['analyzedBy'] ?? 'antigravity',
        suggestedSceneCount: typeof output['suggestedSceneCount'] === 'number' ? output['suggestedSceneCount'] : null,
        speakerMode: output['speakerMode'] === 'dialogue' || output['speakerMode'] === 'narration' ? output['speakerMode'] : null,
        captionsWanted: typeof output['captionsWanted'] === 'boolean' ? output['captionsWanted'] : null,
        // `automateFromReel` picks the standing automation's template from
        // this — left off, every reel automation came out a story.
        contentType: output['contentType'] === 'showcase' ? 'showcase' : 'story',
        graphicStyle: typeof output['graphicStyle'] === 'string' ? output['graphicStyle'] : '',
        // Also read by `automateFromReel`: a song-led reel stands up the
        // song pipeline instead of a video topic.
        audioType: output['audioType'] === 'song' || output['audioType'] === 'speech' ? output['audioType'] : 'none',
        // Also read by `automateFromReel` for the standing topic's own
        // `language` — a Hindi reel keeps making Hindi episodes rather than
        // silently defaulting to English.
        language: typeof output['language'] === 'string' && output['language'].trim() ? output['language'].trim() : 'English',
        ...(screened.length ? { screened } : {}),
      } as Prisma.InputJsonValue,
      ...(screened.length ? { status: 'DISMISSED' as const } : {}),
      jobId: job.id,
    },
  });
  return `Reel-inspired idea "${title}" added to ${nicheKey}${screened.length ? ' (set aside: a cue the video model refuses)' : ''}`;
}

/** Writes the new rows; returns a line for the job's event log, or null when the output was not a list. */
export async function ingestIdeasOutput(prisma: PrismaClient, job: { id: string; input: unknown; output: unknown }): Promise<string | null> {
  const nicheKey = job.input && typeof job.input === 'object' ? (job.input as Record<string, unknown>)['nicheKey'] : null;
  if (typeof nicheKey !== 'string' || nicheKey === '') return null;
  const ideas = ideasOf(job.output);
  if (ideas.length === 0) return null;
  // A fan-art topic may name existing characters; the job says which it was
  // researched as, so the screen matches what research was told.
  const originality = (job.input as Record<string, unknown>)['originality'] === 'fan-art' ? 'fan-art' : 'original';
  const screen = (prompt: string) => screenPrompt(prompt, { originality });

  const existing = await prisma.contentIdea.findMany({ where: { nicheKey }, select: { title: true } });
  const held = new Set(existing.map((row) => row.title.trim().toLowerCase()));
  const fresh = ideas.filter((idea) => {
    const key = idea.title.toLowerCase();
    if (held.has(key)) return false;
    held.add(key);
    return true;
  });
  if (fresh.length > 0) {
    await prisma.contentIdea.createMany({
      data: fresh.map((idea) => {
        const screened = screen(idea.videoPrompt);
        return {
          nicheKey,
          title: idea.title.slice(0, 120),
          hook: idea.hook.slice(0, 400),
          story: idea.story.slice(0, 2000),
          payload: {
            emotion: idea.emotion,
            food: idea.food,
            payoff: idea.payoff,
            loop: idea.loop,
            videoPrompt: idea.videoPrompt,
            ...(screened.length ? { screened } : {}),
          } as Prisma.InputJsonValue,
          ...(screened.length ? { status: 'DISMISSED' as const } : {}),
          jobId: job.id,
        };
      }),
    });
  }
  const refused = fresh.filter((idea) => screen(idea.videoPrompt).length > 0).length;
  const kept = fresh.length - refused;
  return (
    `${kept} new idea${kept === 1 ? '' : 's'} for ${nicheKey}` +
    (refused ? ` (${refused} set aside: a cue the video model refuses)` : '') +
    (ideas.length > fresh.length ? ` (${ideas.length - fresh.length} already on the list)` : '')
  );
}
