import type { NodeRunDto, WorkflowRunDto } from '@homelab/shared';

import { failureOf, nodeName, retrySummary } from './runs';

const node = (over: Partial<NodeRunDto>): NodeRunDto =>
  ({ id: 'n', workflowRunId: 'r', nodeId: 'a', toolId: 'apiwrapper.flow.text-to-video', status: 'COMPLETED', error: null, ...over }) as NodeRunDto;

describe('what a failed run card says', () => {
  it('names each failed node once and gives the first line of the error', () => {
    const run = {
      error: null,
      nodeRuns: [
        node({ nodeId: 'scene1', status: 'FAILED', error: '\nFlow text to video failed (account x): unusual activity\nstack…' }),
        node({ nodeId: 'scene2', status: 'FAILED', error: 'second' }),
        node({ nodeId: 'idea', toolId: 'ideas.next', status: 'COMPLETED' }),
      ],
      graph: { nodes: [{ id: 'scene1', label: 'Scene 1' }], edges: [] },
    } as unknown as WorkflowRunDto;
    expect(failureOf(run)).toEqual({
      nodes: ['Scene 1', 'Apiwrapper flow text to video'],
      reason: 'Flow text to video failed (account x): unusual activity',
    });
  });

  it("falls back to the run's own error when no node carries one", () => {
    expect(failureOf({ error: 'The graph is invalid', nodeRuns: [], graph: undefined })).toEqual({ nodes: [], reason: 'The graph is invalid' });
  });

  it('names a node by its tool when the list has no graph', () => {
    expect(nodeName({ nodeId: 'x', toolId: 'youtube.publish' })).toBe('Youtube publish');
  });
});

describe('the retry-all report', () => {
  it('says how many went, and why the rest did not', () => {
    expect(retrySummary([{ ok: true, name: 'A' }, { ok: true, name: 'B' }])).toBe('2 retried.');
    expect(retrySummary([{ ok: true, name: 'A' }, { ok: false, name: 'B', error: 'not failed' }])).toBe('1 retried, 1 could not be: B (not failed)');
  });
});
