# Files and artifacts

An artifact is a file the lab holds. Almost all of them are files a job
produced; the rest are files an operator uploaded. Every byte in storage is
traceable to the job that wrote it **or to the person who uploaded it**, and
that is what makes ownership, history and cleanup answerable without a second
bookkeeping system.

The distinction is a column, not an inference:

| `source` | `jobId` | Object key | Where it comes from |
|---|---|---|---|
| `JOB` | the job | `artifacts/<jobId>/<artifactId>/<name>` | `ctx.saveArtifact` in a tool |
| `UPLOAD` | null | `uploads/<artifactId>/<name>` | `POST /artifacts/upload` |

An upload has no job and never acquires one. Why the invariant was changed
rather than faked with a synthetic job is
[ADR 0020](adr/0020-an-uploaded-file-is-an-artifact-without-a-job.md).

Bytes live in object storage; the row that describes them lives in Postgres.
Neither is complete alone, and the two can drift — most of this page is about
the seam between them. Where the bytes actually go, and how the two are kept
honest, is `docs/storage.md`.

`packages/storage/` · `apps/api/src/artifacts/` ·
`apps/dashboard/src/components/files/`

## The path a file takes

```
tool code                        ctx.saveArtifact(buffer, options)
operator                         POST /artifacts/upload (multipart)
      │
      ▼
writeArtifact                    @homelab/storage — the one two-phase write
      │
      ▼
artifact row (PENDING)           source, kind, filename, storageKey, backend, bucket
      │
      ▼
StorageAdapter.write             artifacts/<jobId>/<artifactId>/<sanitised name>
                                 uploads/<artifactId>/<sanitised name>
      │
      ▼
artifact row (READY)             bytes and checksum, as the store reports them
      │  GET /artifacts
      ▼
Files page  ──────────┬──────────────────┬────────────────────┐
                      ▼                  ▼                    ▼
                  FileGrid          FilePreview          FileDetails
                                (browser viewers)     (metadata, refresh)
                                         │
                                         ▼
                        GET /artifacts/:id/content  (Range, ETag)
```

Both writers — `ctx.saveArtifact` in the worker and `POST /artifacts/upload` in
the API — go through one function, `writeArtifact` in `packages/storage`. The
reconciler's four states below are a contract about write *ordering*, and two
implementations of it would agree only until one of them changed.

The write half is not transactional. `writeArtifact` writes the file and then
inserts the row, so a crash between the two leaves a file with no row. The
reverse — a row with no file — happens when storage is cleared without the
database. Both are visible rather than hidden: see **Drift** below.

## Kinds and previews

Two classifications, deliberately separate.

**`ArtifactKind`** is coarse and chosen by the tool at write time. It decides
one thing only: which directory the bytes land in.

| Kind | Directory |
|---|---|
| `IMAGE` | `images/` |
| `VIDEO` | `videos/` |
| `AUDIO` | `audio/` |
| `TEXT` | `text/` |
| `JSON` | `json/` |
| `OTHER` | `other/` |

**`previewKindFor(mimeType, filename)`** is finer and decides how the dashboard
shows the file. It lives in `packages/shared/src/artifact.ts` so the contract,
the API and the UI cannot disagree about it.

| Preview kind | Viewer | Notes |
|---|---|---|
| `image` | `<img>` | zoom steps, pan, fullscreen |
| `video` | `<video controls>` | seeking works off `Range` |
| `audio` | `<audio controls>` | duration from `loadedmetadata` |
| `pdf` | `<object>` over a blob URL | pagination and zoom from the browser's viewer |
| `text` | `<pre>` with a line gutter | capped at 256 KB, then a truncation banner |
| `none` | metadata card | archives, office documents, anything unrecognised |

The MIME type decides where it says something useful; the extension is the
fallback, because tools frequently write `application/octet-stream` and a `.log`
should still be readable.

**A `.docx` and a `.zip` are both `OTHER` on disk and both `none` to preview.**
Rendering them would mean a parser per format. The honest answer for a file the
browser cannot open is its metadata and a download button.

### Why no PDF library and no syntax highlighter

Both were considered and rejected. `pdf.js` and Shiki together would outweigh
the rest of the dashboard's client bundle, and each needs an exactly pinned
version plus a `minimumReleaseAgeExclude` entry to get past pnpm's release-age
gate. The browser's own PDF viewer already does pagination, zoom, search and
text selection; a `<pre>` with line numbers is a truthful view of a log file.

If highlighting becomes genuinely necessary, the attachment point is the `text`
branch of `FilePreview` — one component, one kind, no other file changes.

## Uploads and the asset picker

`POST /artifacts/upload` is the one way bytes enter storage without a job. It
takes `multipart/form-data` with a single file part and answers with an
`ArtifactDto`.

