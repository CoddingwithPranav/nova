# Image nodes (local)

Five nodes that work on pictures without an account, and four of them without
leaving the lab. They came from `vectorize-studio`, a browser app that ran the
same engines in WebAssembly; here they run in the worker, so they are
schedulable, chainable and callable by Nova like every other node.

| Node | Engine | Runs on | Cost |
|---|---|---|---|
| `image.remove-background` | RMBG-1.4 or ISNet via transformers.js | The worker's CPU | None |
| `image.vectorize` | vtracer | The worker's CPU | None |
| `image.cutout-vector` | Both of the above, in one job | The worker's CPU | None |
| `image.ocr` | Tesseract.js | The worker's CPU | None |
| `image.generate` | Pollinations' anonymous endpoint | pollinations.ai | None — ~1 image / 15 s, small watermark |

The **Background → Vector** template chains the first two as separate nodes,
so the transparent PNG is kept as well as the SVG.

## `image.remove-background`

Finds the subject and makes everything else transparent (or a solid colour).

- **Models.** `rmbg` (RMBG-1.4, the default — best with hair and fur,
  **non-commercial licence**) and `isnet` (ISNet, Apache-2.0, for anything that
  will be sold or monetised). Both run quantised (q8) on onnxruntime-node, the
  runtime Nova's embedder already loads. One model is resident at a time.
- **The matte is applied to the original**, not to the 1024-px copy the model
  sees: the mask is upscaled with a cubic kernel, optionally hardened
  (`hardness`, a contrast curve around 50 %) and feathered (`feather`, a blur in
  output pixels), then joined as the alpha channel by sharp.
- **Output** `file` (PNG or WebP), `width`, `height`, `model`, `coverage` — the
  share of the frame kept. A coverage near zero means no clear subject was found
  and is logged as a warning.
- **First run** downloads the weights (~44 MB) into `MODELS_CACHE_DIR`.
  Measured on a laptop: ~10 s cold, dominated by the load.
- **Resources** `{ cpuCores: 2, memoryMb: 1500, concurrency: 1 }` —
  onnxruntime takes every core it is given.

## `image.vectorize`

Traces a raster into an SVG with [vtracer](https://github.com/visioncortex/vtracer).
Its npm package is a Node wasm-bindgen build, so nothing native is installed.

| Preset | For | Notes |
|---|---|---|
| `auto` | Anything | Counts distinct colours in a ~16k-pixel sample: ≤48 → logo, ≤400 → illustration, else photo |
| `logo` | Flat colours | Crisp corners, small file, capped at 1600 px |
| `illustration` | Many colours, smooth curves | |
| `photo` | Photographs | Painterly; keeps gradients as stacked layers, capped at 1280 px |
| `pixel` | Pixel art | Exact squares, capped at 512 px |
| `lineart` | Ink, text, sketches | vtracer's black-and-white clustering with adaptive thresholding; transparency is flattened onto white first |

`optimize` runs SVGO (preset-default, multipass), which keeps the `viewBox`.
The output has the SVG as a file and, up to 256 KB, as the `svg` string for a
node that wants text.

**Potrace is not here.** The studio used `esm-potrace-wasm` for line art; its
loader is browser-only and throws on `require` under Node (tried 2026-09-26).
vtracer's `bw` mode covers the same case.

**vtracer is synchronous** and holds the worker's event loop while it traces:
0.2 s for a logo, ~1.4 s for a 1600×2000 photo on two cores. That is why every
preset caps the longest side.

## `image.cutout-vector`

Background → Vector in one job: the same `removeBackground` and
`vectorizeImage` functions, not a second implementation. `keepCutout` also
stores the transparent PNG between the two steps. Use the template instead when
you want to inspect or reuse the cut-out.

## `image.ocr`

Reads the text in an image with Tesseract.js, in its own worker thread.

- **Languages.** 26, one or two at once (`language`, `secondLanguage`) — e.g.
  English beside Hindi.
- **Layout** is Tesseract's page segmentation mode: automatic, single block,
  single column, single line, or sparse text (signs, screenshots).
- The image is rotated upright and flattened onto white first: Tesseract ignores
  EXIF rotation and reads clear pixels as black.
- **Output** `text`, `confidence` (0–100), `words`, `languages`, and a `.txt`
  file when `saveText` is on.
- Language data (2–15 MB each) is downloaded once into
  `MODELS_CACHE_DIR/tesseract` — or the temp dir when that is unset, because
  tesseract.js otherwise writes it into the process's working directory.
- The worker is terminated after every job, and on cancel.

## `image.generate`

Text to image through `https://image.pollinations.ai/prompt/…`, free and with no
key. In a browser that endpoint refuses any request with an `Origin` or
`Referer`, so the studio could only *show* the picture; from the worker neither
header is sent and the bytes come back like any GET (200, JPEG, 0.7 s,
2026-09-26).

- One model on the anonymous tier (`sana`), five aspect ratios, an optional
  `seed` (the same seed and prompt give the same picture).
- **Rate limit** ~1 image per 15 s per IP. `concurrency: 1`, and a 429 goes
  back to the scheduler with at least 15 s rather than being slept through.
- A small "pollinations.ai" mark is stamped on the image even with `nologo`.
- For a picture without a watermark, or edited from a reference, use
  `apiwrapper.image` (Gemini) or `kaggle.image`.

## Where the weights come from

transformers.js fetches from the Hugging Face hub and tesseract.js from the
jsdelivr CDN, with their own clients. Neither host is ever supplied by a caller
— the same reasoning as the embedder's weights ([http-safety.md](../http-safety.md)).
`MODELS_CACHE_DIR` is a volume on the worker in compose, so a deploy does not
download them again.
