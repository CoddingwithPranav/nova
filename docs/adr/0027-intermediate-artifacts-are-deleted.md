# 27. A completed run keeps only what reached its review or publisher

Status: accepted

## Context

A node execution is a Job (ADR 0005), and a Job's output file is an artifact
in object storage. That is what makes a scene clip previewable, and a node
testable on its own. It also means a 30-second cartoon leaves eleven files
behind its one video: four scene clips, three last-frame stills, the stitch,
the song, the mixed film and the thumbnail. The Files page filled with steps
nobody wanted to keep, and the operator asked for only the final videos.

The orchestrator already knows which files are final. When a review or a
publisher node starts, it marks what it was given with `metadata.final = true`
(`markFinalArtifacts`): the mixed film and the thumbnail, never the scene that
went into the film.

## Decision

`IntermediateSweeper` in the API runs every 10 minutes, while *Delete
intermediate files* is on (**Settings → Publishing**, on by default). It
deletes every `READY` job artifact that is not final and that belongs to one
of these:

- **A COMPLETED run that has at least one final file,** 10 minutes after it
  finished. A run with no review and no publisher (a download, a screenshot)
  has no finals, because its outputs *are* the result, so it keeps
  everything.
- **A FAILED or CANCELLED run, after 1 day** — the **Bin** on the Files page
  (amended 2026-09-14; was 7 days). *Keep* on a file or on the run sets
  `metadata.kept`, which every retention rule checks first. A retry after the
  Bin has emptied re-runs the producers whose files are gone
  (`withMissingProducers`). Until then *Retry failed nodes*
  (ADR 0022) rebinds to the completed nodes' files, so deleting them sooner
  would break the retry.
- **A node test (ADR 0017), after 24 hours.**

Some files are never deleted, final or not:

- anything a `PublishedPost` shows as its video or thumbnail
- anything an approval request carries as an attachment
- uploads

Deletion goes through `ArtifactsService.removeMany`, the same two-phase path
as the Files page: DELETING, then the objects, then the rows, with the
reconciler finishing any crash in between. That path now deletes each file's
lazily generated poster too. It never did, so every delete left an object
behind.

## Consequences

- After the sweep, a node test or a job retry that binds to a completed run's
  intermediate fails with "No artifact …". Re-run the upstream node, or the
  run.
- A completed run's detail still shows each step's output JSON. The file links
  in it 404.
- Turning the setting off keeps everything from then on. It does not bring
  back what was already deleted.
