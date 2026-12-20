# The gateway client and the provider wrappers

> **Main motive, restated:** turn AI tools, including ones that have no public
> API, into scheduled, capacity-aware, recoverable background jobs that can be
> composed into workflows. Define each tool once and never describe it again.

The API wrapper layer is the set of packages a tool calls to reach an outside
service. The central one, and the main subject of this file, is the client
for the **gateway**: `packages/gateway-providers`
(`@homelab/gateway-providers`). It's the reason the lab can use Gemini,
Google Flow (Veo), Qwen and ChatGPT even though none of them
has a public API. The smaller wrappers (AI, search, stock media, email,
Kaggle, Discord approvals, and the guarded HTTP client under all of them) are
covered after it.

---

## Contents

- [The wrapper layer at a glance](#the-wrapper-layer-at-a-glance)
- [1. The gateway client (`@homelab/gateway-providers`)](#1-the-gateway-client-homelabgateway-providers)
  - [What it wraps, and why a wrapper exists](#what-it-wraps-and-why-a-wrapper-exists)
  - [Interface](#interface)
  - [Auth and config](#auth-and-config)
  - [Concrete usage examples](#concrete-usage-examples)
  - [Error handling](#error-handling)
  - [Extending it](#extending-it)
- [2. Guarded HTTP client (`@homelab/http-client`, `ctx.http`)](#2-guarded-http-client-homelabhttp-client-ctxhttp)
- [3. AI providers (`@homelab/ai-providers`)](#3-ai-providers-homelabai-providers)
- [4. Search, stock-media and email providers](#4-search-stock-media-and-email-providers)
- [5. Kaggle client (`@homelab/kaggle`)](#5-kaggle-client-homelabkaggle)
- [6. Approval providers (`@homelab/approval-providers`)](#6-approval-providers-homelabapproval-providers)
- [Related](#related)

---

## The wrapper layer at a glance

```mermaid
flowchart LR
  subgraph Tools["tools/* (ToolDefinitions)"]
    N1[apiwrapper.* · idea.generate]
    N2[ai.groq · ai.cloudflare · ai.summarize · stt]
    N3[search.web · pexels · unsplash · email.*]
    N4[kaggle.*]
    N5[approval.request]
  end
  subgraph Wrappers["packages/*-providers"]
    GW[gateway-providers]
    AI[ai-providers]
    SP[search / stock / email providers]
    KG[kaggle]
    AP[approval-providers]
  end
  HC[ctx.http<br/>GuardedHttpClient<br/>SSRF · size · redirects · timeout · cancel]
  N1 --> GW --> HC
  N2 --> AI --> HC
  N3 --> SP --> HC
  N4 --> KG --> HC
  N5 --> AP --> HC
  HC --> EXT[(Outside world)]
```

| Package | Wraps | Key export |
|---|---|---|
| `@homelab/gateway-providers` | The gateway (Gemini, Flow, Qwen, ChatGPT) | `gatewayRequest`, `submitOrResume`, `pollGatewayJob`, `storeGatewayAsset`, `classifyFailure` |
| `@homelab/http-client` | Node's HTTP stack (undici) | `GuardedHttpClient` (exposed to tools as `ctx.http`) |
| `@homelab/ai-providers` | Groq and Cloudflare Workers AI (OpenAI-compatible) | `AIProvider`, `AI_PROVIDERS`, `aiProvider(id)` |
| `@homelab/search-providers` | Serper, Tavily | `SearchProvider`, `searchProvider(id)` |
| `@homelab/stock-providers` | Pexels, Unsplash | `StockProvider`, `stockProvider(id)` |
| `@homelab/email-providers` | SMTP, Maileroo | `EmailProvider`, `emailProvider(id)` |
| `@homelab/kaggle` | Kaggle REST (`kernels/push`, `status`, `output`) | `KaggleClient`, `executeNotebook` |
| `@homelab/approval-providers` | Discord (Gateway + REST) | `HumanApprovalProvider` |

**Dependency rule** (`CLAUDE.md`): a provider package depends only on
`@homelab/tool-sdk` and `@homelab/shared`. Tools depend on provider packages,
but never on `db`, `queue`, `storage`, or `http-client` directly; those arrive
through `ToolContext`. So every wrapper takes an `HttpClient` from its caller
instead of opening sockets itself, which means the SSRF guard can't be
bypassed.

---

## 1. The gateway client (`@homelab/gateway-providers`)

### What it wraps, and why a wrapper exists

**What it wraps:** the **gateway**, the Python/FastAPI server vendored at
`gateway/` and run as the `gateway` container beside the API (ADR 0033). It
drives signed-in browser sessions — Playwright on a Firefox profile for Flow,
ChatGPT and Qwen, Gemini's own web session for Gemini — and exposes one HTTP
document with a prefix per provider:

```
/{wrapper}/v1/...     wrapper ∈ gemini | flow | qwen | chatgpt
/{wrapper}/files/...  generated files
/{wrapper}/health     per-provider readiness
/health               whole gateway
/admin/sessions/...   the operator surface the lab's API uses (import, sign-in)
```

In production it is `http://gateway:8000` on the compose network; on a laptop
`pnpm gateway:up` publishes the same container on `127.0.0.1:8000`. A desktop
gateway behind a Cloudflare Tunnel is still a valid *second* credential.

**Routes this client uses** (from the committed
`packages/gateway-providers/gateway/openapi.json`):

| Purpose | Route(s) | Sync or async |
|---|---|---|
| Video | `POST /{flow,qwen,gemini}/v1/video` → `GET …/v1/video/{id}` | async (202 + poll) |
| Deep research | `POST /gemini/v1/research` → `GET …/v1/research/{id}` | async |
| Image | `POST /{flow,chatgpt,qwen}/v1/images/generations`, `POST /gemini/v1/image` (Gemini's and ChatGPT's take an `image` to edit) | sync |
| Music | `POST /gemini/v1/music` | sync, blocks for up to ~15 min |
| Text (the refusal rewrite only) | `POST /gemini/v1/generate` | sync |
| Capacity and health | `GET /health`, `GET /{gemini,chatgpt,flow}/v1/accounts`, `GET /flow/v1/limits`, `GET /flow/v1/options`, `GET /{gemini,chatgpt}/v1/models` | sync |
| Files | `GET /{wrapper}/files/{name}` | streamed |

**Why a wrapper, rather than each node calling `fetch`.** Each reason below
corresponds to a real failure recorded in the repo:

| Concern | What the wrapper does | Where |
|---|---|---|
| **Auth and credentials** | Resolves the `api-wrapper` vault row (explicit, or the one the scheduler assigned from the pool) into `{ baseUrl, apiKey }`, and sends `x-api-key`. The key never reaches a graph, log, or export. | `resolveGateway` |
| **SSRF, size, and cancellation** | Every call goes through `ctx.http`, so the SSRF policy, the 8 MB JSON cap, the 512 MB download cap, and `ctx.signal` all apply. | `gatewayRequest`, `storeGatewayAsset` |
| **Timeouts that fit the work** | Defaults of 30–60 s are "far too short". Budgets sit just above the gateway's own, so the *gateway* is the one that gives up and explains why. | `CALL_TIMEOUT_MS` … `MUSIC_TIMEOUT_MS` |
| **Error classification by `code`, not status** | `503 busy` is a wait; `401 signed_out` needs a person. Classifying by status got both wrong. | `errors.ts` (`parseFailure`, `classifyFailure`) |
| **Retry safety on quota-bound routes** | A `504` or `502` on a media route is *permanent*, because the generation may already have been billed. Only `busy`-shaped codes retry. | `classifyFailure`, `isMediaRoute` |
| **Async job pattern** | One poll loop for every async route: cancellation first, deadline second, status third. A failed *status read* is retried, not treated as a failed run. | `pollGatewayJob` |
| **Never paying twice** | The gateway job id is written to `ctx.checkpoint` the moment it's issued, so the next attempt resumes polling instead of resubmitting (`docs/adr/0023`). | `submitOrResume` |
| **Per-account quirks** | Gemini music works on some accounts and says "try again" on others. The wrapper walks the roster, pinning accounts one by one. | `withAccountFallback` |
| **Files must live in the lab** | Gateway URLs are temporary and unreachable from the dashboard, so bytes are streamed socket → MinIO and a file reference is returned. It also fixes the missing wrapper prefix on `/files/...` and the missing extension. | `storeGatewayAsset`, `assetUrl` |
| **Source images** | The gateway can't fetch from the lab (authenticated, often unreachable), so images go inline as base64 `data:` URIs, capped at 32 MB. | `artifactAsDataUri` |
| **The contract drifts silently** | FastAPI discards unknown fields, so a node speaking an old shape "succeeds" while doing the wrong thing. The OpenAPI copy and the recorded fixtures are asserted in tests. | `contract.ts`, `contract.test.ts`, `fixtures.test.ts` |

### Interface

Everything is exported from `packages/gateway-providers/src/index.ts`.
The signatures below are copied from the source, with comments trimmed.

#### Core types and transport (`gateway.ts`)

```ts
type WrapperPrefix = 'gemini' | 'flow' | 'qwen' | 'chatgpt';
const WRAPPERS: readonly WrapperPrefix[];

interface Gateway { baseUrl: string; apiKey: string }        // apiKey '' when the gateway has no WRAPPER_API_KEY

interface GatewayDeps {                                      // what a call needs — a ToolContext satisfies it
  http: HttpClient;
  signal: AbortSignal;
  logger?: Pick<Logger, 'info' | 'warn'>;
}

interface GatewayCall {
  wrapper: WrapperPrefix;
  path: string;                                              // after the prefix, e.g. '/v1/video'
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';              // default: POST if body, else GET
  body?: unknown;
  timeoutMs?: number;                                        // default CALL_TIMEOUT_MS (60 s)
  attempt?: number;                                          // for the 5·2^attempt default wait
  media?: boolean;                                           // override isMediaRoute(path)
}

interface GatewayResponse<T> {
  data: T; status: number; headers: Record<string, string | string[] | undefined>;
  durationMs: number; account: string | null;
}

function resolveGateway(ctx: ToolContext, credentialId: string | undefined): Promise<Gateway>;
function gatewayRequest<T>(ctx: GatewayDeps, gateway: Gateway, call: GatewayCall): Promise<GatewayResponse<T>>;
function callGateway<T>(ctx: GatewayDeps, gateway: Gateway, call: GatewayCall): Promise<T>;   // .data only
function gatewayFailureOf(error: unknown): GatewayFailure | null;                           // parsed failure on a thrown error
function detailOf(text: string): string;

// Timeouts (ms)
CALL_TIMEOUT_MS = 60_000;  POLL_TIMEOUT_MS = 30_000;  CHAT_TIMEOUT_MS = 330_000;
GEMINI_CHAT_TIMEOUT_MS = 930_000;  AI_MODE_TIMEOUT_MS = 200_000;
IMAGE_TIMEOUT_MS = 660_000;  MUSIC_TIMEOUT_MS = 950_000;  FILE_TIMEOUT_MS = 300_000;
```

#### Async jobs (`jobs.ts`)

```ts
type GatewayJobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'timed_out';
interface GatewayJob { id: string; status: GatewayJobStatus; error?: string | null; account?: string | null }
interface GatewayVideoJob extends GatewayJob { prompt?; text?; assets?: GatewayAsset[]; result?: { text?; assets? } | null }
interface GatewayResearchJob extends GatewayJob { title?; eta?; report?; sources? }
interface GatewayAsset { url: string; revised_prompt?: string | null; kind?: string | null }

function submitOrResume<T extends GatewayJob>(ctx: ToolContext, gateway: Gateway, options: {
  wrapper: WrapperPrefix; path: string; body: Record<string, unknown>; label: string;
  beforeSubmit?: () => Promise<void>;     // e.g. Flow pacing — skipped on a resume
  timeoutMs?: number;
}): Promise<{ jobId: string; account: string | null; resumed: boolean; submitMs: number | null }>;

function pollGatewayJob<T extends GatewayJob>(ctx: ToolContext, gateway: Gateway, options: {
  wrapper: WrapperPrefix; path: string; jobId: string; timeoutMs: number; label: string;
  failureRemediation?: string; describe?: (job: GatewayJob) => string | null;
}): Promise<T>;
function pollVideoJob(ctx, gateway, options: Omit<…, 'path'>): Promise<GatewayVideoJob>;   // path '/v1/video'

function assetsOf(job: GatewayVideoJob): GatewayAsset[];                 // flat (Flow/Qwen) or nested (Gemini)
function pickAsset(assets: readonly GatewayAsset[], kind: string): GatewayAsset | undefined;  // never a *_thumbnail
function pollIntervalMs(): number;                                      // APIWRAPPER_POLL_INTERVAL_MS or 10 s, ±30 %
function sleep(ms: number, signal: AbortSignal): Promise<void>;          // rejects on abort
```

#### Files (`media.ts`)

```ts
MAX_DOWNLOAD_BYTES = 512 MiB;   MAX_IMAGE_BYTES = 32 MiB;
function assetUrl(gateway: Gateway, wrapper: WrapperPrefix, url: string): string;   // '/files/x' → base/wrapper/files/x
function storeGatewayAsset(ctx: ToolContext, gateway: Gateway, options: {
  wrapper: WrapperPrefix; url: string; kind: ArtifactKind; filename?: string; metadata?: Record<string, unknown>;
}): Promise<StoredMedia>;     // { type:'file', artifactId, filename, mimeType, size, previewable }
function artifactAsDataUri(ctx: ToolContext, artifactId: string): Promise<string>;   // 'data:image/png;base64,…'
```

#### Chat, search, and research (`chat.ts`)

```ts
// Four chat providers used to live here. The chat nodes went (2026-09-18) and
// Google AI Mode with them (2026-09-19); what remains is the one place the lab
// still asks the gateway for words — the Gemini rewrite of a refused prompt.
interface GatewayAnswer { text: string; model: string; conversationId: string | null; sources: GatewaySource[]; account: string | null }
interface GatewaySource { title: string; url: string; snippet: string; source: string; publishedAt: string | null }

function geminiGenerate(ctx, gateway, options: { prompt: string; model: 'gemini-pro' | 'gemini-flash' | 'gemini-flash-lite';
  account?; timeoutMs? }): Promise<GatewayAnswer & { thoughts: string | null; assets: { kind: string; url: string }[] }>;
function normaliseSources(links): GatewaySource[];                // every spelling of a citation → one shape
function requireAnswer(text: string, wrapper: string): void;       // throws on '' — an empty answer is a failure
```

#### Health, capacity, and models (`health.ts`, `models.ts`, `rotation.ts`)

```ts
function readHealth(ctx: GatewayDeps, gateway: Gateway): Promise<HealthBody>;                  // GET /health
function readAccounts(ctx, gateway, wrapper): Promise<AccountsBody>;                           // GET /{w}/v1/accounts
function gatewayHealth(ctx: GatewayDeps, gateway: Gateway): Promise<GatewayHealth>;            // merged view
function suggestedLaneSlots(health: GatewayHealth): Partial<Record<WrapperPrefix, number>>;    // credential "Test"

function readFlowOptions(ctx: GatewayDeps, gateway: Gateway): Promise<FlowOptions>;            // GET /flow/v1/options (slow)
const FLOW_FALLBACK: Record<'video' | 'image', Record<string, FlowSetting>>;                    // immediate dropdown values
function flowOptionValue(control: string, label: string): string;                              // '4s' → '4', 'x1' → '1'

function withAccountFallback<T extends { account?: string | null }>(ctx: ToolContext, gateway: Gateway, options: {
  wrapper: 'gemini' | 'chatgpt' | 'flow'; label: string; run: (account: string | null) => Promise<T>;
  isHiccup?: (result: T) => boolean; walkOn?: (error: unknown) => boolean; maxAttempts?: number;   // default 4
}): Promise<{ result: T; account: string | null; attempts: number }>;
```

#### Errors and contract (`errors.ts`, `contract.ts`)

```ts
interface GatewayFailure { status: number; code: string | null; detail: string; param: string | null;
  retryAfterMs: number | null; jobId: string | null }
function parseFailure(status, headers, text): GatewayFailure;          // both body shapes; never throws
function classifyFailure(failure: GatewayFailure, options: { wrapper; path; baseUrl; media?; attempt? })
  : ToolPermanentError | ToolTransientError;
function isRetryableCode(code: string | null, media?: boolean): boolean;
function isMediaRoute(path: string): boolean;
function retryAfterMsOf(value: string | null): number | null;
function looksSignedOut(detail: string): boolean;
function isProviderHiccup(text: string): boolean;

// '@homelab/gateway-providers/contract' — for tests
function gatewayPaths(): string[];
function requestSchema(path: string, method?: 'post'): GatewaySchema;
function responseSchema(path: string, method?: 'get' | 'post'): GatewaySchema;
function allowedValues(schema, field): unknown[] | null;
function unknownFields(schema, sent): string[];
function missingFields(schema, sent): string[];
```

### Auth and config

**On the lab side**, credentials are a vault row, never env vars:

| Where | Setting | Example |
|---|---|---|
| Settings → **Gateway** (seeded from `GATEWAY_URL` / `GATEWAY_API_KEY` on a deployed lab; **Add gateway** for another) | `baseUrl` (not secret) | `http://127.0.0.1:8000` locally, `https://gateway.<domain>` in prod, no trailing path |
| same | `apiKey` (secret, AES-256-GCM sealed) | the gateway's `WRAPPER_API_KEY`, e.g. `wk_****` |
| same | pool lanes (`poolLanes`) | `gemini 2 · flow 1 · chatgpt 1 · qwen 1 · health 4`. **Test** suggests these from the live roster. `poolSlots: 0` keeps the credential out of every lane. |
| a node's **AI gateway** field | optional credential id | Leave it empty and the scheduler assigns one (`ctx.assignedCredentialId`). |
| `.env` | `HTTP_ALLOWED_HOSTS` | `"127.0.0.1"`, needed **only** for a gateway on a private or loopback address |
| `.env` | `APIWRAPPER_POLL_INTERVAL_MS` | `10000` (default) |
| `.env` | `APIWRAPPER_FLOW_PACING_MS` | `30000` (default, ±50 %), or `0` to disable |

The credential is opened in the worker at execute time with
`ctx.credentials.get(id, 'api-wrapper')` and sent as the `x-api-key` header.
It's never sent to a third-party host: a Google-hosted `https://…` asset URL
is fetched without the key.

**On the gateway side** (its `.env`, read with a bare `os.getenv`, so the
systemd unit does `set -a; . ./.env`):

| Variable | Why |
|---|---|
| `WRAPPER_API_KEY` | Blank means every generation route is open. Required before publishing through a tunnel. |
| `PUBLIC_BASE_URL=https://gateway.<domain>` | Without it, asset URLs point at `127.0.0.1`. |

Provider logins (Google, Qwen, OpenAI) **never** reach the lab. They're
cookies in browser profiles on the gateway machine.

### Concrete usage examples

#### Example A: a video generation, end to end (as a tool's `execute`)

This is a condensed version of what `tools/gateway/src/video.ts`
(`submitAndStore`) actually does:

```ts
import {
  resolveGateway, submitOrResume, pollVideoJob, assetsOf, pickAsset, storeGatewayAsset,
  type GatewayVideoJob,
} from '@homelab/gateway-providers';
import { ToolPermanentError, type ToolContext } from '@homelab/tool-sdk';

export async function renderFlowClip(ctx: ToolContext, credentialId: string | undefined, prompt: string) {
  const gateway = await resolveGateway(ctx, credentialId);           // vault → { baseUrl, apiKey }

  const submitted = await submitOrResume<GatewayVideoJob>(ctx, gateway, {
    wrapper: 'flow',
    path: '/v1/video',
    label: 'Flow text to video',
    body: {
      prompt,
      model: 'Veo 3.1 - Fast',   // a Veo model: always a clip, and it refuses duration/resolution
      aspect_ratio: '16:9',
      output_count: 1,           // always sent: Flow's composer is sticky and bills per take
      mode: 'direct',            // agent mode waits for a click nobody can give
    },
  });                                                                  // checkpoint saved before this returns

  const finished = await pollVideoJob(ctx, gateway, {
    wrapper: 'flow', jobId: submitted.jobId, timeoutMs: 25 * 60_000, label: 'Flow text to video',
  });

  const asset = pickAsset(assetsOf(finished), 'video');
  if (!asset) throw new ToolPermanentError(`Job ${submitted.jobId} completed without a clip.`);

  const video = await storeGatewayAsset(ctx, gateway, {
    wrapper: 'flow', url: asset.url, kind: 'VIDEO',
    metadata: { provider: 'flow', prompt, gatewayJobId: submitted.jobId },
  });
  return { video, artifactId: video.artifactId, gatewayJobId: submitted.jobId, resumed: submitted.resumed };
}
```

**The requests it produces, and the responses** (real bodies from
`fixtures/flow/video*.json`, recorded 2026-09-10; this particular recording
used Flow's own settings rather than a named model):

```http
POST http://127.0.0.1:8000/flow/v1/video
x-api-key: ****
content-type: application/json

{"prompt":"A paper boat drifting down a rain gutter, close up, slow push in.",
 "mode":"direct","duration":4,"resolution":"360p","aspect_ratio":"16:9","output_count":1}

HTTP/1.1 202
{"id":"d3a197b1-63af-40e5-b3af-2fffddcaa196","status":"queued",
 "prompt":"A paper boat drifting down a rain gutter, close up, slow push in.",
 "account":"utsj5yh1-profile-2","text":null,"assets":[],"error":null}
```

```http
GET http://127.0.0.1:8000/flow/v1/video/d3a197b1-63af-40e5-b3af-2fffddcaa196     (every ~10 s ±30 %)

HTTP/1.1 200   {"id":"d3a197b1-…","status":"running","account":"utsj5yh1-profile-2","assets":[],…}
…
HTTP/1.1 200   {"id":"d3a197b1-…","status":"completed","account":"utsj5yh1-profile-2",
                "text":"Paper boat drifting down gutter",
                "assets":[{"url":"/files/47e805255fea4c4784320935ea12ba40.mp4",
                           "revised_prompt":"Paper boat drifting down gutter"}],"error":null}
```

```http
GET http://127.0.0.1:8000/flow/files/47e805255fea4c4784320935ea12ba40.mp4        (assetUrl adds the /flow prefix)
x-api-key: ****
→ 200 video/mp4, streamed straight into MinIO under artifacts/<jobId>/<artifactId>/…
```

The function then returns:

```json
{ "video": { "type": "file", "artifactId": "cmf8…", "filename": "47e805255fea4c4784320935ea12ba40.mp4",
             "mimeType": "video/mp4", "size": 752113, "previewable": true },
  "artifactId": "cmf8…", "gatewayJobId": "d3a197b1-63af-40e5-b3af-2fffddcaa196", "resumed": false }
```

The worker log for this call:
`POST /flow/v1/video → 202 in 1023ms (account utsj5yh1-profile-2)`.

#### Example B: image + prompt → image

Gemini's and ChatGPT's image routes take an optional source picture (2026-09-19).
The node reads the artifact through `ctx.readArtifact`, inlines it as a
`data:` URI — the gateway cannot fetch from the lab — and sends it beside the
prompt. Flow's and Qwen's routes take no image, so the node's field hides there.

```ts
import { artifactAsDataUri, gatewayRequest, resolveGateway } from '@homelab/gateway-providers';

const gateway = await resolveGateway(ctx, input.credentialId);
const image = await artifactAsDataUri(ctx, artifactId);   // ≤ 32 MB, else ToolPermanentError
const { data } = await gatewayRequest(ctx, gateway, {
  wrapper: 'gemini',
  path: '/v1/image',
  body: { prompt: 'make the sky purple', model: 'gemini-pro', image },
  timeoutMs: 600_000,
});
```

Both wrappers were verified live on 2026-09-19: the same apple scene came back
green on a blue plate from each.

#### Example C: a health gate before spending quota

```ts
import { resolveGateway, gatewayHealth } from '@homelab/gateway-providers';

const health = await gatewayHealth(ctx, await resolveGateway(ctx, undefined));
const missing = (['gemini', 'flow'] as const).filter((w) => !health.providers[w].ready || health.providers[w].usable === 0);
if (missing.length) throw new ToolPermanentError(`Not ready: ${missing.join(', ')}`);
// health.flowCredits → e.g. 1728 across both Flow accounts
```

This is what `apiwrapper.health` with `require: ['gemini', 'flow']` does as
the first node of every content template.

### Error handling

Every non-2xx answer goes through `parseFailure` (which reads both the
FastAPI `{detail, code}` and the OpenAI-shaped `{error:{message,code,param}}`
body shapes, plus `Retry-After`) and then `classifyFailure`. The result is a
`ToolTransientError` (the worker re-admits it after
`max(retryAfterMs, tool backoff)`, jittered) or a `ToolPermanentError` with a
`remediation`. The parsed failure stays attached to the error
(`gatewayFailureOf(err)`), so nodes can report the `code`.

| Gateway answer | Classified | Retry wait | Meaning |
|---|---|---|---|
| Connection refused / no answer | transient | tool backoff | Gateway down or restarting, or `HTTP_ALLOWED_HOSTS` missing for a private host. |
| `401 signed_out`, or a 5xx whose detail is a sign-in page | **permanent** | none | Every account for that provider is signed out. Sign in on the gateway machine. |
| `401 invalid_api_key`, `401`, `403` | permanent | none | The credential key doesn't match `WRAPPER_API_KEY`. |
| `429 rate_limited` | transient | **≥ 60 s** | Quota used up for now. |
| `blocked` | transient | **≥ 60 s** | Provider challenge. The gateway benches the account for ~45 minutes and moves on. |
| `503 busy` | transient | `Retry-After` or 5·2^attempt s | The lane allows more concurrency than the gateway does. Lower the lane slots. |
| `503 provider_unavailable` / `no_account` / `browser` | transient | `Retry-After` or 5·2^attempt s | Nothing was submitted, so it's safe to retry. |
| `504 timeout` / `502 upstream_error` on a **chat** route | transient | `Retry-After` or 5·2^attempt s | |
| `504` / `502` on a **media** route | **permanent** | none | The generation may already have been billed. A Flow `/video/generate` 504 names the job to poll. |
| `422` on media where the provider says "try again" | transient | 15 s | Account-specific hiccup. `withAccountFallback` tries other accounts first. |
| `400` / `422` otherwise | permanent | none | Bad parameters (`param` is named) or no media for this prompt. |
| `model_not_found` / `conversation_not_found` / `context_length_exceeded` / `unsupported_content` | permanent | none | Change the model, clear `chatId`, shorten the input, or send text only. |
| `404` on a route | permanent | none | Route missing on this gateway build. |
| **Poll:** `404` on a known job id | transient | 15 s | The gateway restarted and lost the job. The checkpoint is cleared and it's resubmitted once. |
| **Poll:** any other failed read | keep waiting | poll interval | The node's own deadline (25 min for video) ends the wait. |
| Job `failed` / `timed_out` | permanent | none | The provider's reason, verbatim. The checkpoint is cleared. |
| 2xx with empty text | permanent | none | `requireAnswer`: an empty answer means the page never rendered one. |

**Worked example: `503 busy`**

```http
POST /gemini/v1/image  → 503
Retry-After: 30
{"detail":"All gemini slots stayed busy for 120s","code":"busy"}
```

```ts
const failure = parseFailure(503, { 'retry-after': '30' }, body);
// { status: 503, code: 'busy', detail: 'All gemini slots…', param: null, retryAfterMs: 30000, jobId: null }

classifyFailure(failure, { wrapper: 'gemini', path: '/v1/image', baseUrl: 'http://127.0.0.1:8000' });
// → ToolTransientError('Every Gemini slot on the gateway stayed busy for the whole queue wait.', {
//      retryAfterMs: 30000,
//      remediation: 'The scheduler lane for this provider allows more at once than the gateway does. Lower its slots in Settings → Integrations, or add an account to the gateway.' })
```

The job goes back to `QUEUED`, waits at least 30 s, passes through admission
again, and retries within `retry.attempts`. The worker log reads
`POST /gemini/v1/image → 503 busy in 120034ms, Retry-After 30s: All gemini slots…`.

(The body text above is illustrative; the `code`-to-class mapping is exactly
what `errors.ts` implements.)

**Worked example: a gone conversation** (real fixture,
`fixtures/gemini/conversation.gone.json`):

```http
POST /gemini/v1/chat/completions  {"conversation_id":"conv_3370c62d…","messages":[…]}
→ 404 {"error":{"message":"No conversation 'conv_3370c62d…'. …","type":"invalid_request_error",
               "code":"conversation_not_found","param":"conversation_id"},
       "detail":"No conversation 'conv_3370c62d…'. …","code":"conversation_not_found"}
```

This becomes a `ToolPermanentError("That conversation no longer exists on the
gateway: …")` with the remediation "Clear the conversation id on this node to
start a new one. A conversation belongs to the provider it was created
under."

**Timeouts.** Each call has its own budget (the table under
[Interface](#core-types-and-transport-gatewayts)). A poll deadline is
permanent but **keeps the checkpoint**, so an operator's *Retry failed nodes*
collects a slow render rather than ordering another one.

**Rate limiting.** The wrapper doesn't throttle; that's the scheduler's job.
Each provider is its own pool lane (`api-wrapper:flow`, …, `docs/adr/0021`),
Flow submissions are paced (`APIWRAPPER_FLOW_PACING_MS`), and `429` / `blocked`
waits at least 60 s.

### Extending it

Before touching anything, refresh the contract. The gateway is a moving
target:

```bash
pnpm --filter @homelab/gateway-providers gateway:contract   # copy ../gateway/openapi.json
pnpm --filter @homelab/gateway-providers test               # failures = what already drifted
```

**A worked example — the source image on the image routes (2026-09-19).**
The gateway side added an optional `image` to `POST /gemini/v1/image` and
`POST /chatgpt/v1/images/generations` (`gateway/src/wrappers/{gemini,chatgpt}`),
regenerated `openapi.json`, and the lab side then: refreshed the contract copy,
added a `contract.test.ts` assertion that exactly those two routes accept
`image`, sent it from `tools/gateway/src/image.ts` only for those providers,
and covered the wire body in `nodes.test.ts`. Read that commit before adding a
route; it touches every layer in the right order.

**Checklist for any new gateway route:**

- [ ] Refresh `openapi.json` first; send only fields that exist in its request schema.
- [ ] Use `callGateway` / `gatewayRequest`, never `ctx.http` directly and never `fetch`.
- [ ] Async route? Use `submitOrResume` + `pollGatewayJob` so a retry resumes rather than pays again.
- [ ] Quota-bound route? Add its path to `isMediaRoute`, so 502/504 become permanent.
- [ ] Returns a file? `storeGatewayAsset`, and `pickAsset` by kind if the job can return several.
- [ ] Give it its own timeout constant, just above the gateway's own.
- [ ] Contract test, fixture, and one `verify:gateway` pass.

---

## 2. Guarded HTTP client (`@homelab/http-client`, `ctx.http`)

- **What it wraps:** Node's HTTP client (undici). It's the **one** outbound
  client every tool and provider uses. It exists so that SSRF policy, redirect
  limits, size caps, timeouts, and cancellation are enforced in one place, at
  connect time, for every node (`docs/http-safety.md`). A tool that reaches
  for global `fetch` opts out of all of it.
- **Interface:**
  ```ts
  interface HttpClient { request(url: string, options?: HttpRequestOptions): Promise<HttpResponse> }
  interface HttpRequestOptions { method?; headers?; body?: string | Buffer | Readable; timeoutMs?;
    maxRedirects?; maxResponseBytes?; signal?: AbortSignal; stream?: boolean }
  interface HttpResponse { status; statusText; headers; url; redirects: {url,status}[]; durationMs; body?: Buffer; stream?: Readable }
  class GuardedHttpClient implements HttpClient { constructor(options?: { policy?: SsrfPolicy; timeoutMs?; maxRedirects?; maxResponseBytes? }) }
  function loadSsrfPolicy(env?: NodeJS.ProcessEnv): SsrfPolicy;   // { allowPrivateNetworks, allowedHosts }
  // defaults: 30 s timeout, 5 redirects, 64 MiB response
  ```
- **Auth and config:** no auth of its own; callers add headers.
  `HTTP_ALLOW_PRIVATE_NETWORKS` (default false) and `HTTP_ALLOWED_HOSTS`
  (e.g. `"127.0.0.1,*.internal.lan"`) form an **exemption list for private
  addresses**, not an outbound allowlist.
- **Usage:**
  ```ts
  const res = await ctx.http.request('https://api.open-meteo.com/v1/forecast?latitude=18.52&longitude=73.85&current=temperature_2m',
    { signal: ctx.signal, timeoutMs: 10_000 });
  // → { status: 200, headers: {'content-type':'application/json; …'}, body: <Buffer …>, redirects: [], durationMs: 212, … }
  ```
- **Error handling:** `HttpBlockedError` (with a `reason`) for a private,
  loopback, or link-local target, **including literal IPs**, which are
  checked at the URL level because they never trigger a DNS lookup (this is
  how `169.254.169.254` was once reachable). Also
  `HttpResponseTooLargeError(maxBytes)`, `HttpTooManyRedirectsError`, and
  aborts on `ctx.signal`. Every redirect hop is re-checked.
- **Extending:** add policy in `src/ssrf.ts` (`blockedReason`, `checkUrl`)
  with a test in `ssrf.test.ts`. Never add a second client.

---

## 3. AI providers (`@homelab/ai-providers`)

- **What it wraps:** Groq (`https://api.groq.com/openai/v1/...`) and
  Cloudflare Workers AI, both through an OpenAI-compatible core
  (`openai-compatible.ts`). The wrapper exists to normalise **model tier**
  (`free | paid | unknown`) at each adapter, because no two providers
  describe pricing the same way, and to turn each provider's own error
  wording into permanent or transient errors with the right advice.
- **Interface:**
  ```ts
  interface AIProvider {
    id: string; label: string; documentationUrl: string; pricingUrl?: string;
    capabilities: { chat; reasoning; vision; json; streaming: boolean };
    models: readonly ModelDefinition[];
    discovery: 'none' | 'open' | 'keyed';
    listModels?(ctx: ProviderCtx): Promise<ModelDefinition[]>;
    complete(request: CompletionRequest, ctx: ProviderCtx): Promise<CompletionResponse>;
  }
  interface CompletionRequest { model; system?; prompt; temperature?; maxOutputTokens?; responseFormat?: 'text'|'json';
    jsonSchema?; images?; stop? }
  interface CompletionResponse { text; model; provider; usage?; finishReason?; tier: ModelTier; detail }
  interface ProviderCtx { http: HttpClient; credentials: Record<string, string>; signal?: AbortSignal }
  const AI_PROVIDERS: readonly AIProvider[];   function aiProvider(id: string): AIProvider | undefined;
  function discoverModels(...); function allModels(): ModelOptionEntry[];
  ```
- **Auth and config:** a vault credential of type `groq` or `cloudflare`
  (`apiKey`, plus the account id for Cloudflare), passed in as
  `ctx.credentials`. Groq sends `Authorization: Bearer <key>`.
- **Usage:**
  ```ts
  import { aiProvider } from '@homelab/ai-providers';
  const groq = aiProvider('groq')!;
  const out = await groq.complete(
    { model: 'openai/gpt-oss-20b', system: 'Answer in one line.', prompt: 'What is BullMQ?', maxOutputTokens: 60 },
    { http: ctx.http, credentials: await ctx.credentials.get(input.apiKey, 'groq'), signal: ctx.signal },
  );
  // → POST https://api.groq.com/openai/v1/chat/completions  Authorization: Bearer ****
  //     {model, messages:[{role:'system',…},{role:'user',…}], max_tokens:60, …}
  // ← { text: 'BullMQ is a Redis-backed job queue for Node.js.', model: 'openai/gpt-oss-20b', provider: 'groq',
  //     usage: { inputTokens: 24, outputTokens: 12 }, tier: 'free', … }
  ```
  `openai/gpt-oss-20b` is one of the ids seeded in `groq.ts`. The response
  values are illustrative. `pnpm verify:nodes groq` compares the seeds with
  the account's live model list.
- **Error handling** (`assertOk`): the provider's own `describeError` wins
  (e.g. "this model needs a paid plan"). Otherwise `401`/`403` → permanent
  ("check the credential"), `402` → permanent ("top up, or pick a free
  model"), `429` → transient with an operator hint, and it doesn't sleep
  while holding a reservation. **Policy:** a `paid` model needs `allowPaid`,
  and an `unknown` tier is always refused. This is enforced in `execute`,
  because graphs can be hand-edited.
- **Extending:** add a provider file implementing `AIProvider` (usually a
  config for `openAiCompatibleComplete`), append it to `AI_PROVIDERS`, and
  add a credential type in `packages/shared/src/credential.ts`. The chat
  nodes (`tools/ai-gateway`) are generated per provider, so no node code
  changes.

---

## 4. Search, stock-media and email providers

These three packages follow the same pattern: a small interface, a registry
array, and a lookup by id. The nodes (`search.web`, `pexels`/`unsplash`,
`email.*`) are generated from the registry.

| | Search (`@homelab/search-providers`) | Stock (`@homelab/stock-providers`) | Email (`@homelab/email-providers`) |
|---|---|---|---|
| **Wraps** | Serper (`https://google.serper.dev/search`), Tavily | Pexels, Unsplash | SMTP (nodemailer-style), Maileroo |
| **Why a wrapper** | One result shape (`title, url, snippet, source, publishedAt`) regardless of vendor; highlight stripping | Normalised assets; Unsplash's required `download_location` ping; each vendor's odd auth | One message shape; address parsing and validation |
| **Interface** | `search(query: SearchQuery, ctx) → SearchResponse` | `search(query, ctx) → StockResponse`, `get(id, kind, ctx) → StockAsset` | `send(message: EmailMessage, ctx) → SendResult` |
| **Auth** | `x-api-key` (Serper) from a `serper` / `tavily` credential | Pexels: bare `Authorization: <key>` (no `Bearer`). Unsplash: `Client-ID <key>` | `smtp` (host, port, user, pass) / `maileroo` (API key) |
| **Errors** | 401/403 permanent, 429 transient | Unsplash 403 means *either* a bad key *or* a spent limit; read `x-ratelimit-remaining` | Auth failures permanent; delivery results reported |
| **Extend** | Add to `SEARCH_PROVIDERS` + credential type | Add to `STOCK_PROVIDERS` + credential type (a node is derived automatically) | Add to the providers list + a `credentialType` node entry |

**Example (search):**

```ts
import { searchProvider } from '@homelab/search-providers';
const res = await searchProvider('serper')!.search(
  { query: 'kaggle t4 bf16', count: 5, safeSearch: 'moderate', freshness: 'month' },
  { http: ctx.http, credentials: await ctx.credentials.get(input.credential, 'serper'), signal: ctx.signal },
);
// → POST https://google.serper.dev/search  x-api-key: ****
//     {"q":"kaggle t4 bf16","num":5,"tbs":"qdr:m"}          (gl/hl added when region/language are set)
// ← { query: 'kaggle t4 bf16', provider: 'serper',
//     results: [{ title: '…', url: 'https://…', snippet: '…', source: 'kaggle.com', publishedAt: undefined }, …] }
```

(`freshnessToTbs` in `serper.ts` maps a freshness value to `qdr:` plus its
first letter: `month` becomes `qdr:m`.)

---

## 5. Kaggle client (`@homelab/kaggle`)

- **What it wraps:** Kaggle's REST API. Kaggle has **no inference API**; the
  only route to a free GPU is to push a notebook, poll `kernels/status`, and
  download `kernels/output`. The wrapper exists to build the notebook
  (`buildNotebook`, with `pipInstall`/`aptInstall` cells), reuse one stable
  kernel slug per kind (`homelab-<kind>`, since REST can't delete kernels),
  and **stamp a run marker** into the notebook, refusing any output whose log
  lacks it. Without that marker, `status`/`output` report the *previous*
  version's result as this run's.
- **Interface:**
  ```ts
  class KaggleClient {
    constructor(http: HttpClient, credentials: { username: string; key: string }, signal?: AbortSignal);
    push(request: KernelPushRequest): Promise<{ url: string; versionNumber: number | null }>;   // POST /kernels/push (slug, newTitle)
    status(owner: string, slug: string): Promise<{ status: KernelStatus; failureMessage: string | null }>;
    output(owner: string, slug: string, pageToken?: string): Promise<KernelOutput>;
  }
  function executeNotebook(options: ExecuteOptions): Promise<ExecutionResult>;  // push → poll → verify marker → download
  function buildNotebook(params, body, deps: { pip; apt; runId }): Notebook;
  const RUN_MARKER_PREFIX = 'homelab-run-id';
  ```
- **Auth and config:** HTTP Basic with the `kaggle.json` username and key,
  from a `kaggle` vault credential (in the worker) or from
  `KAGGLE_USERNAME`/`KAGGLE_KEY` or `~/.kaggle/kaggle.json` (in
  `kaggle:probe`). Each credential with `poolSlots > 0` is one pool worker.
  Kaggle Secrets can only be set in the web UI.
- **Usage:** `pnpm kaggle:probe image sdxl-turbo --prompt "a paper boat" --steps 2`
  drives `executeNotebook` directly (see [`tools.md` A7](tools.md#a7-pnpm-kaggleprobe)).
- **Error handling:** `mapKaggleError` / `notebookFailed` classify API and
  notebook failures. A missing run marker is transient ("Kaggle did not start
  this run"). Traps worth knowing: `kernels/push` takes `slug`/`newTitle`
  (not `id`/`title`), `kernels/list` rejects `mine=true`, there's no cancel
  endpoint, and an unverified account silently has no internet.
- **Extending:** add an adapter in `packages/kaggle/src/adapters` that
  declares its `pipInstall`, `aptInstall`, body, and capability limits (such
  as a video model's frame lattice). Probe it with `kaggle:probe` before
  adding it to a node's model list. Use `float16` + `sdpa` on the T4, and
  keep backticks out of the Python.

---

## 6. Approval providers (`@homelab/approval-providers`)

- **What it wraps:** Discord, through the **Gateway** (an outbound
  WebSocket, so no tunnel is needed) for button clicks, and REST for posting
  the review. It exists so the engine knows nothing about delivery: the
  `approval.request` node is an ordinary tool, and waiting is an engine state
  (`docs/adr/0016`).
- **Interface:**
  ```ts
  interface HumanApprovalProvider {
    id: string; label: string;
    createApproval(request: ApprovalRequestInput, ctx: ProviderContext): Promise<{ channelId; messageId }>;
    cancelApproval(placement, ctx): Promise<void>;
    announceDecision?(placement, outcome: { decision; reviewerName; feedback }, ctx): Promise<void>;
  }
  ```
- **Auth and config:** a `discord` credential (bot token), the review
  channel id on the node, and optional reviewer user and role ids. Only the
  `Guilds` intent is required; **don't** enable `GuildMembers` or
  `MessageContent`, because a privileged intent that isn't approved in the
  portal fails `login()` entirely. The Gateway session lives under the
  worker's leader lock (one session per token), and the worker posts
  decisions to `POST /approvals/:id/decide-external` with `HOMELAB_API_KEY`.
- **Usage:** set `provider: 'discord'` on an `approval.request` node. The bot
  posts the title, context, and up to 10 attachments (anything over
  Discord's size limit becomes a preview), with Approve, Reject, Regenerate,
  and Request changes buttons. Feedback comes from a modal.
- **Error handling:** an unauthorised clicker is refused. Roles are read
  from either a cached `GuildMember` or the raw payload's role-id array,
  because they're spelled differently in each. Timeouts follow the node's
  `onTimeout`.
- **Extending:** implement `HumanApprovalProvider` and register it in
  `packages/approval-providers/src/index.ts` (see `docs/approvals.md` →
  *Adding a provider*).

---

## Related

- [`00-overview.md`](00-overview.md): what the lab is and why the gateway
  exists at all.
- [`tools.md`](tools.md): the nodes built on these wrappers, and the
  `gateway:contract`, `gateway:record`, `verify:gateway`, and `kaggle:probe`
  scripts.
- [`workflow.md`](workflow.md): how these calls are scheduled into pool
  lanes, retried through admission, resumed after a crash, and deployed
  (including the gateway tunnel).
- Repo references: `docs/tools/gateway.md` (per-node behaviour and the
  2026-09-11 verification), `docs/adr/0021` (lanes), `docs/adr/0023`
  (checkpoint), `docs/http-safety.md`, and the gateway's own
  `../gateway/docs/integration.md` (§A4–§A9, the contract this client
  implements).
