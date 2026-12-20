# 11. Credentials are encrypted rows referenced by id

Status: accepted

## Context

Tools read secrets from environment variables. That worked while every tool
needed either no key (Open-Meteo) or none at all, and it stops working the
moment the lab has two Groq accounts, or an SMTP mailbox whose password an
operator wants to change without editing a file and restarting three processes.

The obvious alternatives were both bad. **A secret in a tool's input schema**
would be stored in the job row, in the node run's resolved input, in the saved
workflow graph, and returned by the API — `docs/security.md` already forbade it.
**A secret in an environment variable per tool** scales to one account per
provider and makes the dashboard unable to say anything useful about what is
configured.

## Decision

A `Credential` row holds an AES-256-GCM envelope. A workflow node stores that
row's **id**. The worker exchanges the id for the plaintext at the moment the
tool asks, via `ctx.credentials.get`.

### The requirement is declared on the field

```ts
inputSchema: z.object({ apiKey: credential('groq') })
```

not as a `credentials: [...]` array on the `ToolDefinition`. An array would be a
second place the field is described, and it would drift from the schema the
first time somebody renamed the field. That is the ADR 0008 argument one level
down, and it has the same answer.

Because the declaration is an `x-ui` annotation on the tool's own JSON Schema,
`validateGraph` discovers credential requirements from the schema alone — so the
engine gains a real new rule without learning anything about any specific tool,
and the dashboard renders a credential selector with no per-tool UI.

### Resolved on demand, not injected

Pre-resolving the secret into the tool's input before `execute` would have been
simpler, and it would write the plaintext into `Job.input` — a persisted JSON
column rendered on the job detail page and included in exports. Resolving on
demand keeps the secret in the worker's memory, only while it is in use.

### AES-256-GCM, HKDF, and the id as AAD

Authenticated encryption, so a tampered row fails loudly rather than decrypting
into plausible garbage a tool would then send to a third party. HKDF rather than
scrypt because the master key is already 256 bits of random — there is no weak
passphrase to stretch, and the worker derives on a hot path. The credential id
and type are the additional authenticated data, so a ciphertext copied onto
another row will not open; that is why ids are minted in application code before
the insert rather than by a database default.

Several master keys may be loaded at once, newest first. The first seals; all of
them open. Rotation is therefore a background pass over the rows, and a
half-rotated table is a normal state rather than an outage.

### A credential reference may never be a binding

`validateGraph` refuses `{ kind: 'binding' }` on a credential field. A
credential id arriving from an upstream node's output would let a *running*
workflow choose which secret to use — a privilege-escalation shape, not a
convenience. A credential is chosen at design time, by a person.

## Consequences

**A missing credential is a save-time problem.** The vault's id set is passed to
`validateGraph` on every save and every run, so a node whose credential is
unset, deleted or of the wrong type renders red in the editor and the run is
refused before any node starts. No new mechanism was needed for this: the
`GraphProblem` → red node path already existed.

**Only secret fields are encrypted.** An SMTP host, port and From address are
stored in the clear, shown in the settings form, and editable without retyping
the password beside them. Sealing them too would have been marginally purer and
would have made the settings page hostile to use.

**Dropping a master key before rotating off it is unrecoverable.** This is the
sharpest edge the design has. It is why `tools:init` generates the first key and
never overwrites one, why the rotation script reports how many rows remain
rather than just "done", and why it is stated three times in the documentation.

**Nothing about who may use what has changed.** Any authenticated operator can
use any credential; the vault moved where secrets live, not who can reach them.
Per-user authorisation remains the unbuilt thing `docs/security.md` names, and
the extension point is the same `where` clause ADR 0009 identified.
