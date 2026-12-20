import { Injectable } from '@nestjs/common';
import type { AgentTool } from '@homelab/agent';
import { layoutGraph } from '@homelab/workflow-engine';
import {
  createScheduleSchema,
  isTerminalRunStatus,
  novaScheduleChoiceSchema,
  type NovaSaveAnswer,
  type NovaSaveProposal,
  isTerminalStatus,
  workflowGraphSchema,
  type CredentialDto,
  type JobStatus,
  type NovaPendingField,
  type ToolChoice,
  type WorkflowGraph,
  type WorkflowRunStatus,
} from '@homelab/shared';
import { ToolsService } from '../tools/tools.service.js';
import { WorkflowsService } from '../workflows/workflows.service.js';
import { RunsService } from '../workflows/runs.service.js';
import { JobsService } from '../jobs/jobs.service.js';
import { GrowthService } from '../social/growth.service.js';
import { NovaMemoryService } from './memory.service.js';
import { CredentialsService } from '../credentials/credentials.service.js';
import { SchedulesService } from '../schedules/schedules.service.js';
import { EditorService } from '../editor/editor.service.js';
import { applyAnswers, resolveInputs, type InputShape } from './resolve-inputs.js';
import { rankTools } from './tool-search.js';
import { LAB_DEFINITIONS, NovaLabTools } from './lab-tools.js';

/**
 * What Nova can do.
 *
 * **Nova is not handed the lab's fifty tools.** Every `ToolDefinition` as a
 * callable function would put fifty JSON Schemas into the context of every
 * turn, and it would make the agent step through a pipeline node by node —
 * which is a second orchestrator, badly done. So the manifest is *data* Nova
 * reads (`find_tools`, `describe_tool`) and the unit of work is a graph handed
 * to the orchestrator that already exists (docs/adr/0037).
 *
 * `spends` is the authority gate. It is a property of the tool rather than a
 * line in the prompt, because a prompt is something a model can be argued out
 * of and a gate in the loop is not.
 */
@Injectable()
export class NovaToolbox {
  constructor(
    private readonly tools: ToolsService,
    private readonly workflows: WorkflowsService,
    private readonly runs: RunsService,
    private readonly jobs: JobsService,
    private readonly growth: GrowthService,
    private readonly memory: NovaMemoryService,
    private readonly credentials: CredentialsService,
    private readonly schedules: SchedulesService,
    private readonly editor: EditorService,
    private readonly lab: NovaLabTools,
  ) {}

  definitions(): AgentTool[] {
    return [...DEFINITIONS, ...LAB_DEFINITIONS];
  }

  /**
   * Fills a spending or planning call's inputs from what the lab knows.
   *
   * `run_tool`'s input and every node of a `propose_workflow` / `run_workflow`
   * graph go through `resolveInputs`: a sole account is filled in, a schema
   * default applied, and a value only the operator can decide comes back as
   * `pending` for the fields card. `remembered` holds what the operator already
   * picked earlier in the turn, keyed `<toolId>|<field>`, so proposing a plan
   * and then running it asks once, not twice.
   *
   * `apply` writes the operator's answers into the arguments this returns.
   */
  async prepareCall(
    name: string,
    args: unknown,
    remembered: ReadonlyMap<string, string>,
  ): Promise<PreparedCall> {
    const record = { ...((args ?? {}) as Record<string, unknown>) };
    const nothing: PreparedCall = { args, pending: [], errors: [], rememberAs: new Map(), apply: () => args };

    const targets: { key?: string; toolId: string; input: Record<string, unknown>; shape: InputShape; write: (input: Record<string, unknown>) => void }[] = [];

    if (name === 'run_tool' || (name === 'schedule_task' && asString(record.toolId))) {
      const toolId = asString(record.toolId);
      if (!toolId) return nothing;
      const input = { ...((record.input ?? {}) as Record<string, unknown>) };
      record.input = input;
      targets.push({ toolId, input, shape: 'plain', write: (next) => (record.input = next) });
    } else if ((name === 'propose_workflow' || name === 'run_workflow') && Array.isArray(record.nodes)) {
      record.nodes = record.nodes.map((node) => ({ ...((node ?? {}) as Record<string, unknown>) }));
      (record.nodes as Record<string, unknown>[]).forEach((node, index) => {
        const toolId = asString(node.toolId);
        if (!toolId) return;
        const input = { ...((node.inputs ?? {}) as Record<string, unknown>) };
        node.inputs = input;
        targets.push({
          key: String(node.id ?? `node-${index + 1}`),
          toolId,
          input,
          shape: 'literal',
          write: (next) => (node.inputs = next),
        });
      });
    } else {
      return nothing;
    }
    if (targets.length === 0) return nothing;

    const [tools, credentials] = await Promise.all([this.tools.list(), this.credentials.list()]);
    const ofType = (type: string): CredentialDto[] => credentials.filter((row) => row.type === type);

    const pending: NovaPendingField[] = [];
    const errors: string[] = [];
    const rememberAs = new Map<string, string>();
    const owners = new Map<string, (typeof targets)[number]>();

    for (const target of targets) {
      const tool = tools.find((entry) => entry.id === target.toolId);
      // An unknown tool is the validator's to report, with its own message.
      if (!tool) continue;
      const result = resolveInputs({
        toolId: tool.id,
        toolName: tool.name,
        schema: tool.inputSchema,
        input: target.input,
        shape: target.shape,
        credentialsOfType: ofType,
        ...(target.key && targets.length > 1 ? { key: target.key } : {}),
      });
      let input = result.input;
      const stillPending: NovaPendingField[] = [];
      for (const field of result.pending) {
        const earlier = remembered.get(`${tool.id}|${field.field}`);
        if (earlier !== undefined && field.options.some((option) => option.value === earlier)) {
          input = applyAnswers(input, [field], { [field.key]: earlier }, target.shape);
        } else {
          stillPending.push(field);
          owners.set(field.key, target);
          rememberAs.set(field.key, `${tool.id}|${field.field}`);
        }
      }
      target.write(input);
      target.input = input;
      pending.push(...stillPending);
      errors.push(...result.errors);
    }

    return {
      args: record,
      pending,
      errors,
      rememberAs,
      apply: (values) => {
        for (const [key, target] of owners) {
          const field = pending.find((entry) => entry.key === key);
          if (!field) continue;
          const next = applyAnswers(target.input, [field], values, target.shape);
          target.write(next);
          target.input = next;
        }
        return record;
      },
    };
  }

