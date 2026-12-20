/**
 * A turn, on a time axis.
 *
 * Nova's work used to be a row of equal-width cards: found a tool, read a
 * schema, rendered a video. Three cards, same size — and the last one took
 * twenty-three minutes while the other two took under a second. On a lab where
 * one run is an hour of quota, *how long* is the most important thing on the
 * screen, and a row of cards is precisely the layout that hides it.
 *
 * So the lane is a trace: one axis, two tracks, and a block whose width is its
 * real duration. This file is the arithmetic behind it, and it lives in
 * `shared` rather than beside the component for the reason `themes.ts` and
 * `gestures.ts` do — **the dashboard has nowhere to put a test**, and "a
 * running block extends to now" is exactly the sort of thing that is wrong for
 * a week before anyone notices.
 */

/** A block on the trace: something that started, and may still be going. */
export interface TraceSpan {
  id: string;
  label: string;
  startedAt: number;
  /** `null` while it is still running. */
  endedAt: number | null;
  state: 'running' | 'ok' | 'failed' | 'declined';
}

/** A stretch of the model thinking, rather than a call it made. */
export interface ThinkSpan {
  startedAt: number;
  endedAt: number;
  text: string;
}

/**
 * Thinking arrives as a stream of deltas with no boundaries in it, so the
 * periods have to be inferred. A delta that lands close behind the last one is
 * the same thought continuing; a longer gap — which in practice means a tool
 * call happened in between — starts a new one.
 *
 * Deliberately a gap rule rather than a tool-call rule: a thought is a thought
 * whether or not the model did anything with it, and tying these to tool
 * boundaries would make the track empty on a turn that called nothing.
 */
export const THOUGHT_GAP_MS = 1_500;

export function appendThought(spans: ThinkSpan[], text: string, now: number): ThinkSpan[] {
  if (!text) return spans;

  const last = spans[spans.length - 1];
  if (last && now - last.endedAt <= THOUGHT_GAP_MS) {
    return [...spans.slice(0, -1), { ...last, endedAt: now, text: last.text + text }];
  }
  return [...spans, { startedAt: now, endedAt: now, text }];
}

/**
 * The shortest axis worth drawing.
 *
 * Without a floor, a turn two hundred milliseconds long is spread across the
 * full width and every block in it looks enormous — the axis has to mean
 * something before the first second is out.
 */
export const MIN_AXIS_MS = 4_000;

/**
 * The narrowest a block may be drawn, as a percentage of the axis.
 *
 * A `find_tools` call that took eight milliseconds is genuinely invisible
 * beside a twenty-three-minute render. It still has to be hoverable and
 * clickable, so it gets a floor — and the label moves out of it rather than
 * being clipped. This is the one place the trace lies about proportion, and it
 * lies in the direction of the thing remaining reachable.
 */
export const MIN_BLOCK_PERCENT = 1.2;

export interface TraceBlock<T> {
  span: T;
  /** Percent from the left edge of the axis, 0–100. */
  left: number;
  /** Percent of the axis width. Never below `MIN_BLOCK_PERCENT`. */
  width: number;
  /** Whether the block is wide enough to hold its own label. */
  roomy: boolean;
}

export interface TraceLayout {
  /** Where the axis starts, in epoch milliseconds. */
  origin: number;
  /** How long the axis is. */
  durationMs: number;
  calls: TraceBlock<TraceSpan>[];
  thoughts: TraceBlock<ThinkSpan>[];
  /** Gridline positions, as `{ at, label }` with `at` a percentage. */
  ticks: { at: number; label: string }[];
}

/**
 * Lay a turn out on one axis.
 *
 * `now` is passed in rather than read, because a layout that reads the clock
 * cannot be tested and because every block in one frame must be measured
 * against the same instant — a running block placed against a clock that moved
 * mid-render is a block that jitters.
 */
export function layOutTrace(
  calls: TraceSpan[],
  thoughts: ThinkSpan[],
  now: number,
  turnStartedAt?: number,
): TraceLayout {
  const starts = [
    ...calls.map((span) => span.startedAt),
    ...thoughts.map((span) => span.startedAt),
    ...(turnStartedAt === undefined ? [] : [turnStartedAt]),
  ];

  const origin = starts.length > 0 ? Math.min(...starts) : now;

  const ends = [
    ...calls.map((span) => span.endedAt ?? now),
    ...thoughts.map((span) => span.endedAt),
    now,
  ];

  const durationMs = Math.max(Math.max(...ends) - origin, MIN_AXIS_MS);

  const place = <T extends { startedAt: number }>(span: T, endedAt: number): TraceBlock<T> => {
    const left = ((span.startedAt - origin) / durationMs) * 100;
    const exact = ((endedAt - span.startedAt) / durationMs) * 100;
    const width = Math.max(exact, MIN_BLOCK_PERCENT);
    return {
      span,
      // A block is never pushed off the right edge by its own minimum width.
      left: Math.max(0, Math.min(left, 100 - width)),
      width,
      roomy: exact >= 12,
    };
  };

  return {
    origin,
    durationMs,
    calls: calls.map((span) => place(span, span.endedAt ?? now)),
    thoughts: thoughts.map((span) => place(span, span.endedAt)),
    ticks: traceTicks(durationMs),
  };
}

/**
 * A readable step for the ruler.
 *
 * Fixed ladder rather than a computed power of ten: a turn is measured in
 * seconds and minutes, and "every 30 s" reads where "every 32.768 s" does not.
 */
const STEPS_MS = [
  1_000, 2_000, 5_000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000,
  1_800_000, 3_600_000,
];

export function traceTicks(durationMs: number): { at: number; label: string }[] {
  const step = STEPS_MS.find((candidate) => durationMs / candidate <= 6) ?? STEPS_MS[STEPS_MS.length - 1]!;

  const ticks: { at: number; label: string }[] = [];
  for (let at = 0; at <= durationMs; at += step) {
    ticks.push({ at: (at / durationMs) * 100, label: formatElapsed(at) });
  }
  return ticks;
}

/**
 * How long, said the way a person waiting would say it.
 *
 * `0s` rather than `0ms` at the origin, and no decimals past a minute: the
 * ruler is for reading at a glance while something is still going, not for
 * measurement.
 */
export function formatElapsed(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;

  const seconds = Math.round(ms / 1_000);
  if (seconds < 60) return `${seconds}s`;

  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`;

  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}
