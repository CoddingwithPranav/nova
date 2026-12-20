import { z } from 'zod';
import { PARTICLE_PRESETS } from '@homelab/shared';
import { particleLayerSize } from './particles.js';

/**
 * FFmpeg command lines, built as arrays.
 *
 * Pure and separately testable — which is the point. The alternative,
 * `fluent-ffmpeg`, has been **archived** since 2025 with 419 open issues, and
 * even when it was maintained it hid the argument list behind a builder whose
 * output nobody could assert. Here the arguments *are* the unit under test, and
 * running the binary is a separate concern.
 *
 * An array, never a string. A filename with a space or a quote in it turns a
 * shell string into either a broken command or an injection; an argv array
 * cannot be re-parsed by anything.
 */

export const OPERATIONS = [
  'convert',
  'trim',
  'crop',
  'resize',
  'extractAudio',
  'replaceAudio',
  'mixAudio',
  'concat',
  'addSubtitles',
  'extractFrame',
  'lastFrame',
  'frameGrid',
  'normalizeAudio',
  'changeFps',
  'loopTo',
  'fitToAudio',
  'crossfadeConcat',
  'seamlessLoop',
  'padToLandscape',
  'voiceover',
  'particles',
  'still',
] as const;
export type MediaOperation = (typeof OPERATIONS)[number];

/** How many inputs each operation needs. */
export const INPUT_COUNT: Record<MediaOperation, { min: number; max: number }> = {
  convert: { min: 1, max: 1 },
  trim: { min: 1, max: 1 },
  crop: { min: 1, max: 1 },
  resize: { min: 1, max: 1 },
  extractAudio: { min: 1, max: 1 },
  replaceAudio: { min: 2, max: 2 },
  mixAudio: { min: 2, max: 8 },
  // A ten-minute film is about seventy-five shots (docs/long-story.md).
  concat: { min: 2, max: 120 },
  // One when the captions come as text on the node, two with an .srt file.
  addSubtitles: { min: 1, max: 2 },
  extractFrame: { min: 1, max: 1 },
  lastFrame: { min: 1, max: 1 },
  frameGrid: { min: 1, max: 1 },
  normalizeAudio: { min: 1, max: 1 },
  changeFps: { min: 1, max: 1 },
  loopTo: { min: 1, max: 1 },
  fitToAudio: { min: 2, max: 2 },
  crossfadeConcat: { min: 2, max: 30 },
  seamlessLoop: { min: 1, max: 1 },
  padToLandscape: { min: 1, max: 50 },
  // The video, then one line per scene.
  voiceover: { min: 2, max: 13 },
  // A still; the particle layer arrives on stdin.
  particles: { min: 1, max: 1 },
  // A picture held, nothing drawn over it.
  still: { min: 1, max: 1 },
};

