import { Injectable } from '@nestjs/common';
import type { AgentTool } from '@homelab/agent';
import type { AntigravityAccount } from '@homelab/antigravity';
import {
  IDEA_STATUSES,
  type AccountStatus,
  type FlowCapacityDto,
  type IdeaStatus,
  type SystemMetrics,
  type WorkflowRunStatus,
} from '@homelab/shared';
import { GatewayService } from '../gateway/gateway.service.js';
import { FlowCapacityService } from '../system/flow-capacity.service.js';
import { SystemService } from '../system/system.service.js';
import { AntigravityAccountStore } from '../antigravity/account-store.js';
import { LabSettingsService } from '../settings/lab-settings.service.js';
import { IdeasService } from '../ideas/ideas.service.js';
import { RunsService } from '../workflows/runs.service.js';

/**
 * Nova's hands on the lab around the tools: its health, the Ideas page, and
 * run history. The operator asked for these on 2026-10-06 ("update the
 * capability of the nova agent").
 *
 * Each is a caller of the service the dashboard already uses — the Overview's
 * account status, the Ideas page's research, the Runs page's bulk delete — so
 * there is still one implementation of each act (see `nova.module.ts`).
 * `lab_health` and the idea reads are free; research spends Antigravity quota
 * and a delete cannot be undone, so both sit behind the confirm card.
 */
@Injectable()
export class NovaLabTools {
  constructor(
    private readonly gateway: GatewayService,
    private readonly flow: FlowCapacityService,
    private readonly system: SystemService,
    private readonly antigravity: AntigravityAccountStore,
    private readonly settings: LabSettingsService,
    private readonly ideas: IdeasService,
    private readonly runs: RunsService,
  ) {}

  handles(name: string): boolean {
    return LAB_TOOL_NAMES.has(name);
  }

  summarise(name: string, record: Record<string, unknown>): string {
    switch (name) {
      case 'lab_health':
        return 'Checking the lab’s health';
      case 'list_ideas':
        return record.topic ? `Reading ideas for ${String(record.topic)}` : 'Reading the ideas';
      case 'set_idea':
        return `Updating idea ${String(record.ideaId ?? '')}`;
      case 'research_ideas':
        return record.topic ? `Researching new ideas for ${String(record.topic)}` : 'Researching new ideas for every topic';
      case 'delete_runs':
        return `Deleting ${Array.isArray(record.runIds) ? record.runIds.length : 0} run(s) from history`;
      default:
        return name;
    }
  }

  cost(name: string, record: Record<string, unknown>): string | null {
    if (name === 'research_ideas') {
      return record.topic
        ? `One research pass for ${String(record.topic)} — Antigravity quota, with web search.`
        : 'One research pass for every enabled topic — Antigravity quota for each, with web search.';
    }
    if (name === 'delete_runs') {
      const count = Array.isArray(record.runIds) ? record.runIds.length : 0;
      return `${count} run${count === 1 ? '' : 's'} leave history for good. Their files stay in Files.`;
    }
    return null;
  }

