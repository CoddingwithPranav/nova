import { describe, expect, it } from 'vitest';
import type { NodeRunStatus, WorkflowGraph } from '@homelab/shared';
import {
  foldRunStatus,
  frameSourceOf,
  withMissingProducers,
  planAdvance,
  readyNodes,
  retryableNodes,
  skippedNodes,
  subgraphFor,
  waitingNodes,
} from './execution.js';

/** Builds a graph from "a->b, a->c" shorthand so the tests read as diagrams. */
function graph(spec: string, toolId = 'echo'): WorkflowGraph {
  const edges = spec
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => part.split('->').map((id) => id.trim()) as [string, string]);

  const ids = [...new Set(edges.flat())];
  return {
    version: 1,
    nodes: ids.map((id) => ({ id, toolId, position: { x: 0, y: 0 }, inputs: {} })),
    edges: edges.map(([source, target]) => ({ id: `${source}-${target}`, source, target })),
  };
}

function states(spec: Record<string, NodeRunStatus>): Record<string, NodeRunStatus> {
  return spec;
}

describe('readyNodes', () => {
  it('starts only the root of a sequential chain', () => {
    const g = graph('a->b, b->c');
    expect(readyNodes(g, {}).map((n) => n.id)).toEqual(['a']);
  });

  it('advances the chain one node at a time', () => {
    const g = graph('a->b, b->c');
    expect(readyNodes(g, states({ a: 'COMPLETED' })).map((n) => n.id)).toEqual(['b']);
    expect(readyNodes(g, states({ a: 'COMPLETED', b: 'COMPLETED' })).map((n) => n.id)).toEqual([
      'c',
    ]);
  });

  it('returns both branches of a fan-out at once', () => {
    const g = graph('a->b, a->c, b->d, c->d');
    expect(readyNodes(g, states({ a: 'COMPLETED' })).map((n) => n.id)).toEqual(['b', 'c']);
  });

  it('holds a merge node until every branch has completed', () => {
    const g = graph('a->b, a->c, b->d, c->d');
    const oneBranch = states({ a: 'COMPLETED', b: 'COMPLETED', c: 'RUNNING' });
    expect(readyNodes(g, oneBranch).map((n) => n.id)).toEqual([]);

    const bothBranches = states({ a: 'COMPLETED', b: 'COMPLETED', c: 'COMPLETED' });
    expect(readyNodes(g, bothBranches).map((n) => n.id)).toEqual(['d']);
  });

  it('does not restart a node that is already running', () => {
    const g = graph('a->b');
    expect(readyNodes(g, states({ a: 'RUNNING' })).map((n) => n.id)).toEqual([]);
  });
});

describe('skippedNodes', () => {
  it('skips everything downstream of a failure', () => {
    const g = graph('a->b, b->c, c->d');
    expect(skippedNodes(g, states({ a: 'COMPLETED', b: 'FAILED' }))).toEqual(['c', 'd']);
  });

  it('leaves an independent branch alone — its work is what a retry reuses', () => {
    // A Flow clip failing must not throw away the music track generating
    // beside it (docs/adr/0022). The run still ends FAILED once `c` settles.
    const g = graph('a->b, a->c');
    expect(skippedNodes(g, states({ a: 'COMPLETED', b: 'FAILED' }))).toEqual([]);
  });

  it('skips a node fed by both a failed branch and a live one', () => {
    // Half its inputs will never exist. Starting it with the other half would
    // be a run that went green having made the wrong thing.
    const g = graph('a->b, a->c, b->d, c->d');
    expect(skippedNodes(g, states({ a: 'COMPLETED', b: 'FAILED', c: 'COMPLETED' }))).toEqual(['d']);
  });

  it('skips nothing while the run is healthy', () => {
    const g = graph('a->b, b->c');
    expect(skippedNodes(g, states({ a: 'COMPLETED' }))).toEqual([]);
  });

  it('skips downstream of a cancellation too', () => {
    const g = graph('a->b, b->c');
    expect(skippedNodes(g, states({ a: 'CANCELLED' }))).toEqual(['b', 'c']);
  });
});

