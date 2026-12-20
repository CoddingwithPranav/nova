# Publishing nodes

| Node | Id | Credential |
|---|---|---|
| YouTube Publisher | `youtube.publish` | `google-youtube` (OAuth) |
| YouTube Stats | `youtube.stats` | `google-youtube` (OAuth) |
| YouTube Analytics | `youtube.analytics` | `google-youtube` (OAuth) |
| Instagram Reel | `instagram.publish` | `instagram` (OAuth, one per account) |
| Instagram Stats | `instagram.stats` | `instagram` |
| Facebook Reel | `facebook.publish` | `facebook-pages` (OAuth; the node picks a Page) |
| Facebook Stats | `facebook.stats` | `facebook-pages` |
| TikTok Post | `tiktok.publish` | `tiktok` (OAuth, one per account) |
| TikTok Stats | `tiktok.stats` | `tiktok` |
| Human Approval | `approval.request` | none, or `discord` |

Every account is its own credential, and every node has an account picker, so
two channels are two rows in Settings and a choice on the node. Setting the
platforms up — consoles, redirect URIs, scopes, testers — is a checklist
**inside Settings → Integrations**, under each provider; `docs/guide/social-accounts.md`
mirrors it.

## What each platform will and will not do

| | Private option | Upload | Stats reported |
|---|---|---|---|
| YouTube | `private` / `unlisted` | resumable, streamed | views, likes, comments; watch time, shares, subscribers via Analytics (lags ~2 days) |
| Instagram | **none** — every Reel is live | resumable to `rupload.facebook.com`, no public URL needed | views, reach, likes, comments, shares, saves, watch time |
| Facebook | `DRAFT` on the Page | same rupload host | plays, reactions, comments, watch time — **reach retired June 2026** |
| TikTok | `SELF_ONLY` — and **only that** until the app is audited | chunked `PUT`, 5–64 MB chunks | views, likes, comments, shares |

Every publisher checkpoints its container / video / publish id the moment it is
issued (ADR 0023), so a retry resumes and never posts the same video twice.
Every publisher's output carries `published`, which the worker records for the
Performance page (ADR 0024).

## The quota model changed in 2026, and the old folklore is wrong

Verified 2026-08-28. This is the single most important thing to know before
designing a workflow against these APIs.

| Operation | Cost | Bucket |
|---|---|---|
| `videos.insert` | **1 unit** | its own, **100 uploads/day** |
| `search.list` | **1 unit** | its own, **100 searches/day** |
| `videos.list`, `channels.list`, `playlistItems.list` | 1 unit | general (10 000/day) |
| `videos.update`, `thumbnails.set`, `playlistItems.insert` | 50 units | general |

`videos.insert` used to cost ~1600 units of the general pool, which made six
uploads a day the practical ceiling. It no longer does.

