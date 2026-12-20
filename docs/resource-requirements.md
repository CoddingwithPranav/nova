# Declaring resource requirements

```ts
export const videoTool = defineTool({
  …
  resources: { gpu: true, vramMb: 14000, cpuCores: 8, memoryMb: 16000 },
});
```

The scheduler reserves exactly this before the tool may start, so a number here
is a promise the tool is expected to keep.

## Declare nothing unless you mean it

A tool with no `resources` reserves nothing and is admitted immediately. That is
the right default: most tools are HTTP calls, and making them queue behind a GPU
budget they do not need would be a bottleneck for no benefit.

Weather, Current Time and Logger all declare nothing.

## Picking the numbers

**VRAM** is the one that matters. Measure it rather than guessing:

```bash
# While the tool is running its heaviest realistic input:
nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits -l 1
```

Take the peak and add roughly 10 %. Under-declaring is worse than
over-declaring: the scheduler will admit a second job alongside it and both will
fail on allocation, which looks like a flaky tool rather than a bad number.

**Memory** matters for tools that load a dataset or buffer a large file. Peak
RSS, again with headroom. Skip it if the tool streams.

**CPU cores** is advisory — nothing pins a tool to cores. Declare it when a tool
genuinely saturates several, so the scheduler does not run four of them at once
on a machine with eight.

**`gpu: true`** claims one GPU slot. Setting `vramMb > 0` implies it, so you
rarely write it explicitly. Declare `gpu: true` with `vramMb: 0` for a tool that
needs exclusive access without much memory.

## Examples

```ts
// Video generation — the heaviest thing in the lab
resources: { vramMb: 14000, cpuCores: 8, memoryMb: 16000 }

// Image generation — two can share a 16 GB card
resources: { vramMb: 7000, cpuCores: 4, memoryMb: 8000 }

// Whisper transcription on CPU
resources: { cpuCores: 4, memoryMb: 4000 }

// Anything that is an HTTP call
// (omit `resources` entirely)
```

## When the tool is an external service

A tool that posts to ComfyUI on another port still declares the VRAM ComfyUI will
use. The scheduler is rationing *the machine*, not this Node process — and the
whole point is that two jobs cannot both send work to a GPU that only fits one.

If the service runs on a different machine, declare nothing: this lab's budget
does not govern that hardware.

## What happens when you get it wrong

| Mistake | Symptom |
|---|---|
| VRAM too low | Jobs admitted together and fail on allocation. Looks like a flaky tool. |
| VRAM too high | Jobs queue behind each other unnecessarily. The System page shows large unused headroom next to reserved capacity. |
| Larger than the whole budget | Failed immediately: *"needs 24,000 MB VRAM but the lab budget is 16,000 MB"*. |
| `gpu: true` with no GPU configured | Failed immediately: *"this lab has no GPU configured"*. |

The System page shows reserved against budget and, underneath, the machine's own
reading. A persistent gap between the two is the signal that a declaration is
wrong — see [monitoring.md](monitoring.md).

## Timeout and retries belong with resources

A tool that reserves 14 GB for an hour needs a matching `timeoutMs`, or the
worker will abort it and release the reservation mid-run:

```ts
resources: { vramMb: 14000 },
timeoutMs: 45 * 60_000,
retry: { attempts: 2, backoffMs: 30_000 },
```

Expensive tools deserve fewer attempts. Three retries of a 40-minute GPU job is
two hours of a blocked queue to reach the same failure.
