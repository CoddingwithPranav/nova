import type {
  FlowCapacityDto,
  ApprovalDto,
  ArtifactDetail,
  ArtifactDto,
  ArtifactListItem,
  ArtifactPage,
  BulkDeleteResult,
  PurgeJobsInput,
  PurgeLogsInput,
  PurgePreview,
  PurgeResult,
  PurgeRunsInput,
  CreateCredentialInput,
  CredentialDto,
  CreateScheduleInput,
  CredentialTypeSpec,
  ListArtifactsQuery,
  ScheduleDto,
  SavedAppDto,
  TimetableInput,
  RefreshArtifactResult,
  ImportWorkflowInput,
  JobDto,
  JobStats,
  LogPage,
  LogQuery,
  ResourceStateDto,
  ReviewerDecision,
  RunWorkflowInput,
  SystemMetrics,
  DeployStatus,
  TestCredentialResult,
  TestNodeResult,
  TemplateSummary,
  ToolDto,
  UpdateCredentialInput,
  UpdateScheduleInput,
  WorkflowDto,
  WorkflowGraph,
  WorkflowNode,
  WorkflowRunDto,
  WorkerPoolDto,
  AccountPerformance,
  ChannelPerformance,
  StorageCleanupInput,
  StorageCleanupPreview,
  StorageCleanupResult,
  PerformanceOverview,
  GrowthReport,
  TrendingMusic,
  ContentIdea,
  IdeasList,
  IdeaStatus,
  ImportReelResult,
  ResearchIdeasResult,
  PostDetail,
  PostDto,
  ProductionSummary,
  StorageStatus,
  AntigravityAccountDto,
  AntigravityLogin,
  AntigravityLoginProfile,
  AntigravityConversationDto,
  AntigravityConversationSummary,
  NovaActivity,
  NovaSaveAnswer,
  NovaConversationDto,
  NovaConversationSummary,
  NovaTurn,
  AntigravityLoginStatus,
  AntigravityReadiness,
  AntigravityTurn,
} from '@homelab/shared';

/**
 * Where the API lives, as far as the browser is concerned.
 *
 * In production this is the *relative* `/api`, because nginx serves the
 * dashboard at `/` and proxies `/api/` to the API with the prefix stripped.
 * Same origin means the session cookie is first-party: no CORS preflight, no
 * `SameSite=None`, and nothing for Safari's tracking prevention to object to.
 * It also makes the dashboard image environment-independent, which matters
 * because `NEXT_PUBLIC_*` is inlined at build time — an absolute URL bakes the
 * hostname into the image.
 *
 * `pnpm dev` keeps the absolute `http://localhost:3001`, where the two are
 * genuinely different origins and CORS applies.
 */
export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

/**
 * The origin the auth routes live on, absolute.
 *
 * Not `API_URL` — Better Auth's `basePath` already carries the `/api` segment,
 * and its client joins `baseURL + basePath`. Passing `/api` here as well would
 * ask for `/api/api/auth`. In development `API_URL` is already an origin with
 * no path, so it is returned as-is.
 */
export function authBaseUrl(): string {
  if (!API_URL.startsWith('/')) return API_URL;
  // Prerendering has no location; the value is only read in the browser.
  if (typeof window === 'undefined') return 'http://localhost:3000';
  return window.location.origin;
}

/**
 * What a purge dialog sends.
 *
 * `limit` is omitted deliberately — it is a ceiling protecting the server, not
 * a control the operator sets, and the schema defaults it.
 */
export type PurgeJobsFilter = Omit<PurgeJobsInput, 'limit'>;
export type PurgeRunsFilter = Omit<PurgeRunsInput, 'limit'>;
export type PurgeLogsFilter = Omit<PurgeLogsInput, 'limit'>;

