import type { Readable } from 'node:stream';
import type { HttpClient, Logger } from '@homelab/tool-sdk';
import {
  KaggleClient,
  type KaggleCredentials,
  type KernelOutputFile,
  type KernelStatus,
} from './client.js';
import { randomUUID } from 'node:crypto';
import {
  mapKaggleError,
  notebookFailed,
  notebookNeverStarted,
  notebookTimedOut,
} from './errors.js';
import { buildNotebook, kernelSlug, kernelTitle, runMarker } from './notebook.js';

/**
 * One notebook run, start to finish.
 *
 * Everything the three generation nodes share lives here: authentication,
 * rendering the notebook, submitting it, polling, timing out, collecting the
 * output and cleaning up. A node supplies only what is genuinely
 * model-specific — the notebook body, the parameters and which files to keep.
 *
 * Nothing in this file knows what an image is.
 */

/**
 * The phases a run goes through, as reported to `ctx.reportProgress`.
 *
 * Deliberately more granular than "running". A Kaggle run spends most of its
 * life queued behind other Kagglers or installing wheels, and an operator
 * watching a node sit at 30% for eight minutes needs to know which of those is
 * happening before deciding whether it has hung.
 */
export type ExecutionPhase = 'initializing' | 'starting' | 'running' | 'retrieving' | 'completed';

const PHASE_PROGRESS: Record<ExecutionPhase, number> = {
  initializing: 5,
  starting: 15,
  running: 30,
  retrieving: 85,
  completed: 100,
};

export interface NotebookAdapter {
  /** Short, slug-safe: `image`, `video`, `tts`. Names the kernel. */
  readonly kind: string;
  /** The Python the notebook runs. Reads its inputs from `PARAMS`. */
  body(): string;
  /** Kaggle accelerator, e.g. `NvidiaTeslaT4`. */
  readonly accelerator: string;
  /** Kaggle model refs to attach, when the weights live in Kaggle's registry. */
  readonly modelSources?: readonly string[];
  /** True when the notebook downloads weights itself. */
  readonly needsInternet: boolean;
  /**
   * pip requirements installed before the body runs, pinned by the adapter.
   *
   * Kaggle's base image is a moving target and its `diffusers` lags releases by
   * months. A template that imports a pipeline without saying which version it
   * needs is relying on luck.
   */
  readonly pipInstall?: readonly string[];
  /** Debian packages, for the few models with a native dependency (espeak-ng). */
  readonly aptInstall?: readonly string[];
  /** Which produced files are results rather than incidental. */
  keepFile(fileName: string): boolean;
}

export interface ExecuteOptions {
  adapter: NotebookAdapter;
  params: Record<string, unknown>;
  credentials: KaggleCredentials;
  http: HttpClient;
  logger: Logger;
  signal: AbortSignal;
  timeoutMs: number;
  /**
   * How long between status polls. Defaults to 10s.
   *
   * Injectable because the polling loop is the part worth testing and a test
   * that waits ten real seconds per state transition does not get written.
   */
  pollIntervalMs?: number;
  reportProgress(percent: number, message?: string): Promise<void>;
  /**
   * Called once per kept output file, with a stream of its bytes.
   *
   * A callback rather than a return value because the bytes must go from the
   * socket to object storage without being buffered — a 40 MB video in the
   * worker's heap for no reason is exactly what `ctx.saveArtifact` streaming
   * exists to avoid.
   */
  onFile(file: KernelOutputFile, body: Readable): Promise<void>;
}

export interface ExecutionResult {
  /** The kernel that ran, as `owner/slug`. Recorded in node metadata. */
  jobId: string;
  kernelUrl: string;
  durationMs: number;
  filesKept: number;
  /** Kaggle's log tail, for the run view. Never the whole thing. */
  logTail: string;
}

const POLL_INTERVAL_MS = 10_000;
const TERMINAL: KernelStatus[] = ['complete', 'error', 'cancelAcknowledged'];

export async function executeNotebook(options: ExecuteOptions): Promise<ExecutionResult> {
  const { adapter, credentials, http, logger, signal, timeoutMs } = options;
  const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  const started = Date.now();

  const owner = credentials.username;
  const slug = kernelSlug(adapter.kind);
  const client = new KaggleClient(http, credentials, signal);
  // Stamped into the notebook and looked for in the log, because nothing else
  // distinguishes this version of the kernel from the one before it.
  const marker = runMarker(randomUUID());

  await options.reportProgress(PHASE_PROGRESS.initializing, 'Preparing the notebook');

  const notebook = buildNotebook(options.params, adapter.body(), {
    pip: adapter.pipInstall,
    apt: adapter.aptInstall,
    runId: marker.slice(marker.indexOf(':') + 1),
  });

  let kernelUrl: string;
  try {
    await options.reportProgress(PHASE_PROGRESS.starting, 'Submitting to Kaggle');
    const pushed = await client.push({
      slug: `${owner}/${slug}`,
      newTitle: kernelTitle(slug),
      text: JSON.stringify(notebook),
      language: 'python',
      kernelType: 'notebook',
      // Private by default. A generated notebook carries the operator's prompt,
      // and a public kernel would publish it.
      isPrivate: true,
      enableGpu: true,
      enableInternet: adapter.needsInternet,
      machineShape: adapter.accelerator,
      ...(adapter.modelSources?.length ? { modelDataSources: [...adapter.modelSources] } : {}),
    });
    kernelUrl = pushed.url;
    logger.info('Kaggle notebook submitted', { slug, url: kernelUrl });
  } catch (error) {
    throw mapKaggleError(error);
  }

  const status = await pollUntilTerminal(client, owner, slug, {
    signal,
    timeoutMs,
    started,
    logger,
    pollIntervalMs,
    marker,
    reportProgress: options.reportProgress,
  });

  await options.reportProgress(PHASE_PROGRESS.retrieving, 'Collecting output');
  const output = await collectOutput(client, owner, slug);

  if (status !== 'complete') {
    // The log is fetched even on failure — it is where the traceback is, and
    // it is the difference between "it failed" and an actionable message.
    throw notebookFailed(
      status === 'cancelAcknowledged' ? 'The run was cancelled on Kaggle.' : null,
      output.log,
    );
  }

  // The loop only returns once the marker has been seen, so this should not
  // fire; it is here because handing back the wrong run's file is the one
  // failure that looks like success, and a cheap assertion is worth more than
  // an operator wondering why every image is identical.
  if (!output.log.includes(marker)) throw notebookNeverStarted(Date.now() - started, slug);

  const kept = output.files.filter((file) => adapter.keepFile(file.fileName));
  if (kept.length === 0) {
    throw notebookFailed('The notebook finished but produced no output files.', output.log);
  }

  for (const file of kept) {
    const response = await http.request(file.url, { stream: true, signal, timeoutMs: 300_000 });
    if (!response.stream) throw new Error(`Kaggle returned no body for ${file.fileName}`);
    await options.onFile(file, response.stream);
  }

  await options.reportProgress(PHASE_PROGRESS.completed, 'Done');

  return {
    jobId: `${owner}/${slug}`,
    kernelUrl,
    durationMs: Date.now() - started,
    filesKept: kept.length,
    logTail: output.log.trimEnd().split('\n').slice(-40).join('\n'),
  };
}