describe('foldRunStatus', () => {
  it('is RUNNING while any node is unsettled', () => {
    const g = graph('a->b');
    expect(foldRunStatus(g, states({ a: 'COMPLETED' }))).toBe('RUNNING');
  });

  it('is COMPLETED when every node completed', () => {
    const g = graph('a->b');
    expect(foldRunStatus(g, states({ a: 'COMPLETED', b: 'COMPLETED' }))).toBe('COMPLETED');
  });

  it('is FAILED when any node failed, even alongside successes', () => {
    const g = graph('a->b, a->c');
    const mixed = states({ a: 'COMPLETED', b: 'COMPLETED', c: 'FAILED' });
    expect(foldRunStatus(g, mixed)).toBe('FAILED');
  });

  it('treats a skipped node as settled', () => {
    const g = graph('a->b, b->c');
    const settled = states({ a: 'COMPLETED', b: 'FAILED', c: 'SKIPPED' });
    expect(foldRunStatus(g, settled)).toBe('FAILED');
  });
});

describe('planAdvance', () => {
  it('starts the root of an untouched run', () => {
    const plan = planAdvance(graph('a->b'), {});
    expect(plan.start.map((n) => n.id)).toEqual(['a']);
    expect(plan.skip).toEqual([]);
    expect(plan.runStatus).toBe('RUNNING');
  });

  it('keeps starting independent branches after a failure, and fails the run once they settle', () => {
    const g = graph('a->b, a->c, b->d');
    const plan = planAdvance(g, states({ a: 'COMPLETED', b: 'FAILED' }));
    expect(plan.start.map((n) => n.id)).toEqual(['c']);
    expect(plan.skip).toEqual(['d']);
    expect(plan.runStatus).toBe('RUNNING');

    const settled = planAdvance(g, states({ a: 'COMPLETED', b: 'FAILED', c: 'COMPLETED', d: 'SKIPPED' }));
    expect(settled.start).toEqual([]);
    expect(settled.runStatus).toBe('FAILED');
  });

  it('still settles a decision on a surviving branch while another has failed', () => {
    // `c` is behind a conditional edge that was not taken; `b`'s failure on
    // the other side must not leave `c` PENDING forever.
    const g: WorkflowGraph = {
      version: 1,
      nodes: ['a', 'b', 'gate', 'c'].map((id) => ({ id, toolId: 'echo', position: { x: 0, y: 0 }, inputs: {} })),
      edges: [
        { id: 'e1', source: 'a', target: 'b' },
        { id: 'e2', source: 'a', target: 'gate' },
        { id: 'e3', source: 'gate', target: 'c', when: ['APPROVED'] },
      ],
    };
    const plan = planAdvance(
      g,
      states({ a: 'COMPLETED', b: 'FAILED', gate: 'COMPLETED' }),
      { gate: { decision: 'REJECTED' } },
    );
    expect(plan.skip).toEqual(['c']);
    expect(plan.runStatus).toBe('FAILED');
  });

  it('is idempotent — replaying it after the plan was applied produces nothing', () => {
    const g = graph('a->b');
    const first = planAdvance(g, {});
    expect(first.start.map((n) => n.id)).toEqual(['a']);

    const applied = states({ a: 'QUEUED' });
    expect(planAdvance(g, applied).start).toEqual([]);
  });

  it('completes a run whose every node succeeded', () => {
    const plan = planAdvance(graph('a->b'), states({ a: 'COMPLETED', b: 'COMPLETED' }));
    expect(plan.start).toEqual([]);
    expect(plan.runStatus).toBe('COMPLETED');
  });
});

describe('subgraphFor', () => {
  it('keeps the node and its ancestors, dropping siblings and descendants', () => {
    const g = graph('a->b, a->c, b->d, c->d, d->e');
    const sub = subgraphFor(g, 'b');
    expect(sub.nodes.map((n) => n.id).sort()).toEqual(['a', 'b']);
    expect(sub.edges.map((e) => e.id)).toEqual(['a-b']);
  });

  it('returns an empty graph for an unknown node', () => {
    expect(subgraphFor(graph('a->b'), 'zzz').nodes).toEqual([]);
  });
});

