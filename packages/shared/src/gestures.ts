/**
 * Reading a hand.
 *
 * Pure, and here rather than in the dashboard, because a gesture is a
 * threshold judgement and thresholds are exactly the thing that needs a test —
 * the same reason `themes.ts` and `ui-hints.ts` live in this package. Landmarks
 * are MediaPipe's 21 normalised points; index 0 is the wrist, and the
 * fingertips are 4 (thumb), 8 (index), 12 (middle), 16 (ring), 20 (pinky).
 *
 * Every threshold is a multiple of `handSpan`. The three from the prototype
 * were raw image distances tuned with a hand close to the camera, so at arm's
 * length a thumbs up fell through to `fist` — unbound — and nothing happened;
 * they are the prototype's numbers divided by the span a close hand has
 * (~0.2), so up close nothing changed. The rest were
 * added when gestures stopped being a Nova feature and became a way to drive
 * the whole lab, and they carry the authority model into the medium: an open
 * palm stops, a thumbs-up confirms, a thumbs-down declines.
 */

export interface Landmark {
  x: number;
  y: number;
  z?: number;
}

export type Gesture = 'peace' | 'clamp' | 'open' | 'thumbsUp' | 'thumbsDown' | 'fist' | 'point' | 'none';

export function dist2D(a: Landmark, b: Landmark): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** How far a fingertip is from the wrist — extension, roughly. */
function reach(hand: Landmark[], tip: number): number {
  const wrist = hand[0];
  const point = hand[tip];
  if (!wrist || !point) return 0;
  return dist2D(point, wrist);
}

/**
 * A length that scales with the hand but not with its pose.
 *
 * Wrist to the middle finger's knuckle: it grows when the hand comes closer to
 * the camera and shrinks when it moves away, exactly as every other distance
 * does, but it does not change when the fingers move. Dividing by it turns a
 * measurement in image coordinates into one about the hand itself.
 *
 * This is why zoom used to depend on where you were sitting.
 */
export function handSpan(hand: Landmark[]): number {
  const wrist = hand[0];
  const knuckle = hand[9];
  if (!wrist || !knuckle) return 0;
  return dist2D(wrist, knuckle);
}

export function isPeace(hand: Landmark[]): boolean {
  const span = handSpan(hand);
  if (span === 0) return false;

  return (
    reach(hand, 8) / span > 1.7 &&
    reach(hand, 12) / span > 1.7 &&
    reach(hand, 16) / span < 1.4 &&
    reach(hand, 20) / span < 1.4
  );
}

/** Where the thumb divides a point from a clamp — see `readGesture`'s `previous`. */
const THUMB_OUT = 1.0;
/** How far past `THUMB_OUT` a held pose may drift before it flips to the other. */
const THUMB_HYSTERESIS = 0.15;

/**
 * Thumb and index out, the rest curled — the shape that steers the zoom.
 *
 * **There is deliberately no minimum gap between thumb and index.** There used
 * to be, and it made the control unusable: pinching past it dropped the
 * gesture, so the camera snapped back to its default at exactly the moment the
 * operator was asking for the closest view. A full pinch is a legitimate
 * clamp, and it is the end of the range rather than the end of the gesture.
 *
 * What separates a clamp from a pointing finger is the *thumb* being out, so
 * that is what is checked.
 */
export function isClamp(hand: Landmark[], thumbOut = THUMB_OUT): boolean {
  const span = handSpan(hand);
  if (span === 0) return false;

  return (
    reach(hand, 8) / span > 1.6 &&
    // Out from the palm, not tucked across it. True in a full pinch too.
    reach(hand, 4) / span > thumbOut &&
    reach(hand, 12) / span < 1.5 &&
    reach(hand, 16) / span < 1.5 &&
    reach(hand, 20) / span < 1.5
  );
}

export function isOpenPalm(hand: Landmark[]): boolean {
  const span = handSpan(hand);
  if (span === 0) return false;

  const average = (reach(hand, 8) + reach(hand, 12) + reach(hand, 16) + reach(hand, 20)) / 4;
  return average / span > 1.9;
}

/** Every finger but the thumb curled, relative to the hand. */
function fingersCurled(hand: Landmark[], span: number): boolean {
  return [8, 12, 16, 20].every((tip) => reach(hand, tip) / span < 1.5);
}

/**
 * Thumb up, every finger curled.
 *
 * The vertical test matters as much as the curl: a fist with the thumb across
 * it reads as four curled fingers too, and confirming a spend on a clenched
 * fist would be the worst possible false positive.
 */
export function isThumbsUp(hand: Landmark[]): boolean {
  const wrist = hand[0];
  const thumbTip = hand[4];
  const span = handSpan(hand);
  if (!wrist || !thumbTip || span === 0) return false;

  // Screen coordinates: y grows downward, so "up" is a smaller y.
  const pointingUp = (wrist.y - thumbTip.y) / span > 0.55;
  const extended = reach(hand, 4) / span > 1.05;

  return fingersCurled(hand, span) && pointingUp && extended;
}

