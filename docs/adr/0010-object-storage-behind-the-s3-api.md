# 10. Object storage, addressed through the S3 API

Status: accepted

Supersedes nothing. Extends `0009-artifact-bytes-stay-behind-the-api`, whose
serving decision is unchanged.

## Context

Artifact bytes lived on the local filesystem under `STORAGE_ROOT`, which
defaulted to `./storage` — a directory inside the repository, bind-mounted into
both the `api` and `worker` containers. That worked, and it has three problems.

**User data accumulated in the working tree.** The bytes were gitignored, so
nothing was ever committed, but a checkout still filled up with files the
project does not own.

**Two containers had to share a host path** to see the same file, which is the
kind of coupling that stops being free the moment the worker moves.

**The row and the file could disagree, silently.** There was no checksum, no
record of which store held what, and a write that failed halfway left bytes
nothing referenced.

`0009` had already named the way out: "an S3 or MinIO adapter replaces `read`,
`stat` and `delete` without any of this route changing."

## Decision

Bytes move to S3-compatible object storage, MinIO first, behind the
`StorageAdapter` interface that already existed.

### The adapter speaks the S3 API, not MinIO

This is the load-bearing choice, and it is worth being explicit about why.

`minio/minio` was **archived in February 2026**. Its last release is
`RELEASE.2025-10-15`, its last published container image is
`RELEASE.2025-09-07`, and the company moved to the commercial AIStor product.
MinIO still runs, and for a single-operator LAN lab it is a perfectly good
object store — but it will not get fixes, and the day it has to be replaced is
a question of when.

Using the `minio` npm SDK would have made that day expensive. Using
`@aws-sdk/client-s3` makes it a change to `.env`: AWS S3, Cloudflare R2,
Backblaze B2, Garage, SeaweedFS and RustFS all answer the same six calls the
adapter makes. The protocol is the portable thing; the vendor is not.

The cost is a heavier dependency than the MinIO client, and a handful of
S3-isms — `forcePathStyle`, quoted ETags, the 1000-key batch limit on
`DeleteObjects` — which are confined to `S3StorageAdapter`.

### The adapters live outside `tool-sdk`

`packages/tool-sdk` keeps the `StorageAdapter` interface; `packages/storage`
holds the implementations. Every package under `tools/` depends on `tool-sdk`,
and none of them should acquire an object-storage SDK to satisfy a type. A tool
sees the interface and nothing else.

### Keys are `artifacts/{jobId}/{artifactId}/{filename}`

The id segment is generated before the write, which is what makes the key
collision-free. The previous layout — `{kind}/{jobId}/{filename}` — gave two
artifacts of one job the same key, so a retried job silently overwrote its own
first attempt. The job segment groups a job's outputs under one prefix. The
filename is decorative: it makes a bucket listing readable, and `Artifact.filename`
remains the authority, which is why renaming does not move an object.

### The write is two-phase

An object store write cannot join a database transaction, and no amount of
wrapping will make it. So the write is made recoverable instead of atomic: the
row is created `PENDING`, the bytes go up, the row is promoted to `READY`. A
crash at any point leaves a state a background reconciler can settle by asking
the store what is actually there.

The reconciler does not sweep the bucket for objects that have no row. The row
is always written first, so that case cannot arise from this path, and a full
LIST on every tick is real cost to catch something the ordering prevents.

### Versioning on, object locking off

Versioning is enabled: a mistaken delete leaves the previous version
recoverable, which is worth having for data a tool spent GPU minutes producing.
MinIO stores whole copies rather than deltas, so a lifecycle rule expires
noncurrent versions after 30 days and expires delete markers. **No rule expires
a current version** — nothing in this system deletes a live artifact on a timer.

Object locking is not enabled. It requires versioning and exists for regulatory
retention; here it would only make artifacts undeletable, which is the opposite
of what the Files view is for.

### Still no signed URLs

`0009` rejected them because every authenticated user can already read every
artifact, so a signature would attest to nothing the session cookie does not.
That argument is unchanged, and object storage adds a second one: MinIO is on
the internal compose network with no published port, so a browser could not
follow a presigned URL even if one were issued.

The `StorageAdapter` has no `getSignedUrl`, deliberately. When per-user
authorisation arrives, the extension point is the same one `0009` named — a
`where` clause on one service — and a signing method can be added then, to a
problem that will actually exist.

## Consequences

**The backend is a configuration value.** `STORAGE_PROVIDER=local` and
`STORAGE_PROVIDER=s3` are both supported, and the S3 variables are named for the
protocol rather than for MinIO, so nothing has to be renamed to point at R2.

**Every store must satisfy the same tests.** `adapter.conformance.test.ts` runs
one set of cases against every implementation. A backend that cannot pass it is
not a valid backend — that, rather than the interface alone, is what keeps the
implementations interchangeable.

**Serving is unchanged.** `GET /artifacts/:id/content` keeps its `Range`, `ETag`,
`nosniff` and sandbox-CSP behaviour, and the dashboard did not change at all. It
does one lookup per request now rather than two, which mattered less against a
local disk than it does against a network store.

**The API still carries file transfer**, as `0009` accepted. Verified: a 200 MB
download moves through the process with no measurable heap growth, because the
object stream is piped to the response and never buffered.

**Artifact rows now say where their bytes are.** `backend`, `bucket` and
`checksum` are what let migrated and unmigrated rows coexist, and what make a
migration verifiable rather than hopeful.
