/**
 * The per-day growth series behind the Performance page, on plain rows.
 *
 * Views, likes and comments per day are what was *gained*: the increase between
 * consecutive readings of a post, credited to the day of the later reading, and
 * summed over the platform's posts. Followers per day is the newest reading
 * that day across the platform's accounts, carried forward on a day with no
 * reading, and null before recording began — a flat zero would read as "lost
 * every follower".
 */

export interface PostReading {
  postId: string;
  capturedAt: Date;
  views: number | null;
  likes: number | null;
  comments: number | null;
}

export interface FollowerReading {
  credentialId: string;
  capturedAt: Date;
  followers: number | null;
}

export interface DailyPoint {
  date: string;
  views: number;
  likes: number;
  comments: number;
  followers: number | null;
}

const DAY = 86_400_000;

export function dateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function dayKeys(now: Date, days: number): string[] {
  return Array.from({ length: days }, (_, index) => dateKey(new Date(now.getTime() - (days - 1 - index) * DAY)));
}

function gain(from: number | null | undefined, to: number | null | undefined): number {
  if (to === null || to === undefined) return 0;
  return Math.max(0, to - (from ?? 0));
}

/**
 * @param readings every reading in the window and the one before it, per post,
 *   oldest first
 * @param baseline the newest reading before the window, per post
 */
export function dailySeries(input: {
  now: Date;
  days: number;
  readings: readonly PostReading[];
  baseline: ReadonlyMap<string, PostReading>;
  followers: readonly FollowerReading[];
}): DailyPoint[] {
  const keys = dayKeys(input.now, input.days);
  const since = new Date(input.now.getTime() - input.days * DAY);
  const points = new Map<string, DailyPoint>(
    keys.map((date) => [date, { date, views: 0, likes: 0, comments: 0, followers: null }]),
  );

  const byPost = new Map<string, PostReading[]>();
  for (const reading of input.readings) {
    byPost.set(reading.postId, [...(byPost.get(reading.postId) ?? []), reading]);
  }
  for (const [postId, series] of byPost) {
    let last = input.baseline.get(postId) ?? null;
    for (const reading of series) {
      if (reading.capturedAt >= since) {
        const point = points.get(dateKey(reading.capturedAt));
        if (point) {
          point.views += gain(last?.views, reading.views);
          point.likes += gain(last?.likes, reading.likes);
          point.comments += gain(last?.comments, reading.comments);
        }
      }
      last = reading;
    }
  }

  // Followers: per account, the newest reading each day, carried forward;
  // summed across accounts for the platform's line.
  const perAccount = new Map<string, Map<string, number>>();
  for (const reading of input.followers) {
    if (reading.followers === null) continue;
    const days = perAccount.get(reading.credentialId) ?? new Map<string, number>();
    days.set(dateKey(reading.capturedAt), reading.followers);
    perAccount.set(reading.credentialId, days);
  }
  for (const days of perAccount.values()) {
    let carried: number | null = null;
    // Seed with the last reading before the window, if any.
    for (const [date, value] of [...days.entries()].sort()) {
      if (date < keys[0]!) carried = value;
    }
    for (const key of keys) {
      if (days.has(key)) carried = days.get(key)!;
      if (carried === null) continue;
      const point = points.get(key)!;
      point.followers = (point.followers ?? 0) + carried;
    }
  }

  return keys.map((key) => points.get(key)!);
}
