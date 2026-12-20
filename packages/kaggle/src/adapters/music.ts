import type { NotebookAdapter } from '../executor.js';
import { findModel, MUSIC_MODELS } from '../capabilities.js';

/**
 * Music generation, long-form.
 *
 * **Segmentation happens inside the notebook, not across workflow nodes.** No
 * music model generates twenty minutes in one call, so a long track is always
 * several generations stitched together — the question is where. Five separate
 * Kaggle jobs would pay five cold starts, and a cold start here is minutes of
 * weight loading against an account with roughly thirty GPU-hours a week. It
 * would also need a fan-out primitive the workflow engine does not have.
 *
 * One job, one session, one set of loaded weights, N segments. The operator
 * watches one job and the artifact store receives one file.
 *
 * The other half of the argument is quality: MusicGen can be *continued* from
 * its own output, so segment two starts from the tail of segment one and stays
 * in the same key and tempo. That is only possible while the model is still
 * loaded, which rules out one-segment-per-job on its own.
 */
export function musicAdapter(modelId: string): NotebookAdapter {
  const model = findModel(MUSIC_MODELS, modelId);
  if (!model) throw new Error(`Unknown music model: ${modelId}`);

  const body = BODIES[modelId];
  if (!body) throw new Error(`No notebook template for music model: ${modelId}`);

  return {
    kind: 'music',
    accelerator: model.accelerator,
    needsInternet: true,
    keepFile: (name) => /\.(wav|mp3|flac|ogg)$/i.test(name),
    pipInstall: PIP[modelId] ?? [],
    body: () => body,
  };
}

/**
 * `sentencepiece` is not optional, and its absence does not look like its
 * absence.
 *
 * MusicGen's processor pairs an Encodec feature extractor with a **T5
 * tokenizer**, and transformers imports that lazily. Without sentencepiece the
 * failure surfaces two layers up as
 * `ModuleNotFoundError: Could not import module 'AutoProcessor'` — which reads
 * as "transformers is broken", not "one tokenizer dependency is missing". A
 * real probe run found this; the mocked unit tests could not.
 *
 * `torch` and `numpy` are deliberately **not** pinned. Kaggle's base image
 * ships a torch built against its own CUDA, and reinstalling it is a
 * multi-gigabyte download that can leave a build the driver cannot run.
 */
const MUSICGEN_PIP = [
  'transformers==5.16.1',
  'sentencepiece==0.2.2',
  // The T5 conversion path reaches for protobuf on a fresh tokenizer.
  'protobuf==7.36.0',
  'soundfile==0.13.1',
] as const;

const PIP: Record<string, readonly string[]> = {
  'musicgen-stereo-medium': MUSICGEN_PIP,
};

/**
 * Stitching, in numpy rather than in ffmpeg.
 *
 * The alternative is writing N segment files and concatenating them in a
 * downstream FFmpeg node, and that is still available — this returns one file
 * because the common case wants one. Doing it here also means the crossfade
 * happens between samples that never left memory, with no intermediate encode.
 *
 * The fade is equal-power (`sqrt`), not linear: two decorrelated signals
 * crossfaded linearly dip in perceived loudness at the midpoint, which is
 * audible on a sustained pad and is exactly the seam this removes.
 */
const STITCH = `
def stitch(segments, sr, crossfade_seconds):
    if len(segments) == 1:
        return segments[0]

    overlap = int(sr * crossfade_seconds)
    out = segments[0]
    for segment in segments[1:]:
        n = min(overlap, out.shape[-1], segment.shape[-1])
        if n <= 0:
            out = np.concatenate([out, segment], axis=-1)
            continue
        ramp = np.linspace(0.0, 1.0, n, dtype=np.float32)
        fade_out = np.sqrt(1.0 - ramp)
        fade_in = np.sqrt(ramp)
        head = out[..., :-n]
        blend = out[..., -n:] * fade_out + segment[..., :n] * fade_in
        out = np.concatenate([head, blend, segment[..., n:]], axis=-1)
    return out


def announce(audio, sr):
    os.makedirs("/kaggle/working", exist_ok=True)
    path = "/kaggle/working/music.wav"
    # soundfile wants (samples, channels); the models hand back (channels, samples).
    data = audio.T if audio.ndim > 1 else audio
    peak = float(np.max(np.abs(data))) or 1.0
    # Headroom rather than a normalise: loudness is the downstream FFmpeg
    # node's job (EBU R128), and this only stops a clipped write.
    sf.write(path, (data / peak * 0.97).astype(np.float32), sr)
    print(f"wrote {path} ({data.shape[0] / sr:.1f}s)", flush=True)
    print(json.dumps({"files": [path]}), flush=True)
`.trim();

