import { describe, expect, it, vi } from 'vitest';
import { healthReport, LAB_DEFINITIONS, NovaLabTools, type HealthInputs } from './lab-tools.js';

const NOW = new Date('2026-10-06T12:00:00.000Z'); // 17:30 in Kolkata

function inputs(over: Partial<HealthInputs> = {}): HealthInputs {
  return {
    accounts: { rows: [], needing: 0, counts: {} as never, lights: {} as never, unreachable: [], readAt: NOW.toISOString() },
    accountsError: null,
    flow: [],
    flowError: null,
    antigravity: [],
    machine: null,
    running: [],
    failed: [],
    ...over,
  };
}

describe('lab_health', () => {
  it('says nothing is wrong when nothing is', () => {
    const report = healthReport(inputs(), NOW);
    expect(report.ok).toBe(true);
    expect(report.problems).toEqual([]);
  });

  it('puts what needs a person first, in words', () => {
    const report = healthReport(
      inputs({
        accountsError: null,
        accounts: {
          rows: [{ provider: 'flow', name: 'profile-7', state: 'signed_out', light: 'red', note: 'Sign in', fix: 'sign_in', until: null } as never],
          needing: 1,
          counts: {} as never,
          lights: {} as never,
          unreachable: [],
          readAt: NOW.toISOString(),
        },
        flow: [{ credentialName: 'Lab gateway', usableAccounts: 0, queued: 3, rendering: 0, remainingNow: 0, nextSlotAt: null } as never],
        failed: [{ id: 'r1', workflow: 'Audiobook', status: 'FAILED', startedAt: null }],
      }),
      NOW,
    );
    expect(report.ok).toBe(false);
    expect(report.problems[0]).toBe('1 gateway account needs a person: flow/profile-7 (signed out).');
    expect(report.problems).toContain('Flow has no usable account on Lab gateway — nothing can render.');
    expect(report.problems).toContain('1 run failed in the last day: Audiobook.');
  });

  it('names an Antigravity pool that cannot serve - and never quiet hours, which are gone', () => {
    const night = new Date('2026-10-06T21:00:00.000Z'); // 02:30 in Kolkata
    const report = healthReport(
      inputs({
        antigravity: [{ id: 'a1', email: 'a@x', enabled: true, accountIneligible: false, verificationRequired: false, cooldownUntil: night.getTime() + 60_000, cooldownReason: '429' } as never],
      }),
      night,
    );
    expect(report.problems.some((problem) => problem.startsWith('Quiet hours'))).toBe(false);
    expect(report.problems).toContain('Every Antigravity account is cooling down or blocked — writing nodes will wait.');
  });

  it('keeps reporting when one source throws', () => {
    const report = healthReport(inputs({ accounts: null, accountsError: 'connect ECONNREFUSED' }), NOW);
    expect(report.problems[0]).toBe('The gateway did not answer: connect ECONNREFUSED');
  });
});

describe('the lab tools', () => {
  it('gates the two that spend or destroy, and nothing else', () => {
    expect(LAB_DEFINITIONS.filter((tool) => tool.spends).map((tool) => tool.name).sort()).toEqual(['delete_runs', 'research_ideas']);
  });

  it('deletes runs through the Runs page’s own bulk delete', async () => {
    const runs = { removeMany: vi.fn(async (ids: string[]) => ({ deleted: 1, failed: 1, results: [{ id: ids[0], deleted: true }, { id: ids[1], deleted: false, error: 'Still running — cancel it first' }] })) };
    const lab = new NovaLabTools({} as never, {} as never, {} as never, {} as never, {} as never, {} as never, runs as never);
    const result = await lab.invoke('delete_runs', { runIds: ['r1', 'r2'] });
    expect(runs.removeMany).toHaveBeenCalledWith(['r1', 'r2']);
    expect(result).toEqual({ deleted: 1, notDeleted: [{ id: 'r2', deleted: false, error: 'Still running — cancel it first' }] });
  });

  it('will not make a researched idea an example', async () => {
    const ideas = { get: vi.fn(async () => ({ id: 'i1', own: false, status: 'NEW', title: 't', example: false })), setExample: vi.fn() };
    const lab = new NovaLabTools({} as never, {} as never, {} as never, {} as never, {} as never, ideas as never, {} as never);
    const result = (await lab.invoke('set_idea', { ideaId: 'i1', example: true })) as { error?: string };
    expect(result.error).toMatch(/own ideas/);
    expect(ideas.setExample).not.toHaveBeenCalled();
  });
});
