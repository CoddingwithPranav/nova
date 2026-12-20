# Storage

Artifact bytes live in object storage. The application never talks to MinIO — it
talks to a `StorageAdapter`, and configuration decides what is behind it.

```
Tool  ──ctx.saveArtifact(data, options)
  │
Worker  ──two-phase write──▶  Postgres   (Artifact row: PENDING → READY)
  │
StorageAdapter                            ← all the application ever sees
  │
S3StorageAdapter  │  LocalDiskStorageAdapter
  │
MinIO / S3 / R2 / B2 / Garage / SeaweedFS
  │
GET /artifacts/:id/content  ──Range, ETag, nosniff, streamed──▶  Dashboard
```

Nothing above `StorageAdapter` knows which store is running. That is the point,
and `docs/adr/0010` is the argument for it.

## Configuration

```bash
STORAGE_PROVIDER=s3            # or `local`

S3_ENDPOINT=http://localhost:9100   # omit entirely for real AWS
S3_REGION=us-east-1
S3_BUCKET=homelab-artifacts
S3_ACCESS_KEY_ID=homelab-app
S3_SECRET_ACCESS_KEY=…
S3_FORCE_PATH_STYLE=true       # MinIO, Garage, SeaweedFS. false for AWS and R2.
```

The variables are named for the **S3 protocol, not for MinIO**. Moving to
another provider changes these values and nothing else — there is no
`MINIO_ENDPOINT` in the application to rename, and no provider-specific code
outside `packages/storage/src/s3.ts`.

`STORAGE_PROVIDER=local` keeps everything on disk under `STORAGE_ROOT`. It is a
supported mode, not a deprecated one: a lab that does not want a MinIO container
does not need one.

**`MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD` are administrative credentials** for
the console at http://localhost:9101. The application never receives them — see
Security below.

## Object keys

```
artifacts/{jobId}/{artifactId}/{filename}
artifacts/cmta9q5i20001kkm6gpiyo1zo/5y4b6g2z2p5p5y0f1c1r6o6g/echo.txt
```

- **The id segment carries uniqueness.** It is minted before the write, so two
  artifacts of one job may share a filename, and a retried job cannot overwrite
  its own first attempt. The old `{kind}/{jobId}/{filename}` layout did exactly
  that, silently.
- **The job segment groups** a job's outputs under one prefix.
- **The filename is decorative.** It makes a bucket listing readable and is
  sanitised to `[A-Za-z0-9._-]`. `Artifact.filename` is the authority, which is
  why renaming an artifact does not move an object.
- **No key reaches a client.** The API is addressed by artifact id; `storageKey`
  never appears in a response body.

## What lives where

| | |
|---|---|
| **Object storage** | The bytes. Content type, a little metadata (`jobId`, `artifactId`), and the version history. |
| **Database** | Everything the application queries on: id, filename, kind, MIME type, size, owning job, timestamps, and where the bytes are (`backend`, `bucket`, `storageKey`, `checksum`). |

The split is decided by one question: *does the application filter, sort or join
on it?* The Files view sorts by size and searches by filename, so both are
columns. Nobody queries "artifacts whose content type header is X" independently
of the row, so nothing is read back out of object metadata at runtime.

The database never holds file content.

## Failure handling

An object store write cannot join a database transaction. The write is therefore
recoverable rather than atomic:

```
1. mint artifactId, build the object key
2. INSERT Artifact { status: PENDING }
3. upload the bytes
4. UPDATE Artifact { status: READY, bytes, checksum }
```

| What failed | What is left | How it settles |
|---|---|---|
| The insert | Nothing | The tool sees the error |
| The upload | `PENDING` row, no object | Reconciler drops the row |
| The promotion | `PENDING` row **and** object | Reconciler promotes it |
| Delete, midway | `DELETING` row | Reconciler finishes it |
| The job, after a successful write | `READY` row and object | Kept, deliberately — partial output is usually the thing you want to look at |

`ArtifactReconciler` sweeps every 60s for rows stuck in `PENDING` or `DELETING`
for more than 15 minutes and resolves each by asking the store. The grace period
has to outlast the slowest legitimate upload, or it would delete rows for
artifacts still being written.

Only `READY` rows appear in the Files view, so a half-written artifact is never
offered as a download that is guaranteed to fail.

