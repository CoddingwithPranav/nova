import type { NotebookAdapter } from '../executor.js';
import { findModel, TTS_MODELS } from '../capabilities.js';

/**
 * Text to speech.
 *
 * This is the node that replaced the self-hosted Kokoro server. Narration was
 * the only step of the content pipeline that wanted a GPU on this machine, and
 * moving it to Kaggle means the lab no longer runs a model server just to read
 * a script aloud. Kokoro is back — as a model on Kaggle's GPU, not a service
 * here.
 *
 * The first version of this file drove all three models through
 * `AutoProcessor`/`AutoModel.generate()`, which loads none of them: no TTS
 * model in this catalogue is a `transformers` auto-class. Each now uses the
 * package its authors actually ship, and each declares what it installs.
 */
export function ttsAdapter(modelId: string): NotebookAdapter {
  const model = findModel(TTS_MODELS, modelId);
  if (!model) throw new Error(`Unknown TTS model: ${modelId}`);

  const template = TEMPLATES[modelId];
  if (!template) throw new Error(`No notebook template for TTS model: ${modelId}`);

  return {
    kind: 'tts',
    accelerator: model.accelerator,
    needsInternet: model.source.kind === 'huggingface',
    keepFile: (name) => /\.(wav|mp3|flac|ogg)$/i.test(name),
    pipInstall: template.pip,
    aptInstall: template.apt,
    body: () => template.body,
  };
}

interface TtsTemplate {
  pip: readonly string[];
  apt?: readonly string[];
  body: string;
}

/**
 * Kokoro.
 *
 * `speed` is a real argument to `KPipeline`, which is why this is the only
 * model in the catalogue that offers it. The previous template implemented
 * speed by writing the WAV at a falsified sample rate — that changes pitch, not
 * tempo, and it did it for every model whether or not the model had a view.
 *
 * `espeak-ng` is a native dependency, not a wheel; it is Kokoro's phonemiser
 * and the reason this adapter is the only one with an apt list.
 */
const KOKORO_BODY = `
import os, json, numpy as np, soundfile as sf
from kokoro import KPipeline

# Kokoro takes a single-letter language code, not ISO 639-1. Mapping it here
# rather than pushing the letters into the node's UI keeps the field the same
# shape as it is for every other model.
LANGUAGES = {"en": "a", "en-us": "a", "en-gb": "b", "es": "e", "fr": "f",
             "hi": "h", "it": "i", "ja": "j", "pt": "p", "pt-br": "p", "zh": "z"}

requested = (PARAMS.get("language") or "en").lower()
code = LANGUAGES.get(requested)
if code is None:
    raise SystemExit(
        f"Kokoro has no voices for language '{requested}'. "
        f"Supported: {', '.join(sorted(LANGUAGES))}."
    )

voice = PARAMS.get("voice") or "af_heart"
speed = float(PARAMS.get("speed") or 1.0)

print(f"Loading Kokoro ({code}/{voice})", flush=True)
pipeline = KPipeline(lang_code=code)

# KPipeline yields one segment per sentence group; the audio is the whole
# script, so they are concatenated rather than written one file per chunk.
chunks = [audio for _, _, audio in pipeline(PARAMS["text"], voice=voice, speed=speed)]
if not chunks:
    raise SystemExit("Kokoro produced no audio for that text.")

waveform = np.concatenate([np.asarray(chunk, dtype=np.float32).squeeze() for chunk in chunks])

os.makedirs("/kaggle/working", exist_ok=True)
path = "/kaggle/working/speech.wav"
# Kokoro's output rate is fixed at 24 kHz and is not derived from the model.
sf.write(path, waveform, 24000)
print(f"wrote {path} ({len(waveform) / 24000:.1f}s)", flush=True)
print(json.dumps({"files": [path]}), flush=True)
`.trim();

/**
 * Chatterbox.
 *
 * English-only with reference-audio cloning, so it offers neither a voice list
 * nor a language. `emotion` maps to `exaggeration`, the one expressive control
 * it takes; the mapping is a coarse keyword match because the node's field is
 * free text ("warm and unhurried") and Chatterbox wants a number.
 */
const CHATTERBOX_BODY = `
import os, json, torch, torchaudio
from chatterbox.tts import ChatterboxTTS

print("Loading Chatterbox", flush=True)
model = ChatterboxTTS.from_pretrained(device="cuda")

seed = PARAMS.get("seed")
if seed is not None:
    torch.manual_seed(int(seed))

# 0.5 is the neutral default the model card recommends; the extremes are where
# it starts to sound theatrical, so the range is kept narrow on purpose.
EXAGGERATION = {"flat": 0.25, "calm": 0.3, "neutral": 0.5, "warm": 0.5,
                "expressive": 0.7, "excited": 0.8, "dramatic": 0.9}

emotion = (PARAMS.get("emotion") or "").lower()
exaggeration = next((value for word, value in EXAGGERATION.items() if word in emotion), 0.5)
if emotion:
    print(f"emotion '{emotion}' -> exaggeration {exaggeration}", flush=True)

wav = model.generate(PARAMS["text"], exaggeration=exaggeration)

os.makedirs("/kaggle/working", exist_ok=True)
path = "/kaggle/working/speech.wav"
torchaudio.save(path, wav.cpu(), model.sr)
print(f"wrote {path}", flush=True)
print(json.dumps({"files": [path]}), flush=True)
`.trim();

/**
 * Qwen3-TTS.
 *
 * Loaded through the `qwen-tts` package — it is not a `transformers`
 * auto-class, and the repo id carries a variant suffix (`-CustomVoice`) that
 * the first version of this catalogue omitted entirely.
 *
 * fp16 and `sdpa`, not the bf16 and `flash_attention_2` the model card shows.
 * A T4 has neither, and the card's snippet fails on this hardware before it
 * reaches the first token.
 */
const QWEN_BODY = `
import os, json, torch, soundfile as sf
from qwen_tts import Qwen3TTSModel

repo = PARAMS["repo"]
print(f"Loading {repo}", flush=True)

model = Qwen3TTSModel.from_pretrained(
    repo,
    device_map="cuda:0",
    dtype=torch.float16,
    attn_implementation="sdpa",
)

seed = PARAMS.get("seed")
if seed is not None:
    torch.manual_seed(int(seed))

kwargs = {"text": PARAMS["text"]}
if PARAMS.get("voice"):
    kwargs["speaker"] = PARAMS["voice"]
if PARAMS.get("language"):
    kwargs["language"] = PARAMS["language"]
if PARAMS.get("emotion"):
    # Qwen calls the style description an instruction, which is exactly what
    # the node's emotion field holds.
    kwargs["instruct"] = PARAMS["emotion"]

wavs, rate = model.generate_custom_voice(**kwargs)

os.makedirs("/kaggle/working", exist_ok=True)
path = "/kaggle/working/speech.wav"
sf.write(path, wavs[0], rate)
print(f"wrote {path} at {rate} Hz", flush=True)
print(json.dumps({"files": [path]}), flush=True)
`.trim();

const TEMPLATES: Record<string, TtsTemplate> = {
  'kokoro-82m': {
    pip: ['kokoro==0.9.4', 'soundfile==0.14.0'],
    apt: ['espeak-ng'],
    body: KOKORO_BODY,
  },
  chatterbox: {
    pip: ['chatterbox-tts==0.1.7'],
    body: CHATTERBOX_BODY,
  },
  'qwen3-tts-1.7b': {
    pip: ['qwen-tts==0.1.1', 'soundfile==0.14.0'],
    body: QWEN_BODY,
  },
};
