import { describe, expect, it } from 'vitest';
import {
  isClamp,
  isFist,
  isOpenPalm,
  isPeace,
  isPoint,
  isThumbsDown,
  isThumbsUp,
  readGesture,
  readSwipe,
  zoomFor,
  SWIPE_MAX_MS,
  DWELL_MS,
  nearestWithin,
  pointerFor,
  stepDwell,
} from './gestures.js';
import type { Dwell, Landmark } from './gestures.js';

/**
 * Hands, as thresholds see them.
 *
 * These are synthesised rather than captured, and that limits what they prove:
 * they hold the *ordering* and the mutual exclusions, not that the numbers are
 * right for a real camera at a real distance. The numbers came from the
 * prototype, which was tuned against one. Treat a gesture that misfires in
 * person as a tuning problem these tests cannot see — and when you retune, come
 * back and change the fixtures with it.
 */

/** A hand with every fingertip placed at a chosen reach from the wrist. */
function hand(
  reaches: { thumb: number; index: number; middle: number; ring: number; pinky: number },
  thumbUp = false,
  scale = 1,
): Landmark[] {
  const points: Landmark[] = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.5 }));
  points[0] = { x: 0.5, y: 0.5 };
  // The knuckle `handSpan` measures against. Everything else is expressed as a
  // multiple of it, so a hand at any distance from the camera reads the same.
  points[9] = { x: 0.5 + 0.2 * scale, y: 0.5 };

  const place = (tip: number, reach: number, up = false) => {
    const r = reach * scale;
    points[tip] = up ? { x: 0.5, y: 0.5 - r } : { x: 0.5 + r, y: 0.5 };
  };

  place(4, reaches.thumb, thumbUp);
  place(8, reaches.index);
  place(12, reaches.middle);
  place(16, reaches.ring);
  place(20, reaches.pinky);
  return points;
}

const PEACE = hand({ thumb: 0.2, index: 0.5, middle: 0.5, ring: 0.2, pinky: 0.2 });
const OPEN = hand({ thumb: 0.5, index: 0.5, middle: 0.5, ring: 0.5, pinky: 0.5 });
const THUMBS_UP = hand({ thumb: 0.3, index: 0.2, middle: 0.2, ring: 0.2, pinky: 0.2 }, true);
const FIST = hand({ thumb: 0.15, index: 0.15, middle: 0.15, ring: 0.15, pinky: 0.15 });

/**
 * Thumb and index apart by `gap`, the rest curled.
 *
 * `gap` and `scale` are both multiples of the hand's span, which is the whole
 * point: the same gap at any scale must mean the same zoom.
 */
function clamp(gap: number, scale = 1): Landmark[] {
  const points = hand({ thumb: 0.3, index: 0.45, middle: 0.2, ring: 0.2, pinky: 0.2 }, false, scale);
  const index = points[8] as Landmark;
  points[4] = { x: index.x - gap * 0.2 * scale, y: index.y };
  return points;
}

describe('each gesture on its own', () => {
  it('reads a peace sign', () => {
    expect(isPeace(PEACE)).toBe(true);
    expect(isPeace(OPEN)).toBe(false);
  });

  it('reads an open palm', () => {
    expect(isOpenPalm(OPEN)).toBe(true);
    expect(isOpenPalm(FIST)).toBe(false);
  });

  it('reads a clamp', () => {
    expect(isClamp(clamp(0.2))).toBe(true);
    expect(isClamp(OPEN)).toBe(false);
  });

  it('reads a thumbs up', () => {
    expect(isThumbsUp(THUMBS_UP)).toBe(true);
  });
});

describe('a thumbs up is the one that spends', () => {
  it('is not a fist with the thumb tucked across it', () => {
    // Four curled fingers alone would satisfy the curl test. Requiring the
    // thumb to actually point up is what stops a clenched fist confirming a
    // run — the worst false positive available.
    expect(isThumbsUp(FIST)).toBe(false);
  });

  it('is not an open palm', () => {
    expect(isThumbsUp(OPEN)).toBe(false);
  });

  it('wins when another gesture could also match', () => {
    expect(readGesture(THUMBS_UP)).toBe('thumbsUp');
  });
});