describe('approval gates', () => {
  // a → gate → c, plus an independent branch b so "doomed" behaviour is visible.
  const chain = graph('a->gate, gate->c');
  const gated: WorkflowGraph = {
    ...chain,
    nodes: [...chain.nodes, { id: 'b', toolId: 'echo', position: { x: 0, y: 0 }, inputs: {} }],
  };

  it('does not start a node that is already waiting', () => {
    // WAITING is excluded by not being PENDING. Starting it twice would create
    // a second approval request for the same gate. The independent branch `b`
    // still starts, which is the point of parking rather than pausing the run.
    const plan = planAdvance(gated, { a: 'COMPLETED', gate: 'WAITING' });
    expect(plan.start.map((n) => n.id)).toEqual(['b']);
  });

  it('does not start what comes after a gate until it is decided', () => {
    const plan = planAdvance(gated, { a: 'COMPLETED', gate: 'WAITING' });
    expect(plan.start.map((n) => n.id)).not.toContain('c');
  });

  it('keeps the run RUNNING while it waits', () => {
    // The run genuinely has not finished. `waitingNodes` is what tells an
    // operator the delay is on them.
    expect(planAdvance(gated, { a: 'COMPLETED', gate: 'WAITING' }).runStatus).toBe('RUNNING');
  });

  it('names the nodes a person has to act on', () => {
    expect(waitingNodes(gated, { a: 'COMPLETED', gate: 'WAITING' })).toEqual(['gate']);
    expect(waitingNodes(gated, { a: 'COMPLETED' })).toEqual([]);
  });

  it('resumes the node once the decision puts it back to PENDING', () => {
    // The API writes the outcome into the node's input and sets it PENDING;
    // from here it is an ordinary ready node.
    const plan = planAdvance(gated, { a: 'COMPLETED', gate: 'PENDING' });
    expect(plan.start.map((n) => n.id)).toContain('gate');
  });

  it('carries on past an approved gate', () => {
    const plan = planAdvance(gated, { a: 'COMPLETED', gate: 'COMPLETED', b: 'COMPLETED' });
    expect(plan.start.map((n) => n.id)).toEqual(['c']);
  });

  it('stops the gated branch when the gate fails, and lets the independent one run', () => {
    // A failed gate (a timeout with `onTimeout: fail`) is a failed node, so
    // everything behind it is collateral — and `b`, which never depended on
    // it, still runs.
    const plan = planAdvance(gated, { a: 'COMPLETED', gate: 'FAILED' });
    expect(plan.start.map((n) => n.id)).toEqual(['b']);
    expect(plan.skip).toEqual(['c']);
    expect(plan.runStatus).toBe('RUNNING');
  });

  it('skips a gate downstream of a failure, and keeps one on an independent branch', () => {
    // An approval behind the failed node is a decision nobody can act on; an
    // approval on its own branch is still a decision worth making — its
    // output is what a retry of the failed side will reuse.
    const g: WorkflowGraph = {
      version: 1,
      nodes: ['a', 'b', 'gateB', 'gateOther'].map((id) => ({ id, toolId: 'echo', position: { x: 0, y: 0 }, inputs: {} })),
      edges: [
        { id: 'e1', source: 'a', target: 'b' },
        { id: 'e2', source: 'b', target: 'gateB' },
        { id: 'e3', source: 'a', target: 'gateOther' },
      ],
    };
    const plan = planAdvance(g, { a: 'COMPLETED', b: 'FAILED', gateB: 'WAITING', gateOther: 'WAITING' });
    expect(plan.skip).toEqual(['gateB']);
    expect(plan.runStatus).toBe('RUNNING');
  });

  it('is idempotent while parked, so a duplicate advance changes nothing', () => {
    const states = { a: 'COMPLETED' as const, gate: 'WAITING' as const };
    expect(planAdvance(gated, states)).toEqual(planAdvance(gated, states));
  });
});

