import { describe, expect, it } from 'vitest';
import type { WorkflowGraph } from '@homelab/shared';
import {
  hasOutputPath,
  indexGraph,
  topologicalOrder,
  validateGraph,
  type ToolShape,
} from './graph.js';

const weather: ToolShape = {
  id: 'weather.current',
  inputSchema: {
    type: 'object',
    properties: { location: { type: 'string' }, units: { type: 'string' } },
    required: ['location'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      temperature: { type: 'number' },
      location: { type: 'object', properties: { name: { type: 'string' } } },
    },
  },
};

const logger: ToolShape = {
  id: 'logger',
  inputSchema: { type: 'object', properties: { data: {} }, required: [] },
  outputSchema: { type: 'object', properties: { data: {} } },
};

const tools = new Map<string, ToolShape>([
  [weather.id, weather],
  [logger.id, logger],
]);

function node(id: string, toolId: string, inputs: WorkflowGraph['nodes'][number]['inputs'] = {}) {
  return { id, toolId, position: { x: 0, y: 0 }, inputs };
}

describe('topologicalOrder', () => {
  it('orders a chain', () => {
    const g: WorkflowGraph = {
      version: 1,
      nodes: [node('c', 'logger'), node('a', 'logger'), node('b', 'logger')],
      edges: [
        { id: '1', source: 'a', target: 'b' },
        { id: '2', source: 'b', target: 'c' },
      ],
    };
    const result = topologicalOrder(indexGraph(g));
    expect(result).toEqual({ ok: true, order: ['a', 'b', 'c'] });
  });

  it('reports the members of a cycle', () => {
    const g: WorkflowGraph = {
      version: 1,
      nodes: [node('a', 'logger'), node('b', 'logger')],
      edges: [
        { id: '1', source: 'a', target: 'b' },
        { id: '2', source: 'b', target: 'a' },
      ],
    };
    const result = topologicalOrder(indexGraph(g));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.cycle.sort()).toEqual(['a', 'b']);
  });
});

describe('validateGraph', () => {
  it('accepts a well-formed graph', () => {
    const g: WorkflowGraph = {
      version: 1,
      nodes: [
        node('w', 'weather.current', { location: { kind: 'literal', value: 'Berlin' } }),
        node('l', 'logger', { data: { kind: 'binding', fromNode: 'w', path: 'temperature' } }),
      ],
      edges: [{ id: '1', source: 'w', target: 'l' }],
    };
    expect(validateGraph(g, tools)).toEqual([]);
  });

  it('rejects an unknown tool', () => {
    const g: WorkflowGraph = { version: 1, nodes: [node('x', 'nope')], edges: [] };
    expect(validateGraph(g, tools)[0]?.message).toContain('Unknown tool');
  });

  it('rejects a missing required input', () => {
    const g: WorkflowGraph = { version: 1, nodes: [node('w', 'weather.current')], edges: [] };
    const problems = validateGraph(g, tools);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ nodeId: 'w', field: 'location' });
  });

  it('rejects a binding to a node that does not run first', () => {
    const g: WorkflowGraph = {
      version: 1,
      nodes: [
        node('w', 'weather.current', { location: { kind: 'literal', value: 'Berlin' } }),
        node('l', 'logger', { data: { kind: 'binding', fromNode: 'w', path: 'temperature' } }),
      ],
      // No edge: 'l' does not depend on 'w', so the value may not exist yet.
      edges: [],
    };
    expect(validateGraph(g, tools)[0]?.message).toContain('does not run before this node');
  });

  it('rejects a binding to a path the source tool does not produce', () => {
    const g: WorkflowGraph = {
      version: 1,
      nodes: [
        node('w', 'weather.current', { location: { kind: 'literal', value: 'Berlin' } }),
        node('l', 'logger', { data: { kind: 'binding', fromNode: 'w', path: 'humidity' } }),
      ],
      edges: [{ id: '1', source: 'w', target: 'l' }],
    };
    expect(validateGraph(g, tools)[0]?.message).toContain("not part of weather.current's output");
  });

  it('rejects an input the tool does not declare', () => {
    const g: WorkflowGraph = {
      version: 1,
      nodes: [
        node('w', 'weather.current', {
          location: { kind: 'literal', value: 'Berlin' },
          nonsense: { kind: 'literal', value: 1 },
        }),
      ],
      edges: [],
    };
    expect(validateGraph(g, tools)[0]?.message).toContain('not an input of');
  });

  it('rejects a disabled tool', () => {
    const disabled = new Map(tools).set('logger', { ...logger, enabled: false });
    const g: WorkflowGraph = { version: 1, nodes: [node('l', 'logger')], edges: [] };
    expect(validateGraph(g, disabled)[0]?.message).toContain('is disabled');
  });

  it('reports a cycle instead of cascading binding errors', () => {
    const g: WorkflowGraph = {
      version: 1,
      nodes: [node('a', 'logger'), node('b', 'logger')],
      edges: [
        { id: '1', source: 'a', target: 'b' },
        { id: '2', source: 'b', target: 'a' },
      ],
    };
    const problems = validateGraph(g, tools);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.message).toContain('cycle');
  });
});

