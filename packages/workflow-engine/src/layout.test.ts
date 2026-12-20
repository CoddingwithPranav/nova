import { describe, expect, it } from 'vitest';
import { layoutGraph, LAYOUT } from './layout.js';

const edge = (source: string, target: string) => ({ id: `${source}-${target}`, source, target });

describe('layoutGraph', () => {
  it('puts a chain on one row, left to right', () => {
    const positions = layoutGraph(['a', 'b', 'c'], [edge('a', 'b'), edge('b', 'c')]);
    expect(positions.get('a')!.x).toBeLessThan(positions.get('b')!.x);
    expect(positions.get('b')!.x).toBeLessThan(positions.get('c')!.x);
    expect(new Set([positions.get('a')!.y, positions.get('b')!.y, positions.get('c')!.y]).size).toBe(1);
  });

  it('spreads parallel branches apart vertically', () => {
    // idea → thumb, idea → clip, both → review
    const positions = layoutGraph(
      ['idea', 'thumb', 'clip', 'review'],
      [edge('idea', 'thumb'), edge('idea', 'clip'), edge('thumb', 'review'), edge('clip', 'review')],
    );
    expect(positions.get('thumb')!.x).toBe(positions.get('clip')!.x);
    expect(Math.abs(positions.get('thumb')!.y - positions.get('clip')!.y)).toBeGreaterThanOrEqual(LAYOUT.rowGap);
    // The join sits between its parents, not on one of them.
    const review = positions.get('review')!;
    const ys = [positions.get('thumb')!.y, positions.get('clip')!.y].sort((a, b) => a - b);
    expect(review.y).toBeGreaterThanOrEqual(ys[0]!);
    expect(review.y).toBeLessThanOrEqual(ys[1]!);
  });

  it('places every node at its longest-path depth, so an edge never points backwards', () => {
    // gateway → concept → {music, clip, thumb}; clip+music → video; video+thumb → review → publish
    const edges = [
      edge('gateway', 'concept'),
      edge('concept', 'music'),
      edge('concept', 'clip'),
      edge('concept', 'thumb'),
      edge('clip', 'video'),
      edge('music', 'video'),
      edge('video', 'review'),
      edge('thumb', 'review'),
      edge('review', 'publish'),
    ];
    const ids = ['gateway', 'concept', 'music', 'clip', 'thumb', 'video', 'review', 'publish'];
    const positions = layoutGraph(ids, edges);
    for (const { source, target } of edges) {
      expect(positions.get(target)!.x).toBeGreaterThan(positions.get(source)!.x);
    }
    // The thumbnail, which skips a layer, still sits at its own depth (2), not stretched.
    expect(positions.get('thumb')!.x).toBe(positions.get('music')!.x);
  });

  it('never overlaps two nodes', () => {
    const ids = ['a', 'b1', 'b2', 'b3', 'c1', 'c2', 'd'];
    const edges = [
      edge('a', 'b1'), edge('a', 'b2'), edge('a', 'b3'),
      edge('b1', 'c1'), edge('b2', 'c1'), edge('b3', 'c2'), edge('c1', 'd'), edge('c2', 'd'),
    ];
    const positions = [...layoutGraph(ids, edges).values()];
    for (let i = 0; i < positions.length; i += 1) {
      for (let j = i + 1; j < positions.length; j += 1) {
        const a = positions[i]!;
        const b = positions[j]!;
        const apart = Math.abs(a.x - b.x) >= LAYOUT.columnGap || Math.abs(a.y - b.y) >= LAYOUT.rowGap;
        expect(apart).toBe(true);
      }
    }
  });

  it('drops a rejection or rethink branch below the main line', () => {
    // review → publish (approved), review → rethink (changes)
    const positions = layoutGraph(
      ['idea', 'review', 'publish', 'rethink'],
      [edge('idea', 'review'), { id: 'ok', source: 'review', target: 'publish', when: ['APPROVED'] }, { id: 're', source: 'review', target: 'rethink', when: ['REGENERATE'] }],
    );
    expect(positions.get('rethink')!.y).toBeGreaterThan(positions.get('publish')!.y);
  });

  it('holds the longest chain level and hangs side branches off it', () => {
    // The Sabzi Squad shape: the idea feeds every scene and a thumbnail; the
    // scenes chain through their last frames into the stitch.
    const ids = ['gateway', 'story', 'scene1', 'frame1', 'scene2', 'stitch', 'thumb', 'review', 'yt', 'ig'];
    const edges = [
      edge('gateway', 'story'), edge('story', 'scene1'), edge('story', 'thumb'), edge('story', 'scene2'),
      edge('scene1', 'frame1'), edge('frame1', 'scene2'), edge('scene1', 'stitch'), edge('scene2', 'stitch'),
      edge('stitch', 'review'), edge('thumb', 'review'), edge('review', 'yt'), edge('review', 'ig'),
    ];
    const positions = layoutGraph(ids, edges);
    const spine = ['gateway', 'story', 'scene1', 'frame1', 'scene2', 'stitch', 'review'];
    expect(new Set(spine.map((id) => positions.get(id)!.y))).toEqual(new Set([0]));
    expect(positions.get('thumb')!.y).not.toBe(0);
    // The publisher fan spreads evenly around the review, not hanging off one publisher.
    expect(positions.get('yt')!.y + positions.get('ig')!.y).toBe(0);
  });

  it('keeps a node with no edges on the canvas, after everything else', () => {
    const positions = layoutGraph(['a', 'b', 'lonely'], [edge('a', 'b')]);
    expect(positions.get('lonely')).toBeDefined();
    expect(positions.get('lonely')!.x).toBeGreaterThan(positions.get('b')!.x);
  });
});
