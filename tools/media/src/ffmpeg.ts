import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import {
  artifactIdOf,
  defineTool,
  fileReferenceList,
  ToolPermanentError,
  ToolTransientError,
  ui,
  type ToolContext,
} from '@homelab/tool-sdk';
import { PARTICLE_PRESET_HINTS, PARTICLE_PRESETS, particlePresetOf, toolResult } from '@homelab/shared';
import { particleField, particleFrames, particleLayerSize } from './particles.js';
import { capcutAss, cuesFromText, looksLikeSrt, parseSrt, SUBTITLE_STYLES, toSrt } from './captions.js';
import {
  ArgumentError,
  buildArgs,
  concatSeconds,
  joinSlackSeconds,
  INPUT_COUNT,
  MAX_RUN_MS,
  OPERATIONS,
  optionsSchema,
  parseProgressSeconds,
  particleFrameCount,
  runBudgetMs,
  type ConcatShape,
  type MediaOperation,
} from './args.js';

/**
 * Media processing, locally.
 *
 * A general node, not a YouTube-specific one: it merges, trims, crops, resizes,
 * converts, swaps and mixes audio, burns subtitles, pulls frames and normalises
 * loudness. The content pipeline uses four of those; the rest cost nothing to
 * offer because they are the same twenty lines with different arguments.
 *
 * **Nothing large is ever a Buffer.** Inputs stream from object storage into a
 * per-job temp directory, ffmpeg reads and writes files there, and the output
 * streams back out. A 2 GB video passes through a worker whose heap is a
 * fraction of that.
 *
 * The temp directory is removed in a `finally` on every path — success,
 * failure, timeout and cancellation — because a job that leaves gigabytes
 * behind fills the disk in a week of scheduled runs.
 */


const needs = (...operations: MediaOperation[]) => ({
  showWhen: { field: 'operation', equals: [...operations] },
});

