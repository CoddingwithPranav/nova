import './load-env.js';
import { createPrismaClient } from '@homelab/db';
import {
  createJobsQueue,
  createJobsWorker,
  createRedisConnection,
  createWorkflowQueue,
  createWorkflowWorker,
} from '@homelab/queue';
import { toolRegistry } from '@homelab/tool-registry';
import { createLogger } from './logger.js';
import { createOrchestrator } from './orchestrator.js';
import { CredentialVault, loadKeyring } from '@homelab/credentials';
import { closeBrowser } from '@homelab/browser';
import { createProcessor } from './processor.js';
import { createPublisher } from './publisher.js';
import { recoverOrphanedJobs } from './recovery.js';
import { createSchedulerLoop } from './scheduler-loop.js';
import { createDiscordGateway } from './discord-gateway.js';
import { createFailureNotifier } from './failure-notifier.js';
import { createAutoRetry } from './auto-retry.js';
import { createAntigravityWatcher } from './antigravity-watcher.js';
import { createPushSender } from './push.js';
import { createAccountChecker } from './account-check.js';
import { createAccountWatch } from './account-watch.js';
import { createAccountRecovery, gatewayCheckSource, prismaRecoveryStore, unwatched } from './account-recovery.js';
import { createGatewayWatcher } from './gateway-watcher.js';
import { createPolicyGuard } from './policy-guard.js';
import { createChannelStandingWatch } from './channel-standing.js';
import { createApprovalNotifier } from './approval-notifier.js';
import { createStorageAdapter, loadStorageConfig } from '@homelab/storage';
import { GuardedHttpClient, loadSsrfPolicy } from '@homelab/http-client';

const logger = createLogger('worker-main');

/**
 * The execution plane.
 *
 * Three responsibilities in one process, deliberately: the admission loop
 * (which jobs may start), the tool worker (running them), and the orchestrator
 * (advancing workflows). They share a database connection and a resource
 * ledger, and splitting them across processes would buy nothing at lab scale
 * while making the ledger harder to reason about (docs/architecture.md).
 */
