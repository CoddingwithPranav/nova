import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@homelab/db';
import { AUTO_RETRY_CODES, createAutoRetry } from './auto-retry.js';

/**
 * The sweep, not the decision to stamp — the stamp is the orchestrator's and
 * is exercised where it settles a run. What matters here is that a claimed
 * run is re-run exactly once, that a second leader claiming the same row
 * comes away with nothing, and that a refusal is not retried for ever.
 */

function prismaWith(due: { id: string; workflowId: string }[], claims: number[]) {
  const updateMany = vi.fn(async () => ({ count: claims.shift() ?? 1 }));
  return {
    prisma: {
      workflowRun: { findMany: vi.fn(async () => due), updateMany },
    } as unknown as PrismaClient,
    updateMany,
  };
}

describe('the automatic re-run sweep', () => {
  it('claims a due run, re-runs it, and announces it', async () => {
    const { prisma, updateMany } = prismaWith([{ id: 'run-1', workflowId: 'w' }], [1]);
    const retryRun = vi.fn(async () => undefined);
    const announce = vi.fn(async () => undefined);

    const started = await createAutoRetry({ prisma, retryRun, announce }).tick();

    expect(started).toBe(1);
    expect(retryRun).toHaveBeenCalledWith('run-1');
    // Cleared before the re-run, and only from a row that still holds the
    // stamp — that write is what makes the claim exclusive.
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'run-1', autoRetryAt: { not: null } },
      data: { autoRetryAt: null },
    });
    expect(announce).toHaveBeenCalledOnce();
  });

  it('does nothing when another leader claimed the run first', async () => {
    const { prisma } = prismaWith([{ id: 'run-1', workflowId: 'w' }], [0]);
    const retryRun = vi.fn(async () => undefined);

    expect(await createAutoRetry({ prisma, retryRun }).tick()).toBe(0);
    expect(retryRun).not.toHaveBeenCalled();
  });

  it('does not keep trying a re-run the API refuses', async () => {
    // "The operator already retried it", "a node is in flight" — the stamp is
    // gone either way, so this happens once and stops.
    const { prisma } = prismaWith([{ id: 'run-1', workflowId: 'w' }], [1]);
    const retryRun = vi.fn(async () => {
      throw new Error('Run run-1 is RUNNING; only a failed or cancelled run can be retried');
    });

    expect(await createAutoRetry({ prisma, retryRun }).tick()).toBe(0);
    expect(retryRun).toHaveBeenCalledOnce();
  });

  it('only ever re-runs failures that were never the work’s fault', () => {
    // A refusal, a bad input, a missing credential and an expired approval
    // would fail again identically; re-running them is a loop, not a rescue.
    expect(AUTO_RETRY_CODES).toContain('TRANSIENT');
    expect(AUTO_RETRY_CODES).toContain('UPSTREAM_DOWN');
    expect(AUTO_RETRY_CODES).toContain('SIGNED_OUT');
    expect(AUTO_RETRY_CODES).toContain('RATE_LIMITED');
    expect(AUTO_RETRY_CODES).not.toContain('CONTENT_REFUSED');
    expect(AUTO_RETRY_CODES).not.toContain('TOOL_INPUT_INVALID');
    expect(AUTO_RETRY_CODES).not.toContain('APPROVAL_TIMEOUT');
    expect(AUTO_RETRY_CODES).not.toContain('TIMEOUT');
  });
});