describe('conditional edges', () => {
  /**
   * The approval shape from the brief:
   *
   *   review ──┬── approved ──→ publish
   *            └── regenerate ─→ generate
   */
  const graph: WorkflowGraph = {
    version: 1,
    nodes: [
      { id: 'review', toolId: 'approval.request', position: { x: 0, y: 0 }, inputs: {} },
      { id: 'publish', toolId: 'youtube.publish', position: { x: 1, y: 0 }, inputs: {} },
      { id: 'generate', toolId: 'kaggle.video', position: { x: 1, y: 1 }, inputs: {} },
    ],
    edges: [
      { id: 'e1', source: 'review', target: 'publish', when: ['APPROVED'] },
      { id: 'e2', source: 'review', target: 'generate', when: ['REGENERATE', 'CHANGES_REQUESTED'] },
    ],
  };

  it('takes the approved branch and skips the other', () => {
    const plan = planAdvance(
      graph,
      { review: 'COMPLETED', publish: 'PENDING', generate: 'PENDING' },
      { review: { decision: 'APPROVED' } },
    );

    expect(plan.start.map((node) => node.id)).toEqual(['publish']);
    expect(plan.skip).toEqual(['generate']);
  });

  it('takes the regenerate branch instead', () => {
    const plan = planAdvance(
      graph,
      { review: 'COMPLETED', publish: 'PENDING', generate: 'PENDING' },
      { review: { decision: 'REGENERATE' } },
    );

    expect(plan.start.map((node) => node.id)).toEqual(['generate']);
    expect(plan.skip).toEqual(['publish']);
  });

  it('matches any value the edge lists', () => {
    const plan = planAdvance(
      graph,
      { review: 'COMPLETED', publish: 'PENDING', generate: 'PENDING' },
      { review: { decision: 'CHANGES_REQUESTED' } },
    );
    expect(plan.start.map((node) => node.id)).toEqual(['generate']);
  });

  it('completes the run when a rejection ends every branch', () => {
    // A rejection is a decision, not a fault: both branches are dead, so the
    // run settles COMPLETED. Failing it would report a broken automation for a
    // human choosing "no".
    const plan = planAdvance(
      graph,
      { review: 'COMPLETED', publish: 'PENDING', generate: 'PENDING' },
      { review: { decision: 'REJECTED' } },
    );

    expect(plan.start).toEqual([]);
    expect(plan.skip.sort()).toEqual(['generate', 'publish']);
    expect(plan.runStatus).toBe('COMPLETED');
  });

  it('starts nothing while the decision is still pending', () => {
    const plan = planAdvance(
      graph,
      { review: 'WAITING', publish: 'PENDING', generate: 'PENDING' },
      {},
    );

    expect(plan.start).toEqual([]);
    // Nothing is skipped either: an undecided branch is not a dead one, and
    // skipping here would throw away the branch the reviewer is about to pick.
    expect(plan.skip).toEqual([]);
    expect(plan.runStatus).toBe('RUNNING');
  });

  it('takes no branch when the source produced no decision at all', () => {
    // A branch is taken because something chose it, never by default —
    // otherwise a node whose output lacks `decision` would publish.
    const plan = planAdvance(
      graph,
      { review: 'COMPLETED', publish: 'PENDING', generate: 'PENDING' },
      { review: { text: 'no decision here' } },
    );

    expect(plan.start).toEqual([]);
    expect(plan.skip.sort()).toEqual(['generate', 'publish']);
  });

  it('skips transitively, so a whole dead branch settles', () => {
    const chain: WorkflowGraph = {
      version: 1,
      nodes: [
        { id: 'review', toolId: 'approval.request', position: { x: 0, y: 0 }, inputs: {} },
        { id: 'publish', toolId: 'youtube.publish', position: { x: 1, y: 0 }, inputs: {} },
        { id: 'notify', toolId: 'email.smtp', position: { x: 2, y: 0 }, inputs: {} },
      ],
      edges: [
        { id: 'e1', source: 'review', target: 'publish', when: ['APPROVED'] },
        // Unconditional, but its only source is on the dead branch.
        { id: 'e2', source: 'publish', target: 'notify' },
      ],
    };

    const plan = planAdvance(
      chain,
      { review: 'COMPLETED', publish: 'PENDING', notify: 'PENDING' },
      { review: { decision: 'REJECTED' } },
    );

    expect(plan.skip.sort()).toEqual(['notify', 'publish']);
    expect(plan.runStatus).toBe('COMPLETED');
  });

  it('leaves an unconditional graph behaving exactly as before', () => {
    // The compatibility guarantee: every saved graph predates `when`.
    const plain: WorkflowGraph = {
      version: 1,
      nodes: [
        { id: 'a', toolId: 'echo', position: { x: 0, y: 0 }, inputs: {} },
        { id: 'b', toolId: 'echo', position: { x: 1, y: 0 }, inputs: {} },
      ],
      edges: [{ id: 'e1', source: 'a', target: 'b' }],
    };

    const plan = planAdvance(plain, { a: 'COMPLETED', b: 'PENDING' });
    expect(plan.start.map((node) => node.id)).toEqual(['b']);
    expect(plan.skip).toEqual([]);
  });

  it('still runs a node that has one live route among several', () => {
    // A merge point: reachable if *any* way in is live.
    const merge: WorkflowGraph = {
      version: 1,
      nodes: [
        { id: 'review', toolId: 'approval.request', position: { x: 0, y: 0 }, inputs: {} },
        { id: 'other', toolId: 'echo', position: { x: 0, y: 1 }, inputs: {} },
        { id: 'log', toolId: 'logger', position: { x: 1, y: 0 }, inputs: {} },
      ],
      edges: [
        { id: 'e1', source: 'review', target: 'log', when: ['APPROVED'] },
        { id: 'e2', source: 'other', target: 'log' },
      ],
    };

    const plan = planAdvance(
      merge,
      { review: 'COMPLETED', other: 'COMPLETED', log: 'PENDING' },
      { review: { decision: 'REJECTED' } },
    );

    expect(plan.start.map((node) => node.id)).toEqual(['log']);
  });
});

