import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import {
  describeSchedule,
  nextOccurrence,
  type CreateScheduleInput,
  type ScheduleDto,
  type ScheduleRule,
  type TimetableInput,
  type UpdateScheduleInput,
} from '@homelab/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { QueueService } from '../queue/queue.service.js';
import { WorkflowsService } from '../workflows/workflows.service.js';

/**
 * Workflow schedules.
 *
 * The API owns creating and editing them; the worker owns firing them. The
 * only thing they share is the row and the pure `nextOccurrence` function, so
 * the time the UI shows and the time the dispatcher acts on cannot disagree.
 */
@Injectable()
export class SchedulesService {
  private readonly logger = new Logger(SchedulesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
    private readonly workflows: WorkflowsService,
  ) {}

  private get db() {
    return this.prisma.client;
  }

  async listForWorkflow(workflowId: string): Promise<ScheduleDto[]> {
    const rows = await this.db.workflowSchedule.findMany({
      where: { workflowId },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((row) => toDto(row));
  }

  /** Every schedule in the lab, for the schedules overview. */
  async listAll(): Promise<ScheduleDto[]> {
    const rows = await this.db.workflowSchedule.findMany({
      include: { workflow: { select: { name: true } } },
      orderBy: [{ enabled: 'desc' }, { nextRunAt: 'asc' }],
    });
    return rows.map((row) => ({ ...toDto(row), workflowName: row.workflow.name }));
  }

  async create(workflowId: string, input: CreateScheduleInput): Promise<ScheduleDto> {
    const workflow = await this.db.workflow.findUnique({ where: { id: workflowId } });
    if (!workflow) throw new NotFoundException(`No workflow ${workflowId}`);

    const rule = toRule(input);
    const nextRunAt = input.enabled ? nextOccurrence(rule, new Date()) : null;

    if (input.enabled && !nextRunAt) {
      // Almost always a one-time schedule set in the past. Saying so beats
      // storing something that will never fire and looks active.
      throw new BadRequestException(
        'This schedule would never fire. Check the date — a one-time schedule must be in the future.',
      );
    }

    const row = await this.db.workflowSchedule.create({
      data: {
        workflowId,
        name: input.name,
        nodeId: input.nodeId,
        kind: input.kind,
        ...(input.runAt ? { runAt: new Date(input.runAt) } : {}),
        ...(input.intervalMinutes ? { intervalMinutes: input.intervalMinutes } : {}),
        ...(input.hour !== undefined ? { hour: input.hour } : {}),
        ...(input.minute !== undefined ? { minute: input.minute } : {}),
        ...(input.weekday !== undefined ? { weekday: input.weekday } : {}),
        ...(input.cronExpression !== undefined ? { cronExpression: input.cronExpression } : {}),
        ...(input.skipWeekdays !== undefined ? { skipWeekdays: input.skipWeekdays } : {}),
        ...(input.rotationIndex !== undefined ? { rotationIndex: input.rotationIndex } : {}),
        ...(input.rotationSize !== undefined ? { rotationSize: input.rotationSize } : {}),
        timezone: input.timezone,
        priority: input.priority,
        catchUp: input.catchUp,
        enabled: input.enabled,
        nextRunAt,
      },
    });

    this.logger.log(`Scheduled "${row.name}" on workflow ${workflowId}: ${describeSchedule(toRule(row))}`);
    return toDto(row);
  }

  async update(id: string, input: UpdateScheduleInput): Promise<ScheduleDto> {
    const existing = await this.db.workflowSchedule.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`No schedule ${id}`);

    const merged = { ...toRule(existing), ...toRule({ ...existingAsInput(existing), ...input }) };
    const enabled = input.enabled ?? existing.enabled;

    // Recomputed on every edit, so a changed time takes effect at once rather
    // than after the previously scheduled firing.
    const nextRunAt = enabled ? nextOccurrence(merged, new Date()) : null;

    const row = await this.db.workflowSchedule.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
        ...(input.runAt !== undefined ? { runAt: new Date(input.runAt) } : {}),
        ...(input.intervalMinutes !== undefined ? { intervalMinutes: input.intervalMinutes } : {}),
        ...(input.hour !== undefined ? { hour: input.hour } : {}),
        ...(input.minute !== undefined ? { minute: input.minute } : {}),
        ...(input.weekday !== undefined ? { weekday: input.weekday } : {}),
        ...(input.cronExpression !== undefined ? { cronExpression: input.cronExpression } : {}),
        ...(input.skipWeekdays !== undefined ? { skipWeekdays: input.skipWeekdays } : {}),
        ...(input.rotationIndex !== undefined ? { rotationIndex: input.rotationIndex } : {}),
        ...(input.rotationSize !== undefined ? { rotationSize: input.rotationSize } : {}),
        ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(input.catchUp !== undefined ? { catchUp: input.catchUp } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        nextRunAt,
        // A previous failure is not evidence about the edited schedule.
        lastError: null,
      },
    });

