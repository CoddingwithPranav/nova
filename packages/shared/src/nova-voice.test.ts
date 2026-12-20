import { describe, expect, it } from 'vitest';
import {
  wakeWordOf,
  isShutdownCommand,
  micLabel,
  speechLanguageOf,
  voiceInSchema,
  voiceSettingsSchema,
  VOICE_STATUSES,
} from './nova-voice.js';

describe('speechLanguageOf', () => {
  it('reads plain English as English', () => {
    expect(speechLanguageOf('Generating the image now.')).toBe('en');
  });

  it('reads Devanagari as Hindi', () => {
    expect(speechLanguageOf('ठीक है, मैं अभी करती हूँ।')).toBe('hi');
  });

  // An English word inside a Devanagari sentence is pronounced acceptably by
  // the Hindi voice; the reverse is not true, so mixed resolves to Hindi.
  it('resolves a mixed sentence towards Hindi', () => {
    expect(speechLanguageOf('YouTube पर publish हो गया।')).toBe('hi');
  });

  it('is not confused by digits or punctuation', () => {
    expect(speechLanguageOf('3 of 4 nodes finished.')).toBe('en');
  });
});

describe('voiceSettingsSchema', () => {
  it('holds only what the server still reads', () => {
    expect(voiceSettingsSchema.parse({})).toEqual({ language: 'en', speak: true, wakeWord: true });
  });

  // Rows written before ADR 0040 carry the cloud voice and the lab's voices.
  it('reads a row from before the phone took the voice, dropping what no longer exists', () => {
    const old = voiceSettingsSchema.parse({
      engine: 'cloud',
      cloud: { credentialId: 'c1', voice: 'Puck' },
      hearing: { engine: 'cloud', credentialId: 'g1' },
      voices: { en: 'en_US-ryan-high', hi: 'hi_IN-pratham-medium' },
      speed: 1.1,
      speak: false,
    });
    expect(old).toEqual({ language: 'en', speak: false, wakeWord: true });
  });

  it('hears English alone', () => {
    expect(voiceSettingsSchema.safeParse({ language: 'hi' }).success).toBe(false);
  });
});

describe('voiceInSchema', () => {
  it('takes a hello with nothing but the conversation', () => {
    expect(voiceInSchema.parse({ type: 'hello', conversationId: 'c1' })).toEqual({ type: 'hello', conversationId: 'c1' });
  });

  it('takes what the phone heard, and nothing it did not', () => {
    expect(voiceInSchema.safeParse({ type: 'heard', text: 'what is the weather' }).success).toBe(true);
    expect(voiceInSchema.safeParse({ type: 'heard' }).success).toBe(false);
  });

  // No audio crosses the socket any more (ADR 0040), so its control frames are gone.
  it('no longer knows the audio frames', () => {
    for (const type of ['eou', 'pause', 'discard', 'barge_in']) {
      expect(voiceInSchema.safeParse({ type }).success).toBe(false);
    }
  });

  it('rejects a frame with no type', () => {
    expect(voiceInSchema.safeParse({ conversationId: 'c1' }).success).toBe(false);
  });

  it('rejects an empty typed turn', () => {
    expect(voiceInSchema.safeParse({ type: 'text', content: '' }).success).toBe(false);
  });

  it('accepts the control frames that carry no payload', () => {
    for (const type of ['stop', 'ping']) {
      expect(voiceInSchema.safeParse({ type }).success).toBe(true);
    }
  });

  it('requires both halves of a confirm', () => {
    expect(voiceInSchema.safeParse({ type: 'confirm', callId: 'x' }).success).toBe(false);
    expect(voiceInSchema.safeParse({ type: 'confirm', callId: 'x', approved: true }).success).toBe(true);
  });
});

describe('micLabel', () => {
  it('says the microphone is off when it is off', () => {
    for (const status of VOICE_STATUSES) {
      expect(micLabel(false, status)).toBe('Voice off');
    }
  });

  /**
   * The regression this function exists for. Voice switched on with no socket
   * open used to read "Listening", so a microphone that had never been asked
   * for looked identical to one that was working.
   */
  it('never claims to be listening when nothing is connected', () => {
    expect(micLabel(true, 'idle')).toBe('Starting');
    expect(micLabel(true, 'connecting')).toBe('Connecting');
    expect(micLabel(true, 'offline')).toBe('Voice offline');
  });

  it('reports the live states', () => {
    expect(micLabel(true, 'listening')).toBe('Listening');
    expect(micLabel(true, 'thinking')).toBe('Thinking');
    expect(micLabel(true, 'speaking')).toBe('Speaking');
  });

  it('answers for every status', () => {
    for (const status of VOICE_STATUSES) {
      expect(micLabel(true, status)).toMatch(/\S/);
    }
  });
});

describe('the choose frame', () => {
  it('takes a tool id, or null for none of them', () => {
    expect(voiceInSchema.safeParse({ type: 'choose', callId: 'c1', toolId: 'apiwrapper.image' }).success).toBe(true);
    expect(voiceInSchema.safeParse({ type: 'choose', callId: 'c1', toolId: null }).success).toBe(true);
  });

  it('will not accept a choice with no call to attach it to', () => {
    expect(voiceInSchema.safeParse({ type: 'choose', toolId: 'x' }).success).toBe(false);
  });
});

describe('isShutdownCommand', () => {
  it('hears the ways Whisper writes it', () => {
    for (const said of ['Nova shutdown', 'Nova, shut down.', 'nova shut down now', 'Hey Nova, turn off.', 'Noah, shut down!', 'Nova go to sleep']) {
      expect(isShutdownCommand(said), said).toBe(true);
    }
  });

  it('is only the whole utterance, never a request that mentions it', () => {
    for (const said of ['Tell Nova to shut down the render', 'shut down', 'Nova, shut down the Flow job', 'what is nova']) {
      expect(isShutdownCommand(said), said).toBe(false);
    }
  });
});

describe('wakeWordOf', () => {
  it('wakes on her name at the start, and hands back the request', () => {
    expect(wakeWordOf('Nova, what is the weather?')).toEqual({ woke: true, rest: 'what is the weather?' });
    expect(wakeWordOf('Hey Nova stop the render')).toEqual({ woke: true, rest: 'stop the render' });
  });

  it('wakes on her name alone, with nothing to do yet', () => {
    expect(wakeWordOf('Nova.')).toEqual({ woke: true, rest: '' });
  });

  // tiny.en heard "Hi, Noah" for "Hi, Nova" on nova.
  it('accepts how Whisper spells her', () => {
    expect(wakeWordOf('Hi, Noah, how are you').woke).toBe(true);
  });

  // Groq writes her name in Devanagari when the sentence is Hindi (captured).
  it('wakes on her name in Devanagari', () => {
    expect(wakeWordOf('नमस्ते नुवा आज मौसम कैसा है?')).toEqual({ woke: true, rest: 'आज मौसम कैसा है?' });
    expect(wakeWordOf('नोवा, रेंडर रोक दो')).toEqual({ woke: true, rest: 'रेंडर रोक दो' });
  });

  it('does not wake on a name mid-sentence, or on a word that starts like it', () => {
    expect(wakeWordOf('so tell Nova later').woke).toBe(false);
    expect(wakeWordOf('Novartis shares fell').woke).toBe(false);
    expect(wakeWordOf('So my dinner is over there.').woke).toBe(false);
  });
});

describe('micLabel on standby', () => {
  it('asks for her name while listening on standby', () => {
    expect(micLabel(true, 'listening', true)).toBe('Say “Nova”');
    expect(micLabel(true, 'speaking', true)).toBe('Speaking');
  });
});
