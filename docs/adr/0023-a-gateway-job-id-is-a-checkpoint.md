# 23. A gateway job id is a checkpoint, and a retry resumes it

Status: accepted

## Context

A retry of a gateway generation used to start from "submit". The job id the
gateway had issued lived in a local variable of the attempt that was running,
and died with it — so every kind of retry (a transient failure, the orphan
sweep after a worker died, the operator's **Retry failed nodes**) submitted a
new generation against the account's quota, whether or not the earlier one had
finished.

The run that made this concrete, 2026-09-11, `kids-cartoon-short`, scene 3:

```
04:37:05  attempt 2  Submitting to flow → gateway job running on profile-2    a real render, started
04:40:09  the worker died → orphan sweep → "retrying (attempt 3 of 3)"
04:40:38  attempt 3  Pacing Flow 28s → Submitting to flow → "fetch failed"   the gateway was restarting
          → out of attempts → FAILED; frame3, scene4, stitch, video, review SKIPPED
```

Attempt 3 never asked whether the render from attempt 2 had completed. It
could not — it had nothing to ask with. Had the gateway been up it would have
paid for a second render while the first sat finished in the gateway's
`var/output`; with the gateway briefly down it failed the run instead. The
gateway does answer `GET /<wrapper>/v1/video/{job_id}` for as long as it has
not itself restarted, which is exactly the window a worker crash falls into.

## Decision

**The moment the gateway issues a job id, the tool saves it to the job row,
and every later attempt of that job resumes from it.**

- `Job.checkpoint Json?` — a small value a tool remembers across its own
  attempts. `ToolContext.checkpoint` exposes `previous` (what an earlier
  attempt saved), `save` (durable before it resolves) and `clear`.
- `submitOrResume` in `packages/apiwrapper-providers/src/jobs.ts` is the
  single place the async gateway routes (video on Flow, Qwen, Gemini; deep
  research) submit. On a matching checkpoint — same wrapper, same path — it
  makes no POST, runs no pacing, reports *"resuming gateway job X submitted by
  an earlier attempt"*, and returns the id to the poll loop. Otherwise it
  submits and `save`s **before returning**, because the quota is spent from
  that moment and this row is the only way the next attempt can know it.
- The poll loop clears the checkpoint when the gateway has **lost** the job
  (`404`, it restarted — nothing to resume, the next attempt must submit
  fresh) and when the gateway gives a **verdict** (`failed`/`timed_out` — a
  retry born of that failure, such as the "produced a still" resubmission,
  must not resume a job already declared dead).
- The processor clears it on `COMPLETED`, and **keeps it on failure**. A
  permanent *"did not finish within N minutes"* still describes a render that
  may finish; *Retry failed nodes* reuses the same Job row (ADR 0022), so the
  retry polls that id once — and collects it, or gets the 404 that clears it
  and submits again.
- The orphan sweep's event says so when a checkpoint exists: *"work already
  handed to another system will be resumed, not re-run"*. It is what the
  operator reads.

Music and the image routes are synchronous — one request, one body, no id —
so there is nothing to resume and they are unchanged. A lost call there is a
lost generation, as before.

## Consequences

- A worker restart, deploy, or `tsx watch` reload during a render costs the
  render nothing. This was the largest remaining way a content run spent
  quota twice.
- The metadata of a resumed attempt carries `resumed: true` and no
  `submitMs`, so the job page shows the attempt did not pay.
- A checkpoint is matched on wrapper **and** path. An id saved for one route
  is ignored by another rather than polled on the wrong collection.
- The same seam is where a Kaggle kernel version, or any other "handed to
  another system" token, belongs. `ctx.checkpoint` is not gateway-specific.
- What this does not cover: the gateway itself restarting. Its jobs live in
  its memory; a resumed id then 404s, is cleared, and the next attempt
  submits — the existing "resubmitted once" behaviour, now reached only when
  there is genuinely nothing to collect.

## Amendment, 2026-09-19: the lab's own deadline is not a verdict

The checkpoint made a retry resume a render — but the commonest way a live
render ended was the lab deciding it had taken too long, and that verdict was
**permanent**. A Flow clip past the node's 25-minute budget failed the run
outright, on nova, with the render still going on the gateway and its id
sitting in the checkpoint. The resume existed and nothing ever reached it.

So `pollGatewayJob` throws `ToolTransientError` when *its own* clock runs out
on a job the gateway still calls `running` (and likewise on the queue budget,
where nothing has been spent at all). The attempt ends, the checkpoint stays,
and the next attempt polls the same gateway job rather than submitting
another. Only the gateway's own `failed` / `timed_out`, a content refusal, or
the `404` that says the gateway restarted ends a render.

The budgets did not change. They stop the lab *waiting*; they no longer stop
the *render*.