export const optionsSchema = z.object({
  startSeconds: z.number().min(0).optional(),
  endSeconds: z.number().min(0).optional(),
  width: z.number().int().min(1).max(7680).optional(),
  height: z.number().int().min(1).max(4320).optional(),
  x: z.number().int().min(0).optional(),
  y: z.number().int().min(0).optional(),
  fps: z.number().min(1).max(240).optional(),
  atSeconds: z.number().min(0).optional(),
  /** EBU R128 target, in LUFS. -14 is the streaming convention. */
  loudness: z.number().min(-40).max(-5).optional(),
  volumes: z.array(z.number().min(0).max(4)).optional(),
  crf: z.number().int().min(0).max(51).optional(),
  preset: z.string().max(20).optional(),
  /** For `loopTo` and `seamlessLoop`: the length to reach, in seconds. */
  durationSeconds: z.number().min(0.1).max(86_400).optional(),
  /** For `crossfadeConcat` and `seamlessLoop`: the overlap, in seconds. */
  crossfadeSeconds: z.number().min(0.1).max(30).optional(),
  /**
   * For `concat`: seconds cut from the start and end of every clip. A generated
   * clip eases in and out — an image-to-video clip opens on a held still — and
   * joined untrimmed those read as a pause between scenes.
   */
  trimHeadSeconds: z.number().min(0).max(5).optional(),
  trimTailSeconds: z.number().min(0).max(5).optional(),
  /**
   * For `concat`: at most this many seconds kept of each clip, in order,
   * after the head trim — a story beat that needs seven seconds is cut at
   * seven, so a video's length follows its story rather than always being
   * clips × ten (operator, 2026-10-17). Missing or 0 entries keep the clip.
   */
  keepSeconds: z.array(z.number().min(0).max(60)).max(20).optional(),
  /**
   * For `mixAudio`: voice first, music second — level both to the same
   * loudness, then dip the music whenever the voice speaks (sidechain).
   */
  duck: z.boolean().optional(),
  /** For `mixAudio`: end where the longest input ends (default), or where the first does. */
  mixDuration: z.enum(['longest', 'first']).optional(),
  /**
   * For `voiceover`: line N starts at (N-1) × slotSeconds + leadSeconds and is
   * cut at its slot's end, so a long line never talks over the next scene.
   */
  slotSeconds: z.number().min(0.5).max(600).optional(),
  leadSeconds: z.number().min(0).max(5).optional(),
  /** For `voiceover`: how loud the video's own sound stays under the voice. */
  bedVolume: z.number().min(0).max(2).optional(),
  /** For `addSubtitles`: the .srt to burn when it is not the second input. */
  subtitlePath: z.string().optional(),
  /** For `addSubtitles`: no captions were written, so the video is copied as it is. */
  passThrough: z.boolean().optional(),
  /** For `addSubtitles`: a libass `force_style`, or empty for the file's own. */
  subtitleStyle: z.string().max(400).optional(),
  /** For `particles`: the look drawn over the still. */
  particlePreset: z.enum(PARTICLE_PRESETS).optional(),
  /** For `particles`: the frame's shape. */
  aspect: z.enum(['9:16', '16:9']).optional(),
  /** For `frameGrid`: how many frames to sample, evenly spaced across `durationSeconds`. */
  frameCount: z.number().int().min(2).max(16).optional(),
});
export type MediaOptions = z.infer<typeof optionsSchema>;

export class ArgumentError extends Error {}

export interface BuildInput {
  operation: MediaOperation;
  inputs: string[];
  output: string;
  options: MediaOptions;
  /** For `concat`: each input's streams, probed, so the join can normalise them. */
  concatShape?: ConcatShape;
}

/**
 * What `concat` needs to know about its inputs.
 *
 * The output takes the first input's frame size and rate. `audio[i]` is
 * whether input `i` has a sound track; `seconds[i]` its length, which sizes
 * the silence standing in for a track it lacks.
 */
export interface ConcatShape {
  width: number;
  height: number;
  fps: number;
  video: boolean[];
  audio: boolean[];
  seconds: number[];
  /**
   * Each input's *picture* length, when it differs from `seconds`. The
   * container reports its longest stream, so a clip whose sound outlasts its
   * picture reads long — and joined whole, the picture freezes on its last
   * frame for the difference (8 s of picture under 9.5 s of sound joined to a
   * 1.5 s still, measured).
   */
  videoSeconds?: Array<number | null>;
}

export function buildArgs(input: BuildInput): string[] {
  return withFaststart(buildArgsInner(input), input.output);
}

/**
 * An MP4 the browser can start before it has finished downloading.
 *
 * ffmpeg writes the `moov` atom — the index every player needs first — at the
 * *end* of the file by default, after all the media. Chrome copes by seeking
 * to the tail with a Range request; Safari, iOS, and the Discord and phone
 * players do not, and show a dead control until the whole file is down. On
 * nova on 2026-09-18 two of three recent finals had `moov` at byte 6.8 M of
 * a 6.9 M file, and "the video does not play" was exactly that.
 * `+faststart` makes ffmpeg write the file and then move the index to the
 * front; it costs one extra pass over the output and nothing else. Applied
 * here, once, for every operation that writes an MP4-family container, so a
 * new operation cannot forget it.
 */
export function withFaststart(args: string[], output: string): string[] {
  if (!/\.(mp4|m4v|m4a|mov)$/i.test(output)) return args;
  const at = args.lastIndexOf(output);
  if (at === -1) return args;
  return [...args.slice(0, at), '-movflags', '+faststart', ...args.slice(at)];
}

