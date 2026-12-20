import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { toolRegistry } from '@homelab/tool-registry';
import { resolveToolManifest } from '@homelab/tool-sdk';
import { Prisma, type PrismaClient } from '@homelab/db';
import {
  EMPTY_GRAPH,
  workflowGraphSchema,
  type CreateWorkflowInput,
  type ImportWorkflowInput,
  type RunWorkflowInput,
  type TestNodeInput,
  type BulkDeleteResult,
  type TestNodeResult,
  type UnresolvedBinding,
  type UpdateWorkflowInput,
  type WorkflowDto,
  type WorkflowGraph,
  type WorkflowRunStatus,
} from '@homelab/shared';
import {
  explainProblems,
  type ExplainedProblem,
  BindingResolutionError,
  fingerprint,
  resolveNodeInput,
  subgraphFor,
  summarizeValue,
  validateGraph,
  type GraphProblem,
  type JsonNode,
  type ToolShape,
} from '@homelab/workflow-engine';
import { redact } from '@homelab/tool-sdk';
import { PrismaService } from '../prisma/prisma.service.js';
import { QueueService } from '../queue/queue.service.js';
import { EventsService } from '../events/events.service.js';
import { CredentialsService } from '../credentials/credentials.service.js';
import { JobsService } from '../jobs/jobs.service.js';
import { LabSettingsService } from '../settings/lab-settings.service.js';
import { PublishingUsageService } from '../settings/publishing-usage.service.js';

/**
 * Workflow definitions and the runs made from them.
 *
 * A definition is mutable; a *version* is not. Editing appends a version, and
 * a run pins the version it started with, so the graph you are looking at in a
 * run view is always the graph that actually executed — however many times the
 * workflow has been edited since (docs/workflow-execution.md).
 */
/** Prisma's unique-constraint violation. */
function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

