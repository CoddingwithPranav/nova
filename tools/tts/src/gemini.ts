import { z } from 'zod';
import { credential, defineTool, ToolPermanentError, ToolTransientError, ui } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import { assertAffordable, GEMINI_BASE, geminiHeaders, geminiProvider } from '@homelab/ai-providers';
import { classifyStatus, MAX_TEXT, statedError, ttsOutputSchema } from './common.js';
import {
  buildGeminiTtsBody,
  extractGeminiAudio,
  GEMINI_DEFAULT_VOICE,
  GEMINI_TTS_ROUTES,
  GEMINI_VOICES,
  geminiTtsUrl,
  refusesRoute,
  type GeminiTtsRoute,
} from './gemini-request.js';
import { GEMINI_PCM, pcmToWav, wavDurationSeconds } from './wav.js';

/**
 * Speech from Gemini, with an AI Studio key.
 *
 * Thirty prebuilt voices, a hundred languages detected from the text, and a
 * style steered by prose — "Say cheerfully:" is the whole API for tone. Two
 * speakers are one call: name them, write their lines as `Name: …`, and the
 * model voices the exchange.
 *
 * The free tier covers both Flash TTS models; the Pro one is paid and the
 * node refuses it without `allowPaid`, at execute time, like every model
 * choice in this lab. What comes back is raw PCM, wrapped as WAV here; an
 * MP3 is the FFmpeg node's `convert`, one step on.
 */

const VOICE_OPTIONS = GEMINI_VOICES.map((voice) => ({ value: voice.value, label: voice.label }));

const inputSchema = z.object({
  account: credential('gemini', { label: 'Google AI Studio account' }),

  model: ui(z.string().min(1).describe('Which Gemini speech model. Flash TTS is free; Pro TTS is paid.'), {
    control: 'searchable-select',
    optionsSource: 'gemini-tts-models',
    optionsParams: { credentialId: 'account' },
  }),

  text: ui(
    z.string().min(1).max(MAX_TEXT).describe('What to say. For two speakers, one line per turn as "Name: words".'),
    { control: 'textarea' },
  ),

  style: z
    .string()
    .max(200)
    .optional()
    .describe('How to say it — "cheerfully, fast, like a sports commentator". Prefixed as an instruction.'),

  mode: ui(z.enum(['single', 'dialogue']).default('single').describe('One voice, or two named speakers'), {
    control: 'select',
    options: [
      { value: 'single', label: 'One voice' },
      { value: 'dialogue', label: 'Two speakers' },
    ],
  }),

  voice: ui(z.string().max(40).optional().describe('The voice. Kore when left empty.'), {
    control: 'select',
    options: VOICE_OPTIONS,
    showWhen: { field: 'mode', equals: ['single'] },
  }),

  speakerA: ui(z.string().max(40).optional().describe('First speaker\'s name, as it appears in the text'), {
    showWhen: { field: 'mode', equals: ['dialogue'] },
  }),
  voiceA: ui(z.string().max(40).optional().describe('First speaker\'s voice'), {
    control: 'select',
    options: VOICE_OPTIONS,
    showWhen: { field: 'mode', equals: ['dialogue'] },
  }),
  speakerB: ui(z.string().max(40).optional().describe('Second speaker\'s name'), {
    showWhen: { field: 'mode', equals: ['dialogue'] },
  }),
  voiceB: ui(z.string().max(40).optional().describe('Second speaker\'s voice'), {
    control: 'select',
    options: VOICE_OPTIONS,
    showWhen: { field: 'mode', equals: ['dialogue'] },
  }),

  allowPaid: z
    .boolean()
    .default(false)
    .describe('Permit a model that is not free. Off, a paid or unverified model fails the node.'),
});

/** 5,000 characters is a few minutes of speech: ~15 MB of PCM, ~20 MB as base64 JSON. */
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

