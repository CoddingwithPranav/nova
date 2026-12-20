import { describe, expect, it } from 'vitest';
import type { WorkflowGraph } from '@homelab/shared';
import { deliverablesOf } from './orchestrator.js';

const graph = {
  version: 1,
  nodes: [
    { id: 'scene1', toolId: 'x', inputs: {} },
    { id: 'stitch', toolId: 'x', inputs: {} },
    { id: 'video', toolId: 'x', inputs: {} },
    { id: 'thumb', toolId: 'x', inputs: {} },
    { id: 'review', toolId: 'approval.request', inputs: {} },
  ],
  edges: [
    { id: 'a', source: 'scene1', target: 'stitch' },
    { id: 'b', source: 'stitch', target: 'video' },
    { id: 'c', source: 'video', target: 'review' },
    { id: 'd', source: 'thumb', target: 'review' },
  ],
} as unknown as WorkflowGraph;

describe('deliverablesOf', () => {
  it('takes what the nodes directly upstream of the gate produced, not the pieces before them', () => {
    const outputs = {
      scene1: { video: { artifactId: 'scene-1', type: 'file' } },
      stitch: { file: { artifactId: 'stitched', type: 'file' } },
      video: { file: { artifactId: 'final-video', type: 'file' }, durationSeconds: 32 },
      thumb: { image: { artifactId: 'thumb-1', type: 'file' }, prompt: 'a cloud' },
    };
    const review = graph.nodes.find((node) => node.id === 'review')!;
    expect(deliverablesOf(review, graph, outputs, { title: 'Approve this cartoon', context: 'Puff' })).toEqual([
      'final-video',
      'thumb-1',
    ]);
  });

  it('includes files bound into the gate itself, and never a bare string', () => {
    const review = graph.nodes.find((node) => node.id === 'review')!;
    const input = { files: [{ artifactId: 'bound-1' }, 'looks-like-an-id'], title: 'x' };
    expect(deliverablesOf(review, graph, {}, input)).toEqual(['bound-1']);
  });
});
