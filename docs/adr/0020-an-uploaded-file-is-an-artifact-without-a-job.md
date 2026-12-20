# 20. An uploaded file is an artifact without a job

Status: accepted

## Context

`docs/artifacts.md` used to open with a flat statement:

> There is no upload endpoint and no file that arrives any other way — every
> byte in storage is traceable to the job that wrote it, and that is what makes
> ownership, history and cleanup answerable without a second bookkeeping system.

The schema enforced it. `Artifact.jobId` was `String`, non-null, with
`onDelete: Cascade`, and the only writer was `ctx.saveArtifact` inside the
worker, which always had a job id to hand.

That was a good rule while every file was something the lab produced. It stopped
being one the moment a node needed a file the lab had *not* produced.

The image-to-video nodes are the case. Animating a still means having a still,
and the still is very often a photograph on the operator's laptop — not the
output of some earlier run. Under the old rule the only way to get one into
storage was to run a workflow that fetched it from somewhere the lab could
reach, which is a strange thing to ask of someone holding the file.

Three ways out were considered.

**Reject uploads.** Keeps the invariant perfectly and makes the feature
impossible. The nodes exist to be given images.

**Invent a job.** An upload creates a `Job` row for a synthetic `file.upload`
tool, and the artifact hangs off it. The invariant survives *textually* — every
artifact has a `jobId` — while becoming false in substance: that job never ran,
never went through admission, has no input worth replaying and no output. Every
query that joins `Artifact → Job` to answer "what produced this?" would get an
answer that is a fiction. And the honest version of it, where the upload is
staged and a real job is admitted and executed, makes uploading asynchronous:
the picker would show "uploading…" and the operator would wait on the scheduler
to store a 200 KB PNG.

**Say what is true.** An uploaded file has no job.

## Decision

`Artifact.jobId` becomes nullable, and `Artifact.source` records why:

```prisma
enum ArtifactSource { JOB  UPLOAD }

jobId  String?
source ArtifactSource @default(JOB)
```

`source` is not derived from `jobId == null` at read time, even though it could
be. A nullable column answers "is this null?"; an enum answers "what is this?",
and the second is the question every caller actually has. It also leaves room
for a third origin — an import, a sync — without another round of inference.

Bytes for an upload are keyed under their own prefix:

```
artifacts/{jobId}/{artifactId}/{filename}    a job wrote it
uploads/{artifactId}/{filename}              an operator handed it over
```

Not `artifacts/none/…`. `jobPrefixOf(jobId)` exists so that "everything job X
produced" is a prefix operation, and a placeholder segment would quietly put
files nobody's job wrote inside somebody's job prefix.

The two-phase write moves out of the worker into
`packages/storage/src/write-artifact.ts`, and both writers call it. The
reconciler's four-state contract (PENDING/DELETING × object present/absent)
depends on the write ordering being exactly one thing; two implementations of it
would agree on the day they were written and not for long.

## Consequences

**The revised invariant is: every byte in storage is traceable to the job that
wrote it, or to the person who uploaded it.** That is weaker than what it
replaced, and it is the true one. The uploader is recorded in
`Artifact.metadata.uploadedBy`.

**`Artifact.job` is nullable everywhere it is read.** `toArtifactListItem`
returns `job: null`, and the Files page renders "Uploaded" where it rendered a
tool id. `ArtifactListItem.job` is nullable in the shared contract, so a
consumer that ignored this would fail to compile rather than at runtime.

**Cascade delete no longer reaches an upload.** Deleting a job removes the
artifacts that job wrote, as before. An uploaded file survives every job,
because it was never downstream of one — it is deleted from the Files page, like
anything else.

**The upload route is the one place bytes enter storage from outside a job**, so
it is the one place a size cap, a MIME classification and a filename
sanitisation have to be applied. `ARTIFACT_MAX_BYTES` is shared with the
worker's ceiling: a file an operator can upload should be a file a tool could
have written.