Multipart is parsed on that route alone, with busboy, in
`apps/api/src/artifacts/upload.ts`. `main.ts` attaches `express.json` and
`express.urlencoded` by hand — around Better Auth, which needs the raw request
stream — and a global multer would have to be threaded through that
arrangement to serve one endpoint. The part's stream goes straight into
`writeArtifact`, so a gigabyte upload is never a gigabyte of API heap.

Three things the route decides that a job's tool would have decided for itself:

| Decision | Rule |
|---|---|
| MIME type | The browser's, unless it said `application/octet-stream` — then the extension. Recording `octet-stream` would make the file permanently unpreviewable, because the content route serves the stored type. |
| `ArtifactKind` | `artifactKindFor(mimeType, filename)` in `packages/shared`, the same MIME-then-extension rule `previewKindFor` uses. |
| Size | `ARTIFACT_MAX_BYTES`, shared with the worker's ceiling. busboy *truncates* at a limit rather than erroring, so the `limit` event is watched and the stream destroyed — otherwise an oversized file is stored silently truncated. |

### The picker

A tool field declared with `fileReference({ kinds: ['IMAGE'] })` renders as the
asset picker (`apps/dashboard/src/components/fields/asset-picker.tsx`) in both
the node inspector and the manual run form. Clicking it opens the library
first, not the browser's file dialog: the common case is a file the lab already
holds. Uploading is one button *inside* that dialog, so choosing and uploading
are one flow — the new file is selected automatically once it lands.

What is stored in the graph is a file reference, the same shape every tool's
file output already carries:

```json
{ "type": "file", "artifactId": "…", "filename": "still.png",
  "mimeType": "image/png", "size": 20481, "previewable": true }
```

So a field an operator filled and a field bound to an upstream node hold the
same thing, and the tool cannot tell them apart. `artifactIdOf` in
`@homelab/tool-sdk` reads it, along with the two older spellings that are
already in saved graphs.

## The content route

`GET /artifacts/:id/content` is the only way bytes leave the process. It is
authenticated like every other route, and it is not a static mount — see
[ADR 0009](adr/0009-artifact-bytes-stay-behind-the-api.md).

| Header | Value | Why |
|---|---|---|
| `Accept-Ranges` | `bytes` | always, so a client knows seeking is possible |
| `Content-Range` | on a `206`, or `bytes */<size>` on a `416` |  |
| `Content-Type` | the stored type inline; **`application/octet-stream` on `?download=1`** | a download must never be a type the browser will execute |
| `X-Content-Type-Options` | `nosniff` | always, on both paths |
| `Content-Security-Policy` | `default-src 'none'; sandbox` | inline only — an artifact rendered in place is untrusted content on a trusted origin |
| `Content-Disposition` | RFC 5987: quote-escaped `filename` plus `filename*=UTF-8''…` | a non-ASCII name survives, and a quote cannot end the header early |
| `ETag` | `"<id>-<size>-<mtime>"` | includes the mtime, because a tool reusing a filename within a job overwrites in place |
| `Cache-Control` | `private, max-age=31536000, immutable` | a grid of thumbnails costs one fetch each, once |

`If-None-Match` is honoured with a `304`. `HEAD` returns the same headers
without the bytes.

**The size comes from the store, never from the row.** `Artifact.bytes` can
drift; a wrong `Content-Length` breaks a download, where a wrong number in the
UI is merely wrong.

A single range is served as a `206`. A multi-range request is answered as a
full `200` — legal, and it avoids a `multipart/byteranges` encoder for a case no
browser actually needs.

## Actions

| Action | Route | What it does |
|---|---|---|
| Download | `GET :id/content?download=1` | fetched to a blob first, so a 404 is an error and not a file named after what you wanted |
| Rename | `PATCH :id` | **display name only** — `storageKey` is never touched |
| Delete | `DELETE :id` | mark `DELETING`, then the bytes, then the row, then the audit line |
| Bulk delete | `POST /artifacts/bulk-delete` | one result per id; the batch never fails wholesale |
| Refresh | `POST :id/refresh` | re-`stat`s the object and reconciles the recorded size |

**A rename cannot move bytes.** The new name goes through the same
`sanitizeFilename` the write path uses and updates one column. That is what
keeps rename from becoming a way to address something else in the store, and
what stops it invalidating a reference a finished job still holds.

**Delete marks the row `DELETING` first.** An object store write cannot join a
database transaction, so the three steps cannot be atomic — but the mark makes
them recoverable: a crash midway leaves a state the reconciler finishes, rather
than a row pointing at nothing that the dashboard could never clear. See
`docs/storage.md`.

### Deleting the job keeps the file

Clearing job or run history never deletes bytes. `Artifact.jobId` is
`onDelete: Cascade`, so a job delete would take the artifact *rows* with it and
leave the objects in the store referenced by nothing — invisible on this page,
unreachable by any bulk delete, and never looked at by the reconciler, because
every one of those reads a row. The space would simply be gone.