export interface SandboxRow {
  id: string;
  running: boolean;
  exists: boolean;
  label: string | null;
  createdAt: string | null;
  lastUsedAt: string | null;
  expiresAt: string | null;
  previewPort: number | null;
  previewPath: string | null;
  memoryMb: number | null;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly issues?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${API_URL}${path}`, {
    // Session cookies are set by the API's Better Auth mount, so every call
    // must carry credentials across the origin boundary.
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...init.headers },
    ...init,
  });

  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as {
      message?: string;
      issues?: unknown;
    };
    throw new ApiError(response.status, body.message ?? response.statusText, body.issues);
  }

  return response.status === 204 ? (undefined as T) : ((await response.json()) as T);
}

/**
 * The same credentialed fetch as `request`, but returning the response itself.
 *
 * `request` hard-codes a JSON content type and parses the body; artifact bytes
 * need neither, and a range request needs a header it would not pass through.
 */
async function raw(path: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(`${API_URL}${path}`, { credentials: 'include', ...init });

  if (!response.ok && response.status !== 206) {
    const body = (await response.json().catch(() => ({}))) as { message?: string };
    throw new ApiError(response.status, body.message ?? response.statusText);
  }

  return response;
}

export interface SystemSample {
  id: string;
  cpuPercent: number;
  memoryPercent: number;
  gpuPercent: number | null;
  gpuMemoryMb: number | null;
  diskPercent: number | null;
  createdAt: string;
}

export interface JobListPage {
  jobs: JobDto[];
  nextCursor: string | null;
}

export interface RunListPage {
  runs: WorkflowRunDto[];
  nextCursor: string | null;
}

/** One problem the workflow engine found, keyed to the node that owns it. */
export interface GraphProblem {
  nodeId?: string;
  edgeId?: string;
  field?: string;
  message: string;
}

export interface ResourceState extends ResourceStateDto {
  queue: Record<string, number>;
}

/** Re-exported so pages keep importing their view models from one place. */
export type { ArtifactDetail, ArtifactDto, ArtifactListItem, ArtifactPage };

export interface ApiKeyListItem {
  id: string;
  name: string;
  prefix: string;
  lastUsedAt: string | null;
  createdAt: string;
}

import type {
  DockerPruneResult,
  DockerUsage,
  DriveOverview,
  GatewayImportToken,
  GatewayRoster,
  GatewayAccountCheck,
  GatewayProvider,
  GatewayRestartable,
  GatewaySession,
  GatewaySessionVerdict,
  OpenGatewaySessionInput,
  VerifyPass,
} from '@homelab/shared';
import type { CreateMcpServer, McpConnectOutcome, McpServerDto, UpdateMcpServer } from '@homelab/shared';
import type { ImportReport, LabSettings, LabSettingsUpdate, PostDeletion, PublishingPreview, PublishingUsage, SettingsBackup, SettingsDocument, UpcomingPost } from '@homelab/shared';
import type { BrainGraph, BrainNeuron } from '@homelab/shared';
import type { ChannelDetail, ChannelProfile, ChannelProfileSuggestion, IdeaNiche, SocialPlatform } from '@homelab/shared';
import type { NotificationList } from '@homelab/shared';
import type { AddGatewayChannels, CreateGatewayChannel, GatewayChannels } from '@homelab/shared';
import type { AccountStatus, CreateIdea, IdeasSettings, IdeaTopicsView, ReplaceWithPackResult, SaveStoryboard } from '@homelab/shared';
import type { CreateEditProject, EditProject, EditProjectSummary, ExportEditProject, MediaProbe, UpdateEditProject, Waveform } from '@homelab/shared';
import type { ImportedMusic, MusicList, MusicRights, MusicSource, MusicTrendingList } from '@homelab/shared';

export interface JsonNode {
  path: string;
  key: string;
  kind: 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';
  preview: string;
  children?: JsonNode[];
  childCount?: number;
  truncated?: boolean;
  fileRef?: boolean;
}

export interface OutputSample {
  nodeId: string;
  available: boolean;
  /** Shape hash, for noticing that an upstream output changed. */
  fingerprint: string | null;
  capturedAt: string | null;
  runId: string | null;
  tree: JsonNode | null;
}

/** One Flow account in `GET /gateway/:id/flow-limits`. */
export interface FlowAccountLimit {
  account: string;
  email: string | null;
  /** `busy` while it renders - one clip at a time; there is no pacing. */
  state: 'ready' | 'busy' | 'flagged';
  usable: boolean;
  credits?: number | null;
  flagged_until?: string | null;
  flag_reason?: string | null;
}

export const api = {
  health: () => request<{ status: string; database: string }>('/health'),

  jobs: {
    list: (params: { status?: string; toolId?: string; take?: number; cursor?: string } = {}) => {
      const query = new URLSearchParams();
      if (params.status) query.set('status', params.status);
      if (params.toolId) query.set('toolId', params.toolId);
      if (params.cursor) query.set('cursor', params.cursor);
      query.set('take', String(params.take ?? 50));
      return request<JobListPage>(`/jobs?${query}`);
    },
    get: (id: string) => request<JobDto>(`/jobs/${id}`),
    stats: () => request<JobStats>('/jobs/stats'),
    create: (toolId: string, input: unknown, options: { priority?: number } = {}) =>
      request<JobDto>('/jobs', {
        method: 'POST',
        body: JSON.stringify({ toolId, input, ...options }),
      }),
    cancel: (id: string) => request<JobDto>(`/jobs/${id}/cancel`, { method: 'POST' }),
    retry: (id: string) => request<JobDto>(`/jobs/${id}/retry`, { method: 'POST' }),
    // POST to a literal path rather than DELETE with a body, matching
    // artifacts and workflows. See the controller for why.
    removeMany: (ids: string[]) =>
      request<BulkDeleteResult>('/jobs/bulk-delete', {
        method: 'POST',
        body: JSON.stringify({ ids }),
      }),
    purgePreview: (filter: PurgeJobsFilter) =>
      request<PurgePreview>('/jobs/purge/preview', {
        method: 'POST',
        body: JSON.stringify(filter),
      }),
    purge: (filter: PurgeJobsFilter) =>
      request<PurgeResult>('/jobs/purge', { method: 'POST', body: JSON.stringify(filter) }),
  },

  tools: {
    list: () => request<ToolDto[]>('/tools'),
    get: (id: string) => request<ToolDto>(`/tools/${id}`),
    setEnabled: (id: string, enabled: boolean) =>
      request<ToolDto>(`/tools/${id}`, { method: 'PATCH', body: JSON.stringify({ enabled }) }),
    refreshHealth: () => request<ToolDto[]>('/tools/health/refresh', { method: 'POST' }),
  },

  artifacts: {
    /** Settings → Storage → Clean up: what would go, then go. */
    cleanupPreview: (input: StorageCleanupInput) =>
      request<StorageCleanupPreview>('/artifacts/cleanup/preview', { method: 'POST', body: JSON.stringify(input) }),
    cleanup: (input: StorageCleanupInput) =>
      request<StorageCleanupResult>('/artifacts/cleanup', { method: 'POST', body: JSON.stringify(input) }),
    list: (query: Partial<ListArtifactsQuery> = {}) => {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== '') params.set(key, String(value));
      }
      return request<ArtifactPage>(`/artifacts?${params}`);
    },
    get: (id: string) => request<ArtifactDetail>(`/artifacts/${id}`),

    /**
     * Uploads one file, reporting progress.
     *
     * `XMLHttpRequest` rather than `fetch`, which still has no upload progress
     * event — and a video large enough to want a picker is large enough that a
     * progressless spinner is the wrong answer.
     *
     * No `Content-Type` header: the browser has to set the multipart boundary
     * itself, and naming the type here strips it.
     */
    upload: (file: File, onProgress?: (percent: number) => void) =>
      new Promise<ArtifactDto>((resolve, reject) => {
        const body = new FormData();
        body.append('file', file, file.name);

        const xhr = new XMLHttpRequest();
        xhr.open('POST', `${API_URL}/artifacts/upload`);
        xhr.withCredentials = true;
        xhr.responseType = 'json';

        xhr.upload.addEventListener('progress', (event) => {
          if (event.lengthComputable) {
            onProgress?.(Math.round((event.loaded / event.total) * 100));
          }
        });
        xhr.addEventListener('load', () => {
          const payload = xhr.response as { message?: string } | null;
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve(xhr.response as ArtifactDto);
          } else {
            reject(
              new ApiError(xhr.status, payload?.message ?? (xhr.statusText || 'Upload failed')),
            );
          }
        });
        xhr.addEventListener('error', () =>
          reject(new ApiError(0, 'The upload could not reach the API.')),
        );
        xhr.addEventListener('abort', () => reject(new ApiError(0, 'The upload was cancelled.')));

        xhr.send(body);
      }),

    /** A poster frame for a video; 404 for anything else, so an <img> falls back on error. */
    posterUrl: (id: string) => `${API_URL}/artifacts/${id}/poster`,
    /** The editor's placement data: length, size, streams (docs/editor.md). */
    probe: (id: string) => request<MediaProbe>(`/artifacts/${id}/probe`),
    waveform: (id: string) => request<Waveform>(`/artifacts/${id}/waveform`),
    filmstripUrl: (id: string, frames = 10) => `${API_URL}/artifacts/${id}/filmstrip?frames=${frames}`,
    /**
     * A raw URL, authenticated by the session cookie. Usable as an `<img>`,
     * `<video>` or `<audio>` source; not usable by an API-key client, which
     * cannot set a header on a media element.
     */
    contentUrl: (id: string, download = false) =>
      `${API_URL}/artifacts/${id}/content${download ? '?download=1' : ''}`,

    /** The bytes themselves, so a failure surfaces as an error rather than a file. */
    blob: async (id: string) => (await raw(`/artifacts/${id}/content?download=1`)).blob(),

    /**
     * The head of a text file. Ranged so a multi-gigabyte log does not become a
     * multi-gigabyte string.
     */
    textPreview: async (id: string, maxBytes: number) => {
      const response = await raw(`/artifacts/${id}/content`, {
        headers: { Range: `bytes=0-${maxBytes - 1}` },
      });
      const total = Number(
        response.headers.get('Content-Range')?.split('/')[1] ??
          response.headers.get('Content-Length') ??
          0,
      );
      const text = await response.text();
      return { text, truncated: response.status === 206 && total > maxBytes, total };
    },

    rename: (id: string, filename: string) =>
      request<ArtifactDetail>(`/artifacts/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ filename }),
      }),
    remove: (id: string) => request<{ deleted: boolean }>(`/artifacts/${id}`, { method: 'DELETE' }),
    /** Keep (or unkeep) files: retention then leaves them alone. */
    keep: (ids: string[], kept = true) =>
      request<{ updated: number }>('/artifacts/keep', { method: 'POST', body: JSON.stringify({ ids, kept }) }),
    removeMany: (ids: string[]) =>
      request<BulkDeleteResult>('/artifacts/bulk-delete', {
        method: 'POST',
        body: JSON.stringify({ ids }),
      }),
    refresh: (id: string) =>
      request<RefreshArtifactResult>(`/artifacts/${id}/refresh`, { method: 'POST' }),
  },

  system: {
    metrics: () => request<SystemMetrics>('/system/metrics'),
    deploy: () => request<{ status: DeployStatus | null }>('/system/deploy'),
    history: (hours = 6) => request<SystemSample[]>(`/system/history?hours=${hours}`),
    resources: () => request<ResourceState>('/system/resources'),
    /** The remote worker pools — which accounts exist and which are busy. */
    workers: () => request<WorkerPoolDto[]>('/system/workers'),
    /** Flow's video capacity — the gateway's pacing and what the lab has spent. Cheap. */
    flow: () => request<FlowCapacityDto[]>('/system/flow'),
    /** The slow half: a credit balance per account. Minutes behind a tunnel. */
    flowCredits: (credentialId: string) =>
      request<FlowCapacityDto>(`/system/flow/${credentialId}/credits`, { method: 'POST' }),
    /** What Docker holds on the host, through the housekeeper. */
    docker: () => request<{ configured: boolean; usage: DockerUsage | null; notice: string | null }>('/system/docker'),
    /** Reclaim build cache and dangling images. Never volumes, never a tagged image. */
    pruneDocker: () => request<DockerPruneResult>('/system/docker/prune', { method: 'POST' }),
  },

  workflows: {
    list: () => request<WorkflowDto[]>('/workflows'),
    get: (id: string) => request<WorkflowDto>(`/workflows/${id}`),
    create: (body: { name: string; description?: string; graph?: WorkflowGraph }) =>
      request<WorkflowDto>('/workflows', { method: 'POST', body: JSON.stringify(body) }),
    update: (
      id: string,
      body: { name?: string; description?: string | null; graph?: WorkflowGraph },
    ) => request<WorkflowDto>(`/workflows/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
    remove: (id: string) => request<{ deleted: boolean }>(`/workflows/${id}`, { method: 'DELETE' }),
    /**
     * One request rather than N. A loop of DELETEs from the browser can be
     * interrupted halfway, leaving nobody able to say which ones went.
     */
    removeMany: (ids: string[]) =>
      request<BulkDeleteResult>('/workflows/bulk-delete', {
        method: 'POST',
        body: JSON.stringify({ ids }),
      }),
    duplicate: (id: string) =>
      request<WorkflowDto>(`/workflows/${id}/duplicate`, { method: 'POST' }),
    exportOne: (id: string) => request<ImportWorkflowInput>(`/workflows/${id}/export`),
    import: (body: ImportWorkflowInput) =>
      request<WorkflowDto>('/workflows/import', { method: 'POST', body: JSON.stringify(body) }),
    /** Checks a graph without saving, so the editor can warn while you build. */
    validate: (graph: WorkflowGraph) =>
      request<{ valid: boolean; problems: GraphProblem[] }>('/workflows/validate', {
        method: 'POST',
        body: JSON.stringify(graph),
      }),
    publishingPreview: (id: string) => request<PublishingPreview[]>(`/workflows/${id}/publishing-preview`),
    run: (id: string, body: Partial<RunWorkflowInput> = {}) =>
      request<{ runId: string; status: string; warnings?: string[] }>(`/workflows/${id}/run`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    /**
     * What a node last actually produced, as a tree the picker can walk.
     *
     * Derived from the latest completed run rather than the tool's schema,
     * which is what makes a value inside an array selectable at all.
     */
    /**
     * Runs exactly one node, as an ordinary job.
     *
     * Not `run` with a node id: this saves nothing, versions nothing, creates
     * no WorkflowRun and executes no ancestors. The node travels in the body,
     * so what runs is what is on the canvas — unsaved and unattached included
     * (ADR 0017).
     */
    testNode: (id: string, node: WorkflowNode, input?: unknown) =>
      request<TestNodeResult>(
        `/workflows/${id}/nodes/${encodeURIComponent(node.id)}/test`,
        {
          method: 'POST',
          body: JSON.stringify({ node, ...(input === undefined ? {} : { input }) }),
        },
      ),

    outputSample: (id: string, nodeId: string) =>
      request<OutputSample>(
        `/workflows/${id}/nodes/${encodeURIComponent(nodeId)}/output-sample`,
      ),
  },

  runs: {
    list: (params: { workflowId?: string; status?: string; take?: number } = {}) => {
      const query = new URLSearchParams();
      if (params.workflowId) query.set('workflowId', params.workflowId);
      if (params.status) query.set('status', params.status);
      query.set('take', String(params.take ?? 50));
      return request<RunListPage>(`/runs?${query}`);
    },
    get: (id: string) => request<WorkflowRunDto>(`/runs/${id}`),
    publishingPreview: (id: string) => request<PublishingPreview[]>(`/runs/${id}/publishing-preview`),
    stats: () => request<Record<string, number>>('/runs/stats'),
    cancel: (id: string) => request<WorkflowRunDto>(`/runs/${id}/cancel`, { method: 'POST' }),
    /** Re-runs the failed nodes and their collateral, keeping every completed output. */
    retryFailed: (id: string) =>
      request<WorkflowRunDto>(`/runs/${id}/retry-failed`, { method: 'POST' }),
    /** Takes every file the run made out of the Bin's one-day clock. */
    keepFiles: (id: string) => request<{ updated: number }>(`/runs/${id}/keep-files`, { method: 'POST' }),
    removeMany: (ids: string[]) =>
      request<BulkDeleteResult>('/runs/bulk-delete', {
        method: 'POST',
        body: JSON.stringify({ ids }),
      }),
    purgePreview: (filter: PurgeRunsFilter) =>
      request<PurgePreview>('/runs/purge/preview', {
        method: 'POST',
        body: JSON.stringify(filter),
      }),
    purge: (filter: PurgeRunsFilter) =>
      request<PurgeResult>('/runs/purge', { method: 'POST', body: JSON.stringify(filter) }),
  },

  logs: {
    query: (params: Partial<LogQuery> = {}) => {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== '') query.set(key, String(value));
      }
      return request<LogPage>(`/logs?${query}`);
    },
    removeMany: (ids: string[]) =>
      request<BulkDeleteResult>('/logs/bulk-delete', {
        method: 'POST',
        body: JSON.stringify({ ids }),
      }),
    purgePreview: (filter: PurgeLogsFilter) =>
      request<PurgePreview>('/logs/purge/preview', {
        method: 'POST',
        body: JSON.stringify(filter),
      }),
    purge: (filter: PurgeLogsFilter) =>
      request<PurgeResult>('/logs/purge', { method: 'POST', body: JSON.stringify(filter) }),
  },

  /** The Coding agents page (docs/coding-agents.md). */
  codingAgents: {
    status: () => request<{ configured: boolean; ok: boolean; sandboxes: number; max: number | null; message: string | null }>('/coding-agents/status'),
    sandboxes: () => request<SandboxRow[]>('/coding-agents/sandboxes'),
    files: (id: string) => request<{ path: string; size: number; modifiedAt: string }[]>(`/coding-agents/sandboxes/${id}/files`),
    touch: (id: string, hours: number) => request<void>(`/coding-agents/sandboxes/${id}/touch`, { method: 'POST', body: JSON.stringify({ hours }) }),
    remove: (id: string) => request<void>(`/coding-agents/sandboxes/${id}`, { method: 'DELETE' }),
    startCodexLogin: () => request<{ id: string }>('/coding-agents/codex/login', { method: 'POST' }),
    codexLogin: (id: string, credentialId?: string) =>
      request<{ url: string | null; code: string | null; done: boolean; failed: boolean; credentialId: string | null; account: string | null }>(
        `/coding-agents/codex/login/${id}${credentialId ? `?credentialId=${encodeURIComponent(credentialId)}` : ''}`,
      ),
    endCodexLogin: (id: string) => request<void>(`/coding-agents/codex/login/${id}`, { method: 'DELETE' }),
    importCodex: (authJson: string, credentialId?: string) =>
      request<{ credentialId: string; account: string | null }>('/coding-agents/codex/import', { method: 'POST', body: JSON.stringify({ authJson, ...(credentialId ? { credentialId } : {}) }) }),
    /** A preview's address in the browser: the API's own origin plus the capability path. */
    previewUrl: (previewPath: string) => `${API_URL}/${previewPath}`,
  },
  credentials: {
    /** The provider catalogue: what can be configured and which fields it needs. */
    types: () => request<CredentialTypeSpec[]>('/credentials/types'),
    /** Masked summaries only — the API never returns a stored secret. */
    list: (type?: string) =>
      request<CredentialDto[]>(`/credentials${type ? `?type=${encodeURIComponent(type)}` : ''}`),
    get: (id: string) => request<CredentialDto>(`/credentials/${id}`),
    create: (body: CreateCredentialInput) =>
      request<CredentialDto>('/credentials', { method: 'POST', body: JSON.stringify(body) }),
    update: (id: string, body: UpdateCredentialInput) =>
      request<CredentialDto>(`/credentials/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),
    test: (id: string) =>
      request<TestCredentialResult>(`/credentials/${id}/test`, { method: 'POST' }),
    /** Clears a policy-risk bench. No auto-release — this is the only way one lifts. */
    unban: (id: string) =>
      request<CredentialDto>(`/credentials/${id}/unban`, { method: 'POST' }),
    remove: (id: string) =>
      request<{ deleted: true; usedBy: string[] }>(`/credentials/${id}`, { method: 'DELETE' }),
    usages: (id: string) => request<{ workflows: string[] }>(`/credentials/${id}/usages`),
  },

  auth: {
    /**
     * Read before anyone is signed in, so the sign-in page can hide a door
     * that is locked rather than let the operator walk into it.
     */
    config: () => request<{ signupEnabled: boolean; demo?: { email: string; password: string } | null }>('/auth-config'),
  },

  automation: {
    /** The dashboard header's emergency stop: turns off `automation.enabled` and cancels everything in flight. */
    stop: () => request<{ cancelledRuns: number; cancelledJobs: number }>('/automation/stop', { method: 'POST' }),
    /** Only lets new work through again — never resurrects what `stop` cancelled. */
    resume: () => request<void>('/automation/resume', { method: 'POST' }),
  },

  settings: {
    /** Settings → Places' search: a city name to candidates with their zones. */
    searchPlaces: (q: string) =>
      request<{ data: Array<{ name: string; region: string | null; country: string | null; latitude: number; longitude: number; timezone: string }> }>(
        `/settings/places/search?q=${encodeURIComponent(q)}`,
      ),
    /** A browser position to a named place with its zone. */
    reversePlace: (latitude: number, longitude: number) =>
      request<{ name: string; region: string | null; country: string | null; latitude: number; longitude: number; timezone: string }>(
        `/settings/places/reverse?lat=${latitude}&lon=${longitude}`,
      ),
    /**
     * POST, not GET: an export with secrets is a body full of live API keys,
     * and a GET would put it in browser history and any proxy log en route.
     */
    exportAll: (includeSecrets: boolean) =>
      request<SettingsDocument>('/settings/export', {
        method: 'POST',
        body: JSON.stringify({ includeSecrets }),
      }),
    import: (document: unknown, mode: 'merge' | 'overwrite', dryRun: boolean) =>
      request<ImportReport>('/settings/import', {
        method: 'POST',
        body: JSON.stringify({ document, mode, dryRun }),
      }),
    /** Stored snapshots of the Settings page, sealed on the server. */
    backups: {
      list: () => request<SettingsBackup[]>('/settings/backups'),
      create: () => request<SettingsBackup>('/settings/backups', { method: 'POST' }),
      /** POST: a snapshot with secrets is a disclosure, like the export. */
      document: (id: string, includeSecrets: boolean) =>
        request<SettingsDocument>(`/settings/backups/${id}/export`, {
          method: 'POST',
          body: JSON.stringify({ includeSecrets }),
        }),
      restore: (id: string, mode: 'merge' | 'overwrite', dryRun: boolean) =>
        request<ImportReport>(`/settings/backups/${id}/restore`, {
          method: 'POST',
          body: JSON.stringify({ mode, dryRun }),
        }),
      remove: (id: string) => request<{ deleted: boolean }>(`/settings/backups/${id}`, { method: 'DELETE' }),
    },
    /** Settings → Publishing: the pace per account, and whether intermediates are kept. */
    lab: {
      get: () => request<LabSettings>('/settings/lab'),
      update: (update: LabSettingsUpdate) =>
        request<LabSettings>('/settings/lab', { method: 'PUT', body: JSON.stringify(update) }),
      /** Each social account's posts in the last 24 hours and its next free slot. */
      publishingUsage: () => request<PublishingUsage[]>('/settings/publishing/usage'),
      publishingUpcoming: () => request<UpcomingPost[]>('/settings/publishing/upcoming'),
    },
  },

  templates: {
    /** Summaries only — the gallery renders no graphs. */
    list: () => request<TemplateSummary[]>('/templates'),
    install: (id: string) =>
      request<{ workflow: WorkflowDto; afterInstall: string[] }>(`/templates/${id}/install`, {
        method: 'POST',
      }),
  },

  /** Saved mini apps (docs/tools/product.md, Apps). The HTML is the artifact's own content. */
  savedApps: {
    list: () => request<SavedAppDto[]>('/saved-apps'),
    save: (artifactId: string, name?: string) =>
      request<SavedAppDto>('/saved-apps', { method: 'POST', body: JSON.stringify({ artifactId, ...(name ? { name } : {}) }) }),
    rename: (id: string, name: string) => request<SavedAppDto>(`/saved-apps/${id}`, { method: 'PATCH', body: JSON.stringify({ name }) }),
    remove: (id: string) => request<{ deleted: boolean }>(`/saved-apps/${id}`, { method: 'DELETE' }),
    opened: (id: string) => raw(`/saved-apps/${id}/opened`, { method: 'POST' }).then(() => undefined),
    fix: (id: string, problem: string) => request<SavedAppDto>(`/saved-apps/${id}/fix`, { method: 'POST', body: JSON.stringify({ problem }) }),
    undo: (id: string) => request<SavedAppDto>(`/saved-apps/${id}/undo`, { method: 'POST' }),
    /** The page itself — immutable bytes, cached by the browser and by the query for ever. */
    html: async (artifactId: string) => (await raw(`/artifacts/${artifactId}/content?download=1`)).text(),
  },

  schedules: {
    /** Every schedule in the lab, for the overview. */
    listAll: () => request<ScheduleDto[]>('/schedules'),
    forWorkflow: (workflowId: string) =>
      request<ScheduleDto[]>(`/workflows/${workflowId}/schedules`),
    create: (workflowId: string, body: CreateScheduleInput) =>
      request<ScheduleDto>(`/workflows/${workflowId}/schedules`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    update: (id: string, body: UpdateScheduleInput) =>
      request<ScheduleDto>(`/schedules/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
    /** Runs the workflow now without moving the schedule's next firing. */
    runNow: (id: string) =>
      request<{ runId: string }>(`/schedules/${id}/run-now`, { method: 'POST' }),
    remove: (id: string) =>
      request<{ deleted: boolean }>(`/schedules/${id}`, { method: 'DELETE' }),
    /** Every listed automation as one seat of a rotation. */
    timetable: (body: TimetableInput) =>
      request<ScheduleDto[]>('/schedules/timetable', { method: 'POST', body: JSON.stringify(body) }),
  },

  /** What the lab told you — a published video, with its link and the channel's picture. */
  notifications: {
    list: () => request<NotificationList>('/notifications'),
    /** Seen: the ones named, or every unread one. */
    read: (ids?: string[]) => request<{ updated: number }>('/notifications/read', { method: 'POST', body: JSON.stringify(ids ? { ids } : {}) }),
  },

  approvals: {
    /** The reviewer's queue. Pending only unless `all` is asked for. */
    list: (params: { all?: boolean; workflowRunId?: string } = {}) => {
      const query = new URLSearchParams(
        Object.entries(params)
          .filter(([, value]) => value !== undefined && value !== false)
          .map(([key, value]) => [key, String(value)]),
      ).toString();
      return request<ApprovalDto[]>(`/approvals${query ? `?${query}` : ''}`);
    },
    get: (id: string) => request<ApprovalDto>(`/approvals/${id}`),
    /**
     * Records a decision. Who approved is taken from the session on the
     * server, not sent from here — that is not a claim a client gets to make.
     */
    decide: (id: string, decision: ReviewerDecision, comment?: string) =>
      request<ApprovalDto>(`/approvals/${id}/decide`, {
        method: 'POST',
        body: JSON.stringify({ decision, ...(comment ? { comment } : {}) }),
      }),
  },

  overview: {
    production: () => request<ProductionSummary>('/overview/production'),
    /** What the lab is holding, by tier — the Overview's storage panel. */
    storage: () => request<StorageStatus>('/overview/storage'),
    /** The Google Drive account behind the archive tier. */
    drive: () => request<DriveOverview>('/overview/drive'),
  },

  /** The editor's projects (docs/editor.md). */
  editor: {
    list: () => request<EditProjectSummary[]>('/editor/projects'),
    get: (id: string) => request<EditProject>(`/editor/projects/${id}`),
    create: (input: Partial<CreateEditProject>) => request<EditProject>('/editor/projects', { method: 'POST', body: JSON.stringify(input) }),
    update: (id: string, input: UpdateEditProject) => request<EditProject>(`/editor/projects/${id}`, { method: 'PUT', body: JSON.stringify(input) }),
    remove: (id: string) => request<{ deleted: boolean }>(`/editor/projects/${id}`, { method: 'DELETE' }),
    export: (id: string, input: Partial<ExportEditProject> = {}) => request<JobDto>(`/editor/projects/${id}/export`, { method: 'POST', body: JSON.stringify(input) }),
    music: {
      search: (q: string, rights: MusicRights = 'all', page = 1) => request<MusicList>(`/editor/music/search?${new URLSearchParams({ q, rights, page: String(page) })}`),
      trending: (list: MusicTrendingList, genre?: string) => request<MusicList>(`/editor/music/trending?${new URLSearchParams({ list, ...(genre ? { genre } : {}) })}`),
      import: (source: MusicSource, id: string) => request<ImportedMusic>('/editor/music/import', { method: 'POST', body: JSON.stringify({ source, id }) }),
    },
  },

  ideas: {
    list: (query: { niche?: string; status?: IdeaStatus[]; limit?: number } = {}) => {
      const params = new URLSearchParams();
      if (query.niche) params.set('niche', query.niche);
      for (const status of query.status ?? []) params.append('status', status);
      if (query.limit) params.set('limit', String(query.limit));
      const suffix = params.toString();
      return request<IdeasList>(`/ideas${suffix ? `?${suffix}` : ''}`);
    },
    setStatus: (id: string, status: IdeaStatus) =>
      request<ContentIdea>(`/ideas/${id}/status`, { method: 'POST', body: JSON.stringify({ status }) }),
    research: (nicheKey?: string) =>
      request<ResearchIdeasResult>('/ideas/research', { method: 'POST', body: JSON.stringify(nicheKey ? { nicheKey } : {}) }),
    /** "Make something inspired by this Reel" — a run id to poll; the idea lands once it completes. `nicheKey` unset: a topic is created once the review is approved. */
    importReel: (url: string, nicheKey?: string) =>
      request<ImportReelResult>('/ideas/import-reel', { method: 'POST', body: JSON.stringify({ ...(nicheKey ? { nicheKey } : {}), url }) }),
    /** A reel imported to change an automated topic's idea; approving its review re-points the topic (docs/ideas-studio.md). */
    reimagine: (nicheKey: string, url: string) =>
      request<ImportReelResult>(`/ideas/topics/${encodeURIComponent(nicheKey)}/reimagine`, { method: 'POST', body: JSON.stringify({ url }) }),
    /** The topic that posts to a channel — its idea and its earlier ones — or null. */
    topicForChannel: async (credentialId: string) =>
      (await request<{ topic: IdeaNiche | null }>(`/ideas/topics/by-channel/${encodeURIComponent(credentialId)}`)).topic,
    /** The Idea studio (docs/ideas-studio.md). */
    get: (id: string) => request<ContentIdea>(`/ideas/${id}`),
    create: (input: CreateIdea) => request<ContentIdea>('/ideas', { method: 'POST', body: JSON.stringify(input) }),
    saveStoryboard: (id: string, input: SaveStoryboard) => request<ContentIdea>(`/ideas/${id}/storyboard`, { method: 'POST', body: JSON.stringify(input) }),
    openInEditor: (id: string, fresh = false) => request<{ projectId: string; existing: boolean }>(`/ideas/${id}/editor${fresh ? '?fresh=1' : ''}`, { method: 'POST' }),
    /** The research topics and their state; saving replaces the list. */
    topics: () => request<IdeaTopicsView>('/ideas/topics'),
    saveTopics: (section: IdeasSettings) => request<IdeaTopicsView>('/ideas/topics', { method: 'PUT', body: JSON.stringify(section) }),
    /** Show one of your own ideas to its topic's research as an example, or stop. */
    setExample: (id: string, example: boolean) => request<ContentIdea>(`/ideas/${id}/example`, { method: 'POST', body: JSON.stringify({ example }) }),
    /** Delete every idea, or one topic's. Topics stay. */
    clear: (nicheKey?: string) => request<{ deleted: number }>('/ideas/clear', { method: 'POST', body: JSON.stringify({ confirm: 'DELETE', ...(nicheKey ? { nicheKey } : {}) }) }),
    /** A topic off the list and every idea filed under it deleted — an archived key too. */
    /** The built-in topic packs, each topic marked present or not. */
    packs: () => request<Array<{ id: string; name: string; summary: string; topics: Array<{ key: string; label: string; present: boolean }> }>>('/ideas/packs'),
    importPack: (id: string) => request<IdeaTopicsView & { added: string[]; skipped: string[]; examples: number }>(`/ideas/packs/${encodeURIComponent(id)}/import`, { method: 'POST', body: JSON.stringify({ confirm: 'IMPORT' }) }),
    /** The pack's topics already here brought up to the pack — briefs, examples — and each automation re-versioned in place. */
    refreshPack: (id: string) => request<{ updated: string[]; workflows: string[]; examples: number }>(`/ideas/packs/${encodeURIComponent(id)}/refresh`, { method: 'POST', body: JSON.stringify({ confirm: 'REFRESH' }) }),
    /** Every workflow and topic deleted, then the pack imported, automated and researched. */
    replaceWithPack: (id: string) => request<ReplaceWithPackResult>(`/ideas/packs/${encodeURIComponent(id)}/replace`, { method: 'POST', body: JSON.stringify({ confirm: 'REPLACE' }) }),
    /** "Automate it" — the topic's daily-video workflow (the existing one when it has one). */
    automate: (key: string, when: { hour?: number; minute?: number } = {}) => request<{ workflowId: string; scheduleId: string | null; existing: boolean }>(`/ideas/topics/${encodeURIComponent(key)}/automate`, { method: 'POST', body: JSON.stringify(when) }),
    stopAutomating: (key: string) => request<{ stopped: number }>(`/ideas/topics/${encodeURIComponent(key)}/automate/stop`, { method: 'POST', body: '{}' }),
    deleteTopic: (key: string) => request<IdeaTopicsView & { deleted: number }>(`/ideas/topics/${encodeURIComponent(key)}/delete`, { method: 'POST', body: JSON.stringify({ confirm: 'DELETE' }) }),
  },
  social: {
    overview: (days: number) => request<PerformanceOverview>(`/social/overview?days=${days}`),
    trendingMusic: (storefront?: string) => request<TrendingMusic | null>(`/social/trending-music${storefront ? `?storefront=${storefront}` : ''}`),
    growth: (series?: string | null, days = 90) =>
      request<GrowthReport>(`/social/growth?days=${days}${series ? `&series=${encodeURIComponent(series)}` : ''}`),
    posts: (query: { platform?: string; credentialId?: string; sort?: string; limit?: number } = {}) => {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== '') params.set(key, String(value));
      }
      const suffix = params.toString();
      return request<PostDto[]>(`/social/posts${suffix ? `?${suffix}` : ''}`);
    },
    post: (id: string) => request<PostDetail>(`/social/posts/${id}`),
    /** `platform`: delete it from the real account. `lab`: take it off the lab's history only. */
    deletePost: (id: string, scope: 'platform' | 'lab') =>
      request<PostDeletion>(`/social/posts/${id}/delete`, { method: 'POST', body: JSON.stringify({ scope }) }),
    /** Every post off the Performance page (still up on the platforms) and every reading deleted. */
    clearPerformance: () => request<{ posts: number; readings: number }>('/social/clear', { method: 'POST', body: JSON.stringify({ confirm: 'DELETE' }) }),
    accounts: (query: { gatewayOnly?: boolean } = {}) =>
      request<AccountPerformance[]>(`/social/accounts${query.gatewayOnly ? '?gatewayOnly=true' : ''}`),
    /** The Channels scoreboard — one row per connected channel, over a window. */
    channels: (query: { days?: number; platform?: string; category?: string } = {}) => {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== '') params.set(key, String(value));
      }
      const suffix = params.toString();
      return request<ChannelPerformance[]>(`/social/channels${suffix ? `?${suffix}` : ''}`);
    },
    /** One channel's own page: identity, its latest Studio / Business Suite read, its daily series, best and newest posts. */
    channel: (id: string, days = 28) => request<ChannelDetail>(`/social/channels/${encodeURIComponent(id)}?days=${days}`),
    /** Drafts a name, handle, description and picture from the channel's idea — two jobs to poll. */
    suggestProfile: (id: string) => request<ChannelProfileSuggestion>(`/social/channels/${encodeURIComponent(id)}/profile/suggest`, { method: 'POST' }),
    /** Changes the channel on YouTube or Facebook itself, as one Job of the platform's own tool. */
    applyProfile: (id: string, profile: ChannelProfile) =>
      request<{ jobId: string; platform: SocialPlatform }>(`/social/channels/${encodeURIComponent(id)}/profile`, { method: 'POST', body: JSON.stringify(profile) }),
    /** Once the apply Job completes: the lab re-reads the channel's name and picture. */
    profileSettled: (id: string, jobId: string) =>
      request<{ name: string | null }>(`/social/channels/${encodeURIComponent(id)}/profile/settled`, { method: 'POST', body: JSON.stringify({ jobId }) }),
    /** Reads every post's numbers now; the worker does it within a minute. */
    refresh: () => request<{ posts: number }>('/social/refresh', { method: 'POST' }),
  },

  credentialsOAuth: {
    /**
     * Starts a connection and returns where to send the browser.
     *
     * A full-page navigation, not a popup: the provider's consent screen sets
     * its own cookies and several refuse to render inside a frame, and the
     * callback lands back on the settings page anyway.
     */
    start: (id: string) =>
      request<{ authorizeUrl: string; redirectUri: string }>(
        `/credentials/${id}/oauth/start`,
        { method: 'POST' },
      ),
    /**
     * Connects a second account with the same provider app. The server copies
     * the app id and secret — which it never sends here — into a new
     * credential and starts its connection.
     */
    another: (id: string) =>
      request<{ authorizeUrl: string; redirectUri: string; credentialId: string }>(
        `/credentials/${id}/oauth/another`,
        { method: 'POST' },
      ),
    /** The callback URL to register with the provider. */
    redirectUri: () => request<{ redirectUri: string }>('/credentials/oauth/redirect-uri'),
  },

  options: {
    /**
     * Backs the searchable selects: timezones, countries, languages, weekdays,
     * and a provider's live model list.
     *
     * `params` carries whatever the field's `optionsParams` hint asked for —
     * in practice the id of the credential chosen two fields above, because a
     * model list is a property of an account rather than of a tool. Undefined
     * entries are dropped rather than sent as the string "undefined".
     */
    get: (name: string, params: Record<string, string | undefined> = {}) => {
      const query = new URLSearchParams(
        Object.entries(params).filter((entry): entry is [string, string] => Boolean(entry[1])),
      ).toString();
      return request<{
        options: { value: string; label: string; detail?: string }[];
        notice?: string;
      }>(`/options/${encodeURIComponent(name)}${query ? `?${query}` : ''}`);
    },
  },

  antigravity: {
    // ── connecting ──
    startLogin: (input: { via?: 'browser' | 'gateway'; profile?: string } = {}) =>
      request<AntigravityLogin>('/antigravity/login', {
        method: 'POST',
        body: JSON.stringify({ via: input.via ?? 'browser', ...(input.profile ? { profile: input.profile } : {}) }),
      }),
    /** The Google profiles the gateway could open the consent page in. */
    loginProfiles: () => request<{ profiles: AntigravityLoginProfile[] }>('/antigravity/login-profiles'),
    loginStatus: (id: string) => request<AntigravityLoginStatus>(`/antigravity/login/${id}`),
    completeLogin: (callbackUrl: string) =>
      request<AntigravityLoginStatus>('/antigravity/login/callback', {
        method: 'POST',
        body: JSON.stringify({ callbackUrl }),
      }),

    // ── accounts ──
    accounts: () => request<{ data: AntigravityAccountDto[] }>('/antigravity/accounts'),
    patchAccount: (id: string, changes: { enabled?: boolean; isDefault?: boolean }) =>
      request<AntigravityAccountDto>(`/antigravity/accounts/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(changes),
      }),
    removeAccount: (id: string) =>
      request<{ removed: boolean; conversations: number }>(`/antigravity/accounts/${id}`, { method: 'DELETE' }),
    readiness: () =>
      request<{ data: AntigravityReadiness[]; recommendedAccountId: string | null }>(
        '/antigravity/readiness',
      ),
    models: () =>
      request<{
        data: {
          id: string;
          label: string;
          agentic: boolean;
          reasoningEfforts: ('low' | 'medium' | 'high')[];
        }[];
      }>('/antigravity/models'),
    access: () =>
      request<{ baseUrlPath: string; accounts: { id: string; email: string | null }[] }>(
        '/antigravity/access',
      ),

    // ── conversations ──
    conversations: () =>
      request<{ data: AntigravityConversationSummary[] }>('/antigravity/conversations'),
    conversation: (id: string) =>
      request<AntigravityConversationDto>(`/antigravity/conversations/${id}`),
    createConversation: (input: {
      credentialId: string;
      model: string;
      reasoningEffort?: 'low' | 'medium' | 'high';
    }) =>
      request<AntigravityConversationDto>('/antigravity/conversations', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    patchConversation: (
      id: string,
      changes: { title?: string; reasoningEffort?: 'low' | 'medium' | 'high' | null },
    ) =>
      request<AntigravityConversationDto>(`/antigravity/conversations/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(changes),
      }),
    removeConversation: (id: string) =>
      request<{ removed: boolean }>(`/antigravity/conversations/${id}`, { method: 'DELETE' }),

    // ── images ──
    importImage: (url: string) =>
      request<{ artifactId: string; url: string }>('/antigravity/images/import', {
        method: 'POST',
        body: JSON.stringify({ url }),
      }),

    /**
     * The turn streams, so it is a raw `fetch` the caller reads frame by
     * frame — not `request`, which waits for a body. The `signal` is what the
     * Stop button aborts; the server records what arrived as `stopped`.
     */
    stream: (path: string, body: Partial<AntigravityTurn> & Record<string, unknown>, signal: AbortSignal) =>
      fetch(`${API_URL}/antigravity/conversations/${path}`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify(body),
        signal,
      }),
  },

  /** MCP servers Nova calls tools on (docs/adr/0039). */
  mcp: {
    servers: () => request<{ data: McpServerDto[] }>('/mcp/servers'),
    create: (input: CreateMcpServer) =>
      request<McpConnectOutcome>('/mcp/servers', { method: 'POST', body: JSON.stringify(input) }),
    update: (id: string, changes: UpdateMcpServer) =>
      request<McpServerDto>(`/mcp/servers/${id}`, { method: 'PATCH', body: JSON.stringify(changes) }),
    remove: (id: string) => request<{ deleted: true }>(`/mcp/servers/${id}`, { method: 'DELETE' }),
    refresh: (id: string) => request<McpConnectOutcome>(`/mcp/servers/${id}/refresh`, { method: 'POST' }),
    authorize: (id: string) =>
      request<{ authorizeUrl: string }>(`/mcp/servers/${id}/authorize`, { method: 'POST' }),
    redirectUri: () => request<{ redirectUri: string }>('/mcp/oauth/redirect-uri'),
  },
  nova: {
    /** Nova's memory as a brain: neurons, synapses and positions, no content. */
    brain: () => request<BrainGraph>('/nova/memory/graph'),
    /** What one neuron holds. The id is a query parameter because doc ids are paths. */
    neuron: (id: string) => request<BrainNeuron>(`/nova/memory/neuron?id=${encodeURIComponent(id)}`),
    forget: (id: string) => request<{ ok: boolean; error?: string }>(`/nova/memory/facts/${id}`, { method: 'DELETE' }),
    conversations: () => request<{ data: NovaConversationSummary[] }>('/nova/conversations'),
    conversation: (id: string) => request<NovaConversationDto>(`/nova/conversations/${id}`),
    createConversation: (input: {
      credentialId: string;
      model: string;
      reasoningEffort?: 'low' | 'medium' | 'high';
    }) =>
      request<NovaConversationDto>('/nova/conversations', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    patchConversation: (
      id: string,
      changes: { title?: string; credentialId?: string; model?: string },
    ) =>
      request<NovaConversationDto>(`/nova/conversations/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(changes),
      }),
    /** Clear all history; a conversation mid-turn is kept and counted as skipped. */
    clearConversations: () => request<{ deleted: number; skipped: number }>('/nova/conversations', { method: 'DELETE' }),
    removeConversation: (id: string) =>
      request<{ deleted: boolean }>(`/nova/conversations/${id}`, { method: 'DELETE' }),

    /**
     * Answers a confirmation the turn is blocked on.
     *
     * A second request rather than something written back up the stream, which
     * only runs one way. `resolved: false` means nothing was waiting.
     */
    confirm: (conversationId: string, callId: string, approved: boolean) =>
      request<{ resolved: boolean }>(
        `/nova/conversations/${conversationId}/confirm/${callId}`,
        { method: 'POST', body: JSON.stringify({ approved }) },
      ),

    /**
     * Answers a choose-a-tool card. The same route as `confirm`, because it is
     * the same gate — one key, one ten-minute decline, one teardown.
     */
    choose: (conversationId: string, callId: string, toolId: string | null) =>
      request<{ resolved: boolean }>(
        `/nova/conversations/${conversationId}/confirm/${callId}`,
        { method: 'POST', body: JSON.stringify({ toolId }) },
      ),

    /** Every tool call in the conversation, with summaries and timing, for Activity. */
    activity: (conversationId: string) =>
      request<NovaActivity[]>(`/nova/conversations/${conversationId}/activity`),

    /**
     * Stops the conversation's running turn on the server, at once. Aborting
     * the stream alone waits for the turn's next event, which during a long
     * tool call is minutes.
     */
    stop: (conversationId: string) =>
      request<{ stopped: number }>(`/nova/conversations/${conversationId}/stop`, { method: 'POST' }),

    /** Answers the save card — the same gate route. Null discards the draft. */
    answerSave: (conversationId: string, callId: string, save: NovaSaveAnswer | null) =>
      request<{ resolved: boolean }>(`/nova/conversations/${conversationId}/confirm/${callId}`, {
        method: 'POST',
        body: JSON.stringify({ save }),
      }),

    /** Answers a fields card — the same gate route again. Null is Cancel. */
    answerFields: (conversationId: string, callId: string, values: Record<string, string> | null) =>
      request<{ resolved: boolean }>(
        `/nova/conversations/${conversationId}/confirm/${callId}`,
        { method: 'POST', body: JSON.stringify({ values }) },
      ),

    /** The turn streams — raw `fetch`, read frame by frame, abortable. */
    /** Follow-ups: turns Nova takes on her own when work she started finishes. */
    events: (conversationId: string, signal: AbortSignal) =>
      fetch(`${API_URL}/nova/conversations/${conversationId}/events`, {
        credentials: 'include',
        headers: { Accept: 'text/event-stream' },
        signal,
      }),
    stream: (conversationId: string, body: NovaTurn, signal: AbortSignal) =>
      fetch(`${API_URL}/nova/conversations/${conversationId}/messages`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify(body),
        signal,
      }),
  },

  apiKeys: {
    list: () => request<ApiKeyListItem[]>('/api-keys'),
    create: (name: string) =>
      request<{ id: string; name: string; prefix: string; key: string }>('/api-keys', {
        method: 'POST',
        body: JSON.stringify({ name }),
      }),
    revoke: (id: string) => request<{ revoked: boolean }>(`/api-keys/${id}`, { method: 'DELETE' }),
  },

  /**
   * The AI gateway's operator surface (Settings → Gateway): which accounts it
   * holds, importing sessions from this computer, and opening one of its
   * browsers for a sign-in. Every call is for one api-wrapper credential.
   */
  gateway: {
    defaultCredential: () => request<{ credentialId: string | null }>('/gateway/default'),
    accounts: (credentialId: string) => request<GatewayRoster>(`/gateway/${credentialId}/accounts`),
    /** Every account's standing and fix — the one read the Overview, Settings → Gateway and the phone share. */
    accountStatus: (fresh = false) => request<AccountStatus>(`/gateway/account-status${fresh ? '?fresh=1' : ''}`),
    /** When the nightly account check last ran, and what it found per account. */
    accountChecks: () => request<{ lastRunAt: string | null }>('/gateway/account-checks'),
    /** One account's own Auto switch for the automatic checks: on, off, or null to follow its provider. */
    setRecoveryAuto: (credentialId: string, account: string, provider: string, auto: boolean | null) =>
      request<unknown>(`/gateway/${encodeURIComponent(credentialId)}/accounts/${encodeURIComponent(account)}/recovery`, { method: 'PATCH', body: JSON.stringify({ provider, auto }) }),
    /** Every YouTube channel and Facebook Page the signed-in profiles can post to. Runs their browsers - minutes. */
    channels: (credentialId: string) => request<GatewayChannels>(`/gateway/${credentialId}/channels`),
    /** A channel credential for each picked channel. */
    addChannels: (credentialId: string, body: AddGatewayChannels) =>
      request<{ created: string[]; skipped: string[] }>(`/gateway/${credentialId}/channels`, { method: 'POST', body: JSON.stringify(body) }),
    /** Creates a brand-new channel/Page inside an already-connected account. 501 until a live discovery pass exists. */
    createChannel: (credentialId: string, body: CreateGatewayChannel) =>
      request<CredentialDto>(`/gateway/${credentialId}/channels/create`, { method: 'POST', body: JSON.stringify(body) }),
    /** Flow's accounts: ready, resting, flagged (until when), clips today. */
    flowLimits: (credentialId: string) =>
      request<{ usable_accounts: number; accounts: FlowAccountLimit[] }>(`/gateway/${credentialId}/flow-limits`),
    /** The operator fixed what the account could not make (its image or music tool did not run). */
    capable: (credentialId: string, accountId: string, provider: string, kind: string) =>
      request<{ cleared: boolean }>(`/gateway/${credentialId}/accounts/${encodeURIComponent(accountId)}/capable`, {
        method: 'POST',
        body: JSON.stringify({ provider, kind }),
      }),
    unflag: (credentialId: string, accountId: string) =>
      request<{ account: string; cleared: string[] }>(`/gateway/${credentialId}/accounts/${encodeURIComponent(accountId)}/unflag`, { method: 'POST' }),
    // `accounts` above is a cached read the gateway builds without doing any
    // work; these actually try each account, which takes minutes and is
    // therefore polled rather than awaited.
    /** Sign one account out of one provider; the profile stays for the rest. Flow and Gemini go together. */
    signOut: (credentialId: string, accountId: string, provider: string) =>
      request<{ id: string; signed_out: string[]; cookies_removed: number; restart_required: boolean }>(
        `/gateway/${credentialId}/accounts/${encodeURIComponent(accountId)}/sign-out`,
        { method: 'POST', body: JSON.stringify({ provider }) },
      ),
    forgetAccount: (credentialId: string, accountId: string) =>
      request<{ id: string; deleted: boolean; restart_required: boolean }>(
        `/gateway/${credentialId}/accounts/${accountId}`,
        { method: 'DELETE' },
      ),
    /** Try one account now — the nightly probe on demand, recorded like it. */
    checkAccount: (credentialId: string, provider: GatewayProvider, accountId: string) =>
      request<GatewayAccountCheck>(`/gateway/${credentialId}/accounts/${encodeURIComponent(accountId)}/check`, {
        method: 'POST',
        body: JSON.stringify({ provider }),
      }),
    /** Whether Restart reaches this gateway — only the container beside the API. */
    restartable: (credentialId: string) => request<GatewayRestartable>(`/gateway/${credentialId}/restartable`),
    restart: (credentialId: string) =>
      request<{ restarted: string; at: string }>(`/gateway/${credentialId}/restart`, { method: 'POST' }),
    startVerify: (credentialId: string) =>
      request<VerifyPass>(`/gateway/${credentialId}/verify`, { method: 'POST' }),
    readVerify: (credentialId: string, passId: string) =>
      request<VerifyPass>(`/gateway/${credentialId}/verify/${passId}`),
    stopVerify: (credentialId: string, passId: string) =>
      request<VerifyPass>(`/gateway/${credentialId}/verify/${passId}`, { method: 'DELETE' }),
    importToken: (credentialId: string) =>
      request<GatewayImportToken>(`/gateway/${credentialId}/import-tokens`, { method: 'POST' }),
    /** Name an account; an empty label restores the detected address. */
    renameAccount: (credentialId: string, accountId: string, label: string) =>
      request<{ id: string; label: string | null }>(`/gateway/${credentialId}/accounts/${accountId}`, {
        method: 'PATCH',
        body: JSON.stringify({ label }),
      }),
    openSession: (credentialId: string, input: OpenGatewaySessionInput) =>
      request<GatewaySession>(`/gateway/${credentialId}/sessions`, { method: 'POST', body: JSON.stringify(input) }),
    currentSession: (credentialId: string) =>
      request<{ session: GatewaySession | null }>(`/gateway/${credentialId}/sessions/current`),
    extendSession: (credentialId: string, id: string) =>
      request<GatewaySession>(`/gateway/${credentialId}/sessions/${id}/extend`, { method: 'POST' }),
    finishSession: (credentialId: string, id: string) =>
      request<GatewaySessionVerdict>(`/gateway/${credentialId}/sessions/${id}/finish`, { method: 'POST' }),
    /** Where the noVNC client connects; the API bridges it to the gateway. */
    vncUrl: (credentialId: string, id: string) => {
      const base = API_URL.startsWith('/') ? `${window.location.origin}${API_URL}` : API_URL;
      return `${base.replace(/^http/, 'ws')}/gateway/${credentialId}/sessions/${id}/vnc`;
    },
    /**
     * Capture one TikTok Ads inspiration template by its grid position — not
     * synchronized with a live "Browse Inspiration" view, which drives a
     * separate browser process; see `GatewayService.captureInspiration`.
     */
    captureInspiration: (credentialId: string, index: number) =>
      request<{ category: string | null; note: string | null; artifactId: string | null }>(
        `/gateway/${credentialId}/tiktok-ads/inspiration/capture`,
        { method: 'POST', body: JSON.stringify({ index }) },
      ),
  },
};