const inputSchema = z.object({
  operation: ui(z.enum(OPERATIONS).default('convert').describe('What to do'), {
    control: 'select',
    options: [
      { value: 'convert', label: 'Convert format' },
      { value: 'trim', label: 'Trim' },
      { value: 'crop', label: 'Crop' },
      { value: 'resize', label: 'Resize' },
      { value: 'extractAudio', label: 'Extract audio' },
      { value: 'replaceAudio', label: 'Replace audio (video, then audio)' },
      { value: 'mixAudio', label: 'Mix audio tracks' },
      { value: 'concat', label: 'Concatenate clips' },
      { value: 'addSubtitles', label: 'Burn in captions (video; then .srt, or text below)' },
      { value: 'extractFrame', label: 'Extract a frame' },
      { value: 'lastFrame', label: 'Extract the last frame' },
      { value: 'frameGrid', label: 'Sample frames into a grid (for a vision model)' },
      { value: 'normalizeAudio', label: 'Normalise loudness' },
      { value: 'changeFps', label: 'Change frame rate' },
      { value: 'loopTo', label: 'Loop or trim to a length' },
      { value: 'fitToAudio', label: 'Loop video to fit a track (video, then audio)' },
      { value: 'padToLandscape', label: 'Join portrait clips into one 16:9 film (blurred panels)' },
      { value: 'crossfadeConcat', label: 'Join audio with crossfades' },
      { value: 'seamlessLoop', label: 'Loop with a crossfaded seam (re-encodes)' },
      { value: 'voiceover', label: 'Narrate over a video (video, then one line per scene)' },
      { value: 'particles', label: 'Animate a still with particles (a seamless loop)' },
      { value: 'still', label: 'Hold a still as a clip (no motion)' },
    ],
  }),

  // `fileReferenceList`, not a bare `z.array(fileReferenceSchema())`: the bare
  // schema renders as a generic array field, with no asset library, no upload
  // button and no way to reorder — which mattered here more than anywhere,
  // because order is what `replaceAudio` reads.
  files: fileReferenceList({
    label: 'Input files',
    describe: 'Input files, in order. Choose them from the library, upload them, or bind from an upstream node.',
    min: 1,
    max: 120,
  }),

  format: z
    .string()
    .max(8)
    .default('mp4')
    .describe('Output extension — mp4, mp3, wav, jpg, png, webm…'),

  filename: z.string().max(120).default('output').describe('Name, without an extension'),

  startSeconds: ui(z.number().min(0).optional().describe('Start at'), {
    control: 'duration',
    unit: 's',
    ...needs('trim', 'convert', 'extractAudio'),
  }),
  endSeconds: ui(z.number().min(0).optional().describe('End at'), {
    control: 'duration',
    unit: 's',
    ...needs('trim', 'convert', 'extractAudio'),
  }),
  atSeconds: ui(z.number().min(0).optional().describe('Take the frame at'), {
    control: 'duration',
    unit: 's',
    ...needs('extractFrame'),
  }),

  width: ui(z.number().int().min(1).max(7680).optional().describe('Width in pixels'), needs('resize', 'crop', 'padToLandscape')),
  height: ui(z.number().int().min(1).max(4320).optional().describe('Height in pixels'), needs('resize', 'crop', 'padToLandscape')),
  x: ui(z.number().int().min(0).optional().describe('Crop origin, from the left'), needs('crop')),
  y: ui(z.number().int().min(0).optional().describe('Crop origin, from the top'), needs('crop')),

  fps: ui(z.number().min(1).max(240).optional().describe('Frames per second'), needs('changeFps')),

  loudness: ui(
    z.number().min(-40).max(-5).default(-14).describe('Target loudness in LUFS'),
    needs('normalizeAudio'),
  ),

  volumes: ui(
    z
      .string()
      .default('')
      .describe('Per-track volumes, comma separated — e.g. `1, 0.25` for narration over music'),
    needs('mixAudio'),
  ),

  duck: ui(z.boolean().default(false).describe('Voice first, music second: level both, then dip the music whenever someone speaks'), needs('mixAudio')),

  mixDuration: ui(
    z.enum(['longest', 'first']).default('longest').describe('Where the mix ends — the longest track, or the first (a voiceover over a music bed)'),
    {
      control: 'select',
      options: [
        { value: 'longest', label: 'Longest input' },
        { value: 'first', label: 'First input — narration over a longer bed' },
      ],
      ...needs('mixAudio'),
    },
  ),

  crf: ui(
    z.number().int().min(0).max(51).optional().describe('Quality — lower is better, 23 is default'),
    needs('convert', 'resize', 'crop', 'concat', 'trim', 'changeFps', 'addSubtitles', 'seamlessLoop', 'padToLandscape'),
  ),

  durationSeconds: ui(
    z
      .number()
      .min(0.1)
      .max(86_400)
      .optional()
      .describe('The length to reach. A shorter source repeats; a longer one is trimmed.'),
    { control: 'duration', unit: 's', ...needs('loopTo', 'seamlessLoop', 'particles', 'still') },
  ),

  frameCount: ui(
    z.number().int().min(2).max(16).default(8).describe('How many evenly spaced stills to sample across the clip'),
    needs('frameGrid'),
  ),

  particlePreset: ui(
    z.string().max(20).default('').describe('The particles drawn over the still — empty is bokeh; any other unknown name is too'),
    {
      control: 'select',
      options: PARTICLE_PRESETS.map((preset) => ({ value: preset, label: `${preset} — ${PARTICLE_PRESET_HINTS[preset]}` })),
      ...needs('particles'),
    },
  ),

  aspect: ui(z.enum(['9:16', '16:9']).default('9:16').describe('The clip\'s shape'), {
    control: 'select',
    options: [
      { value: '9:16', label: '9:16 — a Short' },
      { value: '16:9', label: '16:9 — a long video' },
    ],
    ...needs('particles', 'still'),
  }),

  captions: ui(
    z
      .string()
      .max(20_000)
      .default('')
      .describe(
        'The captions, when no .srt is bound: SRT text as-is, or a plain script spread across the clip in short cues.',
      ),
    { control: 'textarea', ...needs('addSubtitles') },
  ),

  captionsOptional: ui(
    z.boolean().optional().describe('No captions leaves the video as it is, rather than failing — for a step whose captions are only sometimes written'),
    { ...needs('addSubtitles') },
  ),

  subtitleStyle: ui(
    z.enum(['bold-centre', 'bottom', 'capcut', 'none']).default('bold-centre').describe('How the captions are drawn'),
    {
      control: 'select',
      options: [
        { value: 'capcut', label: 'CapCut — 3 words at a time, the spoken word in yellow' },
        { value: 'bold-centre', label: 'Bold, centred — Shorts style' },
        { value: 'bottom', label: 'Bottom — conventional subtitles' },
        { value: 'none', label: 'As the .srt says' },
      ],
      ...needs('addSubtitles'),
    },
  ),

  crossfadeSeconds: ui(
    z
      .number()
      .min(0.1)
      .max(30)
      .optional()
      .describe('How long each join overlaps. Two seconds is inaudible on music.'),
    { control: 'duration', unit: 's', ...needs('crossfadeConcat', 'seamlessLoop') },
  ),
  slotSeconds: ui(
    z.number().min(0.5).max(600).optional().describe('How long each scene runs — line N starts at the start of scene N'),
    { control: 'duration', unit: 's', ...needs('voiceover') },
  ),
  leadSeconds: ui(
    z.number().min(0).max(5).optional().describe('How long after its scene starts each line begins (0.3 s when empty)'),
    { control: 'duration', unit: 's', ...needs('voiceover') },
  ),
  bedVolume: ui(
    z.number().min(0).max(2).optional().describe("How loud the video's own sound stays under the voice — 0.25 when empty, 0 for none"),
    needs('voiceover'),
  ),
  trimHeadSeconds: ui(
    z.number().min(0).max(5).optional().describe('Cut from the start of every clip — the held still a generated clip opens on'),
    { control: 'duration', unit: 's', ...needs('concat') },
  ),
  trimTailSeconds: ui(
    z.number().min(0).max(5).optional().describe('Cut from the end of every clip — the ease-out before the cut'),
    { control: 'duration', unit: 's', ...needs('concat') },
  ),
  keepSeconds: ui(
    z.array(z.number().min(0).max(60)).max(20).optional().describe('At most this many seconds kept of each clip, in order — a story beat cut to its own length. Empty keeps every clip whole.'),
    needs('concat'),
  ),
});

