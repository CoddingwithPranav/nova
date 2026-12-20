import { describe, expect, it, vi } from 'vitest';
import type { NovaEvent, VoiceOut, VoiceSettings } from '@homelab/shared';
import { VoiceSession, type VoiceSessionDeps } from './voice-session.js';

/**
 * The phone speaks and hears for itself (ADR 0040), so a session is text in —
 * `heard`, `text` — and text out: `say` frames a sentence at a time, and the
 * turn's own events. These pin what is left of the conversation's rules.
 */

const settings: VoiceSettings = { language: 'en', speak: true, wakeWord: true };

function harness(events: NovaEvent[] = [], overrides: Partial<VoiceSessionDeps> = {}) {
  const sent: VoiceOut[] = [];
  const answered: Array<[string, string, boolean]> = [];
  const run = vi.fn(async function* () {
    for (const event of events) yield event;
  });
  const stop = vi.fn();
  const session = new VoiceSession({
    run: run as unknown as VoiceSessionDeps['run'],
    answer: (c, k, a) => answered.push([c, k, a]),
    choose: () => undefined,
    answerFields: () => undefined,
    stop,
    settings: async () => settings,
    send: (frame) => sent.push(frame),
    close: () => undefined,
    ...overrides,
  });
  return { session, sent, answered, run, stop };
}

const said = (sent: VoiceOut[]) =>
  sent.filter((f): f is Extract<VoiceOut, { type: 'say' }> => f.type === 'say');
const hello = (extra: Record<string, unknown> = {}) => JSON.stringify({ type: 'hello', conversationId: 'c1', ...extra });
const heard = (text: string) => JSON.stringify({ type: 'heard', text });

const reply: NovaEvent[] = [
  { type: 'delta', text: 'Sure. ' },
  { type: 'delta', text: 'पुणे में धूप है। ' },
  { type: 'done', status: 'complete' },
];

describe('hello', () => {
  it('answers ready, and nothing about a voice — the phone chose that itself', async () => {
    const { session, sent } = harness();
    await session.handleFrame(hello());
    expect(sent).toEqual([{ type: 'ready', conversationId: 'c1', language: 'en' }]);
  });

  it('takes no turn on words heard before hello', async () => {
    const { session, run } = harness(reply);
    await session.handleFrame(heard('what is the weather'));
    expect(run).not.toHaveBeenCalled();
  });
});

