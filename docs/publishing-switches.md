# Switches: turning a tool, a platform or a channel off

There are two ways to stop something running, and they are not the same thing.
Picking the wrong one is how an operator ends up with a red automation they did
not mean to break.

## The structural switch: `Tool.enabled`

The Tools page's **Disable**. It says *this tool is not part of the lab right
now* — a provider withdrawn, a node being replaced, a credential gone for good.

A disabled tool fails `validateGraph`
(`packages/workflow-engine/src/graph.ts`), so every saved graph naming it turns
red and refuses to run. That is correct for its purpose and disastrous as a
day-to-day control, which is why **disabling is refused while a saved
automation still uses the tool**. The API answers `409` and names the
automations and the node count; `GET /tools/:id/usages` asks the same question
before the click.

Re-*enabling* is never refused: it can only repair a graph.

Which automations use what is answered in one place,
`apps/api/src/common/graph-usage.ts`, for tools and for credentials both. It
walks the nodes of each workflow's current version and reads a credential only
from the fields the tool's own manifest marks as credential-typed — the
substring match it replaced could not tell an account id in the field that
names an account from the same characters in a title.

Only the **current** version of each workflow is read. An older version naming
a tool is history, and refusing an operator's switch because of a graph nothing
will run again would make the switch unusable.

## The operational switch: Settings → Publishing → Platforms & channels

The one flipped weekly. *No Instagram this week*, *this channel is resting*.

Saved graphs stay valid and untouched. A publisher whose platform or whose
channel is off is **skipped at admission**: Job `CANCELLED` with
`SWITCHED_OFF`, node `SKIPPED`, and the run still completes — exactly what an
account at its daily cap already did (ADR 0026). Sibling branches finish and
keep their outputs.

Stored as the `platforms` row in `lab_setting`:

```ts
{ enabled: { INSTAGRAM: false }, accounts: { '<credentialId>': false } }
```

**Absent means on**, for both maps. A platform added to the lab later, or a
channel connected after the row was written, must publish without anyone having
to come here and turn it on — and a row lost or hand-mangled must fail towards
the lab working rather than towards a silence nobody notices. The section is
validated one entry at a time (`platformsSection` in
`packages/shared/src/lab-settings.ts`) for the same reason the publishing
overrides are: a single mistyped entry must not drop every *other* switch back
to its default, which here would mean silently turning three channels back on.

A platform switched off holds every channel on it; the channel ticks are
disabled and say so rather than showing a tick that does nothing.

## Where the switch is read

- **Admission** — `pacePublishers` in `apps/worker/src/publish-pacing.ts`,
  as **rule 0**, ahead of the run order and the daily cap. A post that is not
  going to happen must not first wait its turn behind a sibling, and must not
  spend a place in the account's day. An account at its cap *and* switched off
  reads as switched off: the cap clears by itself at a time the lab can name,
  the switch clears only when a person flips it back.
- **Before a run, and on an approval card** — `PublishingUsageService.preview`
  sets `switchedOff` on the node and words the warning definitively. A full
  account only *may* skip by the time the run reaches it; a switch will not
  clear on its own.
- **Discord** — the same `accountIssues` alert as a daily-limit skip, with its
  own title, its own advice and its own dedupe key
  (`publishSkipped(jobId, message, 'switched-off')`).

The worker re-reads both `publishing` and `platforms` on its 30-second sweep
and re-paces every held publisher, so switching a platform back on releases
work parked under the old setting without a restart.

## `Tool.enabled` at admission

Submission has always refused a job for a disabled tool
(`apps/api/src/jobs/jobs.service.ts`). Admission now does too: a job queued
*before* the switch was flipped would otherwise still run, and an operator who
disables a tool has every reason to believe nothing of it is still going to
execute. Such a job is skipped with `TOOL_DISABLED` — cancelled, not failed,
because nothing was tried and nothing went wrong — and without a Discord alert,
since the operator is the one who caused it.

Because disabling is refused while an automation uses the tool, this is the
manual-run case: a job submitted, then its tool switched off before the
scheduler reached it.