    return toDto(row);
  }

  /**
   * The timetable (Automation page): every listed workflow becomes one seat of
   * a rotation — a run every `gapMinutes`, dealt in the order given, never on
   * `skipWeekdays`. Each workflow's first schedule becomes its seat (one is
   * created if it has none) and any others are paused, or a workflow with two
   * schedules would take its turn and then fire again out of line. Workflows
   * not listed keep their schedules untouched. One transaction: a timetable
   * half applied deals the same slot to two seats.
   */
  async applyTimetable(input: TimetableInput): Promise<ScheduleDto[]> {
    const workflows = await this.db.workflow.findMany({
      where: { id: { in: input.workflowIds } },
      select: { id: true, name: true, schedules: { orderBy: { createdAt: 'asc' } } },
    });
    const byId = new Map(workflows.map((workflow) => [workflow.id, workflow]));
    const missing = input.workflowIds.filter((id) => !byId.has(id));
    if (missing.length) throw new NotFoundException(`No workflow ${missing.join(', ')}`);

    const size = input.workflowIds.length;
    const anchor = new Date(input.startAt);
    const now = new Date();

    const rows = await this.db.$transaction(async (tx) => {
      const out = [];
      for (const [index, workflowId] of input.workflowIds.entries()) {
        const workflow = byId.get(workflowId)!;
        const [seat, ...rest] = workflow.schedules;
        const rule: ScheduleRule = {
          kind: 'ROTATION',
          runAt: anchor,
          intervalMinutes: input.gapMinutes,
          rotationIndex: index,
          rotationSize: size,
          skipWeekdays: input.skipWeekdays,
          timezone: input.timezone,
        };
        const data = {
          kind: 'ROTATION' as const,
          runAt: anchor,
          intervalMinutes: input.gapMinutes,
          rotationIndex: index,
          rotationSize: size,
          skipWeekdays: input.skipWeekdays,
          timezone: input.timezone,
          hour: null,
          minute: null,
          weekday: null,
          cronExpression: null,
          enabled: true,
          nextRunAt: nextOccurrence(rule, now),
          lastError: null,
        };
        out.push(
          seat
            ? await tx.workflowSchedule.update({ where: { id: seat.id }, data })
            : await tx.workflowSchedule.create({
                data: { ...data, workflowId, name: `Timetable · ${workflow.name}`, nodeId: null },
              }),
        );
        if (rest.length) {
          await tx.workflowSchedule.updateMany({
            where: { id: { in: rest.map((row) => row.id) } },
            data: { enabled: false, nextRunAt: null },
          });
        }
      }
      return out;
    });

    this.logger.log(
      `Timetable applied: ${size} workflow(s), every ${input.gapMinutes} min from ${anchor.toISOString()}, skipping [${input.skipWeekdays.join(',')}] ${input.timezone}`,
    );
    return rows.map((row) => toDto(row));
  }

  async remove(id: string): Promise<void> {
    const deleted = await this.db.workflowSchedule.delete({ where: { id } }).catch(() => null);
    if (!deleted) throw new NotFoundException(`No schedule ${id}`);
  }

  /**
   * Runs the workflow now, without touching the schedule.
   *
   * Deliberately does not move `nextRunAt`: "run it now to see if it works" is
   * a different act from "the schedule fired", and conflating them would make
   * testing a schedule quietly skip its next real occurrence.
   */
  async runNow(id: string): Promise<{ runId: string }> {
    const schedule = await this.db.workflowSchedule.findUnique({ where: { id } });
    if (!schedule) throw new NotFoundException(`No schedule ${id}`);

    const now = new Date();
    const run = await this.workflows.run(schedule.workflowId, {
      trigger: 'SCHEDULE',
      payload: {
        firedAt: now.toISOString(),
        scheduledFor: now.toISOString(),
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        timezone: schedule.timezone,
      },
      priority: schedule.priority,
    });

    return { runId: run.runId };
  }

  /** Which workflows have an active schedule, for the list view's clock icon. */
  async summaryByWorkflow(): Promise<
    Map<string, { count: number; nextRunAt: Date | null; enabled: boolean }>
  > {
    const rows = await this.db.workflowSchedule.findMany({
      select: { workflowId: true, enabled: true, nextRunAt: true },
    });

    const summary = new Map<string, { count: number; nextRunAt: Date | null; enabled: boolean }>();
    for (const row of rows) {
      const current = summary.get(row.workflowId) ?? {
        count: 0,
        nextRunAt: null,
        enabled: false,
      };
      // The soonest *active* firing is what the card should show; a paused
      // schedule contributes to the count but not to the next run.
      const next =
        row.enabled && row.nextRunAt
          ? current.nextRunAt && current.nextRunAt < row.nextRunAt
            ? current.nextRunAt
            : row.nextRunAt
          : current.nextRunAt;

      summary.set(row.workflowId, {
        count: current.count + 1,
        nextRunAt: next,
        enabled: current.enabled || row.enabled,
      });
    }
    return summary;
  }
}