const outputSchema = z.object({
  file: z.object({
    type: z.literal('file'),
    artifactId: z.string(),
    filename: z.string(),
    mimeType: z.string(),
    size: z.number(),
    previewable: z.boolean(),
  }),
  format: z.string(),
  durationSeconds: z.number().nullable(),
});

/** The job's own ceiling: the longest encode `runBudgetMs` allows, and a minute to store it. */
const RUN_TIMEOUT_MS = MAX_RUN_MS;
/** Enough for a long 4K source, and a hard ceiling on one job's disk use. */
const MAX_INPUT_BYTES = 4 * 1024 * 1024 * 1024;

export const ffmpegTool = defineTool({
  id: 'ffmpeg',
  name: 'FFmpeg',
  version: '1.0.0',
  description: 'Trim, crop, resize, convert, concatenate and mix audio and video locally.',
  category: 'media',
  inputSchema,
  outputSchema,

  /**
   * A real reservation. Encoding saturates whatever cores it is given, and two
   * of these running beside a browser job is how a small machine starts
   * swapping. Admission rations it like any other local work.
   */
  resources: { cpuCores: 2, memoryMb: 1000 },
  timeoutMs: RUN_TIMEOUT_MS + 60_000,
  retry: { attempts: 2, backoffMs: 5000 },
  // The output goes to a fresh artifact each time, so a retry duplicates work
  // rather than damaging anything.
  idempotent: true,
  node: { icon: 'Clapperboard', brand: 'ffmpeg' },

  async healthCheck() {
    // Resolving the binary, not running a conversion: this fires every 60
    // seconds for every registered tool.
    try {
      const path = await ffmpegPath();
      return {
        status: 'HEALTHY' as const,
        message: `ffmpeg at ${path}`,
        checkedAt: new Date().toISOString(),
      };
    } catch (error) {
      // Never throws. An unavailable binary is a report, not a crash.
      return {
        status: 'UNAVAILABLE' as const,
        message: error instanceof Error ? error.message : 'ffmpeg is not available',
        checkedAt: new Date().toISOString(),
      };
    }
  },

  async execute(input, ctx) {
    const expected = INPUT_COUNT[input.operation];
    if (input.files.length < expected.min || input.files.length > expected.max) {
      throw new ToolPermanentError(
        `"${input.operation}" needs ${describeCount(expected)}, and this node has ${input.files.length}.`,
        undefined,
        { remediation: 'Bind the right number of upstream files, in the order the operation expects.' },
      );
    }

    const workspace = await mkdtemp(join(tmpdir(), 'homelab-ffmpeg-'));
    const started = Date.now();

    try {
      const inputs = await downloadInputs(input.files, workspace, ctx);
      const output = join(workspace, `${sanitize(input.filename)}.${sanitize(input.format)}`);

      let concatShape: ConcatShape | undefined;
      if (input.operation === 'concat') {
        concatShape = shapeOf(await Promise.all(inputs.map((file) => probeMedia(file.path, ctx))));
        if (concatShape.video.some(Boolean)) {
          // The last packet's time, plus that frame's own duration.
          const frame = 1 / concatShape.fps;
          concatShape.videoSeconds = await Promise.all(
            inputs.map(async (file, index) => {
              const seconds = concatShape!.video[index] ? await probeVideoSeconds(file.path, ctx) : null;
              return seconds === null ? null : Math.round((seconds + frame) * 1000) / 1000;
            }),
          );
        }
      }

      // Captions typed or bound as text rather than as a file: timed across
      // the clip's real length, which after `fitToAudio` is the voiceover's.
      let subtitlePath: string | undefined;
      if (input.operation === 'addSubtitles' && inputs.length === 1) {
        const captions = input.captions.trim();
        if (!captions && !input.captionsOptional) {
          throw new ToolPermanentError('"addSubtitles" has no captions.', undefined, {
            remediation: 'Bind an .srt as the second file, or put the script in the captions field.',
          });
        }
        if (captions) {
          const seconds = await probeDuration(inputs[0]!.path, ctx);
          const srt = looksLikeSrt(captions) ? captions : toSrt(cuesFromText(captions, seconds ?? 30));
          subtitlePath = join(workspace, 'captions.srt');
          await writeFile(subtitlePath, srt, 'utf8');
        }
      }
      // CapCut style: the cues rewritten as a whole .ass file, sized to the
      // video, and burned as written — no force_style over the top of it.
      if (input.operation === 'addSubtitles' && input.subtitleStyle === 'capcut') {
        const srtPath = subtitlePath ?? inputs[1]?.path;
        if (srtPath) {
          const probe = await probeMedia(inputs[0]!.path, ctx);
          const ass = capcutAss(parseSrt(await readFile(srtPath, 'utf8')), probe.width ?? 1920, probe.height ?? 1080);
          subtitlePath = join(workspace, 'captions.ass');
          await writeFile(subtitlePath, ass, 'utf8');
          inputs.splice(1);
        }
      }

      // A box larger than the frame fails inside the encoder as a bare
      // "Conversion failed!", identically on every retry — say which sizes.
      if (input.operation === 'crop' && input.width !== undefined && input.height !== undefined) {
        const misfit = cropMisfit(await probeMedia(inputs[0]!.path, ctx), {
          width: input.width,
          height: input.height,
          x: input.x ?? 0,
          y: input.y ?? 0,
        });
        if (misfit) {
          throw new ToolPermanentError(misfit, undefined, {
            remediation: 'Set the crop for this source size — a 9:16 cut of a frame H tall is round(H×9/16) wide.',
          });
        }
      }

      // `frameGrid` spaces its samples across the clip's own real length,
      // never a typed-in target — so it is probed here rather than taken
      // from the (hidden-in-the-UI) `durationSeconds` field.
      const frameGridSeconds = input.operation === 'frameGrid' ? await probeDuration(inputs[0]!.path, ctx) : null;
      if (input.operation === 'frameGrid' && !frameGridSeconds) {
        throw new ToolTransientError("Could not read that video's length.", undefined, { remediation: 'Retry.' });
      }

      const args = buildOrExplain({
        operation: input.operation,
        inputs: inputs.map((file) => file.path),
        output,
        options: optionsSchema.parse({
          ...input,
          volumes: parseVolumes(input.volumes),
          ...(subtitlePath ? { subtitlePath } : {}),
          ...(input.operation === 'addSubtitles' && !subtitlePath && inputs.length === 1 && input.captionsOptional ? { passThrough: true } : {}),
          ...(frameGridSeconds ? { durationSeconds: frameGridSeconds } : {}),
          subtitleStyle: SUBTITLE_STYLES[input.subtitleStyle],
          particlePreset: particlePresetOf(input.particlePreset),
        }),
        ...(concatShape ? { concatShape } : {}),
      });

      // The length the encode runs to, for the progress line. For the
      // audio-sized loop that is the track, not the clip being looped.
      if (input.operation === 'particles') {
        // The layer is drawn here and piped in; the still is the only file.
        const seconds = input.durationSeconds ?? 10;
        const { width, height } = particleLayerSize(input.aspect);
        const field = particleField(particlePresetOf(input.particlePreset), width, height, particleFrameCount(seconds), seedOf(inputs[0]!.path));
        await run(args, ctx, seconds, runBudgetMs(seconds), particleFrames(field));
      } else {
        // A still is a picture: its length is the one asked for, not a probe's.
        const sourceSeconds =
          input.operation === 'still'
            ? (input.durationSeconds ?? 10)
            : await probeDuration((input.operation === 'fitToAudio' ? inputs[1] : inputs[0])!.path, ctx);
        // The budget follows what is encoded: a joined film is its clips' total, not its first clip.
        const mediaSeconds = concatShape ? concatSeconds(concatShape, input) : sourceSeconds;
        // Progress too: "10s of 10s" for a film was the first clip's length.
        await run(args, ctx, mediaSeconds, runBudgetMs(mediaSeconds));
      }

      const produced = await stat(output).catch(() => null);
      if (!produced || produced.size === 0) {
        throw new ToolTransientError('ffmpeg produced no output file.');
      }

      await ctx.reportProgress(90, 'Storing the result');
      const outputSeconds = await probeDuration(output, ctx);

      // A join can only be as long as its parts. Anything longer is a broken
      // timeline — the 146-second "20-second" video — and must not reach a
      // review looking like a result.
      if (concatShape && outputSeconds !== null) {
        const expected = concatSeconds(concatShape, input);
        if (expected > 0 && outputSeconds > expected + joinSlackSeconds(concatShape.seconds.length)) {
          throw new ToolPermanentError(
            `The joined video is ${outputSeconds.toFixed(1)} s, but its clips add up to ${expected.toFixed(1)} s.`,
            undefined,
            { remediation: 'The clips disagree about their timing. Re-run the node; if it repeats, report it with the clips.' },
          );
        }
      }

      // Streamed back out, so the result is never resident either.
      const { createReadStream } = await import('node:fs');
      const stored = await ctx.saveArtifact(createReadStream(output), {
        filename: `${sanitize(input.filename)}.${sanitize(input.format)}`,
        kind: artifactKind(input.format),
        mimeType: mimeTypeFor(input.format),
        metadata: { operation: input.operation, sourceFiles: String(inputs.length) },
      });

      return toolResult(
        {
          file: {
            type: 'file' as const,
            artifactId: stored.id,
            filename: stored.filename,
            mimeType: stored.mimeType,
            size: stored.bytes,
            previewable: true,
          },
          format: input.format,
          durationSeconds: outputSeconds,
        },
        {
          metadata: { operation: input.operation, inputs: inputs.length, args: args.join(' ') },
          metrics: {
            durationMs: Date.now() - started,
            bytesIn: inputs.reduce((total, file) => total + file.bytes, 0),
            bytesOut: stored.bytes,
            ...(outputSeconds === null ? {} : { outputSeconds }),
          },
        },
      );
    } finally {
      // Every path: success, failure, timeout, cancellation. A job that leaves
      // gigabytes behind fills the disk in a week of scheduled runs.
      await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
    }
  },
});

