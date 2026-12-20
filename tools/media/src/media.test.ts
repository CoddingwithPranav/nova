import { describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import { resolveToolManifest, ToolPermanentError, type ToolContext } from '@homelab/tool-sdk';
import {
  ArgumentError,
  buildArgs,
  escapeFilterPath,
  concatSeconds,
  concatWindows,
  INPUT_COUNT,
  OPERATIONS,
  parseProgressSeconds,
  withFaststart,
} from './args.js';
import { cuesFromText, looksLikeSrt, SUBTITLE_STYLES, toSrt } from './captions.js';
import { artifactKind, ffmpegTool, lastProgressSeconds, mimeTypeFor, parseProbe, shapeOf } from './ffmpeg.js';
import { place, textLayer, thumbnailTool, wrap } from './thumbnail.js';

const build = (over: Partial<Parameters<typeof buildArgs>[0]> = {}) =>
  buildArgs({
    operation: 'convert',
    inputs: ['/tmp/in.mov'],
    output: '/tmp/out.mp4',
    options: {},
    ...over,
  });

describe('buildArgs', () => {
  it('never lets ffmpeg wait for input it cannot receive', () => {
    // `-y` and `-nostdin`: a prompt on a pipe is a hung job holding a
    // resource reservation until the timeout fires.
    const args = build();
    expect(args).toContain('-y');
    expect(args).toContain('-nostdin');
  });

  it('seeks before the input, which is a jump rather than a decode', () => {
    // On a long video this is the difference between seconds and minutes.
    const args = build({ operation: 'trim', options: { startSeconds: 30, endSeconds: 45 } });
    expect(args.indexOf('-ss')).toBeLessThan(args.indexOf('-i'));
    expect(args.slice(args.indexOf('-ss'), args.indexOf('-ss') + 4)).toEqual([
      '-ss',
      '30',
      '-to',
      '45',
    ]);
  });

  it('refuses a trim with no bounds', () => {
    expect(() => build({ operation: 'trim' })).toThrow(ArgumentError);
  });

  it('leaves the free dimension even, as H.264 requires', () => {
    // `-1` is the obvious choice and produces an odd height that fails the
    // encode outright.
    expect(build({ operation: 'resize', options: { width: 1080 } })).toContain('scale=1080:-2');
  });

  it('copies the video when only the audio is being replaced', () => {
    // Re-encoding would cost a generation of quality and ten minutes of CPU
    // for a change that touches no video frame.
    const args = build({
      operation: 'replaceAudio',
      inputs: ['/tmp/video.mp4', '/tmp/voice.mp3'],
    });
    expect(args).toEqual(expect.arrayContaining(['-c:v', 'copy', '-shortest']));
  });

  it('keeps mixed volumes as asked rather than dividing them', () => {
    // ffmpeg's amix default divides by the input count, so narration over
    // music would come out at half the requested level for both.
    const args = build({
      operation: 'mixAudio',
      inputs: ['/tmp/a.mp3', '/tmp/b.mp3'],
      options: { volumes: [1, 0.25] },
    });
    const filter = args[args.indexOf('-filter_complex') + 1]!;
    expect(filter).toContain('volume=1');
    expect(filter).toContain('volume=0.25');
    expect(filter).toContain('normalize=0');
  });

  it('normalises to EBU R128, which is what platforms measure', () => {
    const args = build({ operation: 'normalizeAudio', options: { loudness: -14 } });
    expect(args[args.indexOf('-af') + 1]).toBe('loudnorm=I=-14:TP=-1.5:LRA=11');
  });

  it('writes one image, not a numbered sequence', () => {
    const args = build({ operation: 'extractFrame', output: '/tmp/f.jpg', options: { atSeconds: 5 } });
    expect(args).toEqual(expect.arrayContaining(['-frames:v', '1', '-update', '1']));
  });

  it('takes the last frame by seeking from the end, and lets every later frame overwrite', () => {
    const args = build({ operation: 'lastFrame', output: '/tmp/last.jpg' });
    // `-sseof` is an input option: after `-i` ffmpeg ignores it and the
    // output is the *first* frame. And no `-frames:v 1` — that would be the
    // first frame of the final second, not the last frame of the clip.
    expect(args.indexOf('-sseof')).toBeLessThan(args.indexOf('-i'));
    expect(args[args.indexOf('-sseof') + 1]).toBe('-1');
    expect(args).toEqual(expect.arrayContaining(['-update', '1']));
    expect(args).not.toContain('-frames:v');
  });

  it('samples evenly spaced frames into one tiled image', () => {
    // 8 frames over a 40s clip is one every 5s, tiled 3x3 (ceil(sqrt(8))=3).
    const args = build({ operation: 'frameGrid', output: '/tmp/grid.jpg', options: { durationSeconds: 40, frameCount: 8 } });
    const filter = args[args.indexOf('-vf') + 1]!;
    expect(filter).toContain('fps=1/5');
    expect(filter).toContain('tile=3x3');
    expect(args).toEqual(expect.arrayContaining(['-frames:v', '1', '-update', '1']));
  });

  it('refuses a frame grid with no known duration', () => {
    expect(() => build({ operation: 'frameGrid', options: { frameCount: 8 } })).toThrow(ArgumentError);
  });

  it('checks the input count for every operation', () => {
    for (const operation of OPERATIONS) {
      const expected = INPUT_COUNT[operation];
      expect(() =>
        build({ operation, inputs: Array.from({ length: expected.min - 1 }, () => '/tmp/x') }),
      ).toThrow(ArgumentError);
    }
  });

  it('applies quality settings only when they were asked for', () => {
    // ffmpeg picks a codec from the extension; second-guessing that is how a
    // tool ends up unable to write a format it could have handled.
    expect(build()).not.toContain('-crf');
    expect(build({ options: { crf: 20, preset: 'slow' } })).toEqual(
      expect.arrayContaining(['-crf', '20', '-preset', 'slow']),
    );
  });

  it('builds an argv array, never a shell string', () => {
    // A filename with a space or a quote turns a shell string into a broken
    // command or an injection. An argv array cannot be re-parsed.
    const args = build({ inputs: ["/tmp/a file's name.mov"] });
    expect(args).toContain("/tmp/a file's name.mov");
  });
});

describe('escapeFilterPath', () => {
  it('escapes the characters the subtitles filter would otherwise parse', () => {
    // The one place a path is not simply an argv entry: the filter parses its
    // own argument, so a colon changes the meaning rather than naming a file.
    expect(escapeFilterPath('/tmp/a:b/c.srt')).toBe('/tmp/a\\:b/c.srt');
    expect(escapeFilterPath("/tmp/o'clock.srt")).toBe("/tmp/o\\'clock.srt");
  });
});

describe('concat', () => {
  // The two Flow clips that joined into a 146-second "20-second" video on nova:
  // the same size, rate and length, but different video time bases.
  const flowA =
    '  Duration: 00:00:10.01, start: 0.000000, bitrate: 3478 kb/s\n' +
    '  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709, progressive), 720x1280 [SAR 1:1 DAR 9:16], 3341 kb/s, 24 fps, 24 tbr, 12288 tbn (default)\n' +
    '  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 48000 Hz, stereo, fltp, 128 kb/s (default)\n';
  const flowB = flowA.replace('12288 tbn', '90k tbn').replace('00:00:10.01', '00:00:10.03');
  const shape = shapeOf([parseProbe(flowA), parseProbe(flowB)]);
  const concat = (over: Partial<Parameters<typeof buildArgs>[0]> = {}) =>
    build({ operation: 'concat', inputs: ['/tmp/a.mp4', '/tmp/b.mp4'], concatShape: shape, ...over });
  const graphOf = (args: string[]) => args[args.indexOf('-filter_complex') + 1]!;

  it('reads a clip\'s shape out of ffmpeg\'s banner', () => {
    expect(parseProbe(flowA)).toEqual({
      seconds: 10.01,
      width: 720,
      height: 1280,
      fps: 24,
      hasVideo: true,
      hasAudio: true,
    });
  });

  it('joins with the concat filter, never the demuxer', () => {
    // The demuxer reads every file in the first one's time base.
    const args = concat();
    expect(args).not.toContain('-f');
    expect(graphOf(args)).toContain('[v0][a0][v1][a1]concat=n=2:v=1:a=1[outv][outa]');
    expect(args.filter((arg) => arg === '-i')).toHaveLength(2);
  });

  it('normalises every clip to the first one\'s size and rate', () => {
    const graph = graphOf(concat());
    for (const index of [0, 1]) {
      expect(graph).toContain(
        `[${index}:v]scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24,format=yuv420p[v${index}]`,
      );
      expect(graph).toContain(`[${index}:a]aformat=sample_rates=48000:channel_layouts=stereo[a${index}]`);
    }
  });

  it('gives a silent clip silence of its own length', () => {
    const silent = flowB.split('\n').filter((line) => !line.includes('Audio:')).join('\n');
    const graph = graphOf(concat({ concatShape: shapeOf([parseProbe(flowA), parseProbe(silent)]) }));
    expect(graph).toContain('anullsrc=r=48000:cl=stereo,atrim=duration=10.03[a1]');
    expect(graph).not.toContain('[1:a]');
  });

  it('joins audio-only files as audio', () => {
    const track = '  Duration: 00:01:00.00, start: 0.000000\n  Stream #0:0: Audio: mp3, 44100 Hz, stereo\n';
    const args = concat({
      output: '/tmp/out.mp3',
      concatShape: shapeOf([parseProbe(track), parseProbe(track)]),
    });
    expect(graphOf(args)).toContain('[a0][a1]concat=n=2:v=0:a=1[outa]');
    expect(args).not.toContain('[outv]');
  });

  it('refuses to join videos with audio-only files', () => {
    const track = '  Duration: 00:01:00.00, start: 0.000000\n  Stream #0:0: Audio: mp3, 44100 Hz, stereo\n';
    expect(() => concat({ concatShape: shapeOf([parseProbe(flowA), parseProbe(track)]) })).toThrow(ArgumentError);
  });

  it('cuts every clip to the same window in picture and sound', () => {
    // A generated clip opens on a held still and eases out; untrimmed, the
    // join reads as a pause between scenes.
    const graph = graphOf(concat({ options: { trimHeadSeconds: 0.25, trimTailSeconds: 0.15 } }));
    expect(graph).toContain('[0:v]trim=start=0.25:end=9.86,setpts=PTS-STARTPTS,scale=');
    expect(graph).toContain('[1:v]trim=start=0.25:end=9.88,setpts=PTS-STARTPTS,scale=');
    // Sound clamped to the picture's window, so it cannot outlast it and freeze the frame.
    expect(graph).toContain('[0:a]atrim=start=0.25:end=9.86,asetpts=PTS-STARTPTS,apad,atrim=duration=9.61,aformat=');
  });

  it('gives a trimmed silent clip silence of its trimmed length', () => {
    const silent = flowB.split('\n').filter((line) => !line.includes('Audio:')).join('\n');
    const graph = graphOf(
      concat({
        concatShape: shapeOf([parseProbe(flowA), parseProbe(silent)]),
        options: { trimHeadSeconds: 0.25, trimTailSeconds: 0.15 },
      }),
    );
    expect(graph).toContain('anullsrc=r=48000:cl=stereo,atrim=duration=9.63[a1]');
  });

  it('keeps a clip whole when its length is unknown or a trim would gut it', () => {
    expect(concatWindows(shapeOf([parseProbe(''), parseProbe(flowA)]), { trimHeadSeconds: 0.5 })).toEqual([
      null,
      { start: 0.5, end: 10.01 },
    ]);
    expect(concatWindows(shape, { trimHeadSeconds: 5, trimTailSeconds: 4.5 })).toEqual([null, null]);
    expect(concatWindows(shape, {})).toEqual([null, null]);
  });

  it('keeps only each beat\'s own seconds of a clip, so the length follows the story', () => {
    const ten = { ...shape, seconds: [10, 10, 10], videoSeconds: [10, 10, 10] };
    const options = { trimHeadSeconds: 0.25, trimTailSeconds: 0.15, keepSeconds: [7, 0, 12] };
    expect(concatWindows(ten, options)).toEqual([
      { start: 0.25, end: 7.25 },
      { start: 0.25, end: 9.85 },
      { start: 0.25, end: 9.85 },
    ]);
    expect(concatSeconds(ten, options)).toBeCloseTo(7 + 9.6 + 9.6);
  });

  it('cuts sound that outlasts the picture, even with no trim asked for', () => {
    // 8 s of picture under 9.5 s of sound joined to a 1.5 s frozen frame (measured).
    const long = { ...shape, seconds: [9.5, 8], videoSeconds: [8, 8] };
    expect(concatWindows(long, {})).toEqual([{ start: 0, end: 8 }, null]);
    expect(concatWindows(long, { trimHeadSeconds: 0.25, trimTailSeconds: 0.15 })).toEqual([
      { start: 0.25, end: 7.85 },
      { start: 0.25, end: 7.85 },
    ]);
    expect(concatSeconds(long, {})).toBeCloseTo(16);
  });

  it('reads the picture\'s length from the last progress line', () => {
    expect(lastProgressSeconds('frame=  96 time=00:00:04.00 bitrate\nframe= 192 time=00:00:08.00 bitrate')).toBe(8);
    expect(lastProgressSeconds('no progress')).toBeNull();
  });

  it('expects the trimmed length, so the length guard still holds', () => {
    expect(concatSeconds(shape, {})).toBeCloseTo(20.04);
    expect(concatSeconds(shape, { trimHeadSeconds: 0.25, trimTailSeconds: 0.15 })).toBeCloseTo(19.24);
  });

  it('assumes video with sound when nothing could be probed', () => {
    const blank = shapeOf([parseProbe(''), parseProbe('')]);
    expect(blank).toMatchObject({ width: 1080, height: 1920, fps: 30, video: [true, true], audio: [true, true] });
  });
});

describe('parseProgressSeconds', () => {
  it('reads the time out of an ffmpeg progress line', () => {
    expect(parseProgressSeconds('frame=  120 fps=30 time=00:01:23.45 bitrate=…')).toBeCloseTo(83.45);
    expect(parseProgressSeconds('time=01:00:00')).toBe(3600);
  });

  it('ignores everything else ffmpeg writes to stderr', () => {
    expect(parseProgressSeconds('Stream #0:0: Video: h264')).toBeNull();
  });
});

describe('format mapping', () => {
  it('maps a format to a mime type and an artifact kind', () => {
    expect(mimeTypeFor('mp4')).toBe('video/mp4');
    expect(artifactKind('mp4')).toBe('VIDEO');
    expect(artifactKind('mp3')).toBe('AUDIO');
    expect(artifactKind('jpg')).toBe('IMAGE');
    expect(artifactKind('bin')).toBe('OTHER');
  });
});

describe('the FFmpeg node', () => {
  it('reserves CPU and memory, because encoding really uses them', () => {
    expect(resolveToolManifest(ffmpegTool).resources).toMatchObject({
      cpuCores: 2,
      memoryMb: 1000,
    });
  });

  it('never throws from its health check', async () => {
    // It runs every 60 seconds for every registered tool.
    const health = await ffmpegTool.healthCheck();
    expect(['HEALTHY', 'UNAVAILABLE']).toContain(health.status);
  });

  it('refuses the wrong number of inputs before touching the disk', async () => {
    const ctx = { readArtifact: vi.fn() } as unknown as ToolContext;
    const error = await ffmpegTool
      .execute(
        ffmpegTool.inputSchema.parse({ operation: 'replaceAudio', files: ['a'] }),
        ctx,
      )
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ToolPermanentError);
    expect(ctx.readArtifact).not.toHaveBeenCalled();
  });
});