function buildArgsInner(input: BuildInput): string[] {
  const { operation, inputs, output, options } = input;

  const expected = INPUT_COUNT[operation];
  if (inputs.length < expected.min || inputs.length > expected.max) {
    throw new ArgumentError(
      expected.min === expected.max
        ? `"${operation}" needs exactly ${expected.min} input file${expected.min === 1 ? '' : 's'}, and got ${inputs.length}.`
        : `"${operation}" needs between ${expected.min} and ${expected.max} input files, and got ${inputs.length}.`,
    );
  }

  // `-y` overwrites: the output path is one this tool just made in its own
  // temp directory, so there is nothing to protect, and without it ffmpeg
  // blocks forever waiting for a confirmation nobody can type.
  // `-nostdin` for the same reason — a prompt on a pipe is a hung job.
  const base = ['-hide_banner', '-nostdin', '-y'];

  switch (operation) {
    case 'convert':
      return [...base, ...seek(options), '-i', inputs[0]!, ...quality(options), output];

    case 'trim':
      if (options.startSeconds === undefined && options.endSeconds === undefined) {
        throw new ArgumentError('Trim needs a start, an end, or both.');
      }
      // Seeking *before* `-i` is the fast path: ffmpeg jumps to the keyframe
      // rather than decoding everything it is about to discard. On a long
      // video that is the difference between seconds and minutes.
      return [...base, ...seek(options), '-i', inputs[0]!, ...quality(options), output];

    case 'crop': {
      const { width, height } = require_(options, ['width', 'height']);
      const x = options.x ?? 0;
      const y = options.y ?? 0;
      return [
        ...base,
        '-i',
        inputs[0]!,
        '-vf',
        `crop=${width}:${height}:${x}:${y}`,
        ...quality(options),
        output,
      ];
    }

    case 'resize': {
      if (options.width === undefined && options.height === undefined) {
        throw new ArgumentError('Resize needs a width, a height, or both.');
      }
      // `-2` rather than `-1` for the free dimension: H.264 requires even
      // dimensions, and an odd one fails the encode outright.
      const width = options.width ?? -2;
      const height = options.height ?? -2;
      return [
        ...base,
        '-i',
        inputs[0]!,
        '-vf',
        `scale=${width}:${height}`,
        ...quality(options),
        output,
      ];
    }

    case 'extractAudio':
      // `-vn` drops the video stream. Without it ffmpeg tries to write video
      // into an audio container and fails on the muxer.
      return [...base, ...seek(options), '-i', inputs[0]!, '-vn', output];

    case 'replaceAudio':
      return [
        ...base,
        '-i',
        inputs[0]!,
        '-i',
        inputs[1]!,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        // The video is copied, not re-encoded: replacing a soundtrack should
        // not cost a generation of quality or ten minutes of CPU.
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        // Narration is routinely shorter than the footage; without this the
        // output runs to the longer stream and ends in silence.
        '-shortest',
        output,
      ];

    case 'mixAudio': {
      if (options.duck) return duckedMix(base, inputs, output, options);
      const volumes = options.volumes ?? [];
      const filters = inputs.map(
        (_, index) => `[${index}:a]volume=${volumes[index] ?? 1}[a${index}]`,
      );
      const mixed = inputs.map((_, index) => `[a${index}]`).join('');
      return [
        ...base,
        ...inputs.flatMap((path) => ['-i', path]),
        '-filter_complex',
        // `normalize=0` keeps the volumes as asked. ffmpeg's default divides
        // every input by the number of inputs, so mixing narration with music
        // would quietly halve both.
        // `duration=first` is a voiceover over a music bed: the bed is minutes
        // long and the piece ends when the voice does.
        `${filters.join(';')};${mixed}amix=inputs=${inputs.length}:duration=${options.mixDuration ?? 'longest'}:normalize=0[out]`,
        '-map',
        '[out]',
        output,
      ];
    }

    case 'voiceover': {
      // A narrator over a stitched video (a narrated topic, docs/ideas-studio.md):
      // each line placed at its own scene, the video's own sound kept low
      // beneath, the picture copied untouched. The video must carry a sound
      // track — the topic stitch always writes one, silence where a clip had none.
      const [video, ...lines] = inputs;
      if (!video || !lines.length) throw new ArgumentError('"voiceover" needs the video and then at least one voice line.');
      const slot = options.slotSeconds;
      if (!slot) throw new ArgumentError('"voiceover" needs the slot length — how long each scene runs.');
      const lead = options.leadSeconds ?? 0.3;
      const keep = Math.max(0.5, slot - lead - 0.1);
      const placed = lines.map((_, index) => {
        const delayMs = Math.round((index * slot + lead) * 1000);
        return `[${index + 1}:a]atrim=end=${round(keep)},asetpts=PTS-STARTPTS,adelay=${delayMs}:all=1[v${index}]`;
      });
      const voices = lines.map((_, index) => `[v${index}]`).join('');
      return [
        ...base,
        '-i',
        video,
        ...lines.flatMap((path) => ['-i', path]),
        '-filter_complex',
        `[0:a]volume=${options.bedVolume ?? 0.25}[bed];${placed.join(';')};[bed]${voices}amix=inputs=${lines.length + 1}:duration=first:normalize=0[out]`,
        '-map',
        '0:v:0',
        '-map',
        '[out]',
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        output,
      ];
    }

    case 'concat':
      return concatArgs(base, inputs, output, options, input.concatShape);

    case 'addSubtitles': {
      // Burned in rather than muxed as a track: the target here is social
      // video, which is watched muted and where a soft subtitle track is
      // simply never displayed.
      const srt = inputs[1] ?? options.subtitlePath;
      if (!srt && options.passThrough) return [...base, '-i', inputs[0]!, '-c', 'copy', output];
      if (!srt) throw new ArgumentError('"addSubtitles" needs an .srt as its second input, or captions on the node.');
      const style = options.subtitleStyle ? `:force_style='${options.subtitleStyle.replace(/'/g, '')}'` : '';
      return [
        ...base,
        '-i',
        inputs[0]!,
        '-vf',
        `subtitles=${escapeFilterPath(srt)}${style}`,
        ...reencodeQuality(options),
        output,
      ];
    }

    case 'extractFrame':
      return [
        ...base,
        '-ss',
        String(options.atSeconds ?? 0),
        '-i',
        inputs[0]!,
        // One frame, and `-update` so the muxer writes a single image rather
        // than treating the output as a numbered sequence.
        '-frames:v',
        '1',
        '-update',
        '1',
        output,
      ];

    case 'lastFrame':
      // The closing frame, for animating the next clip from exactly where
      // this one ended. `-sseof -1` (an input option, so before `-i`) seeks
      // to one second before the end; then every decoded frame overwrites
      // the single `-update` output and the last one wins. Deliberately no
      // `-frames:v 1` — that would be the *first* frame of the final second —
      // and no ffprobe timestamp, which a variable-frame-rate clip lands past.
      return [...base, '-sseof', '-1', '-i', inputs[0]!, '-update', '1', output];

    case 'frameGrid': {
      // Evenly spaced stills from across the whole clip, tiled into one
      // image — so a vision call that only ever sees `image_url` parts gets
      // a sense of the clip's pacing and beats, not one frozen instant.
      // `fps=1/interval` emits one frame every `interval` seconds; `tile`
      // then lays N of those into a near-square grid in a single pass.
      const { durationSeconds } = require_(options, ['durationSeconds']);
      const frameCount = Math.max(2, Math.min(16, options.frameCount ?? 8));
      const cols = Math.ceil(Math.sqrt(frameCount));
      const rows = Math.ceil(frameCount / cols);
      const interval = Math.max(durationSeconds / frameCount, 1 / 60);
      return [
        ...base,
        '-i',
        inputs[0]!,
        '-vf',
        `fps=1/${round(interval)},scale=480:-2,tile=${cols}x${rows}`,
        '-frames:v',
        '1',
        '-update',
        '1',
        output,
      ];
    }

    case 'normalizeAudio':
      // EBU R128 via `loudnorm`, not peak normalisation: loudness is what a
      // listener notices and what every platform measures.
      return [
        ...base,
        '-i',
        inputs[0]!,
        '-af',
        `loudnorm=I=${options.loudness ?? -14}:TP=-1.5:LRA=11`,
        output,
      ];

    case 'changeFps': {
      const { fps } = require_(options, ['fps']);
      return [...base, '-i', inputs[0]!, '-r', String(fps), ...quality(options), output];
    }

    case 'loopTo': {
      // The whole of "make an 8-second clip last as long as a 20-minute
      // track", and of the opposite case, in one operation: `-stream_loop -1`
      // repeats the input forever and `-t` cuts it at the target, so a source
      // shorter than the target loops and a longer one is simply trimmed.
      const { durationSeconds } = require_(options, ['durationSeconds']);
      return [
        ...base,
        // Before `-i`: it is an input option, and after the input it is
        // silently ignored — the output is then one copy of the source, which
        // looks like the operation ran and did nothing.
        '-stream_loop',
        '-1',
        '-i',
        inputs[0]!,
        '-t',
        String(durationSeconds),
        // A genuine stream copy. Twenty minutes of video re-encoded to say the
        // same thing twice costs several minutes of CPU and a generation of
        // quality, for no change to a single frame.
        '-c',
        'copy',
        output,
      ];
    }

    case 'fitToAudio':
      // `loopTo` and `replaceAudio` in one, sized by the audio rather than by
      // a number typed into a field: the video loops forever (`-stream_loop`
      // before `-i`, or it is silently ignored) and `-shortest` ends the
      // output where the track ends. So a ten-second clip under a two-minute
      // song is a two-minute video, and the same graph under a twenty-minute
      // track is twenty minutes — without anyone retyping a duration when the
      // music node's output changes length. Video copied, never re-encoded.
      return [
        ...base,
        '-stream_loop',
        '-1',
        '-i',
        inputs[0]!,
        '-i',
        inputs[1]!,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        '-shortest',
        output,
      ];

    case 'crossfadeConcat': {
      // Butt-joining generated audio segments leaves an audible seam at every
      // join — the phase and the room tone do not match across a model's runs.
      // `acrossfade` overlaps them instead, which is what "do not abruptly cut
      // audio" actually requires.
      const overlap = options.crossfadeSeconds ?? 2;
      const filters: string[] = [];
      let previous = '0:a';

      for (let index = 1; index < inputs.length; index += 1) {
        const label = index === inputs.length - 1 ? 'out' : `x${index}`;
        filters.push(
          `[${previous}][${index}:a]acrossfade=d=${overlap}:c1=tri:c2=tri[${label}]`,
        );
        previous = label;
      }

      return [
        ...base,
        ...inputs.flatMap((path) => ['-i', path]),
        '-filter_complex',
        filters.join(';'),
        '-map',
        '[out]',
        output,
      ];
    }

    case 'padToLandscape': {
      // Portrait parts joined into one landscape film (docs/adr/0036). Four
      // 30-second Shorts back to back are still a Short: YouTube files a
      // 9:16 video under three minutes on the Shorts shelf whatever its
      // length, so the compilation is 16:9 — each part centred, height-fitted,
      // on a blurred and enlarged copy of itself filling the frame. The
      // concat *filter* rather than the demuxer, because the parts were
      // rendered on different days and need not share a size or a rate;
      // every stream is normalised first so the join is accepted.
      const width = options.width ?? 1920;
      const height = options.height ?? 1080;
      const filters: string[] = [];
      inputs.forEach((_, index) => {
        filters.push(
          `[${index}:v]split[bg${index}][fg${index}]`,
          `[bg${index}]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},boxblur=20:10[b${index}]`,
          `[fg${index}]scale=-2:${height}[f${index}]`,
          `[b${index}][f${index}]overlay=(W-w)/2:(H-h)/2,setsar=1,fps=30,format=yuv420p[v${index}]`,
          `[${index}:a]aformat=sample_rates=48000:channel_layouts=stereo[a${index}]`,
        );
      });
      filters.push(`${inputs.map((_, index) => `[v${index}][a${index}]`).join('')}concat=n=${inputs.length}:v=1:a=1[outv][outa]`);
      return [
        ...base,
        ...inputs.flatMap((path) => ['-i', path]),
        '-filter_complex',
        filters.join(';'),
        '-map',
        '[outv]',
        '-map',
        '[outa]',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        ...quality(options),
        output,
      ];
    }

    case 'particles': {
      // A still that breathes — a slow zoom in and back out over the clip, so
      // the loop has no seam — with the particle layer from stdin blended over
      // it with `screen`, which only ever brightens: black in the layer is "no
      // particle". The still is scaled to twice the frame first, because
      // zoompan rounds its crop to whole pixels and at 1× that rounding is a
      // visible judder.
      const durationSeconds = options.durationSeconds ?? 10;
      const aspect = options.aspect ?? '9:16';
      const [width, height] = aspect === '16:9' ? [1920, 1080] : [1080, 1920];
      const layer = particleLayerSize(aspect);
      const frames = particleFrameCount(durationSeconds);
      const zoom = `1.04+0.04*sin(2*PI*on/${frames})`;
      return [
        ...base,
        '-loop',
        '1',
        '-framerate',
        String(PARTICLE_FPS),
        '-t',
        String(durationSeconds),
        '-i',
        inputs[0]!,
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgb24',
        '-s',
        `${layer.width}x${layer.height}`,
        '-framerate',
        String(PARTICLE_FPS),
        '-i',
        'pipe:0',
        '-filter_complex',
        [
          `[0:v]scale=${width * 2}:${height * 2}:force_original_aspect_ratio=increase,crop=${width * 2}:${height * 2},` +
            `zoompan=z='${zoom}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${width}x${height}:fps=${PARTICLE_FPS},format=gbrp[still]`,
          `[1:v]scale=${width}:${height}:flags=bicubic,format=gbrp[layer]`,
          `[still][layer]blend=all_mode=screen,format=yuv420p[out]`,
        ].join(';'),
        '-map',
        '[out]',
        '-frames:v',
        String(frames),
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-crf',
        String(options.crf ?? 20),
        '-preset',
        options.preset ?? 'veryfast',
        output,
      ];
    }

    case 'still': {
      // A picture held as a clip — no zoom, no particles (the operator,
      // 2026-10-05: the audiobook wants none). Cropped to fill the frame, and
      // encoded once at a short length so `fitToAudio` can loop it by copy
      // under a reading of any length; `stillimage` keeps it a few hundred KB.
      const durationSeconds = options.durationSeconds ?? 10;
      const [width, height] = (options.aspect ?? '9:16') === '16:9' ? [1920, 1080] : [1080, 1920];
      return [
        ...base,
        '-loop',
        '1',
        '-framerate',
        String(PARTICLE_FPS),
        '-t',
        String(durationSeconds),
        '-i',
        inputs[0]!,
        '-vf',
        `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},format=yuv420p`,
        '-c:v',
        'libx264',
        '-tune',
        'stillimage',
        '-pix_fmt',
        'yuv420p',
        '-crf',
        String(options.crf ?? 20),
        '-preset',
        options.preset ?? 'veryfast',
        output,
      ];
    }

    case 'seamlessLoop': {
      // Crossfades the tail of a clip onto its own head, so the wrap point
      // stops being a cut. Unlike `loopTo` this **re-encodes** — a filter graph
      // cannot be applied to a copied stream — which is the price of the seam
      // going away, and is why both are offered rather than one.
      const overlap = options.crossfadeSeconds ?? 1;
      const { durationSeconds } = require_(options, ['durationSeconds']);
      return [
        ...base,
        '-stream_loop',
        '-1',
        '-i',
        inputs[0]!,
        '-t',
        String(durationSeconds),
        '-filter_complex',
        `[0:v]split[a][b];[a][b]xfade=transition=fade:duration=${overlap}:offset=0[out]`,
        '-map',
        '[out]',
        ...quality(options),
        output,
      ];
    }
  }
}

