# 21. A pool has lanes, and a lane is its own slot count

Status: accepted

## Context

ADR 0018 made a credential a worker: every gateway node declared
`resources: { pool: 'api-wrapper' }`, and the scheduler counted the
credentials of that type with `poolSlots > 0` as the slots. One AI gateway
credential at one slot meant one gateway job at a time, whatever it was.

That is the wrong shape for a gateway. The gateway's own consumer guide
(`docs/integration.md` §A6) is explicit that its providers are independent:
Gemini takes two requests per signed-in account, ChatGPT one per account, Qwen
one for the whole gateway, Flow is paced per browser profile, Google AI Mode (since removed)
one query. A Flow render and a Gemini music track do not share anything and
run side by side; two Flow renders on one profile collide with its rate limit
and earn a 45-minute bench. A single number on the credential had to be the
smallest of those, so the lofi template's "the track and the clip generate in
parallel" was never true — they queued behind one slot.

Raising `poolSlots` to 3 would have let two Flow renders run at once, which is
the one thing the guide says never to do.

## Decision

A pool may have **lanes**. A tool declares which one it draws from:

```
resources: { pool: 'api-wrapper', lane: 'flow' }
```

and the scheduler counts `api-wrapper:flow` as its own pool. The credential
row carries a slot count per lane — `poolLanes: { gemini: 6, flow: 3,
chatgpt: 3, qwen: 1, "google-ai-mode": 1 }` — and a lane the row does not
name falls back to `poolSlots`, so every existing pooled type (Kaggle) is
untouched: it has no lanes and reads exactly as before.

The ledger's Lua script counts leases per **(pool key, credential)**, so a
gateway credential holding a Flow lease still has its Gemini slots free. The
lease records the pool key it drew from.

A tool whose lane depends on its input — `apiwrapper.image` and
`apiwrapper.research` have a `provider` dropdown — sets `laneFor(input)` on the
definition instead of a fixed `lane`. The scheduler calls it with the job's
validated input on every admission round. It must be pure and cheap.

The credential type declares its lanes and their defaults
(`CredentialTypeSpec.lanes`), so a fresh credential starts with the guide's
numbers. The credential's **Test** reads the gateway's `/health` and each
provider's `/v1/accounts` and *suggests* slots from the real roster — Gemini
two per usable account, ChatGPT one per account, Flow one per usable
account (the gateway serialises and paces each account itself, so a slot is
one video in flight — this was one for the whole gateway before the gateway
queued video, 2026-09-11), and 0 for a
provider that is signed out. It never writes them: a lane the operator closed
on purpose must survive a Test. A provider whose roster could not be read is
*unknown*, not zero, and gets no suggestion at all.

## Consequences

- The three content templates genuinely generate in parallel: the Gemini lane
  runs the idea, the track and the chat at once while the Flow lane renders
  clips one after another with the guide's pacing between them.
- The Jobs page's blocked reason names the lane — "the api-wrapper/flow worker
  is busy" — and the System page lists each lane as its own pool.
- `Credential.poolLanes` is a JSON column; `{}` means no lanes rather than a
  database null, because the vault package may not import `Prisma.DbNull`.
- A lease written before this change carries the bare type as its pool key and
  is counted under it, so a deploy mid-run loses nothing.
