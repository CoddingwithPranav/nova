import type { NotebookAdapter } from '../executor.js';
import { findModel, IMAGE_MODELS } from '../capabilities.js';

/**
 * Text to image, through diffusers.
 *
 * The notebook is written once and parameterised, rather than one notebook per
 * model, because every diffusers text-to-image pipeline takes the same call
 * shape. `AutoPipelineForText2Image` picks the right pipeline class from the
 * checkpoint, so adding a model is an entry in `capabilities.ts` and nothing
 * here.
 *
 * Weights are cached by `diffusers` in the notebook environment, so a warm
 * kernel does not re-download them. The application never touches them — its
 * job is to prepare the run and collect the output.
 */
export function imageAdapter(modelId: string): NotebookAdapter {
  const model = findModel(IMAGE_MODELS, modelId);
  if (!model) throw new Error(`Unknown image model: ${modelId}`);

  return {
    kind: 'image',
    accelerator: model.accelerator,
    needsInternet: model.source.kind === 'huggingface',
    keepFile: (name) => /\.(png|jpe?g|webp)$/i.test(name),
    body: () => IMAGE_BODY,
  };
}

const IMAGE_BODY = `
import os, json, torch
from diffusers import AutoPipelineForText2Image

repo = PARAMS["repo"]
print(f"Loading {repo}", flush=True)

# fp16 throughout: a T4 has 16 GB and SDXL in fp32 does not fit. variant=
# "fp16" falls back automatically for checkpoints that ship only fp32 weights.
pipe = AutoPipelineForText2Image.from_pretrained(
    repo,
    torch_dtype=torch.float16,
    use_safetensors=True,
    variant="fp16",
)
pipe = pipe.to("cuda")

# Slicing trades a little speed for a lot of headroom; without it SDXL at
# 1024x1024 can OOM on a T4 partway through a batch.
pipe.enable_attention_slicing()
# Sliced on the VAE, not through the pipeline alias: diffusers 0.40 removed
# the alias, and this template is not pinned to a version.
pipe.vae.enable_slicing()

kwargs = {"prompt": PARAMS["prompt"]}
for key in ("negative_prompt", "width", "height", "num_inference_steps", "guidance_scale"):
    if PARAMS.get(key) is not None:
        kwargs[key] = PARAMS[key]

seed = PARAMS.get("seed")
if seed is not None:
    kwargs["generator"] = torch.Generator("cuda").manual_seed(int(seed))

count = int(PARAMS.get("count") or 1)
os.makedirs("/kaggle/working", exist_ok=True)

# One image per call rather than num_images_per_prompt: a batch that OOMs
# loses every image, where a loop keeps the ones already written.
written = []
for index in range(count):
    if seed is not None:
        kwargs["generator"] = torch.Generator("cuda").manual_seed(int(seed) + index)
    image = pipe(**kwargs).images[0]
    path = f"/kaggle/working/image-{index + 1:02d}.png"
    image.save(path)
    written.append(path)
    print(f"wrote {path}", flush=True)

print(json.dumps({"files": written}), flush=True)
`.trim();
