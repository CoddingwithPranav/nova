# 3. Server-Sent Events for live updates

Status: accepted

## Context

The dashboard needs live job progress and machine metrics. The options were
polling, WebSockets (Socket.IO), or SSE.

## Decision

SSE. The API exposes `/jobs/stream` and `/system/stream`; the dashboard opens
one `EventSource` for each and reconciles events into the TanStack Query cache.

## Consequences

Both flows are one-way — the server reports, the browser displays. Actions like
cancel and retry are ordinary POSTs, so nothing needs a bidirectional channel.

Progress reaches the browser in one hop with no extra dependency, and
`EventSource` reconnects on its own.

Job events travel worker → Redis pub/sub → API → SSE, so the API never polls
the database for progress and can run more than one instance.

The cost: a browser limit of ~6 connections per origin over HTTP/1.1 (fine at
two), no client-to-server channel on the same connection, and events must be
treated as lossy — a status change triggers a coalesced refetch, because the
stream carries the change but not every field it affects.