So the artifacts are **detached** first, in the same transaction:
`artifact.updateMany({ where: { jobId: { in: ids } }, data: { jobId: null } })`.
`jobId` is already nullable, and a detached artifact keeps its `storageKey`,
its kind and its preview. It shows up here with no job to link back to, and
`POST /artifacts/bulk-delete` removes it properly when you want the space.

That is what "delete the jobs, not the files" has to mean if it is not to leak.
The one helper lives in `apps/api/src/common/job-deletion.ts`, and both the job
and the run deletion paths call it — two implementations of an ordering
contract would not stay in step.

### Audit

Deletion and rename write a `WARN`-level `JobEvent` on the owning job, so they
appear in the existing log viewer with no second trail to build:

```
WARN  Artifact "out.png" (18 KB) deleted by ops@example.com (api-key)
WARN  Artifact renamed from "scratch.bin" to "report.bin" by ops@example.com (session)
```

`JobEvent` has no actor column, so **the actor is part of the message text and
nothing can query by it**. A trail you can filter by user needs a model of its
own; see [security.md](security.md).

## Drift

The row and the file are separate things, so they can disagree. Both cases are
surfaced rather than hidden.

| Case | What happens |
|---|---|
| Row exists, file gone | `GET :id` returns `missing: true`; the details panel says so; the content route `404`s with "recorded but its file is missing"; delete still works |
| Recorded size ≠ file size | Serving uses the file; `Refresh` corrects the column and logs a warning |
| File exists, no row | Invisible to the platform. There is no reconciliation sweep — see below |

## Listing

`GET /artifacts` uses the same cursor envelope as jobs, runs and logs:
`take + 1`, an opaque `id` cursor, `{ artifacts, nextCursor }`. It filters by
kind, tool and job, searches filenames case-insensitively, and sorts by date,
size or name.

The order is `(sort field, id)` rather than the sort field alone, so a cursor
cannot land between two rows sharing a `createdAt` — a caveat the jobs, runs and
logs endpoints still carry.

**No response ever contains `storageKey`.** One mapper,
`apps/api/src/artifacts/artifact.mapper.ts`, is the only place an artifact
becomes a response, and it drops the key. Putting the key in a JSON body would
hand a caller the exact string the storage adapter's traversal check exists to
protect.

## Deliberately not done

- **No uploads.** Every artifact belongs to a job (`jobId` is non-nullable).
  Supporting drag-and-drop means a nullable owner, a `source` discriminator, and
  a multipart endpoint with its own size and type limits.
- **No per-user authorisation.** Any authenticated user can read and delete any
  artifact, consistent with jobs, workflows and runs. See
  [security.md](security.md).
- **No download counting.** It would mean a write on every `GET`, including
  every thumbnail in the grid.
- **No orphan collection.** Nothing sweeps files whose rows are gone. `Refresh`
  answers the opposite question — a row whose file is gone — one artifact at a
  time.
- **`bytes` is an `Int`**, so a file over about 2.1 GB shows the wrong size in
  the UI. Serving is unaffected, because the content route stats the file.

## Verifying it

With the lab running:

```bash
ID=$(curl -s -H "Authorization: Bearer $HOMELAB_API_KEY" \
  'localhost:3001/artifacts?take=1' | jq -r '.artifacts[0].id')

# Headers: Accept-Ranges, ETag, nosniff, sandbox CSP.
curl -sI -H "Authorization: Bearer $HOMELAB_API_KEY" \
  "localhost:3001/artifacts/$ID/content"

# 206, and exactly ten bytes.
curl -s -r 0-9 -H "Authorization: Bearer $HOMELAB_API_KEY" \
  "localhost:3001/artifacts/$ID/content" | wc -c

# 400, not 500: the id never reaches the database.
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $HOMELAB_API_KEY" \
  'localhost:3001/artifacts/..%2F..%2Fetc%2Fpasswd'
```

If the second command returns 390 instead of 10, `Range` is being ignored and
every video seek is refetching the whole file.

## Posters and finals

A video artifact has a poster frame at `GET /artifacts/:id/poster`, made on
first request (ffmpeg, one second in, 480 px wide) and kept beside the file
as `<storageKey>.poster.jpg` — under the same job prefix, so deleting the
job's objects takes it too. The Files page shows it in place of the glyph;
a poster that cannot be made answers 404 and the glyph stands in.

A run's **deliverables** — the artifacts its review gate or publisher was
handed: the gate's own file bindings plus what the nodes directly upstream
of it produced — carry `metadata.final = true` and `metadata.finalOf`
(run, workflow, node). The Files page's **Final** tab lists only those, and
the same ids are stored on the approval request as `attachments`, so the
Approvals page plays the video being approved. `pnpm finals:backfill`
marks the runs from before this existed.