/** The particle clip's frame rate, and how many frames a loop of this length is. */
export const PARTICLE_FPS = 30;
export function particleFrameCount(seconds: number): number {
  return Math.max(1, Math.round(seconds * PARTICLE_FPS));
}

/** `-ss` and `-to`, placed before `-i` so the seek is a jump, not a decode. */
function seek(options: MediaOptions): string[] {
  const args: string[] = [];
  if (options.startSeconds !== undefined) args.push('-ss', String(options.startSeconds));
  if (options.endSeconds !== undefined) args.push('-to', String(options.endSeconds));
  return args;
}

/**
 * Encoder settings, only where they were asked for.
 *
 * Left to ffmpeg's defaults otherwise: it picks a codec from the output
 * extension, and second-guessing that is how a tool ends up unable to write a
 * format it could have handled.
 */
function quality(options: MediaOptions): string[] {
  const args: string[] = [];
  if (options.crf !== undefined) args.push('-crf', String(options.crf));
  if (options.preset) args.push('-preset', options.preset);
  return args;
}

/**
 * Encoder settings for an operation that re-encodes a long video — a film's
 * sixty shots joined, its captions burned in. `veryfast` unless a preset was
 * asked for: libx264's own default, `medium`, took a ten-minute film past the
 * time limit on nova's two shared cores (2026-10-04), and the cost of
 * `veryfast` is a somewhat larger file, not a worse picture at the same CRF.
 */
