# Outbound requests

Every request a node makes goes through one guarded client, reached as
`ctx.http`. Tools cannot reach an unguarded one.

That placement is the security property, and it is the same shape as
`StorageAdapter`: the interface lives in `packages/tool-sdk`, the implementation
in `packages/http-client`, and the worker hands it to each job. A tool depends on
neither, so SSRF protection, size caps, redirect limits and timeouts are applied
**once, to every outbound request the platform makes**, rather than being
something each new tool has to remember.

```ts
const response = await ctx.http.request(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(payload),
  timeoutMs: 30_000,
  maxRedirects: 5,
  maxResponseBytes: 64 * 1024 * 1024,
  signal: ctx.signal,
  stream: true,
});
```

## The threat

A workflow node takes a URL from a webhook payload, an upstream node's output,
or an operator typing into the editor, and fetches it. A URL pointing at
`169.254.169.254`, `127.0.0.1:6380` or a LAN host turns that node into a proxy
into the private network the lab lives on.

`169.254.169.254` is the case that matters most: on AWS, GCP, Azure and
DigitalOcean it serves instance credentials to anything that asks, with no
authentication. It is the single most exploited SSRF target there is.

## What is refused

**Schemes.** Only `http:` and `https:`. `file:` in particular would turn an HTTP
node into an arbitrary file reader.

**Credentials in the URL.** `https://evil.com@169.254.169.254/` reads as
evil.com to a human and resolves to the metadata endpoint. Refusing the form
removes the ambiguity rather than trying to out-parse it.

**Addresses.** IPv4 loopback, private ranges, link-local, CGNAT, multicast,
reserved and the documentation ranges; IPv6 loopback, unique-local, link-local
and multicast. Also the wrappers that reach them by another name:
IPv4-mapped (`::ffff:127.0.0.1`), 6to4 (`2002:7f00:1::`) and NAT64
(`64:ff9b::a9fe:a9fe`).

## Checked at connect time

The address check hooks the agent's **DNS lookup**, not a step before the
request:

```ts
new Agent({ connect: { lookup(hostname, options, callback) { … } } })
```

Between a pre-flight resolution and the actual connection, DNS can change its
answer — a name that resolved to a public address when checked can resolve to
`169.254.169.254` a millisecond later, when connected. That is DNS rebinding,
and a pre-flight check does not stop it. Validating inside the connect-time
lookup closes the window entirely: the addresses approved are the addresses the
socket opens to. It also covers every redirect hop for free, because each hop
opens its own connection.

Every address a name resolves to is inspected, not just the first — a name
answering with one public and one private address is the shape of a deliberate
bypass.

> **A literal IP never performs a DNS lookup.** `http://169.254.169.254/` would
> therefore never reach the guard at all. Literal addresses are checked at the
> URL level instead, before any connection. This was a real bug, caught by a
> test, and there is a regression case pinning it.

## Redirects

Followed by hand, not by the runtime, so the count can be capped and **every hop
re-checked** — a public URL that 302s to the metadata endpoint is the bypass this
closes. `303` becomes a GET; `307` and `308` preserve the method, which is the
whole reason they exist.

`maxRedirects: 0` returns the 3xx itself rather than erroring: the caller said
not to follow, so the redirect is the answer and `Location` is theirs to read.

## Size and time

The response is counted **while reading**, not trusted from `Content-Length`: a
chunked response declares no length, and a header is a claim rather than a fact.
An honest `Content-Length` over the cap is used as a cheap early exit, never as
the only check.

The timeout is one budget for the whole exchange, redirects included — otherwise
a chain of slow redirects multiplies it by the redirect limit.

## Opening it up

```bash
# The narrow escape hatch: name the internal hosts that are meant to be
# reachable, and leave everything else refused. Supports *.example.lan.
HTTP_ALLOWED_HOSTS="comfyui.lan,*.internal.lan"

# The blunt one. Any workflow — including one driven by a webhook payload —
# can then reach anything on your LAN, your Docker network, and this
# machine's own loopback.
HTTP_ALLOW_PRIVATE_NETWORKS=true
```

Prefer the allowlist. Reaching one named internal service is a far smaller grant
than opening the whole private range.

## The browser nodes

Screenshot and PDF drive Chromium, which opens its own sockets. There is no
equivalent of the connect-time hook, so the same policy is applied to the URL
before the browser sees it (`tools/browser-capture/src/url-policy.ts`) — a
browser pointed at `169.254.169.254` renders the metadata endpoint into a PNG,
which is a slower but entirely effective way to exfiltrate it.

> **Known limitation.** The browser nodes block literal addresses but **cannot
> guard a hostname that resolves to one.** Chromium performs that resolution and
> nothing here can intercept it. The HTTP node is not affected. This is pinned
> by a test that asserts the limitation rather than hiding it, and closing it
> would mean putting the check on `ToolContext` beside `ctx.http` so the browser
> could consult the same policy.

The address rules are deliberately duplicated in that file rather than imported,
because a tool may not depend on infrastructure (CLAUDE.md). Both copies are
pinned by their own tests.

## The one client that is not `ctx.http`

`packages/antigravity` reaches Google through `auth-core`'s own
`fetchWithAgyCliTransport`, not the guarded client. It is the single
exception in the lab, and it is documented rather than hidden because a
reader grepping for `fetch(` deserves to find the reason beside it.

That transport builds a request the guarded client cannot: a specific header
order, a response-header timeout separate from a body idle timeout, and a
content-length-bounded stream. Rebuilding it on `ctx.http` would mean
reimplementing the part of the integration most likely to be why it works.

What makes it safe is what an SSRF guard exists to check, and there is
nothing here for one to check. The destinations are three compile-time
constants in `auth-core` — `daily-cloudcode-pa.googleapis.com`,
`cloudcode-pa.googleapis.com`, `oauth2.googleapis.com`. No caller supplies a
URL. No tool can reach the class except through `antigravity.chat`, whose
inputs are a prompt and a model. Everything *else* the Antigravity workspace
fetches — a picture imported from a URL — goes through `@homelab/http-client`
like any other request, and the metadata address is refused there with the
same message as everywhere (ADR 0032).

## Model downloads in the worker

`image.remove-background` and `image.ocr` load their weights with the
libraries' own clients — transformers.js from the Hugging Face hub, tesseract.js
from the jsdelivr CDN — exactly as Nova's embedder does in the API. Like
`auth-core`'s, those destinations are constants inside the library: no tool
input names a URL, a model id is chosen from a fixed enum, and the bytes land in
`MODELS_CACHE_DIR`, not in a response. The node's own outbound request —
`image.generate` to Pollinations — goes through `ctx.http` like any other.
