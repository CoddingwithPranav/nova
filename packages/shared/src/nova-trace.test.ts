import { describe, expect, it } from 'vitest';
import {
  appendThought,
  formatElapsed,
  layOutTrace,
  MIN_AXIS_MS,
  MIN_BLOCK_PERCENT,
  traceTicks,
  type ThinkSpan,
  type TraceSpan,
} from './nova-trace.js';

const T0 = 1_700_000_000_000;

function call(id: string, from: number, to: number | null): TraceSpan {
  return { id, label: id, startedAt: T0 + from, endedAt: to === null ? null : T0 + to, state: to === null ? 'running' : 'ok' };
}

describe('appendThought', () => {
  it('starts a period on the first delta', () => {
    const spans = appendThought([], 'Looking for', T0);
    expect(spans).toHaveLength(1);
    expect(spans[0]!.text).toBe('Looking for');
  });

  it('continues the same thought when deltas arrive close together', () => {
    let spans: ThinkSpan[] = [];
    spans = appendThought(spans, 'Looking ', T0);
    spans = appendThought(spans, 'for a tool', T0 + 200);

    expect(spans).toHaveLength(1);
    expect(spans[0]!.text).toBe('Looking for a tool');
    expect(spans[0]!.endedAt).toBe(T0 + 200);
    // The start is the start of the thought, not of its last delta.
    expect(spans[0]!.startedAt).toBe(T0);
  });

  it('starts a new period after a gap — a tool call happened in between', () => {
    let spans: ThinkSpan[] = [];
    spans = appendThought(spans, 'First', T0);
    spans = appendThought(spans, 'Second', T0 + 30_000);

    expect(spans).toHaveLength(2);
    expect(spans[1]!.text).toBe('Second');
  });

  it('ignores an empty delta rather than opening a period for it', () => {
    expect(appendThought([], '', T0)).toHaveLength(0);
  });
});

describe('layOutTrace', () => {
  it('makes width mean duration — the whole point of the lane', () => {
    const layout = layOutTrace([call('short', 0, 1_000), call('long', 1_000, 61_000)], [], T0 + 61_000);

    const [short, long] = layout.calls;
    expect(long!.width).toBeGreaterThan(short!.width * 10);
  });

  it('extends a running block to now', () => {
    const layout = layOutTrace([call('rendering', 0, null)], [], T0 + 60_000);

    expect(layout.calls[0]!.left).toBe(0);
    expect(layout.calls[0]!.width).toBeCloseTo(100, 5);
  });

  /**
   * A `find_tools` call beside a twenty-three-minute render is genuinely
   * sub-pixel. It still has to be reachable, so it gets a floor — the one place
   * the trace is allowed to lie about proportion.
   */
  it('keeps an instant call wide enough to click', () => {
    const layout = layOutTrace([call('blink', 0, 8), call('render', 10, 1_400_000)], [], T0 + 1_400_000);

    expect(layout.calls[0]!.width).toBe(MIN_BLOCK_PERCENT);
  });

  it('never pushes a block past the right edge', () => {
    const layout = layOutTrace([call('last', 1_399_990, 1_400_000)], [], T0 + 1_400_000);

    const block = layout.calls[0]!;
    expect(block.left + block.width).toBeLessThanOrEqual(100.0001);
  });

  it('does not spread a 200ms turn across the whole axis', () => {
    const layout = layOutTrace([call('quick', 0, 200)], [], T0 + 200);

    expect(layout.durationMs).toBe(MIN_AXIS_MS);
    expect(layout.calls[0]!.width).toBeLessThan(10);
  });

  it('measures thinking on the same axis as the calls', () => {
    const thoughts: ThinkSpan[] = [{ startedAt: T0, endedAt: T0 + 30_000, text: 'hm' }];
    const layout = layOutTrace([call('after', 30_000, 60_000)], thoughts, T0 + 60_000);

    expect(layout.thoughts[0]!.left).toBe(0);
    expect(layout.thoughts[0]!.width).toBeCloseTo(50, 5);
    expect(layout.calls[0]!.left).toBeCloseTo(50, 5);
  });

  it('starts the axis at the turn, not at the first tool call', () => {
    // The model thought for ten seconds before calling anything. That silence
    // is part of the turn and has to be visible.
    const layout = layOutTrace([call('late', 10_000, 20_000)], [], T0 + 20_000, T0);

    expect(layout.origin).toBe(T0);
    expect(layout.calls[0]!.left).toBeCloseTo(50, 5);
  });

  it('lays out an empty turn without dividing by zero', () => {
    const layout = layOutTrace([], [], T0);

    expect(layout.durationMs).toBe(MIN_AXIS_MS);
    expect(layout.calls).toHaveLength(0);
    expect(Number.isFinite(layout.ticks[0]!.at)).toBe(true);
  });
});

describe('traceTicks', () => {
  it('keeps the ruler to a readable handful', () => {
    for (const duration of [4_000, 45_000, 600_000, 5_400_000]) {
      const ticks = traceTicks(duration);
      expect(ticks.length).toBeGreaterThan(1);
      expect(ticks.length).toBeLessThanOrEqual(7);
    }
  });

  it('places every tick inside the axis', () => {
    for (const { at } of traceTicks(90_000)) {
      expect(at).toBeGreaterThanOrEqual(0);
      expect(at).toBeLessThanOrEqual(100);
    }
  });
});

describe('formatElapsed', () => {
  it('reads the way somebody waiting would say it', () => {
    expect(formatElapsed(0)).toBe('0ms');
    expect(formatElapsed(850)).toBe('850ms');
    expect(formatElapsed(1_000)).toBe('1s');
    expect(formatElapsed(45_000)).toBe('45s');
    expect(formatElapsed(60_000)).toBe('1m');
    expect(formatElapsed(23 * 60_000 + 19_000)).toBe('23m 19s');
    expect(formatElapsed(3 * 3_600_000 + 4 * 60_000)).toBe('3h 4m');
  });
});
