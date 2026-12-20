# Credentials

Secrets a workflow needs — an API key, an SMTP password — are stored encrypted
and referenced by id. **The plaintext never enters a workflow graph, a job row,
an export, or any API response.**

Settings → Integrations is where they are configured.


## A credential can be a worker

Some credential types are **pooled**: the scheduler treats their rows as
interchangeable workers, one job at a time per slot. `Credential.poolSlots` is
how many jobs may run against that account at once, and a pooled type defaults
to one on create.

Kaggle is the only pooled type today, because it is the only one where a second
account genuinely buys a second worker — a generation occupies that account's
notebook session for its whole duration. A second Groq key does not: the free
tier is per account, but the node holds no exclusive session, so there is
nothing to ration.

```
Settings → Integrations → Kaggle → Concurrent jobs
```

Zero takes an account out of rotation **without deleting it**, which is what
you want while one is rate limited — it reads as `offline` on the System page
rather than as broken. See
[ADR 0018](adr/0018-a-credential-pool-is-a-scheduler-dimension.md).

## The shape of it

```
Settings → Integrations        writes an encrypted row
      │
      ▼
node input `apiKey`            stores the row's id, never the secret
      │
      ▼
worker, at execute time        ctx.credentials.get(id) → the plaintext
      │
      ▼
the provider                   the only place the secret ever goes
```

A credential's **type** is its contract, not its vendor: `groq`, `smtp`,
`serper`. A tool asks for a type, and the selector offers the saved
credentials of that type. The catalogue lives in
`packages/shared/src/credential.ts` — in code, not in a table, because a table
would be a second place a provider's fields are described and it would drift
from the tools that read them the first time a field was renamed.

## Declaring one on a tool

One helper, on the field:

```ts
import { credential, defineTool } from '@homelab/tool-sdk';

inputSchema: z.object({
  apiKey: credential('groq', { label: 'Groq account' }),
  text: z.string().describe('What to summarise'),
}),

async execute(input, ctx) {
  const { apiKey } = await ctx.credentials.get(input.apiKey, 'groq');
  …
}
```

