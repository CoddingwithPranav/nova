import type { PrismaClient } from '@homelab/db';
import type { JobPayload, Queue, Redis, WorkflowPayload } from '@homelab/queue';
import { toolRegistry } from '@homelab/tool-registry';
import { resolveToolManifest, type AnyTool } from '@homelab/tool-sdk';
import {
  ACCOUNT_BANNED_CODE,
  AUTOMATIONS_STOPPED_CODE,
  DAILY_LIMIT_CODE,
  SWITCHED_OFF_CODE,
  TOOL_DISABLED_CODE,
  accountBannedMessage,
  dailyLimitMessage,
  switchedOffMessage,
  laneSlotsFor,
  PLATFORMS,
  poolKeyOf,
  resolveLabSettings,
  DEFAULT_GENERATION_SETTINGS,
  DEFAULT_RECOVERY_SETTINGS,
  type AutomationSettings,
  type GenerationSettings,
  type RecoverySettings,
  SCHEDULER_LEADER_KEY,
  splitPoolKey,
  type SocialPlatform,
  type ToolResources,
} from '@homelab/shared';
import {
  describePool,
  loadCapacity,
  DEFAULT_PUBLISH_POLICY,
  pacingPolicyFrom,
  planAdmission,
  ResourceLedger,
  type Candidate,
  type PoolMember,
  type PoolState,
} from '@homelab/scheduler';
import { createLogger } from './logger.js';
import type { Publish } from './publisher.js';
import type { FailureNotifier, PublishSkipReason } from './failure-notifier.js';
import {
  accountOf,
  loadLastPublish,
  loadPublishHistory,
  loadRunPublishers,
  PACING_REASON_PREFIXES,
  pacePublishers,
  type PacedJob,
} from './publish-pacing.js';
import { recoverOrphanedJobs } from './recovery.js';
import { createScheduleDispatcher } from './schedule-dispatcher.js';
import { createStatsRefresher } from './stats-refresher.js';
import { createIdeasRefresher } from './ideas-refresher.js';
import { poolMembersFrom } from './account-cooldown.js';

/** Reasons Flow renders were held under, before that pacing was removed. */
const FORMER_FLOW_HOLDS = ['Quiet hours — Flow renders', 'Flow clips an hour across the lab'] as const;
/** The Flow lane's size: effectively none - the gateway's per-account queue is the gate. */
const UNCAPPED_FLOW_LANE = 1000;

/**
 * Admission control: the only path from QUEUED to the execution queue.
 *
 * Nothing reaches BullMQ until its resources are reserved, so a job sitting in
 * the queue is a job the machine can actually run. `WORKER_CONCURRENCY` then
 * caps how many admitted jobs one process handles at once, rather than being
 * the thing that stops two 12 GB models colliding
 * (docs/resource-scheduler.md).
 */

const TICK_MS = 500;

/**
 * Only one process admits at a time. Several workers is a supported setup, and
 * two of them planning against the same ledger would each believe the other's
 * headroom was theirs — the atomic reserve would catch it, but the plans would
 * thrash. A short lease means a crashed leader is replaced within a tick or two.
 */
const LEADER_TTL_MS = 3000;

/** How many waiting jobs one round considers. Ample for a personal lab. */
const SCAN_LIMIT = 200;

/**
 * How often expired leases are swept, in ticks.
 *
 * Recovery at worker start is not sufficient on its own: a job whose worker
 * died while the *leader* kept running would sit RESERVED forever, because
 * nothing would notice its lease had lapsed until the next restart. At 500ms a
 * tick this is every 30 seconds, which is cheap and bounds how long a job can
 * be stranded.
 */
const SWEEP_EVERY_TICKS = 60;

/**
 * How often workflow schedules are checked, in ticks.
 *
 * At 500ms a tick this is every ten seconds. The finest granularity a schedule
 * can express is one minute, so checking on every tick would be 120 wasted
 * queries a minute to gain nothing — and this runs inside the leader lock,
 * where redundant work is redundant for the whole lab.
 */
const DISPATCH_EVERY_TICKS = 20;

/**
 * How often published posts are checked for a due stats read: once a minute.
 * The cadence lives on the post (`nextStatsAt`), not here.
 */
const STATS_EVERY_TICKS = 120;

/**
 * Every minute, the gateway watcher looks for jobs parked on an outage — and
 * reads the gateway only when there are some.
 */
const GATEWAY_WATCH_EVERY_TICKS = 120;

/** `Job.errorCode` / `NodeRun.errorCode` of a publisher skipped at its account's daily cap. */
export const DAILY_LIMIT = DAILY_LIMIT_CODE;
export const TOOL_DISABLED = TOOL_DISABLED_CODE;
export const SWITCHED_OFF = SWITCHED_OFF_CODE;
export const AUTOMATIONS_STOPPED = AUTOMATIONS_STOPPED_CODE;
export const ACCOUNT_BANNED = ACCOUNT_BANNED_CODE;