  async invoke(name: string, record: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case 'lab_health':
        return this.health();
      case 'list_ideas':
        return this.listIdeas(record);
      case 'set_idea':
        return this.setIdea(record);
      case 'research_ideas':
        return this.ideas.researchNow(typeof record.topic === 'string' && record.topic.trim() ? record.topic.trim() : undefined, null);
      case 'delete_runs':
        return this.deleteRuns(record);
      default:
        throw new Error(`Nova has no tool named "${name}".`);
    }
  }

  // ─── Health ────────────────────────────────────────────────────────────────

  /**
   * One read of what could be holding work up. Every source is read on its
   * own: a gateway that does not answer is itself the finding, never a reason
   * to say nothing about the rest.
   */
  private async health() {
    const now = new Date();
    const [accounts, flow, agAccounts, settings, machine, running, failed] = await Promise.all([
      settle(this.gateway.accountStatus()),
      settle(this.flow.read()),
      settle(this.antigravity.list()),
      settle(this.settings.get()),
      settle(this.system.current()),
      settle(this.runs.list({ status: 'RUNNING', take: 30 })),
      settle(this.runs.list({ status: 'FAILED', take: 30 })),
    ]);
    const dayAgo = now.getTime() - 24 * 3_600_000;
    return healthReport(
      {
        accounts: accounts.value,
        accountsError: accounts.error,
        flow: flow.value,
        flowError: flow.error,
        antigravity: agAccounts.value,
        machine: machine.value,
        running: (running.value?.runs ?? []).map((run) => ({ id: run.id, workflow: run.workflowName, status: run.status, startedAt: run.startedAt })),
        failed: (failed.value?.runs ?? [])
          .filter((run) => Date.parse(run.createdAt) >= dayAgo)
          .map((run) => ({ id: run.id, workflow: run.workflowName, status: run.status, startedAt: run.startedAt })),
      },
      now,
    );
  }

  // ─── Ideas (docs/growth-loop.md, docs/ideas-studio.md) ─────────────────────

  private async listIdeas(record: Record<string, unknown>) {
    const topic = typeof record.topic === 'string' && record.topic.trim() ? record.topic.trim() : undefined;
    const status = typeof record.status === 'string' && (IDEA_STATUSES as readonly string[]).includes(record.status) ? [record.status as IdeaStatus] : undefined;
    const limit = Math.min(40, Math.max(1, Number(record.limit) || 15));
    const [view, list] = await Promise.all([this.ideas.topics(), this.ideas.list({ niche: topic, status, limit })]);
    return {
      topics: view.topics.map((state) => {
        const setting = view.section.niches.find((niche) => niche.key === state.key);
        return {
          key: state.key,
          label: setting?.label ?? state.key,
          enabled: setting?.enabled ?? false,
          newIdeas: state.fresh,
          saved: state.saved,
          lastResearchedAt: state.lastAttemptAt,
          lastResearchStatus: state.lastJobStatus,
          nextResearchAt: state.nextDueAt,
        };
      }),
      ideas: list.ideas.map((idea) => ({
        id: idea.id,
        topic: idea.nicheKey,
        title: idea.title,
        hook: idea.hook.slice(0, 240),
        status: idea.status,
        example: idea.example,
        own: idea.own,
        createdAt: idea.createdAt,
      })),
    };
  }

  private async setIdea(record: Record<string, unknown>) {
    const id = typeof record.ideaId === 'string' ? record.ideaId.trim() : '';
    if (!id) return { error: 'set_idea needs an ideaId (from list_ideas).' };
    const status = typeof record.status === 'string' ? record.status.toUpperCase() : undefined;
    if (status !== undefined && !['NEW', 'SAVED', 'DISMISSED'].includes(status)) {
      return { error: 'status is NEW, SAVED or DISMISSED. USED is set only by the automation that takes an idea.' };
    }
    if (status === undefined && typeof record.example !== 'boolean') return { error: 'Give a status, an example flag, or both.' };
    let idea = status ? await this.ideas.setStatus(id, status as IdeaStatus) : await this.ideas.get(id);
    if (typeof record.example === 'boolean') {
      if (record.example && !idea.own) return { error: 'Only the operator’s own ideas can be examples — a researched one cannot.', id, status: idea.status };
      idea = await this.ideas.setExample(id, record.example);
    }
    return { id: idea.id, title: idea.title, status: idea.status, example: idea.example };
  }

  // ─── Run history ───────────────────────────────────────────────────────────

  private async deleteRuns(record: Record<string, unknown>) {
    const ids = Array.isArray(record.runIds) ? record.runIds.filter((id): id is string => typeof id === 'string' && id.trim() !== '').slice(0, 200) : [];
    if (ids.length === 0) return { error: 'delete_runs needs runIds — find them with history (kind runs, status FAILED).' };
    const result = await this.runs.removeMany(ids);
    return { deleted: result.deleted, notDeleted: result.results.filter((entry) => !entry.deleted) };
  }
}

async function settle<T>(promise: Promise<T>): Promise<{ value: T | null; error: string | null }> {
  try {
    return { value: await promise, error: null };
  } catch (error) {
    return { value: null, error: error instanceof Error ? error.message : String(error) };
  }
}

interface RunLine {
  id: string;
  workflow: string;
  status: WorkflowRunStatus;
  startedAt: string | null;
}

export interface HealthInputs {
  accounts: AccountStatus | null;
  accountsError: string | null;
  flow: FlowCapacityDto[] | null;
  flowError: string | null;
  antigravity: AntigravityAccount[] | null;
  machine: SystemMetrics | null;
  running: RunLine[];
  failed: RunLine[];
}

/**
 * The health read as the model gets it: `problems` first, in plain sentences,
 * worst first, then the detail it may quote. Pure, so the sentences are tested.
 */