describe('hasOutputPath', () => {
  it('finds a nested path', () => {
    expect(hasOutputPath(weather.outputSchema, 'location.name')).toBe(true);
  });

  it('rejects an absent path', () => {
    expect(hasOutputPath(weather.outputSchema, 'location.country')).toBe(false);
  });

  it('accepts any path under an opaque value rather than guessing', () => {
    expect(hasOutputPath(logger.outputSchema, 'data.whatever.deep')).toBe(true);
  });
});

describe('validateGraph — credentials', () => {
  /**
   * A tool whose `apiKey` input is a credential reference. The declaration is
   * the `x-ui` annotation on the field, which is what `credentialFieldsOf`
   * reads — so the engine discovers the requirement from the JSON Schema alone
   * and still knows nothing about any particular tool.
   */
  const aiTool = {
    id: 'ai.summarize',
    enabled: true,
    inputSchema: {
      type: 'object',
      properties: {
        apiKey: { type: 'string', 'x-ui': { control: 'credential', credentialType: 'groq' } },
        text: { type: 'string' },
      },
      required: ['apiKey', 'text'],
    },
    outputSchema: { type: 'object', properties: { summary: { type: 'string' } } },
  };

  const tools = new Map([['ai.summarize', aiTool]]);

  function graphWith(apiKey: unknown) {
    return {
      version: 1 as const,
      nodes: [
        {
          id: 'a',
          toolId: 'ai.summarize',
          position: { x: 0, y: 0 },
          inputs: {
            text: { kind: 'literal' as const, value: 'hello' },
            ...(apiKey === undefined ? {} : { apiKey: apiKey as never }),
          },
        },
      ],
      edges: [],
    };
  }

  const vault = new Map([
    ['cred_groq', { type: 'groq', name: 'My Groq key' }],
    ['cred_smtp', { type: 'smtp', name: 'Home mailbox' }],
  ]);

  it('accepts a credential of the right type', () => {
    const problems = validateGraph(graphWith({ kind: 'literal', value: 'cred_groq' }), tools, {
      credentials: vault,
    });
    expect(problems).toEqual([]);
  });

  it('reports a credential that has been deleted since the workflow was saved', () => {
    const problems = validateGraph(graphWith({ kind: 'literal', value: 'cred_gone' }), tools, {
      credentials: vault,
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ nodeId: 'a', field: 'apiKey' });
    // The message has to say where to fix it: this is the text the operator
    // reads in a red node, and "invalid credential" would strand them.
    expect(problems[0]?.message).toMatch(/Settings/);
  });

  it('reports a credential of the wrong type, and names both', () => {
    const problems = validateGraph(graphWith({ kind: 'literal', value: 'cred_smtp' }), tools, {
      credentials: vault,
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]?.message).toContain('groq');
    expect(problems[0]?.message).toContain('smtp');
  });

  it('refuses a credential supplied by a binding', () => {
    // A credential id arriving from an upstream output would let a running
    // workflow pick which secret to use — a privilege escalation shape.
    const graph = {
      version: 1 as const,
      nodes: [
        {
          id: 'a',
          toolId: 'ai.summarize',
          position: { x: 0, y: 0 },
          inputs: {
            text: { kind: 'literal' as const, value: 'hi' },
            apiKey: { kind: 'binding' as const, fromNode: 'b', path: 'secret' },
          },
        },
      ],
      edges: [],
    };

    const problems = validateGraph(graph, tools, { credentials: vault });
    expect(problems.some((p) => /not a value from another node/.test(p.message))).toBe(true);
  });

  it('reports an unset required credential exactly once', () => {
    // Two rules can see this field. Reporting it twice would show one mistake
    // as two problems on one input.
    const problems = validateGraph(graphWith(undefined), tools, { credentials: vault });
    expect(problems.filter((p) => p.field === 'apiKey')).toHaveLength(1);
  });

  it('checks nothing when the caller supplies no credential map', () => {
    // The engine must stay usable without a vault, and a caller that cannot
    // enumerate credentials must not get invented problems.
    expect(validateGraph(graphWith({ kind: 'literal', value: 'cred_gone' }), tools)).toEqual([]);
  });

  it('ignores tools that declare no credential at all', () => {
    const plain = new Map([
      [
        'echo',
        {
          id: 'echo',
          enabled: true,
          inputSchema: { type: 'object', properties: { message: { type: 'string' } } },
          outputSchema: { type: 'object', properties: { message: { type: 'string' } } },
        },
      ],
    ]);
    const graph = {
      version: 1 as const,
      nodes: [
        {
          id: 'a',
          toolId: 'echo',
          position: { x: 0, y: 0 },
          inputs: { message: { kind: 'literal' as const, value: 'hi' } },
        },
      ],
      edges: [],
    };
    expect(validateGraph(graph, plain, { credentials: vault })).toEqual([]);
  });
});

