# Security

This lab is designed for **one trusted operator on a private network**. That
assumption is load-bearing, and this page is mostly about where it stops holding.

## What is enforced today

### Authentication

Every route requires it, by default. Routes opt out with `@Public()` — currently
only `/health`. Two mechanisms:

- **Session cookie** (Better Auth, mounted inside the API so there is exactly one
  auth authority) for the dashboard;
- **`Authorization: Bearer <api key>`** for scripts. Only the SHA-256 hash is
  stored; the plaintext is shown once at creation. Keys can expire and be revoked.

### Input validation

Twice for job submission: against the API DTO, then against the target tool's own
Zod schema — so a bad payload never reaches the queue. Then a **third** time in
the worker, because a job row can outlive a schema change and the worker is the
last gate before execution.

Workflow graphs are validated against the same tool schemas at save and again at
run.

### Path traversal

`assertSafeKey` refuses any storage key with a `..` or `.` segment, an empty
segment, a leading `/` or a null byte, before any adapter acts on it — and both
adapters apply it, so the S3 and local backends reject exactly the same inputs.
S3 has no path traversal in the filesystem sense, but a key containing `..`
means something upstream built it wrong, and the local adapter additionally
resolves every key inside the storage root. Keys arrive from database rows and
API params, so this is blocked at the boundary rather than trusted upstream.
Filenames are sanitised to `[A-Za-z0-9._-]` and capped at 200 characters, on the
write path and on rename.

### Storage credentials

The application runs as a MinIO user scoped to one bucket: it can read, write
and delete objects there and do nothing else — no bucket creation, no server
configuration, no user management. Root credentials exist only for the console,
and neither reaches the browser. There are no presigned URLs; bytes are served
by the API behind the same guard as every other route. See
[storage.md](storage.md).

Artifact ids are validated against a cuid shape before they reach a query, so a
traversal string in a URL is a 400 rather than a database round trip. No API
response ever contains a `storageKey`.

### File delivery

Artifacts are served through an authenticated route, never static-served
([ADR 0009](adr/0009-artifact-bytes-stay-behind-the-api.md)). An artifact is
untrusted content — a tool can write a `text/html` or `image/svg+xml` file — and
the API's origin holds the session cookie, so an inline preview would be a
stored XSS unless three things hold:

- `X-Content-Type-Options: nosniff` on every response, so the browser cannot
  second-guess the declared type;
- `Content-Security-Policy: default-src 'none'; sandbox` on inline responses;
- `Content-Type: application/octet-stream` forced on `?download=1`, whatever the
  stored type says.

`Content-Disposition` sends both an escaped ASCII `filename` and an RFC 5987
`filename*`, so a quote in a name cannot terminate the header early.

### Audit of destructive actions

Deleting or renaming an artifact writes a `WARN`-level `JobEvent` on the owning
job, visible in the log viewer. **The actor is written into the message text,
because `JobEvent` has no actor column** — the trail is readable but not
queryable by user. See [artifacts.md](artifacts.md).

### Resource limits

Every tool declares what it may consume, and the scheduler reserves it before the
tool starts. A job asking for more than the whole budget is rejected rather than
queued forever. Timeouts abort a tool that hangs and release its reservation.

This is a *stability* control, not a security boundary — it stops a runaway job
taking the machine down. It does not contain a hostile one.

### Credential storage

Secrets live in an [encrypted vault](credentials.md), not in environment
variables. AES-256-GCM with a per-row nonce and the credential id as additional
authenticated data, so a ciphertext moved between rows will not open. A workflow
graph stores a credential **id**; the plaintext is decrypted in the worker at
the moment a tool asks for it and never reaches the graph, a job row, an export,
or any API response.

A credential reference may not be a binding from an upstream node — that would
let a running workflow choose which secret to use, which is a
privilege-escalation shape rather than a convenience.

Rotation is a background pass over the rows (`pnpm credentials:rotate`), with
old and new master keys loaded together so a half-rotated table still decrypts.

