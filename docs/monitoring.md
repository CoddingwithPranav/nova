# Monitoring

Two different numbers, shown side by side: what the scheduler has **reserved**,
and what the machine **reports**. Neither is a substitute for the other.


## Workers

`GET /system/workers`, rendered as a panel per pool on the System page. It
answers "why is my second video not starting": which accounts exist, which are
busy and with what job, and how many jobs are queued behind them.

```json
{ "pool": "kaggle", "slots": 2, "inUse": 1, "queued": 1,
  "toolIds": ["kaggle.image", "kaggle.music", "kaggle.video"],
  "workers": [{ "name": "Kaggle", "status": "busy", "inUse": 1, "slots": 1,
                "jobIds": ["cmtd…"], "lastError": null }] }
```

**A worker is never a row.** Status is derived — `busy` from a live lease,
`error` from the credential's own last connection test, `offline` from zero
slots — so there is no second copy of the truth to go stale when a worker dies
without saying so.

A failed *job* never marks a worker `error`. A notebook that raised is the
notebook's fault, and taking a working account out of service over it would be
worse than the failure itself.

## The machine sampler

`apps/api/src/system/system.service.ts` samples every 2 seconds and streams over
SSE; one row is persisted every 30 s and pruned after 24 hours.

| Metric | Source |
|---|---|
| CPU load, cores, temperature | `systeminformation` |
| Memory used / total | `systeminformation` |
| Disk usage per real device | `systeminformation`, deduplicated by backing device |
| GPU utilisation, VRAM, temperature | `nvidia-smi`, parsed from CSV |

GPU stats shell out to `nvidia-smi` because there is no reliable NVML binding for
Node. A machine with no NVIDIA GPU reports an empty array and the negative result
is cached, so a GPU-less machine is not probed every tick.

Disk entries are deduplicated by backing device with the shortest mount kept as
the label — `fsSize()` reports every bind mount, and a dashboard listing the same
physical disk nine times is noise.

## The scheduler's view

`GET /system/resources` returns capacity, live leases, what is blocked and why,
and the observed readings for comparison.

```json
{
  "capacity":  { "vramMb": 5529, "memoryMb": 12550, "cpuCores": 16, "gpuSlots": 1,
                 "source": "configured" },
  "reserved":  { "vramMb": 12000, "memoryMb": 4000, "gpuSlots": 1 },
  "available": { "vramMb": 0 },
  "leases":    [ … ],
  "blocked":   [ { "reason": "waiting for 8,000 MB VRAM (0 MB free)", "waitingMs": 42000 } ],
  "observed":  { "vramUsedMb": 11800, "vramTotalMb": 6144, "cpuPercent": 8 },
  "queue":     { "waiting": 0, "active": 1, "delayed": 0, "failed": 0, "completed": 16 }
}
```

`capacity.source` is `configured`, `detected` or `default` — worth checking when
the numbers look wrong.

## Reading the two together

> The dashboard's System page was removed on 2026-09-28 (operator's call); the
> numbers below are still served by `GET /system/*` and the Flow roster moved
> to Settings → Generation. Where other pages say "the System page", read the
> API. What follows describes how to read the two readings together.

The System page drew reserved-against-budget as the primary bar and the
machine's own reading as a thinner bar beneath it. The gap between them is the
diagnostic:

| Pattern | What it means |
|---|---|
| Reserved ≫ observed | A tool over-declares. It queues work unnecessarily; lower its `vramMb`. |
| Observed ≫ reserved | Either a tool under-declares — the dangerous direction, jobs will collide — or something outside the lab is using the GPU. |
| Reserved at capacity, observed low, jobs blocked | A leaked lease. Restart the worker; recovery releases expired leases. |
| Queue `waiting` high, `active` zero, nothing blocked | The worker is not consuming. Check it is running. |

## What this is not

- **Not a metrics store.** `SystemSample` is a 24-hour rolling buffer for the
  dashboard charts. Real retention wants Prometheus, not Postgres.
- **Not per-process attribution.** The lab does not know which process is using
  the GPU, only the total. A tool that leaks VRAM looks the same as another
  application using it.
- **Not alerting.** There are no thresholds and no notifications. The event
  stream is the hook a notifier would attach to — see [events.md](events.md).

## Tool health

Every tool's `healthCheck()` runs on a 60-second interval, in parallel — one tool
with a slow timeout must not delay the health of the rest.

| Status | Meaning |
|---|---|
| `HEALTHY` | Reachable and ready. |
| `DEGRADED` | Reachable but not fully working — a non-OK response, missing ICU data. |
| `UNAVAILABLE` | Not reachable, or `healthCheck` threw. |
| `UNKNOWN` | Never probed. |

A change in status is published as a `tool.health` event, so an outage reaches
the dashboard immediately rather than on the next poll. `POST /tools/health/refresh`
forces a pass.

**A broken tool does not take down the lab.** Health is a status to display;
`healthCheck` throwing is caught and recorded as `UNAVAILABLE`.