describe('thumbnail text layout', () => {
  it('wraps on whole words', () => {
    expect(wrap('one two three four', 9)).toEqual(['one two', 'three', 'four']);
  });

  it('escapes XML, so a title with an ampersand still renders', () => {
    // libvips fails the whole render on invalid SVG, over a character a person
    // is entitled to type.
    const svg = textLayer({
      text: 'Tips & Tricks <2026>',
      width: 1280,
      height: 720,
      fontSize: 72,
      color: '#fff',
      plate: '#000',
      position: 'bottom-left',
    });
    expect(svg).toContain('Tips &amp; Tricks &lt;2026&gt;');
    expect(svg).not.toContain('& T');
  });

  it('omits the plate when it is transparent', () => {
    const svg = textLayer({
      text: 'Hi',
      width: 100,
      height: 100,
      fontSize: 12,
      color: '#fff',
      plate: 'transparent',
      position: 'center',
    });
    expect(svg).not.toContain('<rect');
  });

  it('caps at four lines, so a long title cannot cover the image', () => {
    const svg = textLayer({
      text: Array.from({ length: 60 }, () => 'word').join(' '),
      width: 400,
      height: 300,
      fontSize: 40,
      color: '#fff',
      plate: '#000',
      position: 'top-left',
    });
    expect(svg.match(/<text/g)).toHaveLength(4);
  });
});