/** Prisma's "the row you asked me to operate on is not there". */
function isMissingRow(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025';
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

@Injectable()
export class WorkflowsService {
  private readonly logger = new Logger(WorkflowsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
    private readonly events: EventsService,
    private readonly credentials: CredentialsService,
    private readonly jobs: JobsService,
    private readonly publishing: PublishingUsageService,
    private readonly labSettings: LabSettingsService,
  ) {}

  private get db(): PrismaClient {
    return this.prisma.client;
  }

  /** Saved automations. Nova's unsaved drafts only when asked for. */
  async list(options: { drafts?: boolean } = {}): Promise<WorkflowDto[]> {
    const rows = await this.db.workflow.findMany({
      where: options.drafts ? {} : { draft: false },
      orderBy: { updatedAt: 'desc' },
      include: {
        versions: { orderBy: { version: 'desc' }, take: 1 },
        runs: { orderBy: { createdAt: 'desc' }, take: 1 },
        // Included rather than fetched per row: the list view shows a clock on
        // every scheduled workflow, and a request each would be N+1.
        schedules: { select: { enabled: true, nextRunAt: true } },
      },
    });

    return rows.map((row) => this.toDto(row));
  }

  /**
   * The shape a node last actually produced, for the output picker.
   *
   * Derived on read from the most recent completed `NodeRun`, not stored in a
   * table of its own. The output column already exists and is already the
   * truth; a copy would be a second place the same fact lives and would go
   * stale the moment a run finished without updating it.
   *
   * Redacted before summarising. A tool's output is written by whoever added
   * the tool, so the safe assumption is that a token will eventually come back
   * in an ordinary-looking field — and this sample is stored in the browser
   * and shown in a panel.
   */
  async outputSample(
    workflowId: string,
    nodeId: string,
  ): Promise<{
    nodeId: string;
    available: boolean;
    fingerprint: string | null;
    capturedAt: string | null;
    runId: string | null;
    tree: JsonNode | null;
  }> {
    const workflow = await this.db.workflow.findUnique({ where: { id: workflowId } });
    if (!workflow) throw new NotFoundException(`Workflow ${workflowId} not found`);

    const nodeRun = await this.db.nodeRun.findFirst({
      where: { nodeId, status: 'COMPLETED', run: { workflowId } },
      orderBy: { finishedAt: 'desc' },
      select: { id: true, output: true, finishedAt: true },
    });

    if (!nodeRun || nodeRun.output === null) {
      return {
        nodeId,
        available: false,
        fingerprint: null,
        capturedAt: null,
        runId: null,
        tree: null,
      };
    }

    const output = redact(nodeRun.output as unknown);

    return {
      nodeId,
      available: true,
      fingerprint: fingerprint(output),
      capturedAt: nodeRun.finishedAt?.toISOString() ?? null,
      runId: nodeRun.id,
      tree: summarizeValue(output),
    };
  }

  async findOne(id: string): Promise<WorkflowDto> {
    const row = await this.db.workflow.findUnique({
      where: { id },
      include: {
        versions: { orderBy: { version: 'desc' }, take: 1 },
        runs: { orderBy: { createdAt: 'desc' }, take: 1 },
        schedules: { select: { enabled: true, nextRunAt: true } },
      },
    });
    if (!row) throw new NotFoundException(`Workflow ${id} not found`);
    return this.toDto(row);
  }

  async create(
    input: CreateWorkflowInput,
    userId?: string,
    options: { draftForDays?: number } = {},
  ): Promise<WorkflowDto> {
    const graph = input.graph ?? EMPTY_GRAPH;
    const draft = options.draftForDays !== undefined;

    // Retried, because uniqueness is enforced by the database and two requests
    // can pass the availability check before either writes. The suffix search
    // re-runs against the state that actually exists, so the second attempt
    // picks the next free name rather than colliding again.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const name = await this.availableName(input.name);
      try {
        const workflow = await this.db.workflow.create({
          data: {
            name,
            description: input.description ?? null,
            userId: userId ?? null,
            ...(draft
              ? { draft: true, draftExpiresAt: new Date(Date.now() + options.draftForDays! * 86_400_000) }
              : {}),
            currentVersion: 1,
            versions: {
              create: { version: 1, graph: graph as unknown as Prisma.InputJsonValue },
            },
          },
        });

        this.logger.log(`Created workflow ${workflow.id} (${name})`);
        return this.findOne(workflow.id);
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        this.logger.warn(`Workflow name "${name}" was taken while creating; retrying`);
      }
    }

    throw new BadRequestException(
      'Could not find a free name for this workflow. Give it one explicitly.',
    );
  }

  /**
   * The requested name, or the first free variant of it.
   *
   * "New automation", "New automation 2", "New automation 3" — rather than
   * three rows all called the same thing, which is what the list page used to
   * show after three clicks of New workflow.
   *
   * A frontend check alone cannot make this true, so the database carries a
   * unique index and this is the cooperative half that produces a sensible
   * name instead of an error.
   */
  private async availableName(requested: string): Promise<string> {
    const base = requested.trim() || 'New automation';

    const taken = new Set(
      (
        await this.db.workflow.findMany({
          where: { name: { startsWith: base } },
          select: { name: true },
        })
      ).map((row) => row.name),
    );

    if (!taken.has(base)) return base;

    for (let suffix = 2; suffix < 1000; suffix += 1) {
      const candidate = `${base} ${suffix}`;
      if (!taken.has(candidate)) return candidate;
    }

    // A thousand deep is not a naming problem any more.
    return `${base} ${Date.now()}`;
  }

  /**
   * Renaming touches the workflow row; supplying a graph appends a version.
   *
   * A graph is never edited in place, because runs reference versions by id —
   * rewriting one would silently change the record of what already ran.
   */
  async update(id: string, input: UpdateWorkflowInput): Promise<WorkflowDto> {
    const existing = await this.db.workflow.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Workflow ${id} not found`);

    if (input.graph) {
      const problems = await this.validate(input.graph);
      if (problems.length > 0) {
        throw new BadRequestException({
          message: 'The workflow has problems that would stop it running',
          issues: problems,
        });
      }
    }

    // A rename must not collide with another workflow. Reported rather than
    // silently suffixed: the operator typed this name deliberately, and
    // quietly saving something else would be worse than saying no.
    if (input.name !== undefined && input.name !== existing.name) {
      const clash = await this.db.workflow.findFirst({
        where: { name: input.name, NOT: { id } },
        select: { id: true },
      });
      if (clash) {
        throw new BadRequestException(`Another workflow is already called "${input.name}".`);
      }
    }

    const nextVersion = input.graph ? existing.currentVersion + 1 : existing.currentVersion;

    await this.db.workflow.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.graph
          ? {
              currentVersion: nextVersion,
              versions: {
                create: {
                  version: nextVersion,
                  graph: input.graph as unknown as Prisma.InputJsonValue,
                },
              },
            }
          : {}),
      },
    });

    return this.findOne(id);
  }

  async remove(id: string): Promise<{ deleted: boolean }> {
    await this.db.workflow.delete({ where: { id } }).catch(() => {
      throw new NotFoundException(`Workflow ${id} not found`);
    });
    return { deleted: true };
  }

  /**
   * Deletes several automations, reporting on each.
   *
   * Per-id results rather than all-or-nothing: one already-deleted row in a
   * selection of twenty should not cost the other nineteen, and an operator
   * who selected something they lack access to deserves to be told which one.
   *
   * Each delete is its own transaction, so the cascade — versions, runs,
   * node runs, webhooks, schedules — is byte-for-byte the same one a single
   * delete performs. Nothing outside that cascade is touched: jobs survive
   * with `nodeRunId` set null, and their artifacts, logs and history with
   * them.
   */
  async removeMany(ids: readonly string[]): Promise<BulkDeleteResult> {
    const results: BulkDeleteResult['results'] = [];

    for (const id of ids) {
      try {
        await this.db.workflow.delete({ where: { id } });
        results.push({ id, deleted: true });
      } catch (cause) {
        results.push({
          id,
          deleted: false,
          error: isMissingRow(cause) ? 'Already deleted' : describe(cause),
        });
      }
    }

    const deleted = results.filter((result) => result.deleted).length;
    this.logger.log(`Bulk delete: ${deleted} of ${ids.length} workflows removed`);
    return { results, deleted, failed: results.length - deleted };
  }

  async duplicate(id: string, userId?: string): Promise<WorkflowDto> {
    const source = await this.findOne(id);
    return this.create(
      {
        name: `${source.name} (copy)`,
        description: source.description ?? undefined,
        graph: source.graph,
      },
      userId,
    );
  }

  /** The portable form: name, description, graph. No ids, no run history. */
  async exportOne(id: string): Promise<ImportWorkflowInput> {
    const workflow = await this.findOne(id);
    return {
      name: workflow.name,
      description: workflow.description,
      graph: workflow.graph,
    };
  }

  /**
   * Keeps a draft: it joins the Automation list under the name the operator
   * chose (or the first free variant of it) and no longer expires.
   */
  async keepDraft(id: string, name: string): Promise<WorkflowDto> {
    const row = await this.db.workflow.findUnique({ where: { id }, select: { draft: true, name: true } });
    if (!row) throw new NotFoundException('That automation no longer exists');
    const wanted = name.trim() || row.name;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const free = wanted === row.name ? wanted : await this.availableName(wanted);
      try {
        await this.db.workflow.update({
          where: { id },
          data: { name: free, draft: false, draftExpiresAt: null },
        });
        return this.findOne(id);
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
      }
    }
    throw new BadRequestException('Could not find a free name for this automation.');
  }

  /**
   * Deletes drafts past their expiry, and one the operator discarded. Never a
   * draft with a run still going: its jobs may hold leases the ledger counts.
   */
  async deleteDrafts(where: { id?: string; expiredBefore?: Date }): Promise<number> {
    const drafts = await this.db.workflow.findMany({
      where: {
        draft: true,
        ...(where.id ? { id: where.id } : {}),
        ...(where.expiredBefore ? { draftExpiresAt: { lt: where.expiredBefore } } : {}),
        runs: { none: { status: { in: ['QUEUED', 'RUNNING'] } } },
      },
      select: { id: true },
    });
    let deleted = 0;
    for (const draft of drafts) {
      await this.remove(draft.id).then(() => (deleted += 1)).catch((error: unknown) => {
        this.logger.warn(`Could not delete draft ${draft.id}: ${String(error)}`);
      });
    }
    return deleted;
  }

  async import(input: ImportWorkflowInput, userId?: string): Promise<WorkflowDto> {
    return this.create(
      { name: input.name, description: input.description ?? undefined, graph: input.graph },
      userId,
    );
  }

  /**
   * Everything wrong with a graph, in one pass.
   *
   * The tool shapes come from the registry manifests, so validation checks the
   * same schemas the worker will enforce — a graph that saves clean cannot then
   * fail on a field name.
   */
  async validate(graph: WorkflowGraph): Promise<GraphProblem[]> {
    const { shapes, credentials } = await this.validationInputs();
    return validateGraph(graph, shapes, { credentials });
  }

  /**
   * The same problems, each with the exact fix — the output fields that do
   * exist, the missing edge — for a model repairing its own plan. Built from
   * the same shapes the validation used, so the two cannot disagree.
   */
  async validateExplained(graph: WorkflowGraph): Promise<ExplainedProblem[]> {
    const { shapes, credentials } = await this.validationInputs();
    return explainProblems(graph, validateGraph(graph, shapes, { credentials }), shapes);
  }

  private async validationInputs() {
    const [rows, credentials] = await Promise.all([
      this.db.tool.findMany(),
      // The vault's id set, so a node pointing at a credential that has been
      // deleted or retyped is a save-time problem the editor paints red — not
      // a run that dies partway through at 3am.
      this.credentials.idsForValidation(),
    ]);
    const enabled = new Map(rows.map((row) => [row.id, row.enabled]));

    const shapes = new Map<string, ToolShape>(
      toolRegistry.list().map((tool) => {
        const manifest = resolveToolManifest(tool);
        return [
          manifest.id,
          {
            id: manifest.id,
            inputSchema: manifest.inputSchema,
            outputSchema: manifest.outputSchema,
            enabled: enabled.get(manifest.id) ?? true,
            trigger: manifest.trigger,
          },
        ];
      }),
    );

    return { shapes, credentials };
  }

  /**
   * Runs exactly one node and nothing else.
   *
   * A node execution is a Job (ADR 0005), so a test needs no second execution
   * path — it is an ordinary Job with no `nodeRunId`. What it deliberately
   * does *not* do is the list that made the old button untrustworthy: no save,
   * no whole-graph validation, no version bump, no WorkflowRun, no NodeRun,
   * and above all no ancestors. The operator asked for one node's output.
   *
   * Bindings are filled from what upstream nodes *last produced*, read from
   * history. Upstream nodes are never executed to satisfy a test, and a
   * binding with nothing behind it is reported as unresolved rather than
   * invented — see ADR 0017.
   */
  async testNode(
    workflowId: string,
    nodeId: string,
    body: TestNodeInput,
    userId?: string,
  ): Promise<TestNodeResult> {
    const workflow = await this.db.workflow.findUnique({ where: { id: workflowId } });
    if (!workflow) throw new NotFoundException(`Workflow ${workflowId} not found`);

    const node = body.node;
    if (node.id !== nodeId) {
      throw new BadRequestException('The node in the body does not match the node in the path');
    }

    const tool = toolRegistry.get(node.toolId);
    if (!tool) throw new NotFoundException(`Unknown tool: ${node.toolId}`);

    const { input, unresolved } =
      body.input === undefined
        ? await this.resolveForTest(workflowId, node)
        : { input: body.input as Record<string, unknown>, unresolved: [] as UnresolvedBinding[] };

    // Validated here as well as in the worker, so a bad payload comes back as
    // field-level issues on the canvas instead of a failed job to go and read.
    let job;
    try {
      job = await this.jobs.create(
        {
          toolId: node.toolId,
          input,
          ...(body.priority === undefined ? {} : { priority: body.priority }),
        },
        userId,
        // Stamped so a *later* test of a node bound to this one can resolve
        // that binding from what this job produces — see `resolveForTest`.
        { workflowId, nodeId },
      );
    } catch (cause) {
      // An unresolved binding usually surfaces as "expected string, received
      // undefined", which sends the operator to look at a field that is
      // correctly configured. Naming the upstream node instead points at the
      // thing they actually have to do: run it once.
      if (unresolved.length > 0) {
        throw new BadRequestException({
          message: `This node could not be tested yet: ${unresolved
            .map((binding) => `"${binding.field}" reads from "${binding.fromNode}"`)
            .join(', ')}, which has no recorded output. Run that node once, then test this one.`,
          issues: unresolved,
        });
      }
      throw cause;
    }

    this.logger.log(`Testing node ${nodeId} of workflow ${workflowId} as job ${job.id}`);
    return { jobId: job.id, toolId: node.toolId, unresolved };
  }

  /**
   * The node's own configuration, with bindings filled from history.
   *
   * Resolved one field at a time on purpose: `resolveNodeInput` throws on the
   * first binding it cannot satisfy, which is right for a real run — a node
   * missing an input must not run — and wrong for a test, where the operator
   * wants the other fifteen fields filled in and a clear note about the one
   * that could not be.
   */
  private async resolveForTest(
    workflowId: string,
    node: TestNodeInput['node'],
  ): Promise<{ input: Record<string, unknown>; unresolved: UnresolvedBinding[] }> {
    const sources = new Set<string>();
    for (const binding of Object.values(node.inputs)) {
      if (binding.kind === 'binding') sources.add(binding.fromNode);
      if (binding.kind === 'list') {
        for (const item of binding.items) {
          if (item.kind === 'binding') sources.add(item.fromNode);
        }
      }
    }

    const outputs: Record<string, unknown> = {};
    if (sources.size > 0) {
      // Two sources for "what an upstream node last produced" — a real
      // `NodeRun` from an actual workflow Run, and a bare node-test `Job`
      // stamped with this workflow and node (`Job.testWorkflowId`). Testing
      // node A and then node B, bound to A, must not require running the
      // whole workflow just to give B something to resolve against — that is
      // exactly the round trip this merge avoids. Whichever is genuinely
      // newer per source node wins; neither source is preferred over the
      // other on its own.
      const [nodeRunRows, testJobRows] = await Promise.all([
        this.db.nodeRun.findMany({
          where: { nodeId: { in: [...sources] }, status: 'COMPLETED', run: { workflowId } },
          select: { nodeId: true, output: true, finishedAt: true },
        }),
        this.db.job.findMany({
          where: { testWorkflowId: workflowId, testNodeId: { in: [...sources] }, status: 'COMPLETED' },
          select: { testNodeId: true, output: true, finishedAt: true, createdAt: true },
        }),
      ]);

      const newest = new Map<string, { output: unknown; at: Date }>();
      const consider = (sourceNode: string | null, output: unknown, at: Date | null): void => {
        if (!sourceNode || output === null || output === undefined) return;
        const when = at ?? new Date(0);
        const current = newest.get(sourceNode);
        if (!current || when > current.at) newest.set(sourceNode, { output, at: when });
      };
      for (const row of nodeRunRows) consider(row.nodeId, row.output, row.finishedAt);
      for (const row of testJobRows) {
        consider(row.testNodeId, row.output, row.finishedAt ?? row.createdAt);
      }

      for (const [sourceNode, entry] of newest) outputs[sourceNode] = entry.output;
    }

    const input: Record<string, unknown> = {};
    const unresolved: UnresolvedBinding[] = [];

    for (const [field, binding] of Object.entries(node.inputs)) {
      try {
        Object.assign(input, resolveNodeInput({ ...node, inputs: { [field]: binding } }, outputs));
      } catch (error) {
        if (!(error instanceof BindingResolutionError)) throw error;
        const source =
          binding.kind === 'binding'
            ? { fromNode: binding.fromNode, path: binding.path }
            : { fromNode: '(list)', path: '' };
        unresolved.push({ field, ...source, reason: error.message });
      }
    }

    return { input, unresolved };
  }

  /**
   * Starts a run and returns immediately.
   *
   * Nothing is executed here: the node rows are created PENDING and the
   * orchestrator is asked to advance. An HTTP request never waits on a tool,
   * however long the workflow takes (§11, §19).
   */
  async run(
    id: string,
    input: RunWorkflowInput,
    userId?: string,
  ): Promise<{ runId: string; status: string; warnings: string[] }> {
    const workflow = await this.db.workflow.findUnique({
      where: { id },
      include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
    });
    if (!workflow) throw new NotFoundException(`Workflow ${id} not found`);

    const { automation } = await this.labSettings.get();
    if (!automation.enabled) {
      throw new BadRequestException('Automations are paused — turn them back on in Settings before starting new work.');
    }

    const version = workflow.versions[0];
    if (!version) throw new BadRequestException('This workflow has no saved version yet');

    const full = parseGraph(version.graph);
    if (!full) throw new BadRequestException('The saved graph is not valid — re-save the workflow');

    // "Run from here" and "test this node" are the same engine on a smaller
    // graph, not a second execution path (§7).
    const graph = input.onlyNodeId ? subgraphFor(full, input.onlyNodeId) : full;
    if (graph.nodes.length === 0) {
      throw new BadRequestException('There is nothing to run — add a node first');
    }

    const problems = await this.validate(graph);
    if (problems.length > 0) {
      throw new BadRequestException({
        message: 'The workflow cannot run as configured',
        issues: problems,
      });
    }

    const run = await this.db.workflowRun.create({
      data: {
        workflowId: workflow.id,
        workflowVersionId: version.id,
        trigger: input.trigger,
        priority: input.priority ?? 5,
        userId: userId ?? null,
        triggerPayload: (input.payload ?? Prisma.DbNull) as Prisma.InputJsonValue,
        nodeRuns: {
          create: graph.nodes.map((node) => ({
            nodeId: node.id,
            toolId: node.toolId,
            status: 'PENDING' as const,
          })),
        },
      },
    });

    this.events.emit({
      type: 'workflow.run',
      workflowRunId: run.id,
      workflowId: workflow.id,
      status: 'QUEUED',
    });
    await this.queue.advanceWorkflow(run.id);

    this.logger.log(`Started run ${run.id} of workflow ${workflow.id}`);
    // Said at the start, too: a publisher whose account is already at its
    // daily limit will be skipped when the run gets there (ADR 0026).
    const warnings = (await this.publishing.preview(full).catch(() => []))
      .map((entry) => entry.warning)
      .filter((warning): warning is string => Boolean(warning));
    return { runId: run.id, status: 'QUEUED', warnings };
  }

  /** What each publisher would meet right now — the warning before a run or an approval. */
  async publishingPreview(id: string) {
    const workflow = await this.db.workflow.findUnique({
      where: { id },
      include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
    });
    if (!workflow) throw new NotFoundException(`Workflow ${id} not found`);
    const graph = workflow.versions[0] ? parseGraph(workflow.versions[0].graph) : null;
    return graph ? this.publishing.preview(graph) : [];
  }

  private toDto(row: {
    id: string;
    name: string;
    description: string | null;
    draft?: boolean;
    draftExpiresAt?: Date | null;
    currentVersion: number;
    createdAt: Date;
    updatedAt: Date;
    versions: Array<{ graph: Prisma.JsonValue }>;
    runs: Array<{ id: string; status: WorkflowRunStatus; createdAt: Date }>;
    /** Absent on the read paths that do not need it, such as after a save. */
    schedules?: Array<{ enabled: boolean; nextRunAt: Date | null }>;
  }): WorkflowDto {
    // A version whose JSON no longer parses is shown as empty rather than
    // crashing the list: one bad row must not hide every other workflow.
    const graph = parseGraph(row.versions[0]?.graph) ?? EMPTY_GRAPH;
    const lastRun = row.runs[0];

    return {
      id: row.id,
      name: row.name,
      description: row.description,
      draft: row.draft ?? false,
      draftExpiresAt: row.draftExpiresAt?.toISOString() ?? null,
      version: row.currentVersion,
      graph,
      nodeCount: graph.nodes.length,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      lastRun: lastRun
        ? {
            id: lastRun.id,
            status: lastRun.status,
            createdAt: lastRun.createdAt.toISOString(),
          }
        : null,
      schedule: summariseSchedules(row.schedules),
    };
  }
}

function parseGraph(raw: unknown): WorkflowGraph | null {
  const parsed = workflowGraphSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * Folds a workflow's schedules into what the card needs.
 *
 * The soonest *active* firing is what to show: a paused schedule still counts
 * towards "this workflow is scheduled" but must not contribute a next-run time
 * that will never arrive.
 */
function summariseSchedules(
  schedules: Array<{ enabled: boolean; nextRunAt: Date | null }> | undefined,
): { count: number; enabled: boolean; nextRunAt: string | null } | null {
  if (!schedules || schedules.length === 0) return null;

  const active = schedules
    .filter((entry) => entry.enabled && entry.nextRunAt)
    .map((entry) => entry.nextRunAt!.getTime());

  return {
    count: schedules.length,
    enabled: schedules.some((entry) => entry.enabled),
    nextRunAt: active.length > 0 ? new Date(Math.min(...active)).toISOString() : null,
  };
}