/**
 * Waits for *this* run to reach a terminal state.
 *
 * The subtlety is that there is no per-version status endpoint. Every run is a
 * new version of one stable kernel (see `kernelSlug`), and `kernels/status`
 * reports on the kernel — so from the push until Kaggle actually schedules the
 * new version it keeps answering `complete`, left over from the run before.
 * Taking that at face value is not a slow poll or a race: it downloads the
 * previous run's files and reports them as this run's output, which is exactly
 * what made a prompt-driven image node return the same picture every time, in
 * four seconds, from a notebook whose real work takes minutes.
 *
 * So a terminal status only counts once the log carries this run's marker.
 */
async function pollUntilTerminal(
  client: KaggleClient,
  owner: string,
  slug: string,
  deps: {
    signal: AbortSignal;
    timeoutMs: number;
    started: number;
    logger: Logger;
    pollIntervalMs: number;
    marker: string;
    reportProgress(percent: number, message?: string): Promise<void>;
  },
): Promise<KernelStatus> {
  let last: KernelStatus | null = null;
  let announcedStale = false;
  /**
   * Whether the kernel was ever seen in a non-terminal state, which after a
   * push can only be the version just pushed — each Kaggle tool declares
   * `concurrency: 1`, so nothing else of ours is pushing to this slug.
   *
   * This picks which message a timeout gets and nothing else. What may be
   * *downloaded* is gated on the marker alone.
   */
  let sawItRunning = false;

  for (;;) {
    if (deps.signal.aborted) {
      // Kaggle has no cancel endpoint and no working kernel-delete over REST,
      // so this only stops watching. The run keeps going on Kaggle until it
      // finishes or hits the session limit; the next push supersedes it.
      throw new Error('Cancelled');
    }

    const elapsed = Date.now() - deps.started;
    if (elapsed > deps.timeoutMs) {
      // Which of the two it is matters: one needs a longer timeout, the other
      // needs quota or a free session.
      throw sawItRunning ? notebookTimedOut(elapsed, slug) : notebookNeverStarted(elapsed, slug);
    }

    let current: KernelStatus;
    try {
      current = (await client.status(owner, slug)).status;
    } catch (error) {
      // A transient failure to *read* status is not a failure of the run. The
      // notebook is still going; keep waiting until the timeout says otherwise.
      deps.logger.warn('Could not read Kaggle status; will retry', {
        slug,
        reason: error instanceof Error ? error.message : String(error),
      });
      await sleep(deps.pollIntervalMs, deps.signal);
      continue;
    }

    if (!TERMINAL.includes(current)) sawItRunning = true;

    if (current !== last) {
      last = current;
      deps.logger.info('Kaggle status', { slug, status: current });
      await deps.reportProgress(
        current === 'queued' ? PHASE_PROGRESS.starting : PHASE_PROGRESS.running,
        current === 'queued' ? 'Queued on Kaggle' : 'Running on Kaggle',
      );
    }

    if (TERMINAL.includes(current)) {
      // One page is enough: the log is on it, and this is only asking whose
      // run the kernel is currently reporting.
      const seen = await client
        .output(owner, slug)
        .then((output) => output.log.includes(deps.marker))
        .catch(() => false);

      if (seen) return current;

      if (!announcedStale) {
        announcedStale = true;
        deps.logger.info('Kaggle is still serving the previous version; waiting for ours', {
          slug,
          status: current,
        });
      }
    }

    await sleep(deps.pollIntervalMs, deps.signal);
  }
}

/** Every output page, so a file is not missed because it sorted late. */
async function collectOutput(
  client: KaggleClient,
  owner: string,
  slug: string,
): Promise<{ files: KernelOutputFile[]; log: string }> {
  const files: KernelOutputFile[] = [];
  let log = '';
  let token: string | undefined;

  for (let page = 0; page < 10; page += 1) {
    const output = await client.output(owner, slug, token);
    files.push(...output.files);
    if (output.log) log = output.log;
    if (!output.nextPageToken) break;
    token = output.nextPageToken;
  }

  return { files, log };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      reject(new Error('Cancelled'));
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