  /**
   * The tools Nova reaches for most, with their inputs, for the system prompt.
   *
   * Every model step is ~3 s on Antigravity, and every request began with two
   * of them — `find_tools`, then `describe_tool` — before doing anything; a
   * spoken "what's the news" was a dozen seconds of lookups. For these few the
   * lookup is done here instead, from the manifests themselves, so it cannot
   * drift from the registry (ADR 0008) and a tool that is disabled or gone is
   * simply left out. Credential fields are omitted: `prepareCall` fills them.
   */
  async quickReference(): Promise<string> {
    if (this.quickCache && this.quickCache.at > Date.now() - QUICK_TTL_MS) return this.quickCache.text;
    const all = await this.tools.list();
    const lines: string[] = [];
    for (const id of QUICK_TOOLS) {
      const tool = all.find((entry) => entry.id === id && entry.enabled);
      if (!tool) continue;
      const schema = (tool.inputSchema ?? {}) as {
        properties?: Record<string, { type?: unknown; enum?: unknown[]; 'x-ui'?: { control?: string; optionsSource?: string } }>;
        required?: string[];
      };
      const required = new Set(schema.required ?? []);
      const inputs = Object.entries(schema.properties ?? {})
        .filter(([, property]) => property['x-ui']?.control !== 'credential')
        .slice(0, 10)
        .map(([name, property]) => {
          const source = property['x-ui']?.optionsSource;
          if (source === 'places') return `${name}?: a saved place id (see "Right now")`;
          if (source === 'timezones') return `${name}${required.has(name) ? '' : '?'}: IANA zone, e.g. Asia/Tokyo`;
          const kind = Array.isArray(property.enum)
            ? property.enum.slice(0, 6).map(String).join('|')
            : String(property.type ?? 'value');
          return `${name}${required.has(name) ? '' : '?'}: ${kind}`;
        });
      const summary = firstSentence(tool.description);
      lines.push(`- ${tool.id} — ${summary} Inputs: ${inputs.join(', ') || 'none'}.`);
    }
    // Every other enabled tool, one line each, straight from the registry: a
    // tool registered today is named in the next turn's prompt, as it is in
    // the palette (ADR 0008). A hand-kept list is what left the new ones out.
    const rest = all.filter((tool) => tool.enabled && !QUICK_TOOLS.includes(tool.id) && !tool.id.startsWith('trigger.'));
    if (rest.length > 0) {
      lines.push('', CATALOGUE_HEADING);
      for (const tool of rest) lines.push(`- ${tool.id} — ${firstSentence(tool.description)}`);
    }
    const text = lines.join('\n');
    this.quickCache = { at: Date.now(), text };
    return text;
  }

  private quickCache: { at: number; text: string } | null = null;

  /**
   * What the save card shows for a draft, built from the row rather than the
   * model: a card must not offer to keep an automation that does not exist,
   * or one that is already saved.
   */
  async draftProposal(args: unknown): Promise<NovaSaveProposal | { error: string }> {
    const record = (args ?? {}) as Record<string, unknown>;
    const workflowId = asString(record.workflowId);
    if (!workflowId) return { error: 'save_workflow needs the workflowId run_workflow returned.' };
    const workflow = await this.workflows.findOne(workflowId).catch(() => null);
    if (!workflow) return { error: `No automation ${workflowId}.` };
    if (!workflow.draft) return { error: `"${workflow.name}" is already saved; there is nothing to keep.` };
    const suggested = asString(record.name) ?? workflow.name.replace(/^Draft · /, '').replace(/ · [a-z0-9]{4}$/, '');
    const schedule = novaScheduleChoiceSchema.safeParse(record.schedule);
    return {
      workflowId,
      name: suggested.slice(0, 120),
      summary: asString(record.summary) ?? workflow.description ?? '',
      nodeCount: workflow.nodeCount,
      schedule: schedule.success ? schedule.data : null,
    };
  }

  /** Keeps the draft (and schedules it), or discards it — the save card's answer. */
  async applySave(
    proposal: NovaSaveProposal,
    answer: NovaSaveAnswer | null,
  ): Promise<{ kept: boolean; workflowId: string; name: string | null; scheduled: boolean; message: string }> {
    if (!answer) {
      await this.workflows.deleteDrafts({ id: proposal.workflowId });
      return { kept: false, workflowId: proposal.workflowId, name: null, scheduled: false, message: 'Discarded. Nothing was kept.' };
    }
    const kept = await this.workflows.keepDraft(proposal.workflowId, answer.name);
    let scheduled = false;
    if (answer.schedule) {
      await this.schedules.create(kept.id, {
        name: `${kept.name} — ${answer.schedule.kind.toLowerCase()}`,
        nodeId: null,
        kind: answer.schedule.kind,
        ...(answer.schedule.hour !== undefined ? { hour: answer.schedule.hour } : {}),
        minute: answer.schedule.minute ?? 0,
        ...(answer.schedule.weekday !== undefined ? { weekday: answer.schedule.weekday } : {}),
        ...(answer.schedule.intervalMinutes !== undefined ? { intervalMinutes: answer.schedule.intervalMinutes } : {}),
        timezone: answer.schedule.timezone,
        priority: 5,
        catchUp: false,
        enabled: true,
      });
      scheduled = true;
    }
    return {
      kept: true,
      workflowId: kept.id,
      name: kept.name,
      scheduled,
      message: `Saved as "${kept.name}"${scheduled ? ', on a schedule' : ''}. It is on the Automation page.`,
    };
  }

  /** A short line naming what a call is about to do, for the transcript. */
  summarise(name: string, args: unknown): string {
    const record = (args ?? {}) as Record<string, unknown>;
    switch (name) {
      case 'find_tools':
        return `Searching the tool registry for "${String(record.query ?? '')}"`;
      case 'describe_tool':
        return `Reading the schema of ${String(record.id ?? '')}`;
      case 'list_workflows':
        return 'Listing saved automations';
      case 'propose_workflow':
        return `Checking a ${countOf(record.nodes)}-node plan called "${String(record.name ?? 'untitled')}"`;
      case 'run_workflow':
        return record.workflowId
          ? `Running automation ${String(record.workflowId)}`
          : `Saving and running "${String(record.name ?? 'untitled')}"`;
      case 'run_tool':
        return `Running ${String(record.toolId ?? '')} once`;
      case 'check':
        return record.waitSeconds
          ? `Waiting for ${String(record.runId ?? record.jobId ?? 'that')} to finish`
          : `Checking ${String(record.runId ?? record.jobId ?? 'that')}`;
      case 'choose_option':
        return `Asking: ${String(record.question ?? 'choose one')}`;
      case 'save_workflow':
        return 'Offering to save this automation';
      case 'history':
        return record.kind === 'posts' ? 'Reading published performance' : 'Reading recent runs';
      case 'recall':
        return `Looking up "${String(record.query ?? '')}"`;
      case 'stop_run':
        return `Stopping run ${String(record.runId ?? '')}`;
      case 'stop_job':
        return `Stopping job ${String(record.jobId ?? '')}`;
      case 'retry_run':
        return `Retrying the failed nodes of run ${String(record.runId ?? '')}`;
      case 'remember':
        return `Remembering "${String(record.title ?? '')}"`;
      case 'forget':
        return `Forgetting ${String(record.id ?? '')}`;
      case 'schedule_task':
        return `Scheduling ${String(record.name ?? record.toolId ?? record.workflowId ?? 'a task')}`;
      case 'list_schedules':
        return 'Listing schedules';
      case 'list_edits':
        return 'Listing editor projects';
      case 'make_edit':
        return `Putting "${String(record.name ?? 'an edit')}" together in the editor`;
      case 'export_edit':
        return `Exporting editor project ${String(record.projectId ?? '')}`;
      case 'unschedule':
        return record.delete ? `Deleting schedule ${String(record.scheduleId ?? '')}` : `Pausing schedule ${String(record.scheduleId ?? '')}`;
      default:
        if (this.lab.handles(name)) return this.lab.summarise(name, record);
        // An MCP call read back from history, where the turn's route table
        // is gone: the exposed name still says which server and tool.
        if (name.startsWith('mcp_')) return `Called ${name.slice(4)} (MCP)`;
        return name;
    }
  }

