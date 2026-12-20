/**
 * Routing an edge around the nodes between its ends — pure geometry.
 *
 * The canvas draws an edge as a bezier from the source's right port to the
 * target's left port. That is right for neighbours, and wrong for the edges
 * these graphs are full of: a content template is a long chain, and the idea
 * node at its head feeds scene four, eight columns on, so its edge ran
 * straight through the seven nodes in between, on top of the chain's own
 * edges. The picture read as one line of nodes with the wiring hidden inside.
 *
 * So an edge whose bezier would cross another node takes a lane instead: out
 * of the source, up or down to the nearest height where nothing stands between
 * the two ends, across, and back into the target. A fan-out (one source,
 * several distant targets) prefers the lane above the chain and a fan-in the
 * lane below, which is what keeps "idea → every scene" and "every scene →
 * stitch" from sharing a lane. Computed from wherever the nodes are now, so a
 * hand-arranged graph is routed as well as a tidied one.
 */

export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RouteOptions {
  /** Clearance kept between a lane and any node. */
  margin?: number;
  /** How far an edge runs straight out of its port before turning. */
  stub?: number;
  /** Which way to look first when a lane above and below cost the same. */
  prefer?: 'above' | 'below';
}

const DEFAULT_MARGIN = 26;
const DEFAULT_STUB = 28;

/**
 * The corner points of a lane route, ports included — or null when the plain
 * bezier already clears every node and should be drawn instead.
 */
export function routeAround(source: Point, target: Point, obstacles: readonly Rect[], options: RouteOptions = {}): Point[] | null {
  const margin = options.margin ?? DEFAULT_MARGIN;
  const stub = options.stub ?? DEFAULT_STUB;
  // A backwards edge is a cycle validateGraph refuses; leave it alone.
  if (target.x - source.x < stub * 2) return null;

  const padded = obstacles.map((rect) => pad(rect, margin));
  if (!bezierHits(source, target, padded)) return null;

  const x1 = source.x + stub;
  const x2 = target.x - stub;

  // Every height worth trying: level with either port, or just clear of the
  // top or bottom of any node standing between them.
  const between = padded.filter((rect) => rect.x < x2 && rect.x + rect.width > x1);
  const candidates = new Set<number>([source.y, target.y]);
  for (const rect of between) {
    candidates.add(rect.y - 1);
    candidates.add(rect.y + rect.height + 1);
  }

  let best: { y: number; cost: number } | null = null;
  for (const y of candidates) {
    if (!horizontalClear(x1, x2, y, padded)) continue;
    if (!verticalClear(x1, source.y, y, padded) || !verticalClear(x2, y, target.y, padded)) continue;
    const up = y < Math.min(source.y, target.y);
    const down = y > Math.max(source.y, target.y);
    // The detour is what it costs; the preferred side wins a tie.
    const side = options.prefer === 'below' ? (up ? 1 : 0) : down ? 1 : 0;
    const cost = Math.abs(y - source.y) + Math.abs(y - target.y) + side;
    if (!best || cost < best.cost) best = { y, cost };
  }

  // Nothing clear between them: over the top of everything in the way.
  const y =
    best?.y ??
    (options.prefer === 'below'
      ? Math.max(...between.map((rect) => rect.y + rect.height), source.y, target.y) + 1
      : Math.min(...between.map((rect) => rect.y), source.y, target.y) - 1);

  return simplify([source, { x: x1, y: source.y }, { x: x1, y }, { x: x2, y }, { x: x2, y: target.y }, target]);
}

/**
 * An SVG path through the route's corners, each rounded by up to `radius` —
 * the same look as the canvas's step edges, so a routed edge does not read as
 * a different kind of edge.
 */
export function roundedPath(points: readonly Point[], radius = 12): string {
  if (points.length === 0) return '';
  const [first, ...rest] = points;
  let path = `M ${first!.x} ${first!.y}`;
  for (let index = 0; index < rest.length; index += 1) {
    const corner = rest[index]!;
    const next = rest[index + 1];
    const previous = index === 0 ? first! : rest[index - 1]!;
    if (!next) {
      path += ` L ${corner.x} ${corner.y}`;
      break;
    }
    const r = Math.min(radius, distance(previous, corner) / 2, distance(corner, next) / 2);
    const before = toward(corner, previous, r);
    const after = toward(corner, next, r);
    path += ` L ${before.x} ${before.y} Q ${corner.x} ${corner.y} ${after.x} ${after.y}`;
  }
  return path;
}

