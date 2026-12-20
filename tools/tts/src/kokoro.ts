import { z } from 'zod';
import { credential, defineTool, ToolPermanentError, ui } from '@homelab/tool-sdk';
import { KOKORO_LANGUAGES, toolResult } from '@homelab/shared';
import { classifyStatus, MAX_TEXT, statedError, ttsOutputSchema } from './common.js';
import { buildKokoroBody, kokoroBaseUrl } from './kokoro-request.js';
import { wavDurationSeconds } from './wav.js';

/**
 * Speech from the lab's own Kokoro server.
 *
 * An 82M-parameter open model, run on the CPU beside the database: no quota,
 * no key, nothing leaves the machine, and a thirty-second Hindi voiceover
 * takes a few seconds on two cores. English, Hindi and seven other languages,
 * each with its own voices — the voice picks the language unless overridden.
 *
 * The server is a compose service reached through `ctx.http`, so its private
 * hostname must be in `HTTP_ALLOWED_HOSTS`; the deploy adds it and the
 * credential's Test says so when it is missing.
 */

const inputSchema = z.object({
  account: credential('kokoro', { label: 'Kokoro server' }),

  text: ui(z.string().min(1).max(MAX_TEXT).describe('What to say'), { control: 'textarea' }),

  voice: ui(z.string().max(60).optional().describe('The voice. af_heart when left empty; Hindi voices start with hf_ and hm_.'), {
    control: 'searchable-select',
    optionsSource: 'kokoro-voices',
    optionsParams: { credentialId: 'account' },
    allowCustom: true,
  }),

  language: ui(z.string().max(1).optional().describe('Override the language the voice implies'), {
    control: 'select',
    options: KOKORO_LANGUAGES.map((language) => ({ value: language.code, label: language.label })),
  }),

  speed: z.number().min(0.5).max(2).default(1).describe('Playback rate — 1 is natural'),

  format: ui(z.enum(['mp3', 'wav']).default('mp3').describe('MP3 for a small file, WAV for an exact length'), {
    control: 'select',
  }),
});

export const ttsKokoroTool = defineTool({
  id: 'tts.kokoro',
  name: 'Kokoro Speech',
  version: '1.0.0',
  description: 'Text to speech on the lab\'s own Kokoro server — free, local, English and Hindi among nine languages.',
  category: 'audio',
  inputSchema,
  outputSchema: ttsOutputSchema,
  // CPU synthesis of five thousand characters on two cores is minutes.
  timeoutMs: 20 * 60_000,
  retry: { attempts: 3, backoffMs: 5000 },
  idempotent: true,
  // One synthesis at a time: the server is two cores and a second request
  // only makes both slower.
  resources: { concurrency: 1 },
  node: { icon: 'AudioLines', brand: 'kokoro', label: 'Kokoro Speech' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const values = await ctx.credentials.get(input.account, 'kokoro');
    const baseUrl = kokoroBaseUrl(values);
    if (!baseUrl) {
      throw new ToolPermanentError('The Kokoro credential has no base URL.', undefined, {
        remediation: 'Set it in Settings → Integrations — http://localhost:8880 under pnpm dev, http://kokoro:8880 on the server.',
      });
    }
    const started = Date.now();
    const body = buildKokoroBody(input);

    await ctx.reportProgress(15, `Speaking ${input.text.length} characters`);
    const response = await ctx.http.request(`${baseUrl}/v1/audio/speech`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: input.format === 'mp3' ? 'audio/mpeg' : 'audio/wav',
        ...(values['apiKey'] ? { authorization: `Bearer ${values['apiKey']}` } : {}),
      },
      body: JSON.stringify(body),
      signal: ctx.signal,
      timeoutMs: 19 * 60_000,
      maxResponseBytes: 256 * 1024 * 1024,
    });

    const bytes = response.body ?? Buffer.alloc(0);
    if (response.status !== 200) {
      let payload: unknown = null;
      try {
        payload = JSON.parse(bytes.toString('utf8'));
      } catch {
        // A non-JSON refusal is described by its status alone.
      }
      classifyStatus('Kokoro', response.status, response.headers, statedError(payload));
    }
    if (bytes.length === 0) throw new ToolPermanentError('Kokoro answered with no audio.');

    await ctx.reportProgress(85, 'Storing the audio');
    const mimeType = input.format === 'mp3' ? 'audio/mpeg' : 'audio/wav';
    const stored = await ctx.saveArtifact(bytes, {
      filename: `speech-${ctx.jobId}.${input.format}`,
      kind: 'AUDIO',
      mimeType,
      metadata: { provider: 'kokoro', voice: String(body['voice']), language: body['lang_code'] ?? null },
    });
    const durationSeconds = input.format === 'wav' ? wavDurationSeconds(bytes) : null;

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
        model: 'kokoro',
        voice: String(body['voice']),
      },
      {
        metadata: { voice: body['voice'], language: body['lang_code'] ?? null, speed: input.speed },
        metrics: { durationMs: Date.now() - started, characters: input.text.length, bytes: bytes.length },
      },
    );
  },
});
