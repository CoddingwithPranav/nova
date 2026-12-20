import type { NovaEvent, NovaPendingField, NovaSaveProposal, ToolChoice } from '@homelab/shared';

/**
 * One Nova turn, folded from its events.
 *
 * The dashboard's `applyEvent` (use-nova.ts) as a pure reducer: the same
 * events arrive over SSE for a typed turn and over the voice socket for a
 * spoken one, and both screens render whatever this returns. The server stays
 * authoritative — when a turn ends the stored conversation is read back and
 * the live copy is dropped, never merged.
 */

/** What the orb shows, which is also what the header says. */
export type NovaMode = 'idle' | 'listening' | 'thinking' | 'working' | 'speaking';

export interface LiveCall {
  callId: string;
  name: string;
  summary: string;
  status: 'running' | 'ok' | 'failed' | 'declined';
  result?: string;
  ref?: { jobId?: string; runId?: string };
  startedAt: number;
  endedAt?: number;
}

export interface LiveTurn {
  user: string;
  text: string;
  thoughts: string;
  calls: LiveCall[];
  /**
   * Set when a tool call starts, cleared by the next text: the deltas carry no
   * boundary between the loop's iterations, and without a break text before a
   * call and after it ran together ("…with check.Checking…").
   */
  breakBeforeText: boolean;
  startedAt: number;
  status: 'streaming' | 'complete' | 'stopped' | 'max_iterations' | 'error';
  error?: string;
  /** Nova speaking up on her own — there is no question above it. */
  followUp: boolean;
}

export interface PendingConfirm {
  callId: string;
  name: string;
  summary: string;
  cost: string;
}
export interface PendingChoice {
  callId: string;
  purpose: string;
  options: ToolChoice[];
}
export interface PendingFields {
  callId: string;
  purpose: string;
  fields: NovaPendingField[];
}
export interface PendingSave {
  callId: string;
  proposal: NovaSaveProposal;
}

export interface TurnState {
  live: LiveTurn | null;
  mode: NovaMode;
  confirm: PendingConfirm | null;
  choose: PendingChoice | null;
  fields: PendingFields | null;
  save: PendingSave | null;
  /** The model and account the turn runs on, from `start`. */
  model: string | null;
}

export const EMPTY_TURN: TurnState = {
  live: null,
  mode: 'idle',
  confirm: null,
  choose: null,
  fields: null,
  save: null,
  model: null,
};

export function newLiveTurn(user: string, now: number, followUp = false): LiveTurn {
  return { user, text: '', thoughts: '', calls: [], breakBeforeText: false, startedAt: now, status: 'streaming', followUp };
}

/** A turn begins: the question is on screen and Nova is thinking. */
export function beginTurn(state: TurnState, user: string, now: number, followUp = false): TurnState {
  return { ...EMPTY_TURN, model: state.model, live: newLiveTurn(user, now, followUp), mode: 'thinking' };
}

function mapLive(state: TurnState, update: (live: LiveTurn) => LiveTurn): TurnState['live'] {
  return state.live ? update(state.live) : state.live;
}

function mapCall(state: TurnState, callId: string, update: (call: LiveCall) => LiveCall): TurnState['live'] {
  return mapLive(state, (live) => ({
    ...live,
    calls: live.calls.map((call) => (call.callId === callId ? update(call) : call)),
  }));
}

export function reduceTurn(state: TurnState, event: NovaEvent, now: number): TurnState {
  switch (event.type) {
    case 'start':
      return { ...state, model: event.model };

    case 'delta':
      return {
        ...state,
        mode: 'speaking',
        live: mapLive(state, (live) => ({
          ...live,
          text: live.text + (live.breakBeforeText && live.text.trim().length > 0 ? '\n\n' : '') + event.text,
          breakBeforeText: false,
        })),
      };

    case 'thought':
      return { ...state, live: mapLive(state, (live) => ({ ...live, thoughts: live.thoughts + event.text })) };

    case 'tool_start':
      return {
        ...state,
        mode: 'working',
        live: mapLive(state, (live) => ({
          ...live,
          breakBeforeText: true,
          calls: [
            ...live.calls,
            { callId: event.callId, name: event.name, summary: event.summary, status: 'running', startedAt: now },
          ],
        })),
      };

    case 'tool_end':
      return {
        ...state,
        mode: 'thinking',
        live: mapCall(state, event.callId, (call) => ({
          ...call,
          status: event.ok ? 'ok' : 'failed',
          result: event.summary,
          endedAt: now,
          ...(event.ref ? { ref: event.ref } : {}),
        })),
      };

    // Every card blocks the turn on a person: nothing else arrives until it is
    // answered or times out, so the orb goes quiet rather than spinning.
    case 'confirm':
      return {
        ...state,
        mode: 'idle',
        confirm: { callId: event.callId, name: event.name, summary: event.summary, cost: event.cost },
      };
    case 'choose':
      return { ...state, mode: 'idle', choose: { callId: event.callId, purpose: event.purpose, options: event.options } };
    case 'chosen':
      return { ...state, choose: null };
    case 'fields':
      return { ...state, mode: 'idle', fields: { callId: event.callId, purpose: event.purpose, fields: event.fields } };
    case 'fields_answered':
      return { ...state, fields: null };
    case 'save':
      return { ...state, mode: 'idle', save: { callId: event.callId, proposal: event.proposal } };
    case 'saved':
      return { ...state, save: null };

    case 'declined':
      return {
        ...state,
        confirm: state.confirm?.callId === event.callId ? null : state.confirm,
        live: mapCall(state, event.callId, (call) => ({ ...call, status: 'declined', endedAt: now })),
      };

    case 'recalled':
      return state;

    case 'error':
      return { ...state, live: mapLive(state, (live) => ({ ...live, status: 'error', error: event.message })) };

    case 'done':
      return {
        ...state,
        mode: 'idle',
        confirm: null,
        choose: null,
        fields: null,
        save: null,
        live: mapLive(state, (live) => (live.status === 'error' ? live : { ...live, status: event.status })),
      };

    default:
      return state;
  }
}

/** The turn failed off the wire — a refused request, a dropped stream. */
export function failTurn(state: TurnState, message: string): TurnState {
  return {
    ...state,
    mode: 'idle',
    confirm: null,
    choose: null,
    fields: null,
    save: null,
    live: mapLive(state, (live) => ({ ...live, status: 'error', error: message })),
  };
}

export function stopTurn(state: TurnState): TurnState {
  return {
    ...state,
    mode: 'idle',
    confirm: null,
    choose: null,
    fields: null,
    save: null,
    live: mapLive(state, (live) => (live.status === 'streaming' ? { ...live, status: 'stopped' } : live)),
  };
}

/**
 * Consecutive identical calls collapse to one row, ×N — a turn of six `check`s
 * is one line that says so, not six the same.
 */
export interface CallRow {
  call: LiveCall;
  count: number;
}

export function collapseCalls(calls: readonly LiveCall[]): CallRow[] {
  const rows: CallRow[] = [];
  for (const call of calls) {
    const last = rows[rows.length - 1];
    if (last && last.call.name === call.name && last.call.summary === call.summary && last.call.status === call.status) {
      last.count += 1;
      last.call = call;
    } else {
      rows.push({ call, count: 1 });
    }
  }
  return rows;
}
