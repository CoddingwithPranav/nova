import type { PostPerformance } from '@homelab/tool-sdk';

/**
 * Reading a channel's own numbers — pure, so it is tested without a
 * database or a model.
 *
 * Everything is relative to the channel's *own* median, never to an
 * absolute: a four-view channel and a four-million-view channel both have
 * posts that did twice as well as usual, and that is the signal a next
 * episode can act on. A post is a winner at 1.5× the median, a loser at
 * 0.5×; the numbers in between are noise on a young channel.
 */

export interface ScoredPost {
  postId: string;
  platform: string;
  title: string;
  url: string | null;
  publishedAt: string;
  /** Hours since it went out, at scoring time. */
  ageHours: number;
  /** The views judged — at 24 h when known, else the latest. */
  views: number;
  /** `views` over the channel's median on the same platform; 1 is average. */
  vsMedian: number;
  viewsPerHour: number;
  /** likes ÷ views, or null. */
  likeRate: number | null;
  /** comments ÷ views, or null. */
  commentRate: number | null;
  /** Average watch as a share of the length, or null where either is unknown. */
  watchedShare: number | null;
  /** Click-through rate on thumbnail impressions, 0–1, or null when unread. */
  ctr: number | null;
  /** Average percentage of the video watched, 0–1, or null when unread. */
  averageViewPercent: number | null;
  /** The hour of day it went out, in the timezone asked for. */
  hourLocal: number;
  verdict: 'winner' | 'average' | 'loser';
  hook: string | null;
  experiment: string | null;
  episode: number | null;
}

export interface Scoreboard {
  posts: ScoredPost[];
  /** Median judged views per platform. */
  medians: Record<string, number>;
  winners: ScoredPost[];
  losers: ScoredPost[];
  /** Hours of day the winners went out, most common first; empty with no winners. */
  bestHoursLocal: number[];
  /**
   * Hours of day the channel's own audience actually watches, most-viewed
   * first — from Studio's `BY_HOUR_OF_WEEK` breakdown when a deep read
   * fetched it, reduced from its 0–167 hour-of-week numbering to 0–23 by
   * folding the day away. A stronger signal than `bestHoursLocal` (which is
   * only "when winners happened to post"), but only as good as whichever
   * timezone Studio reports in — not necessarily the `timeZone` asked for.
   * Empty with no deep-read data.
   */
  bestHoursFromAudience: number[];
  /** The newest post with an experiment, and how it did — what the last episode tried. */
  lastExperiment: { experiment: string; verdict: ScoredPost['verdict']; vsMedian: number; title: string } | null;
  /** How many posts were too young to judge and left out. */
  tooYoung: number;
}

export const WINNER_AT = 1.5;
export const LOSER_AT = 0.5;

export function scorePosts(
  posts: readonly PostPerformance[],
  options: { now?: Date; minAgeHours?: number; timeZone?: string } = {},
): Scoreboard {
  const now = options.now ?? new Date();
  const minAge = options.minAgeHours ?? 24;
  const timeZone = options.timeZone ?? 'UTC';

  const eligible: Array<PostPerformance & { ageHours: number; judged: number }> = [];
  let tooYoung = 0;
  for (const post of posts) {
    const ageHours = (now.getTime() - new Date(post.publishedAt).getTime()) / 3_600_000;
    if (ageHours < minAge) {
      tooYoung += 1;
      continue;
    }
    const judged = post.viewsAt.h24 ?? post.latest.views;
    if (judged === null) continue;
    eligible.push({ ...post, ageHours, judged });
  }

  const medians: Record<string, number> = {};
  for (const platform of new Set(eligible.map((post) => post.platform))) {
    medians[platform] = median(eligible.filter((post) => post.platform === platform).map((post) => post.judged));
  }

  const scored: ScoredPost[] = eligible.map((post) => {
    const med = medians[post.platform] ?? 0;
    // A zero median (a channel nobody has found yet) makes every view a
    // winner, which is the honest reading: the first post to get any is the
    // one to learn from.
    const vsMedian = med > 0 ? post.judged / med : post.judged > 0 ? WINNER_AT : 1;
    const views = post.latest.views ?? post.judged;
    return {
      postId: post.postId,
      platform: post.platform,
      title: post.title,
      url: post.url,
      publishedAt: post.publishedAt,
      ageHours: Math.round(post.ageHours),
      views: post.judged,
      vsMedian: round(vsMedian),
      viewsPerHour: round(views / Math.max(1, post.ageHours)),
      likeRate: rate(post.latest.likes, views),
      commentRate: rate(post.latest.comments, views),
      watchedShare:
        post.latest.avgViewSeconds !== null && post.lengthSeconds && post.lengthSeconds > 0
          ? round(Math.min(1, post.latest.avgViewSeconds / post.lengthSeconds))
          : null,
      ctr: post.latest.ctr,
      averageViewPercent: post.latest.averageViewPercent,
      hourLocal: hourIn(new Date(post.publishedAt), timeZone),
      verdict: vsMedian >= WINNER_AT ? 'winner' : vsMedian <= LOSER_AT ? 'loser' : 'average',
      hook: post.idea?.hook ?? null,
      experiment: post.idea?.experiment ?? null,
      episode: post.idea?.episode ?? null,
    };
  });
  scored.sort((a, b) => b.vsMedian - a.vsMedian);

  const winners = scored.filter((post) => post.verdict === 'winner');
  const losers = scored.filter((post) => post.verdict === 'loser');
  const byHour = new Map<number, number>();
  for (const post of winners) byHour.set(post.hourLocal, (byHour.get(post.hourLocal) ?? 0) + 1);
  const bestHoursLocal = [...byHour.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([hour]) => hour);

  const audienceHours = new Map<number, number>();
  for (const post of eligible) {
    for (const row of post.hourOfWeek) {
      if (row.views === null) continue;
      const hourOfDay = ((row.hour % 24) + 24) % 24;
      audienceHours.set(hourOfDay, (audienceHours.get(hourOfDay) ?? 0) + row.views);
    }
  }
  const bestHoursFromAudience = [...audienceHours.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([hour]) => hour);

  const newestWithExperiment = [...scored]
    .filter((post) => post.experiment)
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))[0];

  return {
    posts: scored,
    medians,
    winners,
    losers,
    bestHoursLocal,
    bestHoursFromAudience,
    lastExperiment: newestWithExperiment
      ? { experiment: newestWithExperiment.experiment!, verdict: newestWithExperiment.verdict, vsMedian: newestWithExperiment.vsMedian, title: newestWithExperiment.title }
      : null,
    tooYoung,
  };
}