/** Where a label sits on a route: the middle of its longest run. */
export function routeLabelPoint(points: readonly Point[]): Point {
  let best = { length: -1, point: points[0] ?? { x: 0, y: 0 } };
  for (let index = 1; index < points.length; index += 1) {
    const a = points[index - 1]!;
    const b = points[index]!;
    const length = distance(a, b);
    if (length > best.length) best = { length, point: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
  }
  return best.point;
}

/**
 * Whether an edge, drawn as the canvas would draw it — the plain bezier, or
 * the lane `routeAround` picks — crosses any of the obstacles. What a layout
 * test asks of every template edge (CLAUDE.md: no template edge may cross a
 * node); the margin is not applied here, so only a real overlap counts.
 */
export function edgeClears(source: Point, target: Point, obstacles: readonly Rect[], options: RouteOptions = {}): boolean {
  const route = routeAround(source, target, obstacles, options);
  if (!route) return !bezierHits(source, target, obstacles);
  for (let index = 1; index < route.length; index += 1) {
    const a = route[index - 1]!;
    const b = route[index]!;
    const clear = a.y === b.y ? horizontalClear(Math.min(a.x, b.x), Math.max(a.x, b.x), a.y, obstacles) : verticalClear(a.x, a.y, b.y, obstacles);
    if (!clear) return false;
  }
  return true;
}

/**
 * Whether the canvas's own bezier crosses a node. The control points are the
 * ones React Flow uses for a right-to-left pair of ports: half the horizontal
 * distance out of each end.
 */
export function bezierHits(source: Point, target: Point, obstacles: readonly Rect[]): boolean {
  const offset = Math.max(0, (target.x - source.x) * 0.5);
  const c1 = { x: source.x + offset, y: source.y };
  const c2 = { x: target.x - offset, y: target.y };
  const samples = 48;
  // The ends themselves sit on their own nodes' borders; skip a sliver of each.
  for (let step = 2; step < samples - 1; step += 1) {
    const t = step / samples;
    const u = 1 - t;
    const x = u * u * u * source.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * target.x;
    const y = u * u * u * source.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * target.y;
    if (obstacles.some((rect) => inside(rect, x, y))) return true;
  }
  return false;
}

function pad(rect: Rect, by: number): Rect {
  return { x: rect.x - by, y: rect.y - by, width: rect.width + by * 2, height: rect.height + by * 2 };
}

function inside(rect: Rect, x: number, y: number): boolean {
  return x > rect.x && x < rect.x + rect.width && y > rect.y && y < rect.y + rect.height;
}

function horizontalClear(x1: number, x2: number, y: number, obstacles: readonly Rect[]): boolean {
  return !obstacles.some((rect) => y > rect.y && y < rect.y + rect.height && rect.x < x2 && rect.x + rect.width > x1);
}

function verticalClear(x: number, y1: number, y2: number, obstacles: readonly Rect[]): boolean {
  const top = Math.min(y1, y2);
  const bottom = Math.max(y1, y2);
  return !obstacles.some((rect) => x > rect.x && x < rect.x + rect.width && rect.y < bottom && rect.y + rect.height > top);
}

/** Drops corners that do not turn, so a level route is one straight run. */
function simplify(points: Point[]): Point[] {
  const out: Point[] = [];
  for (const point of points) {
    const last = out[out.length - 1];
    if (last && last.x === point.x && last.y === point.y) continue;
    const beforeLast = out[out.length - 2];
    if (last && beforeLast && ((beforeLast.x === last.x && last.x === point.x) || (beforeLast.y === last.y && last.y === point.y))) {
      out[out.length - 1] = point;
      continue;
    }
    out.push(point);
  }
  return out;
}

function distance(a: Point, b: Point): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function toward(from: Point, to: Point, by: number): Point {
  const length = distance(from, to) || 1;
  return { x: from.x + ((to.x - from.x) / length) * by, y: from.y + ((to.y - from.y) / length) * by };
}