**Orphaned objects are not collected.** The row is always written first, so an
object without a row cannot come from this path. A bucket-wide LIST on every
sweep is not worth paying to catch a case the ordering prevents.

## Temporary files

Three tiers, and only one of them is object storage:

| | | |
|---|---|---|
| **Temporary workspace** | An OS temp directory | Intermediate data — a video's frames, a model's scratch space. The tool creates it and the tool removes it. Never goes to object storage. |
| **Permanent artifact** | Object storage, via `ctx.saveArtifact` | Anything a person should be able to open later. |
| **Local mode** | `STORAGE_ROOT` | The same permanent artifacts, when `STORAGE_PROVIDER=local`. |

The rule: **round-trip intermediate data through the filesystem, not the
bucket.** A tool that uploads each frame and downloads it again has turned a
local operation into a network one for no benefit.

The rule's other half: a permanent output must never be left only in a temp
directory. If it is worth keeping, it goes through `ctx.saveArtifact` before
`execute` returns — a container restart takes everything else with it.

## Producing a file from a tool

There is nothing to know about MinIO, buckets, keys or credentials:

```ts
const stored = await ctx.saveArtifact(buffer, {
  filename: 'result.png',
  kind: 'IMAGE',
  mimeType: 'image/png',
  metadata: { seed: input.seed },
});

return { artifactId: stored.id };
```

`data` may be a `Buffer` or a `Readable`. Use a stream for anything large — it is
uploaded in parts and never held in memory whole.

**Return `stored.id`, not a path.** The id is what `GET /artifacts/:id` takes,
and it stays valid across a change of backend. A storage key does not.

## Docker

MinIO runs on a **named volume**, `minio-data` — never a bind mount into the
repository.

```bash
docker compose -f docker/compose.dev.yml down     # containers go, data stays
docker compose -f docker/compose.dev.yml up -d    # data is still there
```

**`docker compose down` does not delete artifacts.** It removes containers and
the network and leaves named volumes alone. Verified: after a full `down` and
`up`, with the container recreated from scratch, the objects were still there.

**`docker compose down -v` deletes them permanently.** The `-v` removes named
volumes, which is every artifact the lab has ever produced. There is no
confirmation prompt and no undo. It is the one command in this document that
destroys data.

Development publishes 9100 (S3) and 9101 (console), because `pnpm dev` runs the
apps on the host. **Production publishes neither** — `api` and `worker` reach
MinIO at `http://minio:9000` on the compose network, so the object store is not
on the LAN at all.

## Security

**The application is not an administrator.** `pnpm tools:init` and the
`minio-init` service create a user scoped to one bucket:

```
s3:ListBucket, s3:GetBucketLocation, s3:ListBucketMultipartUploads   on the bucket
s3:GetObject, s3:PutObject, s3:DeleteObject,
s3:AbortMultipartUpload, s3:ListMultipartUploadParts                 on its objects
```

That user cannot create a bucket, delete a bucket, change server configuration
or mint another user. Root credentials exist only for the console.

**The browser never receives storage credentials.** Bytes are served by
`GET /artifacts/:id/content` behind the same `AuthGuard` as every other route
(`docs/adr/0009`). There are no presigned URLs, and the dashboard has no storage
configuration compiled into it — `NEXT_PUBLIC_API_URL` is the only endpoint it
knows.

**An artifact is untrusted content.** A tool can write `text/html` or
`image/svg+xml`. Serving those inline on the origin that holds the session
cookie would be a stored XSS, which is why the content route always sends
`X-Content-Type-Options: nosniff`, sends `Content-Security-Policy: default-src
'none'; sandbox` on inline responses, and forces `application/octet-stream` on
`?download=1`.

**Keys are validated, not trusted.** `assertSafeKey` rejects `..` segments,
absolute keys, empty segments and null bytes before any adapter acts on them.
S3 has no path traversal in the filesystem sense, but a key containing `..`
means something upstream built it wrong, and the local adapter — where traversal
is real — must refuse exactly the same inputs.

Everything in `docs/security.md` still applies, including what is *not*
enforced: **any authenticated user can read or delete any artifact.**

## Backup and recovery

**A Docker volume is not a backup.** It is one disk on one machine, and it dies
with that machine or with a mistyped `down -v`.

A backup of this system is two things taken together:

```
object storage   the bytes
database         the rows that say what the bytes are
```

