import type { HttpClient } from '@homelab/tool-sdk';

/**
 * The Kaggle Kernels API, and only the four calls this lab needs.
 *
 * Kaggle has no inference API. The only programmatic route to a GPU is the
 * Kernels endpoints: push a notebook, poll it, download what it wrote. Every
 * generation node in this repo is that loop with a different notebook, which
 * is why the loop lives here once rather than three times.
 *
 * Authentication is HTTP Basic with the username and key from `kaggle.json`.
 * That is the whole protocol — there is no token exchange and no SDK — so a
 * TypeScript client over `ctx.http` is a complete implementation rather than a
 * reimplementation of the Python one.
 */

const API = 'https://www.kaggle.com/api/v1';

/**
 * Kaggle's own status vocabulary, verbatim.
 *
 * Not remapped to this repo's `NodeRunStatus`: these describe a notebook on
 * someone else's machine, and flattening them into our own would lose the
 * distinction between "queued behind other Kagglers" and "running", which is
 * the difference between waiting patiently and suspecting a hang.
 */
export type KernelStatus = 'queued' | 'running' | 'complete' | 'error' | 'cancelAcknowledged';

export interface KernelStatusResponse {
  status: KernelStatus;
  /** Kaggle's own failure text. Absent while the run is healthy. */
  failureMessage: string | null;
}

export interface KernelOutputFile {
  fileName: string;
  /** A signed kaggleusercontent.com URL. Short-lived — download promptly. */
  url: string;
}

export interface KernelOutput {
  files: KernelOutputFile[];
  /** The notebook's stdout/stderr, as Kaggle rendered it. */
  log: string;
  nextPageToken: string | null;
}

/**
 * What `kernels/push` accepts, named as the REST API names it.
 *
 * **These are not the `kernel-metadata.json` field names.** That file uses
 * `id` for the `owner/kernel-slug` string and `title` for the display name;
 * the HTTP API uses `slug` and `newTitle`, and reserves `id` for the kernel's
 * *numeric* id. Sending the metadata-file shape gets
 * `Could not convert string to integer ... Path 'id'`, which is a confusing
 * way to be told the field names differ. Verified against the live API.
 *
 * `machineShape` is the accelerator. It is deliberately not defaulted here —
 * the adapter that knows what the model needs chooses it, and a silent default
 * in the transport layer would be a second place that decision is made.
 */
export interface KernelPushRequest {
  /** `owner/kernel-slug`. */
  slug: string;
  newTitle: string;
  /** The .ipynb source, already rendered, as a JSON string. */
  text: string;
  language: 'python';
  kernelType: 'notebook';
  isPrivate: boolean;
  enableGpu: boolean;
  enableInternet: boolean;
  machineShape?: string | undefined;
  datasetDataSources?: string[];
  kernelDataSources?: string[];
  modelDataSources?: string[];
  competitionDataSources?: string[];
}

export interface KernelPushResponse {
  /** The kernel's page, for the run view to link to. */
  url: string;
  versionNumber: number | null;
}

/**
 * A Kaggle call that came back with something other than success.
 *
 * Carries the status so the caller can decide retryability. It does not decide
 * itself: `errors.ts` owns that mapping, because the same 403 means "bad key"
 * on one endpoint and "quota spent" on another.
 */
export class KaggleApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly endpoint: string,
  ) {
    super(message);
    this.name = 'KaggleApiError';
  }
}

export interface KaggleCredentials {
  username: string;
  key: string;
}

export class KaggleClient {
  constructor(
    private readonly http: HttpClient,
    private readonly credentials: KaggleCredentials,
    private readonly signal?: AbortSignal,
  ) {}

  /** Uploads a notebook and starts it. Creates the kernel if it is new. */
  async push(request: KernelPushRequest): Promise<KernelPushResponse> {
    const payload = await this.call('/kernels/push', {
      method: 'POST',
      body: JSON.stringify(request),
      headers: { 'content-type': 'application/json' },
    });
    return {
      url: typeof payload['url'] === 'string' ? payload['url'] : '',
      versionNumber: typeof payload['versionNumber'] === 'number' ? payload['versionNumber'] : null,
    };
  }

  async status(owner: string, slug: string): Promise<KernelStatusResponse> {
    const payload = await this.call(
      `/kernels/status?userName=${encodeURIComponent(owner)}&kernelSlug=${encodeURIComponent(slug)}`,
    );
    return {
      status: String(payload['status'] ?? 'queued') as KernelStatus,
      failureMessage:
        typeof payload['failureMessage'] === 'string' && payload['failureMessage']
          ? payload['failureMessage']
          : null,
    };
  }

  /**
   * The files the last run wrote.
   *
   * Kaggle returns both `url` and `urlNullable` for each file and pages at 200.
   * The nullable twin is the same string; only one is read.
   */
  async output(owner: string, slug: string, pageToken?: string): Promise<KernelOutput> {
    const query = new URLSearchParams({ userName: owner, kernelSlug: slug, pageSize: '200' });
    if (pageToken) query.set('pageToken', pageToken);
    const payload = await this.call(`/kernels/output?${query.toString()}`);

    const raw = Array.isArray(payload['files']) ? payload['files'] : [];
    const files = raw.flatMap((entry): KernelOutputFile[] => {
      if (typeof entry !== 'object' || entry === null) return [];
      const record = entry as Record<string, unknown>;
      const url = record['url'] ?? record['urlNullable'];
      const fileName = record['fileName'] ?? record['fileNameNullable'];
      return typeof url === 'string' && typeof fileName === 'string' ? [{ fileName, url }] : [];
    });

    return {
      files,
      log: typeof payload['log'] === 'string' ? payload['log'] : '',
      nextPageToken:
        typeof payload['nextPageToken'] === 'string' && payload['nextPageToken']
          ? payload['nextPageToken']
          : null,
    };
  }

  private async call(
    path: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {},
  ): Promise<Record<string, unknown>> {
    const basic = Buffer.from(`${this.credentials.username}:${this.credentials.key}`).toString(
      'base64',
    );

    const response = await this.http.request(`${API}${path}`, {
      method: options.method ?? 'GET',
      headers: {
        accept: 'application/json',
        authorization: `Basic ${basic}`,
        ...options.headers,
      },
      ...(options.body === undefined ? {} : { body: options.body }),
      ...(this.signal ? { signal: this.signal } : {}),
      timeoutMs: 60_000,
    });

    const text = response.body?.toString('utf8') ?? '';

    if (response.status < 200 || response.status >= 300) {
      throw new KaggleApiError(messageFrom(text, response.status), response.status, path);
    }

    try {
      const parsed: unknown = JSON.parse(text);
      return typeof parsed === 'object' && parsed !== null
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      throw new KaggleApiError(
        `Kaggle returned a non-JSON response (${response.status})`,
        response.status,
        path,
      );
    }
  }
}

/**
 * Kaggle's error text, when it sent any.
 *
 * It answers `{"code":401,"message":"Unauthenticated"}` on the JSON path but
 * plain HTML on some failures, so the body is only trusted when it parses and
 * is short enough to be a message rather than a page.
 */
function messageFrom(body: string, status: number): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === 'object' && parsed !== null) {
      const message = (parsed as Record<string, unknown>)['message'];
      if (typeof message === 'string' && message) return message;
    }
  } catch {
    /* not JSON — fall through to the status */
  }
  return `Kaggle answered ${status}`;
}
