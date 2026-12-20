import { describe, expect, it, vi } from 'vitest';
import { readUiHint } from '@homelab/shared';
import { resolveToolManifest, ToolPermanentError, ToolTransientError, type ToolContext } from '@homelab/tool-sdk';
import { classifyStatus, statedError } from './common.js';
import {
  buildGeminiTtsBody,
  extractGeminiAudio,
  geminiTtsUrl,
  promptOf,
  refusesRoute,
} from './gemini-request.js';
import { describeShape, ttsGeminiTool } from './gemini.js';
import { buildKokoroBody } from './kokoro-request.js';
import { ttsKokoroTool } from './kokoro.js';
import { GEMINI_PCM, pcmToWav, wavDurationSeconds } from './wav.js';

type Answer = { status?: number; headers?: Record<string, string>; body: unknown };

function ctx(answers: Array<Answer | ((url: string) => Answer)>, over: Partial<ToolContext> = {}): ToolContext {
  let call = 0;
  return {
    jobId: 'job-1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    storage: {} as ToolContext['storage'],
    http: {
      request: vi.fn(async (url: string) => {
        const next = answers[Math.min(call++, answers.length - 1)]!;
        const answer = typeof next === 'function' ? next(url) : next;
        return {
          status: answer.status ?? 200,
          statusText: 'OK',
          headers: answer.headers ?? {},
          url,
          redirects: [],
          durationMs: 5,
          body: Buffer.isBuffer(answer.body) ? answer.body : Buffer.from(JSON.stringify(answer.body)),
        };
      }),
    },
    signal: new AbortController().signal,
    workflowRunId: null,
    nodeId: null,
    credentials: { get: vi.fn(async () => ({ apiKey: 'AIza-x', baseUrl: 'http://kokoro:8880' })) },
    reportProgress: vi.fn(async () => undefined),
    saveArtifact: vi.fn(async (data: Buffer, options: { filename: string; mimeType: string }) => ({
      id: 'art-1',
      filename: options.filename,
      kind: 'AUDIO' as const,
      mimeType: options.mimeType,
      bytes: data.length,
    })),
    readArtifact: vi.fn(),
    ...over,
  } as unknown as ToolContext;
}

describe('pcmToWav', () => {
  it('writes the 44-byte RIFF header Gemini leaves off', () => {
    const pcm = Buffer.alloc(48_000); // one second at 24 kHz, 16-bit mono
    const wav = pcmToWav(pcm, GEMINI_PCM);
    expect(wav.length).toBe(44 + 48_000);
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.toString('ascii', 8, 16)).toBe('WAVEfmt ');
    expect(wav.readUInt16LE(20)).toBe(1); // PCM
    expect(wav.readUInt16LE(22)).toBe(1); // mono
    expect(wav.readUInt32LE(24)).toBe(24_000);
    expect(wav.readUInt32LE(28)).toBe(48_000); // byte rate
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.toString('ascii', 36, 40)).toBe('data');
    expect(wav.readUInt32LE(40)).toBe(48_000);
    expect(wav.readUInt32LE(4)).toBe(36 + 48_000);
  });

  it('reads the duration back from the header, and refuses anything that is not a WAV', () => {
    expect(wavDurationSeconds(pcmToWav(Buffer.alloc(72_000), GEMINI_PCM))).toBe(1.5);
    expect(wavDurationSeconds(Buffer.from('ID3 not a wav at all, honestly, no really it is not'))).toBeNull();
    expect(wavDurationSeconds(Buffer.alloc(10))).toBeNull();
  });

  it('measures a streamed WAV whose header lies about its size, as Kokoro writes them', () => {
    // RIFF size 0xFFFFFFFF, a LIST chunk before the data, and a data size of
    // 0xFFFFFFFF: the bytes that are there are the audio.
    const pcm = Buffer.alloc(48_000);
    const canonical = pcmToWav(pcm, GEMINI_PCM);
    const list = Buffer.alloc(8 + 26);
    list.write('LIST', 0, 'ascii');
    list.writeUInt32LE(26, 4);
    const data = Buffer.alloc(8);
    data.write('data', 0, 'ascii');
    data.writeUInt32LE(0xffffffff, 4);
    const streamed = Buffer.concat([canonical.subarray(0, 36), list, data, pcm]);
    streamed.writeUInt32LE(0xffffffff, 4);
    expect(wavDurationSeconds(streamed)).toBe(1);
  });
});

