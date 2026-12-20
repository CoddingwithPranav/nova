import { z } from 'zod';
import type { IdeaNiche, IdeasSettings } from './lab-settings.js';

/**
 * The daily ideas list (docs/growth-loop.md, "Trending ideas"): what the
 * Overview page reads and the two things a person can do to a row.
 */

/** `USED`: an automation run took it and made the video (`ideas.next`). */
export const IDEA_STATUSES = ['NEW', 'SAVED', 'DISMISSED', 'USED'] as const;
export const ideaStatusSchema = z.enum(IDEA_STATUSES);
export type IdeaStatus = z.infer<typeof ideaStatusSchema>;

/** A picture, clip or sound the operator attached to their own idea — a file in Files, kept. */
export const ideaMediaSchema = z.object({
  artifactId: z.string(),
  kind: z.enum(['IMAGE', 'VIDEO', 'AUDIO']),
  filename: z.string(),
});
export type IdeaMedia = z.infer<typeof ideaMediaSchema>;

export const contentIdeaSchema = z.object({
  id: z.string(),
  nicheKey: z.string(),
  title: z.string(),
  hook: z.string(),
  story: z.string(),
  emotion: z.string(),
  food: z.string(),
  payoff: z.string(),
  loop: z.string(),
  videoPrompt: z.string(),
  /** The operator marked this idea as an example: its topic's research is shown it and follows its kind. */
  example: z.boolean().default(false),
  /** Added by the operator (New idea), not researched — only these can be examples. */
  own: z.boolean().default(false),
  /**
   * Set when this idea came from "Make something inspired by this Reel",
   * never shown as a claim about the source — only that this one has a
   * style note and (internally) a source link, neither sent to a model
   * again or shown publicly.
   */
  origin: z.enum(['reel-inspired']).nullable().default(null),
  /** With `origin: 'reel-inspired'`: what was learned from the frame — pacing, tone. Empty otherwise. */
  styleBrief: z.string().default(''),
  /** With `origin: 'reel-inspired'`: the Reel this idea was inspired by, for display only — never fed back into a prompt. Empty otherwise. */
  sourceUrl: z.string().default(''),
  /**
   * With `origin: 'reel-inspired'`: the downloaded source Reel itself
   * (`media.import-url`'s output), kept past the intermediate sweep so the
   * operator can watch it beside the idea it inspired — null when it was
   * never downloaded (an older import) or has since been removed.
   */
  sourceVideoArtifactId: z.string().nullable().default(null),
  /**
   * With `origin: 'reel-inspired'`: the run rendering this idea's own video
   * (`importFromReel`'s run) — poll it for progress while not terminal, then
   * read its `reel-review` approval for the finished clip. Null once that
   * run is old enough its bookkeeping no longer matters, or on an idea from
   * before this existed.
   */
  inspiredRunId: z.string().nullable().default(null),
  /** With `origin: 'reel-inspired'`: how many scenes the source Reel's pacing suggested, 2-6 — null when the model didn't say, in which case the topic's own default applies. */
  suggestedSceneCount: z.number().int().min(2).max(6).nullable().default(null),
  /** With `origin: 'reel-inspired'`: whether the Reel read as one speaking character versus a narrated style — null when the model didn't say. */
  speakerMode: z.enum(['dialogue', 'narration']).nullable().default(null),
  /** With `origin: 'reel-inspired'`: whether on-screen captions looked load-bearing — null when the model didn't say. */
  captionsWanted: z.boolean().nullable().default(null),
  /** The shot plan, once the operator has asked for one (Idea studio). */
  storyboard: z.lazy(() => storyboardSchema).nullable().default(null),
  /** What the operator attached to an idea of their own — none on a researched one. */
  media: z.array(ideaMediaSchema).default([]),
  status: ideaStatusSchema,
  jobId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ContentIdea = z.infer<typeof contentIdeaSchema>;

export const ideasQuerySchema = z.object({
  niche: z.string().max(60).optional(),
  /** Which statuses to list. New and saved when unset — dismissed ones are gone from view. One `status=` is a string on the wire, two are an array. */
  status: z.preprocess((value) => (typeof value === 'string' ? [value] : value), z.array(ideaStatusSchema).min(1)).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(60),
});
export type IdeasQuery = z.infer<typeof ideasQuerySchema>;

export const ideasListSchema = z.object({
  ideas: z.array(contentIdeaSchema),
  /** How many rows each niche has in each status — the tabs' counts. */
  counts: z.array(z.object({ nicheKey: z.string(), status: ideaStatusSchema, count: z.number() })),
  /** When the newest list for each niche was researched, and by which job. */
  latest: z.array(z.object({ nicheKey: z.string(), at: z.string(), jobId: z.string().nullable() })),
});
export type IdeasList = z.infer<typeof ideasListSchema>;

export const updateIdeaStatusSchema = z.object({ status: ideaStatusSchema });
export type UpdateIdeaStatus = z.infer<typeof updateIdeaStatusSchema>;

/** "Research now": one niche, or every enabled one when unset. */
export const researchIdeasSchema = z.object({ nicheKey: z.string().max(60).optional() });
export type ResearchIdeas = z.infer<typeof researchIdeasSchema>;

export const researchIdeasResultSchema = z.object({ jobs: z.array(z.object({ nicheKey: z.string(), jobId: z.string() })) });
export type ResearchIdeasResult = z.infer<typeof researchIdeasResultSchema>;

/**
 * "Make something inspired by this Reel" — one Reel link, a topic only if
 * the operator already has one picked. Left unset, the import still runs
 * (on literal defaults) and a topic is created for it once the reviewer
 * approves (`IdeasService.automateFromReel`) — a reel must not be blocked on
 * a topic existing first.
 */
export const importReelSchema = z.object({
  nicheKey: z.string().max(60).optional(),
  url: z.string().trim().min(1).max(2000),
});

/**
 * "Change this channel's idea from a reel": the reel is imported for an
 * existing topic, and approving its review re-points that topic and its
 * automation rather than standing up a new one (`repointTopicFromReel`).
 */
export const reimagineTopicSchema = z.object({
  url: z.string().trim().min(1).max(2000),
});
export type ReimagineTopic = z.infer<typeof reimagineTopicSchema>;
export type ImportReel = z.infer<typeof importReelSchema>;

export const importReelResultSchema = z.object({ workflowId: z.string(), runId: z.string() });
export type ImportReelResult = z.infer<typeof importReelResultSchema>;

/** The tool the daily pass and "Research now" both queue. */
export const IDEAS_RESEARCH_TOOL_ID = 'ideas.research';

/** `ideas.research`'s own caps on `avoid` and `examples` (tools/research/src/ideas.ts). */
export const IDEAS_AVOID_MAX = 2000;
export const IDEAS_EXAMPLES_MAX = 3000;

/**
 * Whole lines, first first, until the next would pass `max`. Sixty held titles
 * — Hindi ones especially — ran past the tool's 2000-character cap, and every
 * research of that topic failed validation before it reached the model.
 */
export function linesWithin(text: string, max: number): string {
  if (text.length <= max) return text;
  const kept: string[] = [];
  let length = 0;
  for (const line of text.split('\n')) {
    const next = length + (kept.length ? 1 : 0) + line.length;
    if (next > max) break;
    kept.push(line);
    length = next;
  }
  return kept.join('\n');
}

/**
 * The `ideas.research` Job input for one niche — written here so the worker's
 * daily pass and the API's "Research now" queue the identical job.
 */
export function ideasResearchJobInput(
  niche: { key: string; niche: string; direction: string; language: string; region: string; count?: number | undefined; originality?: 'original' | 'fan-art' | undefined },
  sectionCount: number,
  /** Titles the niche already holds, one per line; empty for none. */
  avoid: string,
  /** The operator's example ideas, "Title — prompt" one per line; empty for none. */
  examples = '',
): Record<string, unknown> {
  return {
    nicheKey: niche.key,
    niche: niche.niche,
    ...(niche.direction ? { direction: niche.direction } : {}),
    count: niche.count ?? sectionCount,
    region: niche.region,
    language: niche.language,
    ...(avoid ? { avoid: linesWithin(avoid, IDEAS_AVOID_MAX) } : {}),
    ...(examples ? { examples: linesWithin(examples, IDEAS_EXAMPLES_MAX) } : {}),
    ...(niche.originality === 'fan-art' ? { originality: 'fan-art' } : {}),
  };
}

// ---- The Idea studio (docs/ideas-studio.md) ----

/**
 * One shot of a storyboard — the Higgsfield "Popcorn" step done as data: the
 * idea is broken into shots before anything is generated, so the operator
 * reads, edits and reorders the plan while it is still free to change.
 */
export const storyboardShotSchema = z.object({
  /** What the video model is asked for. Plain film language, no studio names. */
  prompt: z.string().min(1).max(2000),
  /** An id from CAMERA_PRESETS, or empty for "as written". */
  camera: z.string().max(40).default(''),
  durationSeconds: z.number().min(1).max(20).default(6),
  /** On-screen words for this shot, if any. */
  caption: z.string().max(300).default(''),
  /** A line of voiceover, if any. */
  voice: z.string().max(600).default(''),
});
export type StoryboardShot = z.infer<typeof storyboardShotSchema>;

export const storyboardSchema = z.object({
  shots: z.array(storyboardShotSchema).min(1).max(16),
  /** The look every shot shares — what keeps eight generations one film. */
  style: z.string().max(1000).default(''),
  aspect: z.enum(['9:16', '16:9', '1:1', '4:5']).default('9:16'),
});
export type Storyboard = z.infer<typeof storyboardSchema>;

export const IDEAS_STORYBOARD_TOOL_ID = 'ideas.storyboard';
/** Takes an automated topic's next unused idea (docs/ideas-studio.md, Automation). */
export const IDEAS_NEXT_TOOL_ID = 'ideas.next';
/** Writes a claimed idea's second scene and its title, description and caption. */
export const IDEAS_PACKAGE_TOOL_ID = 'ideas.package';

/** "Add my own idea" — filed under a niche like a researched one, so the tombstone rule holds. */
export const createIdeaSchema = z.object({
  nicheKey: z.string().trim().min(1).max(60),
  title: z.string().trim().min(3).max(200),
  hook: z.string().max(1000).default(''),
  story: z.string().max(4000).default(''),
  videoPrompt: z.string().max(4000).default(''),
  /** Files from Files to keep with the idea — pictures, clips, sounds. The API reads their kind and name itself. */
  mediaIds: z.array(z.string().min(1).max(64)).max(12).default([]),
  /** Show it to the topic's research as an example to follow. */
  example: z.boolean().default(false),
});

/** Mark one of the operator's own ideas as an example for its topic's research, or not. */
export const setIdeaExampleSchema = z.object({ example: z.boolean() });
export type CreateIdea = z.infer<typeof createIdeaSchema>;

/**
 * "Clear ideas" — every idea, or one topic's. Typed, so a stray click cannot
 * do it. Clearing removes the tombstones that stop research repeating a title.
 */
export const clearIdeasSchema = z.object({ confirm: z.literal('DELETE'), nicheKey: z.string().trim().min(1).max(60).optional() });
export type ClearIdeas = z.infer<typeof clearIdeasSchema>;

/** "Delete topic and its ideas" — the topic leaves the list and every idea filed under it goes. */
export const deleteTopicSchema = z.object({ confirm: z.literal('DELETE') });

/** Storyboard a saved idea: from a finished `ideas.storyboard` job (the API reads its output), or edited by hand. */
export const saveStoryboardSchema = z.union([
  z.object({ jobId: z.string().min(1).max(64) }),
  z.object({ storyboard: storyboardSchema }),
]);
export type SaveStoryboard = z.infer<typeof saveStoryboardSchema>;

// ---- When a topic is due (docs/ideas-studio.md) ----

const HOUR_MS = 60 * 60_000;
const CADENCE_DAYS: Record<Exclude<IdeaNiche['cadence'], 'manual'>, number> = { daily: 1, 'every-3-days': 3, weekly: 7 };

/** The hour of the day in `timeZone`, 0–23; the machine's own zone when the name is unusable. */
export function hourIn(now: Date, timeZone: string): number {
  try {
    const hour = new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hour12: false, timeZone }).formatToParts(now).find((part) => part.type === 'hour')?.value;
    const parsed = Number(hour);
    return Number.isFinite(parsed) ? parsed % 24 : now.getHours();
  } catch {
    return now.getHours();
  }
}