export interface LocalFile {
  path: string;
  bytes: number;
}

export async function downloadInputs(
  references: unknown[],
  workspace: string,
  ctx: ToolContext,
): Promise<LocalFile[]> {
  const files: LocalFile[] = [];
  let total = 0;

  for (const [index, reference] of references.entries()) {
    const artifactId = artifactIdOf(reference);
    if (!artifactId) {
      throw new ToolPermanentError(`Input ${index + 1} is not a file reference.`, undefined, {
        remediation: 'Bind each input to a file produced by an upstream node.',
      });
    }

    const artifact = await ctx.readArtifact(artifactId);
    total += artifact.bytes;
    if (total > MAX_INPUT_BYTES) {
      artifact.stream.destroy();
      throw new ToolPermanentError(
        `These inputs total more than ${Math.round(MAX_INPUT_BYTES / 1024 ** 3)} GB.`,
        undefined,
        { remediation: 'Trim or downscale the sources first, in an earlier FFmpeg node.' },
      );
    }

    await ctx.reportProgress(
      Math.round(((index + 1) / references.length) * 25),
      `Fetching ${artifact.filename}`,
    );

    // Numbered, so the order the node was given is the order ffmpeg sees, and
    // two inputs with the same name cannot collide.
    const path = join(workspace, `in-${index}-${sanitize(artifact.filename)}`);
    await pipeline(artifact.stream, createWriteStream(path));
    files.push({ path, bytes: artifact.bytes });
  }

  return files;
}

