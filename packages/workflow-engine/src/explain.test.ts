import { describe, expect, it } from 'vitest';
import type { WorkflowGraph } from '@homelab/shared';
import { explainProblems } from './explain.js';
import { validateGraph, type ToolShape } from './graph.js';

const tools = new Map<string, ToolShape>([
  [
    'weather.current',
    {
      id: 'weather.current',
      inputSchema: { type: 'object', properties: { place: { type: 'string' } } },
      outputSchema: {
        type: 'object',
        properties: {
          location: { type: 'object', properties: { name: { type: 'string' }, timezone: { type: 'string' } } },
          current: { type: 'object', properties: { temperature: { type: 'number' } } },
        },
      },
    },
  ],
  [
    'tts.kokoro',
    {
      id: 'tts.kokoro',
      inputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string' }, voice: { type: 'string' } } },
      outputSchema: { type: 'object', properties: { artifactId: { type: 'string' } } },
    },
  ],
]);

function graph(nodes: WorkflowGraph['nodes'], edges: WorkflowGraph['edges'] = []): WorkflowGraph {
  return { version: 1, nodes, edges } as WorkflowGraph;
}
const at = { x: 0, y: 0 };

describe('explainProblems', () => {
  it('lists the output fields that exist when a binding names one that does not', () => {
    const plan = graph(
      [
        { id: 'w', toolId: 'weather.current', inputs: {}, position: at },
        { id: 's', toolId: 'tts.kokoro', inputs: { text: { kind: 'binding', fromNode: 'w', path: 'summary' } }, position: at },
      ] as WorkflowGraph['nodes'],
      [{ id: 'e', source: 'w', target: 's' }] as WorkflowGraph['edges'],
    );
    const [problem] = explainProblems(plan, validateGraph(plan, tools), tools);
    expect(problem!.fix).toContain('location.name');
    expect(problem!.fix).toContain('current.temperature');
  });

  it('names the missing edge for a binding from a node that does not run first', () => {
    const plan = graph([
      { id: 'w', toolId: 'weather.current', inputs: {}, position: at },
      { id: 's', toolId: 'tts.kokoro', inputs: { text: { kind: 'binding', fromNode: 'w', path: 'location.name' } }, position: at },
    ] as WorkflowGraph['nodes']);
    const explained = explainProblems(plan, validateGraph(plan, tools), tools);
    expect(explained.find((entry) => entry.fix?.includes('edge'))!.fix).toBe('Add the edge {"source":"w","target":"s"}.');
  });

  it('says what a tool takes when given an input it does not', () => {
    const plan = graph([{ id: 's', toolId: 'tts.kokoro', inputs: { text: { kind: 'literal', value: 'hi' }, speed: { kind: 'literal', value: 2 } }, position: at }] as WorkflowGraph['nodes']);
    const [problem] = explainProblems(plan, validateGraph(plan, tools), tools);
    expect(problem!.fix).toBe('Remove "speed". tts.kokoro takes: text, voice.');
  });

  it('sends an invented tool id back to find_tools', () => {
    const plan = graph([{ id: 'x', toolId: 'weather.forecast', inputs: {}, position: at }] as WorkflowGraph['nodes']);
    const [problem] = explainProblems(plan, validateGraph(plan, tools), tools);
    expect(problem!.fix).toMatch(/find_tools/);
  });
});