async function main(): Promise<void> {
  const prisma = createPrismaClient();
  await prisma.$connect();

  // Built once and shared. Loading the keyring at start rather than on first
  // use means a missing or malformed master key is a boot failure with a clear
  // message, not a workflow that dies three nodes in.
  // With the guarded client, so an OAuth credential is renewed when a node
  // reads it. Without one the vault hands out whatever token is stored: a
  // YouTube access token lives an hour, so any publish more than an hour after
  // the last renewal was a 401 "reconnect" with nothing wrong with the grant.
  const vault = new CredentialVault(prisma, loadKeyring(), {
    http: new GuardedHttpClient({ policy: loadSsrfPolicy() }),
  });

  // Blocking BullMQ commands need dedicated connections; ordinary commands,
  // the cancel flag and the ledger share the command connection.
  const workerConnection = createRedisConnection();
  const workflowConnection = createRedisConnection();
  const commandConnection = createRedisConnection();

  const publish = createPublisher(commandConnection);
  const jobsQueue = createJobsQueue(commandConnection);
  const workflowQueue = createWorkflowQueue(commandConnection);

  const recovered = await recoverOrphanedJobs(prisma, commandConnection, jobsQueue);
  if (recovered.retriedJobs > 0 || recovered.failedJobs > 0 || recovered.settledRuns > 0) {
    logger.warn('Recovered state left by a previous worker', { ...recovered });
  }

  /**
   * The Discord button listener.
   *
   * Handed to the scheduler loop rather than started here, because it has to
   * run under that loop's leader lock: Discord allows one Gateway session per
   * token, and a second worker opening its own would knock the first offline
   * in a reconnect loop.
   *
   * A decision is applied by posting to the API, not by writing the row here.
   * The compare-and-swap, the resume and the event publishing all live in
   * `ApprovalsService`, and a second implementation would be a second thing
   * that can disagree about what a decision does.
   */
  // `DISCORD_GATEWAY_ENABLED=false` keeps a development worker from opening a
  // second session on a bot token a deployed lab is already listening with —
  // Discord would knock that lab's approval listener offline.
  const discord = process.env['DISCORD_GATEWAY_ENABLED'] === 'false' ? undefined : createDiscordGateway({
    prisma,
    vault,
    async decide(input) {
      const base = process.env['API_URL'] ?? 'http://localhost:3001';
      // The token the API accepts on `@Internal()` routes. Not a user API key:
      // the worker has none, and the random value deploy.sh used to put in
      // HOMELAB_API_KEY was never registered as one, so every decision was a
      // 401. The fallback is what keeps an existing deployment working.
      const key =
        process.env['INTERNAL_API_TOKEN']?.trim() || process.env['HOMELAB_API_KEY']?.trim() || '';
      const response = await fetch(`${base}/approvals/${input.approvalId}/decide-external`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(key ? { authorization: `Bearer ${key}` } : {}),
        },
        body: JSON.stringify({
          decision: input.decision,
          comment: input.comment,
          reviewerId: input.reviewer.id,
          reviewerName: input.reviewer.name,
        }),
      });

      if (!response.ok) {
        throw new Error(
          `The API refused the decision (${response.status}): ${await response.text()}`,
        );
      }
    },
  });

  const http = new GuardedHttpClient({ policy: loadSsrfPolicy() });

  // Push alerts to the phone (docs/mobile.md): a refused prompt, an outage
  // and its end, a signed-out or rate-limited provider, account problems,
  // flags, and reviews ready — all on the phone now, not Discord.
  const push = createPushSender({ prisma, http });
  const alerts = createFailureNotifier({ prisma, redis: commandConnection, push });

  const scheduler = createSchedulerLoop({
    prisma,
    redis: commandConnection,
    queue: jobsQueue,
    workflowQueue,
    publish,
    discord,
    // Releases work parked on a gateway outage once the gateway answers
    // (ADR 0028). Under the same leader lock as everything else here.
    gatewayWatcher: createGatewayWatcher({ prisma, vault, http, notifier: alerts }),
    accountChecker: createAccountChecker({ prisma, vault, http, report: (problems, checked) => alerts.accountCheck(problems, checked) }),
    // With automatic checks on, a newly bad account is re-checked before anyone
    // is told; only the ones nothing will re-check ring at once.
    accountWatch: createAccountWatch({
      prisma,
      vault,
      http,
      report: async (problems) => alerts.accountsWentBad(await unwatched(prisma, problems)),
      capacityLow: (low, gateway) => alerts.flowCapacityLow(low, gateway),
    }),
    // Re-checks what looks wrong in the gateway's quiet gaps, read-only; a
    // confirmed problem is a person's and rings the phone once.
    accountRecovery: createAccountRecovery({
      store: prismaRecoveryStore(prisma),
      source: gatewayCheckSource({ prisma, vault, http }),
      publish,
      notify: (row, detail) =>
        push.send({ title: `${row.name} needs you`, body: `${row.provider} — ${detail}`, data: { screen: 'accounts' } }, { accountAlert: true }).then(() => undefined),
    }),
    // The same for Antigravity, whose probe is a quota read rather than a
    // health route (docs/adr/0032).
    antigravityWatcher: createAntigravityWatcher({ prisma, vault }),
    autoRetry: createAutoRetry({
      prisma,
      // The operator's own button, over the internal route: ADR 0022's reset
      // has one implementation and it lives in the API.
      async retryRun(runId) {
        const base = process.env['API_URL'] ?? 'http://localhost:3001';
        const key =
          process.env['INTERNAL_API_TOKEN']?.trim() || process.env['HOMELAB_API_KEY']?.trim() || '';
        const response = await fetch(`${base}/runs/${encodeURIComponent(runId)}/retry-failed-external`, {
          method: 'POST',
          headers: { ...(key ? { authorization: `Bearer ${key}` } : {}) },
        });
        if (!response.ok) {
          const body = (await response.json().catch(() => ({}))) as { message?: string };
          throw new Error(body.message ?? `The API refused the re-run (${response.status})`);
        }
      },
    }),
    // Declared below; called only once the loop is running.
    runSweep: { tick: () => orchestrator.sweep() },
    // A post skipped at its account's daily cap (ADR 0026).
    notifier: alerts,
    // A post the platform itself flagged (locked, API-blocked, removed), and
    // the account-level pattern that is a real ban risk.
    policyGuard: createPolicyGuard({ prisma, notifier: alerts }),
    // A channel YouTube terminated or no longer has — read off its public
    // page, since Google signs the account out and every other read then
    // just says "signed out".
    channelStanding: createChannelStandingWatch({ prisma, http, notifier: alerts }),
  });

  const notifier = createApprovalNotifier({
    prisma,
    vault,
    storage: createStorageAdapter(loadStorageConfig()),
    http,
  });

  const orchestrator = createOrchestrator({
    prisma,
    redis: commandConnection,
    workflowQueue,
    publish,
    notifier: {
      async notify(approvalId: string) {
        await notifier.notify(approvalId);
        // A review meant for the phone also rings it, under its topic — on
        // the phones that ticked that topic (opt-in, docs/mobile.md).
        const request = await prisma.approvalRequest
          .findUnique({ where: { id: approvalId }, select: { title: true, category: true, provider: true } })
          .catch(() => null);
        if (request?.provider === 'mobile') {
          await push.send(
            {
              title: `Ready to review${request.category ? ` · ${request.category}` : ''}`,
              body: request.title,
              data: { screen: 'approval', id: approvalId, ...(request.category ? { category: request.category } : {}) },
              channelId: 'reviews',
            },
            { reviewCategory: request.category },
          );
        }
      },
    },
  });

  const worker = createJobsWorker(
    workerConnection,
    createProcessor({ prisma, redis: commandConnection, publish, workflowQueue, vault, notifier: alerts, push }),
  );

  const workflowWorker = createWorkflowWorker(workflowConnection, orchestrator.processor);

  worker.on('failed', (job, error) => {
    logger.error('Queue reported failure', { jobId: job?.id, error: error.message });
  });
  worker.on('error', (error) => logger.error('Worker error', { error: error.message }));
  workflowWorker.on('error', (error) =>
    logger.error('Workflow worker error', { error: error.message }),
  );

  scheduler.start();

  logger.info('Worker ready', {
    tools: toolRegistry.ids(),
    concurrency: Number(process.env.WORKER_CONCURRENCY ?? 4),
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info(`Received ${signal} — draining`);
    await scheduler.stop();
    // Closed explicitly so the Gateway session ends cleanly. Left open,
    // Discord holds it until its own timeout and the next worker's login is
    // treated as a second session on the same token.
    await discord?.stop();
    await worker.close();
    // After the workers, so anything mid-capture has finished. A browser left
    // running outlives the worker and holds hundreds of megabytes with nothing
    // to reap it.
    await closeBrowser();
    await workflowWorker.close();
    await jobsQueue.close();
    await workflowQueue.close();
    await prisma.$disconnect();
    workerConnection.disconnect();
    workflowConnection.disconnect();
    commandConnection.disconnect();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  logger.error('Worker failed to start', {
    error: error instanceof Error ? error.message : String(error),
  });
  process.exit(1);
});