describe('validateGraph — triggers', () => {
  const webhookTrigger = {
    id: 'trigger.webhook',
    enabled: true,
    inputSchema: { type: 'object', properties: { payload: {} } },
    outputSchema: { type: 'object', properties: { body: {}, headers: {} } },
    trigger: { kind: 'WEBHOOK', mustBeRoot: true },
  };
  const plainTool = {
    id: 'echo',
    enabled: true,
    inputSchema: { type: 'object', properties: { message: { type: 'string' } } },
    outputSchema: { type: 'object', properties: { message: { type: 'string' } } },
  };
  const tools = new Map([
    ['trigger.webhook', webhookTrigger],
    ['echo', plainTool],
  ]);

  const node = (id: string, toolId: string, inputs = {}) => ({
    id,
    toolId,
    position: { x: 0, y: 0 },
    inputs,
  });

  it('accepts a trigger at the root with work downstream', () => {
    const graph = {
      version: 1 as const,
      nodes: [
        node('t', 'trigger.webhook'),
        node('e', 'echo', { message: { kind: 'literal' as const, value: 'hi' } }),
      ],
      edges: [{ id: 'e1', source: 't', target: 'e' }],
    };
    expect(validateGraph(graph, tools)).toEqual([]);
  });

  it('refuses a trigger with something upstream of it', () => {
    // A node running before the thing that starts the run is a contradiction,
    // not an unusual graph.
    const graph = {
      version: 1 as const,
      nodes: [
        node('e', 'echo', { message: { kind: 'literal' as const, value: 'hi' } }),
        node('t', 'trigger.webhook'),
      ],
      edges: [{ id: 'e1', source: 'e', target: 't' }],
    };

    const problems = validateGraph(graph, tools);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ nodeId: 't' });
    expect(problems[0]?.message).toMatch(/nothing can run before it/);
  });

  it('refuses two triggers of the same kind, flagging both', () => {
    // One webhook URL feeds one node; two would be ambiguous. Flagging both
    // is deliberate — the operator chooses which to keep.
    const graph = {
      version: 1 as const,
      nodes: [node('t1', 'trigger.webhook'), node('t2', 'trigger.webhook')],
      edges: [],
    };

    const problems = validateGraph(graph, tools);
    expect(problems).toHaveLength(2);
    expect(problems.map((p) => p.nodeId).sort()).toEqual(['t1', 't2']);
    expect(problems[0]?.message).toMatch(/keep one and delete the rest/);
  });

  it('leaves graphs with no trigger alone', () => {
    const graph = {
      version: 1 as const,
      nodes: [node('e', 'echo', { message: { kind: 'literal' as const, value: 'hi' } })],
      edges: [],
    };
    expect(validateGraph(graph, tools)).toEqual([]);
  });

  it('allows a trigger whose tool does not require being a root', () => {
    const optional = new Map([
      [
        'trigger.manual',
        { ...webhookTrigger, id: 'trigger.manual', trigger: { kind: 'MANUAL', mustBeRoot: false } },
      ],
      ['echo', plainTool],
    ]);
    const graph = {
      version: 1 as const,
      nodes: [
        node('e', 'echo', { message: { kind: 'literal' as const, value: 'hi' } }),
        node('t', 'trigger.manual'),
      ],
      edges: [{ id: 'e1', source: 'e', target: 't' }],
    };
    expect(validateGraph(graph, optional)).toEqual([]);
  });
});

