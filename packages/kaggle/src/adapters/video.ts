import type { NotebookAdapter } from '../executor.js';
import { findModel, VIDEO_MODELS } from '../capabilities.js';

/**
 * Text to video.
 *
 * Separate from the image adapter rather than sharing one: the call shape
 * genuinely differs — frames and fps have no image equivalent, the export goes
 * through `diffusers.utils.export_to_video`, and the memory strategy is not
 * the same. Merging them would mean a body full of branches on media type.
 *
 * There is one body per model family rather than one body with branches,
 * because the families disagree on more than arguments: Wan needs its VAE held
 * at fp32, CogVideoX and LTX are a single `from_pretrained`, and Lightning is a
 * motion adapter bolted onto an SD1.5 checkpoint with a specific scheduler.
 *
 * Every body loads in fp16 and none asks for flash-attention-2. Kaggle's only
 * usable accelerator is a T4 — Turing, sm_75 — which has neither native bf16
 * nor the tensor cores FA2 compiles against.
 */
export function videoAdapter(modelId: string, custom?: CustomNotebook): NotebookAdapter {
  const model = findModel(VIDEO_MODELS, modelId);
  if (!model) throw new Error(`Unknown video model: ${modelId}`);

  if (modelId === 'custom') {
    if (!custom?.body?.trim()) {
      throw new Error('The custom notebook model needs a notebook body');
    }
    return {
      kind: 'video',
      accelerator: model.accelerator,
      // A custom body almost always pulls weights of its own, and a notebook
      // that cannot reach the network fails in a way that mentions neither
      // Kaggle nor the setting.
      needsInternet: true,
      keepFile: (name) => /\.(mp4|webm|gif)$/i.test(name),
      pipInstall: custom.pipInstall ?? [],
      ...(custom.aptInstall ? { aptInstall: custom.aptInstall } : {}),
      body: () => custom.body,
    };
  }

  const body = BODIES[modelId];
  if (!body) throw new Error(`No notebook template for video model: ${modelId}`);

  return {
    kind: 'video',
    accelerator: model.accelerator,
    needsInternet: model.source.kind === 'huggingface',
    keepFile: (name) => /\.(mp4|webm|gif)$/i.test(name),
    pipInstall: PIP,
    body: () => body,
  };
}

/**
 * An operator's own notebook, run through the same machinery as the built-in
 * ones.
 *
 * It is their Kaggle account and their Python, so this adds no capability they
 * did not already have — what it adds is the rest of the pipeline: the run
 * marker that stops the previous run's output being returned as this one's,
 * the parameters cell, streaming the result into object storage, admission,
 * cancellation and the worker pool.
 *
 * The body still has to announce its file the way the built-in bodies do, and
 * `adapters.test.ts` cannot check that for a body it has never seen — which is
 * why the custom model is `unverified` in the registry and always will be.
 */
export interface CustomNotebook {
  /** Python. Receives the node's parameters as `PARAMS`. */
  body: string;
  pipInstall?: readonly string[];
  aptInstall?: readonly string[];
}

/**
 * Pinned rather than left to Kaggle's base image.
 *
 * The old template imported `CogVideoXPipeline` from whatever `diffusers`
 * happened to be installed, which is how a node ships without ever having run.
 * `imageio-ffmpeg` is what `export_to_video` writes MP4 through and is not in
 * the base image at all.
 */
const PIP = [
  'diffusers==0.40.0',
  'transformers==5.16.1',
  'accelerate==1.14.0',
  'imageio-ffmpeg==0.6.0',
  'ftfy==6.3.1',
] as const;

/** Shared tail: build the generator, export, announce the file. */
const EXPORT = `
os.makedirs("/kaggle/working", exist_ok=True)
path = "/kaggle/working/video.mp4"
export_to_video(frames, path, fps=int(PARAMS.get("fps") or 16))
print(f"wrote {path}", flush=True)
print(json.dumps({"files": [path]}), flush=True)
`.trim();

const SEED = `
seed = PARAMS.get("seed")
if seed is not None:
    kwargs["generator"] = torch.Generator("cpu").manual_seed(int(seed))
`.trim();

/**
 * Wan 2.1 1.3B.
 *
 * The VAE stays in fp32 while the rest of the pipeline is fp16. Wan's VAE
 * errors on half-precision input (diffusers#12141) and it is small enough that
 * holding it at full precision costs nothing worth having.
 */
const WAN_BODY = `
import os, json, torch
from diffusers import AutoencoderKLWan, WanPipeline
from diffusers.utils import export_to_video

repo = PARAMS["repo"]
print(f"Loading {repo}", flush=True)

vae = AutoencoderKLWan.from_pretrained(repo, subfolder="vae", torch_dtype=torch.float32)
pipe = WanPipeline.from_pretrained(repo, vae=vae, torch_dtype=torch.float16)

# Model offload, not sequential: sequential streams every submodule across PCIe
# on every step and turns a twenty-minute run into an overnight one. Wan 1.3B
# needs about 8 GB resident, so a T4 has room for the whole transformer.
pipe.enable_model_cpu_offload()
pipe.vae.enable_slicing()
pipe.vae.enable_tiling()

kwargs = {
    "prompt": PARAMS["prompt"],
    "height": 480,
    "width": 832,
}
for key in ("negative_prompt", "num_frames", "num_inference_steps", "guidance_scale"):
    if PARAMS.get(key) is not None:
        kwargs[key] = PARAMS[key]

${SEED}

frames = pipe(**kwargs).frames[0]

${EXPORT}
`.trim();