describe('place', () => {
  it('puts a layer in each corner and the centre', () => {
    expect(place('top-left', 1000, 500, 100, 50, 10)).toEqual({ top: 10, left: 10 });
    expect(place('bottom-right', 1000, 500, 100, 50, 10)).toEqual({ top: 440, left: 890 });
    expect(place('center', 1000, 500, 100, 50, 10)).toEqual({ top: 225, left: 450 });
  });

  it('clamps an overlay bigger than the canvas', () => {
    // A negative offset is refused outright by sharp rather than cropped.
    expect(place('bottom-right', 100, 100, 200, 200, 10)).toEqual({ top: 0, left: 0 });
  });
});

describe('the Thumbnail node', () => {
  it('refuses an oversized source before decoding it', async () => {
    const ctx = {
      readArtifact: vi.fn(async () => ({
        id: 'a',
        filename: 'huge.tif',
        mimeType: 'image/tiff',
        bytes: 200 * 1024 * 1024,
        kind: 'IMAGE' as const,
        stream: Readable.from([]),
      })),
      reportProgress: vi.fn(async () => undefined),
    } as unknown as ToolContext;

    const error = await thumbnailTool
      .execute(thumbnailTool.inputSchema.parse({ image: 'a' }), ctx)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ToolPermanentError);
    expect((error as ToolPermanentError).remediation).toMatch(/FFmpeg/);
  });

  it('does not generate images, only composes them', () => {
    // Image generation is a separate piece of work with a GPU budget of its own.
    const schema = JSON.stringify(resolveToolManifest(thumbnailTool).inputSchema);
    expect(schema).not.toMatch(/prompt/i);
  });
});