/**
 * Runs ffmpeg, reporting progress from its stderr.
 *
 * `execa` rather than `fluent-ffmpeg`: the latter is archived, and what is
 * actually wanted here is an argv array, an `AbortSignal` and a stderr stream —
 * all of which `execa` gives directly and a wrapper only obscures.
 */
async function run(
  args: string[],
  ctx: ToolContext,
  sourceSeconds: number | null,
  budgetMs: number,
  stdin?: Iterable<Uint8Array>,
): Promise<void> {
  const { execa } = await import('execa');
  const binary = await ffmpegPath();

  const child = execa(binary, args, {
    // The tool's own signal: cancelling the job kills the process rather than
    // leaving it to finish work nobody is waiting for and hold a reservation
    // while it does.
    cancelSignal: ctx.signal,
    forceKillAfterDelay: 5000,
    timeout: budgetMs,
    all: false,
    buffer: { stdout: false, stderr: true },
    // ffmpeg's progress lines end in a carriage return, not a newline.
    stripFinalNewline: false,
    // Generated frames, for `particles`; nothing otherwise.
    ...(stdin ? { stdin } : {}),
  });

  let lastReported = 0;
  child.stderr?.on('data', (chunk: Buffer) => {
    if (!sourceSeconds) return;
    const seconds = parseProgressSeconds(chunk.toString('utf8'));
    if (seconds === null) return;

    // 25–85% is the encode; the rest is fetching and storing.
    const percent = Math.min(85, 25 + Math.round((seconds / sourceSeconds) * 60));
    if (percent > lastReported) {
      lastReported = percent;
      void ctx.reportProgress(percent, `Processing — ${Math.round(seconds)}s of ${Math.round(sourceSeconds)}s`);
    }
  });

  try {
    await child;
  } catch (error) {
    throw asToolError(error, budgetMs);
  }
}

