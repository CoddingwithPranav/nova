import type { NovaEvent, VoiceStatus } from '@homelab/shared';

import type { DeviceVoice } from '@/lib/voice/device';

import { ECHO_TAIL_MS, VoiceClient, type VoiceAudio, type VoiceSocket } from './voiceClient';

class FakeSocket implements VoiceSocket {
  binaryType = '';
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: Array<string | ArrayBuffer> = [];
  send(payload: string | ArrayBuffer) {
    this.sent.push(payload);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  receive(frame: object) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  get frames(): Array<{ type: string } & Record<string, unknown>> {
    return this.sent.filter((p): p is string => typeof p === 'string').map((p) => JSON.parse(p));
  }
}

function fakeAudio() {
  let speaking: ((value: boolean) => void) | null = null;
  const calls: string[] = [];
  const audio: VoiceAudio = {
    startVoice: () => (calls.push('start'), true),
    stopVoice: () => void calls.push('stop'),
    playFlush: () => void calls.push('flush'),
    onSpeaking: (listener) => ((speaking = listener), () => (speaking = null)),
    onError: () => () => undefined,
  };
  return { audio, calls, emitSpeaking: (value: boolean) => speaking?.(value) };
}

function fakeDevice(ready: { speech: 'kokoro' | 'piper' | null; hearing: boolean } = { speech: 'piper', hearing: true }) {
  let partial: ((text: string) => void) | null = null;
  let final: ((text: string) => void) | null = null;
  const calls: string[] = [];
  const device: DeviceVoice = {
    prepare: async () => ready,
    speak: (text, language) => void calls.push(`speak:${language}:${text}`),
    stopSpeaking: () => void calls.push('stopSpeaking'),
    setListening: (open) => void calls.push(`listen:${open}`),
    onPartial: (listener) => ((partial = listener), () => (partial = null)),
    onFinal: (listener) => ((final = listener), () => (final = null)),
    onLevel: () => () => undefined,
  };
  return { device, calls, hear: (text: string) => final?.(text), hearPartly: (text: string) => partial?.(text) };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

async function setup(ready?: Parameters<typeof fakeDevice>[0]) {
  const socket = new FakeSocket();
  const audio = fakeAudio();
  const phone = fakeDevice(ready);
  let clock = 0;
  const timers: Array<{ at: number; run: () => void }> = [];
  const statuses: VoiceStatus[] = [];
  const events: NovaEvent[] = [];
  const transcripts: Array<[string, boolean]> = [];
  const notices: string[] = [];
  let created = 0;
  const client = new VoiceClient(
    {
      url: 'ws://lab/nova/voice',
      token: 't',
      conversationId: 'conv',
      audio: audio.audio,
      device: phone.device,
      createSocket: () => ((created += 1), socket),
      now: () => clock,
      setTimer: (run, ms) => {
        const timer = { at: clock + ms, run };
        timers.push(timer);
        return timer;
      },
      clearTimer: (handle) => {
        const index = timers.indexOf(handle as (typeof timers)[number]);
        if (index >= 0) timers.splice(index, 1);
      },
    },
    {
      onEvent: (event) => events.push(event),
      onTranscript: (text, final) => transcripts.push([text, final]),
      onStatus: (status) => statuses.push(status),
      onLevel: () => undefined,
      onNotice: (message) => notices.push(message),
      onShutdown: () => undefined,
    },
  );
  const advance = (ms: number) => {
    clock += ms;
    for (const timer of [...timers].sort((a, b) => a.at - b.at)) {
      if (timer.at <= clock) {
        timers.splice(timers.indexOf(timer), 1);
        timer.run();
      }
    }
  };
  client.start();
  await flush();
  return { client, socket, audio, phone, statuses, events, transcripts, notices, advance, created: () => created };
}

describe('VoiceClient', () => {
  it('loads the phone’s voice, then says hello with nothing but the conversation', async () => {
    const { socket, audio } = await setup();
    socket.open();
    expect(audio.calls).toContain('start');
    expect(socket.frames[0]).toEqual({ type: 'hello', conversationId: 'conv' });
  });

  // There is no other voice (ADR 0040): without the files there is no socket.
  it('never connects when the phone’s voice is not downloaded, and says where to get it', async () => {
    const { notices, statuses, created } = await setup({ speech: null, hearing: true });
    expect(created()).toBe(0);
    expect(notices.join(' ')).toMatch(/Settings → Voice/);
    expect(statuses[statuses.length - 1]).toBe('offline');
  });

  it('sends what it heard as text, and shows the words as they come', async () => {
    const { socket, phone, transcripts } = await setup();
    socket.open();
    phone.hearPartly('what is');
    phone.hear('what is the weather');
    expect(transcripts).toContainEqual(['what is', false]);
    expect(socket.frames).toContainEqual({ type: 'heard', text: 'what is the weather' });
  });

  it('hears nothing while Nova answers, and only opens again after the echo tail', async () => {
    const { socket, phone, audio, advance } = await setup();
    socket.open();
    phone.hear('what is the weather');
    expect(phone.calls).toContain('listen:false');

    phone.hear('her own voice, echoed');
    expect(socket.frames.filter((frame) => frame.type === 'heard')).toHaveLength(1);

    audio.emitSpeaking(true);
    audio.emitSpeaking(false);
    socket.receive({ type: 'done', status: 'complete' });
    advance(ECHO_TAIL_MS - 1);
    expect(phone.calls[phone.calls.length - 1]).toBe('listen:false');
    advance(1);
    expect(phone.calls[phone.calls.length - 1]).toBe('listen:true');
  });

  it('speaks what the server says on the phone, by language, and stops it on stop', async () => {
    const { client, socket, phone, audio } = await setup();
    socket.open();
    socket.receive({ type: 'say', text: 'Sure.', language: 'en' });
    socket.receive({ type: 'say', text: 'पुणे में धूप है।', language: 'hi' });
    expect(phone.calls).toEqual(['speak:en:Sure.', 'speak:hi:पुणे में धूप है।']);
    client.stop();
    expect(phone.calls).toContain('stopSpeaking');
    expect(audio.calls).toContain('flush');
    expect(socket.frames[socket.frames.length - 1]).toEqual({ type: 'stop' });
  });

  it('stays quiet after Stop, even for sentences already on their way', async () => {
    const { client, socket, phone, advance } = await setup();
    socket.open();
    phone.hear('tell me a story');
    client.stop();
    socket.receive({ type: 'say', text: 'Once upon a time.', language: 'en' });
    expect(phone.calls.filter((call) => call.startsWith('speak'))).toEqual([]);
    advance(ECHO_TAIL_MS);
    phone.hear('what time is it');
    socket.receive({ type: 'say', text: 'It is four.', language: 'en' });
    expect(phone.calls).toContain('speak:en:It is four.');
  });

  it('says nothing aloud while muted, and cuts off what she was saying', async () => {
    const { client, socket, phone } = await setup();
    socket.open();
    client.setSpeechMuted(true);
    expect(phone.calls).toContain('stopSpeaking');
    socket.receive({ type: 'say', text: 'Sure.', language: 'en' });
    expect(phone.calls.filter((call) => call.startsWith('speak'))).toEqual([]);
    client.setSpeechMuted(false);
    socket.receive({ type: 'say', text: 'It is four.', language: 'en' });
    expect(phone.calls).toContain('speak:en:It is four.');
  });

  it('hears nothing with the microphone off, and listens again when it is on', async () => {
    const { client, socket, phone, advance } = await setup();
    socket.open();
    client.setMicMuted(true);
    expect(phone.calls[phone.calls.length - 1]).toBe('listen:false');
    phone.hear('what is the weather');
    expect(socket.frames.filter((frame) => frame.type === 'heard')).toEqual([]);
    client.setMicMuted(false);
    advance(ECHO_TAIL_MS);
    expect(phone.calls[phone.calls.length - 1]).toBe('listen:true');
    phone.hear('what is the weather');
    expect(socket.frames).toContainEqual({ type: 'heard', text: 'what is the weather' });
  });

  it('lets Kokoro start on the opening clause of a long first sentence', async () => {
    const { socket, phone } = await setup({ speech: 'kokoro', hearing: true });
    socket.open();
    socket.receive({ type: 'transcript', text: 'weather', final: true, language: 'en' });
    socket.receive({ type: 'say', text: 'It is a quarter past four in Pune, and the sky is clear with a light breeze.', language: 'en' });
    socket.receive({ type: 'say', text: 'It will stay dry tonight, with a low of nineteen degrees.', language: 'en' });
    expect(phone.calls.filter((call) => call.startsWith('speak'))).toEqual([
      'speak:en:It is a quarter past four in Pune,',
      'speak:en:and the sky is clear with a light breeze.',
      'speak:en:It will stay dry tonight, with a low of nineteen degrees.',
    ]);
  });

  it('opens the ears again after an utterance set aside on standby', async () => {
    const { socket, phone, advance } = await setup();
    socket.open();
    phone.hear('so dinner is ready');
    socket.receive({ type: 'standby', on: true, ignored: 'so dinner is ready' });
    advance(ECHO_TAIL_MS);
    expect(phone.calls[phone.calls.length - 1]).toBe('listen:true');
  });

  it('passes turn events through and answers cards on the socket', async () => {
    const { client, socket, events } = await setup();
    socket.open();
    socket.receive({ type: 'confirm', callId: 'c1', name: 'run_tool', summary: 's', cost: 'q' });
    expect(events[0]?.type).toBe('confirm');
    client.answerConfirm('c1', true);
    client.answerChoose('c2', null);
    client.answerFields('c3', { a: 'b' });
    client.answerSave('c4', null);
    client.say('hello');
    expect(socket.frames.slice(-5)).toEqual([
      { type: 'confirm', callId: 'c1', approved: true },
      { type: 'choose', callId: 'c2', toolId: null },
      { type: 'fields', callId: 'c3', values: { a: 'b' } },
      { type: 'save', callId: 'c4', save: null },
      { type: 'text', content: 'hello' },
    ]);
  });

  it('reconnects with backoff, then gives up and says so', async () => {
    const { socket, advance, statuses, notices } = await setup();
    socket.open();
    for (let attempt = 0; attempt < 6; attempt += 1) {
      socket.onclose?.();
      advance(10_000);
    }
    expect(statuses).toContain('offline');
    expect(notices).toContain('Voice is offline. Typing still works.');
  });

  it('releases the microphone on dispose', async () => {
    const { client, socket, audio, statuses } = await setup();
    socket.open();
    client.dispose();
    expect(audio.calls).toContain('stop');
    expect(statuses[statuses.length - 1]).toBe('idle');
  });
});