That is the whole integration. The field renders as a credential selector in
both the run form and the node inspector, `validateGraph` starts checking it,
and a node missing one turns red — with no dashboard change, because the
declaration travels as an `x-ui` annotation on the tool's own JSON Schema
(see [node-generation.md](node-generation.md#ui-hints)).

**Declared on the field, not in a list on the `ToolDefinition`.** A list would
be a second place the field is described, and it would drift the first time
somebody renamed the field. Same argument as
[ADR 0008](adr/0008-node-generation-is-derived-not-registered.md), one level
down.

### Resolved on demand, never pre-injected

`ctx.credentials.get` is called by the tool, while it runs. The alternative —
resolving the secret into the tool's input before `execute` — would write the
plaintext into `Job.input`, which is a persisted JSON column rendered on the job
detail page and included in workflow exports. On demand, the secret exists only
in the worker's memory and only while it is in use.

## Encryption

AES-256-GCM, using Node's built-in `node:crypto` and no dependency.

| Piece | Choice, and why |
|---|---|
| Cipher | **AES-256-GCM.** Authenticated, so a tampered row fails loudly instead of decrypting into plausible garbage a tool would then send to a third party. |
| Key derivation | **HKDF-SHA256**, salted with the key id. Not scrypt: the master key is already 256 bits of random, so there is no weak passphrase to stretch, and the worker derives on the hot path every time a node resolves a credential. |
| Nonce | 12 random bytes per write, never reused. A repeated GCM nonce under one key leaks the XOR of both plaintexts and forfeits authentication entirely. |
| AAD | `${id}\|${type}`. A ciphertext copied onto another row will not open — which is why ids are minted in application code, before the insert, rather than by a database default. |
| Stored as | `ciphertext`, `iv`, `authTag`, `keyId` — four columns, not one packed blob, so a bad migration is visible rather than silently undecryptable. |

Only the fields a type marks `secret` are sealed. The rest — an SMTP host, a
port, a From address — are stored in the clear on purpose: they are shown and
edited in the settings form, and making someone retype a password to change a
port is how a settings page gets abandoned.

### The hint

`hint` is the first eight hex of a SHA-256 of the sealed values, shown as
`••••b2e8f6ef`. It lets an operator confirm they pasted the right key and tell
two saved keys apart, without the API ever returning either. It is a hash, not a
prefix — the first characters of an API key are often the most identifying part
of it.

## OAuth accounts

Some providers issue no key at all. YouTube — and later Instagram and TikTok —
can only be reached through an authorization-code flow, so a credential type
may declare `auth: 'oauth2'` and an `oauth` block instead of expecting a pasted
secret:

```ts
{
  type: 'google-youtube',
  auth: 'oauth2',
  oauth: {
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: ['…/youtube.upload', '…/youtube', '…/yt-analytics.readonly'],
    accessType: 'offline',   // or no refresh token is issued at all
    prompt: 'consent',       // or reconnecting silently fails to repair it
  },
  fields: [
    { name: 'clientId', secret: false, required: true, … },
    { name: 'clientSecret', secret: true, required: true, … },
    { name: 'accessToken', secret: true, required: false, managed: true, … },
    { name: 'refreshToken', secret: true, required: false, managed: true, … },
  ],
}
```

The operator saves the client id and secret like any other credential, presses
**Connect**, consents at the provider, and is returned to Settings. The tokens
are written by the callback and never shown. A `managed` field draws no input:
an empty box beside "Refresh token" invites a paste that the next renewal would
overwrite without explanation.

### It renews itself

An access token lives about an hour, which for a workflow that runs on a
schedule means it is stale by the time it is wanted. `ctx.credentials.get`
therefore renews it — inside the vault, at the moment of use, within a
two-minute skew of expiry.

**A tool never learns OAuth exists.** It asks for a credential and receives one
that works, exactly as it does for an API key. See
[ADR 0015](adr/0015-oauth-credentials-refresh-on-read.md), which also covers why
concurrent refreshes are tolerated rather than locked, and why `invalid_grant`
is a permanent failure whose remediation is a person pressing **Reconnect**.

### The redirect URI

Derived from `BETTER_AUTH_URL` and shown in the connect dialog, ready to paste
into the provider's console. It is displayed rather than documented because a
value copied out of a page like this one is wrong the first time somebody
changes a port — and a mismatch fails at the provider with an error naming
neither side.

## Accounts connected elsewhere

A third mode, `auth: 'external'`, is for a grant this panel cannot conduct.
Antigravity is the case: its OAuth client id and secret are compiled into
`@cortexkit/antigravity-auth-core`, its redirect is fixed at
`http://localhost:51121/oauth-callback` rather than the lab's own callback,
and one consent can add several accounts at once. Every one of those breaks
an assumption `oauthSpecSchema` makes, so an external type names an
`externalSetupPath` and the Integrations card links there instead of offering
a Connect button that would fail.

Every field of an external type is `managed` — written by that page's flow,
never typed — so the card offers no Add or Edit. What it does offer is Test,
which for Antigravity reads the account's quota: the only check that proves
an account can generate, because signing in successfully does not
(`docs/tools/antigravity.md`).

## Rotation

```bash
# 1. Put a new key FIRST, keeping the old one loaded.
CREDENTIAL_MASTER_KEYS="v2:$(openssl rand -base64 32),v1:<the existing key>"

# 2. Re-seal every row.
pnpm credentials:rotate

# 3. Once it reports 0 remaining, drop v1 from the variable.
```

The first key in the list seals new writes; every key in the list can open. That
is what makes rotation a background pass rather than a stop-the-world migration:
a half-rotated table holds rows under both keys and all of them still decrypt.
The script is idempotent and resumable — an interrupted run is fixed by running
it again.

> **Removing a key before rotating off it is not recoverable.** Every credential
> sealed with it becomes permanently unreadable. `pnpm tools:init` generates the
> first key if one is absent and will never overwrite an existing one, for
> exactly this reason.

## What never leaves the server

`CredentialDto` lists every field it returns explicitly rather than spreading
the database row, so a column added later cannot become visible by default —
which is the failure mode `...row` would eventually have. There is a test
asserting the serialised DTO contains neither the plaintext nor any of the four
envelope columns.

Beyond that, the worker registers every secret it hands to a tool and scrubs all
of them out of every log line — including inside longer strings, so a tool that
logs `Authorization: Bearer …` cannot leak through a field name the redactor
does not recognise. That is a safety net on top of the existing
[field-name and value-shape redaction](logging.md#redaction), not a licence.

## Missing credentials

A node whose credential is unset, deleted, or of the wrong type is a **save-time
problem**, not a run-time surprise. `validateGraph` receives the vault's id set
on every save and every run, so:

- the node renders red in the editor, with the reason and a link to Settings;
- the run is refused before any node starts, rather than failing partway through.

A credential reference may never be a *binding* from an upstream node. That is
refused outright: a credential id arriving from a node's output would let a
running workflow choose which secret to use, which is a privilege-escalation
shape rather than a convenience. A credential is always chosen at design time,
by a person.

## Connection tests

Each provider has a probe — the cheapest authenticated call it offers, one that
spends no quota and sends nothing. Groq lists models; Serper runs a one-result
search; the `api-wrapper` gateway lists Gemini's models, which is static and
sits behind the same `x-api-key` its generation routes do — its `/health` is
deliberately *not* used, being unauthenticated, so a wrong key would pass. A
type with no probe reports "not tested" rather than a false pass.

The verdict is stored (`status`, `lastTestedAt`, `lastTestError`) and shown as a
dot beside the credential. **Changing the material resets the status to
untested**, because what the last test proved is no longer true of what is now
stored.

## What is still not enforced

Any authenticated operator can use any credential. There is no per-user scoping
and no per-tool permission model — the vault changes where secrets live, not who
may reach them. See [security.md](security.md#what-is-not-enforced).

## Export and import

Settings → **Backup** moves every credential to another installation as one
JSON file.

```
POST /settings/export   { includeSecrets }
POST /settings/import   { document, mode: merge | overwrite, dryRun }
```

Entries are keyed by **credential type and name**, never by database id. An id
is meaningful only in the database that issued it, so an export built on one
would either collide or dangle on the machine it is imported to.

**POST, not GET, for the export.** With `includeSecrets` the response body is a
list of live API keys; a GET would put that URL in browser history and in every
proxy log along the way, and would make it linkable and prefetchable.

### The two exports

| | `secrets` key | Safe to share |
|---|---|---|
| Export without secrets | **absent** | yes |
| Export everything | present | no — treat it as the keys themselves |

The redacted form omits the `secrets` key entirely rather than emptying it, so
"this file carries no keys" is a fact about its shape rather than something you
establish by reading every value.

**OAuth credentials always export without their tokens.** A refresh token is
bound to a redirect URI registered for *this* installation, so moving one would
move a token the other machine cannot refresh. Reconnect those there.

### Importing

Always dry-run first — the UI does this automatically when you choose a file,
and shows exactly what would change before anything is written.

- **Merge** fills in what is missing and leaves configured credentials alone.
  This is what makes importing safe: a redacted file from elsewhere cannot
  blank the working keys on this machine.
- **Overwrite** replaces them, and still only touches fields the file carries.

A credential that does not exist yet needs every required field, so importing a
*redacted* export into a fresh installation reports each entry as `invalid` and
names what is missing — rather than creating rows that fail the first time a
node uses them.

### Versioning

The document carries `schemaVersion`, and `parseSettingsDocument` walks a
migration chain to bring an older file up to the current shape. A file written
by a *newer* build is refused rather than best-guessed: it may carry fields
this build does not understand, and importing it half-read would silently drop
configuration you believe you moved.