interface MediaProbe {
  seconds: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  hasVideo: boolean;
  hasAudio: boolean;
}

/** Reads ffmpeg's banner for an input: its length, its first video stream's shape, and which streams it has. */
export function parseProbe(banner: string): MediaProbe {
  const duration = /Duration:\s*(\d+):(\d{2}):(\d{2})\.(\d+)/.exec(banner);
  const seconds = duration
    ? Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]) + Number(`0.${duration[4]}`)
    : null;
  // A cover picture in an audio file is listed as a video stream too.
  const videoLine = banner
    .split('\n')
    .find((line) => /Stream #\d+:\d+.*Video:/.test(line) && !/attached pic/.test(line));
  const size = videoLine ? /, (\d{2,5})x(\d{2,5})[\s,[]/.exec(videoLine) : null;
  const fps = videoLine ? /([\d.]+) fps/.exec(videoLine) : null;
  return {
    seconds,
    width: size ? Number(size[1]) : null,
    height: size ? Number(size[2]) : null,
    fps: fps ? Number(fps[1]) : null,
    hasVideo: Boolean(videoLine),
    hasAudio: /Stream #\d+:\d+.*Audio:/.test(banner),
  };
}

/**
 * What `concat` normalises to: the first video input's size and rate.
 *
 * A probe that read nothing counts as a video with sound — the common case,
 * and the one the filter graph handles if the guess is wrong only by failing
 * loudly rather than by joining nonsense.
 */
export function shapeOf(probes: MediaProbe[]): ConcatShape {
  const known = probes.map((probe) => probe.hasVideo || probe.hasAudio);
  const first = probes.find((probe) => probe.hasVideo && probe.width && probe.height);
  // libx264 with yuv420p wants even dimensions.
  const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);
  return {
    width: first?.width ? even(first.width) : 1080,
    height: first?.height ? even(first.height) : 1920,
    fps: first?.fps && first.fps > 0 && first.fps <= 120 ? first.fps : 30,
    video: probes.map((probe, index) => (known[index] ? probe.hasVideo : true)),
    audio: probes.map((probe, index) => (known[index] ? probe.hasAudio : true)),
    seconds: probes.map((probe) => probe.seconds ?? 0),
  };
}

