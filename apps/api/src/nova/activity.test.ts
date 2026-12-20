import { describe, expect, it } from 'vitest';
import type { NovaMessageDto } from '@homelab/shared';
import { buildActivity } from './activity.js';

let position = 0;
function message(role: NovaMessageDto['role'], at: string, extra: Partial<NovaMessageDto> = {}): NovaMessageDto {
  return {
    id: `m${position}`,
    position: position++,
    role,
    content: null,
    status: 'complete',
    toolCalls: null,
    toolCallId: null,
    name: null,
    model: null,
    credentialId: null,
    createdAt: `2026-09-25T10:00:${at}.000Z`,
    ...extra,
  };
}

function call(id: string, name: string, args: unknown = {}) {
  return { id, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } };
}

const describeWith = {
  summarise: (name: string, args: unknown) => `${name} ${JSON.stringify(args)}`,
  result: (ok: boolean) => (ok ? 'ok' : 'failed'),
  ref: (result: unknown) => {
    const jobId = (result as { jobId?: string } | null)?.jobId;
    return jobId ? { ref: { jobId } } : {};
  },
};

describe('buildActivity', () => {
  it('times each call from the stored writes, and a second call starts where the first ended', () => {
    const activity = buildActivity(
      [
        message('user', '00', { content: 'make a picture' }),
        message('assistant', '01', { toolCalls: [call('a', 'find_tools', { query: 'image' }), call('b', 'run_tool')] }),
        message('tool', '02', { toolCallId: 'a', name: 'find_tools', content: '{"count":3}' }),
        message('tool', '09', { toolCallId: 'b', name: 'run_tool', content: '{"jobId":"j1"}' }),
        message('assistant', '10', { content: 'Done.' }),
        message('user', '20', { content: 'again' }),
        message('assistant', '21', { toolCalls: [call('c', 'check')] }),
        message('tool', '24', { toolCallId: 'c', name: 'check', content: '{"error":"no such job"}' }),
      ],
      describeWith,
    );

    expect(activity.map((entry) => [entry.callId, entry.turn, entry.startedAt.slice(17, 19), entry.endedAt.slice(17, 19)])).toEqual([
      ['a', 0, '01', '02'],
      ['b', 0, '02', '09'],
      ['c', 1, '21', '24'],
    ]);
    expect(activity[0]!.summary).toBe('find_tools {"query":"image"}');
    expect(activity[1]!.ref).toEqual({ jobId: 'j1' });
    expect(activity[2]).toMatchObject({ ok: false, declined: false, result: 'failed' });
  });

  it('marks a declined call, and one that never got a result', () => {
    const activity = buildActivity(
      [
        message('user', '00'),
        message('assistant', '01', { toolCalls: [call('a', 'run_tool'), call('b', 'run_tool')] }),
        message('tool', '05', { toolCallId: 'a', name: 'run_tool', content: '{"declined":true,"message":"no"}' }),
      ],
      describeWith,
    );
    expect(activity[0]).toMatchObject({ ok: false, declined: true });
    expect(activity[1]).toMatchObject({ ok: false, result: 'Never finished.' });
  });
});
