# Kaggle generation nodes

Three nodes that run generative models on Kaggle's GPUs instead of this
machine.

| Node                        | Id             | Produces | Default model           |
| --------------------------- | -------------- | -------- | ----------------------- |
| Kaggle Image Generation     | `kaggle.image` | PNG      | Stable Diffusion XL 1.0 |
| Kaggle Video Generation     | `kaggle.video` | MP4      | Wan 2.1 T2V 1.3B        |
| Kaggle Audio/TTS Generation | `kaggle.audio` | WAV      | Kokoro 82M              |
| Kaggle Music Generation     | `kaggle.music` | WAV      | MusicGen Stereo Medium  |

They are **four tools, not one with a mode switch**. The parameters barely
overlap, the runtimes differ by an order of magnitude, and they can be pointed
at different Kaggle accounts. A single node would mean a config panel where
most fields are inapplicable most of the time.

## Kaggle has no inference API

This is the constraint the whole design follows from. There is no endpoint that
takes a prompt and returns an image. The only programmatic route to a GPU is
the Kernels API:

```
render a notebook   POST /api/v1/kernels/push
poll it             GET  /api/v1/kernels/status
collect its output  GET  /api/v1/kernels/output   → signed URLs
```

There is no fourth line. Every documented shape of `POST /kernels/delete`
answers 400 or 404 over REST — the CLI's `kernels delete` goes through a
different transport — which is why runs become versions of one kernel rather
than a kernel each.

Authentication is HTTP Basic with the username and key from `kaggle.json`.
There is no token exchange and no SDK, so `packages/kaggle` is a complete
implementation over `ctx.http` rather than a port of the Python client.

**These are batch jobs, not calls.** A cold run queues behind other Kagglers,
installs wheels, and loads several gigabytes of weights before it generates
anything.

| Node           | Model                 | Cold run      | Measured |
| -------------- | --------------------- | ------------- | -------- |
| `kaggle.image` | SDXL 1.0              | 4-10 minutes  |          |
| `kaggle.audio` | Kokoro 82M            | 3-6 minutes   | 119 s    |
| `kaggle.audio` | Chatterbox            | 6-10 minutes  |          |
| `kaggle.audio` | Qwen3-TTS 1.7B        | 10-16 minutes |          |
| `kaggle.video` | AnimateDiff Lightning | 4-8 minutes   | 149 s    |
| `kaggle.video` | Wan 2.1 T2V 1.3B      | 15-25 minutes |          |
| `kaggle.video` | CogVideoX-2B          | 25-45 minutes |          |
| `kaggle.video` | LTX-Video             | 15-25 minutes | 411 s    |
| `kaggle.music` | MusicGen (40 s audio) | 20-30 minutes | 328 s    |

The rows with a measured column have been run end to end against a real T4;
the rest are estimates. Every model carries this as a `verified` field in the
registry, and the node's dropdown shows it — so a model that has never actually
executed says so where the choice is made, rather than in a page nobody opens
while picking one. Every entry is a whole cold run — queue, installs,
weights and generation.

That is why they run as ordinary Jobs through admission and the queue, and why
their default timeouts are measured in tens of minutes rather than the SDK's
five.

## The shape of a run

```
input                       validated against the tool's Zod schema
  ↓
credential                  resolved from the vault, in the worker only
  ↓
notebook                    a run marker, the template, a parameter cell
  ↓
kernels/push                private kernel, a new version of homelab-<kind>
  ↓
kernels/status              polled every 10s, until terminal or timeout
  ↓
kernels/output              signed URLs — accepted only once the log
                            carries this run's marker
  ↓
ctx.saveArtifact            streamed to MinIO, two-phase PENDING → READY
  ↓
output                      { success, files: [{ artifactId, ... }], ... }
```

## Which run's output is this?

Neither `kernels/status` nor `kernels/output` takes a version. They answer for
the *kernel*, and the lab pushes every run as a new version of one stable slug
(there is no working `kernels/delete` over REST, so a kernel per run would
accumulate forever). Between the push and Kaggle scheduling the new version,
both endpoints therefore describe the run *before* this one — `complete`, with
its files still attached.

Believing them is not a slow poll or a race. It downloads the previous run's
files and reports them as this run's output, and it looks like success:
`kaggle.image` inside "Web search to image gen" returned a byte-identical PNG
for every prompt, in four seconds, from a notebook whose real generation took
105 seconds.