describe('a hand at arm\'s length', () => {
  // The prototype's thresholds were raw image distances, so a hand a metre
  // back — a third the size — read as a fist whatever it did.
  const far = 0.35;

  it('reads every pose the same as up close', () => {
    expect(readGesture(hand({ thumb: 0.3, index: 0.2, middle: 0.2, ring: 0.2, pinky: 0.2 }, true, far))).toBe('thumbsUp');
    expect(readGesture(hand({ thumb: 0.5, index: 0.5, middle: 0.5, ring: 0.5, pinky: 0.5 }, false, far))).toBe('open');
    expect(readGesture(hand({ thumb: 0.2, index: 0.5, middle: 0.5, ring: 0.2, pinky: 0.2 }, false, far))).toBe('peace');
    expect(readGesture(hand({ thumb: 0.15, index: 0.15, middle: 0.15, ring: 0.15, pinky: 0.15 }, false, far))).toBe('fist');
  });
});

describe('point and clamp hold against a wavering thumb', () => {
  // Thumb at 1.05 spans: past the line, but inside the hysteresis band.
  const onTheLine = hand({ thumb: 0.21, index: 0.45, middle: 0.2, ring: 0.2, pinky: 0.2 });

  it('stays a point while the hand was pointing', () => {
    expect(readGesture(onTheLine, 'point')).toBe('point');
  });

  it('stays a clamp while the hand was clamping', () => {
    expect(readGesture(onTheLine, 'clamp')).toBe('clamp');
  });
});

describe('readGesture', () => {
  it('picks one gesture per hand', () => {
    expect(readGesture(PEACE)).toBe('peace');
    expect(readGesture(OPEN)).toBe('open');
    expect(readGesture(clamp(0.2))).toBe('clamp');
  });

  it('answers none for a missing hand and a truncated one', () => {
    expect(readGesture(null)).toBe('none');
    expect(readGesture(undefined)).toBe('none');
    expect(readGesture([{ x: 0.5, y: 0.5 }])).toBe('none');
  });

  // This used to answer 'none', and the change is deliberate: a fist became a
  // gesture when gestures started driving the whole lab, and it opens and
  // closes Nova. What has *not* changed is that it must never be read as a
  // thumb gesture — see below.
  it('reads a fist as a fist', () => {
    expect(readGesture(FIST)).toBe('fist');
  });

  it('never reads a peace sign as a clamp', () => {
    // Two extended fingers satisfy parts of both, and a peace sign cycling the
    // theme *and* yanking the camera would be unusable.
    expect(readGesture(PEACE)).not.toBe('clamp');
  });
});

describe('zoom from a clamp', () => {
  it('spreading brings the hologram closer, pinching pushes it away', () => {
    const pinched = zoomFor(clamp(0.3)) ?? 0;
    const spread = zoomFor(clamp(1.7)) ?? 0;
    expect(pinched).toBeGreaterThan(spread);
  });

  it('means the same thing at any distance from the camera', () => {
    // The bug this replaces: the gap was raw image distance, so the same
    // gesture zoomed differently depending on where the operator was sitting.
    const near = zoomFor(clamp(1.0, 2.0)) ?? 0;
    const far = zoomFor(clamp(1.0, 0.5)) ?? 0;
    expect(near).toBeCloseTo(far, 5);
  });

  it('stays inside the camera\'s range whatever the hand does', () => {
    for (const gap of [0, 0.01, 1, 3, 20]) {
      const z = zoomFor(clamp(gap)) ?? 0;
      expect(z).toBeGreaterThanOrEqual(2.5);
      expect(z).toBeLessThanOrEqual(14);
    }
  });

  it('holds the extreme rather than falling off the end', () => {
    // Overshooting the pinch used to drop the gesture, which snapped the
    // camera back to its default at exactly the wrong moment.
    expect(zoomFor(clamp(0))).toBeCloseTo(14, 5);
    expect(zoomFor(clamp(5))).toBeCloseTo(2.5, 5);
  });

  it('a full pinch is still a clamp', () => {
    // The gesture must survive to the end of its own range.
    expect(isClamp(clamp(0.05))).toBe(true);
  });
});