  /** What confirming this would cost, in the operator's terms. */
  cost(name: string, args: unknown): string {
    const record = (args ?? {}) as Record<string, unknown>;
    if (name === 'run_workflow') {
      return record.workflowId
        ? 'A full run of a saved automation — quota, and any publishing it ends in.'
        : `A full run of a new ${countOf(record.nodes)}-node automation — quota, and any publishing it ends in.`;
    }
    if (name === 'run_tool') return `One run of ${String(record.toolId ?? 'a tool')}.`;
    if (name === 'retry_run') {
      return 'Re-running every failed node of that run — quota again for each of them.';
    }
    if (name === 'schedule_task') {
      const what = record.toolId ? String(record.toolId) : 'that automation';
      return `${what} will run on its own ${describeChoice(record.schedule)} — quota every time, and any publishing it ends in, until you pause it.`;
    }
    return this.lab.cost(name, record) ?? 'Unknown.';
  }

  async invoke(name: string, args: unknown, signal?: AbortSignal): Promise<unknown> {
    // Checked before the call rather than only between calls: a turn aborted
    // while a tool is in flight must not then start the next one.
    if (signal?.aborted) return { error: 'The operator stopped this turn.' };
    const record = (args ?? {}) as Record<string, unknown>;

    switch (name) {
      case 'find_tools':
        return this.findTools(String(record.query ?? ''), asString(record.category));
      case 'describe_tool':
        return this.describeTool(String(record.id ?? ''));
      case 'list_workflows':
        return this.listWorkflows();
      case 'propose_workflow':
        return this.proposeWorkflow(record);
      case 'run_workflow':
        return this.runWorkflow(record);
      case 'run_tool':
        return this.runTool(record);
      case 'check':
        return this.check(record, signal);
      case 'history':
        return this.history(record);
      case 'recall':
        return this.memory.recall(String(record.query ?? ''), { limit: 6 });
      case 'stop_run':
        return this.stopRun(String(record.runId ?? ''));
      case 'stop_job':
        return this.stopJob(String(record.jobId ?? ''));
      case 'retry_run':
        return this.retryRun(String(record.runId ?? ''));
      case 'remember':
        return this.remember(record);
      case 'forget':
        return this.memory.forget(String(record.id ?? ''));
      case 'schedule_task':
        return this.scheduleTask(record);
      case 'list_schedules':
        return this.listSchedules();
      case 'unschedule':
        return this.unschedule(record);
      case 'list_edits':
        return this.listEdits();
      case 'make_edit':
        return this.makeEdit(record);
      case 'export_edit':
        return this.exportEdit(record);
      default:
        if (this.lab.handles(name)) return this.lab.invoke(name, record);
        throw new Error(`Nova has no tool named "${name}".`);
    }
  }

  // ─── The editor (docs/editor.md) ───────────────────────────────────────────

  private async listEdits() {
    const projects = await this.editor.list();
    return {
      projects: projects.slice(0, 30).map((p) => ({ id: p.id, name: p.name, aspect: p.aspect, seconds: Math.round(p.durationSeconds * 10) / 10, items: p.itemCount, updatedAt: p.updatedAt, link: `/editor/${p.id}` })),
    };
  }

  /** Free: it writes a document and renders nothing — the operator opens it, or asks for export_edit. */
  private async makeEdit(record: Record<string, unknown>) {
    const clips = Array.isArray(record.clips) ? record.clips.map(String).filter(Boolean) : [];
    if (clips.length === 0) return { error: 'make_edit needs clips: artifact ids of videos or pictures, in order (from a finished job\'s output).' };
    const aspect = ['9:16', '16:9', '1:1', '4:5'].includes(String(record.aspect)) ? (String(record.aspect) as '9:16') : '9:16';
    const project = await this.editor.assemble({
      name: asString(record.name) ?? 'Nova edit',
      aspect,
      clips,
      ...(asString(record.music) ? { music: asString(record.music)! } : {}),
      ...(asString(record.title) ? { title: asString(record.title)! } : {}),
      ...(typeof record.stillSeconds === 'number' ? { stillSeconds: record.stillSeconds } : {}),
    });
    return {
      projectId: project.id,
      link: `/editor/${project.id}`,
      seconds: Math.round((project.timeline.items.reduce((end, i) => Math.max(end, i.from + i.durationInFrames), 0) / project.timeline.fps) * 10) / 10,
      skipped: project.skipped,
      next: 'Tell the operator it is ready to open in the editor. Export only if they asked for the finished file.',
    };
  }

  /** Spends a render slot, so it is behind the confirm card like run_tool. */
  private async exportEdit(record: Record<string, unknown>) {
    const projectId = asString(record.projectId);
    if (!projectId) return { error: 'export_edit needs a projectId (from make_edit or list_edits).' };
    const job = await this.editor.export(projectId, { quality: record.quality === 'draft' ? 'draft' : 'final', format: 'mp4' });
    return { jobId: job.id, next: 'check the job with waitSeconds; its output has the exported video.' };
  }

  // ─── Scheduling ────────────────────────────────────────────────────────────

