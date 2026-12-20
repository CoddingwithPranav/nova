import { z } from 'zod';
import {
  artifactIdOf,
  credential,
  defineTool,
  fileReference,
  ToolPermanentError,
  ToolTransientError,
  ui,
} from '@homelab/tool-sdk';
import { isTransientStatus, rateLimitWait, toolResult } from '@homelab/shared';
import { buildMultipart } from './multipart.js';

/**
 * Transcribe an audio or video file.
 *
 * The mirror image of the Kaggle TTS node, and named so nobody confuses the
 * two: that one is text-to-speech, this one is speech-to-text.
 *
 * Hosted rather than local. Whisper on this machine would claim VRAM the
 * scheduler has to ration for work that has no alternative, and Groq runs the
 * same model far faster than the lab can. The provider is behind the ordinary
 * credential mechanism, so swapping it later is a credential and an endpoint.
 */

const MODELS = [
  { value: 'whisper-large-v3-turbo', label: 'Whisper Large v3 Turbo — fastest' },
  { value: 'whisper-large-v3', label: 'Whisper Large v3 — most accurate' },
] as const;

const ENDPOINT = 'https://api.groq.com/openai/v1/audio/transcriptions';

/**
 * Groq's limit is 25 MB on the free tier and 100 MB on the dev tier.
 *
 * Checked against the artifact's recorded size *before* the upload starts, so
 * an oversized file fails in a second with a remediation rather than after
 * several minutes of transfer.
 */
const MAX_BYTES = 25 * 1024 * 1024;


const inputSchema = z.object({
  apiKey: credential('groq', { label: 'Groq account' }),

  file: fileReference({ kinds: ['AUDIO', 'VIDEO'], describe: 'An audio or video file' }),

  model: ui(
    z.enum(MODELS.map((model) => model.value) as [string, ...string[]])
      .default('whisper-large-v3-turbo')
      .describe('Which Whisper model transcribes it'),
    { control: 'select', options: [...MODELS] },
  ),

  language: ui(
    z
      .string()
      .max(8)
      .optional()
      .describe('The spoken language, if you know it. Detected otherwise.'),
    { control: 'searchable-select', optionsSource: 'languages' },
  ),

  prompt: z
    .string()
    .max(800)
    .optional()
    .describe('Names and jargon to spell correctly — up to about 224 tokens'),

  segments: z
    .boolean()
    .default(true)
    .describe('Return per-segment timings, for subtitles'),
});

const outputSchema = z.object({
  text: z.string(),
  language: z.string(),
  duration: z.number(),
  segments: z.array(
    z.object({ start: z.number(), end: z.number(), text: z.string() }),
  ),
});

interface WhisperPayload {
  text?: string;
  language?: string;
  duration?: number;
  segments?: Array<{ start?: number; end?: number; text?: string }>;
  error?: { message?: string };
}