Either one alone is useless. Rows without objects are a Files view of broken
downloads; objects without rows are a bucket of unidentifiable keys.

```bash
# Objects — incremental, and safe to re-run.
mc mirror --overwrite --remove homelab/homelab-artifacts /backup/artifacts

# Rows — same run, so the two agree.
docker exec homelab-dev-postgres-1 pg_dump -U homelab homelab | gzip > /backup/homelab.sql.gz
```

Recovery is the reverse, database first:

1. Restore Postgres, then `pnpm db:migrate` to bring the schema forward.
2. `mc mirror /backup/artifacts homelab/homelab-artifacts`.
3. Re-run `pnpm tools:init` to recreate the bucket policy and application user —
   these are **not** in either backup.
4. Spot-check: pick a row, `GET /artifacts/:id/content`, confirm the bytes.

**Still manual infrastructure**, and deliberately so — this is a home lab, not a
platform team:

- Nothing schedules the two commands above. A cron entry is yours to write.
- `/backup` should not be the same disk. Off-machine is better.
- `.env` holds the credentials and is in no backup here. Losing it does not lose
  the data, but it does lose access to it until the values are recreated.
- Bucket replication and site replication are MinIO's answer for continuous
  copies. Neither is configured; `mc mirror` on a timer is the proportionate
  version for one machine.

## Migrating from local disk

```bash
pnpm storage:migrate --dry-run     # report only, changes nothing
pnpm storage:migrate               # copy and repoint
pnpm storage:migrate --prune-source  # only after you have confirmed the above
```

The script is **idempotent** — it checks the target before writing and can be
re-run or interrupted freely; **verifying** — it reads the object back and
compares size, and compares checksums where the store returns a comparable one,
before repointing the row; and **non-destructive** — the source file is never
touched except by an explicit `--prune-source`, which only considers rows it can
still confirm on the new backend.

A row whose source file is already missing is reported and skipped. Deleting
rows is not the migration's business.

## Verifying

```bash
# Range support — the number must be 4, not the whole file.
curl -s -b jar.txt -H 'Range: bytes=0-3' \
  -D - http://localhost:3001/artifacts/$ID/content -o /dev/null | grep -i content-length
```

If that returns the full size, `Range` is being ignored and every video seek is
refetching the whole file.

```bash
# Adapter conformance against a real store, not just the local adapter.
S3_TEST_ENDPOINT=http://localhost:9100 \
S3_TEST_BUCKET=homelab-artifacts-test \
S3_TEST_ACCESS_KEY_ID=homelab \
S3_TEST_SECRET_ACCESS_KEY=homelab-dev-secret \
  pnpm --filter @homelab/storage test
```

Without `S3_TEST_ENDPOINT` those cases skip, so `pnpm turbo test` stays green
without Docker. Create the test bucket first; the suite does not.

## Deliberately not done

- **Presigned URLs.** No authorisation decision worth signing (`docs/adr/0009`),
  and MinIO is not browser-reachable in production anyway.
- **Object locking / WORM.** No retention requirement, and it would make
  artifacts undeletable.
- **Lifecycle expiry of live artifacts.** Nothing distinguishes a temporary
  artifact from a permanent one, and a rule that guesses wrong destroys data.
- **Orphaned-object collection.** See Failure handling.
- **Thumbnails.** A separate feature; `metadata` is where it would attach.
- **Per-user authorisation.** Unchanged from `docs/security.md`.
- **Upload endpoints.** There are still none. Artifacts come only from tools.

## Streaming a large artifact

`ctx.saveArtifact` accepts a `Readable` as well as a `Buffer`:

```ts
const response = await fetch(input.url);
await ctx.saveArtifact(Readable.fromWeb(response.body), {
  filename: 'download.bin',
  kind: 'OTHER',
  mimeType: 'application/octet-stream',
  maxBytes: 200 * 1024 * 1024,
});
```

A stream is written straight through to the object store and is never collected
in the worker's heap, which is what lets a screenshot, a rendered PDF or a
binary HTTP response be larger than the process is willing to hold. The size is
read back from what actually landed, so a truncated transfer is recorded as what
it was rather than what it claimed.

### The size ceiling

A stream declares no length, so without a limit a tool pointed at a runaway
response would fill the bucket and stop only when the disk did. `maxBytes`
bounds one write; `ARTIFACT_MAX_BYTES` (default 1 GiB) bounds every write that
does not set its own.