/**
 * Whether a topic's research is due: it is on, not manual, its hour has come
 * in the section's zone, and its cadence has passed since the last *attempt* —
 * a failed attempt counts as tried, or a broken topic is re-queued every tick
 * (CLAUDE.md, "A daily job gates on its last attempt"). An hour of slack keeps
 * a daily topic on its hour instead of drifting later each day.
 */
export function topicDue(topic: IdeaNiche, section: Pick<IdeasSettings, 'enabled' | 'hourLocal' | 'timeZone'>, lastAttemptAt: Date | null, now: Date): boolean {
  if (!section.enabled || !topic.enabled || topic.cadence === 'manual') return false;
  if (hourIn(now, section.timeZone) < (topic.hourLocal ?? section.hourLocal)) return false;
  if (lastAttemptAt === null) return true;
  return now.getTime() - lastAttemptAt.getTime() >= CADENCE_DAYS[topic.cadence] * 24 * HOUR_MS - HOUR_MS;
}

/** When `topicDue` next turns true — for the chip on the Ideas page. Null for a manual or switched-off topic. */
export function nextDueAt(topic: IdeaNiche, section: Pick<IdeasSettings, 'enabled' | 'hourLocal' | 'timeZone'>, lastAttemptAt: Date | null, now: Date): Date | null {
  if (!section.enabled || !topic.enabled || topic.cadence === 'manual') return null;
  const earliest = lastAttemptAt ? new Date(lastAttemptAt.getTime() + CADENCE_DAYS[topic.cadence] * 24 * HOUR_MS - HOUR_MS) : now;
  let at = new Date(Math.max(earliest.getTime(), now.getTime()));
  // Hour steps from the earliest moment to the first one inside the topic's hours.
  for (let i = 0; i < 24 * 8; i += 1) {
    if (topicDue(topic, section, lastAttemptAt, at)) return at;
    at = new Date(Math.floor(at.getTime() / HOUR_MS) * HOUR_MS + HOUR_MS);
  }
  return null;
}

/** What `GET /ideas/topics` answers: the section, and each topic with its state. */
export interface IdeaTopicState {
  key: string;
  lastAttemptAt: string | null;
  lastJobId: string | null;
  lastJobStatus: string | null;
  nextDueAt: string | null;
  fresh: number;
  saved: number;
}
export interface IdeaTopicsView {
  section: IdeasSettings;
  topics: IdeaTopicState[];
  /** Keys that hold ideas but are no longer a topic — deleted topics, kept as tombstones. */
  archived: { key: string; count: number }[];
}
