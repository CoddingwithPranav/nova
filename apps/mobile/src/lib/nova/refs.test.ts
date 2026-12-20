import type { NovaMessageDto } from '@homelab/shared';

import { refKey, startedRefs } from './refs';

const tool = (name: string, content: string): NovaMessageDto => ({
  id: name + content,
  position: 0,
  role: 'tool',
  content,
  status: 'complete',
  toolCalls: null,
  toolCallId: 'x',
  name,
  model: null,
  credentialId: null,
  createdAt: new Date(0).toISOString(),
});

describe('startedRefs', () => {
  it('reads live calls first, then stored starters, without duplicates', () => {
    const refs = startedRefs(
      [tool('run_tool', '{"jobId":"j1"}'), tool('check', '{"jobId":"j9"}'), tool('run_workflow', '{"runId":"r1"}')],
      [{ callId: 'c', name: 'run_tool', summary: '', status: 'ok', startedAt: 0, ref: { jobId: 'j1' } }],
    );
    expect(refs.map((ref) => ref.key)).toEqual(['job:j1', 'run:r1']);
  });

  it('skips prose results', () => {
    expect(startedRefs([tool('run_tool', 'The operator declined.')], [])).toEqual([]);
  });

  it('prefers the run over the job', () => {
    expect(refKey({ jobId: 'j', runId: 'r' })).toBe('run:r');
    expect(refKey(undefined)).toBeNull();
  });
});
