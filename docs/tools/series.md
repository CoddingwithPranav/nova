# Series nodes

| Tool | What it does |
|---|---|
| `series.collect` | Gathers the published parts of a series' current story and decides whether they are all there |

## Collect the parts of a story

The compilation branch of a series told in arcs (`docs/adr/0036`). It runs
after the publisher, reads the lab's own publishing history through
`ctx.performance` — never the database — and answers a **decision** the graph
routes on.

**Inputs**

| Field | Meaning |
|---|---|
| `series` | The idea node's Series name. |
| `arcLength` | How many parts make one story. Four by default. |
| `episode` | This run's episode number — bind `idea.generate`'s `episode`. |
| `platform` | Which platform's posts count as the parts; the compilation goes to the same one. |
| `credentialId` | Only parts published on this channel. Empty: any account on the platform. |

**Outputs**

`decision` is `COMPILE` only when this episode is the arc's last *and* every
part has a live post whose video is still in storage; `WAIT` otherwise, with
`reason` saying which. On COMPILE it also returns `files` (the parts' videos in
part order, ready to bind into an ffmpeg node's `files`), `thumbnail` (part
one's), `title`, `description` (the parts with their links), `tags`, `arc`,
`found` and `missing`.

**An arc must publish faster than the archive.** A published post's own files
are moved to the cold tier after `Settings → Storage → archive after` days
(seven by default), and the worker holds no Drive credential on purpose
(`docs/storage.md`) — so part 1 of an arc published over more than that many
days cannot be read when part 4 runs. The node says exactly this and names the
setting; raise it above the days an arc takes, and re-run the node.

**It never fails for a missing part.** A part whose run failed, or whose post
was hidden, is a fact about history rather than an error in this run — and
failing here would fail a run whose own short has already gone out.

**Wire it behind the publisher**, not beside it: the run's own post has to be
recorded before the collector can see it, and the worker writes `PublishedPost`
after the publish job completes (ADR 0024).

```
publish ──→ collect ──when COMPILE──→ compile (ffmpeg padToLandscape) ──→ arcPublish
```

Only the edge *out of the deciding node* may carry a `when`; `validateGraph`
refuses one on an edge whose source produces no `decision`. The edge from
`compile` needs none — it dies with its source, because a SKIPPED node's edges
are never live.