/**
 * Thumbs down — decline.
 *
 * The mirror of thumbs up, and it earns its own predicate rather than being
 * "not up": a hand held flat sideways is neither, and reading it as a decline
 * would reject an approval nobody meant to reject. That is the one error in
 * this whole vocabulary that waiting does not undo, which is also why it is
 * read second in `readGesture`.
 */
export function isThumbsDown(hand: Landmark[]): boolean {
  const wrist = hand[0];
  const thumbTip = hand[4];
  const span = handSpan(hand);
  if (!wrist || !thumbTip || span === 0) return false;

  // y grows downward, so "down" is the larger y — the sign is the only thing
  // that differs from `isThumbsUp`, and getting it backwards would turn every
  // decline into an approval.
  const pointingDown = (thumbTip.y - wrist.y) / span > 0.55;
  const extended = reach(hand, 4) / span > 1.05;

  return fingersCurled(hand, span) && pointingDown && extended;
}

/**
 * A closed fist — open or close Nova.
 *
 * Everything curled, *including the thumb*. Without that last clause a fist is
 * indistinguishable from a thumbs-up whose thumb the camera cannot see, which
 * is the pose a hand makes on the way to a thumbs-up — so the gesture that
 * spends money would fire on the way to itself.
 */
export function isFist(hand: Landmark[]): boolean {
  const span = handSpan(hand);
  if (span === 0) return false;

  return (
    reach(hand, 8) / span < 1.3 &&
    reach(hand, 12) / span < 1.3 &&
    reach(hand, 16) / span < 1.3 &&
    reach(hand, 20) / span < 1.3 &&
    reach(hand, 4) / span < 1.35
  );
}

/**
 * One finger out — scroll, and the anchor for a swipe.
 *
 * Index extended, everything else down — *including the thumb*, which is the
 * clause that separates a point from a clamp. Without it every clamp read as a
 * point, because the two differ only in the thumb and `isPoint` is tried first.
 * `isClamp`'s own comment says as much from the other side.
 */
export function isPoint(hand: Landmark[], thumbOut = THUMB_OUT): boolean {
  const span = handSpan(hand);
  if (span === 0) return false;

  return (
    reach(hand, 8) / span > 1.7 &&
    reach(hand, 4) / span < thumbOut &&
    reach(hand, 12) / span < 1.4 &&
    reach(hand, 16) / span < 1.4 &&
    reach(hand, 20) / span < 1.4
  );
}

/**
 * The one gesture a hand is making.
 *
 * Ordered by what a false positive costs. `thumbsUp` spends money, and
 * `thumbsDown` throws away an approval that waiting will not give back, so both
 * are read before anything they could be confused with. `fist` comes after them
 * because a hand on its way to a thumb gesture passes through one. `peace`
 * precedes `point` and `clamp` because extended fingers satisfy parts of all
 * three.
 *
 * `previous` is last frame's answer. Point and clamp differ only in the thumb,
 * and a relaxed pointing thumb sits right on the line between them, so each
 * frame flipped — clearing the swipe trail and jolting the zoom. Whichever of
 * the two the hand already holds keeps it until the thumb is clearly past.
 */
export function readGesture(hand: Landmark[] | null | undefined, previous: Gesture = 'none'): Gesture {
  if (!hand || hand.length < 21) return 'none';
  const pointLine =
    previous === 'point' ? THUMB_OUT + THUMB_HYSTERESIS : previous === 'clamp' ? THUMB_OUT - THUMB_HYSTERESIS : THUMB_OUT;
  if (isThumbsUp(hand)) return 'thumbsUp';
  if (isThumbsDown(hand)) return 'thumbsDown';
  if (isPeace(hand)) return 'peace';
  if (isPoint(hand, pointLine)) return 'point';
  if (isFist(hand)) return 'fist';
  if (isClamp(hand, pointLine)) return 'clamp';
  if (isOpenPalm(hand)) return 'open';
  return 'none';
}

/** The camera's range, near to far. */
export const ZOOM_NEAR = 2.5;
export const ZOOM_FAR = 14;

/**
 * The thumb-to-index gap, as a multiple of the hand's own span.
 *
 * Measured rather than guessed: a full pinch sits near 0.3 and a comfortable
 * wide spread near 1.7. Beyond either end the value clamps, so overshooting
 * holds the extreme instead of falling off the gesture.
 */
const PINCHED = 0.3;
const SPREAD = 1.7;

/**
 * How far the camera should sit, from a clamp's spread.
 *
 * Scale-invariant: the gap is divided by `handSpan`, so the same gesture means
 * the same zoom whether the hand is near the camera or across the room. It was
 * raw image distance before, which made the control depend on where the
 * operator happened to be sitting.
 *
 * Spreading brings the hologram closer, pinching pushes it away — the
 * direction the prototype chose, kept because it matches pulling something
 * towards you.
 */
export function zoomFor(hand: Landmark[]): number | null {
  const thumb = hand[4];
  const index = hand[8];
  const span = handSpan(hand);
  if (!thumb || !index || span === 0) return null;

  const ratio = dist2D(thumb, index) / span;
  const t = (ratio - PINCHED) / (SPREAD - PINCHED);
  const eased = Math.min(1, Math.max(0, t));

  return ZOOM_FAR - eased * (ZOOM_FAR - ZOOM_NEAR);
}

