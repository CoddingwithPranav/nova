import { z } from 'zod';
import { defineTool, ToolPermanentError, ToolTransientError, ui } from '@homelab/tool-sdk';
import { isTransientStatus, NOVA_VOICES, toolResult } from '@homelab/shared';
import { MAX_TEXT, statedError, ttsOutputSchema } from './common.js';
import { wavDurationSeconds } from './wav.js';

/**
 * Speech from the lab's Piper container — the one Nova speaks through.
 *
 * Free, local and fast: ~RTF 0.02 on two cores, against Kokoro's 1.2–1.5, so
 * a long script is seconds rather than minutes. Less expressive than Kokoro or
 * Gemini; the voice for a notification, a draft or a long read-out.
 *
 * The voices offered are the ones baked into the image (`docker/Dockerfile.piper`
 * reads `NOVA_VOICES`), so a choice never waits on a download. A custom id is
 * allowed for a voice added to the image later.
 *
 * `PIPER_URL` is the same variable the API reads: `http://piper:5000` on the
 * compose network, `http://localhost:8891` under `pnpm dev`. Its host is
 * private, so it must be in `HTTP_ALLOWED_HOSTS` — the deploy adds `piper`.
 */

export const PIPER_VOICE_OPTIONS = [
  ...NOVA_VOICES.map((voice) => ({ value: voice.id, label: `${voice.label} — ${voice.description}` })),
  { value: 'hi_IN-pratham-medium', label: 'Pratham — Hindi' },
  { value: 'en_US-lessac-medium', label: 'Lessac (medium) — American' },
];

export function piperBaseUrl(): string {
  return (process.env['PIPER_URL'] || 'http://piper:5000').replace(/\/+$/, '');
}

const inputSchema = z.object({
  text: ui(z.string().min(1).max(MAX_TEXT).describe('What to say'), { control: 'textarea' }),

  voice: ui(z.string().max(80).default('en_GB-alan-medium').describe('The voice. Hindi text wants Pratham.'), {
    control: 'searchable-select',
    options: PIPER_VOICE_OPTIONS,
    allowCustom: true,
  }),

  speed: z.number().min(0.5).max(2).default(1).describe('Playback rate — 1 is natural'),
});

export const ttsPiperTool = defineTool({
  id: 'tts.piper',
  name: 'Piper Speech',
  version: '1.0.0',
  description: 'Text to speech on the lab\'s own Piper server — free, local and fast, the voice Nova speaks in.',
  category: 'audio',
  inputSchema,
  outputSchema: ttsOutputSchema,
  timeoutMs: 5 * 60_000,
  retry: { attempts: 3, backoffMs: 3000 },
  idempotent: true,
  // Nova's live voice shares this server; one render at a time leaves it room.
  resources: { concurrency: 1 },
  node: { icon: 'AudioLines', label: 'Piper Speech' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const started = Date.now();
    await ctx.reportProgress(15, `Speaking ${input.text.length} characters`);

    const response = await ctx.http.request(`${piperBaseUrl()}/synthesize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'audio/wav' },
      // Piper takes a *length* scale: the reciprocal of a speed.
      body: JSON.stringify({ text: input.text, voice: input.voice, length_scale: 1 / input.speed }),
      signal: ctx.signal,
      timeoutMs: 4 * 60_000,
      maxResponseBytes: 256 * 1024 * 1024,
    });

    const bytes = response.body ?? Buffer.alloc(0);
    if (response.status !== 200) {
      let payload: unknown = null;
      try {
        payload = JSON.parse(bytes.toString('utf8'));
      } catch {
        // Described by its status alone.
      }
      const stated = statedError(payload);
      if (isTransientStatus(response.status)) throw new ToolTransientError(stated ?? `Piper answered ${response.status}`);
      throw new ToolPermanentError(stated ?? `Piper answered ${response.status}`, undefined, {
        remediation: 'Pick one of the listed voices — a custom id must be baked into the piper image.',
      });
    }
    if (bytes.length <= 44) throw new ToolPermanentError('Piper answered with no audio.');

    await ctx.reportProgress(85, 'Storing the audio');
    const stored = await ctx.saveArtifact(bytes, {
      filename: `speech-${ctx.jobId}.wav`,
      kind: 'AUDIO',
      mimeType: 'audio/wav',
      metadata: { provider: 'piper', voice: input.voice },
    });
    const durationSeconds = wavDurationSeconds(bytes);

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
        model: 'piper',
        voice: input.voice,
      },
      {
        metadata: { voice: input.voice, speed: input.speed },
        metrics: { durationMs: Date.now() - started, characters: input.text.length, bytes: bytes.length },
      },
    );
  },
});