describe('retryableNodes', () => {
  it('resets the failed node and everything skipped because of it, keeping completed work', () => {
    const g = graph('a->b, a->c, b->d, d->e');
    expect(
      retryableNodes(g, states({ a: 'COMPLETED', b: 'FAILED', c: 'COMPLETED', d: 'SKIPPED', e: 'SKIPPED' })),
    ).toEqual(['b', 'd', 'e']);
  });

  it('leaves a branch that was merely not taken alone', () => {
    const g = graph('a->b, a->c');
    expect(retryableNodes(g, states({ a: 'COMPLETED', b: 'FAILED', c: 'SKIPPED' }))).toEqual(['b']);
  });

  it('includes a cancelled node, and is empty for a healthy run', () => {
    const g = graph('a->b');
    expect(retryableNodes(g, states({ a: 'CANCELLED', b: 'SKIPPED' }))).toEqual(['a', 'b']);
    expect(retryableNodes(g, states({ a: 'COMPLETED', b: 'COMPLETED' }))).toEqual([]);
  });
});

describe('frameSourceOf', () => {
  const graph: WorkflowGraph = {
    version: 1,
    nodes: [
      { id: 'story', toolId: 'idea.generate', inputs: {}, position: { x: 0, y: 0 } },
      { id: 'scene3', toolId: 'apiwrapper.flow.image-to-video', inputs: { image: { kind: 'binding', fromNode: 'frame2', path: 'file' } }, position: { x: 0, y: 0 } },
      {
        id: 'frame3',
        toolId: 'ffmpeg',
        inputs: { files: { kind: 'list', items: [{ kind: 'binding', fromNode: 'scene3', path: 'video' }] } },
        position: { x: 0, y: 0 },
      },
      { id: 'scene4', toolId: 'apiwrapper.flow.image-to-video', inputs: { image: { kind: 'binding', fromNode: 'frame3', path: 'file' }, prompt: { kind: 'binding', fromNode: 'story', path: 'scenes.3.prompt' } }, position: { x: 0, y: 0 } },
      { id: 'upload', toolId: 'ffmpeg', inputs: { files: { kind: 'list', items: [{ kind: 'literal', value: 'abc' }] } }, position: { x: 0, y: 0 } },
      { id: 'fromUpload', toolId: 'apiwrapper.flow.image-to-video', inputs: { image: { kind: 'binding', fromNode: 'upload', path: 'file' } }, position: { x: 0, y: 0 } },
    ],
    edges: [],
  };
  const isGenerator = (toolId: string) => toolId.startsWith('apiwrapper.');

  it('walks the image back through the frame extraction to the scene that rendered it', () => {
    expect(frameSourceOf(graph, 'scene4', isGenerator)).toEqual(['scene3', 'frame3', 'scene4']);
  });
  it('is null for a node with no bound image, or an image that was uploaded rather than generated', () => {
    expect(frameSourceOf(graph, 'story', isGenerator)).toBeNull();
    expect(frameSourceOf(graph, 'fromUpload', isGenerator)).toBeNull();
  });
});

describe('withMissingProducers', () => {
  const edge = (source: string, target: string) => ({ id: `${source}-${target}`, source, target });
  const graph: WorkflowGraph = {
    version: 1,
    nodes: ['story', 'scene1', 'frame1', 'scene2', 'thumb', 'stitch'].map((id) => ({ id, toolId: 't', inputs: {}, position: { x: 0, y: 0 } })),
    edges: [edge('story', 'scene1'), edge('scene1', 'frame1'), edge('frame1', 'scene2'), edge('story', 'thumb'), edge('scene1', 'stitch'), edge('scene2', 'stitch')],
  };
  it('re-runs a producer whose file is gone and everything built on it, and nothing else', () => {
    expect(withMissingProducers(graph, ['scene2', 'stitch'], new Set(['scene1']))).toEqual(['scene1', 'frame1', 'scene2', 'stitch']);
  });
  it('leaves the set alone when nothing is missing', () => {
    expect(withMissingProducers(graph, ['scene2', 'stitch'], new Set())).toEqual(['scene2', 'stitch']);
  });
});
