import { describe, expect, it } from 'vitest';
import { bezierHits, roundedPath, routeAround, type Rect } from './routing.js';

/** A tool node on the canvas: 224 wide, about 96 tall. */
const node = (x: number, y = 0): Rect => ({ x, y, width: 224, height: 96 });
const right = (rect: Rect) => ({ x: rect.x + rect.width, y: rect.y + rect.height / 2 });
const left = (rect: Rect) => ({ x: rect.x, y: rect.y + rect.height / 2 });

describe('routeAround', () => {
  it('leaves an edge between neighbours as the plain bezier', () => {
    const a = node(0);
    const b = node(340);
    expect(routeAround(right(a), left(b), [])).toBeNull();
  });

  it('takes a lane around the chain an edge would otherwise run through', () => {
    // idea → scene4 in the Sabzi Squad chain: seven nodes between them, all on one row.
    const chain = [0, 1, 2, 3, 4, 5, 6, 7].map((column) => node(column * 340));
    const [idea, ...rest] = chain;
    const scene4 = rest.at(-1)!;
    const between = rest.slice(0, -1);
    expect(bezierHits(right(idea!), left(scene4), between)).toBe(true);

    const route = routeAround(right(idea!), left(scene4), between)!;
    expect(route).not.toBeNull();
    const lane = route[2]!.y;
    // Above the chain by default: clear of every node's top edge and its margin.
    expect(lane).toBeLessThan(0 - 26);
    expect(route[0]).toEqual(right(idea!));
    expect(route.at(-1)).toEqual(left(scene4));
  });

  it('puts a fan-in in the lane below when asked', () => {
    const between = [1, 2, 3].map((column) => node(column * 340));
    const route = routeAround(right(node(0)), left(node(4 * 340)), between, { prefer: 'below' })!;
    expect(route[2]!.y).toBeGreaterThan(96 + 26);
  });

  it('uses a level lane when one is already free', () => {
    // The target sits lower than the node in the way: go straight across at the target's height.
    const blocker = node(340, 0);
    const route = routeAround(right(node(0)), left(node(680, 200)), [blocker]);
    expect(route === null || route.some((point) => point.y === left(node(680, 200)).y)).toBe(true);
  });
});

describe('roundedPath', () => {
  it('draws a straight line through collinear points and rounds a corner', () => {
    expect(roundedPath([{ x: 0, y: 0 }, { x: 10, y: 0 }])).toBe('M 0 0 L 10 0');
    expect(roundedPath([{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 50, y: 50 }])).toContain('Q 50 0');
  });
});