export const ttsGeminiTool = defineTool({
  id: 'tts.gemini',
  name: 'Gemini Speech',
  version: '1.0.0',
  description: 'Text to speech with Gemini — thirty voices, any language, a style in plain words. WAV out.',
  category: 'audio',
  inputSchema,
  outputSchema: ttsOutputSchema,
  timeoutMs: 300_000,
  retry: { attempts: 3, backoffMs: 4000 },
  idempotent: true,
  node: { icon: 'AudioLines', brand: 'gemini', label: 'Gemini Speech' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const credentials = await ctx.credentials.get(input.account, 'gemini');
    const started = Date.now();

    const tier = await assertAffordable(geminiProvider, input.model, input.allowPaid, {
      http: ctx.http,
      credentials: { ...credentials },
      signal: ctx.signal,
    });

    const speakers =
      input.mode === 'dialogue'
        ? [
            { name: input.speakerA?.trim() || 'Speaker 1', voice: input.voiceA || GEMINI_DEFAULT_VOICE },
            { name: input.speakerB?.trim() || 'Speaker 2', voice: input.voiceB || 'Puck' },
          ]
        : [{ voice: input.voice || GEMINI_DEFAULT_VOICE }];
    const request = { model: input.model, text: input.text, style: input.style, speakers };

    await ctx.reportProgress(15, 'Asking Gemini to speak');

    let pcm: Buffer | null = null;
    let route: GeminiTtsRoute = GEMINI_TTS_ROUTES[0]!;
    let mimeType: string | null = null;
    for (const [index, candidate] of GEMINI_TTS_ROUTES.entries()) {
      const response = await ctx.http.request(geminiTtsUrl(GEMINI_BASE, candidate, input.model), {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...geminiHeaders(credentials) },
        body: JSON.stringify(buildGeminiTtsBody(candidate, request)),
        signal: ctx.signal,
        timeoutMs: 240_000,
        maxResponseBytes: MAX_RESPONSE_BYTES,
      });
      const raw = (response.body ?? Buffer.alloc(0)).toString('utf8');
      let payload: unknown = null;
      try {
        payload = raw ? JSON.parse(raw) : null;
      } catch {
        if (response.status === 200) throw new ToolTransientError('Gemini returned a body that was not JSON');
      }
      if (response.status !== 200) {
        const stated = statedError(payload);
        // The documented route and the older one are tried in turn; only a
        // refusal that names the route — not the text, not the key — moves on.
        if (index < GEMINI_TTS_ROUTES.length - 1 && refusesRoute(response.status, stated)) {
          ctx.logger.info(`Gemini's ${candidate} route refused this model (${stated ?? response.status}); trying the other`);
          continue;
        }
        classifyStatus('Gemini', response.status, response.headers, stated);
      }
      const audio = extractGeminiAudio(payload);
      if (!audio) {
        // Two very different things land here, and the operator needs to know
        // which. A model that *spoke in text* is the prompt's or the model's
        // fault. A 200 whose shape the parser does not know is the contract
        // having moved — which is what happened on 2026-09-17, when every
        // successful Interactions reply was called "no audio" and blamed on
        // the model. Say what came back, so the next drift is one glance and
        // not an SSH session.
        const spoken = spokenText(payload);
        const shape = describeShape(payload);
        ctx.logger.warn(`Gemini's ${candidate} route answered 200 without audio the node could read`, { shape, spoken: spoken?.slice(0, 200) ?? null });
        throw new ToolPermanentError(
          spoken
            ? `Gemini answered in text rather than speech: "${spoken.slice(0, 120)}${spoken.length > 120 ? '…' : ''}"`
            : `Gemini answered 200 on its ${candidate} route in a shape this node does not recognise (${shape}).`,
          undefined,
          {
            remediation: spoken
              ? 'Pick a speech model — a chat model answers a TTS request with text — or give the text a style so the speech classifier engages.'
              : 'The API contract has probably moved. Compare the answer against extractGeminiAudio in tools/tts/src/gemini-request.ts.',
          },
        );
      }
      route = candidate;
      mimeType = audio.mimeType;
      pcm = Buffer.from(audio.data, 'base64');
      break;
    }
    if (!pcm) throw new ToolTransientError('Gemini answered on neither speech route');

    await ctx.reportProgress(80, 'Writing the WAV');
    // Gemini says `audio/L16;codec=pcm;rate=24000`; anything else it might
    // say one day is still stored, but as what it claims to be.
    const isPcm = !mimeType || /L16|pcm/i.test(mimeType);
    const bytes = isPcm ? pcmToWav(pcm, GEMINI_PCM) : pcm;
    const stored = await ctx.saveArtifact(bytes, {
      filename: `speech-${ctx.jobId}.${isPcm ? 'wav' : 'bin'}`,
      kind: 'AUDIO',
      mimeType: isPcm ? 'audio/wav' : mimeType!,
      metadata: { provider: 'gemini', model: input.model, voice: speakers.map((s) => s.voice).join('+'), route },
    });
    const durationSeconds = isPcm ? wavDurationSeconds(bytes) : null;

    await ctx.reportProgress(100, durationSeconds ? `${durationSeconds.toFixed(1)} s of speech` : 'Done');
    return toolResult(
      {
        audio: {
          type: 'file' as const,
          artifactId: stored.id,
          filename: stored.filename,
          mimeType: stored.mimeType,
          size: stored.bytes,
          previewable: true,
        },
        durationSeconds,
        characters: input.text.length,
        model: input.model,
        voice: speakers.map((speaker) => speaker.voice).join(' + '),
      },
      {
        metadata: { tier, route, style: input.style ?? null },
        metrics: { durationMs: Date.now() - started, characters: input.text.length, audioSeconds: durationSeconds ?? 0 },
      },
    );
  },
});

/** Any prose the model returned instead of audio, from either route's shape. */
export function spokenText(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const body = payload as {
    steps?: Array<{ content?: Array<{ type?: unknown; text?: unknown }> }>;
    candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }>;
  };
  const pieces: string[] = [];
  for (const step of body.steps ?? []) {
    for (const part of step.content ?? []) if (typeof part.text === 'string') pieces.push(part.text);
  }
  for (const part of body.candidates?.[0]?.content?.parts ?? []) if (typeof part.text === 'string') pieces.push(part.text);
  const text = pieces.join(' ').trim();
  return text.length > 0 ? text : null;
}

/** The top-level keys and the first nesting, enough to recognise a moved contract without logging a blob. */
export function describeShape(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return typeof payload;
  const body = payload as Record<string, unknown>;
  return Object.entries(body)
    .map(([key, value]) => {
      if (Array.isArray(value)) {
        const first = value[0];
        const inner = first && typeof first === 'object' ? Object.keys(first as object).join(',') : typeof first;
        return `${key}[${value.length}]{${inner}}`;
      }
      if (value && typeof value === 'object') return `${key}{${Object.keys(value as object).join(',')}}`;
      return key;
    })
    .join(' ');
}
