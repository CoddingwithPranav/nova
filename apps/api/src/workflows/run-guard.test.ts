import { describe, expect, it, vi } from 'vitest';
import { WorkflowsService } from './workflows.service.js';

/**
 * "Stop all automations" must stop a manual run from starting, not just let
 * it queue and sit parked at admission — the operator who just hit Stop has
 * every reason to expect `POST /workflows/:id/run` to say so plainly.
 */

const GRAPH = {
  version: 1,
  nodes: [{ id: 'n1', toolId: 'echo', position: { x: 0, y: 0 }, inputs: { message: { kind: 'literal', value: 'hi' } } }],
  edges: [],
};

function service(over: { automationEnabled?: boolean } = {}) {
  const workflowRun = { create: vi.fn(async () => ({ id: 'run-1' })) };
  const workflow = {
    findUnique: vi.fn(async () => ({
      id: 'w1',
      versions: [{ id: 'v1', graph: GRAPH }],
    })),
  };
  const tool = { findMany: vi.fn(async () => []) };
  const prisma = { client: { workflow, workflowRun, tool } };
  const labSettings = {
    get: vi.fn(async () => ({ automation: { enabled: over.automationEnabled ?? true } })),
  };

  const instance = new WorkflowsService(
    prisma as never,
    { advanceWorkflow: vi.fn() } as never,
    { emit: vi.fn() } as never,
    { idsForValidation: vi.fn(async () => new Set()) } as never,
    { create: vi.fn() } as never,
    { preview: vi.fn(async () => []) } as never,
    labSettings as never,
  );

  return { instance, workflowRun };
}

describe('WorkflowsService.run', () => {
  it('refuses to start a run while automations are stopped', async () => {
    const { instance, workflowRun } = service({ automationEnabled: false });

    await expect(instance.run('w1', { trigger: 'MANUAL' })).rejects.toThrow(/automations are paused/i);
    expect(workflowRun.create).not.toHaveBeenCalled();
  });

  it('starts normally when automations are on', async () => {
    const { instance } = service({ automationEnabled: true });

    const result = await instance.run('w1', { trigger: 'MANUAL' });
    expect(result).toMatchObject({ runId: 'run-1', status: 'QUEUED' });
  });
});