/**
 * CogVideoX-2B.
 *
 * fp16 is correct here specifically — the 2B checkpoint was trained in it,
 * unlike the 5B one. The change from the first version of this template is
 * `enable_model_cpu_offload` in place of `enable_sequential_cpu_offload`; with
 * VAE slicing and tiling the pipeline fits, and sequential offload was the
 * reason this node could never finish inside its timeout.
 */
const COGVIDEOX_BODY = `
import os, json, torch
from diffusers import CogVideoXPipeline
from diffusers.utils import export_to_video

repo = PARAMS["repo"]
print(f"Loading {repo}", flush=True)

pipe = CogVideoXPipeline.from_pretrained(repo, torch_dtype=torch.float16)
pipe.enable_model_cpu_offload()
pipe.vae.enable_slicing()
pipe.vae.enable_tiling()

kwargs = {"prompt": PARAMS["prompt"]}
for key in ("negative_prompt", "num_frames", "num_inference_steps", "guidance_scale"):
    if PARAMS.get(key) is not None:
        kwargs[key] = PARAMS[key]

${SEED}

frames = pipe(**kwargs).frames[0]

${EXPORT}
`.trim();

/**
 * AnimateDiff-Lightning.
 *
 * A motion adapter over an SD1.5 checkpoint, distilled to four steps. The
 * scheduler settings are not optional: Lightning is trained against trailing
 * timestep spacing and a linear beta schedule, and the default Euler config
 * produces noise. It is trained without classifier-free guidance, so guidance
 * stays at 1.0 and the node does not offer the control.
 */
const LIGHTNING_BODY = `
import os, json, torch
from diffusers import AnimateDiffPipeline, MotionAdapter, EulerDiscreteScheduler
from diffusers.utils import export_to_video
from huggingface_hub import hf_hub_download
from safetensors.torch import load_file

repo = PARAMS["repo"]
base = "emilianJR/epiCRealism"
steps = int(PARAMS.get("num_inference_steps") or 4)
if steps not in (1, 2, 4, 8):
    raise SystemExit(f"AnimateDiff-Lightning ships 1, 2, 4 and 8 step checkpoints; got {steps}")

print(f"Loading {repo} ({steps} step) over {base}", flush=True)

adapter = MotionAdapter().to("cuda", torch.float16)
adapter.load_state_dict(
    load_file(hf_hub_download(repo, f"animatediff_lightning_{steps}step_diffusers.safetensors"),
              device="cuda")
)

pipe = AnimateDiffPipeline.from_pretrained(base, motion_adapter=adapter, torch_dtype=torch.float16)
pipe.scheduler = EulerDiscreteScheduler.from_config(
    pipe.scheduler.config, timestep_spacing="trailing", beta_schedule="linear"
)
pipe.enable_model_cpu_offload()
# On the VAE, not the pipeline: diffusers 0.40 removed the pipeline-level
# alias, and the pinned version is the one this runs against.
pipe.vae.enable_slicing()

kwargs = {
    "prompt": PARAMS["prompt"],
    "num_inference_steps": steps,
    # Distilled without CFG. Anything above 1.0 degrades it.
    "guidance_scale": 1.0,
}
if PARAMS.get("num_frames") is not None:
    kwargs["num_frames"] = PARAMS["num_frames"]

${SEED}

frames = pipe(**kwargs).frames[0]

${EXPORT}
`.trim();

/**
 * LTX-Video.
 *
 * The one entry here that has never been run, and it is marked `unverified` in
 * the registry for a specific reason: diffusers recommends `torch.bfloat16`
 * for its transformer, and a T4 is Turing with no native bf16. This template
 * pins float16 throughout — the documented fallback for the VAE and text
 * encoder, and an untested choice for the transformer.
 *
 * Its Video-VAE compresses 1:192 in time, which is why a 161-frame clip fits
 * on a card that cannot hold five seconds of most competitors. It is also why
 * `num_frames` must be a multiple of eight plus one.
 */
const LTX_BODY = `
import os, json, torch
from diffusers import LTXPipeline
from diffusers.utils import export_to_video

repo = PARAMS["repo"]
print(f"Loading {repo}", flush=True)

# float16, not the bf16 the model card asks for: Kaggle's T4 is sm_75 and has
# no native support for it. If this run fails at load, suspect that first.
pipe = LTXPipeline.from_pretrained(repo, torch_dtype=torch.float16)
pipe.enable_model_cpu_offload()
pipe.vae.enable_slicing()
pipe.vae.enable_tiling()

kwargs = {
    "prompt": PARAMS["prompt"],
    "width": 768,
    "height": 512,
}
for key in ("negative_prompt", "num_frames", "num_inference_steps", "guidance_scale"):
    if PARAMS.get(key) is not None:
        kwargs[key] = PARAMS[key]

${SEED}

frames = pipe(**kwargs).frames[0]

${EXPORT}
`.trim();

const BODIES: Record<string, string> = {
  'ltx-video': LTX_BODY,
  'wan2.1-t2v-1.3b': WAN_BODY,
  'cogvideox-2b': COGVIDEOX_BODY,
  'animatediff-lightning': LIGHTNING_BODY,
};
