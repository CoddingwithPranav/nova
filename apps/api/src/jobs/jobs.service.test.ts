import { describe, expect, it, vi } from 'vitest';
import { JobsService } from './jobs.service.js';

function service(over: { automationEnabled?: boolean } = {}) {
  const job = {
    findFirst: vi.fn(async () => null),
    create: vi.fn(async (args: { data: { toolId: string } }) => ({ id: 'job-1', toolId: args.data.toolId })),
    findUnique: vi.fn(async () => ({
      id: 'job-1',
      toolId: 'echo',
      status: 'QUEUED',
      progress: 0,
      input: { message: 'hi' },
      output: null,
      metadata: null,
      error: null,
      errorCode: null,
      remediation: null,
      attempts: 0,
      priority: 5,
      blockedReason: null,
      scheduledFor: null,
      outageSince: null,
      checkpoint: null,
      nodeRunId: null,
      nodeRun: null,
      createdAt: new Date(),
      startedAt: null,
      finishedAt: null,
      artifacts: [],
      events: [],
    })),
  };
  const tool = { findUnique: vi.fn(async () => ({ id: 'echo', enabled: true })) };
  const prisma = { client: { job, tool } };
  const events = { emit: vi.fn() };
  const labSettings = {
    get: vi.fn(async () => ({ automation: { enabled: over.automationEnabled ?? true } })),
  };

  const instance = new JobsService(
    prisma as never,
    { add: vi.fn() } as never,
    events as never,
    labSettings as never,
  );

  return { instance, job, events };
}

describe('JobsService.create', () => {
  it('refuses to submit a job while automations are stopped', async () => {
    const { instance, job } = service({ automationEnabled: false });

    await expect(instance.create({ toolId: 'echo', input: { message: 'hi' } })).rejects.toThrow(
      /automations are paused/i,
    );
    expect(job.create).not.toHaveBeenCalled();
  });

  it('submits normally when automations are on', async () => {
    const { instance } = service({ automationEnabled: true });

    const result = await instance.create({ toolId: 'echo', input: { message: 'hi' } });
    expect(result).toMatchObject({ id: 'job-1' });
  });
});