export interface SchedulerLoopDeps {
  prisma: PrismaClient;
  redis: Redis;
  queue: Queue<JobPayload>;
  workflowQueue: Queue<WorkflowPayload>;
  publish: Publish;
  ledger?: ResourceLedger;
  /**
   * The Discord button listener, kept single by this loop's leader lock.
   *
   * Optional: a lab with no Discord credential runs without one, and every
   * approval still resolves through the dashboard.
   */
  discord?: { start(): Promise<void>; stop(): Promise<void> } | undefined;
  /** Releases jobs parked on an AI gateway outage once it answers (ADR 0028). */
  gatewayWatcher?: { tick(now?: Date): Promise<number> } | undefined;
  /** Sends Settings → Generation to the gateways (docs/flow-accounts.md). */
  /** The nightly account check (docs/flow-accounts.md). */
  accountChecker?: { tick(settings: GenerationSettings): Promise<boolean> } | undefined;
  /** Records accounts the gateway found bad between checks, every five minutes (docs/flow-accounts.md). */
  accountWatch?: { tick(now?: Date): boolean } | undefined;
  /** Re-checks accounts that look wrong, in the gateway's quiet gaps (docs/account-recovery.md). */
  accountRecovery?: { tick(settings: RecoverySettings): Promise<boolean> } | undefined;
  /** Re-runs a failed run whose failures were all transient, once (ADR 0034). */
  autoRetry?: { tick(): Promise<number> } | undefined;
  /**
   * Delivers runs parked at a final review and starts held scheduled runs
   * when a slot is free — the orchestrator's `sweep`.
   */
  runSweep?: { tick(): Promise<{ delivered: number; released: number }> } | undefined;
  /**
   * The same, for Antigravity. A separate watcher because the probe is a
   * quota read on a credential rather than an unauthenticated health route —
   * nothing the gateway watcher does applies (docs/adr/0032).
   */
  antigravityWatcher?: { tick(now?: Date): Promise<number> } | undefined;
  /** Discord alerts — here for a post skipped at its account's daily cap. */
  notifier?: Pick<FailureNotifier, 'publishSkipped'> | undefined;
  /** Alerts on a post the platform flagged, and an account with a pattern of them. */
  policyGuard?: { tick(now?: Date): Promise<number> } | undefined;
  /** Reads each YouTube channel's public page; benches one YouTube removed. */
  channelStanding?: { tick(now?: Date): Promise<number> } | undefined;
}

export interface SchedulerLoop {
  /** Runs one admission round. Exposed so tests and /system can force a pass. */
  tick(): Promise<number>;
  start(): void;
  stop(): Promise<void>;
}

