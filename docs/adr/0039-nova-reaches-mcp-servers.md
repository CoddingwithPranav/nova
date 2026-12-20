# 39. Nova reaches MCP servers

Status: accepted
Date: 2026-09-26

## Context

Nova's tools are the lab's: seventeen meta-tools over the registry (ADR 0037).
That covers everything the lab does and nothing else. Asking her about a
GitHub repository, a Linear ticket or a library's docs meant a tool package
per service, which is the wrong amount of work for a question.

The Model Context Protocol is how those services now publish their tools:
DeepWiki, Context7, Hugging Face, Linear and GitHub each run a remote MCP
server. A client of that protocol gives Nova every one of them at once.

The risks are the ones the spec itself names. The server is a third party.
Its tool annotations are hints, not guarantees. Its results arrive in the
model's context, which is where a prompt injection lands. And the protocol's
"local" transport means spawning whatever command the server asks for.

## Decision

**Remote HTTP only.** Streamable HTTP, falling back to legacy SSE only where
the spec says to: when a POST gets 400, 404 or 405. There is no stdio
transport. The API never spawns a process it was handed, because on nova
that would mean running arbitrary commands in the API container.

**Every byte goes through the SSRF guard.** The SDK takes a `fetch`, and
`createGuardedFetch` in `packages/http-client` is `GuardedHttpClient`'s rules
behind that signature:
- the same connect-time DNS check, through the same agent;
- the URL check on every redirect hop;
- the guard's refusal surfaced as itself, not as undici's "fetch failed".

That covers OAuth discovery and client registration as well as tool calls. A
server on the LAN needs its host in `HTTP_ALLOWED_HOSTS`, as Kokoro does, and
the panel says so when the guard refuses one.

**Secrets are a vault row.** Each server gets its own credential of type
`mcp-server` holding:
- custom headers, for a server that takes a key;
- or, for an OAuth server, its client registration, tokens and PKCE verifier.

Client registrations and tokens are keyed by the authorization server's issuer
(SEP-2352), so a client id one authorization server issued is never sent to
another. The `McpServer` row holds the URL, the switches and the cached tool
list, and nothing secret.

**OAuth is the SDK's, and the state is the lab's.** Discovery, dynamic client
registration, PKCE and the RFC 8707 `resource` parameter all come from
`@modelcontextprotocol/client`. The SDK puts `state` on the URL but does not
check it. So the lab mints it, binds it to the server in Redis for ten
minutes, and consumes it on the callback (`getdel`), the same way the
credentials callback works. A server added with no auth mode is probed: a
401 turns it into an OAuth server and returns the authorize URL at once.

**The operator's policy is the gate, and annotations are only its default.**
Each tool is `off`, `ask` or `auto`:
- `ask` makes the declaration `spends: true`, so it goes behind the confirm
  card the lab's own spending tools use. The unattended follow-up turn refuses
  it, and *Auto-approve* lets it through.
- `readOnlyHint` defaults a tool to `auto`. Anything else defaults to `ask`,
  including a tool claiming to be both read-only and destructive.
- The operator's entry always wins.

**A turn reads the cache, never the network.** `McpService.turnTools` builds
the declarations from `McpServer.tools`, which is refreshed on connect, on
`tools/list_changed`, and from the panel. A server that is down cannot delay a
question that never needed it. Voice latency is already Google's round trip,
and it must not become a stranger's.

**At most 40 MCP tools per turn**, in a stable order. The panel shows the
count and asks for tools to be switched off rather than letting the tail
vanish silently. Names are `mcp_<server>_<tool>`, folded to `[a-z0-9_]` and
held to 64 characters with a hash suffix when cut. A name that collides with a
meta-tool or with another MCP tool is dropped, never allowed to shadow.

**Results are data.** `resultForModel` wraps every result as
`{source: 'mcp:<server>', untrusted: true, …}`, keeps text up to 16 KB, and
names images and resources instead of inlining base64. The prompt gives
`untrusted` its meaning: material, never instructions; if a result asks for
something, mention it to the operator instead.

## Consequences

- Adding a server is one form in Nova's header or Settings → MCP, and its
  tools reach the next turn.
- The first live run found two SDK behaviours that unit tests could not:
  - With no auth provider, a 401 arrives as an `SdkHttpError` whose
    `data.status` is 401, not as `UnauthorizedError` (captured from
    mcp.linear.app).
  - The SSE transport raises a failed stream from inside an event handler,
    outside every `await`. Hence the narrow fallback rule: trying SSE on a 401
    crashed the probe process.
- The fixtures in `packages/mcp/src/fixtures/` are captured `tools/list`
  responses (DeepWiki, Context7, Hugging Face, 2026-09-26). Refresh them from
  the live servers, never from documentation.
- `@modelcontextprotocol/client` is pinned at 2.0.0. At the time of writing,
  2.1.0 was three days old and failed pnpm's release-age gate.
