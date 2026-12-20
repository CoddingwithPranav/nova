import { describe, expect, it, vi } from 'vitest';
import { ToolPermanentError, type ToolContext } from '@homelab/tool-sdk';
import { unwrapToolResult } from '@homelab/shared';
import { webhookTriggerTool } from './index.js';

function makeCtx() {
  return {
    jobId: 'job1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    storage: {} as ToolContext['storage'],
    http: {} as ToolContext['http'],
    credentials: {} as ToolContext['credentials'],
    signal: new AbortController().signal,
    workflowRunId: 'run1',
    nodeId: 't',
    async reportProgress() {},
    async saveArtifact() {
      throw new Error('not used');
    },
  } as unknown as ToolContext;
}

const run = (input: Record<string, unknown>, ctx = makeCtx()) =>
  webhookTriggerTool.execute({ requiredFields: [], ...input } as never, ctx);

const request = {
  body: { orderId: 'A1', customer: { email: 'a@b.test' } },
  headers: { 'content-type': 'application/json' },
  query: { source: 'shop' },
  method: 'POST',
  path: '/webhooks/abc',
  receivedAt: '2026-08-27T10:00:00.000Z',
};

describe('publishing the request', () => {
  it('exposes body, headers, query, method and path for binding', async () => {
    const { output } = unwrapToolResult(await run({ payload: request }));

    expect(output).toMatchObject({
      body: request.body,
      headers: request.headers,
      query: request.query,
      method: 'POST',
      path: '/webhooks/abc',
      receivedAt: '2026-08-27T10:00:00.000Z',
    });
  });

  it('survives a run started with no payload at all', async () => {
    // Running a webhook workflow by hand from the editor is a legitimate way
    // to test it, and must not crash on an absent payload.
    const { output } = unwrapToolResult(await run({}));
    expect(output).toMatchObject({ body: null, headers: {}, query: {}, method: 'POST' });
    expect((output as { receivedAt: string }).receivedAt).toBeTruthy();
  });

  it('never logs the body', async () => {
    // A webhook payload is arbitrary third-party data and routinely carries
    // personal information or tokens.
    const ctx = makeCtx();
    await run({ payload: request }, ctx);

    const logged = JSON.stringify((ctx.logger.info as ReturnType<typeof vi.fn>).mock.calls);
    expect(logged).not.toContain('a@b.test');
    expect(logged).not.toContain('A1');
  });
});

describe('required fields', () => {
  it('accepts a body that has them all, including nested paths', async () => {
    const { output } = unwrapToolResult(
      await run({ payload: request, requiredFields: ['orderId', 'customer.email'] }),
    );
    expect(output).toBeTruthy();
  });

  it('fails naming every field that is missing, not just the first', async () => {
    // Reporting one at a time makes fixing a mismatched integration a
    // round-trip per field.
    await expect(
      run({ payload: request, requiredFields: ['orderId', 'customer.phone', 'total'] }),
    ).rejects.toThrow(/customer\.phone, total/);
  });

  it('fails before downstream nodes run, rather than at a binding three nodes later', async () => {
    await expect(run({ payload: { body: {} }, requiredFields: ['orderId'] })).rejects.toThrow(
      ToolPermanentError,
    );
  });

  it('treats a null or absent body as having no fields', async () => {
    await expect(run({ payload: {}, requiredFields: ['orderId'] })).rejects.toThrow(/orderId/);
    await expect(run({ payload: { body: null }, requiredFields: ['x'] })).rejects.toThrow(/x/);
  });

  it('does not mistake a present-but-falsy value for a missing one', async () => {
    // `0`, `false` and `''` are values. Rejecting them would fail every
    // integration that legitimately sends one.
    const { output } = unwrapToolResult(
      await run({
        payload: { body: { count: 0, flag: false, note: '' } },
        requiredFields: ['count', 'flag', 'note'],
      }),
    );
    expect(output).toBeTruthy();
  });
});

describe('the trigger contract', () => {
  it('declares itself a webhook trigger that must be a graph root', () => {
    expect(webhookTriggerTool.trigger).toEqual({
      kind: 'WEBHOOK',
      payloadField: 'payload',
      mustBeRoot: true,
    });
  });

  it('is never retried, because the payload is already in hand', () => {
    expect(webhookTriggerTool.retry?.attempts).toBe(1);
  });

  it('declares body loosely, so any path into it can be bound', async () => {
    // A webhook's payload is whatever the caller sends. `hasOutputPath`
    // accepts a path into a schema it cannot see into, which is what makes
    // `body.customer.email` valid at save time.
    const { toJsonSchema } = await import('@homelab/tool-sdk');
    const properties = toJsonSchema(webhookTriggerTool.outputSchema)['properties'] as Record<
      string,
      unknown
    >;
    expect(properties['body']).toEqual({});
  });
});