export const speechToTextTool = defineTool({
  id: 'stt.transcribe',
  name: 'Speech to Text',
  version: '1.0.0',
  description: 'Transcribe an audio or video file to text, with timings.',
  category: 'audio',
  inputSchema,
  outputSchema,

  // No local model, so nothing to reserve.
  timeoutMs: 600_000,
  retry: { attempts: 3, backoffMs: 4000 },
  idempotent: true,
  node: { icon: 'Captions', brand: 'groq' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const { apiKey } = await ctx.credentials.get(input.apiKey, 'groq');
    const artifactId = artifactIdOf(input.file);
    if (!artifactId) {
      throw new ToolPermanentError('That is not a file reference.', undefined, {
        remediation: 'Bind this node\'s file input to a file produced by an upstream node.',
      });
    }

    const started = Date.now();
    const artifact = await ctx.readArtifact(artifactId);

    // Checked before the upload begins. The alternative is discovering the
    // limit after several minutes of transfer, which is the same failure
    // arriving much later and having cost bandwidth to reach.
    if (artifact.bytes > MAX_BYTES) {
      artifact.stream.destroy();
      throw new ToolPermanentError(
        `"${artifact.filename}" is ${megabytes(artifact.bytes)} MB, over the ${megabytes(MAX_BYTES)} MB limit for a transcription.`,
        undefined,
        {
          remediation:
            'Extract the audio track and compress it with the FFmpeg node first — speech survives a low bitrate perfectly well.',
        },
      );
    }

    await ctx.reportProgress(20, `Uploading ${artifact.filename}`);

    const body = buildMultipart(
      {
        model: input.model,
        response_format: input.segments ? 'verbose_json' : 'json',
        ...(input.language ? { language: input.language } : {}),
        ...(input.prompt ? { prompt: input.prompt } : {}),
        ...(input.segments ? { 'timestamp_granularities[]': 'segment' } : {}),
      },
      {
        field: 'file',
        filename: artifact.filename,
        contentType: artifact.mimeType,
        stream: artifact.stream,
      },
    );

    const response = await ctx.http.request(ENDPOINT, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': body.contentType },
      body: body.stream,
      signal: ctx.signal,
      timeoutMs: 540_000,
      maxResponseBytes: 32 * 1024 * 1024,
    });

    const raw = (response.body ?? Buffer.alloc(0)).toString('utf8');
    let payload: WhisperPayload = {};
    try {
      payload = JSON.parse(raw) as WhisperPayload;
    } catch {
      if (response.status === 200) {
        throw new ToolTransientError('The transcription service returned a body that was not JSON');
      }
    }

    assertOk(response.status, response.headers, payload);

    await ctx.reportProgress(90, 'Reading the transcript');

    const segments = (payload.segments ?? []).map((segment) => ({
      start: segment.start ?? 0,
      end: segment.end ?? 0,
      text: (segment.text ?? '').trim(),
    }));

    return toolResult(
      {
        text: (payload.text ?? '').trim(),
        language: payload.language ?? input.language ?? 'unknown',
        duration: payload.duration ?? 0,
        segments,
      },
      {
        metadata: {
          model: input.model,
          source: artifact.filename,
          detectedLanguage: payload.language ?? null,
        },
        metrics: {
          durationMs: Date.now() - started,
          audioSeconds: payload.duration ?? 0,
          bytes: artifact.bytes,
          segments: segments.length,
          characters: (payload.text ?? '').length,
        },
      },
    );
  },
});

function assertOk(
  status: number,
  headers: Record<string, string>,
  payload: WhisperPayload,
): void {
  if (status === 200) return;
  const stated = payload.error?.message;

  if (status === 401 || status === 403) {
    throw new ToolPermanentError(stated ?? 'Groq rejected the API key', undefined, {
      remediation: 'Check the Groq credential in Settings → Integrations and test it.',
    });
  }
  if (status === 413) {
    throw new ToolPermanentError(stated ?? 'The file is too large for this account', undefined, {
      remediation: 'Compress the audio with the FFmpeg node, or upgrade the Groq tier.',
    });
  }
  if (status === 429) {
    // Groq does send `retry-after` on a 429, and it is the only provider here
    // that reliably does. The wait is reported rather than slept through: a
    // tool that sleeps holds its resource reservation to do nothing.
    const wait = rateLimitWait({ attempt: 1, headers });
    throw new ToolTransientError(
      `Groq is rate limiting transcription — retry in about ${Math.ceil(wait.waitMs / 1000)}s`,
    );
  }
  if (isTransientStatus(status)) {
    throw new ToolTransientError(stated ?? `Groq answered ${status}`);
  }
  throw new ToolPermanentError(stated ?? `Groq answered ${status}`, undefined, {
    remediation: 'Check the file is an audio or video format Whisper accepts.',
  });
}


function megabytes(bytes: number): number {
  return Math.round(bytes / 1024 / 1024);
}