type ScheduleRow = {
  id: string;
  workflowId: string;
  name: string;
  nodeId: string | null;
  kind: ScheduleRule['kind'];
  runAt: Date | null;
  intervalMinutes: number | null;
  hour: number | null;
  minute: number | null;
  weekday: number | null;
  cronExpression: string | null;
  skipWeekdays: number[];
  rotationIndex: number | null;
  rotationSize: number | null;
  timezone: string;
  priority: number;
  catchUp: boolean;
  enabled: boolean;
  nextRunAt: Date | null;
  lastRunAt: Date | null;
  lastRunId: string | null;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
};

function toRule(source: {
  kind: ScheduleRule['kind'];
  runAt?: Date | string | null;
  intervalMinutes?: number | null;
  hour?: number | null;
  minute?: number | null;
  weekday?: number | null;
  cronExpression?: string | null;
  skipWeekdays?: readonly number[] | null;
  rotationIndex?: number | null;
  rotationSize?: number | null;
  timezone: string;
}): ScheduleRule {
  return {
    kind: source.kind,
    runAt: source.runAt ? new Date(source.runAt) : null,
    intervalMinutes: source.intervalMinutes ?? null,
    hour: source.hour ?? null,
    minute: source.minute ?? null,
    weekday: source.weekday ?? null,
    cronExpression: source.cronExpression ?? null,
    skipWeekdays: source.skipWeekdays ?? [],
    rotationIndex: source.rotationIndex ?? null,
    rotationSize: source.rotationSize ?? null,
    timezone: source.timezone,
  };
}

function existingAsInput(row: ScheduleRow) {
  return {
    kind: row.kind,
    runAt: row.runAt,
    intervalMinutes: row.intervalMinutes,
    hour: row.hour,
    minute: row.minute,
    weekday: row.weekday,
    cronExpression: row.cronExpression,
    skipWeekdays: row.skipWeekdays,
    rotationIndex: row.rotationIndex,
    rotationSize: row.rotationSize,
    timezone: row.timezone,
  };
}

function toDto(row: ScheduleRow): ScheduleDto {
  return {
    id: row.id,
    workflowId: row.workflowId,
    name: row.name,
    nodeId: row.nodeId,
    kind: row.kind,
    runAt: row.runAt?.toISOString() ?? null,
    intervalMinutes: row.intervalMinutes,
    hour: row.hour,
    minute: row.minute,
    weekday: row.weekday,
    cronExpression: row.cronExpression,
    skipWeekdays: row.skipWeekdays,
    rotationIndex: row.rotationIndex,
    rotationSize: row.rotationSize,
    timezone: row.timezone,
    priority: row.priority,
    catchUp: row.catchUp,
    enabled: row.enabled,
    // Computed on the server so the phrasing is identical everywhere it is
    // shown, and so the dashboard does not reimplement the vocabulary.
    description: describeSchedule(toRule(row)),
    nextRunAt: row.nextRunAt?.toISOString() ?? null,
    lastRunAt: row.lastRunAt?.toISOString() ?? null,
    lastRunId: row.lastRunId,
    lastError: row.lastError,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