function reencodeQuality(options: MediaOptions): string[] {
  return quality({ ...options, preset: options.preset ?? 'veryfast' });
}

/**
 * How much longer than its clips a join may come out before it counts as
 * broken. Each clip's sound carries a few hundredths of a second of encoder
 * padding, so the excess grows with the count: sixty film shots came out
 * 601.1 s against 599.3 s (nova, 2026-10-04) and a flat one second refused a
 * good film. A broken timeline is minutes over, not seconds — the "20-second"
 * video was 146.
 */
export function joinSlackSeconds(clips: number): number {
  return Math.max(1, 0.05 * clips);
}

/**
 * How long one encode may run: eight seconds of wall time per second of
 * media, never under fifteen minutes and never over two hours. A flat fifteen
 * minutes was right for a Short and killed a ten-minute film's stitch on
 * nova, where the encode shares two cores with the gateway's browsers.
 */
export const MIN_RUN_MS = 15 * 60_000;
export const MAX_RUN_MS = 2 * 60 * 60_000;
export function runBudgetMs(mediaSeconds: number | null): number {
  if (!mediaSeconds || !Number.isFinite(mediaSeconds)) return MIN_RUN_MS;
  return Math.min(MAX_RUN_MS, Math.max(MIN_RUN_MS, Math.round(mediaSeconds * 8 * 1000)));
}