So each run stamps a `homelab-run-id:<uuid>` marker into the notebook's first
cell — ahead of the installs, so a failed `pip install` still identifies the
run — and a terminal status is only believed once the log carries that marker.
Until then the executor keeps waiting. A run that never appears fails as
`Kaggle did not start this run`, kept distinct from a timeout because the two
need different things from an operator: quota and a free session, versus a
longer budget.

Progress is reported through the phases `initializing → starting → running →
retrieving → completed`. The split matters: a Kaggle run spends most of its
life queued or installing, and an operator watching a node sit still needs to
know which.

### Parameters are compiled in, not passed

Kaggle takes source, not arguments. So the parameters are rendered into a cell
at the top of the notebook, papermill-style, and the body reads them from
`PARAMS`:

```python
PARAMS = json.loads("{\"prompt\": \"a lighthouse\", \"steps\": 25}")
```

They are written as **one JSON literal**, never as one assignment per key. A
prompt is arbitrary operator text containing quotes, newlines and backslashes,
and it ends up inside a Python file this repo then executes. `json.dumps` is
the one escaping that is already exactly right, and interpolating by hand would
be a code-injection bug. `notebook.test.ts` holds the injection tests.

### One kernel per kind

The slug is `homelab-<kind>` — `homelab-image`, `homelab-video`, `homelab-tts`
— and every run pushes a new _version_ of it. So the account holds three
notebooks however many times they run, each with a version history that is
genuinely useful when a run fails.

A slug per execution was tried first, to let concurrent runs coexist. It had to
be abandoned: with no working kernel-delete, unique slugs accumulate forever
with nothing able to clean them up. What makes a stable slug safe instead is
the scheduler — each node declares `concurrency: 1`, so two runs of the same
node never hold a reservation at the same time and never push over each other.
The cap is load-bearing here, not politeness toward the account.

### The dependency cell