describe('the gestures added for driving the whole lab', () => {
  const THUMBS_DOWN = hand(
    { thumb: 0.3, index: 0.2, middle: 0.2, ring: 0.2, pinky: 0.2 },
  );
  // `hand` places a raised thumb above the wrist; a lowered one is the mirror,
  // and y grows downward.
  THUMBS_DOWN[4] = { x: 0.5, y: 0.5 + 0.3 };

  // The thumb is tucked alongside the palm, not out — that is what makes it a
  // point rather than a clamp.
  const POINT = hand({ thumb: 0.14, index: 0.5, middle: 0.2, ring: 0.2, pinky: 0.2 });

  it('reads a thumbs down', () => {
    expect(isThumbsDown(THUMBS_DOWN)).toBe(true);
    expect(readGesture(THUMBS_DOWN)).toBe('thumbsDown');
  });

  /**
   * The only thing separating the two thumb gestures is which way y goes.
   * Getting that backwards turns every decline into an approval — the one
   * error in this vocabulary that waiting does not undo.
   */
  it('never reads one thumb gesture as the other', () => {
    expect(isThumbsDown(THUMBS_UP)).toBe(false);
    expect(isThumbsUp(THUMBS_DOWN)).toBe(false);
  });

  it('reads a fist', () => {
    expect(isFist(FIST)).toBe(true);
  });

  /**
   * A fist is the pose a hand passes through on its way to a thumbs-up. If one
   * could be read as the other, the gesture that spends money would fire on
   * the way to itself — which is the bug `isThumbsUp`'s vertical test already
   * guards, now guarded from the other side too.
   */
  it('keeps a fist and a thumbs up apart in both directions', () => {
    expect(isThumbsUp(FIST)).toBe(false);
    expect(isThumbsDown(FIST)).toBe(false);
    expect(isFist(THUMBS_UP)).toBe(false);
  });

  it('reads a pointing finger, and does not confuse it with peace', () => {
    expect(isPoint(POINT)).toBe(true);
    expect(isPeace(POINT)).toBe(false);
    expect(isPoint(PEACE)).toBe(false);
    expect(readGesture(POINT)).toBe('point');
  });

  /**
   * A point and a clamp differ only in the thumb, and `point` is read first —
   * so without a thumb clause every clamp became a point and the orb's zoom
   * stopped working. The restored test above caught exactly this.
   */
  it('does not read a clamp as a point', () => {
    expect(isPoint(hand({ thumb: 0.5, index: 0.5, middle: 0.2, ring: 0.2, pinky: 0.2 }))).toBe(false);
  });

  it('leaves the prototype’s three reading as they did', () => {
    expect(readGesture(PEACE)).toBe('peace');
    expect(readGesture(OPEN)).toBe('open');
    expect(readGesture(THUMBS_UP)).toBe('thumbsUp');
  });
});