describe('loopTo', () => {
  const loop = (options: Record<string, number>) =>
    buildArgs({
      operation: 'loopTo',
      inputs: ['/tmp/clip.mp4'],
      output: '/tmp/out.mp4',
      options,
    });

  it('puts -stream_loop before the input, where it is not ignored', () => {
    // After `-i` ffmpeg accepts it and does nothing with it, so the output is
    // one copy of the source — which looks exactly like a working operation.
    const args = loop({ durationSeconds: 1200 });
    expect(args.indexOf('-stream_loop')).toBeLessThan(args.indexOf('-i'));
    expect(args[args.indexOf('-stream_loop') + 1]).toBe('-1');
  });

  it('cuts at the target duration', () => {
    const args = loop({ durationSeconds: 1200 });
    expect(args[args.indexOf('-t') + 1]).toBe('1200');
  });

  it('stream-copies, so twenty minutes of video is not re-encoded', () => {
    expect(loop({ durationSeconds: 1200 })).toContain('copy');
  });

  it('handles audio longer than video and video longer than audio identically', () => {
    // Both cases are the same command: loop forever, cut at the target. A
    // source longer than the target is trimmed by the same `-t`.
    const shortSource = loop({ durationSeconds: 1200 });
    const longSource = loop({ durationSeconds: 5 });
    expect(shortSource.filter((arg) => arg !== '1200')).toEqual(
      longSource.filter((arg) => arg !== '5'),
    );
  });

  it('refuses without a target duration', () => {
    expect(() => loop({})).toThrow(ArgumentError);
  });
});