/**
 * An input's banner, read by ffmpeg itself.
 *
 * Best effort: a probe that fails reads as nothing known. ffprobe is not
 * shipped by `ffmpeg-static`, so this reads ffmpeg's own banner instead of
 * adding a second stale dependency for it.
 */
async function probeMedia(path: string, ctx: ToolContext): Promise<MediaProbe> {
  try {
    const { execa } = await import('execa');
    const binary = await ffmpegPath();
    const { stderr } = await execa(binary, ['-hide_banner', '-i', path], {
      reject: false,
      timeout: 30_000,
      cancelSignal: ctx.signal,
    });
    return parseProbe(String(stderr));
  } catch {
    return { seconds: null, width: null, height: null, fps: null, hasVideo: false, hasAudio: false };
  }
}

/**
 * How long an input's picture runs — its video stream alone, copied to
 * nowhere, which reads the packets without decoding a frame. The banner gives
 * only the container's length, the longest stream's. Null when it cannot be
 * read; the join then trusts the container, as it did before.
 */
async function probeVideoSeconds(path: string, ctx: ToolContext): Promise<number | null> {
  try {
    const { execa } = await import('execa');
    const binary = await ffmpegPath();
    const { stderr } = await execa(binary, ['-hide_banner', '-i', path, '-map', '0:v:0', '-c', 'copy', '-f', 'null', '-'], {
      reject: false,
      timeout: 30_000,
      cancelSignal: ctx.signal,
    });
    return lastProgressSeconds(String(stderr));
  } catch {
    return null;
  }
}

/** The last `time=` ffmpeg printed — how far it got through what it was given. */
export function lastProgressSeconds(stderr: string): number | null {
  const times = [...stderr.matchAll(/time=(\d+:\d+:\d+(?:\.\d+)?)/g)];
  const last = times.at(-1);
  return last ? parseProgressSeconds(`time=${last[1]}`) : null;
}

/**
 * The source's duration, for the progress percentage.
 *
 * Best effort: without it the job still runs, it just reports no percentage.
 * Failing here would turn a cosmetic detail into a failed encode.
 */
export async function probeDuration(path: string, ctx: ToolContext): Promise<number | null> {
  return (await probeMedia(path, ctx)).seconds;
}

let cachedPath: string | null = null;

/**
 * The bundled binary, or an override.
 *
 * `FFMPEG_PATH` follows the precedent `BROWSER_EXECUTABLE_PATH` sets: a machine
 * with a hardware-accelerated build should use it rather than the generic one
 * npm downloaded.
 *
 * Imported lazily and cached. `ffmpeg-static`'s module body resolves a path at
 * import time, and the registry loads every tool into both the API and the
 * worker at boot — so a node that may never run would otherwise cost that on
 * every start.
 */
export async function ffmpegPath(): Promise<string> {
  if (cachedPath) return cachedPath;

  const override = process.env['FFMPEG_PATH'];
  if (override) {
    cachedPath = override;
    return override;
  }

  const module = (await import('ffmpeg-static')) as unknown as { default: string | null };
  const resolved = module.default;
  if (!resolved) {
    throw new Error(
      'No ffmpeg binary. Set FFMPEG_PATH, or reinstall so ffmpeg-static can download one.',
    );
  }
  cachedPath = resolved;
  return resolved;
}

