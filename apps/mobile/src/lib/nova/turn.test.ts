import type { NovaEvent } from '@homelab/shared';

import { beginTurn, collapseCalls, EMPTY_TURN, failTurn, reduceTurn, stopTurn, type TurnState } from './turn';

function run(events: NovaEvent[], from: TurnState = beginTurn(EMPTY_TURN, 'hello', 0)): TurnState {
  return events.reduce((state, event, index) => reduceTurn(state, event, index + 1), from);
}

describe('reduceTurn', () => {
  it('streams text and ends complete', () => {
    const state = run([
      { type: 'start', model: 'claude-sonnet-4-6', accountId: 'a' },
      { type: 'delta', text: 'Hi ' },
      { type: 'delta', text: 'there.' },
      { type: 'done', status: 'complete' },
    ]);
    expect(state.live?.text).toBe('Hi there.');
    expect(state.live?.status).toBe('complete');
    expect(state.model).toBe('claude-sonnet-4-6');
    expect(state.mode).toBe('idle');
  });

  it('breaks text written before and after a tool call', () => {
    const state = run([
      { type: 'delta', text: 'Checking.' },
      { type: 'tool_start', callId: 'c1', name: 'check', summary: 'run r1' },
      { type: 'tool_end', callId: 'c1', name: 'check', ok: true, summary: 'done', ref: { runId: 'r1' } },
      { type: 'delta', text: 'It finished.' },
    ]);
    expect(state.live?.text).toBe('Checking.\n\nIt finished.');
    expect(state.live?.calls[0]).toMatchObject({ status: 'ok', result: 'done', ref: { runId: 'r1' }, startedAt: 2, endedAt: 3 });
  });

  it('opens and closes every card', () => {
    let state = run([{ type: 'confirm', callId: 'c', name: 'run_tool', summary: 's', cost: 'quota' }]);
    expect(state.confirm?.callId).toBe('c');
    expect(state.mode).toBe('idle');
    state = reduceTurn(state, { type: 'declined', callId: 'c', name: 'run_tool' }, 9);
    expect(state.confirm).toBeNull();

    state = reduceTurn(state, { type: 'choose', callId: 'k', purpose: 'p', options: [] }, 10);
    expect(state.choose?.callId).toBe('k');
    state = reduceTurn(state, { type: 'chosen', callId: 'k', toolId: null }, 11);
    expect(state.choose).toBeNull();

    state = reduceTurn(state, { type: 'fields', callId: 'f', purpose: 'p', fields: [] }, 12);
    expect(state.fields?.callId).toBe('f');
    state = reduceTurn(state, { type: 'fields_answered', callId: 'f', values: null }, 13);
    expect(state.fields).toBeNull();

    const proposal = { workflowId: 'w', name: 'n', summary: 's', nodeCount: 2, schedule: null };
    state = reduceTurn(state, { type: 'save', callId: 's', proposal }, 14);
    expect(state.save?.proposal).toEqual(proposal);
    state = reduceTurn(state, { type: 'saved', callId: 's', kept: true, workflowId: 'w', name: 'n', scheduled: false }, 15);
    expect(state.save).toBeNull();
  });

  it('marks a declined call', () => {
    const state = run([
      { type: 'tool_start', callId: 'c', name: 'run_tool', summary: 's' },
      { type: 'declined', callId: 'c', name: 'run_tool' },
    ]);
    expect(state.live?.calls[0]?.status).toBe('declined');
  });

  it('keeps an error through done', () => {
    const state = run([
      { type: 'error', message: 'Rate limited', code: 'RATE_LIMITED' },
      { type: 'done', status: 'complete' },
    ]);
    expect(state.live?.status).toBe('error');
    expect(state.live?.error).toBe('Rate limited');
  });

  it('clears open cards when the turn ends', () => {
    const state = run([
      { type: 'confirm', callId: 'c', name: 'run_tool', summary: 's', cost: '' },
      { type: 'done', status: 'stopped' },
    ]);
    expect(state.confirm).toBeNull();
    expect(state.live?.status).toBe('stopped');
  });

  it('ignores events with no live turn', () => {
    expect(reduceTurn(EMPTY_TURN, { type: 'delta', text: 'x' }, 1).live).toBeNull();
  });

  it('fails and stops', () => {
    const streaming = beginTurn(EMPTY_TURN, 'q', 0);
    expect(failTurn(streaming, 'offline').live).toMatchObject({ status: 'error', error: 'offline' });
    expect(stopTurn(streaming).live?.status).toBe('stopped');
    expect(stopTurn(run([{ type: 'done', status: 'complete' }])).live?.status).toBe('complete');
  });
});

describe('collapseCalls', () => {
  it('collapses consecutive identical calls', () => {
    const call = (callId: string, name: string) => ({ callId, name, summary: 's', status: 'ok' as const, startedAt: 0 });
    const rows = collapseCalls([call('1', 'check'), call('2', 'check'), call('3', 'run_tool'), call('4', 'check')]);
    expect(rows.map((row) => [row.call.name, row.count])).toEqual([
      ['check', 2],
      ['run_tool', 1],
      ['check', 1],
    ]);
    expect(rows[0]?.call.callId).toBe('2');
  });
});