function require_<K extends keyof MediaOptions>(
  options: MediaOptions,
  keys: K[],
): Required<Pick<MediaOptions, K>> {
  for (const key of keys) {
    if (options[key] === undefined) throw new ArgumentError(`This operation needs "${key}".`);
  }
  return options as Required<Pick<MediaOptions, K>>;
}

/**
 * Escapes a path for use *inside* a filter expression.
 *
 * The `subtitles=` filter parses its argument, so a colon or a backslash in the
 * path changes the meaning of the filter rather than naming a file. This is the
 * one place a path is not simply an argv entry.
 */
export function escapeFilterPath(path: string): string {
  return path.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

const round = (value: number) => Math.round(value * 1000) / 1000;

/**
 * The part of each clip a `concat` keeps, or null for the whole clip.
 *
 * A clip whose length is unknown, or that a trim would leave under a second,
 * is kept whole: cutting blind could take the only frames it has.
 */
export function concatWindows(
  shape: ConcatShape | undefined,
  options: Pick<MediaOptions, 'trimHeadSeconds' | 'trimTailSeconds' | 'keepSeconds'>,
): Array<{ start: number; end: number } | null> {
  const head = options.trimHeadSeconds ?? 0;
  const tail = options.trimTailSeconds ?? 0;
  return (shape?.seconds ?? []).map((container, index) => {
    const picture = shape?.videoSeconds?.[index];
    const seconds = picture && picture > 0 ? Math.min(picture, container > 0 ? container : picture) : container;
    // Sound running past the picture is cut even when no trim was asked for.
    const overruns = seconds < container - 0.05;
    const keep = options.keepSeconds?.[index] ?? 0;
    // A beat shorter than what the trims leave ends there; under a second is
    // never asked for, so it is ignored rather than trusted.
    const keeps = keep >= 1 && keep < seconds - head - tail;
    if ((head + tail <= 0 && !overruns && !keeps) || seconds <= 0) return null;
    if (seconds - head - tail < 1) return overruns ? { start: 0, end: round(seconds) } : null;
    return { start: round(head), end: round(keeps ? head + keep : seconds - tail) };
  });
}

/** How long a `concat` of these clips should run, trims included. */
export function concatSeconds(shape: ConcatShape, options: Pick<MediaOptions, 'trimHeadSeconds' | 'trimTailSeconds' | 'keepSeconds'>): number {
  const windows = concatWindows(shape, options);
  return shape.seconds.reduce((sum, seconds, index) => {
    const window = windows[index];
    return sum + (window ? window.end - window.start : seconds);
  }, 0);
}

/**
 * Clips joined end to end, through the concat *filter*.
 *
 * Never the concat demuxer: it reads every file in the first one's time base,
 * so two Flow clips from different accounts — one `1/12288`, the other
 * `1/90000`, both a true ten seconds — joined into a 146-second video
 * (AnimeDrift and FoodFlow on nova, 2026-10-01). Every stream is normalised to
 * the first input's size, rate and sample format first, which the filter
 * requires; a clip with no sound track gets silence of its own length.
 */
function concatArgs(
  base: string[],
  inputs: string[],
  output: string,
  options: MediaOptions,
  shape: ConcatShape | undefined,
): string[] {
  const video = shape?.video ?? inputs.map(() => true);
  const audio = shape?.audio ?? inputs.map(() => true);
  const audioOnly = video.every((has) => !has);
  if (!audioOnly && video.some((has) => !has)) {
    throw new ArgumentError('Concat cannot join video clips with audio-only files. Bind only videos, or only audio.');
  }
  const windows = concatWindows(shape, options);
  const filters: string[] = [];
  const parts: string[] = [];
  inputs.forEach((_, index) => {
    const window = windows[index];
    if (!audioOnly) {
      const width = shape?.width ?? 1080;
      const height = shape?.height ?? 1920;
      const fps = shape?.fps ?? 30;
      const cut = window ? `trim=start=${window.start}:end=${window.end},setpts=PTS-STARTPTS,` : '';
      filters.push(
        `[${index}:v]${cut}scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
          `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps},format=yuv420p[v${index}]`,
      );
    }
    // A trimmed clip's sound is cut to exactly its picture's window — padded
    // when short, clamped when long — because a segment lasts as long as its
    // longest stream, and sound outlasting the picture freezes the last frame.
    const length = window ? window.end - window.start : (shape?.seconds[index] ?? 0);
    const clamp = window
      ? `atrim=start=${window.start}:end=${window.end},asetpts=PTS-STARTPTS,apad,atrim=duration=${round(length)},`
      : '';
    filters.push(
      audio[index]
        ? `[${index}:a]${clamp}aformat=sample_rates=48000:channel_layouts=stereo[a${index}]`
        : `anullsrc=r=48000:cl=stereo,atrim=duration=${round(length)}[a${index}]`,
    );
    parts.push(audioOnly ? `[a${index}]` : `[v${index}][a${index}]`);
  });
  filters.push(`${parts.join('')}concat=n=${inputs.length}:v=${audioOnly ? 0 : 1}:a=1${audioOnly ? '' : '[outv]'}[outa]`);
  return [
    ...base,
    ...inputs.flatMap((path) => ['-i', path]),
    '-filter_complex',
    filters.join(';'),
    ...(audioOnly ? [] : ['-map', '[outv]']),
    '-map',
    '[outa]',
    ...(audioOnly ? [] : ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac']),
    ...(audioOnly ? quality(options) : reencodeQuality(options)),
    output,
  ];
}

/**
 * Dialogue over a score, mixed the way an editor does it (the operator,
 * 2026-10-04: "the background music is very loud in LittHam"). A fixed
 * volume cannot work across sources: Gemini's score arrives mastered loud and
 * Flow's dialogue quiet, so 18 % of the score still fought the voices. Both
 * are levelled to −16 LUFS first, the score is then set under the voice by
 * its volume (0.3 when none is given, about −10 dB), and it **ducks** — a
 * sidechain compressor keyed on the voice pulls it down a further ~8 dB while
 * anyone speaks and lets it back up in the gaps.
 */
function duckedMix(base: string[], inputs: string[], output: string, options: MediaOptions): string[] {
  if (inputs.length !== 2) throw new ArgumentError('A ducked mix takes exactly two files: the voice, then the music.');
  const bed = options.volumes?.[1] ?? 0.3;
  const voice = options.volumes?.[0] ?? 1;
  const level = 'loudnorm=I=-16:TP=-1.5:LRA=11';
  return [
    ...base,
    '-i',
    inputs[0]!,
    '-i',
    inputs[1]!,
    '-filter_complex',
    [
      `[0:a]${level},volume=${voice},asplit=2[voice][key]`,
      `[1:a]${level},volume=${bed}[bedraw]`,
      '[bedraw][key]sidechaincompress=threshold=0.02:ratio=6:attack=30:release=500:makeup=1[bed]',
      `[voice][bed]amix=inputs=2:duration=${options.mixDuration ?? 'first'}:normalize=0[out]`,
    ].join(';'),
    '-map',
    '[out]',
    output,
  ];
}

/**
 * Parses ffmpeg's progress line.
 *
 * ffmpeg reports `time=00:01:23.45` on stderr as it works. With the input's
 * duration from ffprobe, that becomes a percentage — which for a ten-minute
 * encode is the difference between a job that looks stuck and one that is
 * visibly working.
 */
export function parseProgressSeconds(line: string): number | null {
  const match = /time=(\d+):(\d{2}):(\d{2})(?:\.(\d+))?/.exec(line);
  if (!match) return null;
  const [, hours, minutes, seconds, fraction] = match;
  return (
    Number(hours) * 3600 +
    Number(minutes) * 60 +
    Number(seconds) +
    Number(`0.${fraction ?? '0'}`)
  );
}