function buildOrExplain(input: Parameters<typeof buildArgs>[0]): string[] {
  try {
    return buildArgs(input);
  } catch (error) {
    if (error instanceof ArgumentError) {
      throw new ToolPermanentError(error.message, error, {
        remediation: 'Fill in the fields this operation needs.',
      });
    }
    throw error;
  }
}

/**
 * The line of ffmpeg's stderr that names the problem. Its last line usually
 * does — an unknown codec, an unwritable container — except when ffmpeg ends
 * on a generic trailer: "Conversion failed!" alone was the whole error of a
 * crop that did not fit its input (lofi, nova 2026-10-20), with the cause two
 * lines up.
 */
export function ffmpegErrorDetail(stderr: string): string {
  const generic = /^(Conversion failed!?|frame=|size=|video:|\[out#|\[aac @|Exiting normally)/;
  const lines = stderr
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter(Boolean);
  const telling = lines.filter((line) => !generic.test(line));
  const cause = telling.find((line) => /error|invalid|unknown|no such|not supported|unrecognized|does not contain|failed/i.test(line));
  return cause ?? telling.at(-1) ?? lines.at(-1) ?? 'ffmpeg failed';
}

/** Why a crop box cannot be cut from an input of this size, or null when it can (or the size is unknown). */
export function cropMisfit(
  size: { width: number | null; height: number | null },
  box: { width: number; height: number; x: number; y: number },
): string | null {
  if (!size.width || !size.height) return null;
  if (box.x + box.width <= size.width && box.y + box.height <= size.height) return null;
  return `A crop of ${box.width}×${box.height} at ${box.x},${box.y} does not fit the ${size.width}×${size.height} input.`;
}

function asToolError(error: unknown, budgetMs: number): Error {
  const failure = error as { timedOut?: boolean; isCanceled?: boolean; stderr?: string };
  if (failure.isCanceled) return error as Error;
  if (failure.timedOut) {
    return new ToolTransientError(`ffmpeg ran longer than its ${Math.round(budgetMs / 60_000)}-minute limit.`, error as Error, {
      remediation: 'Trim the source, lower the resolution, or split the work across two nodes.',
    });
  }

  const detail = ffmpegErrorDetail(String(failure.stderr ?? ''));

  // A bad codec or container will fail identically forever; anything else may
  // be a resource blip worth one more attempt.
  const permanent = /Invalid|Unknown|No such|not supported|Unrecognized|does not contain/i.test(
    detail,
  );

  return permanent
    ? new ToolPermanentError(detail, error as Error, {
        remediation: 'Check the output format and the operation’s inputs.',
      })
    : new ToolTransientError(detail, error as Error);
}

/** A seed from the still's name, so two scenes in one Short do not share a particle layout. */
function seedOf(path: string): number {
  let hash = 2166136261;
  for (const char of path) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return hash >>> 0;
}

function parseVolumes(raw: string): number[] | undefined {
  if (!raw.trim()) return undefined;
  const parsed = raw
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((value) => Number.isFinite(value));
  return parsed.length > 0 ? parsed : undefined;
}


const MIME_TYPES: Record<string, string> = {
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
};

export function mimeTypeFor(format: string): string {
  return MIME_TYPES[format.toLowerCase()] ?? 'application/octet-stream';
}

export function artifactKind(format: string): 'VIDEO' | 'AUDIO' | 'IMAGE' | 'OTHER' {
  const mime = mimeTypeFor(format);
  if (mime.startsWith('video/')) return 'VIDEO';
  if (mime.startsWith('audio/')) return 'AUDIO';
  if (mime.startsWith('image/')) return 'IMAGE';
  return 'OTHER';
}

function describeCount(expected: { min: number; max: number }): string {
  return expected.min === expected.max
    ? `${expected.min} input file${expected.min === 1 ? '' : 's'}`
    : `between ${expected.min} and ${expected.max} input files`;
}

function sanitize(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^[-.]+|-+$/g, '');
  return cleaned || 'file';
}