The count happens **in the pipeline**, not as a `Content-Length` check before
it: a chunked response declares no length at all, and a broken or hostile
upstream can declare one length and send another. Exceeding the limit destroys
the transfer mid-flight and fails the job permanently — a file that was too big
will be too big on a retry, so retrying would only move the same bytes again.

The partial write leaves a `PENDING` row and a partial object, which is exactly
the state the two-phase write already knows how to settle. The guard needs no
cleanup path of its own.

## Beyond read and write

The adapter also answers `list`, `copy` and `move`:

```ts
const page = await storage.list(jobPrefixOf(jobId), { limit: 100 });
await storage.copy(sourceKey, targetKey);   // server-side; bytes never enter this process
await storage.move(sourceKey, targetKey);   // copy, then delete the source
```

`move` is deliberately copy-then-delete even on the local filesystem, where a
`rename` would be atomic. The interface's contract has to be the one *every*
backend can keep, and no object store offers an atomic rename — so a local
adapter behaving better than S3 would let a caller depend on something that
breaks the moment the backend changes. A crash between the two steps leaves both
keys, which is the recoverable direction; the other order can lose the only copy.

There is still **no `getSignedUrl`**, deliberately
([ADR 0010](adr/0010-object-storage-behind-the-s3-api.md)).

All three are in `adapter.conformance.test.ts`, which is what keeps the
implementations interchangeable — an adapter that cannot pass it is not a valid
backend.

## Tiers: the hot store and the Google Drive archive

Every artifact row carries `backend` and `bucket`, and since 2026-09-18 those
columns pick the adapter that holds its bytes. `StorageResolver`
(`packages/storage/src/resolver.ts`) is the one mapping; the API's four
artifact services share one instance (`storage-resolver.provider.ts`). Every
write goes to the **hot tier** — the configured `STORAGE_PROVIDER`; every
read, stat and delete goes by the row. A tier nothing registered throws
rather than guessing, because a guess reads the wrong store and 404s
somewhere far from the cause. Rows written before the column had a value
carry `''` and read as hot.

**Google Drive is an archive tier, never the hot store.** About two requests a
second per user, 750 GB of upload a day, no presigned URLs, a listing that is
a search: unfit for the live path, very good at holding five terabytes of
finished video cheaply. `DriveStorageAdapter` drives the REST API with plain
`fetch` — no SDK — every object a flat file in one lab folder with its exact
key in an `appProperties` entry. Connected as a `google-drive` credential
with `drive.file` scope, so the lab sees only what it created.

`ArchiveService` runs every ten minutes. Qualifying rows — READY, hot, older
than Settings → Storage → *archive after* (7 days; 0 off), and either `kept`
or a published post's video or thumbnail — move one at a time, **copy →
verify (Drive's MD5 against a fresh MD5 of the hot object) → re-point the row
→ delete the hot copy**, in that order and never another. A crash anywhere
leaves the hot copy authoritative. Never an intermediate, never an upload.

Two guards in the worker: `ctx.storage.open` refuses an archived row with a
sentence naming where it went (the worker holds one adapter and no Drive
credential, on purpose); `ctx.shareArtifact` never mints a link to one —
Instagram's fetcher gets one shot through the tunnel, and Drive's pace is
how a Reel fails for a reason nobody can see.

## Settings → Storage → Clean up

Preview, then delete, the two-step every filter-shaped delete uses. Four
categories, each its own switch (`packages/shared/src/purge.ts` says what
each means). Never touched: a `kept` file, the final of a live post, an
upload, anything under a running run. An orphaned object is deleted only if
neither it nor the artifact it is the *poster* of has a row — a poster is
`<key>.poster.jpg` with no row of its own, and without that rule every live
poster would go on the first click.

## Two things retention taught, 2026-09-18

A **trending-music preview is `kept`**, not an intermediate: run inside a
workflow it was neither the run's final nor a publisher's input, so
retention deleted every one and the Overview card played 404s as "Format
error". And **every MP4 the lab writes is `+faststart`** (`withFaststart` in
`tools/media/src/args.ts`): ffmpeg puts the index at the end by default,
Chrome seeks for it, Safari and the phone players show a dead control until
the whole file is down.