describe('readSwipe', () => {
  const at = (x: number, ms: number) => ({ x, y: 0.5, at: ms });

  /**
   * Landmarks come from an unmirrored camera while the preview is mirrored, so
   * the hand moving to the operator's right *decreases* x. Flipping this is
   * invisible in a unit test unless it is written down, and reads in person as
   * every swipe going the wrong way.
   */
  it('reads a fast horizontal travel, in the operator’s frame', () => {
    expect(readSwipe([at(0.7, 0), at(0.4, 200)])).toBe('right');
    expect(readSwipe([at(0.3, 0), at(0.6, 200)])).toBe('left');
  });

  it('ignores a hand that has barely moved', () => {
    expect(readSwipe([at(0.5, 0), at(0.55, 100)])).toBeNull();
  });

  // The same distance covered slowly is a hand being repositioned.
  it('ignores a slow drift', () => {
    expect(readSwipe([at(0.7, 0), at(0.4, SWIPE_MAX_MS + 400)])).toBeNull();
  });

  /**
   * Drift is measured against the axis the hand actually travelled along.
   *
   * This case used to be `y: 0.2 → 0.7` against `x: 0.7 → 0.4`, which is now
   * a legitimate *downward* swipe: it covers more vertical ground than
   * horizontal. Since vertical is a real direction the drift test has to be
   * written on a motion that is genuinely horizontal-dominant, or it is only
   * asserting that the other axis won.
   */
  it('ignores travel with too much drift across its own axis', () => {
    expect(readSwipe([{ x: 0.7, y: 0.2, at: 0 }, { x: 0.4, y: 0.45, at: 200 }])).toBeNull();
  });

  it('needs more than one sample', () => {
    expect(readSwipe([at(0.5, 0)])).toBeNull();
    expect(readSwipe([])).toBeNull();
  });

  /**
   * Vertical travel, which is scrolling.
   *
   * y is deliberately *not* mirrored the way x is — the preview flips
   * horizontally only — so a hand moving up decreases y and means up. Getting
   * this backwards would scroll away from whatever the operator is reaching
   * for, which is the same class of bug as the x flip above.
   */
  const upDown = (y: number, ms: number) => ({ x: 0.5, y, at: ms });

  it('reads a fast vertical travel', () => {
    expect(readSwipe([upDown(0.7, 0), upDown(0.4, 200)])).toBe('up');
    expect(readSwipe([upDown(0.3, 0), upDown(0.6, 200)])).toBe('down');
  });

  it('ignores a small vertical nudge', () => {
    expect(readSwipe([upDown(0.5, 0), upDown(0.55, 100)])).toBeNull();
  });

  it('ignores a slow vertical drift', () => {
    expect(readSwipe([upDown(0.7, 0), upDown(0.4, SWIPE_MAX_MS + 400)])).toBeNull();
  });

  /**
   * A diagonal is neither.
   *
   * The two axes are read as one decision rather than two independent tests
   * precisely so that a wave across the corner of the frame cannot turn a page
   * and scroll it in the same motion.
   */
  it('refuses a diagonal rather than firing both', () => {
    expect(readSwipe([{ x: 0.7, y: 0.2, at: 0 }, { x: 0.35, y: 0.6, at: 200 }])).toBeNull();
  });
});

describe('pointing at neurons', () => {
  it('mirrors the fingertip', () => {
    const tips = Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.5 }));
    tips[8] = { x: 0.2, y: 0.3 };
    expect(pointerFor(tips)).toEqual({ x: 0.8, y: 0.3 });
    expect(pointerFor(null)).toBeNull();
  });

  it('picks the nearest point within the radius, and ignores NaN', () => {
    const points = [0, 0, 10, 10, NaN, NaN, 30, 30];
    expect(nearestWithin(points, 9, 9, 5)).toBe(1);
    expect(nearestWithin(points, 100, 100, 5)).toBe(-1);
  });

  it('fires a dwell once, after DWELL_MS on one target', () => {
    let dwell: Dwell = { target: -1, since: 0, fired: false };
    let step = stepDwell(dwell, 3, 0);
    dwell = step.dwell;
    step = stepDwell(dwell, 3, DWELL_MS - 1);
    expect(step.fire).toBeNull();
    dwell = step.dwell;
    step = stepDwell(dwell, 3, DWELL_MS);
    expect(step.fire).toBe(3);
    dwell = step.dwell;
    expect(stepDwell(dwell, 3, DWELL_MS * 5).fire).toBeNull();
  });

  it('restarts the clock on a new target', () => {
    const dwell: Dwell = { target: 1, since: 0, fired: false };
    const step = stepDwell(dwell, 2, DWELL_MS * 2);
    expect(step.fire).toBeNull();
    expect(step.dwell.since).toBe(DWELL_MS * 2);
  });
});