/**
 * A swipe, which is motion rather than a pose.
 *
 * Every other gesture here is a shape the hand holds; this one only exists over
 * time, so it is fed wrist positions and their timestamps and answers when the
 * hand has travelled far enough, fast enough, in one direction.
 *
 * Both axes, since gestures stopped being about Nova's page: horizontal turns
 * a page, vertical moves through what is on it. The thresholds are shared, so
 * a hand does not have to learn two different speeds.
 *
 * Kept in `shared` with the rest for the same reason: it is a pair of
 * thresholds, and thresholds are what needs a test.
 */
export const SWIPE_MIN_DISTANCE = 0.22;
export const SWIPE_MAX_MS = 450;
/** Vertical travel past this fraction of the horizontal makes it a wave, not a swipe. */
export const SWIPE_MAX_DRIFT = 0.6;

export interface WristSample {
  x: number;
  y: number;
  at: number;
}

export type SwipeDirection = 'left' | 'right' | 'up' | 'down';

export function readSwipe(samples: readonly WristSample[]): SwipeDirection | null {
  if (samples.length < 2) return null;

  const last = samples[samples.length - 1]!;
  // The oldest sample still inside the window. A swipe measured over a longer
  // stretch than this is a hand being moved, not a gesture.
  const first = samples.find((sample) => last.at - sample.at <= SWIPE_MAX_MS);
  if (!first || first === last) return null;

  const dx = last.x - first.x;
  const dy = last.y - first.y;

  // Whichever axis the hand actually travelled along. Read as one decision
  // rather than two independent tests, because a diagonal that passed both
  // would fire a page change *and* a scroll from the same wave.
  const horizontal = Math.abs(dx) >= Math.abs(dy);
  const along = horizontal ? dx : dy;
  const across = horizontal ? dy : dx;

  if (Math.abs(along) < SWIPE_MIN_DISTANCE) return null;
  if (Math.abs(across) > Math.abs(along) * SWIPE_MAX_DRIFT) return null;

  // Landmarks are in image coordinates from an unmirrored camera, while the
  // preview is mirrored. Moving the hand to the operator's right decreases x,
  // so the sign is flipped here rather than in every caller.
  if (horizontal) return along < 0 ? 'right' : 'left';

  // y is *not* mirrored — the preview flips horizontally only — so a hand
  // moving up decreases y and means up. Vertical travel is scrolling, and it
  // is read the way a touchpad reads it: the content follows the hand.
  return along < 0 ? 'up' : 'down';
}

/**
 * Where a pointing finger is aiming, in the page's 0..1 coordinates.
 *
 * The index fingertip, mirrored: the camera sees the operator from the front,
 * so their right is the image's left, and a reticle that moved the other way
 * from the hand would be unusable.
 */
export function pointerFor(hand: Landmark[] | null | undefined): { x: number; y: number } | null {
  const tip = hand?.[8];
  if (!tip) return null;
  return { x: Math.min(1, Math.max(0, 1 - tip.x)), y: Math.min(1, Math.max(0, tip.y)) };
}

/** How long a reticle must rest on a neuron before it counts as chosen. */
export const DWELL_MS = 600;
/** How close, in CSS pixels, a reticle must be to a neuron to be on it. */
export const RETICLE_RADIUS_PX = 36;

/**
 * The nearest of a set of screen points within a radius, or -1.
 *
 * `points` is packed `[x0, y0, x1, y1, …]`; a point with a NaN coordinate
 * (behind the camera) is never chosen. Linear, because it runs only when the
 * pointer moves and there are a few hundred points at most.
 */
export function nearestWithin(points: ArrayLike<number>, x: number, y: number, radius: number): number {
  let best = -1;
  let bestD2 = radius * radius;
  for (let i = 0; i + 1 < points.length; i += 2) {
    const dx = points[i]! - x;
    const dy = points[i + 1]! - y;
    const d2 = dx * dx + dy * dy;
    if (d2 <= bestD2) {
      bestD2 = d2;
      best = i / 2;
    }
  }
  return best;
}

export interface Dwell {
  target: number;
  since: number;
  fired: boolean;
}

/**
 * One step of dwell selection.
 *
 * A target fires once, after resting on it for `DWELL_MS`; moving to another
 * restarts the clock, and staying on a fired target does not fire it again —
 * otherwise a hand held still would re-select the same neuron forever.
 */
export function stepDwell(previous: Dwell, target: number, now: number): { dwell: Dwell; fire: number | null; progress: number } {
  if (target < 0) return { dwell: { target: -1, since: now, fired: false }, fire: null, progress: 0 };
  if (target !== previous.target) return { dwell: { target, since: now, fired: false }, fire: null, progress: 0 };
  const progress = Math.min(1, (now - previous.since) / DWELL_MS);
  if (!previous.fired && progress >= 1) return { dwell: { ...previous, fired: true }, fire: target, progress: 1 };
  return { dwell: previous, fire: null, progress: previous.fired ? 1 : progress };
}