describe('crossfadeConcat', () => {
  const concat = (count: number, crossfadeSeconds?: number) =>
    buildArgs({
      operation: 'crossfadeConcat',
      inputs: Array.from({ length: count }, (_, index) => `/tmp/seg${index}.wav`),
      output: '/tmp/out.wav',
      options: crossfadeSeconds === undefined ? {} : { crossfadeSeconds },
    });

  it('chains one acrossfade per join', () => {
    // Five four-minute segments make a twenty-minute track, and four joins.
    const graph = concat(5)[concat(5).indexOf('-filter_complex') + 1]!;
    expect(graph.split(';')).toHaveLength(4);
    expect(graph).toContain('acrossfade');
  });

  it('maps the last label out, so nothing is silently dropped', () => {
    const args = concat(3);
    const graph = args[args.indexOf('-filter_complex') + 1]!;
    expect(graph).toContain('[out]');
    expect(args[args.indexOf('-map') + 1]).toBe('[out]');
  });

  it('takes every segment as an input', () => {
    expect(concat(5).filter((arg) => arg === '-i')).toHaveLength(5);
  });

  it('honours the overlap, and defaults to something audible', () => {
    const graph = (n: number, d?: number) => {
      const args = concat(n, d);
      return args[args.indexOf('-filter_complex') + 1]!;
    };
    expect(graph(2, 4)).toContain('d=4');
    expect(graph(2)).toContain('d=2');
  });

  it('needs at least two segments to fade between', () => {
    expect(() => concat(1)).toThrow(ArgumentError);
  });
});

