# 9. Artifact bytes stay behind the API

Status: accepted

## Context

The Files view needs to show images, play video and audio, render PDFs and read
text. All of that means the browser fetching bytes, and there are three ways to
let it.

**Static serving.** Mount `STORAGE_ROOT` on a web server. Fast, zero code, and
it turns every storage key into a public URL — the exact string
`LocalDiskStorageAdapter.resolveKey` exists to keep inside the process.

**Signed URLs.** Issue a short-lived token per artifact and serve those
statically. This is the standard answer, and it assumes something this lab does
not have: an authorisation decision worth signing. Every authenticated user can
already read every artifact (`docs/security.md`), so a signature would attest to
nothing the session cookie does not already attest to, while adding key rotation,
clock skew and expiry handling.

**Through the API**, which is what was already happening, but with a route that
did `stream.pipe(res)` and nothing else — no `Accept-Ranges`, no `ETag`, no
`nosniff`, and no handler for a client that walks away mid-download.

## Decision

Bytes are served by `GET /artifacts/:id/content`, behind the same global
`AuthGuard` as every other route, and that route is made to behave like a real
file server:

- **`Range` and `206`**, so a video seek fetches the segment it needs instead of
  the file from byte zero, and a text preview can read the first 256 KB of a
  multi-gigabyte log.
- **`ETag` and `Cache-Control: immutable`**, so a grid of thumbnails costs one
  fetch each, once.
- **`nosniff` always, a sandbox CSP inline, and a forced
  `application/octet-stream` on download.**
- **Stream lifecycle bound to the request**, so an aborted download closes its
  descriptor.

The size and mtime that feed `Content-Length`, `Content-Range` and `ETag` are
read from the file, not from `Artifact.bytes`.

## Consequences

**There is one authority for who may read a file**, and it is the same guard
that governs everything else. When per-user authorisation arrives, it is a
`where` clause on one service — not a signing key, an expiry policy, and a
second serving path that has to learn the same rules.

**The stored MIME type can never be executed on the API's origin.** An artifact
is untrusted content: a tool can write a `text/html` or `image/svg+xml` file, and
serving it inline on the origin that holds the session cookie would be a stored
XSS. `nosniff` plus the sandbox CSP is what makes inline preview safe, and it is
why `?download=1` overrides the type entirely.

**Media elements authenticate by cookie, which excludes API-key clients.** An
`<img>` or `<video>` cannot carry an `Authorization` header, so the dashboard
relies on the session cookie for those. A script using an API key must fetch the
bytes itself. This is why the PDF preview fetches with credentials and hands the
viewer a blob rather than pointing `<object>` at a cross-origin URL.

**The API process now carries file transfer.** For a single-operator lab on a
LAN this is not a real cost; streaming never buffers a whole file, and Range
requests keep individual transfers small. If it ever becomes one, the shape to
reach for is an internal redirect — `X-Accel-Redirect` or equivalent — which
keeps the authorisation decision exactly where it is and moves only the bytes.

The extension point is unchanged: tools still see only the `StorageAdapter`
interface, so an S3 or MinIO adapter replaces `read`, `stat` and `delete`
without any of this route changing. `read` already takes an optional range for
that reason.