  /**
   * Puts a saved automation — or one tool with its inputs — on a schedule.
   *
   * `spends: true`, so the confirm card is the approval: a schedule is every
   * future run's quota committed at once. A single tool becomes a one-node
   * workflow, saved for real (not a draft: a draft is deleted in a week and a
   * schedule must outlive that), because schedules are rows against workflows
   * (ADR 0014). The rule itself is validated by the same schema the Schedules
   * tab uses, and a bad one is answered to the model with the reason.
   */
  private async scheduleTask(record: Record<string, unknown>) {
    const rule = scheduleRuleFrom(record.schedule);
    const name = (asString(record.name) ?? 'Nova task').slice(0, 100);
    const parsed = createScheduleSchema.safeParse({ ...rule, name: `${name} — ${String(rule.kind ?? '').toLowerCase()}`.slice(0, 120) });
    if (!parsed.success) {
      return { scheduled: false, problems: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'schedule'}: ${issue.message}`) };
    }

    let workflowId = asString(record.workflowId);
    let created = false;
    if (!workflowId) {
      const toolId = asString(record.toolId);
      if (!toolId) return { scheduled: false, problems: ['Give either a workflowId (from list_workflows) or a toolId with its input.'] };
      const graph = this.buildGraph({
        nodes: [{ id: 'task', toolId, label: name, inputs: asLiterals((record.input ?? {}) as Record<string, unknown>) }],
        edges: [],
      });
      const problems = await this.workflows.validateExplained(graph);
      if (problems.length > 0) return { scheduled: false, problems, next: 'Nothing was saved. Fix the input and call schedule_task again.' };
      const saved = await this.workflows.create({ name, description: asString(record.summary) ?? 'Scheduled by Nova.', graph });
      workflowId = saved.id;
      created = true;
    }

    const schedule = await this.schedules.create(workflowId, parsed.data);
    return {
      scheduled: true,
      scheduleId: schedule.id,
      workflowId,
      createdWorkflow: created,
      rule: schedule.description,
      nextRunAt: schedule.nextRunAt,
      message: `Scheduled: ${schedule.description}. Next run ${schedule.nextRunAt ?? 'never'}. It is on the Automation page; pause it any time.`,
    };
  }

  private async listSchedules() {
    const rows = await this.schedules.listAll();
    return {
      schedules: rows.slice(0, 40).map((row) => ({
        id: row.id,
        name: row.name,
        workflowId: row.workflowId,
        workflow: row.workflowName ?? null,
        rule: row.description,
        enabled: row.enabled,
        nextRunAt: row.nextRunAt,
        lastRunAt: row.lastRunAt,
        lastError: row.lastError,
      })),
    };
  }

  /** Pause by default; delete only when asked. Never gated — it only stops spending. */
  private async unschedule(record: Record<string, unknown>) {
    const id = asString(record.scheduleId);
    if (!id) throw new Error('unschedule needs a scheduleId (from list_schedules).');
    if (record.delete === true) {
      await this.schedules.remove(id);
      return { deleted: true, scheduleId: id };
    }
    const row = await this.schedules.update(id, { enabled: false });
    return { paused: true, scheduleId: id, name: row.name };
  }

  // ─── Stopping ──────────────────────────────────────────────────────────────

  /**
   * Stopping is not gated, and that is deliberate.
   *
   * `spends: false` on all three of these. A gate exists to stop Nova spending
   * the operator's quota without being asked; stopping spends nothing, and
   * putting a confirmation in front of "stop" would mean Nova cannot obey the
   * most urgent thing anyone ever says to her. Retrying *is* gated, because it
   * spends the quota again.
   */
  private async stopRun(runId: string) {
    if (!runId) return { error: 'stop_run needs a runId. Use history or check to find one.' };
    const run = await this.runs.cancel(runId);
    return { runId: run.id, status: run.status };
  }

  private async stopJob(jobId: string) {
    if (!jobId) return { error: 'stop_job needs a jobId.' };
    const job = await this.jobs.cancel(jobId);
    return { jobId: job.id, status: job.status };
  }

  private async retryRun(runId: string) {
    if (!runId) return { error: 'retry_run needs a runId.' };
    const run = await this.runs.retryFailed(runId);
    return { runId: run.id, status: run.status };
  }

  // ─── Remembering ───────────────────────────────────────────────────────────

  private async remember(record: Record<string, unknown>) {
    const title = String(record.title ?? '').trim();
    const content = String(record.content ?? '').trim();
    if (!title || !content) {
      return { error: 'remember needs both a title and the fact itself.' };
    }
    return this.memory.remember('conversation', title, content);
  }

  // ─── Reading ───────────────────────────────────────────────────────────────

  /**
   * Search, deliberately dumb.
   *
   * Substring matching over id, name, description and category. It is enough
   * because the model is the search engine: it reads thirty one-line summaries
   * and picks. Anything cleverer here would be a ranking the model then has to
   * argue with.
   */
  /**
   * Turn the model's candidate list into a card the operator can act on.
   *
   * Enriched here rather than taken from the model: the cost line and the
   * health reading come off the manifest, so a card cannot claim a tool is
   * free, healthy or even real because the model believed it was.
   *
   * A disabled tool is dropped rather than shown greyed out — admission would
   * refuse it anyway (TOOL_DISABLED), and offering a choice that cannot be
   * taken is worse than not offering it.
   */
  async choices(candidates: string[]): Promise<ToolChoice[]> {
    const all = await this.tools.list();

    return candidates
      .map((id) => all.find((entry) => entry.id === id))
      .filter((tool): tool is NonNullable<typeof tool> => Boolean(tool) && tool!.enabled)
      .map((tool) => ({
        toolId: tool.id,
        name: tool.name,
        category: tool.category,
        description: tool.description,
        cost: this.cost('run_tool', { toolId: tool.id }),
        health: tool.health?.status ?? null,
      }));
  }

  private async findTools(query: string, category?: string) {
    const all = await this.tools.list();
    const matches = rankTools(
      all.filter((tool) => !category || tool.category === category),
      query,
    );

    return {
      count: matches.length,
      tools: matches.slice(0, 30).map((tool) => ({
        id: tool.id,
        name: tool.name,
        category: tool.category,
        description: tool.description,
        enabled: tool.enabled,
        // Named here so the model knows a node will pause for a person
        // before it plans a graph around one.
        approval: tool.approval,
      })),
    };
  }

  /** One tool in full — the schema a node's inputs have to satisfy. */
  private async describeTool(id: string) {
    const all = await this.tools.list();
    const tool = all.find((entry) => entry.id === id);
    if (!tool) {
      const near = all
        .filter((entry) => entry.id.includes(id.split('.')[0] ?? ''))
        .slice(0, 8)
        .map((entry) => entry.id);
      throw new Error(
        `No tool has the id "${id}".${near.length ? ` Did you mean one of: ${near.join(', ')}?` : ''}`,
      );
    }

    return {
      id: tool.id,
      name: tool.name,
      category: tool.category,
      description: tool.description,
      enabled: tool.enabled,
      approval: tool.approval,
      idempotent: tool.idempotent,
      accounts: await this.accountsFor(tool.inputSchema),
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      health: tool.health,
    };
  }

  /**
   * The accounts each credential field of a schema could take.
   *
   * Without this the model had no way to learn a credential id at all, so it
   * asked in prose or invented one. Names and ids only — the safe DTO, never
   * a secret — with the note that it need not pick: `prepareCall` fills a sole
   * account and puts several to the operator.
   */
  private async accountsFor(schema: unknown) {
    const properties = ((schema ?? {}) as { properties?: Record<string, Record<string, unknown>> }).properties ?? {};
    const fields = Object.entries(properties)
      .map(([field, property]) => {
        const hint = (property['x-ui'] ?? (property.anyOf as Record<string, unknown>[] | undefined)?.find((part) => part['x-ui'])?.['x-ui']) as
          | { control?: string; credentialType?: string }
          | undefined;
        return hint?.control === 'credential' && hint.credentialType ? { field, type: hint.credentialType } : null;
      })
      .filter((entry): entry is { field: string; type: string } => entry !== null);
    if (fields.length === 0) return undefined;

    const all = await this.credentials.list();
    return {
      note: 'Leave these fields unset. One account is filled in for you; several are put to the operator as a selection.',
      fields: Object.fromEntries(
        fields.map(({ field, type }) => [
          field,
          all.filter((row) => row.type === type).map((row) => ({ id: row.id, name: row.name })),
        ]),
      ),
    };
  }

  private async listWorkflows() {
    const all = await this.workflows.list();
    return {
      count: all.length,
      workflows: all.map((workflow) => ({
        id: workflow.id,
        name: workflow.name,
        description: workflow.description,
        version: workflow.version,
        nodeCount: workflow.nodeCount,
        lastRun: workflow.lastRun,
      })),
    };
  }

  /**
   * Validate a plan without running it.
   *
   * Free, and separate from `run_workflow` on purpose: that separation is the
   * seam the confirmation gate sits on. Proposing costs nothing, so the model
   * is free to get it wrong and repair it — `validateGraph` answers with
   * problems rather than throwing, which is what makes the repair possible.
   *
   * Positions are computed here rather than asked for. A layout is derived
   * from edges (`layoutGraph`), never declared, and a model inventing
   * coordinates would produce a canvas nobody can read.
   */
  private async proposeWorkflow(record: Record<string, unknown>) {
    const graph = this.buildGraph(record);
    const problems = await this.workflows.validateExplained(graph);

    return {
      valid: problems.length === 0,
      problems,
      graph,
      ...(problems.length === 0
        ? {
            next:
              'Call run_workflow with the nodes in `graph` and the same edges to start it — they carry ' +
              'the accounts and defaults the lab filled in.',
          }
        : { next: 'Fix the problems above and call propose_workflow again.' }),
    };
  }

  /**
   * How many times this turn has waited on each id, keyed by the turn's own
   * signal so nothing outlives the turn.
   */
  private readonly checkWaits = new WeakMap<AbortSignal, Map<string, number>>();

  private async check(record: Record<string, unknown>, signal?: AbortSignal) {
    const runId = asString(record.runId);
    const jobId = asString(record.jobId);
    const id = runId ?? jobId;
    const waitMs = waitMsOf(record.waitSeconds);

    // A render is minutes and the gateway may queue it for an hour; a turn
    // that waits it out holds the conversation and says nothing. After
    // CHECK_WAITS_PER_TURN waits on one id the model is told to hand over to
    // the follow-up, and any further check answers at once.
    let waits: Map<string, number> | undefined;
    if (signal) {
      waits = this.checkWaits.get(signal) ?? new Map<string, number>();
      this.checkWaits.set(signal, waits);
    }
    const waited = id && waits ? (waits.get(id) ?? 0) : 0;
    if (waitMs > 0 && waited < CHECK_WAITS_PER_TURN) {
      await this.waitForSettle(runId, jobId, waitMs, signal);
      if (id && waits) waits.set(id, waited + 1);
    }
    const handOff = waitMs > 0 && waited + 1 >= CHECK_WAITS_PER_TURN;

    if (runId) {
      const run = await this.runs.findOne(runId);
      const unfinished = !isTerminalRunStatus(run.status as WorkflowRunStatus);
      return {
        kind: 'run',
        id: run.id,
        status: run.status,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        ...(unfinished ? { elapsedSeconds: secondsSince(run.startedAt) } : {}),
        // What each step produced, within one budget: without it Nova could
        // run a chain, watch it go green and still not know what it made.
        nodes: withOutputs(run.nodeRuns ?? []),
        ...(unfinished && handOff ? STILL_RUNNING : {}),
      };
    }

    if (jobId) {
      const job = await this.jobs.findOne(jobId);
      const unfinished = !isTerminalStatus(job.status as JobStatus);
      return {
        kind: 'job',
        id: job.id,
        toolId: job.toolId,
        status: job.status,
        // Where it is, in the tool's own words — "running on profile-4",
        // "queued, position 3" — so an unfinished answer says something.
        ...(unfinished
          ? {
              progress: job.progress,
              ...(job.progressMessage ? { stage: job.progressMessage } : {}),
              elapsedSeconds: secondsSince(job.startedAt ?? job.createdAt),
              ...(job.scheduledFor ? { heldUntil: job.scheduledFor } : {}),
              ...(job.outageSince ? { parkedByOutageSince: job.outageSince } : {}),
            }
          : {}),
        ...(job.error ? { error: job.error.slice(0, 500) } : {}),
        ...outputField(job.output),
        artifacts: (job.artifacts ?? []).map((artifact) => ({
          id: artifact.id,
          kind: artifact.kind,
          filename: artifact.filename,
        })),
        ...(unfinished && handOff ? STILL_RUNNING : {}),
      };
    }

    throw new Error('Give check either a runId or a jobId.');
  }

  /**
   * Whether a run or job Nova started has reached a final status. A row that
   * is gone counts as settled — there is nothing left to wait for.
   */
  async settled(ref: { jobId?: string; runId?: string }): Promise<boolean> {
    try {
      if (ref.runId) {
        return isTerminalRunStatus((await this.runs.findOne(ref.runId)).status as WorkflowRunStatus);
      }
      if (ref.jobId) return isTerminalStatus((await this.jobs.findOne(ref.jobId)).status as JobStatus);
    } catch {
      return true;
    }
    return true;
  }

  /**
   * Holds `check` until the run or job has finished, up to a limit.
   *
   * Without it the model polled — five identical `check` calls for one image,
   * each one a sentence in the transcript and a round trip of context. One
   * call that waits says the same thing once. It returns early on a finished
   * status and on abort, and never throws: a wait that runs out is answered
   * with whatever the status is by then.
   */
  private async waitForSettle(
    runId: string | undefined,
    jobId: string | undefined,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (waitMs <= 0 || (!runId && !jobId)) return;
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline && !signal?.aborted) {
      const settled = runId
        ? isTerminalRunStatus((await this.runs.findOne(runId)).status as WorkflowRunStatus)
        : isTerminalStatus((await this.jobs.findOne(jobId!)).status as JobStatus);
      if (settled) return;
      await pause(Math.min(CHECK_POLL_MS, deadline - Date.now()), signal);
    }
  }

  private async history(record: Record<string, unknown>) {
    if (record.kind === 'posts') {
      const report = await this.growth.report(asString(record.series) ?? null, 90);
      return report;
    }

    const status = typeof record.status === 'string' ? (record.status.toUpperCase() as WorkflowRunStatus) : undefined;
    const { runs } = await this.runs.list({
      take: clamp(record.limit, 1, 50, 20),
      ...(status && RUN_STATUSES.has(status) ? { status } : {}),
    });
    return {
      runs: runs.map((run) => ({
        id: run.id,
        workflowId: run.workflowId,
        workflowName: run.workflowName,
        status: run.status,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        failed: (run.nodeRuns ?? [])
          .filter((node) => node.status === 'FAILED')
          .map((node) => ({
            nodeId: node.nodeId,
            toolId: node.toolId,
            error: node.error?.slice(0, 300) ?? null,
          })),
      })),
    };
  }

  // ─── Spending ──────────────────────────────────────────────────────────────

  /**
   * Start a run — of a saved automation, or of a plan just written.
   *
   * Handing a graph saves it first, through `import`, because a run belongs to
   * a workflow: an anonymous execution would have no version to retry from and
   * nothing for the canvas to show.
   */
  private async runWorkflow(record: Record<string, unknown>) {
    let workflowId = asString(record.workflowId);
    let draft = false;

    if (!workflowId) {
      const graph = this.buildGraph(record);
      // Validated before anything is written. Saving first left every plan the
      // engine then refused behind as "Nova plan 2", "3", … in Automation.
      const problems = await this.workflows.validateExplained(graph);
      if (problems.length > 0) {
        return {
          started: false,
          problems,
          next: 'Nothing was saved or run. Fix these problems and call run_workflow again.',
        };
      }
      // A draft: it runs like any automation, but stays out of the Automation
      // list and is deleted in a week unless the operator keeps it from the
      // save card. A one-off request should not leave a permanent workflow.
      const purpose = String(record.name ?? 'Nova plan').slice(0, 60);
      const saved = await this.workflows.create(
        {
          name: `Draft · ${purpose} · ${Math.random().toString(36).slice(2, 6)}`,
          description: asString(record.description) ?? 'Written by Nova.',
          graph,
        },
        undefined,
        { draftForDays: DRAFT_DAYS },
      );
      workflowId = saved.id;
      draft = true;
    }

    const run = await this.workflows.run(workflowId, { trigger: 'MANUAL' });
    return {
      workflowId,
      draft,
      ...run,
      ...(draft
        ? {
            next:
              'This ran as an unsaved draft. When it has finished, check it with waitSeconds, report what ' +
              'it produced, then call save_workflow once so the operator can keep it.',
          }
        : {}),
    };
  }

  /** One node, as a bare Job — ADR 0017's primitive, not a one-node workflow. */
  private async runTool(record: Record<string, unknown>) {
    const toolId = asString(record.toolId);
    if (!toolId) throw new Error('run_tool needs a toolId.');

    const job = await this.jobs.create({ toolId, input: record.input ?? {} });
    return { jobId: job.id, status: job.status, toolId: job.toolId };
  }

  /**
   * Nodes and edges into a graph the engine will accept.
   *
   * The ceilings are the schema's, and they are hard: a model that writes two
   * hundred nodes has misunderstood the task, and failing here with the reason
   * is cheaper than failing at save time with a Zod dump.
   */
  private buildGraph(record: Record<string, unknown>): WorkflowGraph {
    const nodes = Array.isArray(record.nodes) ? record.nodes : [];
    const edges = Array.isArray(record.edges) ? record.edges : [];

    if (nodes.length === 0) throw new Error('A workflow needs at least one node.');

    const shaped = nodes.map((value, index) => {
      const node = (value ?? {}) as Record<string, unknown>;
      return {
        id: String(node.id ?? `node-${index + 1}`),
        toolId: String(node.toolId ?? ''),
        ...(node.label ? { label: String(node.label) } : {}),
        inputs: (node.inputs ?? {}) as Record<string, unknown>,
        position: { x: 0, y: 0 },
      };
    });

    const shapedEdges = edges.map((value, index) => {
      const edge = (value ?? {}) as Record<string, unknown>;
      return {
        id: String(edge.id ?? `edge-${index + 1}`),
        source: String(edge.source ?? ''),
        target: String(edge.target ?? ''),
        ...(Array.isArray(edge.when) ? { when: edge.when.map(String) } : {}),
      };
    });

    const positions = layoutGraph(
      shaped.map((node) => node.id),
      shapedEdges,
    );
    for (const node of shaped) {
      node.position = positions.get(node.id) ?? { x: 0, y: 0 };
    }

    return workflowGraphSchema.parse({ version: 1, nodes: shaped, edges: shapedEdges });
  }
}

/**
 * What Nova is asked for most often: questions and news, pictures, clips,
 * music, speech, search, and the channel's numbers.
 */
export const QUICK_TOOLS = [
  'time.current',
  'weather.current',
  'location.current',
  'antigravity.chat',
  'search.web',
  'apiwrapper.image',
  'apiwrapper.flow.text-to-video',
  'apiwrapper.music',
  'tts.kokoro',
  'youtube.stats',
  'visual.html',
  // The digital-product line's entry points: the rest of it chains from these.
  'product.problems',
  'product.outline',
  'product.miniapp',
];
const RUN_STATUSES: ReadonlySet<string> = new Set(['QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED']);

const QUICK_TTL_MS = 10 * 60_000;

/** Heads the generated catalogue under the quick reference; the prompt refers to it by this name. */
export const CATALOGUE_HEADING = 'Every other tool (call describe_tool for its inputs before running one):';

function firstSentence(text: string): string {
  return text.split(/(?<=\.)\s/)[0] ?? text;
}

/** How long an unsaved draft lives before the sweeper deletes it. */
const DRAFT_DAYS = 7;

/** Node outputs are budgeted across the whole run, so one verbose step cannot crowd out the rest. */
const RUN_OUTPUT_BUDGET = 6_000;

function withOutputs(
  nodes: ReadonlyArray<{ nodeId: string; toolId: string; status: string; error?: string | null; output?: unknown; artifacts?: unknown }>,
) {
  const each = Math.max(300, Math.floor(RUN_OUTPUT_BUDGET / Math.max(1, nodes.length)));
  return nodes.map((node) => {
    const text = node.output === undefined || node.output === null ? null : JSON.stringify(node.output);
    return {
      nodeId: node.nodeId,
      toolId: node.toolId,
      status: node.status,
      ...(node.error ? { error: node.error.slice(0, 500) } : {}),
      ...(text ? { output: text.length > each ? `${text.slice(0, each)}… (truncated)` : text } : {}),
    };
  });
}

const CHECK_POLL_MS = 2_000;
const CHECK_MAX_WAIT_MS = 90_000;
/**
 * Waits on one id per turn before the model is told to stop. Measured: Nova
 * checked one Flow clip twenty-five times while the conversation sat silent.
 */
const CHECK_WAITS_PER_TURN = 2;

/** The instruction an unfinished answer carries once the waits are spent. */
const STILL_RUNNING = {
  stillRunning: true,
  next:
    'This is a long job. Stop checking. Tell the operator in one sentence what stage it is at ' +
    'and that you will tell them when it is done — the lab reports back to you automatically ' +
    'when it finishes. Then end your reply.',
} as const;

function secondsSince(iso: string | null | undefined): number | null {
  if (!iso) return null;
  return Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
}

function waitMsOf(value: unknown): number {
  const seconds = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  return Math.max(0, Math.min(CHECK_MAX_WAIT_MS, seconds * 1000));
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
  });
}

export interface PreparedCall {
  args: unknown;
  pending: NovaPendingField[];
  errors: string[];
  /** Pending key → `<toolId>|<field>`, for remembering an answer across the turn. */
  rememberAs: Map<string, string>;
  apply: (values: Record<string, string>) => unknown;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function countOf(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

/**
 * What a finished job actually produced.
 *
 * `run_tool` hands the model a job id and nothing else, and `check` is the only
 * way back — so without this Nova could start a tool, watch it succeed, and
 * still be unable to say what it answered. Every text-producing tool was
 * affected: asked for the news she would report that a job had completed and
 * stop there.
 *
 * Truncated, and not negotiably: a tool that returns a megabyte of JSON would
 * otherwise sit in the context of every later turn in the conversation. The
 * note is part of the value so the model knows it is reading a fragment and can
 * go to the artifact for the rest, rather than treating a cut-off object as the
 * whole answer.
 */
const MAX_OUTPUT_CHARS = 4_000;

function outputField(output: unknown): { output?: unknown; outputTruncated?: true } {
  if (output === null || output === undefined) return {};

  const encoded = typeof output === 'string' ? output : JSON.stringify(output);
  if (encoded === undefined) return {};
  if (encoded.length <= MAX_OUTPUT_CHARS) return { output };

  return { output: `${encoded.slice(0, MAX_OUTPUT_CHARS)}…`, outputTruncated: true };
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

// ─── Declarations ────────────────────────────────────────────────────────────

const BINDING_DOC =
  'An input is either {"kind":"literal","value":<anything>} or ' +
  '{"kind":"binding","fromNode":"<id of an ancestor>","path":"<field on its output>"}. ' +
  'A credential field must always be a literal credential id — binding one is refused. Leave ' +
  'credential fields and fields with a default unset: the lab fills a sole account and every ' +
  'default itself, and puts a real choice to the operator as a selection.';

const NODES_SCHEMA = {
  type: 'array',
  maxItems: 200,
  description: 'The nodes, in any order. Positions are computed for you — do not send them.',
  items: {
    type: 'object',
    required: ['id', 'toolId'],
    properties: {
      id: { type: 'string', description: 'Unique within this graph.' },
      toolId: { type: 'string', description: 'From find_tools.' },
      label: { type: 'string' },
      inputs: { type: 'object', description: BINDING_DOC },
    },
  },
} as const;

const EDGES_SCHEMA = {
  type: 'array',
  maxItems: 400,
  items: {
    type: 'object',
    required: ['source', 'target'],
    properties: {
      id: { type: 'string' },
      source: { type: 'string' },
      target: { type: 'string' },
      when: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Only on edges leaving a node that produces a decision, such as an approval. ' +
          'Matched against that output; an edge without it is unconditional.',
      },
    },
  },
} as const;

const DEFINITIONS: AgentTool[] = [
  {
    name: 'find_tools',
    description:
      'Search the lab\'s tool registry. Always start here when planning work — never guess a tool id.',
    parameters: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Words to match, e.g. "publish youtube" or "tts".' },
        category: { type: 'string', description: 'Optional exact category filter.' },
      },
    },
  },
  {
    name: 'describe_tool',
    description:
      "Read one tool's full input and output schema. Call this for each tool you intend to put in a graph.",
    parameters: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string' } },
    },
  },
  {
    name: 'list_workflows',
    description: 'List the automations already saved in the lab.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'propose_workflow',
    description:
      'Validate a plan without running it. Free and safe — use it to check your work, and repair ' +
      'anything it reports before calling run_workflow.',
    parameters: {
      type: 'object',
      required: ['name', 'nodes'],
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
        nodes: NODES_SCHEMA,
        edges: EDGES_SCHEMA,
      },
    },
  },
  {
    name: 'choose_tool',
    description:
      'Put a fork to the operator: several registered tools would do the job, and they pick one. ' +
      'Use it when a request names a kind of work rather than a tool — "generate a video", "make a ' +
      'picture" — and find_tools returned more than one plausible answer. Pass the tool ids you are ' +
      'weighing; the answer is the one they chose. Choosing is free, and the tool they pick is ' +
      'authorised, so run it with run_tool without asking again.',
    parameters: {
      type: 'object',
      required: ['purpose', 'candidates'],
      properties: {
        purpose: {
          type: 'string',
          description: 'What the operator asked for, in their own words. Shown on the card.',
        },
        candidates: {
          type: 'array',
          items: { type: 'string' },
          description: 'Real tool ids from find_tools. Never invent one.',
        },
      },
    },
  },
  {
    name: 'choose_option',
    description:
      'Put a choice to the operator as a selection they click, not a question they type an answer to. ' +
      'Use it whenever you would otherwise ask "which one?" in prose — which automation, which series, ' +
      'which of the results. Never for a tool\'s account or a field with fixed values: those are ' +
      'asked for you when the tool runs. Free. The answer is the value they picked, or null.',
    parameters: {
      type: 'object',
      required: ['question', 'options'],
      properties: {
        question: { type: 'string', description: 'The question, short. Shown above the options.' },
        options: {
          type: 'array',
          minItems: 2,
          items: {
            type: 'object',
            required: ['value', 'label'],
            properties: {
              value: { type: 'string', description: 'What comes back to you when this is picked.' },
              label: { type: 'string' },
              detail: { type: 'string', description: 'An optional second line.' },
            },
          },
        },
      },
    },
  },
  {
    name: 'save_workflow',
    description:
      'After a draft run (run_workflow without a workflowId) has finished and you have reported its result, ' +
      'offer to keep it: this shows the operator a save card with a name, an optional schedule, and Discard. ' +
      'Call it once per draft, and only for a multi-step automation — never for a single tool run. Suggest ' +
      'a schedule only when the request recurs ("every morning", "each week"). Free; the card is the approval.',
    parameters: {
      type: 'object',
      required: ['workflowId', 'name'],
      properties: {
        workflowId: { type: 'string', description: 'The workflowId run_workflow returned.' },
        name: { type: 'string', description: 'A short name for it, in the operator\'s words — "Morning brief".' },
        summary: { type: 'string', description: 'One line on what it does.' },
        schedule: {
          type: 'object',
          description: 'Only when the request recurs.',
          properties: {
            kind: { type: 'string', enum: ['DAILY', 'WEEKLY', 'INTERVAL'] },
            hour: { type: 'number' },
            minute: { type: 'number' },
            weekday: { type: 'number', description: '0 = Sunday' },
            intervalMinutes: { type: 'number' },
            timezone: { type: 'string', description: 'IANA zone — home\'s, from "Right now", unless said otherwise.' },
          },
        },
      },
    },
  },
  {
    name: 'check',
    description:
      'The current state of a run or a job, including why any node failed. For a finished job this ' +
      'also carries what the tool produced — its `output`, and the ids of any files. `run_tool` ' +
      'returns only a job id, so this is how you read an answer back before reporting it. ' +
      'Pass `waitSeconds` (up to 90) to wait for it to finish in this one call — never call ' +
      'check repeatedly in a row to poll. An unfinished job carries its `stage` and ' +
      '`elapsedSeconds`; after two waits the answer says `stillRunning` — then stop checking, ' +
      'tell the operator where it is, and end your reply: you are told when it finishes.',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        jobId: { type: 'string' },
        waitSeconds: {
          type: 'number',
          description: 'Wait up to this many seconds (max 90) for the run or job to finish before answering.',
        },
      },
    },
  },
  {
    name: 'history',
    description:
      'Recent runs and their failures, or published-post performance. Use this for "what happened", ' +
      '"what failed", and "how did it do".',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['runs', 'posts'] },
        series: { type: 'string', description: 'Only with kind=posts.' },
        status: { type: 'string', enum: ['QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED'], description: 'Only with kind=runs: just the runs in this state.' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'recall',
    description:
      "Search the lab's own documentation, its ADRs, every tool's schema, and what you have been " +
      'told before. Use it for "how does X work", "why is it like that", and anything you half ' +
      'remember — it is free and it is more reliable than your own recollection.',
    parameters: {
      type: 'object',
      required: ['query'],
      properties: { query: { type: 'string' } },
    },
  },
  {
    name: 'run_workflow',
    description:
      'Start a run. Give either workflowId for a saved automation, or name plus nodes and edges to ' +
      'save a new one and run it. This spends quota and may publish — the operator is asked first.',
    parameters: {
      type: 'object',
      properties: {
        workflowId: { type: 'string' },
        name: { type: 'string' },
        description: { type: 'string' },
        nodes: NODES_SCHEMA,
        edges: EDGES_SCHEMA,
      },
    },
    spends: true,
  },
  {
    name: 'run_tool',
    description:
      'Run one tool once, on its own, without a workflow. For small asks — a thumbnail, a ' +
      'transcription. This spends quota — the operator is asked first.',
    parameters: {
      type: 'object',
      required: ['toolId', 'input'],
      properties: {
        toolId: { type: 'string' },
        input: { type: 'object', description: "Plain values matching the tool's input schema." },
      },
    },
    spends: true,
  },
  {
    name: 'stop_run',
    description:
      'Stop a run that is going. Free, immediate, and never asks — stopping spends nothing, and ' +
      'the operator has usually just told you to.',
    parameters: {
      type: 'object',
      required: ['runId'],
      properties: { runId: { type: 'string' } },
    },
  },
  {
    name: 'stop_job',
    description: 'Stop one job. Use this for a single tool run, and stop_run for a whole automation.',
    parameters: {
      type: 'object',
      required: ['jobId'],
      properties: { jobId: { type: 'string' } },
    },
  },
  {
    name: 'retry_run',
    description:
      'Re-run only the failed nodes of a run, keeping what succeeded. This spends quota again — ' +
      'the operator is asked first.',
    parameters: {
      type: 'object',
      required: ['runId'],
      properties: { runId: { type: 'string' } },
    },
    spends: true,
  },
  {
    name: 'remember',
    description:
      'Keep a fact for every future conversation — a preference, a name, a decision, a correction. ' +
      'Call this whenever the operator tells you to remember something, or corrects you about how ' +
      'they want things done, and say that you have. It is free.',
    parameters: {
      type: 'object',
      required: ['title', 'content'],
      properties: {
        title: { type: 'string', description: 'A short label, e.g. "Preferred aspect ratio".' },
        content: {
          type: 'string',
          description: 'The fact in full, written so it makes sense with no conversation around it.',
        },
      },
    },
  },
  {
    name: 'forget',
    description:
      'Delete a fact you were told before, by its id, when the operator says it is wrong or no ' +
      'longer true. Only facts — the lab\'s documentation cannot be forgotten.',
    parameters: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string' } },
    },
  },
  {
    name: 'schedule_task',
    description:
      'Put work on a schedule so it runs on its own: a saved automation (workflowId from list_workflows), or ' +
      'one tool with its input (toolId + input, as for run_tool). Use it when the operator says "every…", ' +
      '"each morning", "on Monday", "tomorrow at 9", "in two hours". ONCE takes runAt as an ISO date-time ' +
      'with its offset; DAILY and WEEKLY take hour/minute (and weekday) in the timezone — home\'s, from ' +
      '"Right now", unless they said otherwise; CRON takes a five-field expression. The operator is asked first.',
    parameters: {
      type: 'object',
      required: ['name', 'schedule'],
      properties: {
        name: { type: 'string', description: 'A short name in the operator\'s words — "Weekly budget workbook".' },
        workflowId: { type: 'string', description: 'A saved automation to schedule.' },
        toolId: { type: 'string', description: 'Or one tool to run on the schedule.' },
        input: { type: 'object', description: "The tool's input, plain values, as for run_tool." },
        summary: { type: 'string', description: 'One line on what it does.' },
        schedule: {
          type: 'object',
          required: ['kind'],
          properties: {
            kind: { type: 'string', enum: ['ONCE', 'DAILY', 'WEEKLY', 'INTERVAL', 'CRON'] },
            runAt: { type: 'string', description: 'ONCE: ISO 8601 with offset, e.g. 2026-09-27T09:00:00+05:30.' },
            hour: { type: 'number' },
            minute: { type: 'number' },
            weekday: { type: 'number', description: '0 = Sunday' },
            intervalMinutes: { type: 'number' },
            cronExpression: { type: 'string' },
            timezone: { type: 'string', description: 'IANA zone.' },
          },
        },
      },
    },
    spends: true,
  },
  {
    name: 'list_edits',
    description: 'The editor\'s projects — id, name, aspect, length, link. Free.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'make_edit',
    description:
      'Put finished files together into an editor project the operator can open and polish: videos and pictures end to end ' +
      'in the order given, an optional music bed under all of it, an optional title at the start. Takes artifact ids from ' +
      'finished jobs\' outputs. Renders nothing and spends nothing — it is a document. Answer with the link.',
    parameters: {
      type: 'object',
      required: ['clips'],
      properties: {
        name: { type: 'string', description: 'A short project name.' },
        clips: { type: 'array', items: { type: 'string' }, description: 'Artifact ids of videos or pictures, in playing order.' },
        music: { type: 'string', description: 'Artifact id of a music track to lay under everything.' },
        title: { type: 'string', description: 'On-screen title for the first three seconds.' },
        aspect: { type: 'string', enum: ['9:16', '16:9', '1:1', '4:5'] },
        stillSeconds: { type: 'number', description: 'How long each picture shows. Default 3.' },
      },
    },
  },
  {
    name: 'export_edit',
    description: 'Render an editor project to one video file, as a Job (then check it). The operator is asked first.',
    parameters: {
      type: 'object',
      required: ['projectId'],
      properties: { projectId: { type: 'string' }, quality: { type: 'string', enum: ['final', 'draft'] } },
    },
    spends: true,
  },
  {
    name: 'list_schedules',
    description: 'Every schedule in the lab: what it runs, its rule, whether it is on, when it runs next and whether the last run failed. Free.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'unschedule',
    description:
      'Stop a schedule by its id (from list_schedules). Pauses it unless the operator asked to delete it. ' +
      'Free and never asks — it only stops spending.',
    parameters: {
      type: 'object',
      required: ['scheduleId'],
      properties: { scheduleId: { type: 'string' }, delete: { type: 'boolean', description: 'Delete rather than pause.' } },
    },
  },
];

/** The model's schedule object, as the fields `createScheduleSchema` reads. */
export function scheduleRuleFrom(value: unknown): Record<string, unknown> {
  const rule = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const out: Record<string, unknown> = { kind: typeof rule.kind === 'string' ? rule.kind.toUpperCase() : rule.kind };
  for (const key of ['hour', 'minute', 'weekday', 'intervalMinutes'] as const) {
    const number = typeof rule[key] === 'string' ? Number(rule[key]) : rule[key];
    if (typeof number === 'number' && Number.isFinite(number)) out[key] = Math.round(number);
  }
  if (typeof rule.cronExpression === 'string') out.cronExpression = rule.cronExpression.trim();
  if (typeof rule.timezone === 'string' && rule.timezone.trim()) out.timezone = rule.timezone.trim();
  // An instant with an offset, normalised to UTC: the API's datetime check wants a Z.
  if (typeof rule.runAt === 'string') {
    const at = new Date(rule.runAt);
    if (!Number.isNaN(at.getTime())) out.runAt = at.toISOString();
  }
  if ((out.kind === 'DAILY' || out.kind === 'WEEKLY') && out.minute === undefined) out.minute = 0;
  return out;
}

/** Plain values as graph literals; a value already written as a binding is left alone. */
function asLiterals(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(input).map(([key, value]) => {
      const kind = value && typeof value === 'object' ? (value as { kind?: unknown }).kind : undefined;
      return [key, kind === 'literal' || kind === 'binding' || kind === 'list' ? value : { kind: 'literal', value }];
    }),
  );
}

/** A schedule the model proposed, in words, for the confirm card. */
function describeChoice(value: unknown): string {
  const rule = scheduleRuleFrom(value);
  const time = rule.hour !== undefined ? `${String(rule.hour).padStart(2, '0')}:${String(rule.minute ?? 0).padStart(2, '0')}` : '';
  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  switch (rule.kind) {
    case 'ONCE':
      return `once, at ${String(rule.runAt ?? 'the time given')}`;
    case 'DAILY':
      return `every day at ${time}`;
    case 'WEEKLY':
      return `every ${days[Number(rule.weekday ?? 0)] ?? 'week'} at ${time}`;
    case 'INTERVAL':
      return `every ${String(rule.intervalMinutes ?? '?')} minutes`;
    case 'CRON':
      return `on the schedule ${String(rule.cronExpression ?? '')}`;
    default:
      return 'on a schedule';
  }
}