/** The lessons the numbers alone support — what stands in when no model answers. */
export interface Lessons {
  keep: string[];
  stop: string[];
  experiment: string;
  bestHourLocal: number | null;
  titleRule: string;
  hookRule: string;
}

export function lessonsFromScoreboard(board: Scoreboard): Lessons {
  const keep: string[] = [];
  const stop: string[] = [];
  for (const post of board.winners.slice(0, 3)) {
    keep.push(`"${post.title}" did ${post.vsMedian}× the median${post.hook ? ` — hook: "${post.hook}"` : ''}${post.experiment ? ` (it tried: ${post.experiment})` : ''}`);
  }
  for (const post of board.losers.slice(0, 3)) {
    stop.push(`"${post.title}" did ${post.vsMedian}× the median${post.hook ? ` — hook: "${post.hook}"` : ''}${post.experiment ? ` (it tried: ${post.experiment})` : ''}`);
  }
  const last = board.lastExperiment;
  const experiment = last
    ? last.verdict === 'winner'
      ? `Keep what the last episode tried (${last.experiment}) and now try a different opening image in the first second.`
      : last.verdict === 'loser'
        ? `Drop what the last episode tried (${last.experiment}); this time try the opposite.`
        : `The last experiment (${last.experiment}) was average; this time try a stronger, more surprising first line.`
    : 'Open on the single most surprising moment of the story, with no set-up before it.';
  const ctrs = board.posts.map((post) => post.ctr).filter((ctr): ctr is number => ctr !== null);
  const medianCtr = ctrs.length ? median(ctrs) : null;
  const titleRule =
    medianCtr !== null && medianCtr < 0.03
      ? 'CTR is weak across these posts — the thumbnail and title are not earning the click; make the title name a sharper, more specific promise and raise contrast on the thumbnail\'s focal subject.'
      : 'Under 45 characters, one specific promise, no episode number in it.';
  return {
    keep,
    stop,
    experiment,
    bestHourLocal: board.bestHoursFromAudience[0] ?? board.bestHoursLocal[0] ?? null,
    titleRule,
    hookRule: 'The first spoken line is a claim or a question that the rest pays off, within two seconds.',
  };
}

/** The brief the idea node reads, under `maxChars`. */
export function briefFrom(lessons: Lessons, board: Scoreboard, maxChars = 1500): string {
  const lines: string[] = [];
  if (board.posts.length === 0) {
    lines.push('Not enough data yet: no post old enough to judge. Follow the standing rules and name one experiment.');
  } else {
    lines.push(`Judged ${board.posts.length} post(s); ${board.winners.length} above 1.5× the channel median, ${board.losers.length} below 0.5×.`);
  }
  if (lessons.keep.length) lines.push(`KEEP: ${lessons.keep.join('; ')}`);
  if (lessons.stop.length) lines.push(`STOP: ${lessons.stop.join('; ')}`);
  lines.push(`TITLE: ${lessons.titleRule}`);
  lines.push(`HOOK: ${lessons.hookRule}`);
  if (lessons.bestHourLocal !== null) lines.push(`BEST HOUR (local): ${lessons.bestHourLocal}:00`);
  lines.push(`EXPERIMENT: ${lessons.experiment}`);
  let out = lines.join('\n');
  if (out.length > maxChars) out = `${out.slice(0, maxChars - 1)}…`;
  return out;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function rate(part: number | null, whole: number): number | null {
  if (part === null || whole <= 0) return null;
  return round(part / whole, 4);
}

function round(value: number, places = 2): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function hourIn(date: Date, timeZone: string): number {
  try {
    const text = new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone }).format(date);
    return Number.parseInt(text, 10);
  } catch {
    return date.getUTCHours();
  }
}
