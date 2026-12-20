import { describe, expect, it } from 'vitest';
import { resolveToolManifest } from '@homelab/tool-sdk';
import { readUiHint } from '@homelab/shared';
import { approvalTool } from './index.js';

const manifest = resolveToolManifest(approvalTool);
const properties = manifest.inputSchema['properties'] as Record<string, Record<string, unknown>>;

describe('the approval gate', () => {
  it('declares itself an approval, which is what parks the run', () => {
    expect(manifest.approval).toBe(true);
  });

  it('is an ordinary tool in every other respect', () => {
    // It keeps its palette entry, its generated config panel and its binding
    // picker without any of them learning a new node kind — the same argument
    // ADR 0013 makes for triggers.
    expect(manifest.id).toBe('approval.request');
    expect(manifest.node.icon).toBe('UserCheck');
    expect(typeof approvalTool.execute).toBe('function');
  });

  it('reserves nothing, because a waiting run holds nothing', () => {
    expect(manifest.resources).toEqual({
      cpuCores: 0,
      memoryMb: 0,
      gpu: false,
      vramMb: 0,
      concurrency: 0,
      pool: null,
      lane: null,
    });
  });

  it('hides the decision field, which the platform fills in', () => {
    // It must be in the schema or `validateInput` would strip it, and out of
    // the form because nothing typed there would survive.
    expect(properties['decision']).toBeDefined();
    expect(readUiHint(properties['decision'])?.hidden).toBe(true);
  });

  it('fails on timeout by default, never approves', () => {
    // This gate sits on the path to publishing. "Nobody looked at it" must not
    // become "so we published it" — so the default stops the run rather than
    // taking any branch on the reviewer's behalf.
    const parsed = approvalTool.inputSchema.parse({});
    expect(parsed.onTimeout).toBe('fail');
    expect(parsed.timeoutHours).toBe(48);
  });

  it('defaults to the dashboard, which needs nothing configured', () => {
    // Discord is opt-in: a node that defaulted to it would be broken on a
    // fresh install until a bot token existed.
    expect(approvalTool.inputSchema.parse({}).provider).toBe('dashboard');
  });

  it('allows waiting indefinitely, for a gate that is not on a schedule', () => {
    expect(approvalTool.inputSchema.safeParse({ timeoutHours: 0 }).success).toBe(true);
  });
});

describe('the output, once a decision exists', () => {
  const run = (decision: unknown) =>
    approvalTool.execute(
      approvalTool.inputSchema.parse({ context: { title: 'A video' }, decision }),
      {} as never,
    );

  it('reports an approval, and who made it', async () => {
    const result = (await run({
      approved: true,
      decidedBy: 'user-1',
      decidedAt: '2026-08-28T09:00:00.000Z',
      comment: 'Looks good',
    })) as { output: Record<string, unknown>; metadata: Record<string, unknown> };

    expect(result.output).toMatchObject({
      approved: true,
      decidedBy: 'user-1',
      comment: 'Looks good',
    });
    expect(result.metadata['timedOut']).toBe(false);
  });

  it('passes the reviewed context through for downstream nodes', async () => {
    const result = (await run({ approved: true })) as { output: { context: unknown } };
    expect(result.output.context).toEqual({ title: 'A video' });
  });

  it('records a timeout as a timeout, not a rejection someone made', async () => {
    const result = (await run({ approved: false, timedOut: true })) as {
      output: { approved: boolean; decidedBy: string | null };
      metadata: Record<string, unknown>;
    };
    expect(result.output).toMatchObject({ approved: false, decidedBy: null });
    expect(result.metadata['timedOut']).toBe(true);
  });

  it('does not throw on a rejection', async () => {
    // "The reviewer said no" is a decision, not an error. The orchestrator
    // fails the node; this should not arrive as a stack trace.
    await expect(run({ approved: false })).resolves.toBeDefined();
  });
});

describe('four decisions, and what routes on them', () => {
  const run = (decision: unknown) =>
    approvalTool.execute(
      approvalTool.inputSchema.parse({ context: { title: 'A video' }, decision }),
      { nodeId: 'review' } as never,
    ) as Promise<{ output: Record<string, unknown>; metadata: Record<string, unknown> }>;

  it('exposes `decision` as the enum edges route on', () => {
    // validateGraph reads this enum to check a connection's condition, so it
    // is the contract that makes conditional routing possible at all.
    const output = resolveToolManifest(approvalTool).outputSchema as {
      properties: Record<string, { enum?: string[] }>;
    };
    expect(output.properties['decision']?.enum).toEqual([
      'APPROVED',
      'REJECTED',
      'REGENERATE',
      'CHANGES_REQUESTED',
    ]);
  });

  it('carries the reviewer’s feedback for a downstream generator', async () => {
    // The whole point of "regenerate" over "reject": the next attempt is told
    // what to change, through an ordinary binding rather than a template.
    const result = await run({
      verdict: 'REGENERATE',
      comment: 'Slow the camera and warm the lighting.',
      decidedBy: '1234',
      reviewerName: 'pranav',
    });

    expect(result.output).toMatchObject({
      decision: 'REGENERATE',
      approved: false,
      feedback: 'Slow the camera and warm the lighting.',
      reviewer: { id: '1234', name: 'pranav' },
    });
  });

  it('distinguishes changes requested from a plain rejection', async () => {
    const changes = await run({ verdict: 'CHANGES_REQUESTED', comment: 'Remove the overlay.' });
    const rejected = await run({ verdict: 'REJECTED' });

    expect(changes.output['decision']).toBe('CHANGES_REQUESTED');
    expect(rejected.output['decision']).toBe('REJECTED');
    // Neither is an approval, and the difference is what the graph routes on.
    expect(changes.output['approved']).toBe(false);
    expect(rejected.output['approved']).toBe(false);
  });

  it('reads a decision written before four-way verdicts existed', async () => {
    // An approval already parked when this shipped resumes with the old
    // boolean shape. Resuming it as `undefined` would strand the run.
    expect((await run({ approved: true }))['output']['decision']).toBe('APPROVED');
    expect((await run({ approved: false }))['output']['decision']).toBe('REJECTED');
  });
});

describe('delivery check mode', () => {
  it('waits by default — a gate that does not wait is not a gate', () => {
    expect(approvalTool.inputSchema.parse({}).waitForApproval).toBe(true);
  });

  it('reports an approval when it was told not to wait', async () => {
    // Nobody was asked, so there is no verdict to read. Reporting a rejection
    // would look like a failure of the very thing being tested.
    const result = (await approvalTool.execute(
      approvalTool.inputSchema.parse({ waitForApproval: false }),
      { nodeId: 'review' } as never,
    )) as { output: Record<string, unknown> };

    expect(result.output['decision']).toBe('APPROVED');
    expect(result.output['approved']).toBe(true);
  });
});
