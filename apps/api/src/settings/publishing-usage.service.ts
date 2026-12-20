import { Injectable } from '@nestjs/common';
import { toolRegistry } from '@homelab/tool-registry';
import { capResetsAt, nextLabSlot, nextPublishSlot, pacingFor, pacingPolicyFrom, postsInWindow } from '@homelab/scheduler';
import {
  dailyLimitMessage,
  publisherEnabled,
  platformEnabled,
  switchedOffMessage,
  PLATFORMS,
  type PublishingPreview,
  type PublishingUsage,
  type SocialPlatform,
  type UpcomingPost,
  type WorkflowGraph,
} from '@homelab/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { LabSettingsService } from './lab-settings.service.js';

const DAY_MS = 24 * 60 * 60_000;

/**
 * How much of its daily allowance each social account has used, what is
 * waiting to post, and what a run would meet — for Settings → Publishing, the
 * Automations list and the warning before a run or an approval.
 *
 * The same two sources the worker's pacing reads (`loadPublishHistory`):
 * `PublishedPost` rows, and publisher jobs in flight or finished but not yet
 * recorded — so "2 of 3 today" here and a held publisher on the Jobs page
 * agree. Read-only; the worker is still the only thing that holds or skips a
 * post.
 */
@Injectable()
export class PublishingUsageService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly lab: LabSettingsService,
  ) {}

  private publisherPlatforms(): Map<string, SocialPlatform> {
    return new Map(
      toolRegistry
        .list()
        .filter((tool) => tool.social?.role === 'publish')
        .map((tool) => [tool.id, tool.social!.platform]),
    );
  }

  async usage(now = new Date()): Promise<PublishingUsage[]> {
    const db = this.prisma.client;
    const types = Object.values(PLATFORMS).map((platform) => platform.credentialType);
    const credentials = await db.credential.findMany({ where: { type: { in: types } }, select: { id: true } });
    if (credentials.length === 0) return [];

    const ids = credentials.map((credential) => credential.id);
    const windowStart = new Date(now.getTime() - DAY_MS);
    const history = new Map<string, Date[]>(ids.map((id) => [id, []]));

    const posts = await db.publishedPost.findMany({
      where: { credentialId: { in: ids }, publishedAt: { gt: windowStart } },
      select: { credentialId: true, publishedAt: true, jobId: true },
    });
    const recorded = new Set<string>();
    for (const post of posts) {
      if (post.jobId) recorded.add(post.jobId);
      if (post.credentialId) history.get(post.credentialId)?.push(post.publishedAt);
    }

    const jobs = await db.job.findMany({
      where: {
        toolId: { in: [...this.publisherPlatforms().keys()] },
        OR: [{ status: { in: ['RESERVED', 'RUNNING'] } }, { status: 'COMPLETED', finishedAt: { gt: windowStart } }],
      },
      select: { id: true, input: true, startedAt: true, finishedAt: true },
    });
    for (const job of jobs) {
      if (recorded.has(job.id)) continue;
      const account = (job.input as Record<string, unknown> | null)?.['account'];
      if (typeof account === 'string') history.get(account)?.push(job.finishedAt ?? job.startedAt ?? now);
    }

    const policy = pacingPolicyFrom((await this.lab.get()).publishing);
    const newest = (dates: readonly Date[]) => dates.reduce<Date | null>((latest, when) => (!latest || when > latest ? when : latest), null);
    // The lab-wide gap holds every account after any post, so it bounds each account's next slot too.
    const labSlot = nextLabSlot(newest([...history.values()].flat()), now, policy);
    return ids.map((credentialId) => {
      const at = history.get(credentialId) ?? [];
      const last = newest(at);
      const pacing = pacingFor(policy, credentialId);
      const own = nextPublishSlot(at, now, pacing);
      const slot = own && labSlot ? (own > labSlot ? own : labSlot) : (own ?? labSlot);
      const full = capResetsAt(at, now, pacing);
      return {
        credentialId,
        last24h: postsInWindow(at, now, pacing),
        lastAt: last?.toISOString() ?? null,
        nextSlotAt: slot?.toISOString() ?? null,
        cap: pacing.maxPerWindow,
        fullUntil: full?.toISOString() ?? null,
      };
    });
  }

  /** Every publisher waiting to go out, soonest first. */
  async upcoming(): Promise<UpcomingPost[]> {
    const db = this.prisma.client;
    const platforms = this.publisherPlatforms();
    const jobs = await db.job.findMany({
      where: { toolId: { in: [...platforms.keys()] }, status: 'QUEUED' },
      select: {
        id: true,
        toolId: true,
        input: true,
        scheduledFor: true,
        blockedReason: true,
        nodeRun: { select: { nodeId: true, workflowRunId: true, run: { select: { workflowId: true, workflow: { select: { name: true } } } } } },
      },
      take: 100,
    });
    const accounts = [...new Set(jobs.map((job) => accountOf(job.input)).filter((id): id is string => Boolean(id)))];
    const labels = new Map(
      (await db.credential.findMany({ where: { id: { in: accounts } }, select: { id: true, name: true } })).map((row) => [row.id, row.name]),
    );
    return jobs
      .map((job) => {
        const account = accountOf(job.input);
        return {
          jobId: job.id,
          platform: platforms.get(job.toolId)!,
          accountLabel: account ? (labels.get(account) ?? null) : null,
          workflowId: job.nodeRun?.run.workflowId ?? null,
          workflowName: job.nodeRun?.run.workflow.name ?? null,
          workflowRunId: job.nodeRun?.workflowRunId ?? null,
          nodeId: job.nodeRun?.nodeId ?? null,
          scheduledFor: job.scheduledFor?.toISOString() ?? null,
          blockedReason: job.blockedReason,
        };
      })
      .sort((a, b) => (a.scheduledFor ?? '').localeCompare(b.scheduledFor ?? ''));
  }

  /**
   * What each publisher in a graph would meet if it posted now: its
   * account's use of the day, and a warning when the day is already full.
   *
   * "Would", because a run reaches its publishers minutes or hours later: a
   * full account may have room by then, and the worker decides at that
   * moment. The warning says so.
   */
  async preview(graph: WorkflowGraph, now = new Date()): Promise<PublishingPreview[]> {
    const platforms = this.publisherPlatforms();
    const nodes = graph.nodes.filter((node) => platforms.has(node.toolId));
    if (nodes.length === 0) return [];
    const switches = (await this.lab.get()).platforms;
    const usage = new Map((await this.usage(now)).map((row) => [row.credentialId, row]));
    const accountIds = nodes.map((node) => literalAccount(node.inputs['account'])).filter((id): id is string => Boolean(id));
    const labels = new Map(
      (await this.prisma.client.credential.findMany({ where: { id: { in: accountIds } }, select: { id: true, name: true } })).map((row) => [
        row.id,
        row.name,
      ]),
    );
    return nodes.map((node) => {
      const platform = platforms.get(node.toolId)!;
      const credentialId = literalAccount(node.inputs['account']);
      const row = credentialId ? usage.get(credentialId) : undefined;
      const accountLabel = credentialId ? (labels.get(credentialId) ?? null) : null;
      // The switch is checked first and reported first: it is the certain one,
      // and it is the one that needs a person.
      const switchedOff = !publisherEnabled(switches, platform, credentialId);
      const full = Boolean(row?.fullUntil);
      return {
        nodeId: node.id,
        nodeLabel: node.label ?? node.id,
        platform,
        credentialId,
        accountLabel,
        used: row?.last24h ?? 0,
        cap: row?.cap ?? 0,
        fullUntil: row?.fullUntil ?? null,
        switchedOff,
        willSkip: switchedOff || full,
        warning: switchedOff
          ? switchedOffMessage({
              platform: PLATFORMS[platform].label,
              account: accountLabel,
              wholePlatform: !platformEnabled(switches, platform),
            })
          : full && row?.fullUntil
            ? dailyLimitMessage(
                { platform: PLATFORMS[platform].label, account: accountLabel, used: row.last24h, cap: row.cap, resetsAt: row.fullUntil },
                'will-skip',
              )
            : null,
      };
    });
  }
}

function accountOf(input: unknown): string | null {
  const account = input && typeof input === 'object' ? (input as Record<string, unknown>)['account'] : null;
  return typeof account === 'string' && account.length > 0 ? account : null;
}

function literalAccount(binding: unknown): string | null {
  if (!binding || typeof binding !== 'object') return null;
  const entry = binding as { kind?: string; value?: unknown };
  return entry.kind === 'literal' && typeof entry.value === 'string' && entry.value.length > 0 ? entry.value : null;
}
