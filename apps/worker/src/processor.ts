import { toolRegistry } from '@homelab/tool-registry';
import {
  errorCodeOf,
  FailureCode,
  resolveToolManifest,
  ToolCancelledError,
  remediationOf,
  retryAfterOf,
  ToolPermanentError,
  ToolTimeoutError,
  ToolTransientError,
  type HttpClient,
  type StorageAdapter,
  type ToolContext,
} from '@homelab/tool-sdk';
import { withDbRetry } from './db-retry.js';
import {
  backendNameOf,
  bucketNameOf,
  createStorageAdapter,
  loadStorageConfig,
  writeArtifact,
  type ArtifactRowStore,
} from '@homelab/storage';
import type { BullJob, JobPayload, Queue, Redis, WorkflowPayload } from '@homelab/queue';
import { Prisma, type PrismaClient } from '@homelab/db';
import {
  cancelKey,
  resolveLabSettings,
  outputPreview,
  unwrapToolResult,
  type JobStatus,
  type NodeRunStatus,
} from '@homelab/shared';
import { ResourceLedger } from '@homelab/scheduler';
import { createLogger } from './logger.js';
import type { Publish } from './publisher.js';
import type { CredentialVault } from '@homelab/credentials';
import { ingestRevenueOutput, isRevenueReport } from './revenue-ingest.js';
import { ingestIdeasOutput, ingestReelInspireOutput, isIdeasResearch, isReelInspire } from './ideas-ingest.js';
import { ACCOUNT_POOLS, anyAccountUsable, recordAccountCooldown } from './account-cooldown.js';
import { canShare, mintShareLink, SHARE_DEFAULT_TTL_MS } from './share-link.js';
import { createSandboxClient } from './sandbox-client.js';
import { ingestSocialOutput } from './social-ingest.js';
import type { PushSender } from './push.js';
import { GuardedHttpClient, loadSsrfPolicy } from '@homelab/http-client';
import type { FailureNotifier } from './failure-notifier.js';
import { createIdeaClaimer } from './idea-claimer.js';
import { createNodeMemory } from './node-memory.js';
import { createPerformanceReader } from './performance-reader.js';

/**
 * How long a job waits out an upstream outage before it fails for good. Six
 * hours rides out a gateway redeploy, a tunnel reconnect or a desktop that
 * slept through the afternoon, without leaving a run open indefinitely.
 */
export const UPSTREAM_OUTAGE_MAX_MS = Number(process.env['UPSTREAM_OUTAGE_MAX_MS'] ?? 6 * 60 * 60 * 1000);

// The rules themselves are in `failure-decision.ts`, where they can be tested
// without a database; this file performs what they decide. Re-exported so
// nothing that imported the ladder from here had to move.
export { outageBackoffMs } from './failure-decision.js';
import { decideFailure } from './failure-decision.js';
import { createDemoGate, redisDemoCounter } from './demo-gate.js';

/** How often a running tool's cancel flag is checked. */
const CANCEL_POLL_MS = 1000;

/**
 * The ceiling on one streamed artifact, unless the tool raises it per call.
 *
 * A stream has no declared length, so without a limit a tool pointed at a
 * runaway response would fill the bucket and only stop when the disk did. One
 * gigabyte is far above anything the shipped tools produce and far below
 * anything that threatens a lab-sized volume.
 */
const ARTIFACT_MAX_BYTES = Number(process.env['ARTIFACT_MAX_BYTES'] ?? 1024 * 1024 * 1024);

/**
 * What a share link is built from: the address the outside can reach, and
 * the token the API accepts from the worker. Read once; `process` is shadowed
 * inside the processor by the function of that name.
 */

/**
 * How often a running job renews its resource lease. Well inside the lease TTL,
 * so a healthy job never expires, while a killed worker's claim is reclaimed
 * within one TTL rather than never.
 */
const HEARTBEAT_MS = 30_000;

export interface ProcessorDeps {
  prisma: PrismaClient;
  redis: Redis;
  publish: Publish;
  workflowQueue: Queue<WorkflowPayload>;
  storage?: StorageAdapter;
  ledger?: ResourceLedger;
  /** The credential vault. Absent only in tests that run credential-free tools. */
  vault?: CredentialVault;
  /** The guarded outbound client. Built from the environment when absent. */
  http?: HttpClient;
  /** Discord alerts on a refusal, an outage or a spent quota. Absent in tests. */
  notifier?: FailureNotifier;
  /** The phone: told when a video is published. Absent in tests. */
  push?: PushSender;
}

