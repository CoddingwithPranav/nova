# 1. TypeScript everywhere, Python tools as external services

Status: accepted

## Context

The lab orchestrates AI tools that are overwhelmingly Python — ComfyUI,
Whisper, background removal, video generation. The obvious move is to write the
orchestration layer in Python too, so it can call them in process.

## Decision

The orchestration layer (dashboard, API, worker, contracts) is TypeScript.
Python tools run as separate services and are reached over HTTP through an
adapter implementing the `Tool` interface.

## Consequences

The operator already knows this stack, so effort goes into building the lab
rather than relearning a language — which was the deciding factor.

One type system spans the browser, the API, and the worker: a Zod schema in
`packages/shared` is the same object in all three, and a tool's input schema
generates its dashboard form.

Each tool can be restarted, containerised, or moved to another machine without
touching the core, and a crashing model does not take the orchestrator with it.

The cost is a process boundary per tool: every integration needs an HTTP client
and a health check, and anything requiring tight in-process coupling to a
Python library is out of reach. That trade is accepted.
