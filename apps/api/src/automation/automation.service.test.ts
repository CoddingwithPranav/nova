import { describe, expect, it, vi } from 'vitest';
import { AutomationService } from './automation.service.js';

/**
 * "Stop all automations": flips the switch, then cancels every run and job
 * actually in flight, in the same action — not a pause that leaves whatever
 * was running to finish on its own.
 */

function service(over: {
  runs?: Array<{ id: string }>;
  jobs?: Array<{ id: string }>;
  cancelRunImpl?: (id: string) => Promise<unknown>;
  cancelJobImpl?: (id: string) => Promise<unknown>;
} = {}) {
  const workflowRun = { findMany: vi.fn(async () => over.runs ?? []) };
  const job = { findMany: vi.fn(async () => over.jobs ?? []) };
  const prisma = { client: { workflowRun, job } };
  const labSettings = { update: vi.fn(async () => undefined) };
  const runs = { cancel: vi.fn(over.cancelRunImpl ?? (async (id: string) => ({ id, status: 'CANCELLED' }))) };
  const jobs = { cancel: vi.fn(over.cancelJobImpl ?? (async (id: string) => ({ id, status: 'CANCELLED' }))) };

  const instance = new AutomationService(
    labSettings as never,
    prisma as never,
    runs as never,
    jobs as never,
  );

  return { instance, labSettings, workflowRun, job, runs, jobs };
}

describe('AutomationService.stop', () => {
  it('turns the switch off before cancelling anything', async () => {
    const { instance, labSettings } = service();
    await instance.stop(null);
    expect(labSettings.update).toHaveBeenCalledWith({ automation: { enabled: false } }, null);
  });

  it('cancels every non-terminal run and every orphan job, and reports the counts', async () => {
    const { instance } = service({
      runs: [{ id: 'r1' }, { id: 'r2' }],
      jobs: [{ id: 'j1' }],
    });

    const result = await instance.stop('operator');
    expect(result).toEqual({ cancelledRuns: 2, cancelledJobs: 1 });
  });

  it('does not let one run already settling stop the rest from being cancelled', async () => {
    const { instance, jobs } = service({
      runs: [{ id: 'r1' }, { id: 'r2' }],
      cancelRunImpl: async (id) => {
        if (id === 'r1') throw new Error('Run r1 is already COMPLETED');
        return { id, status: 'CANCELLED' };
      },
    });

    const result = await instance.stop(null);
    expect(result.cancelledRuns).toBe(1);
    expect(jobs.cancel).not.toHaveBeenCalled();
  });
});

describe('AutomationService.resume', () => {
  it('only flips the switch back on, resurrecting nothing', async () => {
    const { instance, labSettings, runs, jobs } = service();
    await instance.resume('operator');
    expect(labSettings.update).toHaveBeenCalledWith({ automation: { enabled: true } }, 'operator');
    expect(runs.cancel).not.toHaveBeenCalled();
    expect(jobs.cancel).not.toHaveBeenCalled();
  });
});
