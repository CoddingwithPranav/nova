# 29. A series remembers its episodes

Status: accepted

## Context

The Sabzi Squad template has a fixed cast, so every episode *looks* the same.
Nothing kept the episodes *connected*. Each run asked the idea node to invent
a story from the same theme, knowing nothing of the last one. The episodes
repeated one another's situations and never went anywhere. The operator asked
for a continuing story: the next part, not the same thing again.

A tool cannot read history: it has no database, by rule, and a binding
resolves only within one run. `ctx.checkpoint` survives an attempt, not a
run.

## Decision

**`ctx.memory`, a small durable log a tool keeps across runs.** It holds
`recent(scope, limit)` and `append(scope, value)`. The worker stores it in a
`node_memory` Postgres table (`apps/worker/src/node-memory.ts`), because the
database is where everything that outlives a run lives. Entries carry plain
job and run ids, not relations, so clearing history does not erase a series.

Two read rules make it safe:

- **A run is not its own past.** `recent` leaves out what this run wrote, so a
  retried or regenerated idea never reads itself as the previous episode.
- **An episode that never went out is not remembered.** Entries from a run
  that ended FAILED or CANCELLED are skipped. The next episode follows the
  last one that was actually made. *Retry failed nodes* revives the entry
  with its run.

`append` replaces this run's earlier entry in the same scope, so a node that
runs twice in one run is remembered once.

**The idea node uses it through a `series` field.** With `series` set:
- The node reads the last six episodes under `series:<name>` and is told what
  happened in each, oldest first.
- In `next-part` mode it writes the next part: pick up where the last one
  ended, call back to an earlier moment, never repeat a situation or a
  punchline, end on a hook, and put "Part N" in the title.
- In `new-episode` mode it writes a standalone story with the same cast that
  never repeats an earlier one.
- The model also writes a `recap` of the episode for whoever writes the next.
  That recap, the title and the episode number are what is remembered, and
  `episode` and `recap` are outputs anything downstream can bind.

The Sabzi Squad template sets `series: "Sabzi Squad"`, `next-part`. A new
series name starts a new season.

## Consequences

- An idea node without `series` behaves exactly as before, and existing
  graphs are unchanged.
- An episode rejected at review but whose run completed is still remembered;
  its story exists, it just was not published. Regenerating at the review
  replaces it.
- There is no editor for the memory yet. To start over, change the series
  name; the old entries stay, unread.