describe('a spoken turn', () => {
  it('echoes what the phone heard and runs the turn on it', async () => {
    const { session, sent, run } = harness(reply);
    await session.handleFrame(hello());
    await session.handleFrame(heard('what is the weather'));
    expect(sent).toContainEqual({ type: 'transcript', text: 'what is the weather', final: true, language: 'en' });
    expect(run).toHaveBeenCalledWith('c1', 'what is the weather', undefined);
  });

  it('hands the phone each sentence as it streams, with the language its script calls for', async () => {
    const { session, sent } = harness(reply);
    await session.handleFrame(hello());
    await session.handleFrame(heard('weather in Pune'));
    expect(said(sent)).toEqual([
      { type: 'say', text: 'Sure.', language: 'en' },
      { type: 'say', text: 'पुणे में धूप है।', language: 'hi' },
    ]);
  });

  it('forwards the turn events unchanged, so a spoken turn renders like a typed one', async () => {
    const events: NovaEvent[] = [
      { type: 'tool_start', callId: 'x', name: 'stop_run', summary: 'Stop run r1' },
      { type: 'tool_end', callId: 'x', name: 'stop_run', ok: true, summary: 'Stopped' },
      { type: 'done', status: 'complete' },
    ];
    const { session, sent } = harness(events);
    await session.handleFrame(hello());
    await session.handleFrame(heard('stop the render'));
    for (const event of events) expect(sent).toContainEqual(event);
  });

  // "Checking the weather." is followed by the tool call, not by a space, so
  // it used to wait for the end of the turn and be heard after the results.
  it('speaks what she said before an action when the action starts, not after it', async () => {
    const { session, sent } = harness([
      { type: 'delta', text: 'Checking the weather.' },
      { type: 'tool_start', callId: 'x', name: 'run_tool', summary: 'Weather' },
      { type: 'tool_end', callId: 'x', name: 'run_tool', ok: true, summary: 'Done' },
      { type: 'delta', text: 'It is sunny.' },
      { type: 'done', status: 'complete' },
    ]);
    await session.handleFrame(hello());
    await session.handleFrame(heard('weather'));
    const order = sent.map((f) => (f.type === 'say' ? `say:${f.text}` : f.type));
    expect(order.indexOf('say:Checking the weather.')).toBeLessThan(order.indexOf('tool_start'));
    expect(order.indexOf('say:It is sunny.')).toBeGreaterThan(order.indexOf('tool_end'));
  });

  it('speaks a trailing sentence that never got its punctuation', async () => {
    const { session, sent } = harness([{ type: 'delta', text: 'Done without a full stop' }]);
    await session.handleFrame(hello());
    await session.handleFrame(heard('go'));
    expect(said(sent).map((f) => f.text)).toEqual(['Done without a full stop']);
  });

  // The last sentence has no space after it. It used to wait for the whole
  // turn — persistence included — before the phone heard a word of it.
  it('speaks a finished last sentence when the stream goes quiet, before the turn ends', async () => {
    vi.useFakeTimers();
    try {
      let finish!: () => void;
      const ended = new Promise<void>((resolve) => (finish = resolve));
      const run = vi.fn(async function* () {
        yield { type: 'delta', text: 'It is ten past eight.' } as NovaEvent;
        await ended;
        yield { type: 'done', status: 'complete' } as NovaEvent;
      });
      const { session, sent } = harness([], { run: run as unknown as VoiceSessionDeps['run'] });
      await session.handleFrame(hello());
      const turn = session.handleFrame(heard('what time is it'));
      await vi.advanceTimersByTimeAsync(300);
      expect(said(sent).map((f) => f.text)).toEqual(['It is ten past eight.']);
      finish();
      await turn;
      expect(said(sent)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('strips markdown before it is spoken, not before it is shown', async () => {
    const { session, sent } = harness([{ type: 'delta', text: 'The **render** is `done`. ' }]);
    await session.handleFrame(hello());
    await session.handleFrame(heard('status'));
    expect(said(sent)[0]!.text).toBe('The render is done.');
    expect(sent).toContainEqual({ type: 'delta', text: 'The **render** is `done`. ' });
  });

  it('says nothing when speech is switched off, but still answers', async () => {
    const { session, sent } = harness(reply, { settings: async () => ({ ...settings, speak: false }) });
    await session.handleFrame(hello());
    await session.handleFrame(heard('what is the weather'));
    expect(said(sent)).toEqual([]);
    expect(sent).toContainEqual({ type: 'delta', text: 'Sure. ' });
  });

  it('takes no turn on an empty transcript', async () => {
    const { session, run, sent } = harness(reply);
    await session.handleFrame(hello());
    await session.handleFrame(heard('   '));
    expect(run).not.toHaveBeenCalled();
    expect(sent.filter((f) => f.type === 'transcript')).toEqual([]);
  });

  it('carries the device position shared at hello into every turn', async () => {
    const { session, run } = harness(reply);
    const position = { latitude: 27.7, longitude: 85.3, accuracy: 25 };
    await session.handleFrame(hello({ position }));
    await session.handleFrame(heard('where am I'));
    expect(run).toHaveBeenCalledWith('c1', 'where am I', position);
  });
});

describe('"Nova, shut down"', () => {
  it('turns the microphone off and runs no turn', async () => {
    const { session, sent, run } = harness(reply);
    await session.handleFrame(hello());
    await session.handleFrame(heard('Nova, shut down'));
    expect(sent).toContainEqual({ type: 'shutdown' });
    expect(run).not.toHaveBeenCalled();
  });

  it('is still a question when it asks Nova to shut something else down', async () => {
    const { session, run } = harness(reply);
    await session.handleFrame(hello());
    await session.handleFrame(heard('Nova, shut down the Flow job'));
    expect(run).toHaveBeenCalled();
  });
});

describe('standby and the wake word', () => {
  function clocked(overrides: Partial<VoiceSessionDeps> = {}) {
    let now = 1_000;
    const h = harness(reply, { now: () => now, ...overrides });
    return { ...h, advance: (ms: number) => (now += ms) };
  }

  it('acts on anything while the conversation is going', async () => {
    const h = clocked();
    await h.session.handleFrame(hello());
    await h.session.handleFrame(heard('what is the weather'));
    expect(h.run).toHaveBeenCalledWith('c1', 'what is the weather', undefined);
  });

  it('ignores what is not addressed to her after twenty quiet seconds, and says so', async () => {
    const h = clocked();
    await h.session.handleFrame(hello());
    h.advance(21_000);
    await h.session.handleFrame(heard('So my dinner is over there.'));
    expect(h.run).not.toHaveBeenCalled();
    expect(h.sent).toContainEqual({ type: 'standby', on: true, ignored: 'So my dinner is over there.' });
  });

  it('wakes on her name and runs what followed it', async () => {
    const h = clocked();
    await h.session.handleFrame(hello());
    h.advance(21_000);
    await h.session.handleFrame(heard('Nova, what is the weather?'));
    expect(h.run).toHaveBeenCalledWith('c1', 'what is the weather?', undefined);
  });

  it('answers her name alone with "Yes?" and no turn, then listens without it', async () => {
    const h = clocked();
    await h.session.handleFrame(hello());
    h.advance(21_000);
    await h.session.handleFrame(heard('Nova.'));
    expect(h.run).not.toHaveBeenCalled();
    expect(said(h.sent)).toEqual([{ type: 'say', text: 'Yes?', language: 'en' }]);
    expect(h.sent).toContainEqual({ type: 'standby', on: false, ignored: 'Nova.' });
    h.advance(5_000);
    await h.session.handleFrame(heard('what is the weather'));
    expect(h.run).toHaveBeenCalledWith('c1', 'what is the weather', undefined);
  });

  it('is off when the setting says so', async () => {
    const h = clocked({ settings: async () => ({ ...settings, wakeWord: false }) });
    await h.session.handleFrame(hello());
    h.advance(60_000);
    await h.session.handleFrame(heard('what is the weather'));
    expect(h.run).toHaveBeenCalled();
  });
});

describe('control frames', () => {
  it('answers an open gate', async () => {
    const { session, answered } = harness();
    await session.handleFrame(hello());
    await session.handleFrame(JSON.stringify({ type: 'confirm', callId: 'call-1', approved: true }));
    expect(answered).toEqual([['c1', 'call-1', true]]);
  });

  it('takes a typed turn on the same socket, and speaks its answer', async () => {
    const { session, run, sent } = harness([{ type: 'delta', text: 'Typed reply. ' }]);
    await session.handleFrame(hello());
    await session.handleFrame(JSON.stringify({ type: 'text', content: 'हिंदी में पूछा' }));
    expect(run).toHaveBeenCalledWith('c1', 'हिंदी में पूछा', undefined);
    expect(said(sent)).toHaveLength(1);
  });

  it('stops the running turn at once on stop', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const run = vi.fn(async function* () {
      yield { type: 'delta', text: 'First. ' } as NovaEvent;
      await gate;
      yield { type: 'delta', text: 'Never spoken. ' } as NovaEvent;
    });
    const { session, sent, stop } = harness([], { run: run as unknown as VoiceSessionDeps['run'] });
    await session.handleFrame(hello());
    const turn = session.handleFrame(heard('go'));
    await vi.waitFor(() => expect(said(sent)).toHaveLength(1));
    await session.handleFrame(JSON.stringify({ type: 'stop' }));
    release();
    await turn;
    expect(stop).toHaveBeenCalledWith('c1');
    expect(said(sent).map((f) => f.text)).toEqual(['First.']);
  });

  it('answers a ping', async () => {
    const { session, sent } = harness();
    await session.handleFrame(JSON.stringify({ type: 'ping' }));
    expect(sent).toEqual([{ type: 'pong' }]);
  });

  // A malformed frame is answered, never thrown: throwing here kills the socket
  // and takes the conversation with it. The audio frames of old are malformed now.
  it('answers a frame it cannot parse', async () => {
    const { session, sent } = harness();
    await session.handleFrame('not json at all');
    await session.handleFrame(JSON.stringify({ type: 'eou' }));
    expect(sent).toHaveLength(2);
    expect(sent.every((f) => f.type === 'error')).toBe(true);
  });
});

describe('a follow-up', () => {
  function subscribed() {
    let listener: ((event: NovaEvent) => void) | null = null;
    const unsubscribe = vi.fn();
    const h = harness([], {
      subscribe: (_conversationId, fn) => {
        listener = fn;
        return unsubscribe;
      },
    });
    return { ...h, emit: (event: NovaEvent) => listener?.(event), unsubscribe };
  }

  // The report of a finished render reaches the operator's ears without a
  // question — it used to be persisted and never spoken.
  it('is spoken, sentence by sentence, with no events relayed', async () => {
    const { session, sent, emit } = subscribed();
    await session.handleFrame(hello());
    sent.length = 0;
    emit({ type: 'start', model: 'm', accountId: 'a' });
    emit({ type: 'delta', text: 'Your video is ready. It is eight seconds long' });
    emit({ type: 'done', status: 'complete' });
    expect(said(sent).map((frame) => frame.text)).toEqual(['Your video is ready.', 'It is eight seconds long']);
    expect(sent.some((frame) => frame.type === 'delta')).toBe(false);
  });

  it('lets go of the conversation when the socket closes', async () => {
    const { session, unsubscribe } = subscribed();
    await session.handleFrame(hello());
    session.dispose();
    expect(unsubscribe).toHaveBeenCalled();
  });
});