export function createSchedulerLoop({
  prisma,
  redis,
  queue,
  workflowQueue,
  publish,
  ledger = new ResourceLedger(redis),
  discord,
  gatewayWatcher,
  accountChecker,
  accountWatch,
  accountRecovery,
  autoRetry,
  runSweep,
  antigravityWatcher,
  notifier,
  policyGuard,
  channelStanding,
}: SchedulerLoopDeps): SchedulerLoop {
  // Shares the leader lock this loop already holds, rather than electing a
  // second leader that could disagree with the first.
  const schedules = createScheduleDispatcher({ prisma, workflowQueue });
  const stats = createStatsRefresher({ prisma, publish });
  const ideas = createIdeasRefresher({ prisma, publish });
  const logger = createLogger('scheduler');
  const capacity = loadCapacity();
  // Settings → Publishing, re-read every sweep so a change there takes
  // effect within half a minute and without a restart. Until the first read
  // succeeds, and whenever one fails, the last good value stands.
  let pacing = DEFAULT_PUBLISH_POLICY;
  let generation: GenerationSettings = DEFAULT_GENERATION_SETTINGS;
  let recovery: RecoverySettings = DEFAULT_RECOVERY_SETTINGS;
  let automation: AutomationSettings = { enabled: true };
  // The registry is fixed for the life of the process, so which tools post
  // to a social account is decided once.
  const publisherPlatforms = new Map<string, SocialPlatform>(
    toolRegistry
      .list()
      .filter((tool) => tool.social?.role === 'publish')
      .map((tool) => [tool.id, tool.social!.platform]),
  );
  const publisherToolIds = new Set(publisherPlatforms.keys());
  const instanceId = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

  let timer: NodeJS.Timeout | null = null;
  let running = false;
  let ticks = 0;

  logger.info('Resource budget', {
    cpuCores: capacity.cpuCores,
    memoryMb: capacity.memoryMb,
    vramMb: capacity.vramMb,
    gpuSlots: capacity.gpuSlots,
    source: capacity.source,
  });

  async function acquireLeadership(): Promise<boolean> {
    const result = await redis.set(
      SCHEDULER_LEADER_KEY,
      instanceId,
      'PX',
      LEADER_TTL_MS,
      'NX',
    );
    if (result === 'OK') return true;

    // Already the leader? Extend rather than wait a full tick to reclaim.
    const holder = await redis.get(SCHEDULER_LEADER_KEY);
    if (holder !== instanceId) return false;
    await redis.pexpire(SCHEDULER_LEADER_KEY, LEADER_TTL_MS);
    return true;
  }

  async function tick(): Promise<number> {
    if (!(await acquireLeadership())) return 0;

    ticks += 1;

    if (ticks % DISPATCH_EVERY_TICKS === 0) {
      // Failures here are logged by the dispatcher itself and must never stop
      // admission: a broken schedule cannot be allowed to halt every job in
      // the lab.
      const fired = await schedules.tick().catch((error: unknown) => {
        logger.error('Schedule dispatch failed', { error: String(error) });
        return 0;
      });
      if (fired > 0) logger.info('Schedules fired', { count: fired });
    }

    if (ticks % STATS_EVERY_TICKS === 0) {
      // Writes ordinary QUEUED Jobs, which the rounds below admit like any
      // other. A failure here is a stale number on a page, never a stopped lab.
      const written = await stats.tick().catch((error: unknown) => {
        logger.warn('Stats refresh failed', { error: String(error) });
        return 0;
      });
      if (written > 0) logger.info('Stats refresh jobs written', { count: written });
      // The day's ideas research, on the same cadence and with the same
      // consequence for a failure: a list a day old, never a stopped lab.
      const researched = await ideas.tick().catch((error: unknown) => {
        logger.warn('Ideas research scheduling failed', { error: String(error) });
        return 0;
      });
      if (researched > 0) logger.info('Ideas research jobs written', { count: researched });
    }

    if (gatewayWatcher && ticks % GATEWAY_WATCH_EVERY_TICKS === 0) {
      // Pulls parked jobs forward; admission below takes them on this very
      // tick. A failed read is a job released a minute later, never a stall.
      const released = await gatewayWatcher.tick().catch((error: unknown) => {
        logger.warn('Gateway watch failed', { error: String(error) });
        return 0;
      });
      if (released > 0) logger.info('Released jobs waiting on the AI gateway', { count: released });
    }

    if (accountRecovery && ticks % GATEWAY_WATCH_EVERY_TICKS === 0) {
      // In the background: a probe can take a minute and admission must not
      // wait on it. The recovery holds its own one-at-a-time guard.
      void accountRecovery.tick(recovery);
    }

    if (autoRetry && ticks % GATEWAY_WATCH_EVERY_TICKS === 0) {
      // Under the leader lock, like every other sweep here: two workers
      // re-running the same run would be two runs.
      const started = await autoRetry.tick().catch((error: unknown) => {
        logger.warn('The automatic re-run sweep failed', { error: String(error) });
        return 0;
      });
      if (started > 0) logger.info('Re-ran runs whose failures were all transient', { count: started });
    }

    if (runSweep && ticks % GATEWAY_WATCH_EVERY_TICKS === 0) {
      const swept = await runSweep.tick().catch((error: unknown) => {
        logger.warn('The run sweep failed', { error: String(error) });
        return { delivered: 0, released: 0 };
      });
      if (swept.delivered > 0 || swept.released > 0) logger.info('Run sweep', swept);
    }

    if (antigravityWatcher && ticks % GATEWAY_WATCH_EVERY_TICKS === 0) {
      const released = await antigravityWatcher.tick().catch((error: unknown) => {
        logger.warn('Antigravity watch failed', { error: String(error) });
        return 0;
      });
      if (released > 0) {
        logger.info('Released jobs waiting on Antigravity', { count: released });
      }
    }

    if (policyGuard && ticks % STATS_EVERY_TICKS === 0) {
      // A read of rows the stats refresher just wrote, so it runs on the same
      // cadence. A failed sweep is a flagged post noticed a cycle later,
      // never a stopped lab — but never silent for long, since the posts
      // themselves do not change status on their own.
      const flagged = await policyGuard.tick().catch((error: unknown) => {
        logger.warn('Policy guard sweep failed', { error: String(error) });
        return 0;
      });
      if (flagged > 0) logger.warn('Flagged posts found', { count: flagged });
    }

    if (channelStanding && ticks % STATS_EVERY_TICKS === 0) {
      // Each channel gates on its own last attempt (six hours), a few per
      // pass: a failed pass is a termination noticed a minute later.
      const changed = await channelStanding.tick().catch((error: unknown) => {
        logger.warn('Channel standing sweep failed', { error: String(error) });
        return 0;
      });
      if (changed > 0) logger.warn('Channel standing changed', { count: changed });
    }

    // Under the leader lock, and re-checked on the same interval as the
    // sweep: Discord allows one Gateway session per token, and a credential
    // added or rotated in Settings has to take effect without a redeploy.
    // `start` is idempotent — it returns immediately when already connected
    // with the same token.
    if (ticks === 1 || ticks % SWEEP_EVERY_TICKS === 0) {
      await prisma.labSetting
        .findMany({ where: { key: { in: ['publishing', 'platforms', 'generation', 'recovery', 'automation'] } } })
        .then((rows) => {
          const settings = resolveLabSettings(rows);
          pacing = pacingPolicyFrom(settings.publishing, settings.platforms);
          generation = settings.generation;
          recovery = settings.recovery;
          automation = settings.automation;
        })
        .catch((error: unknown) => {
          logger.warn('Could not read the publishing settings; keeping the last ones', { error: String(error) });
        });
      // A hold was decided under the settings of its moment. Bring every
      // held publisher back into the scan so it is paced again against the
      // settings in force now: raising an account's limit must release a job
      // parked under the old one, not leave it waiting for a slot that no
      // longer applies (2026-09-15, a YouTube post held 35 minutes past the
      // change). An unchanged hold recomputes the same slot and says nothing.
      await prisma.job
        .updateMany({
          where: {
            status: 'QUEUED',
            toolId: { in: [...publisherToolIds] },
            scheduledFor: { gt: new Date() },
            OR: PACING_REASON_PREFIXES.map((prefix) => ({ blockedReason: { startsWith: prefix } })),
          },
          data: { scheduledFor: new Date() },
        })
        .catch(() => undefined);
      // Flow renders held under the pacing that was removed (2026-10-31)
      // go at once rather than waiting out an hour or the night.
      await prisma.job
        .updateMany({
          where: {
            status: 'QUEUED',
            scheduledFor: { gt: new Date() },
            OR: FORMER_FLOW_HOLDS.map((marker) => ({ blockedReason: { contains: marker } })),
          },
          data: { scheduledFor: new Date() },
        })
        .catch(() => undefined);
      await accountChecker?.tick(generation).catch(() => false);
      accountWatch?.tick();
    }

    if (ticks % SWEEP_EVERY_TICKS === 0 && discord) {
      await discord.start().catch((error: unknown) => {
        logger.warn('Could not connect the Discord gateway', { error: String(error) });
      });
    }

    if (ticks % SWEEP_EVERY_TICKS === 0) {
      const reclaimed = await recoverOrphanedJobs(prisma, redis, queue).catch(() => null);
      if (reclaimed &&
        (reclaimed.retriedJobs > 0 || reclaimed.failedJobs > 0 || reclaimed.settledRuns > 0)) {
        logger.warn('Reclaimed stranded work', { ...reclaimed });
      }
    }

    const now = new Date();
    const waiting = await prisma.job.findMany({
      where: {
        status: 'QUEUED',
        OR: [{ scheduledFor: null }, { scheduledFor: { lte: now } }],
      },
      orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
      take: SCAN_LIMIT,
    });
    if (waiting.length === 0) return 0;

    const held = await holdPacedPublishers(waiting, now);

    // Admission is where `Tool.enabled` has to be read, not only submission:
    // a job queued before the switch was flipped would otherwise run, and the
    // operator who disabled a tool has every reason to believe nothing of it
    // is still going to execute.
    const disabled = new Set(
      (
        await prisma.tool
          .findMany({ where: { enabled: false }, select: { id: true } })
          .catch(() => [] as Array<{ id: string }>)
      ).map((row) => row.id),
    );

    const candidates: Candidate[] = [];
    for (const job of waiting) {
      if (held.has(job.id)) continue;
      const tool = toolRegistry.get(job.toolId);
      if (!tool) {
        // The tool was removed while the job waited. Failing it is honest;
        // leaving it QUEUED forever is not.
        await failJob(job.id, job.toolId, `Tool "${job.toolId}" is no longer registered`);
        continue;
      }
      if (disabled.has(job.toolId)) {
        await skipJob({
          jobId: job.id,
          reason: `"${job.toolId}" was disabled while this job was queued, so it was not run.`,
          code: TOOL_DISABLED,
          logMessage: 'Skipped a job whose tool is disabled',
          logContext: { toolId: job.toolId },
          notify: false,
        });
        continue;
      }
      if (!automation.enabled) {
        await skipJob({
          jobId: job.id,
          reason: 'Automations are paused, so this job was not run.',
          code: AUTOMATIONS_STOPPED,
          logMessage: 'Skipped a job while automations are stopped',
          logContext: { toolId: job.toolId },
          notify: false,
        });
        continue;
      }
      candidates.push({
        jobId: job.id,
        toolId: job.toolId,
        priority: job.priority,
        waitingMs: now.getTime() - job.createdAt.getTime(),
        resources: resourcesFor(tool, job.input),
      });
    }
    if (candidates.length === 0) return 0;

    const reserved = await ledger.reserved();
    // Per-tool lease counts, for tools whose limit is a remote account rather
    // than this machine's capacity. Read from the same snapshot as `reserved`
    // so the two cannot disagree about what is running.
    const liveLeases = await ledger.leases();
    const leasesByTool = new Map<string, number>();
    const poolInUse = new Map<string, number>();
    for (const lease of liveLeases) {
      leasesByTool.set(lease.toolId, (leasesByTool.get(lease.toolId) ?? 0) + 1);
      if (lease.pool) poolInUse.set(lease.pool, (poolInUse.get(lease.pool) ?? 0) + 1);
    }

    const members = await poolMembership(
      new Set(candidates.map((entry) => poolKeyOf(entry.resources)).filter(isPool)),
    );
    const pools = new Map<string, PoolState>();
    for (const [name, roster] of members) {
      pools.set(name, {
        total: roster.reduce((sum, member) => sum + member.slots, 0),
        inUse: poolInUse.get(name) ?? 0,
      });
    }

    const plan = planAdmission(capacity, reserved, candidates, leasesByTool, pools);

    let admitted = 0;
    for (const decision of plan.decisions) {
      const candidate = candidates.find((entry) => entry.jobId === decision.jobId);
      if (!candidate) continue;

      if (decision.permanent) {
        await failJob(decision.jobId, candidate.toolId, decision.reason ?? 'Cannot be scheduled');
        continue;
      }
      if (!decision.admitted) {
        await noteBlocked(decision.jobId, decision.reason);
        continue;
      }
      if (await admit(candidate, members.get(poolKeyOf(candidate.resources) ?? '') ?? [])) {
        admitted += 1;
      }
    }

    return admitted;
  }

  /**
   * The plan said yes; the ledger is what actually decides. Reserving here —
   * not while planning — is what makes the whole thing race-free, because the
   * ledger's compare-and-write is a single atomic script.
   */
  /**
   * Who is in each named pool, right now.
   *
   * Read every round rather than cached: a Kaggle account added, disabled or
   * given more slots in Settings must take effect on the next tick, and a
   * deleted one must stop being handed out immediately. A pool name is a
   * credential type, so this is one query.
   */
  async function poolMembership(
    keys: ReadonlySet<string>,
  ): Promise<Map<string, PoolMember[]>> {
    const membership = new Map<string, PoolMember[]>();
    if (keys.size === 0) return membership;

    // A key is `type` or `type:lane`; one query per type serves every lane.
    const lanesByType = new Map<string, Set<string | null>>();
    for (const key of keys) {
      const { pool, lane } = splitPoolKey(key);
      const lanes = lanesByType.get(pool) ?? new Set<string | null>();
      lanes.add(lane);
      lanesByType.set(pool, lanes);
    }

    const rows = await prisma.credential.findMany({
      where: { type: { in: [...lanesByType.keys()] } },
      // `metadata` for the cooldown `poolMembersFrom` reads: an account the
      // provider told us to wait on is not a member until it has.
      select: { id: true, type: true, poolSlots: true, poolLanes: true, metadata: true },
      // Stable order, so the same account is preferred while it has room —
      // which keeps a single-job lab on one account and its notebook warm,
      // rather than alternating and paying a cold start every time.
      orderBy: { createdAt: 'asc' },
    });

    // The Flow lane has no cap of its own (operator, 2026-10-31): the
    // gateway's queue renders one video per account at a time and hands the
    // next to whichever account is free, so the lab sends whatever is ready.
    const slotsFor = (row: { type: string; poolSlots: number; poolLanes: unknown }, lane: string | null) =>
      row.type === 'api-wrapper' && lane === 'flow' && row.poolSlots > 0 ? UNCAPPED_FLOW_LANE : laneSlotsFor(row, lane);
    for (const [key, members] of poolMembersFrom(rows, lanesByType, slotsFor)) {
      if (keys.has(key)) membership.set(key, members);
    }
    for (const key of keys) if (!membership.has(key)) membership.set(key, []);
    return membership;
  }

  async function admit(candidate: Candidate, poolMembers: PoolMember[]): Promise<boolean> {
    const reservation = await ledger.reserve(
      candidate.jobId,
      candidate.toolId,
      candidate.resources,
      capacity,
      poolMembers,
    );

    if (!reservation.ok) {
      // Another process got there first between planning and reserving. Not an
      // error — just try again next tick.
      // "waiting for pool" reads as gibberish; the pool is a place, not a
      // quantity, so it gets its own sentence.
      await noteBlocked(
        candidate.jobId,
        reservation.reason === 'pool'
          ? `every ${describePool(poolKeyOf(candidate.resources) ?? "")} worker is busy`
          : `waiting for ${reservation.reason}`,
      );
      return false;
    }

    const manifest = resolveToolManifest(toolRegistry.require(candidate.toolId));

    try {
      await prisma.$transaction([
        prisma.job.update({
          where: { id: candidate.jobId },
          data: {
            status: 'RESERVED',
            blockedReason: null,
            events: {
              create: {
                level: 'INFO',
                message: describeReservation(candidate),
              },
            },
          },
        }),
        prisma.resourceLease.upsert({
          where: { jobId: candidate.jobId },
          create: {
            jobId: candidate.jobId,
            toolId: candidate.toolId,
            cpuCores: candidate.resources.cpuCores,
            memoryMb: candidate.resources.memoryMb,
            vramMb: candidate.resources.vramMb,
            gpu: candidate.resources.gpu,
            // Mirrored from the ledger's decision, so the worker can read its
            // assignment without a second Redis round trip and the Workers
            // panel can say which account a running job is on.
            pool: reservation.lease.pool ?? null,
            poolCredentialId: reservation.lease.poolCredentialId ?? null,
            expiresAt: new Date(reservation.lease.expiresAt),
          },
          update: {
            expiresAt: new Date(reservation.lease.expiresAt),
            pool: reservation.lease.pool ?? null,
            poolCredentialId: reservation.lease.poolCredentialId ?? null,
          },
        }),
      ]);

      // BullMQ treats the job id as a deduplication key, and a completed entry
      // lingers for an hour. A retry re-admitted through this loop reuses the
      // same id, so without this the second `add` is silently ignored and the
      // job sits RESERVED forever. Removing first makes the re-queue explicit.
      await queue.remove(candidate.jobId).catch(() => undefined);

      await queue.add(
        candidate.toolId,
        { jobId: candidate.jobId, toolId: candidate.toolId },
        {
          jobId: candidate.jobId,
          priority: candidate.priority,
          // Retries are the scheduler's business, not BullMQ's: a retry has to
          // re-enter admission or it would run without a reservation.
          attempts: 1,
        },
      );
    } catch (error) {
      // Never leave a reservation behind for a job that did not get queued.
      await ledger.release(candidate.jobId);
      logger.error('Failed to enqueue an admitted job', {
        jobId: candidate.jobId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }

    await publish({
      type: 'job.status',
      jobId: candidate.jobId,
      toolId: candidate.toolId,
      status: 'RESERVED',
    });
    if (manifest.resources.vramMb > 0 || manifest.resources.gpu) {
      await publish({
        type: 'resource.changed',
        action: 'reserved',
        jobId: candidate.jobId,
        vramMb: candidate.resources.vramMb,
        memoryMb: candidate.resources.memoryMb,
        cpuCores: candidate.resources.cpuCores,
      });
    }

    return true;
  }

  /**
   * Takes publishers out of this tick that must wait — an earlier platform in
   * their run, or a gap — and skips those whose account is at its daily cap
   * (ADR 0026). Returns the ids held back or skipped.
   *
   * A hold with a slot moves `scheduledFor`, so the scan stops returning the
   * job until then; the settings sweep brings it back to be re-paced. The
   * update is guarded on QUEUED: a job cancelled between the scan and here
   * must not be given a future it no longer has.
   */
  async function holdPacedPublishers(
    waiting: Array<{ id: string; toolId: string; input: unknown; nodeRunId: string | null; blockedReason: string | null }>,
    now: Date,
  ): Promise<Set<string>> {
    const held = new Set<string>();
    const due = waiting.filter((job) => publisherPlatforms.has(job.toolId) && accountOf(job.input));
    if (due.length === 0) return held;

    const nodeRuns = await prisma.nodeRun.findMany({
      where: { id: { in: due.map((job) => job.nodeRunId).filter((id): id is string => Boolean(id)) } },
      select: { id: true, workflowRunId: true },
    });
    const runOf = new Map(nodeRuns.map((row) => [row.id, row.workflowRunId]));
    const paced: PacedJob[] = due.map((job) => ({
      jobId: job.id,
      account: accountOf(job.input)!,
      platform: publisherPlatforms.get(job.toolId)!,
      workflowRunId: job.nodeRunId ? (runOf.get(job.nodeRunId) ?? null) : null,
    }));

    const history = await loadPublishHistory(
      prisma,
      [...new Set(paced.map((job) => job.account))],
      [...publisherToolIds],
      now,
      pacing.fallback,
    );
    const lastAnywhere = pacing.labGapMs > 0
      ? await loadLastPublish(prisma, [...publisherToolIds], now, pacing.fallback.windowMs)
      : null;
    const siblings = await loadRunPublishers(
      prisma,
      [...new Set(paced.map((job) => job.workflowRunId).filter((id): id is string => Boolean(id)))],
      publisherPlatforms,
    );
    const bannedRows = await prisma.credential.findMany({
      where: { id: { in: [...new Set(paced.map((job) => job.account))] }, bannedAt: { not: null }, banClearedAt: null },
      select: { id: true },
    });
    const bannedAccounts = new Set(bannedRows.map((row) => row.id));
    const previous = new Map(due.map((job) => [job.id, job.blockedReason]));

    for (const verdict of pacePublishers(paced, history, now, pacing, lastAnywhere, siblings, bannedAccounts)) {
      held.add(verdict.jobId);
      if (verdict.kind === 'skip') {
        if (verdict.reason === 'switched-off') await skipSwitchedOff(verdict);
        else if (verdict.reason === 'banned') await skipBanned(verdict);
        else await skipDailyLimit(verdict);
        continue;
      }
      const changed = previous.get(verdict.jobId) !== verdict.reason;
      if (verdict.until) {
        await prisma.job
          .updateMany({
            where: { id: verdict.jobId, status: 'QUEUED' },
            data: { scheduledFor: verdict.until, blockedReason: verdict.reason },
          })
          .catch(() => undefined);
      } else {
        await noteBlocked(verdict.jobId, verdict.reason);
      }
      if (changed) {
        // Said once per new reason, so the job's history shows every wait —
        // the reason itself is wiped on admission.
        await prisma.jobEvent
          .create({ data: { jobId: verdict.jobId, level: 'INFO', message: verdict.reason } })
          .catch(() => undefined);
        const toolId = due.find((job) => job.id === verdict.jobId)?.toolId ?? '';
        await publish({ type: 'job.status', jobId: verdict.jobId, toolId, status: 'QUEUED' });
      }
    }
    return held;
  }

  /**
   * A publisher whose account is at its daily cap: not posted in this run.
   *
   * The reason names the account and when it has room again; `skipJob` does
   * the rest.
   */
  async function skipDailyLimit(verdict: { jobId: string; account: string; platform: SocialPlatform; used: number; cap: number; resetsAt: Date }): Promise<void> {
    const credential = await prisma.credential
      .findUnique({ where: { id: verdict.account }, select: { name: true } })
      .catch(() => null);
    const reason = dailyLimitMessage({
      platform: PLATFORMS[verdict.platform].label,
      account: credential?.name ?? null,
      used: verdict.used,
      cap: verdict.cap,
      resetsAt: verdict.resetsAt,
    });
    await skipJob({
      jobId: verdict.jobId,
      reason,
      code: DAILY_LIMIT,
      logMessage: 'Skipped a post at its daily limit',
      logContext: { account: verdict.account },
    });
  }

  /**
   * A publisher whose platform or channel the operator switched off.
   *
   * Told apart from the daily cap because the two clear differently: a cap
   * clears by itself at a time the lab can name, and a switch clears when a
   * person flips it back. The alert goes out on the same Discord toggle, so
   * a skipped post is never silent either way.
   */
  async function skipSwitchedOff(verdict: { jobId: string; account: string; platform: SocialPlatform; wholePlatform: boolean }): Promise<void> {
    const credential = await prisma.credential
      .findUnique({ where: { id: verdict.account }, select: { name: true } })
      .catch(() => null);
    const reason = switchedOffMessage({
      platform: PLATFORMS[verdict.platform].label,
      account: credential?.name ?? null,
      wholePlatform: verdict.wholePlatform,
    });
    await skipJob({
      jobId: verdict.jobId,
      reason,
      code: SWITCHED_OFF,
      logMessage: 'Skipped a post whose platform or channel is switched off',
      logContext: { account: verdict.account, platform: verdict.platform },
      notify: 'switched-off',
    });
  }

  /**
   * A publisher whose account is benched for a policy risk.
   *
   * Told apart from a switch-off because the two clear differently: a
   * switch clears when the operator flips it back; a ban clears only
   * through `POST /credentials/:id/unban`, never on its own.
   */
  async function skipBanned(verdict: { jobId: string; account: string; platform: SocialPlatform }): Promise<void> {
    const credential = await prisma.credential
      .findUnique({ where: { id: verdict.account }, select: { name: true, banReason: true } })
      .catch(() => null);
    const reason = accountBannedMessage({
      platform: PLATFORMS[verdict.platform].label,
      account: credential?.name ?? null,
      banReason: credential?.banReason ?? null,
    });
    await skipJob({
      jobId: verdict.jobId,
      reason,
      code: ACCOUNT_BANNED,
      logMessage: 'Skipped a post whose account is benched for a policy risk',
      logContext: { account: verdict.account, platform: verdict.platform },
      notify: 'banned',
    });
  }

  /**
   * A job deliberately not run: the Job is CANCELLED and its node SKIPPED.
   *
   * Terminal and not a failure, so the run completes and "Retry failed nodes"
   * leaves it alone. This is what every operator-facing switch settles into —
   * an account at its daily cap, a platform or channel switched off, a tool
   * disabled under a job that was already queued. A failure would be a lie
   * about all three: nothing was tried and nothing went wrong.
   */
  async function skipJob(input: {
    jobId: string;
    reason: string;
    code: string;
    logMessage: string;
    logContext?: Record<string, unknown>;
    /** Whether the Discord "a post was skipped" alert goes out, and as what. */
    notify?: PublishSkipReason | false;
  }): Promise<void> {
    const { jobId, reason, code } = input;
    const row = await prisma.job
      .updateMany({
        where: { id: jobId, status: 'QUEUED' },
        data: {
          status: 'CANCELLED',
          error: reason,
          errorCode: code,
          blockedReason: null,
          finishedAt: new Date(),
        },
      })
      .catch(() => ({ count: 0 }));
    if (row.count === 0) return;
    const job = await prisma.job.findUnique({ where: { id: jobId }, select: { toolId: true, nodeRunId: true } });
    await prisma.jobEvent.create({ data: { jobId, level: 'WARN', message: reason } }).catch(() => undefined);
    await publish({ type: 'job.status', jobId, toolId: job?.toolId ?? '', status: 'CANCELLED', error: reason });
    logger.info(input.logMessage, { jobId, ...(input.logContext ?? {}) });

    if (job?.nodeRunId) {
      const nodeRun = await prisma.nodeRun
        .update({
          where: { id: job.nodeRunId },
          data: { status: 'SKIPPED', error: reason, errorCode: code, remediation: null, finishedAt: new Date() },
          select: { workflowRunId: true, nodeId: true },
        })
        .catch(() => null);
      if (nodeRun) {
        await publish({
          type: 'workflow.node',
          workflowRunId: nodeRun.workflowRunId,
          nodeId: nodeRun.nodeId,
          toolId: job.toolId,
          status: 'SKIPPED',
          error: reason,
        });
        await workflowQueue.add('advance', { workflowRunId: nodeRun.workflowRunId });
      }
    }
    if (input.notify !== false) {
      await notifier?.publishSkipped(jobId, reason, input.notify ?? 'daily-limit').catch(() => undefined);
    }
  }

  /**
   * Records why a job is still waiting, but only when the reason changed —
   * otherwise every tick would rewrite the same row twice a second.
   *
   * The null branch is not redundant: in SQL `NOT (column = 'x')` is NULL when
   * the column is NULL, so a plain inequality silently never matches a job
   * that has no reason recorded yet, which is exactly the first tick.
   */
  async function noteBlocked(jobId: string, reason: string | null): Promise<void> {
    if (!reason) return;
    await prisma.job
      .updateMany({
        where: {
          id: jobId,
          status: 'QUEUED',
          OR: [{ blockedReason: null }, { NOT: { blockedReason: reason } }],
        },
        data: { blockedReason: reason },
      })
      .catch(() => undefined);
  }

  async function failJob(jobId: string, toolId: string, reason: string): Promise<void> {
    const row = await prisma.job
      .update({
        where: { id: jobId },
        data: {
          status: 'FAILED',
          error: reason,
          blockedReason: null,
          finishedAt: new Date(),
          events: { create: { level: 'ERROR', message: reason } },
        },
        select: { nodeRunId: true },
      })
      .catch(() => null);

    await publish({ type: 'job.status', jobId, toolId, status: 'FAILED', error: reason });

    // A node's job failing before it ran is still the node failing. Without
    // this the NodeRun sat QUEUED under a FAILED job and the run stayed
    // RUNNING forever, because nothing ever advanced it.
    if (row?.nodeRunId) {
      const nodeRun = await prisma.nodeRun
        .update({
          where: { id: row.nodeRunId },
          data: {
            status: 'FAILED',
            error: reason,
            errorCode: 'PERMANENT',
            remediation: 'Register the tool or raise the machine\'s declared capacity, then retry the failed nodes.',
            finishedAt: new Date(),
          },
          select: { workflowRunId: true, nodeId: true },
        })
        .catch(() => null);
      if (nodeRun) {
        await publish({
          type: 'workflow.node',
          workflowRunId: nodeRun.workflowRunId,
          nodeId: nodeRun.nodeId,
          toolId,
          status: 'FAILED',
          error: reason,
        });
        await workflowQueue.add('advance', { workflowRunId: nodeRun.workflowRunId });
      }
    }
  }

  return {
    tick,

    start(): void {
      if (timer) return;
      timer = setInterval(() => {
        if (running) return; // A slow round must not overlap the next one.
        running = true;
        void tick()
          .catch((error: unknown) => {
            logger.error('Admission round failed', {
              error: error instanceof Error ? error.message : String(error),
            });
          })
          .finally(() => {
            running = false;
          });
      }, TICK_MS);
      timer.unref();
      logger.info('Admission loop started', { tickMs: TICK_MS });
    },

    async stop(): Promise<void> {
      if (timer) clearInterval(timer);
      timer = null;
      // Hand leadership over immediately rather than making the next process
      // wait out the lease.
      const holder = await redis.get(SCHEDULER_LEADER_KEY).catch(() => null);
      if (holder === instanceId) await redis.del(SCHEDULER_LEADER_KEY).catch(() => undefined);
    },
  };
}

function describeReservation(candidate: Candidate): string {
  const parts: string[] = [];
  if (candidate.resources.vramMb > 0) parts.push(`${candidate.resources.vramMb} MB VRAM`);
  if (candidate.resources.memoryMb > 0) parts.push(`${candidate.resources.memoryMb} MB RAM`);
  if (candidate.resources.cpuCores > 0) parts.push(`${candidate.resources.cpuCores} CPU`);
  return parts.length > 0 ? `Reserved ${parts.join(', ')}` : 'Admitted — no resources reserved';
}

/** Narrows `string | null` for the pool names a round has to look up. */
function isPool(name: string | null): name is string {
  return name !== null;
}

/**
 * A tool's declared resources, with the lane resolved for this job's input
 * when the tool decides it per input (an image node whose provider dropdown
 * picks the gateway lane). The manifest's fixed lane otherwise.
 */
function resourcesFor(tool: AnyTool, input: unknown): ToolResources {
  const resources = resolveToolManifest(tool).resources;
  if (!resources.pool || !tool.laneFor) return resources;
  try {
    const lane = tool.laneFor(input);
    return { ...resources, lane: lane || null };
  } catch {
    // An input that fails the tool's own lane logic is one the tool's schema
    // let through; falling back to the un-laned pool is the honest reading.
    return resources;
  }
}