Each adapter declares `pipInstall` (and `aptInstall`, for Kokoro's `espeak-ng`)
and `buildNotebook` renders those into a cell that runs _before_ the parameters
and the body. This is not optional tidiness. The first version of the video
template imported `CogVideoXPipeline` from whatever `diffusers` the base image
happened to carry and the node shipped having never run once. Installs go
through `subprocess`, not `!pip` magic, and the resolved versions are printed
so a traceback can be read against what actually installed.

## Capability-aware configuration

No model accepts the whole parameter vocabulary, so each declares what it
supports in `packages/kaggle/src/capabilities.ts` and the node's schema hides
the rest with `showWhen`.

- **SDXL Turbo** is distilled to run _without_ classifier-free guidance, so it
  offers no `guidanceScale` and no negative prompt. Offering them would be
  offering controls that make its output worse.
- **Every video model has one fixed resolution**, so `kaggle.video` has no
  width or height field at all. A field that accepts 1024 and produces 720 is
  worse than no field.
- **AnimateDiff-Lightning** is distilled without classifier-free guidance and
  its motion adapter is trained at exactly 16 frames — so no guidance, no
  negative prompt, and a frame count checked at submit.
- **Chatterbox** is English-only with no preset voices, so it offers neither
  `voice` nor `language`; **Kokoro** picks a preset voice and has no style
  description, so it offers no `emotion`.

**No model-specific control carries a Zod `.default()`.** Zod applies a default
whether or not the operator touched the field, so a defaulted value is
indistinguishable from a chosen one and the capability gate rejects every run —
this repo has already been bitten by it once, on `guidanceScale` and Turbo.
Unset means "use the model's own shape", supplied by `VIDEO_SHAPES` in
`execute` where the model is finally known.

Hidden and ignored are different promises. A hidden field was never offered; an
ignored one was offered and did nothing, and the operator has no way to tell.
The check is also enforced in `execute` — a graph can be imported, hand-edited
or written by an agent, so the dropdown is not the only gate.

## Concurrency: the account is the worker

Each node declares `resources: { pool: 'kaggle' }` and **no CPU, memory or
VRAM**. The model runs on Kaggle's machine, so claiming local capacity would
make these nodes queue behind work they do not compete with.

The account *is* a real limit, though. A generation occupies that account's
notebook session for its whole duration, and since the lab pushes versions of
one stable slug per kind, two concurrent runs on one account push over each
other.

This used to be `concurrency: 1`, keyed on the **tool id** — which capped the
whole lab at one generation however many accounts it had, while still allowing
an image, a video and a speech run to collide on the same one. A pool slot is a
specific credential, held exclusively:

```
Settings → Integrations → Kaggle → Concurrent jobs
```

| Accounts configured | Behaviour |
|---|---|
| 1 | job 1 runs · job 2 and 3 queue |
| 2 | job 1 → account A · job 2 → account B · job 3 queues |
| 2, one set to 0 slots | as though it were 1 — `offline`, not deleted |

Leaving **Kaggle account** empty on a node means "whichever is free". Setting it
pins the node to that account, which is what you want when one of them holds a
dataset or a Kaggle Secret the other does not.

The choice is made inside the ledger's Lua script, in the same atomic step as
the resource arithmetic — choosing an account and then writing the lease as two
commands is the race the ledger exists to prevent. See
[ADR 0018](../adr/0018-a-credential-pool-is-a-scheduler-dimension.md).

**System → kaggle workers** shows which accounts exist, which are busy, and how
many jobs are queued behind them.

## The video model registry

Every model carries what it costs and how much of it has actually been run, and
the dropdown shows all of it — VRAM, quantisation, resolution, expected
duration, and whether the entry is `measured`, `estimated` or `unverified`.

| Model | State | Notes |
|---|---|---|
| AnimateDiff Lightning | measured | 512×512, 16 frames, ~2 min. The one to test with. |
| Wan 2.1 T2V 1.3B | measured | 832×480, 16 fps. Best quality per minute on a T4. |
| CogVideoX-2B | estimated | Fixed 720×480. Slow — budget 35+ minutes. |
| LTX-Video | measured | 768×512, up to 161 frames. See below. |
| Custom Kaggle notebook | unverified by definition | Your Python, your account. |

**LTX-Video's Video-VAE compresses 1:192 in time**, which is why a 161-frame
clip fits on a card that cannot hold five seconds of most competitors. Its card
recommends `bfloat16` for the transformer and a T4 does not have it; the
template pins float16 throughout, and that substitution was the open question.
A real 25-frame, 20-step run wrote its file 411 seconds in, so it works.

### Models this lab does not offer, and why

Listed rather than omitted, in `UNSUPPORTED_VIDEO_MODELS`. Each of these
appears in Kaggle notebooks and on model cards, and each fails **after**
several gigabytes of weights have downloaded, which is the most expensive way
to find out.

| Model | Why not |
|---|---|
| Wan 2.1 I2V 14B | Image-to-video ships only at 14B — ~28 GB in fp16. Its GGUF quants are ComfyUI-format and diffusers cannot execute them. |
| Wan 2.2 TI2V 5B | Its own card states a 24 GB minimum. Five billion parameters sounds like it should fit; the 121-frame 720p latent is what does not. |
| HunyuanVideo | 13B, 60 GB+ recommended. No configuration of it produces good output inside 16 GB. |
| MiniMax H3 | Withdrawn on cost, not capability — see below. |


### MiniMax H3, offered and then withdrawn

H3 (Hailuo 3.0) shipped on 31 July 2026 as a 33B omni-modal video model that
generates picture and native stereo sound in one pass. This page once listed it
as "not a video model — a 33B LLM", which was wrong; it was then offered
through **`DiffSynth-Studio/MiniMax-H3-NF4`**, bitsandbytes 4-bit weights with
DiffSynth's own VRAM manager. NF4 requires compute capability 7.5 and a T4 is
exactly 7.5, so the route really does exist.

It is gone anyway, and the reason is cost rather than capability. Its four
weight files total **~34 GB** — a 17.2 GB DiT and a 15.3 GB text encoder —
against the 20 GB cap on `/kaggle/working`, so the template had to redirect
`HF_HOME` to the ephemeral `/kaggle/tmp` just to finish downloading. Four
models then load on a 16 GB card and 4-bit weights stream between CPU and GPU
on every step, for output below the full build's. The published example is
480×832 at 124 frames and 50 steps, which on a T4 is plausibly most of a day.
Against ~30 GPU-hours a week that is the whole budget for one clip, and it
never completed a run here.

Its licence also excludes the United States, United Kingdom, European Union and
South Korea, which made it a model most operators of this lab could not legally
use.

### The custom notebook

Pick **Custom Kaggle notebook** and paste Python into **Notebook body**. It is
your account and your code, so this adds no capability you did not already
have — what it adds is everything around it: the run marker that stops the
previous run's output being returned as this one's, the parameters cell,
streaming the result into object storage, admission, cancellation, retries and
the worker pool.

Your body receives `PARAMS` and should write a `.mp4` into `/kaggle/working`,
then announce it the way the built-in templates do:

```python
print(json.dumps({"files": ["/kaggle/working/clip.mp4"]}), flush=True)
```

There is deliberately **no HTTP server inside the notebook**. A Kaggle kernel
has no inbound networking, so reaching a server running in one requires an
outbound tunnel whose URL changes every session and dies at the 12-hour cap.
Push, poll, download is what Kaggle actually supports.

## Music, and why the node does the stitching

`kaggle.music` is the odd one: it produces something far longer than any model
generates in one call, so a long track is always several generations joined
together. The question is *where* they are joined.

**Inside one job.** Five separate Kaggle jobs would pay five cold starts —
minutes of weight loading each — against an account with roughly thirty
GPU-hours a week, and it would need a fan-out primitive the workflow engine
does not have. One job means one loaded model, N segments, one artifact, and
one thing for the operator to watch.

It also buys musical continuity. MusicGen can be **continued from its own
output**, so segment two starts from the tail of segment one and stays in the
same key and tempo. That only works while the weights are resident, which rules
out one-segment-per-job on its own. Independent segments from the same prompt
share a genre and change key every thirty seconds, and no crossfade hides that.

Segments are joined with an **equal-power** crossfade (`sqrt`, not linear):
two decorrelated signals crossfaded linearly dip in perceived loudness at the
midpoint, which is audible on a sustained pad and is exactly the seam this
removes. Loudness normalisation is left to the FFmpeg node — EBU R128, which is
what a listener notices — so this only applies headroom to avoid a clipped
write.

| Model | State | Notes |
|---|---|---|
| MusicGen Stereo Medium | **measured** | 1.5B, 32 kHz stereo. Instrumental; takes a description, not lyrics. 40 s of audio in 328 s on a T4. |

### Why there is only one music model

MiniMax Music 3 writes a whole song with vocals from lyrics in one call, which
is the thing MusicGen cannot do, and it was offered here for a while. Its
memory numbers are why it is not any more: **24 GB** at full precision, **22
GB** with CPU offload, against a T4's 16, and a card specifying bfloat16 that
Turing does not have. The one path with a chance was the card's low-VRAM recipe
— a `ComponentsManager` doing automatic offload plus group offloading on the
language model at `leaf_level` with a copy stream — and the documented 8 GB
figure that comes from streams the language model layer by layer, which is slow
in the way that makes a long track impractical rather than impossible.

It also needed `diffusers` from an unmerged commit, so no published release
could build its pipeline at all. It never completed a run, and the `lyrics` and
`instrumental` fields on the node went with it: MusicGen conditions on a
description of the music, not on words to sing.

### Two things the probe found that the unit tests could not

Both took a real GPU to discover, and both are the reason `pnpm kaggle:probe`
exists:

- **MusicGen needs `sentencepiece`.** Its processor pairs an Encodec feature
  extractor with a **T5 tokenizer**, imported lazily. Without it the failure
  surfaces two layers up as `ModuleNotFoundError: Could not import module
  'AutoProcessor'` — which reads as "transformers is broken", not "one
  tokenizer dependency is missing".
- **It runs in float32, not float16.** Unusually, not for the usual T4 reason:
  MusicGen is a chain of three models, and loading it half-precision leaves the
  Encodec codec receiving float32 activations against a half-precision bias —
  `RuntimeError: Input type (float) and bias type (c10::Half) should be the
  same`. At 1.5B the fp32 weights are ~6 GB, so a 16 GB T4 has ample room and
  there is nothing to buy by being clever.

`torch` and `numpy` are deliberately **not** pinned: Kaggle's base image ships a
torch built against its own CUDA, and reinstalling it is a multi-gigabyte
download that can leave a build the driver cannot run.

## Limits worth knowing

- **~30 GPU-hours per week per account.** Roughly 100-200 image runs or 50-100
  video runs. The quota resets weekly and is visible on your Kaggle account
  page. A spent quota surfaces as a 403 with that explanation.
- **12 hours** maximum per session, **20 GB** of working disk.
- **Phone verification is required** before GPU notebooks are available at all.
- **P100 is never offered.** Kaggle's own docs warn it cannot run the default
  image — its PyTorch build (cu128) ships no Pascal `sm_60` kernels, so
  `torch.cuda.is_available()` returns `True` and the first CUDA operation dies
  with `cudaErrorNoKernelImageForDevice`. Google Cloud also ends P100 support
  on 2026-09-15. Every model here specifies `NvidiaTeslaT4`.
- **There is no cancel endpoint, and no working delete.** Cancelling stops the
  polling and releases the reservation; the notebook keeps running on Kaggle
  until it finishes or hits the session limit. The next push supersedes it.
- **A T4 is Turing, `sm_75`.** No native bfloat16 and no flash-attention-2, so
  a template copied from a model card usually has to be adjusted: fp16 instead
  of bf16, `sdpa` instead of `flash_attention_2`. Both fail at load, after the
  weights have already been downloaded.
- **Kaggle Secrets cannot be set through the API** — only in the Kaggle web UI
  (Add-ons → Secrets). A model gated on Hugging Face therefore needs one manual
  step there. None of the default models are gated.

## Errors

Mapped in `packages/kaggle/src/errors.ts`, and the distinction is not cosmetic:
a transient error goes back through admission and takes a scheduler slot again,
so being generous in the wrong direction means retrying a bad key for an hour
against a rate-limited account.

| Cause           | Kind      | Because                                              |
| --------------- | --------- | ---------------------------------------------------- |
| 401             | permanent | The key will be just as wrong next time              |
| 403             | permanent | Terms not accepted, phone unverified, or quota spent |
| 404             | permanent | A custom notebook slug that does not resolve         |
| 429, 5xx        | transient | Kaggle-side and usually brief                        |
| Notebook raised | permanent | Deterministic: the same source fails identically     |
| Timeout         | transient | It may simply have queued longer than budgeted       |

A failed notebook attaches the **last 20 lines of its log** to the remediation,
because that is where the traceback is and an operator should not have to open
Kaggle to read it.

## Output

```json
{
  "success": true,
  "files": [
    {
      "type": "file",
      "artifactId": "clx...",
      "filename": "image-01.png",
      "mimeType": "image/png",
      "size": 1483920,
      "previewable": true
    }
  ],
  "model": "sdxl-base-1.0",
  "jobId": "your-handle/homelab-image-a1b2c3",
  "durationMs": 412000
}
```

The **bytes never enter the workflow JSON**. A generated video is tens of
megabytes; embedding it would put it in `NodeRun.output`, in every run record,
and in the binding picker. The reference travels, the artifact store holds the
file — the same contract every other artifact-producing node uses.

`kaggle.audio` additionally returns `file`, an alias for `files[0]`, so a node
downstream that wants exactly one audio file can bind to it directly.

Execution detail — the kernel URL, the accelerator, the log tail — rides in
`metadata` beside the output rather than inside it, so it reaches the run view
without widening the contract workflows bind to.

## Running one without the stack

```bash
pnpm kaggle:probe tts kokoro-82m --text "The lab is back online."
pnpm kaggle:probe video animatediff-lightning --prompt "a lighthouse in fog"
```

**A probe and a workflow overwrite each other's kernel.** Both push versions of
the same stable slug, so the second push supersedes the first; the earlier run
keeps executing and spending quota, but its output is never attributed, because
the run marker no longer matches. Probe when the lab is idle.

**A probe takes no pool slot.** It bypasses the scheduler entirely — that is
what makes it usable without the stack — so a probe and a running workflow will
contend for the same Kaggle account. The loser polls for its run marker until
it times out with "Kaggle did not start this run", which is transient and
retried, but the wait is spent. Check the Jobs page first.

`scripts/kaggle-probe.ts` drives `executeNotebook` directly — console logger,
files written to `.kaggle-probe/` instead of object storage — so it needs
neither Postgres nor Redis nor the worker. Credentials come from
`KAGGLE_USERNAME`/`KAGGLE_KEY`, then `~/.kaggle/kaggle.json`, then the lab's
own vault if its Postgres happens to be up.

This exists because there was no way to execute a template without the whole
stack, and two of the three shipped having never run: their unit tests drive a
mocked Kaggle client, so the Python inside them was wrong in ways only a GPU
could reveal. The probe deliberately skips `ctx.saveArtifact`, so run the node
once from the dashboard as well to cover that half.

Every run spends GPU quota. Probe with the cheap model of each kind —
`animatediff-lightning` and `kokoro-82m` — and only reach for the slow ones
when the thing being tested is the slow one.