export function healthReport(input: HealthInputs, now: Date) {
  const problems: string[] = [];

  if (input.accountsError) problems.push(`The gateway did not answer: ${input.accountsError}`);
  for (const name of input.accounts?.unreachable ?? []) problems.push(`Gateway "${name}" did not answer — its accounts are unknown.`);
  const red = (input.accounts?.rows ?? []).filter((row) => row.light === 'red');
  if (red.length) {
    problems.push(`${red.length} gateway account${red.length === 1 ? ' needs' : 's need'} a person: ${red.slice(0, 6).map((row) => `${row.provider}/${row.name} (${row.state.replace('_', ' ')})`).join(', ')}.`);
  }

  if (input.flowError) problems.push(`Flow capacity could not be read: ${input.flowError}`);
  for (const lane of input.flow ?? []) {
    if (lane.usableAccounts === 0) problems.push(`Flow has no usable account on ${lane.credentialName} — nothing can render.`);
    else if (lane.queued > 0 && lane.remainingNow === 0) problems.push(`Flow has ${lane.queued} clip(s) waiting while every account renders.`);
  }

  const ag = (input.antigravity ?? []).filter((account) => (account.poolSlots ?? 1) > 0);
  const cooling = ag.filter((account) => account.cooldownUntil !== null && account.cooldownUntil > now.getTime());
  const blocked = ag.filter((account) => !account.enabled || account.accountIneligible || account.verificationRequired);
  if (ag.length && cooling.length + blocked.length >= ag.length) problems.push('Every Antigravity account is cooling down or blocked — writing nodes will wait.');
  for (const account of blocked) {
    problems.push(`Antigravity ${account.email ?? account.id} is ${account.accountIneligible ? 'not entitled' : account.verificationRequired ? 'waiting for a verification' : 'switched off'}.`);
  }

  const machine = input.machine
    ? {
        cpuPercent: Math.round(input.machine.cpu.usagePercent),
        memoryPercent: Math.round(input.machine.memory.usedPercent),
        disks: input.machine.disks.map((disk) => ({ mount: disk.mount, usedPercent: Math.round(disk.usedPercent) })),
      }
    : null;
  if (machine && machine.memoryPercent >= 90) problems.push(`The server's memory is ${machine.memoryPercent}% used.`);
  for (const disk of machine?.disks ?? []) if (disk.usedPercent >= 85) problems.push(`Disk ${disk.mount} is ${disk.usedPercent}% full.`);

  if (input.failed.length) problems.push(`${input.failed.length} run${input.failed.length === 1 ? '' : 's'} failed in the last day: ${[...new Set(input.failed.map((run) => run.workflow))].slice(0, 5).join(', ')}.`);

  return {
    problems,
    ok: problems.length === 0,
    gatewayAccounts: input.accounts ? { counts: input.accounts.counts, needingAPerson: input.accounts.needing, red: red.slice(0, 12).map((row) => ({ provider: row.provider, account: row.name, state: row.state, note: row.note, fix: row.fix, until: row.until })) } : null,
    flow: (input.flow ?? []).map((lane) => ({ gateway: lane.credentialName, usableAccounts: lane.usableAccounts, rendering: lane.rendering, queued: lane.queued, startableNow: lane.remainingNow })),
    antigravity: ag.map((account) => ({
      account: account.email ?? account.id,
      coolingUntil: account.cooldownUntil && account.cooldownUntil > now.getTime() ? new Date(account.cooldownUntil).toISOString() : null,
      reason: account.cooldownReason,
    })),
    machine,
    running: input.running,
    failedToday: input.failed,
  };
}

const LAB_DEFINITIONS: AgentTool[] = [
  {
    name: 'lab_health',
    description:
      'What could be holding the lab up, in one read: gateway accounts that need a person, Flow capacity and its queue, ' +
      'Antigravity accounts cooling down, the server’s memory and disk, what is running and what failed today. ' +
      'Use it for "is anything wrong", "why is nothing rendering", "why is it stuck". Answer from `problems` first. Free.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'list_ideas',
    description:
      'The Ideas page: every research topic (when it was last researched, when next, how many new ideas) and the ideas ' +
      'themselves, newest first. Free.',
    parameters: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: 'A topic key from this list, to read only its ideas.' },
        status: { type: 'string', enum: ['NEW', 'SAVED', 'DISMISSED', 'USED'], description: 'Default: new and saved.' },
        limit: { type: 'number', description: 'Ideas to return, at most 40. Default 15.' },
      },
    },
  },
  {
    name: 'set_idea',
    description:
      'Save, dismiss or put back one idea, and/or mark one of the operator’s OWN ideas as an example its topic’s research follows. ' +
      'A dismissed idea is never suggested again. Free.',
    parameters: {
      type: 'object',
      required: ['ideaId'],
      properties: {
        ideaId: { type: 'string' },
        status: { type: 'string', enum: ['NEW', 'SAVED', 'DISMISSED'] },
        example: { type: 'boolean' },
      },
    },
  },
  {
    name: 'research_ideas',
    description:
      'Research fresh ideas now — one topic, or every enabled topic when none is given. A topic already being researched keeps ' +
      'that job. Spends Antigravity quota — the operator is asked first. The ideas appear when the job finishes (check it).',
    parameters: { type: 'object', properties: { topic: { type: 'string', description: 'A topic key from list_ideas.' } } },
    spends: true,
  },
  {
    name: 'delete_runs',
    description:
      'Delete finished runs from run history, by id (find them with history, kind runs, e.g. status FAILED). Their files are kept. ' +
      'A run still going is refused — stop it first. Cannot be undone, so the operator is asked first.',
    parameters: {
      type: 'object',
      required: ['runIds'],
      properties: { runIds: { type: 'array', items: { type: 'string' } } },
    },
    spends: true,
  },
];

export const LAB_TOOL_NAMES: ReadonlySet<string> = new Set(LAB_DEFINITIONS.map((tool) => tool.name));
export { LAB_DEFINITIONS };
