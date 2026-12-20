import { describe, expect, it, vi } from 'vitest';
import { WorkflowsService } from './workflows.service.js';
import type { WorkflowNode } from '@homelab/shared';

/**
 * Testing one node must execute one node.
 *
 * The behaviour these cover is the whole point of the endpoint: the button
 * used to save the workflow, bump its version, create a WorkflowRun and
 * execute every ancestor of the node — so an operator dropping an unattached
 * node on the canvas to look at its JSON got a workflow run instead.
 */

function service(over: {
  nodeRuns?: Array<{ nodeId: string; output: unknown; finishedAt?: Date }>;
  testJobs?: Array<{ testNodeId: string; output: unknown; finishedAt?: Date; createdAt?: Date }>;
  workflow?: unknown;
} = {}) {
  const workflowRun = { create: vi.fn(), findMany: vi.fn() };
  const nodeRun = {
    findMany: vi.fn(async (_args: { where: unknown }) => over.nodeRuns ?? []),
  };
  const job = {
    findMany: vi.fn(async (_args: { where: unknown }) => over.testJobs ?? []),
  };
  const workflow = {
    findUnique: vi.fn(async () => over.workflow ?? { id: 'w1', name: 'Test' }),
    update: vi.fn(),
  };

  const jobs = {
    create: vi.fn(async (_input: { toolId: string; input: unknown }) => ({ id: 'job-1' })),
  };
  const prisma = { client: { workflow, workflowRun, nodeRun, job } };

  const instance = new WorkflowsService(
    prisma as never,
    { advanceWorkflow: vi.fn() } as never,
    { emit: vi.fn() } as never,
    { idsForValidation: vi.fn(async () => new Set()) } as never,
    jobs as never,
    { preview: vi.fn(async () => []) } as never,
    { get: vi.fn(async () => ({ automation: { enabled: true } })) } as never,
  );

  return { instance, jobs, workflow, workflowRun, nodeRun, job };
}

function node(over: Partial<WorkflowNode> = {}): WorkflowNode {
  return {
    id: 'n1',
    toolId: 'echo',
    position: { x: 0, y: 0 },
    inputs: { message: { kind: 'literal', value: 'hello' } },
    ...over,
  };
}

describe('testNode', () => {
  it('creates exactly one job and no workflow run', async () => {
    const { instance, jobs, workflowRun, workflow } = service();

    const result = await instance.testNode('w1', 'n1', { node: node() });

    expect(result).toMatchObject({ jobId: 'job-1', toolId: 'echo', unresolved: [] });
    expect(jobs.create).toHaveBeenCalledTimes(1);
    expect(jobs.create.mock.calls[0]?.[0]).toMatchObject({
      toolId: 'echo',
      input: { message: 'hello' },
    });

    // The three things the old path did that made this untrustworthy.
    expect(workflowRun.create).not.toHaveBeenCalled();
    expect(workflow.update).not.toHaveBeenCalled();
  });

  it('stamps the job it creates so a later test can use its output', async () => {
    const { instance, jobs } = service();

    await instance.testNode('w1', 'n1', { node: node() });

    expect(jobs.create).toHaveBeenCalledWith(
      expect.objectContaining({ toolId: 'echo' }),
      undefined,
      { workflowId: 'w1', nodeId: 'n1' },
    );
  });

  it('never looks at ancestors, only at what they last produced', async () => {
    const { instance, jobs, nodeRun } = service({
      nodeRuns: [{ nodeId: 'upstream', output: { text: 'from history' } }],
    });

    await instance.testNode('w1', 'n1', {
      node: node({
        inputs: { message: { kind: 'binding', fromNode: 'upstream', path: 'text' } },
      }),
    });

    expect(jobs.create.mock.calls[0]?.[0]).toMatchObject({
      input: { message: 'from history' },
    });
    // Read from history, and scoped to this workflow so another workflow's
    // node of the same name cannot leak in.
    expect(nodeRun.findMany.mock.calls[0]?.[0]).toMatchObject({
      where: { status: 'COMPLETED', run: { workflowId: 'w1' } },
    });
  });

  it('resolves a binding from a prior node test, not only a real run', async () => {
    // Testing "upstream" alone creates a bare job (no WorkflowRun, no
    // NodeRun) — so this is the only history there is to read from until the
    // workflow is actually Run. It must be usable anyway.
    const { instance, jobs } = service({
      testJobs: [{ testNodeId: 'upstream', output: { text: 'from a prior test' } }],
    });

    await instance.testNode('w1', 'n1', {
      node: node({
        inputs: { message: { kind: 'binding', fromNode: 'upstream', path: 'text' } },
      }),
    });

    expect(jobs.create.mock.calls[0]?.[0]).toMatchObject({
      input: { message: 'from a prior test' },
    });
  });

  it('prefers whichever of a run or a test is actually newer', async () => {
    const older = new Date('2026-01-01T00:00:00Z');
    const newer = new Date('2026-01-02T00:00:00Z');
    const { instance, jobs } = service({
      nodeRuns: [{ nodeId: 'upstream', output: { text: 'stale run' }, finishedAt: older }],
      testJobs: [{ testNodeId: 'upstream', output: { text: 'fresh test' }, finishedAt: newer }],
    });

    await instance.testNode('w1', 'n1', {
      node: node({
        inputs: { message: { kind: 'binding', fromNode: 'upstream', path: 'text' } },
      }),
    });

    expect(jobs.create.mock.calls[0]?.[0]).toMatchObject({
      input: { message: 'fresh test' },
    });
  });

  it('reports a binding it cannot fill rather than inventing one', async () => {
    // The upstream node has never run. Fabricating plausible data here would
    // make the test pass for reasons the real run will not reproduce.
    const { instance, jobs } = service({ nodeRuns: [] });

    const result = await instance.testNode('w1', 'n1', {
      node: node({
        inputs: {
          message: { kind: 'literal', value: 'kept' },
          extra: { kind: 'binding', fromNode: 'never-ran', path: 'text' },
        },
      }),
    });

    expect(result.unresolved).toEqual([
      expect.objectContaining({ field: 'extra', fromNode: 'never-ran', path: 'text' }),
    ]);
    // The other fields still went through: one missing binding must not cost
    // the operator the fifteen fields that did resolve.
    expect(jobs.create.mock.calls[0]?.[0]).toMatchObject({ input: { message: 'kept' } });
  });

  it('lets a pasted payload replace the resolved input entirely', async () => {
    const { instance, jobs, nodeRun } = service();

    await instance.testNode('w1', 'n1', {
      node: node({ inputs: { message: { kind: 'binding', fromNode: 'up', path: 'text' } } }),
      input: { message: 'typed by hand' },
    });

    expect(jobs.create.mock.calls[0]?.[0]).toMatchObject({
      input: { message: 'typed by hand' },
    });
    // No history lookup at all when the operator supplied the payload.
    expect(nodeRun.findMany).not.toHaveBeenCalled();
  });

  it('refuses a node whose id does not match the path', async () => {
    const { instance } = service();
    await expect(instance.testNode('w1', 'other', { node: node() })).rejects.toThrow(
      /does not match/i,
    );
  });

  it('refuses an unknown tool', async () => {
    const { instance } = service();
    await expect(
      instance.testNode('w1', 'n1', { node: node({ toolId: 'no.such.tool' }) }),
    ).rejects.toThrow(/Unknown tool/i);
  });
});