**Search is now the scarce resource, and upload is not.** A spent search bucket
returns 403 with the general pool untouched, which is indistinguishable from an
ordinary quota problem unless somebody says which one it was — so the nodes do.
See [research.md](research.md#youtube-research) for how that shapes the research
node.

## YouTube Publisher

### The resumable upload is written by hand

`googleapis` is the obvious choice and the wrong one twice over: it opens its own
sockets, so every call would leave `ctx.http` and with it the SSRF guard, the
size cap and cancellation — and its `media.body` stream path is **not** the
resumable protocol, which is the only thing worth using it for.

The protocol is about sixty lines:

1. `POST …?uploadType=resumable` with the metadata and
   `X-Upload-Content-Length`. The reply's `Location` header is the session URI —
   which is why the request sets `maxRedirects: 0`, since following one would
   consume it.
2. `PUT` the bytes to that URI, streamed straight from object storage. `201`
   means done.
3. On a failure partway, an empty `PUT` stating the total size and an unknown
   range answers `308` with a `Range` header naming the last byte held. The next
   byte to send is **one past it** — an off-by-one there silently corrupts the
   file — and the artifact is re-opened and skipped forward.

One resume attempt. A second means something other than a blip.

### It will not retry

`idempotent: false` and `retry: { attempts: 1 }`. A retried upload is a
duplicate public video, and nothing done afterwards makes that not have
happened.

### Private by default — and what YouTube does anyway

A publishing node that defaults to `public` turns a mistake in any upstream node
into something the internet has already seen. Private is recoverable. The
templates ask for `public` because their review node is the gate.

An upload from a Google Cloud project that has not passed YouTube's [API
compliance audit](https://developers.google.com/youtube/v3/guides/quota_and_compliance_audits)
*can* be locked private (this lab's was not, as of 2026-09-13). The insert
response echoes the request, so the node reads
the video back once it is processed and reports `effectivePrivacy`; when it
differs from what was asked, the job carries a WARN naming the audit and the
Performance page marks the post *Locked private*. `syntheticMedia` (on by
default) sends `status.containsSyntheticMedia`, the disclosure YouTube requires
for realistic AI media. A thumbnail over 2 MB is re-encoded to fit; one on a
channel that is not phone-verified is refused by YouTube and reported as a
warning.

The node also refuses `publishAt` on a video that is not private: YouTube
**ignores** the field otherwise and the video goes public immediately, which is
the exact opposite of scheduling it.

### What happens after the upload succeeds

`thumbnails.set`, `playlistItems.insert` — each a separate call against a video
that already exists. Each is attempted independently and its failure **recorded
as a warning, not thrown**: the irreversible thing has already happened, and
turning "the channel is not verified" into a red node would hide a successful
publish behind a failure.

Custom thumbnails require a **verified channel**, and no error message from
Google says so. The node does, and says the video itself uploaded fine.

## YouTube Analytics

A different API with a **separate quota**, which makes it the cheap way to read
per-video statistics at any scale.

Named operations — Video performance, Channel performance, Traffic sources,
Audience geography, Views per day — sit over the raw metric/dimension pair,
because the API is a spreadsheet query engine and its documentation is a list of
column names. A `custom` operation exposes both for anyone who wants them.

Two details:

- **`channel==MINE` is the default**, because an explicit channel id only works
  for a content-owner account.
- **A report with no dimensions is flattened into `totals`.** Every workflow
  asking "how many views" wants to bind `totals.views`, not `rows.0.views`.

## Human Approval

Moved to its own page: **[approvals.md](../approvals.md)**.

The short version, because it matters when reading the pipeline above: the gate
stops the run without holding a worker slot or a reservation, four decisions
are offered rather than a boolean, and the connection leaving it carries only
the decisions you choose — so **only an approval reaches YouTube**, and a
rejection ends the branch with the run still completing.

## Assembling an array from several nodes

FFmpeg's `replaceAudio` needs the video from one node and the narration from
another, and a binding names exactly one node. So a node input may also be a
**list**:

```jsonc
{ "kind": "list", "items": [
  { "kind": "binding", "fromNode": "clip",      "path": "file" },
  { "kind": "binding", "fromNode": "narration", "path": "file" }
]}
```

In the inspector this is the **From several** mode, offered on any field whose
schema is an array. Order is load-bearing and therefore shown: `replaceAudio`
takes the video first, and swapping the two produces a silent video rather than
an error.

Every item is validated under the same rules as a single binding — a reference
that skipped validation because it sat inside an array is how a graph passes a
save and fails halfway through a run. A credential field still refuses a list,
for the same privilege-escalation reason it refuses a binding.

## Security notes

- Tokens are refreshed inside the vault at the moment of use
  ([ADR 0015](../adr/0015-oauth-credentials-refresh-on-read.md)); these nodes
  contain no token handling at all.
- A revoked grant is a **permanent** failure whose remediation is *reconnect the
  account* — no retry can fix it.
- The video is never fully in memory: it streams from object storage to the
  upload socket.
- The thumbnail's 2 MB limit is checked against the artifact's recorded size
  **before** the transfer starts.

## Facebook Post — `facebook.post`

The Reel publisher fills a Page's **Reels** tab; this fills its **Posts**,
which is what a visitor sees first. A Page with Reels and nothing else shows
"No posts available".

| Input | Notes |
|---|---|
| `account`, `page` | The Facebook connection and one of its Pages, as on the Reel node. |
| `message` | The post's words. |
| `photos` | 0–10 pictures, in order. None → a text or link post; one → a photo post; several → uploaded unpublished, then attached to one post. |
| `link` | Attached to a text post; ignored when there are photos. |
| `scheduleAt` | 10 minutes to 30 days ahead, or empty for now. |

Photos reach Facebook as signed, expiring links to the lab
(`ctx.shareArtifact`), so `API_PUBLIC_URL` must be the lab's real address.
Every Graph id is checkpointed as it is issued: a retry reuses uploaded
photos and never posts twice. The post is recorded for the Performance page
with kind `POST`; `facebook.stats` reads it back — reactions, comments and
shares, and no views, which Facebook stopped reporting for Page posts.

Template: **Facebook Page post, with a picture** (`facebook-page-post`) —
idea → square Gemini picture → review → post, meant for a daily schedule.

## Deleting a post — `youtube.delete`, `facebook.delete`

A published post's Performance dialog has two buttons, and they do different
things:

- **Delete from \<platform\>** deletes the post from the real account. On
  YouTube and Facebook it queues the platform's delete tool, and the post
  becomes `REMOVED` once the platform confirms. On Instagram and TikTok this
  button is disabled, and the dialog says where to delete the post by hand.
- **Remove from lab history** only forgets the post here. It becomes `HIDDEN`
  and frozen: no stats read touches it again, so a `recent` read that still
  sees the live post cannot bring it back.

| Platform | Delete from the platform |
|---|---|
| YouTube | Queues `youtube.delete` (`videos.delete`, 50 units, the `youtube` scope the connect already asks for). A 404 means already gone, and counts as success. |
| Facebook | Queues `facebook.delete` (`DELETE /{id}` with the owning Page's token, trying each Page). "Does not exist" means already gone. An app restriction **fails** the job and leaves the post up, because the Reel is still public. |
| Instagram | Not possible. Deleting media through the API is a Facebook Login capability, and this lab connects Instagram through Instagram Login. Delete it in the app, then remove it from the lab's history. |
| TikTok | Not possible. The Content Posting API has no delete. |

The platform deletes are ordinary Jobs: they go out through `ctx.http` and its
guards. The worker marks the post removed once the platform has confirmed
(`social.role: 'delete'`, output `deleted`). The row is never deleted. It stays
`REMOVED`, with `nextStatsAt` null, and that tombstone is what stops
`social:backfill` or a stats read from bringing the post back.
