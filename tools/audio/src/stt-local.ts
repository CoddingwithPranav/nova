import { z } from 'zod';
import {
  artifactIdOf,
  defineTool,
  fileReference,
  ToolPermanentError,
  ToolTransientError,
  ui,
  type ToolContext,
} from '@homelab/tool-sdk';
import { isTransientStatus, toolResult } from '@homelab/shared';
import { buildMultipart } from './multipart.js';
import { formatTranscript, type Segment, type TranscriptFormat } from './subtitles.js';

/**
 * Transcribe on the lab's own Whisper — the `stt` container Nova hears
 * through (speaches, faster-whisper, int8 on the CPU). Free, no key, nothing
 * leaves the machine; the Groq node is faster and more accurate on long
 * multilingual audio, this one costs nothing.
 *
 * `STT_URL` is the same variable the API reads: `http://stt:8000` on the
 * compose network, `http://localhost:8890` under `pnpm dev`. Its host is
 * private, so it must be in `HTTP_ALLOWED_HOSTS` — the deploy adds `stt`.
 *
 * A model the container does not hold answers a 404 "not installed locally";
 * the node pulls it and tries once more, the way `VoiceSession.hear` does,
 * because that failure is a cold cache and not a broken feature.
 */

export const LOCAL_STT_MODELS = [
  { value: 'Systran/faster-whisper-base', label: 'Balanced · Whisper base — multilingual' },
  { value: 'Systran/faster-whisper-tiny', label: 'Fastest · Whisper tiny — multilingual' },
  { value: 'Systran/faster-whisper-small', label: 'Most accurate · Whisper small — slower, best for accents' },
  { value: 'Systran/faster-whisper-tiny.en', label: 'Nova\'s own · Whisper tiny.en — English only, already loaded' },
] as const;

/** Whisper's language codes, the most used. Empty is auto-detect. */
const LANGUAGES = [
  ['en', 'English'], ['hi', 'Hindi'], ['es', 'Spanish'], ['fr', 'French'], ['de', 'German'], ['it', 'Italian'],
  ['pt', 'Portuguese'], ['nl', 'Dutch'], ['ru', 'Russian'], ['uk', 'Ukrainian'], ['pl', 'Polish'], ['tr', 'Turkish'],
  ['ar', 'Arabic'], ['bn', 'Bengali'], ['ta', 'Tamil'], ['te', 'Telugu'], ['mr', 'Marathi'], ['gu', 'Gujarati'],
  ['ur', 'Urdu'], ['zh', 'Chinese'], ['ja', 'Japanese'], ['ko', 'Korean'], ['vi', 'Vietnamese'], ['id', 'Indonesian'],
] as const;

/** The container's limit is memory, not a vendor tier; an hour of speech is well under this. */
const MAX_BYTES = 200 * 1024 * 1024;

export function sttBaseUrl(): string {
  return (process.env['STT_URL'] || 'http://stt:8000').replace(/\/+$/, '');
}

const inputSchema = z.object({
  file: fileReference({ kinds: ['AUDIO', 'VIDEO'], describe: 'An audio or video file' }),

  model: ui(
    z
      .enum(LOCAL_STT_MODELS.map((m) => m.value) as [string, ...string[]])
      .default('Systran/faster-whisper-base')
      .describe('Which Whisper model. The first run of a model downloads it (40–250 MB).'),
    { control: 'select', options: [...LOCAL_STT_MODELS] },
  ),

  language: ui(z.string().max(8).optional().describe('The spoken language. Detected when empty.'), {
    control: 'searchable-select',
    options: LANGUAGES.map(([value, label]) => ({ value, label })),
  }),

  translate: z.boolean().default(false).describe('Translate the speech into English instead of transcribing it'),

  format: ui(z.enum(['text', 'srt', 'vtt', 'json']).default('text').describe('Plain text, subtitles, or JSON with timings'), {
    control: 'select',
    options: [
      { value: 'text', label: 'Plain text' },
      { value: 'srt', label: 'Subtitles (.srt)' },
      { value: 'vtt', label: 'Subtitles (.vtt)' },
      { value: 'json', label: 'JSON with timestamps' },
    ],
  }),

  saveFile: z.boolean().default(false).describe('Also store the transcript as a file'),
});

const outputSchema = z.object({
  text: z.string(),
  /** The transcript in the chosen format — the same as `text` for plain text. */
  formatted: z.string(),
  language: z.string(),
  duration: z.number(),
  segments: z.array(z.object({ start: z.number(), end: z.number(), text: z.string() })),
  file: z
    .object({
      type: z.literal('file'),
      artifactId: z.string(),
      filename: z.string(),
      mimeType: z.string(),
      size: z.number(),
      previewable: z.boolean(),
    })
    .nullable(),
});

interface WhisperPayload {
  text?: string;
  language?: string;
  duration?: number;
  segments?: Array<{ start?: number; end?: number; text?: string }>;
  detail?: unknown;
  error?: { message?: string } | string;
}