describe('seamlessLoop', () => {
  it('re-encodes, because a filter graph cannot be applied to a copied stream', () => {
    const args = buildArgs({
      operation: 'seamlessLoop',
      inputs: ['/tmp/clip.mp4'],
      output: '/tmp/out.mp4',
      options: { durationSeconds: 60, crossfadeSeconds: 1 },
    });
    expect(args).toContain('-filter_complex');
    // The distinction from loopTo, which is the whole reason both exist.
    expect(args).not.toContain('copy');
    expect(args.join(' ')).toContain('xfade');
  });
});

describe('still', () => {
  const args = buildArgs({
    operation: 'still',
    inputs: ['/tmp/cover.png'],
    output: '/tmp/out.mp4',
    options: { durationSeconds: 10, aspect: '16:9' },
  });

  it('holds the picture for the asked length, filling a 16:9 frame', () => {
    expect(args.indexOf('-loop')).toBeLessThan(args.indexOf('-i'));
    expect(args[args.indexOf('-t') + 1]).toBe('10');
    expect(args[args.indexOf('-vf') + 1]).toBe('scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,format=yuv420p');
  });

  it('draws nothing over it — no particle layer from stdin, no zoom', () => {
    expect(args).not.toContain('pipe:0');
    expect(args.join(' ')).not.toContain('zoompan');
    expect(args[args.indexOf('-tune') + 1]).toBe('stillimage');
  });

  it('needs exactly one picture', () => {
    expect(INPUT_COUNT.still).toEqual({ min: 1, max: 1 });
  });
});

describe('fitToAudio', () => {
  const args = buildArgs({
    operation: 'fitToAudio',
    inputs: ['/tmp/clip.mp4', '/tmp/track.mp3'],
    output: '/tmp/out.mp4',
    options: {},
  });

  it('loops the video (stream_loop before its -i) and ends where the audio ends', () => {
    // `loopTo` + `replaceAudio` with no duration typed anywhere: the track is
    // the length. This is what makes a lofi video exactly as long as its
    // music whether the music node produced two minutes or twenty.
    const firstInput = args.indexOf('-i');
    expect(args.indexOf('-stream_loop')).toBeLessThan(firstInput);
    expect(args[args.indexOf('-stream_loop') + 1]).toBe('-1');
    expect(args[firstInput + 1]).toBe('/tmp/clip.mp4');
    expect(args).toContain('-shortest');
    expect(args).not.toContain('-t');
  });

  it('takes the video from the first file and the audio from the second, video copied', () => {
    expect(args.slice(args.indexOf('-map'), args.indexOf('-map') + 4)).toEqual(['-map', '0:v:0', '-map', '1:a:0']);
    expect(args[args.indexOf('-c:v') + 1]).toBe('copy');
    expect(args[args.indexOf('-c:a') + 1]).toBe('aac');
  });

  it('needs exactly two inputs', () => {
    expect(INPUT_COUNT.fitToAudio).toEqual({ min: 2, max: 2 });
  });
});