/**
 * Whether a queue delivery reached the worker without going through admission.
 *
 * A pooled tool's account is chosen by the ledger in the same atomic step
 * that writes its lease (ADR 0018), so a pooled job with no lease was never
 * admitted — the queue re-delivered a stalled entry on its own. A tool with
 * no pool is fine to run: it needed no account and reserved nothing the
 * ledger would still be counting.
 */
export function deliveredUnadmitted(pool: string | null | undefined, lease: unknown): boolean {
  return Boolean(pool) && !lease;
}

export function createProcessor({
  prisma,
  redis,
  publish,
  workflowQueue,
  storage,
  ledger = new ResourceLedger(redis),
  vault,
  // One client for the process: the connection pool, and the SSRF policy it
  // enforces, are shared by every tool rather than rebuilt per job.
  http = new GuardedHttpClient({ policy: loadSsrfPolicy() }),
  notifier,
  push,
}: ProcessorDeps) {
  // One client for the process, like `http`: absent when the sandboxer is not configured.
  const sandbox = createSandboxClient(vault);
  // Public demo: the allowlist and daily caps (no-op unless DEMO_MODE=true).
  const demoGate = createDemoGate(redisDemoCounter(redis));

  // Was `new LocalDiskStorageAdapter(process.env.STORAGE_ROOT ?? './storage')`,
  // which read the environment raw and silently fell back to a cwd-relative
  // path — so the worker could be writing somewhere the API was not reading.
  // The config is now validated by the same schema the API uses.
  const storageConfig = loadStorageConfig();
  const storageAdapter = storage ?? createStorageAdapter(storageConfig);
  const hotTier = { backend: backendNameOf(storageConfig), bucket: bucketNameOf(storageConfig) };
  /**
   * Whether a row's bytes are in the one store this worker holds. Rows written
   * before `backend` was recorded carry '' and were all written to it.
   */
  const onHotTier = (row: { backend: string; bucket: string }) =>
    (row.backend === '' && row.bucket === '') || (row.backend === hotTier.backend && row.bucket === hotTier.bucket);
  const backend = backendNameOf(storageConfig);
  const bucket = bucketNameOf(storageConfig);

  /**
   * Prisma, narrowed to the two writes the artifact writer performs. The writer
   * lives in `@homelab/storage`, which must not depend on `@homelab/db`.
   */
  const artifactStore: ArtifactRowStore = {
    async createPending(row) {
      await prisma.artifact.create({
        data: {
          id: row.id,
          jobId: row.jobId,
          source: row.source,
          kind: row.kind,
          filename: row.filename,
          storageKey: row.storageKey,
          backend: row.backend,
          bucket: row.bucket,
          mimeType: row.mimeType,
          status: 'PENDING',
          // Prisma distinguishes a JSON null from an absent value.
          metadata: (row.metadata ?? Prisma.DbNull) as Prisma.InputJsonValue,
        },
      });
    },
    async markReady(id, bytes, checksum) {
      await prisma.artifact.update({
        where: { id },
        data: { status: 'READY', bytes: BigInt(bytes), ...(checksum ? { checksum } : {}) },
      });
    },
  };

  return async function process(bullJob: BullJob<JobPayload>): Promise<unknown> {
    const { jobId, toolId } = bullJob.data;
    // Every secret this job resolves is registered here, and the logger
    // scrubs all of them out of every line. Field-name redaction already
    // catches the obvious shapes; this catches a secret a tool prints under an
    // innocent name, or inside a longer string like an Authorization header.
    const jobSecrets = new Set<string>();
    const logger = createLogger('worker', { jobId, toolId }, jobSecrets);
    const tool = toolRegistry.require(toolId);
    const manifest = resolveToolManifest(tool);

    const jobRow = await prisma.job.findUnique({
      where: { id: jobId },
      include: { nodeRun: true },
    });

    if (!jobRow) {
      logger.warn('Job row is gone — dropping queue entry');
      await ledger.release(jobId);
      return null;
    }
    if (jobRow.status === 'CANCELLED') {
      logger.info('Job was cancelled before it started');
      await releaseLease(jobId);
      return null;
    }

    // A delivery that was never admitted. BullMQ re-delivers a stalled entry
    // on its own — a worker replaced mid-render comes back to find the entry
    // waiting — and that path does not go through the scheduler: no lease,
    // and for a pooled tool no account, so the run failed on "No AI gateway
    // was available" thirty seconds after the new worker was ready. The
    // orphan sweep never saw it because the row was not RUNNING. A pooled
    // job with no lease goes back to QUEUED for admission like any other;
    // the checkpoint keeps the render it already paid for (ADR 0023).
    //
    // A lease that is present is renewed here, before anything runs. A
    // re-delivery that arrives while a dead worker's lease is still inside its
    // TTL used to pass this check, run, and lose that lease before its first
    // heartbeat thirty seconds later — the sweep reclaimed it and the run
    // failed for good (VeggieTale scene 2 on nova, 2026-10-03, mid-resume).
    const held = await ledger.lease(jobId);
    const renewed = held ? (await ledger.heartbeat(jobId).catch(() => 0)) !== null : false;
    if (deliveredUnadmitted(manifest.resources.pool, renewed ? held : null)) {
      logger.warn('Delivered without a lease — returning it to admission rather than running it unassigned');
      await prisma.job.update({
        where: { id: jobId },
        data: {
          status: 'QUEUED',
          startedAt: null,
          blockedReason: 'returned to admission: the queue re-delivered it without a reservation',
          events: { create: { level: 'WARN', message: 'Re-delivered by the queue without a reservation — going back through admission' } },
        },
      });
      return null;
    }

    const workflowRunId = jobRow.nodeRun?.workflowRunId ?? null;
    const nodeId = jobRow.nodeRun?.nodeId ?? null;
    const nodeRunId = jobRow.nodeRunId;
    const attemptsBefore = jobRow.attempts;
    // When an earlier attempt first parked on an outage; see `handleFailure`.
    const parkedSince = jobRow.outageSince;

    // Cancellation and the tool's own timeout are the same thing from the
    // tool's point of view: a signal it must honour. Combining them here means
    // a tool only has to handle one.
    const cancellation = new AbortController();
    const timeout = AbortSignal.timeout(manifest.timeoutMs);
    const signal = AbortSignal.any([cancellation.signal, timeout]);

    /**
     * Set when the ledger no longer holds this job's lease while it is still
     * running — the recovery sweep decided the worker was dead and gave the
     * resources away. Carrying on would be a job running against a
     * reservation someone else now owns, and holding a worker slot for the
     * rest of its timeout: with a 90-minute video tool, four of those and
     * nothing else in the lab ever leaves RESERVED.
     */
    let reclaimed = false;

    const cancelPoll = setInterval(() => {
      void redis.get(cancelKey(jobId)).then((flag) => {
        if (flag) cancellation.abort();
      });
    }, CANCEL_POLL_MS);

    // The durable mirror is renewed with the ledger, not only written once at
    // admission. A row left at its original expiry reads as an abandoned job
    // after one TTL, and the recovery sweep would fail a video render that is
    // still perfectly alive an hour in.
    const heartbeat = setInterval(() => {
      void ledger
        .heartbeat(jobId)
        .then(async (expiresAt) => {
          if (expiresAt === null) {
            // A definite answer from Redis, not a connection failure — those
            // reject and are swallowed below, leaving the job to run on.
            reclaimed = true;
            cancellation.abort();
            return;
          }
          await prisma.resourceLease.updateMany({
            where: { jobId },
            data: { expiresAt: new Date(expiresAt) },
          });
        })
        .catch(() => undefined);
    }, HEARTBEAT_MS);

    await prisma.job.update({
      where: { id: jobId },
      data: {
        status: 'RUNNING',
        startedAt: new Date(),
        progress: 0,
        blockedReason: null,
        attempts: jobRow.attempts + 1,
        events: {
          create: { level: 'INFO', message: `Started on attempt ${jobRow.attempts + 1}` },
        },
      },
    });
    const jobStartedAt = new Date();
    await announce('RUNNING');
    await updateNodeRun('RUNNING', { startedAt: jobStartedAt });

    // The pool member the scheduler picked for this job, read from the ledger
    // rather than the mirror row: the ledger is what actually decided, and it
    // is the only copy that cannot be stale.
    const assignedCredentialId = (await ledger?.lease(jobId))?.poolCredentialId ?? null;

    const ctx: ToolContext = {
      jobId,
      logger,
      storage: storageAdapter,
      http,
      signal,
      workflowRunId,
      nodeId,
      assignedCredentialId,
      checkpoint: {
        previous:
          jobRow.checkpoint && typeof jobRow.checkpoint === 'object' && !Array.isArray(jobRow.checkpoint)
            ? (jobRow.checkpoint as Record<string, unknown>)
            : null,
        // Awaited, and written to the row rather than to Redis: the whole
        // point is to be found after this process is gone.
        //
        // Retried a few times against a Postgres blip rather than thrown
        // straight through: a DNS hiccup here used to surface as the job's
        // own failure reason and permanently fail a non-idempotent tool,
        // discarding a render the checkpoint existed to protect. An error
        // that survives the retries is re-thrown as transient so it still
        // retries at the job level instead of spending the tool's one
        // permanent attempt.
        async save(state) {
          try {
            await withDbRetry(() =>
              prisma.job.update({
                where: { id: jobId },
                data: { checkpoint: state as Prisma.InputJsonValue },
              }),
            );
          } catch (cause) {
            throw new ToolTransientError('Could not save the checkpoint — the database was unreachable', cause);
          }
        },
        async clear() {
          try {
            await withDbRetry(() => prisma.job.update({ where: { id: jobId }, data: { checkpoint: Prisma.DbNull } }));
          } catch (cause) {
            throw new ToolTransientError('Could not clear the checkpoint — the database was unreachable', cause);
          }
        },
      },
      memory: createNodeMemory(prisma, { jobId, workflowRunId }),
      performance: createPerformanceReader(prisma),
      ideas: createIdeaClaimer(prisma, { jobId, workflowRunId }),
      ...(sandbox ? { sandbox } : {}),
      settings: {
        async places() {
          const row = await prisma.labSetting.findUnique({ where: { key: 'places' } });
          return resolveLabSettings(row ? [row] : []).places;
        },
        async generation() {
          const row = await prisma.labSetting.findUnique({ where: { key: 'generation' } });
          return resolveLabSettings(row ? [row] : []).generation;
        },
        async ideas() {
          const row = await prisma.labSetting.findUnique({ where: { key: 'ideas' } });
          return resolveLabSettings(row ? [row] : []).ideas;
        },
        async growth() {
          const row = await prisma.labSetting.findUnique({ where: { key: 'growth' } });
          return resolveLabSettings(row ? [row] : []).growth;
        },
        async publishing() {
          const row = await prisma.labSetting.findUnique({ where: { key: 'publishing' } });
          return resolveLabSettings(row ? [row] : []).publishing;
        },
      },
      credentials: {
        async get(ref, expectedType) {
          if (!vault) {
            throw new ToolPermanentError(
              'This worker has no credential vault configured, so credentials cannot be resolved. ' +
                'Set CREDENTIAL_MASTER_KEYS and restart the worker.',
            );
          }

          let resolved: Readonly<Record<string, string>>;
          try {
            resolved = await vault.resolve(ref, expectedType);
          } catch (cause) {
            // Every failure here is permanent: a credential that is absent,
            // mistyped or undecryptable will be exactly as absent next time.
            throw new ToolPermanentError((cause as Error).message, cause);
          }

          for (const value of Object.values(resolved)) {
            if (value) jobSecrets.add(value);
          }
          return resolved;
        },
      },
      async reportProgress(percent, message) {
        const clamped = Math.min(100, Math.max(0, Math.round(percent)));
        await bullJob.updateProgress(clamped);
        // A progress tick is advisory — losing one costs nothing the tool's
        // own work depends on. Retried against a Postgres blip, then
        // swallowed rather than thrown: this write used to be indistinguishable
        // from the tool's own failure, and a DNS hiccup here permanently
        // failed a render that was otherwise fine.
        try {
          await withDbRetry(() =>
            prisma.job.update({
              where: { id: jobId },
              data: {
                progress: clamped,
                ...(message
                  ? { events: { create: { level: 'INFO', message, progress: clamped } } }
                  : {}),
              },
            }),
          );
        } catch (cause) {
          logger.warn('Could not record progress — the database was unreachable', {
            error: (cause as Error).message,
          });
        }
        await publish({
          type: 'job.progress',
          jobId,
          progress: clamped,
          ...(message ? { message } : {}),
        });
      },
      /**
       * Opens an artifact by id, wherever its bytes live.
       *
       * The row is the authority on the storage key and the backend, so this
       * reads the row first — a tool holding a file reference from three nodes
       * ago must not have to know, or care, which store answered.
       */
      async readArtifact(artifactId) {
        const row = await prisma.artifact.findUnique({ where: { id: artifactId } });
        if (!row) {
          throw new ToolPermanentError(`No artifact ${artifactId}`, undefined, {
            remediation: 'The file may have been deleted since the workflow was built.',
          });
        }
        if (row.status !== 'READY') {
          // PENDING means a write is in flight or was abandoned. Reading it
          // would hand the caller a truncated file that looks complete.
          throw new ToolPermanentError(
            `Artifact ${artifactId} is not ready (${row.status})`,
            undefined,
            { remediation: 'Wait for the producing job to finish, or re-run it.' },
          );
        }
        if (!onHotTier(row)) {
          // The worker holds one adapter — the hot store — and no Drive
          // credential, on purpose. Reading the hot store for an archived row
          // would return "file missing" and send the operator hunting for a
          // file that is exactly where the archive put it. Say what happened.
          throw new ToolPermanentError(
            `Artifact ${artifactId} has been archived to ${row.backend} and cannot be read by a tool.`,
            undefined,
            {
              remediation:
                'Archived files are for viewing and downloading from the Files page. To use one in a workflow again, download it and upload it as a new file.',
            },
          );
        }

        return {
          id: row.id,
          filename: row.filename,
          mimeType: row.mimeType,
          bytes: Number(row.bytes),
          kind: row.kind,
          stream: await storageAdapter.read(row.storageKey),
        };
      },

      /**
       * Signed under the token the API accepts on `@Internal()` routes, and
       * built on the same public URL the OAuth callback is — the one address
       * the outside can reach. Default life: fifteen minutes, long enough for
       * a provider to fetch a Reel and short enough that a leaked link is
       * gone before it matters.
       */
      async shareArtifact(artifactId, options) {
        if (!canShare()) return null;
        const row = await prisma.artifact.findUnique({
          where: { id: artifactId },
          select: { status: true, backend: true, bucket: true },
        });
        if (row?.status !== 'READY') return null;
        // Never a link to an archived file. Instagram's fetcher gets one shot
        // through the tunnel; served from Drive at two requests a second, a
        // Reel fails to publish for a reason nobody can see. In practice a
        // file is archived only after it is already a PublishedPost, so this
        // is a guard, not a path anything takes.
        if (!onHotTier(row)) return null;
        return mintShareLink(artifactId, Date.now() + (options?.ttlMs ?? SHARE_DEFAULT_TTL_MS));
      },

      /**
       * The write itself lives in `@homelab/storage` because the API's upload
       * route performs the same two-phase write, and the reconciler's contract
       * only holds while there is exactly one implementation of it.
       */
      async saveArtifact(data, options) {
        return writeArtifact(
          { store: artifactStore, adapter: storageAdapter, backend, bucket, defaultMaxBytes: ARTIFACT_MAX_BYTES },
          {
            jobId,
            filename: options.filename,
            kind: options.kind,
            mimeType: options.mimeType,
            ...(options.metadata ? { metadata: options.metadata } : {}),
            ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
          },
          data,
        );
      },
    };

    try {
      // Re-validated here rather than trusted: the row may predate a tool's
      // schema change, and the worker is the last gate before execution.
      await demoGate.check(toolId, jobId);
      const input = tool.inputSchema.parse(jobRow.input);
      const returned = await tool.execute(input, ctx);

      // A tool may return its output bare, exactly as before, or wrapped with
      // execution detail. `output` is stored where output has always been
      // stored, so every existing binding and saved graph is unaffected; the
      // extras go to a separate column the run view renders only when there is
      // something in it.
      const { output, extras } = unwrapToolResult(returned);
      const finishedAt = new Date();
      const startedAt = jobStartedAt;
      const durationMs = startedAt ? finishedAt.getTime() - startedAt.getTime() : null;

      const metadata = {
        ...(extras.metadata ?? {}),
        ...(extras.metrics ? { metrics: extras.metrics } : {}),
        ...(extras.logs ? { logs: extras.logs } : {}),
      };
      const hasMetadata = Object.keys(metadata).length > 0;

      // What it produced, on the completion line. The Jobs page is a stream of
      // events, and the last of every one of them used to be the bare word
      // "Completed" — a node that answered three paragraphs and one that
      // answered an empty string looked identical until you opened the run.
      // Lossy on purpose: the full value is on the row, and this only says
      // whether opening it is worth doing.
      const preview = outputPreview(output);

      await prisma.job.update({
        where: { id: jobId },
        data: {
          status: 'COMPLETED',
          progress: 100,
          // A success after a retried attempt must not keep wearing the
          // failed attempt's error: the event trail has it.
          error: null,
          errorCode: null,
          remediation: null,
          outageSince: null,
          output: (withoutNulChars(output) ?? Prisma.DbNull) as Prisma.InputJsonValue,
          // Done, so there is nothing left to resume. A failure keeps it.
          checkpoint: Prisma.DbNull,
          ...(hasMetadata ? { metadata: withoutNulChars(metadata) as Prisma.InputJsonValue } : {}),
          finishedAt,
          events: {
            create: {
              level: 'INFO',
              message: preview ? `Completed — ${preview}` : 'Completed',
              progress: 100,
            },
          },
        },
      });
      // A social tool's report becomes rows the Performance page reads. After
      // the completion, never instead of it: the post is already public, and
      // a failure here must not fail — and so retry, and so repeat — a publish.
      if (manifest.social) {
        try {
          const line = await ingestSocialOutput(
            prisma,
            manifest.social,
            { id: jobId, workflowRunId, input: jobRow.input, output },
            {
              // The phone hears that it went out, with the link (the same
              // notice the Notifications screen lists).
              onPublished: async (notice) => {
                await push?.send({
                  title: notice.title,
                  body: notice.body,
                  data: notice.id ? { screen: 'notification', id: notice.id } : { screen: 'notifications', ...(notice.url ? { url: notice.url } : {}) },
                });
              },
            },
          );
          if (line) await prisma.jobEvent.create({ data: { jobId, level: 'INFO', message: line } });
        } catch (cause) {
          logger.warn('Could not record the social post', { error: (cause as Error).message });
          await prisma.jobEvent
            .create({
              data: {
                jobId,
                level: 'WARN',
                message: `Published, but not recorded for the Performance page: ${(cause as Error).message}. Run pnpm social:backfill.`,
              },
            })
            .catch(() => undefined);
        }
      }

      // An Earnings report is recorded the same way and for the same reason:
      // after the completion, never instead of it. The quota is already spent.
      if (isRevenueReport(jobRow.toolId, jobRow.input)) {
        try {
          const line = await ingestRevenueOutput(prisma, { input: jobRow.input, output });
          if (line) await prisma.jobEvent.create({ data: { jobId, level: 'INFO', message: line } });
        } catch (cause) {
          logger.warn('Could not record the earnings reading', { error: (cause as Error).message });
        }
      }

      // The day's ideas list, likewise: the question is answered, and a
      // failure to file it must not ask it again.
      if (isIdeasResearch(jobRow.toolId)) {
        try {
          const line = await ingestIdeasOutput(prisma, { id: jobId, input: jobRow.input, output });
          if (line) await prisma.jobEvent.create({ data: { jobId, level: 'INFO', message: line } });
        } catch (cause) {
          logger.warn('Could not record the ideas list', { error: (cause as Error).message });
        }
      }

      // A Reel-inspired idea, the same way — after the completion, never
      // instead of it (the model call is already spent).
      if (isReelInspire(jobRow.toolId)) {
        try {
          const line = await ingestReelInspireOutput(prisma, { id: jobId, input: jobRow.input, output, workflowRunId });
          if (line) await prisma.jobEvent.create({ data: { jobId, level: 'INFO', message: line } });
        } catch (cause) {
          logger.warn('Could not record the Reel-inspired idea', { error: (cause as Error).message });
        }
      }

      await updateNodeRun('COMPLETED', {
        output,
        finishedAt,
        error: null,
        errorCode: null,
        remediation: null,
        ...(hasMetadata ? { metadata: metadata as Prisma.InputJsonValue } : {}),
        ...(durationMs !== null ? { durationMs } : {}),
      });
      await announce('COMPLETED');
      logger.info('Job completed');
      return output;
    } catch (error) {
      await handleFailure(error);
      // Never rethrow. Retries are the scheduler's business — rethrowing would
      // hand the job back to BullMQ, which would run it again without a
      // reservation (docs/resource-scheduler.md).
      return null;
    } finally {
      clearInterval(cancelPoll);
      clearInterval(heartbeat);
      // The lease is released on every path, including cancellation and
      // timeout. A held reservation after the process is gone is the one
      // failure that stops the whole lab scheduling (§24).
      // A reclaimed lease is no longer this run's to release: the sweep
      // released it, and a re-admission may already hold a new one.
      if (!reclaimed) await releaseLease(jobId);
      await redis.del(cancelKey(jobId)).catch(() => undefined);
      if (workflowRunId) {
        await workflowQueue.add('advance', { workflowRunId }).catch(() => undefined);
      }
    }

    async function handleFailure(error: unknown): Promise<void> {
      // The sweep that reclaimed the lease has already written this job's
      // outcome — back to QUEUED with the attempt given back, or failed out of
      // attempts. Writing a failure over it turned a retry into a permanent
      // FAILED, on a render the checkpoint could have resumed.
      if (reclaimed) {
        logger.warn('Lease reclaimed while running — leaving the outcome to the recovery sweep', {
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      const cancelled = cancellation.signal.aborted || error instanceof ToolCancelledError;
      const timedOut = !cancelled && timeout.aborted;

      const reported = timedOut ? new ToolTimeoutError(jobId, manifest.timeoutMs) : error;
      const message = reported instanceof Error ? reported.message : String(reported);
      // Recorded on every failing path so a failure is recognisable without
      // matching on prose, and actionable when the tool knew what to advise.
      const errorCode = errorCodeOf(reported);
      const remediation = remediationOf(reported);
      const failureDetail = {
        errorCode,
        ...(remediation ? { remediation } : {}),
      };

      // A pooled account the provider told us to wait on is benched on its own
      // row, so admission stops handing it out and the retry lands on another
      // (ADR 0032, amended). It has to happen here: the tool's own credential
      // access is read-only — the plaintext must not reach `Job.input` — so a
      // node's 429 could not record its cooldown, and nothing outside the API
      // process ever learned of one.
      let everyAccountCooling = false;
      const pool = manifest.resources.pool;
      // Only where a credential is one upstream account — see `ACCOUNT_POOLS`.
      if (errorCode === FailureCode.RATE_LIMITED && pool && ACCOUNT_POOLS.includes(pool)) {
        const askedMs = retryAfterOf(reported);
        if (assignedCredentialId && askedMs !== null) {
          await recordAccountCooldown(prisma, assignedCredentialId, Date.now() + askedMs).catch((cause: unknown) => {
            logger.warn('Could not bench the rate-limited account', { error: (cause as Error).message });
          });
        }
        // Asked after the write, so the account just benched counts as busy.
        everyAccountCooling = !(await anyAccountUsable(prisma, pool).catch(() => true));
      }

      if (cancelled) {
        await prisma.job.update({
          where: { id: jobId },
          data: {
            status: 'CANCELLED',
            error: 'Cancelled by operator',
            errorCode: 'CANCELLED',
            outageSince: null,
            finishedAt: new Date(),
            events: { create: { level: 'WARN', message: 'Cancelled' } },
          },
        });
        await updateNodeRun('CANCELLED', {
          error: 'Cancelled by operator',
          errorCode: 'CANCELLED',
          finishedAt: new Date(),
        });
        await announce('CANCELLED');
        logger.warn('Job cancelled');
        return;
      }

      // An outage parks the job instead of spending its attempts: the gateway
      // unreachable, or every account on it signed out. The work was never
      // shown to be wrong — the same reasoning as an orphan being retried
      // rather than failed — and a deploy of the gateway, or the desktop
      // asleep overnight, used to fail every node in flight in two minutes.
      // Back to QUEUED, the attempt given back, and the gateway watcher pulls
      // `scheduledFor` forward the moment the upstream answers (ADR 0028).
      const verdict = decideFailure({
        error: reported,
        cancelled: false,
        attemptsBefore,
        idempotent: manifest.idempotent,
        retry: manifest.retry,
        parkedSince: parkedSince ?? null,
        outageMaxMs: UPSTREAM_OUTAGE_MAX_MS,
        everyAccountCooling,
        now: Date.now(),
      });

      if (verdict.kind === 'park') {
        const { delayMs, outageSince } = verdict;
        const scheduledFor = new Date(Date.now() + delayMs);
        const waiting =
          errorCode === FailureCode.SIGNED_OUT
            ? 'a sign-in on the AI gateway'
            : errorCode === FailureCode.RATE_LIMITED
              ? 'an account to come off its rate limit'
              : 'the upstream to come back';
        await prisma.job.update({
          where: { id: jobId },
          data: {
            status: 'QUEUED',
            progress: 0,
            error: message,
            ...failureDetail,
            startedAt: null,
            scheduledFor,
            outageSince,
            attempts: attemptsBefore,
            blockedReason: `waiting for ${waiting} (since ${outageSince.toISOString().slice(11, 16)} UTC): ${message}`,
            events: {
              create: {
                level: 'WARN',
                message: `${parkedSince ? 'Still waiting' : 'Waiting'} for ${waiting} — checking again in ${Math.round(delayMs / 1000)}s; this does not use an attempt: ${message}`,
              },
            },
          },
        });
        await updateNodeRun('QUEUED', { error: message, ...failureDetail });
        await announce('QUEUED', message);
        if (!parkedSince) notifier?.jobParked(jobId, errorCode).catch(() => undefined);
        logger.warn('Job parked on an upstream outage', { delayMs, errorCode, outageSince, error: message });
        return;
      }

      const attemptsUsed = attemptsBefore + 1;

      if (verdict.kind === 'retry') {
        // Back to QUEUED so the retry is admitted through the scheduler like
        // any other job rather than jumping it.
        const { delayMs, askedMs } = verdict;
        const scheduledFor = new Date(Date.now() + delayMs);
        const backoffMs = manifest.retry.backoffMs * 2 ** (attemptsUsed - 1);
        const waitNote =
          askedMs !== null && askedMs > backoffMs
            ? ` (the upstream asked for ${Math.round(askedMs / 1000)}s)`
            : '';

        await prisma.job.update({
          where: { id: jobId },
          data: {
            status: 'QUEUED',
            progress: 0,
            error: message,
            ...failureDetail,
            startedAt: null,
            scheduledFor,
            outageSince: null,
            blockedReason: `retrying in ${Math.round(delayMs / 1000)}s after: ${message}`,
            events: {
              create: {
                level: 'WARN',
                message: `Attempt ${attemptsUsed} failed, retrying in ${Math.round(delayMs / 1000)}s${waitNote}: ${message}`,
              },
            },
          },
        });
        await updateNodeRun('QUEUED', { error: message, ...failureDetail });
        await announce('QUEUED', message);
        notifier?.jobRetrying(jobId, errorCode).catch(() => undefined);
        logger.warn('Job failed, will retry', { attemptsUsed, delayMs, error: message });
        return;
      }

      await prisma.job.update({
        where: { id: jobId },
        data: {
          status: 'FAILED',
          error: message,
          ...failureDetail,
          outageSince: null,
          finishedAt: new Date(),
          events: {
            create: {
              level: 'ERROR',
              // The advice goes into the log trail too, not only the row, so
              // the log viewer alone is enough to act on a failure.
              message: (remediation ? `${message} — ${remediation}` : message).slice(0, 2000),
            },
          },
        },
      });
      await updateNodeRun('FAILED', {
        error: message,
        ...failureDetail,
        finishedAt: new Date(),
        durationMs: Date.now() - jobStartedAt.getTime(),
      });
      await announce('FAILED', message);
      notifier?.jobFailed(jobId, errorCode).catch(() => undefined);
      logger.error('Job failed', { error: message, errorCode, attemptsUsed });
    }

    async function announce(status: JobStatus, error?: string): Promise<void> {
      await publish({
        type: 'job.status',
        jobId,
        toolId,
        status,
        error: error ?? null,
        workflowRunId,
        nodeId,
      });
      if (workflowRunId && nodeId) {
        await publish({
          type: 'workflow.node',
          workflowRunId,
          nodeId,
          toolId,
          status: status as NodeRunStatus,
          jobId,
          error: error ?? null,
        });
      }
    }

    async function updateNodeRun(
      status: NodeRunStatus,
      data: {
        output?: unknown;
        metadata?: Prisma.InputJsonValue;
        error?: string | null;
        errorCode?: string | null;
        remediation?: string | null;
        durationMs?: number;
        startedAt?: Date;
        finishedAt?: Date;
      } = {},
    ): Promise<void> {
      if (!nodeRunId) return;
      await prisma.nodeRun
        .update({
          where: { id: nodeRunId },
          data: {
            status,
            ...(data.output !== undefined
              ? { output: (data.output ?? Prisma.DbNull) as Prisma.InputJsonValue }
              : {}),
            ...(data.metadata !== undefined ? { metadata: data.metadata } : {}),
            ...(data.error !== undefined ? { error: data.error } : {}),
            ...(data.errorCode !== undefined ? { errorCode: data.errorCode } : {}),
            ...(data.remediation !== undefined ? { remediation: data.remediation } : {}),
            ...(data.durationMs !== undefined ? { durationMs: data.durationMs } : {}),
            ...(data.startedAt ? { startedAt: data.startedAt } : {}),
            ...(data.finishedAt ? { finishedAt: data.finishedAt } : {}),
          },
        })
        .catch(() => undefined);
    }

    async function releaseLease(id: string): Promise<void> {
      await ledger.release(id).catch(() => undefined);
      await prisma.resourceLease.deleteMany({ where: { jobId: id } }).catch(() => undefined);
      await publish({
        type: 'resource.changed',
        action: 'released',
        jobId: id,
        vramMb: manifest.resources.vramMb,
        memoryMb: manifest.resources.memoryMb,
        cpuCores: manifest.resources.cpuCores,
      });
    }
  };
}


/**
 * Postgres refuses a NUL character anywhere in a json value ("invalid input
 * syntax for type json"), and text scraped from a creator dashboard can carry
 * one: a Facebook stats read finished its work and then failed the completion
 * write on it (nova, 2026-10-18). Stripped before the write, everywhere in the
 * value; nothing a person reads is lost.
 */
export function withoutNulChars<T>(value: T): T {
  if (typeof value === 'string') return (value.includes('\u0000') ? value.replaceAll('\u0000', '') : value) as T;
  if (Array.isArray(value)) return value.map((item) => withoutNulChars(item)) as T;
  if (value && typeof value === 'object' && !(value instanceof Date) && !Buffer.isBuffer(value)) {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, withoutNulChars(item)])) as T;
  }
  return value;
}