export const localSpeechToTextTool = defineTool({
  id: 'stt.local',
  name: 'Speech to Text (Local)',
  version: '1.0.0',
  description: 'Transcribe or translate audio on the lab\'s own Whisper — free and private, with subtitles.',
  category: 'audio',
  inputSchema,
  outputSchema,
  // CPU Whisper on two cores is roughly real time for `small`.
  timeoutMs: 60 * 60_000,
  retry: { attempts: 2, backoffMs: 5000 },
  idempotent: true,
  // Nova's ears share the container; one file at a time leaves her room.
  resources: { concurrency: 1 },
  node: { icon: 'Captions', label: 'Speech to Text (Local)' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const started = Date.now();
    const artifactId = artifactIdOf(input.file);
    if (!artifactId) {
      throw new ToolPermanentError('That is not a file reference.', undefined, {
        remediation: 'Pick a file from the library, or bind it to one an upstream node produced.',
      });
    }

    await ctx.reportProgress(10, 'Sending the audio');
    let attempt = await transcribeOnce(artifactId, input, ctx);
    if (attempt.missingModel) {
      await ctx.reportProgress(15, `Downloading ${input.model} into the transcriber`);
      const pulled = await ctx.http.request(`${sttBaseUrl()}/v1/models/${encodeURIComponent(input.model)}`, {
        method: 'POST',
        signal: ctx.signal,
        timeoutMs: 15 * 60_000,
        maxResponseBytes: 1024 * 1024,
      });
      if (pulled.status >= 300 && pulled.status !== 409) {
        throw new ToolTransientError(`The transcriber could not download ${input.model} (${pulled.status}).`);
      }
      await ctx.reportProgress(30, 'Sending the audio again');
      attempt = await transcribeOnce(artifactId, input, ctx);
    }
    const payload = attempt.payload;

    await ctx.reportProgress(90, 'Formatting');
    const segments: Segment[] = (payload.segments ?? [])
      .map((s) => ({ start: s.start ?? 0, end: s.end ?? 0, text: (s.text ?? '').trim() }))
      .filter((s) => s.text);
    const text = (payload.text ?? '').trim();
    const formatted = formatTranscript(text, segments, input.format as TranscriptFormat);

    const file = input.saveFile && text
      ? await ctx
          .saveArtifact(Buffer.from(formatted, 'utf8'), {
            filename: `transcript-${ctx.jobId}.${input.format === 'text' ? 'txt' : input.format}`,
            kind: input.format === 'json' ? 'JSON' : 'TEXT',
            mimeType: MIME[input.format as TranscriptFormat],
            metadata: { model: input.model, language: payload.language ?? input.language ?? '' },
          })
          .then((stored) => ({
            type: 'file' as const,
            artifactId: stored.id,
            filename: stored.filename,
            mimeType: stored.mimeType,
            size: stored.bytes,
            previewable: true,
          }))
      : null;

    await ctx.reportProgress(100, text ? `${text.split(/\s+/).length} words` : 'No speech found');
    return toolResult(
      {
        text,
        formatted,
        language: payload.language ?? input.language ?? 'unknown',
        duration: payload.duration ?? 0,
        segments,
        file,
      },
      {
        metadata: { model: input.model, translate: input.translate, detectedLanguage: payload.language ?? null },
        metrics: { durationMs: Date.now() - started, audioSeconds: payload.duration ?? 0, segments: segments.length },
      },
    );
  },
});

const MIME: Record<TranscriptFormat, string> = {
  text: 'text/plain',
  srt: 'application/x-subrip',
  vtt: 'text/vtt',
  json: 'application/json',
};

async function transcribeOnce(
  artifactId: string,
  input: z.infer<typeof inputSchema>,
  ctx: ToolContext,
): Promise<{ payload: WhisperPayload; missingModel: boolean }> {
  // Opened per attempt: a stream is spent by the first upload.
  const artifact = await ctx.readArtifact(artifactId);
  if (artifact.bytes > MAX_BYTES) {
    artifact.stream.destroy();
    throw new ToolPermanentError(`"${artifact.filename}" is over ${MAX_BYTES / 1024 / 1024} MB.`, undefined, {
      remediation: 'Extract and compress the audio track with the FFmpeg node first.',
    });
  }

  const body = buildMultipart(
    {
      model: input.model,
      response_format: 'verbose_json',
      // Translation has its own route and always answers in English.
      ...(input.language && !input.translate ? { language: input.language } : {}),
      'timestamp_granularities[]': 'segment',
    },
    { field: 'file', filename: artifact.filename, contentType: artifact.mimeType, stream: artifact.stream },
  );

  const route = input.translate ? 'translations' : 'transcriptions';
  const response = await ctx.http.request(`${sttBaseUrl()}/v1/audio/${route}`, {
    method: 'POST',
    headers: { 'content-type': body.contentType },
    body: body.stream,
    signal: ctx.signal,
    timeoutMs: 58 * 60_000,
    maxResponseBytes: 32 * 1024 * 1024,
  });

  const raw = (response.body ?? Buffer.alloc(0)).toString('utf8');
  let payload: WhisperPayload = {};
  try {
    payload = JSON.parse(raw) as WhisperPayload;
  } catch {
    if (response.status === 200) throw new ToolTransientError('The transcriber answered with something that was not JSON');
  }
  if (response.status === 200) return { payload, missingModel: false };

  const stated =
    typeof payload.detail === 'string'
      ? payload.detail
      : typeof payload.error === 'string'
        ? payload.error
        : payload.error?.message ?? raw.slice(0, 300);
  if (response.status === 404 && /not installed locally|POST \/v1\/models/i.test(stated)) {
    return { payload, missingModel: true };
  }
  if (isTransientStatus(response.status)) throw new ToolTransientError(`The transcriber answered ${response.status}: ${stated}`);
  throw new ToolPermanentError(`The transcriber refused the file (${response.status}): ${stated}`, undefined, {
    remediation: 'Check the file is audio or video Whisper can decode.',
  });
}