describe('mixAudio duration', () => {
  it('ends the mix where the first input ends when asked, so a music bed does not stretch a voiceover', () => {
    const args = build({ operation: 'mixAudio', inputs: ['/tmp/voice.wav', '/tmp/bed.mp3'], options: { volumes: [1, 0.2], mixDuration: 'first' } });
    expect(args[args.indexOf('-filter_complex') + 1]).toContain('duration=first');
    const plain = build({ operation: 'mixAudio', inputs: ['/tmp/a.wav', '/tmp/b.mp3'], options: {} });
    expect(plain[plain.indexOf('-filter_complex') + 1]).toContain('duration=longest');
  });
});

describe('captions', () => {
  it('spreads a script over the clip in short cues that never straddle a sentence', () => {
    const cues = cuesFromText('One two three four five. Six seven eight nine ten eleven.', 12);
    expect(cues.map((cue) => cue.text)).toEqual(['One two three four', 'five.', 'Six seven eight nine', 'ten eleven.']);
    expect(cues[0]!.startSeconds).toBe(0);
    expect(cues.at(-1)!.endSeconds).toBe(12);
    for (let index = 1; index < cues.length; index += 1) {
      expect(cues[index]!.startSeconds).toBe(cues[index - 1]!.endSeconds);
    }
  });

  it('honours a Devanagari full stop as a sentence end', () => {
    const cues = cuesFromText('नमस्ते दोस्तों। आज एक बात।', 4);
    expect(cues.map((cue) => cue.text)).toEqual(['नमस्ते दोस्तों।', 'आज एक बात।']);
  });

  it('writes SRT with comma milliseconds and recognises one', () => {
    const srt = toSrt([{ startSeconds: 0, endSeconds: 1.5, text: 'Hi' }, { startSeconds: 61.25, endSeconds: 62, text: 'There' }]);
    expect(srt).toBe('1\n00:00:00,000 --> 00:00:01,500\nHi\n\n2\n00:01:01,250 --> 00:01:02,000\nThere\n');
    expect(looksLikeSrt(srt)).toBe(true);
    expect(looksLikeSrt('Just a script.')).toBe(false);
    expect(cuesFromText('   ', 10)).toEqual([]);
  });

  it('burns a text-supplied .srt with the chosen style, and still takes an .srt as the second input', () => {
    const styled = build({
      operation: 'addSubtitles',
      inputs: ['/tmp/in.mp4'],
      options: { subtitlePath: '/tmp/w/captions.srt', subtitleStyle: SUBTITLE_STYLES['bold-centre'] },
    });
    const filter = styled[styled.indexOf('-vf') + 1]!;
    expect(filter).toContain('subtitles=/tmp/w/captions.srt');
    expect(filter).toContain("force_style='FontName=Noto Sans");
    expect(filter).toContain('Alignment=10');

    const plain = build({ operation: 'addSubtitles', inputs: ['/tmp/in.mp4', '/tmp/subs.srt'], options: {} });
    expect(plain[plain.indexOf('-vf') + 1]).toBe('subtitles=/tmp/subs.srt');
    expect(() => build({ operation: 'addSubtitles', inputs: ['/tmp/in.mp4'], options: {} })).toThrow(ArgumentError);
    expect(INPUT_COUNT.addSubtitles).toEqual({ min: 1, max: 2 });
  });
});