describe('Gemini request', () => {
  it('prefixes the style as the instruction Google documents', () => {
    expect(promptOf({ text: 'Hello', style: 'cheerfully' })).toBe('Say cheerfully: Hello');
    expect(promptOf({ text: 'Hello' })).toBe('Hello');
  });

  it('builds the Interactions shape, single and two-speaker', () => {
    const single = buildGeminiTtsBody('interactions', { model: 'm', text: 'Hi', speakers: [{ voice: 'Kore' }] });
    expect(single).toEqual({
      model: 'm',
      input: 'Hi',
      response_format: { type: 'audio' },
      generation_config: { speech_config: [{ voice: 'Kore' }] },
    });
    const two = buildGeminiTtsBody('interactions', {
      model: 'm',
      text: 'A: hi\nB: hello',
      speakers: [{ name: 'A', voice: 'Kore' }, { name: 'B', voice: 'Puck' }],
    });
    expect((two['generation_config'] as { speech_config: unknown }).speech_config).toEqual([
      { speaker: 'A', voice: 'Kore' },
      { speaker: 'B', voice: 'Puck' },
    ]);
  });

  it('builds the generateContent shape with responseModalities AUDIO', () => {
    const body = buildGeminiTtsBody('generateContent', { model: 'm', text: 'Hi', speakers: [{ voice: 'Leda' }] });
    expect(body['generationConfig']).toEqual({
      responseModalities: ['AUDIO'],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Leda' } } },
    });
    expect(geminiTtsUrl('https://g/v1beta', 'generateContent', 'gemini-2.5-flash-preview-tts')).toBe(
      'https://g/v1beta/models/gemini-2.5-flash-preview-tts:generateContent',
    );
    expect(geminiTtsUrl('https://g/v1beta', 'interactions', 'x')).toBe('https://g/v1beta/interactions');
  });

  /**
   * The Interactions answer, as Google actually sent it on 2026-09-17 for
   * `gemini-2.5-flash-preview-tts` (blob elided). The audio is under
   * `steps[].content[]`, not `output_audio` — the shape the node was written
   * against and Google never sent. That mismatch made every successful
   * Interactions reply read as "answered without audio", permanent, blaming
   * the model.
   */
  const INTERACTIONS_ANSWER = {
    id: 'v1_x',
    status: 'completed',
    steps: [
      {
        type: 'model_output',
        content: [{ type: 'audio', data: 'QUJD', sample_rate: 24000, mime_type: 'audio/L16;codec=pcm;rate=24000' }],
      },
    ],
    object: 'interaction',
    model: 'gemini-2.5-flash-preview-tts',
  };

  it('finds the audio where the Interactions route really puts it', () => {
    expect(extractGeminiAudio(INTERACTIONS_ANSWER)).toEqual({ data: 'QUJD', mimeType: 'audio/L16;codec=pcm;rate=24000' });
  });

  it('finds the audio in a generateContent answer', () => {
    expect(
      extractGeminiAudio({ candidates: [{ content: { parts: [{ inlineData: { data: 'QUJD', mimeType: 'audio/L16;codec=pcm;rate=24000' } }] } }] })?.data,
    ).toBe('QUJD');
  });

  it('is null when the model spoke in text — the thing the remediation is for', () => {
    expect(extractGeminiAudio({ candidates: [{ content: { parts: [{ text: 'I cannot speak' }] } }] })).toBeNull();
    expect(extractGeminiAudio({ steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Hello' }] }] })).toBeNull();
  });

  it('skips a thought step and takes the audio from the output step', () => {
    // A thinking model may put a `thought` step first; the audio is still in model_output.
    const answer = {
      steps: [
        { type: 'thought', content: [{ type: 'text', text: 'planning…' }] },
        { type: 'model_output', content: [{ type: 'audio', data: 'QUJD', mime_type: 'audio/L16;codec=pcm;rate=24000' }] },
      ],
    };
    expect(extractGeminiAudio(answer)?.data).toBe('QUJD');
  });

  it('produces a WAV from a real Interactions answer, end to end', async () => {
    // Regression for the 2026-09-17 failure: 200 with audio, node said no audio.
    const pcm = Buffer.alloc(4800, 0).toString('base64');
    const answer = { ...INTERACTIONS_ANSWER, steps: [{ type: 'model_output', content: [{ type: 'audio', data: pcm, mime_type: 'audio/L16;codec=pcm;rate=24000' }] }] };
    const context = ctx([{ body: answer }]);
    const result = (await ttsGeminiTool.execute(
      ttsGeminiTool.inputSchema.parse({ account: 'cred', model: 'gemini-2.5-flash-preview-tts', text: 'Hi there brother', mode: 'single', voice: 'Kore' }),
      context,
    )) as { output: { durationSeconds: number | null; model: string } };
    expect(result.output.model).toBe('gemini-2.5-flash-preview-tts');
    expect(result.output.durationSeconds).toBeCloseTo(0.1, 2);
    // One request: the first route answered, so the second was never needed.
    expect((context.http.request as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });

  it('moves to the other route only when the refusal is about the route', () => {
    expect(refusesRoute(404, undefined)).toBe(true);
    expect(refusesRoute(400, 'Unknown name "response_format": Cannot find field.')).toBe(true);
    expect(refusesRoute(400, 'API key not valid. Please pass a valid API key.')).toBe(false);
    expect(refusesRoute(429, 'quota')).toBe(false);
  });
});

describe('errors', () => {
  it('sends a key problem to a person and a rate limit to the scheduler with its wait', () => {
    expect(() => classifyStatus('Gemini', 401, {}, undefined)).toThrow(ToolPermanentError);
    const limited = (() => {
      try {
        classifyStatus('Gemini', 429, { 'retry-after': '42' }, 'Quota exceeded');
      } catch (error) {
        return error as ToolTransientError;
      }
      return null;
    })();
    expect(limited).toBeInstanceOf(ToolTransientError);
    expect(limited?.retryAfterMs).toBe(42_000);
    expect(() => classifyStatus('Kokoro', 503, {}, undefined)).toThrow(ToolTransientError);
    expect(() => classifyStatus('Kokoro', 400, {}, "Voice 'x' not found")).toThrow(ToolPermanentError);
  });

  it('reads the message wherever a provider puts it', () => {
    expect(statedError({ error: { message: 'a' } })).toBe('a');
    expect(statedError({ detail: { error: 'validation_error', message: 'b' } })).toBe('b');
    expect(statedError({ detail: 'c' })).toBe('c');
    expect(statedError('nope')).toBeUndefined();
  });
});

describe('tts.gemini', () => {
  const input = (over: Record<string, unknown> = {}) =>
    ttsGeminiTool.inputSchema.parse({ account: 'cred', model: 'gemini-2.5-flash-preview-tts', text: 'Namaste', ...over });

  it('describes itself cleanly: no $defs, every hint parses, the voice list is inline', () => {
    const manifest = resolveToolManifest(ttsGeminiTool);
    expect(JSON.stringify(manifest.inputSchema)).not.toContain('$defs');
    const properties = (manifest.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties;
    for (const [field, property] of Object.entries(properties)) {
      if (property['x-ui']) expect(readUiHint(property), field).not.toBeNull();
    }
    expect((properties['voice']!['x-ui'] as { options: unknown[] }).options.length).toBe(30);
    expect((properties['model']!['x-ui'] as { optionsSource: string }).optionsSource).toBe('gemini-tts-models');
  });

  it('speaks on the documented route, wraps the PCM as WAV, and reports the length', async () => {
    const pcm = Buffer.alloc(24_000); // half a second
    // The shape Google sends, not the one the node was first written against —
    // this fixture passing on `output_audio` is how the bug shipped.
    const context = ctx([
      { body: { steps: [{ type: 'model_output', content: [{ type: 'audio', data: pcm.toString('base64'), mime_type: 'audio/L16;codec=pcm;rate=24000' }] }] } },
    ]);
    const result = (await ttsGeminiTool.execute(input({ style: 'warmly', voice: 'Sulafat' }), context)) as {
      output: { audio: { mimeType: string; size: number }; durationSeconds: number; voice: string };
      metadata: { route: string; tier: string };
    };
    const request = context.http.request as ReturnType<typeof vi.fn>;
    expect(String(request.mock.calls[0]![0])).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
    expect(request.mock.calls[0]![1].headers['x-goog-api-key']).toBe('AIza-x');
    expect(JSON.parse(String(request.mock.calls[0]![1].body)).input).toBe('Say warmly: Namaste');
    expect(result.output.audio).toMatchObject({ mimeType: 'audio/wav', size: 44 + 24_000 });
    expect(result.output.durationSeconds).toBe(0.5);
    expect(result.output.voice).toBe('Sulafat');
    expect(result.metadata).toMatchObject({ route: 'interactions', tier: 'free' });
  });

  it('falls back to generateContent when the Interactions route does not know the field', async () => {
    const pcm = Buffer.alloc(4800);
    const context = ctx([
      { status: 400, body: { error: { message: 'Unknown name "response_format": Cannot find field.' } } },
      { body: { candidates: [{ content: { parts: [{ inlineData: { data: pcm.toString('base64'), mimeType: 'audio/L16;codec=pcm;rate=24000' } }] } }] } },
    ]);
    const result = (await ttsGeminiTool.execute(input(), context)) as { metadata: { route: string } };
    const request = context.http.request as ReturnType<typeof vi.fn>;
    expect(String(request.mock.calls[1]![0])).toContain(':generateContent');
    expect(result.metadata.route).toBe('generateContent');
  });

  it('refuses the paid Pro TTS model without allowPaid, before any request', async () => {
    const context = ctx([]);
    const error = await ttsGeminiTool.execute(input({ model: 'gemini-2.5-pro-preview-tts' }), context).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ToolPermanentError);
    expect(context.http.request).not.toHaveBeenCalled();
  });

  it('fails plainly when a chat model answers with words', async () => {
    const context = ctx([{ body: { candidates: [{ content: { parts: [{ text: 'Hello!' }] } }] } }]);
    const error = await ttsGeminiTool.execute(input(), context).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ToolPermanentError);
    // It quotes what the model said, so the operator can see it is a chat model.
    expect((error as ToolPermanentError).message).toMatch(/answered in text.*"Hello!"/);
  });
});

describe('tts.kokoro', () => {
  const input = (over: Record<string, unknown> = {}) => ttsKokoroTool.inputSchema.parse({ account: 'k', text: 'नमस्ते', ...over });

  it('derives the language from the voice, and lets an explicit one win', () => {
    expect(buildKokoroBody({ text: 'x', voice: 'hf_alpha', speed: 1, format: 'mp3' })).toMatchObject({ voice: 'hf_alpha', lang_code: 'h', response_format: 'mp3' });
    expect(buildKokoroBody({ text: 'x', voice: 'hf_alpha', language: 'a', speed: 1.2, format: 'wav' })).toMatchObject({ lang_code: 'a', speed: 1.2 });
    expect(buildKokoroBody({ text: 'x', speed: 1, format: 'mp3' })).toMatchObject({ voice: 'af_heart', lang_code: 'a' });
  });

  it('posts to the server the credential names and stores what comes back', async () => {
    const context = ctx([{ body: Buffer.from('ID3mp3bytes') }]);
    const result = (await ttsKokoroTool.execute(input({ voice: 'hm_omega' }), context)) as {
      output: { audio: { mimeType: string; filename: string }; durationSeconds: number | null; voice: string };
    };
    const request = context.http.request as ReturnType<typeof vi.fn>;
    expect(String(request.mock.calls[0]![0])).toBe('http://kokoro:8880/v1/audio/speech');
    expect(JSON.parse(String(request.mock.calls[0]![1].body))).toMatchObject({ model: 'kokoro', voice: 'hm_omega', lang_code: 'h' });
    expect(result.output.audio).toMatchObject({ mimeType: 'audio/mpeg', filename: 'speech-job-1.mp3' });
    expect(result.output.durationSeconds).toBeNull();
    expect(result.output.voice).toBe('hm_omega');
  });

  it('measures a WAV exactly', async () => {
    const context = ctx([{ body: pcmToWav(Buffer.alloc(48_000), GEMINI_PCM) }]);
    const result = (await ttsKokoroTool.execute(input({ format: 'wav' }), context)) as { output: { durationSeconds: number | null } };
    expect(result.output.durationSeconds).toBe(1);
  });

  it("reads Kokoro's refusal from its `detail` envelope", async () => {
    const context = ctx([{ status: 400, body: { detail: { error: 'validation_error', message: "Voice 'zz' not found" } } }]);
    const error = await ttsKokoroTool.execute(input({ voice: 'zz' }), context).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ToolPermanentError);
    expect((error as Error).message).toContain("Voice 'zz' not found");
  });

  it('takes one slot at a time on the server, and describes itself cleanly', () => {
    const manifest = resolveToolManifest(ttsKokoroTool);
    expect(manifest.resources?.concurrency).toBe(1);
    expect(JSON.stringify(manifest.inputSchema)).not.toContain('$defs');
  });
});

describe('when Gemini answers 200 without audio', () => {
  it('quotes the text a chat model spoke, so the operator sees the model is wrong', async () => {
    const context = ctx([{ body: { candidates: [{ content: { parts: [{ text: 'I am a text model and cannot produce audio.' }] } }] } }]);
    await expect(
      ttsGeminiTool.execute(ttsGeminiTool.inputSchema.parse({ account: 'cred', model: 'gemini-2.5-flash-preview-tts', text: 'Hi', mode: 'single', voice: 'Kore' }), context),
    ).rejects.toThrow(/answered in text.*cannot produce audio/);
  });

  it('names the unknown shape when nothing was spoken, and points at the parser not the model', async () => {
    // The 2026-09-17 failure, had the parser not been fixed: a real answer in
    // a shape the node did not know must not be blamed on the model.
    const context = ctx([{ body: { brand_new_field: [{ data: 'QUJD' }] } }]);
    await expect(
      ttsGeminiTool.execute(ttsGeminiTool.inputSchema.parse({ account: 'cred', model: 'gemini-2.5-flash-preview-tts', text: 'Hi', mode: 'single', voice: 'Kore' }), context),
    ).rejects.toThrow(/shape this node does not recognise \(brand_new_field\[1\]\{data\}\)/);
  });
});

describe('describeShape', () => {
  it('summarises keys and one level of nesting, never a blob', () => {
    expect(describeShape({ steps: [{ type: 'model_output', content: [] }], model: 'x' })).toBe('steps[1]{type,content} model');
    expect(describeShape({ a: { b: 1 } })).toBe('a{b}');
  });
});