describe('validating a list binding', () => {
  const tools = new Map<string, ToolShape>([
    [
      'source',
      {
        id: 'source',
        inputSchema: { type: 'object', properties: {} },
        outputSchema: { type: 'object', properties: { file: { type: 'object' } } },
      },
    ],
    [
      'ffmpeg',
      {
        id: 'ffmpeg',
        inputSchema: { type: 'object', properties: { files: { type: 'array' } } },
        outputSchema: { type: 'object', properties: { file: { type: 'object' } } },
      },
    ],
  ]);

  const build = (items: unknown[]): WorkflowGraph => ({
    version: 1,
    nodes: [
      { id: 'a', toolId: 'source', position: { x: 0, y: 0 }, inputs: {} },
      { id: 'b', toolId: 'source', position: { x: 0, y: 0 }, inputs: {} },
      {
        id: 'merge',
        toolId: 'ffmpeg',
        position: { x: 0, y: 0 },
        inputs: { files: { kind: 'list', items } as never },
      },
    ],
    edges: [
      { id: 'e1', source: 'a', target: 'merge' },
      { id: 'e2', source: 'b', target: 'merge' },
    ],
  });

  it('accepts a list of valid references', () => {
    const graph = build([
      { kind: 'binding', fromNode: 'a', path: 'file' },
      { kind: 'binding', fromNode: 'b', path: 'file' },
    ]);
    expect(validateGraph(graph, tools)).toEqual([]);
  });

  it('checks every item, not just the first', () => {
    // Letting a reference skip validation because it sits inside an array is
    // how a graph passes a save and fails halfway through a run.
    const problems = validateGraph(
      build([
        { kind: 'binding', fromNode: 'a', path: 'file' },
        { kind: 'binding', fromNode: 'b', path: 'nope' },
      ]),
      tools,
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]?.message).toMatch(/"nope" is not part of source's output/);
  });

  it('rejects an item reading from a node that does not run first', () => {
    const graph = build([{ kind: 'binding', fromNode: 'a', path: 'file' }]);
    graph.edges = [];
    expect(validateGraph(graph, tools)[0]?.message).toMatch(/does not run before this node/);
  });

  it('rejects an item naming a node that does not exist', () => {
    expect(
      validateGraph(build([{ kind: 'binding', fromNode: 'ghost', path: 'file' }]), tools)[0]
        ?.message,
    ).toMatch(/does not exist/);
  });

  it('ignores literal items, which reference nothing', () => {
    expect(validateGraph(build([{ kind: 'literal', value: 'x' }]), tools)).toEqual([]);
  });

  it('still refuses a credential assembled from a list', () => {
    // The same privilege-escalation shape as a single bound credential: a
    // running workflow must never choose which secret is used.
    const withCredential = new Map<string, ToolShape>([
      [
        'sender',
        {
          id: 'sender',
          inputSchema: {
            type: 'object',
            properties: {
              apiKey: { type: 'string', 'x-ui': { control: 'credential', credentialType: 'groq' } },
            },
            required: ['apiKey'],
          },
          outputSchema: { type: 'object', properties: {} },
        },
      ],
    ]);

    const graph: WorkflowGraph = {
      version: 1,
      nodes: [
        {
          id: 'n',
          toolId: 'sender',
          position: { x: 0, y: 0 },
          inputs: {
            apiKey: { kind: 'list', items: [{ kind: 'literal', value: 'cred-1' }] } as never,
          },
        },
      ],
      edges: [],
    };

    expect(validateGraph(graph, withCredential)[0]?.message).toMatch(
      /must be a credential you choose here/,
    );
  });
});

describe('conditional edge validation', () => {
  const approvalTool = {
    id: 'approval.request',
    inputSchema: { type: 'object', properties: {} },
    outputSchema: {
      type: 'object',
      properties: {
        decision: { type: 'string', enum: ['APPROVED', 'REJECTED', 'REGENERATE'] },
      },
    },
  };
  const plainTool = {
    id: 'echo',
    inputSchema: { type: 'object', properties: {} },
    outputSchema: { type: 'object', properties: { message: { type: 'string' } } },
  };
  const tools = new Map([
    ['approval.request', approvalTool],
    ['echo', plainTool],
  ]);

  const graphWith = (when: string[] | undefined, sourceTool = 'approval.request') => ({
    version: 1 as const,
    nodes: [
      { id: 'a', toolId: sourceTool, position: { x: 0, y: 0 }, inputs: {} },
      { id: 'b', toolId: 'echo', position: { x: 1, y: 0 }, inputs: {} },
    ],
    edges: [{ id: 'e1', source: 'a', target: 'b', ...(when ? { when } : {}) }],
  });

  it('accepts a value the source can actually decide', () => {
    expect(validateGraph(graphWith(['APPROVED']), tools)).toEqual([]);
  });

  it('refuses a value it cannot, naming what it can', () => {
    // Unvalidated, this is a branch that looks wired and never fires — the
    // worst kind of routing bug because nothing errors.
    const problems = validateGraph(graphWith(['APROVED']), tools);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.message).toContain('never decides "APROVED"');
    expect(problems[0]?.message).toContain('APPROVED');
  });

  it('refuses a condition on a node with no decision to route on', () => {
    const problems = validateGraph(graphWith(['APPROVED'], 'echo'), tools);
    expect(problems[0]?.message).toContain('does not produce a decision');
  });

  it('leaves an unconditional edge alone', () => {
    expect(validateGraph(graphWith(undefined, 'echo'), tools)).toEqual([]);
  });
});