describe('faststart', () => {
  it('puts the index at the front of every MP4-family output, just before the path', () => {
    // Two of three finals on nova had `moov` at the tail; Safari and the phone
    // players would not start them. This is the one place it is fixed.
    const args = buildArgs({ operation: 'trim', inputs: ['/in.mp4'], output: '/out.mp4', options: { startSeconds: 0, endSeconds: 5 } });
    const at = args.indexOf('-movflags');
    expect(at).toBeGreaterThan(-1);
    expect(args[at + 1]).toBe('+faststart');
    expect(args[at + 2]).toBe('/out.mp4');
    expect(args[args.length - 1]).toBe('/out.mp4');
  });

  it('applies to .mov, .m4v and .m4a too', () => {
    for (const out of ['/o.mov', '/o.m4v', '/o.m4a', '/O.MP4']) {
      expect(withFaststart(['-i', '/in', out], out)).toContain('+faststart');
    }
  });

  it('leaves every other container alone — the flag means nothing to them', () => {
    for (const out of ['/o.webm', '/o.mp3', '/o.wav', '/o.png', '/o.gif']) {
      expect(withFaststart(['-i', '/in', out], out)).toEqual(['-i', '/in', out]);
    }
  });

  it('inserts before the LAST occurrence of the path, so an input with the same name is untouched', () => {
    const args = withFaststart(['-i', '/same.mp4', '-c', 'copy', '/same.mp4'], '/same.mp4');
    expect(args).toEqual(['-i', '/same.mp4', '-c', 'copy', '-movflags', '+faststart', '/same.mp4']);
  });
});

describe('padToLandscape', () => {
  const pad = (count: number, options: Record<string, unknown> = {}) =>
    buildArgs({
      operation: 'padToLandscape',
      inputs: Array.from({ length: count }, (_, index) => `/tmp/part${index + 1}.mp4`),
      output: '/tmp/arc.mp4',
      options,
    });

  it('joins the portrait parts in order, each centred on a blurred copy of itself, into one 1920×1080 film', () => {
    // Four 30-second Shorts back to back are still a Short at 9:16 — YouTube
    // classifies a portrait video under three minutes as one, whatever its
    // length. The compilation is a landscape video so it gets the long-form
    // watch page, and the panels either side are the clip itself, blurred.
    const args = pad(4);
    expect(args.filter((arg) => arg === '-i')).toHaveLength(4);
    expect(args.indexOf('/tmp/part1.mp4')).toBeLessThan(args.indexOf('/tmp/part4.mp4'));
    const graph = args[args.indexOf('-filter_complex') + 1]!;
    // Every input: a blurred, filled background and a height-fitted foreground, overlaid centre.
    for (const index of [0, 1, 2, 3]) {
      expect(graph).toContain(`[${index}:v]split[bg${index}][fg${index}]`);
      expect(graph).toContain(`[bg${index}]scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,boxblur=20:10[b${index}]`);
      expect(graph).toContain(`[fg${index}]scale=-2:1080[f${index}]`);
      expect(graph).toContain(`[b${index}][f${index}]overlay=(W-w)/2:(H-h)/2`);
      // Audio normalised so the concat filter accepts every part.
      expect(graph).toContain(`[${index}:a]aformat=sample_rates=48000:channel_layouts=stereo[a${index}]`);
    }
    // The concat *filter*, not the demuxer: the parts were rendered on
    // different days and need not share a frame size or a rate.
    expect(graph).toContain('concat=n=4:v=1:a=1[outv][outa]');
    expect(args).toEqual(expect.arrayContaining(['-map', '[outv]', '-map', '[outa]', '-pix_fmt', 'yuv420p']));
    expect(args).toEqual(expect.arrayContaining(['-movflags', '+faststart']));
  });

  it('takes a size and a crf, and a single part is a valid film', () => {
    const args = pad(1, { width: 1280, height: 720, crf: 18 });
    const graph = args[args.indexOf('-filter_complex') + 1]!;
    expect(graph).toContain('scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720');
    expect(graph).toContain('scale=-2:720');
    expect(graph).toContain('concat=n=1');
    expect(args).toEqual(expect.arrayContaining(['-crf', '18']));
  });
});

describe('chapters on the post', () => {
  it("adds the tracklist to YouTube's description, and makes the entry when there is none", async () => {
    const { withChapters } = await import('@homelab/shared');
    expect(withChapters([{ platform: 'youtube', description: 'A rainy mix.' }], '00:00 Rain', 'Tracklist')).toEqual([
      { platform: 'youtube', description: 'A rainy mix.\n\nTracklist\n00:00 Rain' },
    ]);
    expect(withChapters([], '00:00 Rain', 'Tracklist')).toEqual([{ platform: 'youtube', description: 'Tracklist\n00:00 Rain' }]);
  });
});