/**
 * MusicGen, continued from its own output.
 *
 * `MusicgenForConditionalGeneration` is a genuine transformers auto-class —
 * unusually for the generative models in this repo, where Kokoro, Chatterbox
 * and Qwen3-TTS all need their own package.
 *
 * The continuation is the point. Generating N independent 30-second clips from
 * the same prompt gives N clips that share a genre and nothing else — a key
 * change every thirty seconds, which no crossfade hides. Feeding the tail of
 * each segment back as an audio prompt keeps the harmony and the tempo.
 */
const MUSICGEN_BODY = `
import os, json, math, torch, numpy as np, soundfile as sf
from transformers import AutoProcessor, MusicgenForConditionalGeneration

repo = PARAMS["repo"]
print(f"Loading {repo}", flush=True)

processor = AutoProcessor.from_pretrained(repo)

# float32, deliberately, and not for the usual T4 reason.
#
# MusicGen is three models in a chain — a T5 text encoder, the decoder, and an
# Encodec audio codec — and loading the whole thing half-precision leaves the
# codec receiving float32 activations from a half-precision bias:
#   RuntimeError: Input type (float) and bias type (c10::Half) should be the same
# A real probe run failed exactly there. At 1.5B the fp32 weights are about
# 6 GB, so a 16 GB T4 has ample room and there is nothing to buy by being
# clever about it.
model = MusicgenForConditionalGeneration.from_pretrained(repo, torch_dtype=torch.float32).to("cuda")

sr = model.config.audio_encoder.sampling_rate
frame_rate = model.config.audio_encoder.frame_rate

prompt = PARAMS["prompt"]
target = float(PARAMS["target_seconds"])
segment_seconds = float(PARAMS.get("segment_seconds") or 30)
crossfade = float(PARAMS.get("crossfade_seconds") or 2)
guidance = float(PARAMS.get("guidance_scale") or 3.0)

if PARAMS.get("seed") is not None:
    torch.manual_seed(int(PARAMS["seed"]))

# Each join eats one crossfade, so N segments of S seconds make
# N*S - (N-1)*crossfade of finished audio. Solve for N and round up so the
# track reaches the target rather than falling a few seconds short.
usable = segment_seconds - crossfade
count = max(1, math.ceil((target - crossfade) / usable))
tokens = int(segment_seconds * frame_rate)

print(f"{count} segments of {segment_seconds}s -> ~{target}s at {sr} Hz", flush=True)

segments = []
previous = None

for index in range(count):
    print(f"segment {index + 1}/{count}", flush=True)
    inputs = None
    if previous is not None:
        # The tail of what we already have, as an audio prompt. This is what
        # keeps segment two in the same key and tempo as segment one.
        #
        # Wrapped, because continuation is the *improvement* and not the
        # feature: the stereo checkpoints in particular are picky about the
        # prompt's shape, and one unsupported continuation must not throw away
        # a forty-segment run that was otherwise fine. Falling back gives
        # independent segments — audibly worse at the joins, and still a track.
        try:
            tail = previous[..., -int(sr * crossfade * 2):]
            inputs = processor(
                text=[prompt],
                audio=tail.astype(np.float32),
                sampling_rate=sr,
                padding=True,
                return_tensors="pt",
            ).to("cuda")
        except Exception as error:
            print(f"  continuation unavailable ({error}); generating independently", flush=True)
            inputs = None

    if inputs is None:
        inputs = processor(text=[prompt], padding=True, return_tensors="pt").to("cuda")

    with torch.no_grad():
        audio = model.generate(**inputs, do_sample=True, guidance_scale=guidance, max_new_tokens=tokens)

    chunk = audio[0].to(torch.float32).cpu().numpy()
    segments.append(chunk)
    previous = chunk

${STITCH}

track = stitch(segments, sr, crossfade)
# Trim to the requested length: the segment arithmetic rounds up.
track = track[..., : int(target * sr)]
announce(track, sr)
`.trim();

const BODIES: Record<string, string> = {
  'musicgen-stereo-medium': MUSICGEN_BODY,
};