### Artifact size limits

A streamed artifact is counted as it is written and the transfer is destroyed
the moment it passes its ceiling (`maxBytes`, or `ARTIFACT_MAX_BYTES`, default
1 GiB). The count happens in the pipeline rather than as a `Content-Length`
check, because a chunked response declares no length and a broken upstream can
declare one length and send another.

### Secret redaction

`ctx.logger` strips credential-shaped fields and values from log metadata before
printing. See [logging.md](logging.md#redaction).

On top of that, the worker registers **every secret it hands to a tool** and
scrubs those exact values out of every log line, including inside longer strings
— so a tool that logs `Authorization: Bearer …` cannot leak through a field name
the redactor does not recognise.

Both are safety nets, not licences.

## What is not enforced

Be direct about this, because the gap matters if the assumption above changes.

| Not enforced | Consequence |
|---|---|
| **Per-user authorisation** | Any authenticated user can run any tool, edit any workflow, and read **or delete** any artifact. Ownership columns exist (`userId` on jobs, workflows, runs); nothing filters on them. The Files view shows the owner it derives from the producing job, but does not scope on it. |
| **Tool sandboxing** | Tools run in the worker process with its full privileges. A malicious tool package is a compromised lab. |
| **Network egress control** | A tool can reach anything the worker can reach, including your LAN. |
| **Filesystem isolation** | A tool can read and write anything the worker user can, not only its temp workspace. |
| **Rate limiting** | No limits on job submission or API calls. |
| **An actor-attributed audit trail** | Artifact deletion and rename record who acted, but only inside a `JobEvent` message. Nothing else records an actor, and nothing can be filtered by one. |
| **Per-credential authorisation** | Secrets are encrypted at rest and never returned ([credentials.md](credentials.md)), but any authenticated operator can use any credential. There is no per-tool scoping. |

## Do not run untrusted code

The single most important line here. The lab has **no sandbox**. Do not:

- add a tool that executes user-supplied code or shell commands;
- add a tool that runs an LLM's generated code;
- mount the host Docker socket into the worker — that is equivalent to root on
  the host;
- expose the API to the internet.

Those are exactly the capabilities the deferred roadmap (code sandbox, Docker
deploy) will need, and each requires a real isolation story — a gVisor or
Firecracker sandbox, a dedicated unprivileged Docker daemon, network policy, a
filesystem jail — before it is built. The architecture leaves room for it: a
Docker runtime is an implementation of `execute`, so isolation can be added
without the workflow engine learning about containers. But it does not exist
today.

## Credentials

Stored encrypted and referenced by id — see [credentials.md](credentials.md).

```ts
inputSchema: z.object({ apiKey: credential('groq') }),

async execute(input, ctx) {
  const { apiKey } = await ctx.credentials.get(input.apiKey, 'groq');
}
```

Rules that held before the vault existed and still hold:

- **Never put a secret in a tool's input schema.** It would be stored in the job
  row, in the node run's resolved input, in the saved workflow graph, and
  returned by the API.
- **Never return a secret in output.** Outputs flow into bindings, artifacts and
  logs.
- **Never commit `.env`.** It is gitignored; `.env.example` carries the shape
  only.
- **Prefer a reference to a copy.** A workflow names a credential; it never
  embeds one. This is now enforced rather than advised — a graph stores an id,
  and `validateGraph` refuses a credential supplied by a binding.

## Multi-user, when it comes

The domain model already separates `User`, `Workflow`, `WorkflowVersion`,
`WorkflowRun`, `NodeRun`, `Job`, `ResourceLease` and `ApiKey`, and ownership
columns are populated. What is missing is enforcement: scoping every query by
owner, and a permission model for tools.

Deliberately not built now — but nothing is hardcoded around a single global user
either, so adding it is a filtering pass rather than a schema rewrite.

## Reporting

This is a personal lab. If you fork it into something with real users, start by
closing the "not enforced" table above.
