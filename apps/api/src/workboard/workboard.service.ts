import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@homelab/db';
import {
  CARD_TYPE_IDS,
  DEFAULT_LABELS,
  DEFAULT_STATUSES,
  FOCUS_LIMIT,
  attentionScore,
  buildReport,
  cardKey,
  dayKeyOf,
  isOverdue,
  mentionedUsers,
  positionBetween,
  suggestProjectKey,
  weeklyReview,
  type CardType,
  type Priority,
  type RelationKind,
  type Severity,
  type StatusCategory,
  type WbActivityDto,
  type WbBootstrapDto,
  type WbCardDetailDto,
  type WbCardDto,
  type WbMilestoneDto,
  type WbNotificationDto,
  type WbOverviewDto,
  type WbProjectDto,
  type WbSavedViewDto,
  type WbStatusDto,
  type WbTemplateDto,
  type WbUser,
  type WbWorkspaceDto,
  type bulkCardsSchema,
  type createCardSchema,
  type createProjectSchema,
  type createWorkspaceSchema,
  type labelInputSchema,
  type milestoneInputSchema,
  type savedViewInputSchema,
  type statusInputSchema,
  type templateInputSchema,
  type updateCardSchema,
  type updateChecklistSchema,
  type updateProjectSchema,
  type updateStatusSchema,
  type updateWorkspaceSchema,
  type CardFilter,
} from '@homelab/shared';
import type { z } from 'zod';
import { ArtifactsService } from '../artifacts/artifacts.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { LabSettingsService } from '../settings/lab-settings.service.js';

type Tx = Prisma.TransactionClient;

const CARD_INCLUDE = {
  project: { select: { key: true } },
  labels: { select: { id: true } },
  checklist: { select: { done: true } },
  _count: { select: { comments: true, attachments: true } },
} satisfies Prisma.WbCardInclude;

type CardRow = Prisma.WbCardGetPayload<{ include: typeof CARD_INCLUDE }>;

const iso = (value: Date | null | undefined) => (value ? value.toISOString() : null);
const toDate = (value: string | null | undefined) => (value === undefined ? undefined : value === null ? null : new Date(value));

function toCardDto(row: CardRow): WbCardDto {
  return {
    id: row.id,
    key: cardKey(row.project?.key, row.number),
    projectId: row.projectId,
    number: row.number,
    type: row.type as CardType,
    title: row.title,
    statusId: row.statusId,
    position: row.position,
    priority: row.priority as Priority,
    severity: (row.severity as Severity | null) ?? null,
    startDate: iso(row.startDate),
    dueDate: iso(row.dueDate),
    estimateMinutes: row.estimateMinutes,
    assigneeId: row.assigneeId,
    reporterId: row.reporterId,
    milestoneId: row.milestoneId,
    labelIds: row.labels.map((label) => label.id),
    checklist: { done: row.checklist.filter((item) => item.done).length, total: row.checklist.length },
    commentCount: row._count.comments,
    attachmentCount: row._count.attachments,
    completedAt: iso(row.completedAt),
    archivedAt: iso(row.archivedAt),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toActivityDto(row: { id: string; projectId: string | null; cardId: string | null; actorId: string; kind: string; data: unknown; createdAt: Date }): WbActivityDto {
  return {
    id: row.id,
    projectId: row.projectId,
    cardId: row.cardId,
    actorId: row.actorId,
    kind: row.kind,
    data: (row.data ?? {}) as Record<string, unknown>,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Workboard (docs/workboard.md). One shared board for everyone who can sign
 * in: user ids on rows say who did a thing, never who may see it. Every write
 * appends a `WbActivity` row; an assignment, comment or mention aimed at
 * someone else writes them a `WbNotification`.
 */
@Injectable()
export class WorkboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: LabSettingsService,
    private readonly artifacts: ArtifactsService,
  ) {}

  private get db() {
    return this.prisma.client;
  }

  /** "Today" for due dates — the lab's home place, else the research zone. */
  async today(): Promise<string> {
    const settings = await this.settings.get();
    const home = settings.places.places.find((place) => place.id === settings.places.homeId);
    const zone = home?.timezone ?? settings.ideas.timeZone ?? 'Asia/Kolkata';
    return dayKeyOf(new Date(), zone);
  }

  private async categoryLookup(): Promise<(statusId: string | null) => StatusCategory | undefined> {
    const statuses = await this.db.wbStatus.findMany({ select: { id: true, category: true } });
    const map = new Map(statuses.map((status) => [status.id, status.category as StatusCategory]));
    return (statusId) => (statusId ? map.get(statusId) : undefined);
  }

  private async log(tx: Tx | PrismaService['client'], actorId: string, kind: string, data: Record<string, unknown>, projectId?: string | null, cardId?: string | null) {
    await tx.wbActivity.create({ data: { actorId, kind, data: data as Prisma.InputJsonValue, projectId: projectId ?? null, cardId: cardId ?? null } });
  }

  private async notify(tx: Tx | PrismaService['client'], recipients: Iterable<string | null | undefined>, actorId: string, kind: string, text: string, cardId: string | null) {
    const unique = [...new Set([...recipients].filter((id): id is string => !!id && id !== actorId))];
    if (unique.length === 0) return;
    await tx.wbNotification.createMany({ data: unique.map((userId) => ({ userId, actorId, kind, text, cardId })) });
  }

  // ─── Bootstrap ─────────────────────────────────────────────────────────────

  async users(): Promise<WbUser[]> {
    const rows = await this.db.user.findMany({ select: { id: true, name: true, email: true, image: true }, orderBy: { name: 'asc' } });
    return rows.map((row) => ({ ...row, image: row.image ?? null }));
  }

  async bootstrap(userId: string): Promise<WbBootstrapDto> {
    if ((await this.db.wbWorkspace.count()) === 0) {
      await this.db.wbWorkspace.create({ data: { name: 'Personal', icon: 'user', createdById: userId } });
    }
    const [users, workspaces, templates, savedViews, favorites, unread] = await Promise.all([
      this.users(),
      this.workspaces(userId, false),
      this.templates(),
      this.savedViews(userId),
      this.db.wbFavorite.findMany({ where: { userId }, select: { kind: true, refId: true } }),
      this.db.wbNotification.count({ where: { userId, readAt: null } }),
    ]);
    const me = users.find((user) => user.id === userId) ?? { id: userId, name: 'You', email: '', image: null };
    return { me, users, workspaces, templates, savedViews, favorites, unreadNotifications: unread };
  }

  async workspaces(userId: string, includeArchived: boolean): Promise<WbWorkspaceDto[]> {
    const [rows, favorites, cards, today, categoryOf] = await Promise.all([
      this.db.wbWorkspace.findMany({
        where: includeArchived ? {} : { archivedAt: null },
        orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
        include: {
          projects: {
            where: includeArchived ? {} : { archivedAt: null },
            orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
            include: {
              statuses: { orderBy: { position: 'asc' } },
              labels: { orderBy: { name: 'asc' } },
              milestones: { orderBy: [{ dueDate: 'asc' }, { position: 'asc' }] },
              members: { select: { userId: true } },
            },
          },
        },
      }),
      this.db.wbFavorite.findMany({ where: { userId, kind: 'project' }, select: { refId: true } }),
      this.db.wbCard.findMany({
        where: { archivedAt: null, projectId: { not: null } },
        select: { projectId: true, statusId: true, dueDate: true, type: true, milestoneId: true, archivedAt: true },
      }),
      this.today(),
      this.categoryLookup(),
    ]);
    const favoriteIds = new Set(favorites.map((favorite) => favorite.refId));
    const counts = new Map<string, { total: number; done: number; open: number; overdue: number; bugs: number }>();
    const milestoneCounts = new Map<string, { total: number; done: number }>();
    for (const card of cards) {
      const category = categoryOf(card.statusId);
      const count = counts.get(card.projectId!) ?? { total: 0, done: 0, open: 0, overdue: 0, bugs: 0 };
      if (category !== 'cancelled') count.total += 1;
      if (category === 'done') count.done += 1;
      else if (category !== 'cancelled') {
        count.open += 1;
        if (card.type === 'BUG') count.bugs += 1;
      }
      if (isOverdue({ dueDate: iso(card.dueDate), statusId: card.statusId, archivedAt: null }, categoryOf, today)) count.overdue += 1;
      counts.set(card.projectId!, count);
      if (card.milestoneId && category !== 'cancelled') {
        const milestone = milestoneCounts.get(card.milestoneId) ?? { total: 0, done: 0 };
        milestone.total += 1;
        if (category === 'done') milestone.done += 1;
        milestoneCounts.set(card.milestoneId, milestone);
      }
    }
    return rows.map((workspace) => ({
      id: workspace.id,
      name: workspace.name,
      icon: workspace.icon,
      color: workspace.color,
      archivedAt: iso(workspace.archivedAt),
      projects: workspace.projects.map(
        (project): WbProjectDto => ({
          id: project.id,
          workspaceId: project.workspaceId,
          key: project.key,
          name: project.name,
          description: project.description,
          color: project.color,
          icon: project.icon,
          leadId: project.leadId,
          archivedAt: iso(project.archivedAt),
          createdAt: project.createdAt.toISOString(),
          favorite: favoriteIds.has(project.id),
          memberIds: project.members.map((member) => member.userId),
          statuses: project.statuses.map((status) => ({ id: status.id, name: status.name, color: status.color, category: status.category as StatusCategory, position: status.position })),
          labels: project.labels.map((label) => ({ id: label.id, name: label.name, color: label.color })),
          milestones: project.milestones.map(
            (milestone): WbMilestoneDto => ({
              id: milestone.id,
              projectId: milestone.projectId,
              name: milestone.name,
              description: milestone.description,
              startDate: iso(milestone.startDate),
              dueDate: iso(milestone.dueDate),
              doneAt: iso(milestone.doneAt),
              celebratedAt: iso(milestone.celebratedAt),
              ...(milestoneCounts.get(milestone.id) ?? { total: 0, done: 0 }),
            }),
          ),
          counts: counts.get(project.id) ?? { total: 0, done: 0, open: 0, overdue: 0, bugs: 0 },
        }),
      ),
    }));
  }

  // ─── Workspaces and projects ───────────────────────────────────────────────

  async createWorkspace(input: z.infer<typeof createWorkspaceSchema>, userId: string) {
    const last = await this.db.wbWorkspace.findFirst({ orderBy: { position: 'desc' }, select: { position: true } });
    return this.db.wbWorkspace.create({
      data: { name: input.name, icon: input.icon ?? 'folder', color: input.color ?? 'signal', position: (last?.position ?? 0) + 1024, createdById: userId },
    });
  }

  async updateWorkspace(id: string, input: z.infer<typeof updateWorkspaceSchema>) {
    const { archived, ...rest } = input;
    return this.db.wbWorkspace.update({
      where: { id },
      data: { ...rest, ...(archived === undefined ? {} : { archivedAt: archived ? new Date() : null }) },
    });
  }

  async deleteWorkspace(id: string) {
    const workspace = await this.db.wbWorkspace.findUnique({ where: { id }, include: { _count: { select: { projects: true } } } });
    if (!workspace) throw new NotFoundException('No such workspace');
    if (workspace._count.projects > 0 && !workspace.archivedAt) throw new ConflictException('Archive the workspace before deleting it — it still has projects.');
    await this.db.wbWorkspace.delete({ where: { id } });
    return { deleted: true };
  }

  async createProject(input: z.infer<typeof createProjectSchema>, userId: string) {
    const taken = (await this.db.wbProject.findMany({ select: { key: true } })).map((project) => project.key);
    const key = input.key ?? suggestProjectKey(input.name, taken);
    if (taken.includes(key)) throw new ConflictException(`The key ${key} is already used by another project.`);
    const last = await this.db.wbProject.findFirst({ where: { workspaceId: input.workspaceId }, orderBy: { position: 'desc' }, select: { position: true } });
    const project = await this.db.$transaction(async (tx) => {
      const created = await tx.wbProject.create({
        data: {
          workspaceId: input.workspaceId,
          key,
          name: input.name,
          description: input.description ?? null,
          color: input.color ?? 'signal',
          icon: input.icon ?? 'folder-kanban',
          position: (last?.position ?? 0) + 1024,
          leadId: userId,
          createdById: userId,
          statuses: { create: DEFAULT_STATUSES.map((status, index) => ({ name: status.name, color: status.tone, category: status.category, position: (index + 1) * 1024 })) },
          labels: { create: DEFAULT_LABELS.map((label) => ({ name: label.name, color: label.tone })) },
          members: { create: { userId, role: 'lead' } },
        },
      });
      await this.log(tx, userId, 'project.created', { name: created.name, key }, created.id);
      return created;
    });
    return project;
  }

  async updateProject(id: string, input: z.infer<typeof updateProjectSchema>, userId: string) {
    const { archived, memberIds, ...rest } = input;
    return this.db.$transaction(async (tx) => {
      const project = await tx.wbProject.update({
        where: { id },
        data: { ...rest, ...(archived === undefined ? {} : { archivedAt: archived ? new Date() : null }) },
      });
      if (memberIds) {
        await tx.wbProjectMember.deleteMany({ where: { projectId: id, userId: { notIn: memberIds } } });
        for (const memberId of memberIds) {
          await tx.wbProjectMember.upsert({ where: { projectId_userId: { projectId: id, userId: memberId } }, create: { projectId: id, userId: memberId }, update: {} });
        }
      }
      if (archived !== undefined) await this.log(tx, userId, archived ? 'project.archived' : 'project.restored', { name: project.name }, id);
      return project;
    });
  }

  async deleteProject(id: string) {
    const project = await this.db.wbProject.findUnique({ where: { id } });
    if (!project) throw new NotFoundException('No such project');
    if (!project.archivedAt) throw new ConflictException('Archive the project before deleting it for good.');
    await this.db.wbProject.delete({ where: { id } });
    return { deleted: true };
  }

  // ─── Statuses, labels, milestones ──────────────────────────────────────────

  async createStatus(projectId: string, input: z.infer<typeof statusInputSchema>): Promise<WbStatusDto> {
    const last = await this.db.wbStatus.findFirst({ where: { projectId }, orderBy: { position: 'desc' }, select: { position: true } });
    const status = await this.db.wbStatus.create({ data: { projectId, ...input, position: (last?.position ?? 0) + 1024 } });
    return { id: status.id, name: status.name, color: status.color, category: status.category as StatusCategory, position: status.position };
  }

  async updateStatus(id: string, input: z.infer<typeof updateStatusSchema>) {
    return this.db.wbStatus.update({ where: { id }, data: input });
  }

  /** A status with cards hands them to another first — a card is never left without a column. */
  async deleteStatus(id: string, moveTo: string) {
    const status = await this.db.wbStatus.findUnique({ where: { id } });
    if (!status) throw new NotFoundException('No such status');
    const target = await this.db.wbStatus.findUnique({ where: { id: moveTo } });
    if (!target || target.projectId !== status.projectId || target.id === id) throw new BadRequestException('Move the cards to another status of the same project.');
    await this.db.$transaction([
      this.db.wbCard.updateMany({ where: { statusId: id }, data: { statusId: moveTo } }),
      this.db.wbStatus.delete({ where: { id } }),
    ]);
    return { deleted: true };
  }

  async createLabel(projectId: string, input: z.infer<typeof labelInputSchema>) {
    return this.db.wbLabel.create({ data: { projectId, ...input } });
  }

  async updateLabel(id: string, input: Partial<z.infer<typeof labelInputSchema>>) {
    return this.db.wbLabel.update({ where: { id }, data: input });
  }

  async deleteLabel(id: string) {
    await this.db.wbLabel.delete({ where: { id } });
    return { deleted: true };
  }

  async createMilestone(projectId: string, input: z.infer<typeof milestoneInputSchema>, userId: string) {
    const milestone = await this.db.wbMilestone.create({
      data: {
        projectId,
        name: input.name,
        description: input.description ?? null,
        startDate: toDate(input.startDate) ?? null,
        dueDate: toDate(input.dueDate) ?? null,
        doneAt: input.done ? new Date() : null,
      },
    });
    await this.log(this.db, userId, 'milestone.created', { name: milestone.name }, projectId);
    return milestone;
  }

  async updateMilestone(id: string, input: Partial<z.infer<typeof milestoneInputSchema>> & { celebrated?: boolean }, userId: string) {
    const { done, celebrated, startDate, dueDate, ...rest } = input;
    const milestone = await this.db.wbMilestone.update({
      where: { id },
      data: {
        ...rest,
        ...(startDate === undefined ? {} : { startDate: toDate(startDate) }),
        ...(dueDate === undefined ? {} : { dueDate: toDate(dueDate) }),
        ...(done === undefined ? {} : { doneAt: done ? new Date() : null }),
        ...(celebrated ? { celebratedAt: new Date() } : {}),
      },
    });
    if (done) await this.log(this.db, userId, 'milestone.done', { name: milestone.name }, milestone.projectId);
    return milestone;
  }

  async deleteMilestone(id: string) {
    await this.db.wbMilestone.delete({ where: { id } });
    return { deleted: true };
  }

  // ─── Cards ─────────────────────────────────────────────────────────────────

  async listCards(query: { projectId?: string; inbox?: boolean; archived?: boolean; assigneeId?: string; from?: string; to?: string }): Promise<WbCardDto[]> {
    const where: Prisma.WbCardWhereInput = {
      archivedAt: query.archived ? { not: null } : null,
      ...(query.inbox ? { projectId: null } : query.projectId ? { projectId: query.projectId } : {}),
      ...(query.assigneeId ? { assigneeId: query.assigneeId } : {}),
      ...(query.from && query.to
        ? {
            OR: [
              { dueDate: { gte: new Date(query.from), lte: new Date(query.to) } },
              { startDate: { gte: new Date(query.from), lte: new Date(query.to) } },
            ],
          }
        : {}),
    };
    const rows = await this.db.wbCard.findMany({ where, include: CARD_INCLUDE, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }], take: 5000 });
    return rows.map(toCardDto);
  }

  /** By id or by key (`NOVA-12`); also records the view for Recently Viewed. */
  async getCard(idOrKey: string, userId: string): Promise<WbCardDetailDto> {
    const match = /^([A-Z][A-Z0-9]{1,9})-(\d+)$/.exec(idOrKey.toUpperCase());
    const where: Prisma.WbCardWhereInput = match ? { project: { key: match[1] }, number: Number(match[2]) } : { id: idOrKey };
    const row = await this.db.wbCard.findFirst({
      where,
      include: {
        ...CARD_INCLUDE,
        checklist: { orderBy: { position: 'asc' } },
        comments: { orderBy: { createdAt: 'asc' } },
        attachments: { orderBy: { createdAt: 'asc' } },
        relationsFrom: { include: { to: { include: { project: { select: { key: true } } } } } },
        relationsTo: { include: { from: { include: { project: { select: { key: true } } } } } },
        timeEntries: { orderBy: { at: 'desc' } },
      },
    });
    if (!row) throw new NotFoundException('No such card');
    const activity = await this.db.wbActivity.findMany({ where: { cardId: row.id }, orderBy: { createdAt: 'desc' }, take: 100 });
    await this.db.wbRecentView.upsert({
      where: { userId_cardId: { userId, cardId: row.id } },
      create: { userId, cardId: row.id },
      update: { viewedAt: new Date() },
    });
    const brief = (card: { id: string; number: number | null; title: string; type: string; statusId: string | null; projectId: string | null; project: { key: string } | null }) => ({
      id: card.id,
      key: cardKey(card.project?.key, card.number),
      title: card.title,
      type: card.type as CardType,
      statusId: card.statusId,
      projectId: card.projectId,
    });
    return {
      ...toCardDto(row),
      description: row.description,
      fields: (row.fields ?? {}) as Record<string, unknown>,
      checklistItems: row.checklist.map((item) => ({ id: item.id, text: item.text, done: item.done, position: item.position })),
      comments: row.comments.map((comment) => ({ id: comment.id, authorId: comment.authorId, body: comment.body, createdAt: comment.createdAt.toISOString(), updatedAt: comment.updatedAt.toISOString() })),
      attachments: row.attachments.map((attachment) => ({
        id: attachment.id,
        artifactId: attachment.artifactId,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        createdById: attachment.createdById,
        createdAt: attachment.createdAt.toISOString(),
      })),
      relations: [
        ...row.relationsFrom.map((relation) => ({ id: relation.id, kind: relation.kind as RelationKind, direction: 'out' as const, card: brief(relation.to) })),
        ...row.relationsTo.map((relation) => ({ id: relation.id, kind: relation.kind as RelationKind, direction: 'in' as const, card: brief(relation.from) })),
      ],
      activity: activity.map(toActivityDto),
      timeEntries: row.timeEntries.map((entry) => ({ id: entry.id, userId: entry.userId, minutes: entry.minutes, note: entry.note, at: entry.at.toISOString() })),
      timeSpentMinutes: row.timeEntries.reduce((sum, entry) => sum + entry.minutes, 0),
    };
  }

  private async cardDto(id: string): Promise<WbCardDto> {
    const row = await this.db.wbCard.findUniqueOrThrow({ where: { id }, include: CARD_INCLUDE });
    return toCardDto(row);
  }

  private async firstStatus(tx: Tx, projectId: string) {
    const status = await tx.wbStatus.findFirst({ where: { projectId }, orderBy: { position: 'asc' } });
    if (!status) throw new BadRequestException('That project has no statuses.');
    return status;
  }

  private async topPosition(tx: Tx, where: Prisma.WbCardWhereInput) {
    const first = await tx.wbCard.findFirst({ where, orderBy: { position: 'asc' }, select: { position: true } });
    return positionBetween(null, first?.position ?? null);
  }

  private async takeNumber(tx: Tx, projectId: string): Promise<number> {
    const project = await tx.wbProject.update({ where: { id: projectId }, data: { nextNumber: { increment: 1 } }, select: { nextNumber: true } });
    return project.nextNumber - 1;
  }

  async createCard(input: z.infer<typeof createCardSchema>, userId: string): Promise<WbCardDto> {
    const template = input.templateId ? await this.db.wbTemplate.findUnique({ where: { id: input.templateId } }) : null;
    const id = await this.db.$transaction(async (tx) => {
      const projectId = input.projectId ?? null;
      let statusId: string | null = null;
      let number: number | null = null;
      if (projectId) {
        statusId = input.statusId ?? (await this.firstStatus(tx, projectId)).id;
        number = await this.takeNumber(tx, projectId);
      }
      const position = await this.topPosition(tx, projectId ? { projectId, statusId } : { projectId: null });
      const checklist = input.checklist ?? template?.checklist ?? [];
      const card = await tx.wbCard.create({
        data: {
          projectId,
          number,
          statusId,
          position,
          type: input.type ?? (template?.type as CardType | undefined) ?? 'TASK',
          title: input.title,
          description: input.description ?? template?.description ?? '',
          priority: input.priority ?? 'none',
          severity: input.severity ?? null,
          startDate: toDate(input.startDate) ?? null,
          dueDate: toDate(input.dueDate) ?? null,
          estimateMinutes: input.estimateMinutes ?? null,
          assigneeId: input.assigneeId ?? null,
          milestoneId: input.milestoneId ?? null,
          reporterId: userId,
          fields: (input.fields ?? (template?.fields as Record<string, unknown> | undefined) ?? {}) as Prisma.InputJsonValue,
          labels: input.labelIds?.length ? { connect: input.labelIds.map((labelId) => ({ id: labelId })) } : undefined,
          checklist: checklist.length ? { create: checklist.map((text, index) => ({ text, position: (index + 1) * 1024 })) } : undefined,
        },
      });
      await this.log(tx, userId, 'card.created', { title: card.title, type: card.type }, projectId, card.id);
      if (card.assigneeId) await this.notify(tx, [card.assigneeId], userId, 'assigned', `assigned you “${card.title}”`, card.id);
      return card.id;
    });
    return this.cardDto(id);
  }

  async updateCard(id: string, input: z.infer<typeof updateCardSchema>, userId: string): Promise<WbCardDto> {
    const before = await this.db.wbCard.findUnique({ where: { id }, include: { status: true } });
    if (!before) throw new NotFoundException('No such card');
    await this.db.$transaction(async (tx) => {
      const { labelIds, archived, startDate, dueDate, fields, projectId, statusId, ...rest } = input;
      const data: Prisma.WbCardUncheckedUpdateInput = { ...rest };
      if (startDate !== undefined) data.startDate = toDate(startDate);
      if (dueDate !== undefined) data.dueDate = toDate(dueDate);
      if (fields !== undefined) data.fields = fields as Prisma.InputJsonValue;
      if (archived !== undefined) data.archivedAt = archived ? new Date() : null;

      // Moving between projects (or out of the Inbox) renumbers the card and
      // starts it in the new project's first column; its labels belong to the
      // old project and go.
      if (projectId !== undefined && projectId !== before.projectId) {
        if (projectId) {
          const first = await this.firstStatus(tx, projectId);
          data.projectId = projectId;
          data.number = await this.takeNumber(tx, projectId);
          data.statusId = statusId ?? first.id;
          data.milestoneId = null;
          data.position = await this.topPosition(tx, { projectId, statusId: data.statusId as string });
        } else {
          Object.assign(data, { projectId: null, number: null, statusId: null, milestoneId: null });
        }
        await tx.wbCard.update({ where: { id }, data: { labels: { set: [] } } });
        await this.log(tx, userId, 'card.moved_project', { title: before.title }, projectId ?? before.projectId, id);
      } else if (statusId !== undefined && statusId !== before.statusId) {
        data.statusId = statusId;
      }

      if (data.statusId !== undefined && data.statusId !== before.statusId) {
        const next = data.statusId ? await tx.wbStatus.findUnique({ where: { id: data.statusId as string } }) : null;
        data.completedAt = next?.category === 'done' ? new Date() : null;
        await this.log(tx, userId, 'card.status', { from: before.status?.name ?? null, to: next?.name ?? null, title: before.title }, before.projectId, id);
      }
      if (labelIds !== undefined) data.labels = { set: labelIds.map((labelId) => ({ id: labelId })) };
      await tx.wbCard.update({ where: { id }, data });

      if (rest.assigneeId !== undefined && rest.assigneeId !== before.assigneeId) {
        await this.log(tx, userId, 'card.assigned', { to: rest.assigneeId, title: before.title }, before.projectId, id);
        await this.notify(tx, [rest.assigneeId], userId, 'assigned', `assigned you “${input.title ?? before.title}”`, id);
      }
      if (archived !== undefined) await this.log(tx, userId, archived ? 'card.archived' : 'card.restored', { title: before.title }, before.projectId, id);
      const changed = Object.keys(rest).filter((key) => key !== 'assigneeId');
      if (changed.length || fields !== undefined || dueDate !== undefined || startDate !== undefined) {
        await this.log(tx, userId, 'card.updated', { fields: [...changed, ...(fields ? ['fields'] : []), ...(dueDate !== undefined ? ['dueDate'] : []), ...(startDate !== undefined ? ['startDate'] : [])], title: input.title ?? before.title }, before.projectId, id);
      }
    });
    return this.cardDto(id);
  }

  async moveCard(id: string, statusId: string, position: number, userId: string): Promise<WbCardDto> {
    const card = await this.db.wbCard.findUnique({ where: { id }, select: { statusId: true, projectId: true } });
    if (!card) throw new NotFoundException('No such card');
    if (card.statusId === statusId) {
      await this.db.wbCard.update({ where: { id }, data: { position } });
      return this.cardDto(id);
    }
    await this.updateCard(id, { statusId }, userId);
    await this.db.wbCard.update({ where: { id }, data: { position } });
    return this.cardDto(id);
  }

  async bulk(input: z.infer<typeof bulkCardsSchema>, userId: string) {
    const { ids, patch } = input;
    for (const id of ids) {
      const { addLabelId, ...rest } = patch;
      await this.updateCard(id, rest, userId);
      if (addLabelId) await this.db.wbCard.update({ where: { id }, data: { labels: { connect: { id: addLabelId } } } });
    }
    return { updated: ids.length };
  }

  /** An idea becomes a feature or task; the idea stays, linked to what it became. */
  async convert(id: string, to: 'FEATURE' | 'TASK', projectId: string | undefined, userId: string): Promise<WbCardDto> {
    const idea = await this.db.wbCard.findUnique({ where: { id } });
    if (!idea) throw new NotFoundException('No such card');
    const target = projectId ?? idea.projectId;
    if (!target) throw new BadRequestException('Choose a project for the new card.');
    const fields = (idea.fields ?? {}) as Record<string, unknown>;
    const created = await this.createCard(
      {
        projectId: target,
        type: to,
        title: idea.title,
        description: idea.description,
        priority: idea.priority as Priority,
        fields: to === 'FEATURE' ? { problem: fields['inspiration'] ?? '', benefits: fields['benefits'] ?? '' } : {},
      },
      userId,
    );
    await this.db.wbRelation.create({ data: { fromId: created.id, toId: idea.id, kind: 'converted_from' } });
    await this.log(this.db, userId, 'card.converted', { from: idea.title, to }, target, idea.id);
    return created;
  }

  async deleteCard(id: string) {
    const card = await this.db.wbCard.findUnique({ where: { id } });
    if (!card) throw new NotFoundException('No such card');
    if (!card.archivedAt) throw new ConflictException('Archive the card before deleting it for good.');
    await this.db.$transaction([
      this.db.wbFocus.deleteMany({ where: { cardId: id } }),
      this.db.wbRecentView.deleteMany({ where: { cardId: id } }),
      this.db.wbCard.delete({ where: { id } }),
    ]);
    return { deleted: true };
  }

  // ─── Card parts ────────────────────────────────────────────────────────────

  async addChecklistItem(cardId: string, text: string, userId: string) {
    const last = await this.db.wbChecklistItem.findFirst({ where: { cardId }, orderBy: { position: 'desc' }, select: { position: true } });
    const item = await this.db.wbChecklistItem.create({ data: { cardId, text, position: (last?.position ?? 0) + 1024 } });
    await this.touch(cardId, userId, 'checklist.added', { text });
    return item;
  }

  async updateChecklistItem(id: string, input: z.infer<typeof updateChecklistSchema>, userId: string) {
    const item = await this.db.wbChecklistItem.update({ where: { id }, data: input });
    if (input.done !== undefined) await this.touch(item.cardId, userId, input.done ? 'checklist.checked' : 'checklist.unchecked', { text: item.text });
    return item;
  }

  async deleteChecklistItem(id: string) {
    await this.db.wbChecklistItem.delete({ where: { id } });
    return { deleted: true };
  }

  private async touch(cardId: string, userId: string, kind: string, data: Record<string, unknown>) {
    const card = await this.db.wbCard.update({ where: { id: cardId }, data: { updatedAt: new Date() }, select: { projectId: true } });
    await this.log(this.db, userId, kind, data, card.projectId, cardId);
  }

  async addComment(cardId: string, body: string, userId: string) {
    const card = await this.db.wbCard.findUnique({ where: { id: cardId }, select: { title: true, assigneeId: true, reporterId: true, projectId: true } });
    if (!card) throw new NotFoundException('No such card');
    const users = await this.users();
    const mentioned = mentionedUsers(body, users);
    const comment = await this.db.$transaction(async (tx) => {
      const created = await tx.wbComment.create({ data: { cardId, authorId: userId, body } });
      await this.log(tx, userId, 'card.commented', { title: card.title, excerpt: body.slice(0, 140) }, card.projectId, cardId);
      await this.notify(tx, mentioned, userId, 'mentioned', `mentioned you on “${card.title}”`, cardId);
      await this.notify(
        tx,
        [card.assigneeId, card.reporterId].filter((id) => id && !mentioned.includes(id)),
        userId,
        'commented',
        `commented on “${card.title}”`,
        cardId,
      );
      return created;
    });
    return { id: comment.id, authorId: comment.authorId, body: comment.body, createdAt: comment.createdAt.toISOString(), updatedAt: comment.updatedAt.toISOString() };
  }

  async updateComment(id: string, body: string, userId: string) {
    const comment = await this.db.wbComment.findUnique({ where: { id } });
    if (!comment) throw new NotFoundException('No such comment');
    if (comment.authorId !== userId) throw new ForbiddenException('Only the author can edit a comment.');
    return this.db.wbComment.update({ where: { id }, data: { body } });
  }

  async deleteComment(id: string, userId: string) {
    const comment = await this.db.wbComment.findUnique({ where: { id } });
    if (!comment) throw new NotFoundException('No such comment');
    if (comment.authorId !== userId) throw new ForbiddenException('Only the author can delete a comment.');
    await this.db.wbComment.delete({ where: { id } });
    return { deleted: true };
  }

  /** An uploaded file joins the card and is kept, so no retention sweep takes it. */
  async addAttachment(cardId: string, artifactId: string, user: { id: string; email: string }) {
    const artifact = await this.db.artifact.findUnique({ where: { id: artifactId } });
    if (!artifact) throw new NotFoundException('No such file');
    await this.artifacts.keep([artifactId], true, user.email);
    const attachment = await this.db.wbAttachment.create({
      data: { cardId, artifactId, name: artifact.filename, mimeType: artifact.mimeType, sizeBytes: Number(artifact.bytes), createdById: user.id },
    });
    await this.touch(cardId, user.id, 'attachment.added', { name: artifact.filename });
    return attachment;
  }

  async deleteAttachment(id: string) {
    await this.db.wbAttachment.delete({ where: { id } });
    return { deleted: true };
  }

  async addRelation(fromId: string, toId: string, kind: RelationKind, userId: string) {
    if (fromId === toId) throw new BadRequestException('A card cannot relate to itself.');
    const relation = await this.db.wbRelation.upsert({
      where: { fromId_toId_kind: { fromId, toId, kind } },
      create: { fromId, toId, kind },
      update: {},
    });
    await this.touch(fromId, userId, 'relation.added', { kind, toId });
    return relation;
  }

  async deleteRelation(id: string) {
    await this.db.wbRelation.delete({ where: { id } });
    return { deleted: true };
  }

  async addTimeEntry(cardId: string, minutes: number, note: string | undefined, userId: string) {
    const entry = await this.db.wbTimeEntry.create({ data: { cardId, userId, minutes, note: note ?? null } });
    await this.touch(cardId, userId, 'time.logged', { minutes });
    return entry;
  }

  async deleteTimeEntry(id: string) {
    await this.db.wbTimeEntry.delete({ where: { id } });
    return { deleted: true };
  }

  // ─── Templates, views, favorites, focus ────────────────────────────────────

  async templates(): Promise<WbTemplateDto[]> {
    const rows = await this.db.wbTemplate.findMany({ orderBy: { name: 'asc' } });
    return rows.map((row) => ({
      id: row.id,
      projectId: row.projectId,
      type: row.type as CardType,
      name: row.name,
      title: row.title,
      description: row.description,
      fields: (row.fields ?? {}) as Record<string, unknown>,
      checklist: row.checklist,
    }));
  }

  async createTemplate(input: z.infer<typeof templateInputSchema>) {
    return this.db.wbTemplate.create({
      data: {
        projectId: input.projectId ?? null,
        type: input.type,
        name: input.name,
        title: input.title ?? '',
        description: input.description ?? '',
        fields: (input.fields ?? {}) as Prisma.InputJsonValue,
        checklist: input.checklist ?? [],
      },
    });
  }

  async deleteTemplate(id: string) {
    await this.db.wbTemplate.delete({ where: { id } });
    return { deleted: true };
  }

  async savedViews(userId: string): Promise<WbSavedViewDto[]> {
    const [rows, favorites] = await Promise.all([
      this.db.wbSavedView.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } }),
      this.db.wbFavorite.findMany({ where: { userId, kind: 'view' }, select: { refId: true } }),
    ]);
    const favoriteIds = new Set(favorites.map((favorite) => favorite.refId));
    return rows.map((row) => ({
      id: row.id,
      projectId: row.projectId,
      name: row.name,
      view: row.view as WbSavedViewDto['view'],
      filters: (row.filters ?? {}) as CardFilter,
      favorite: favoriteIds.has(row.id),
    }));
  }

  async createSavedView(input: z.infer<typeof savedViewInputSchema>, userId: string) {
    return this.db.wbSavedView.create({
      data: { userId, projectId: input.projectId ?? null, name: input.name, view: input.view, filters: input.filters as Prisma.InputJsonValue },
    });
  }

  async deleteSavedView(id: string, userId: string) {
    await this.db.wbSavedView.deleteMany({ where: { id, userId } });
    return { deleted: true };
  }

  async toggleFavorite(userId: string, kind: string, refId: string) {
    const existing = await this.db.wbFavorite.findUnique({ where: { userId_kind_refId: { userId, kind, refId } } });
    if (existing) {
      await this.db.wbFavorite.delete({ where: { id: existing.id } });
      return { favorite: false };
    }
    await this.db.wbFavorite.create({ data: { userId, kind, refId } });
    return { favorite: true };
  }

  async focus(userId: string): Promise<WbCardDto[]> {
    const today = await this.today();
    const rows = await this.db.wbFocus.findMany({ where: { userId, date: today }, orderBy: { position: 'asc' } });
    if (rows.length === 0) return [];
    const cards = await this.db.wbCard.findMany({ where: { id: { in: rows.map((row) => row.cardId) } }, include: CARD_INCLUDE });
    const byId = new Map(cards.map((card) => [card.id, toCardDto(card)]));
    return rows.map((row) => byId.get(row.cardId)).filter((card): card is WbCardDto => !!card);
  }

  async addFocus(userId: string, cardId: string) {
    const today = await this.today();
    const count = await this.db.wbFocus.count({ where: { userId, date: today } });
    if (count >= FOCUS_LIMIT) throw new ConflictException(`Daily Focus holds ${FOCUS_LIMIT} cards — take one off first.`);
    await this.db.wbFocus.upsert({ where: { userId_cardId_date: { userId, cardId, date: today } }, create: { userId, cardId, date: today, position: count }, update: {} });
    return this.focus(userId);
  }

  async removeFocus(userId: string, cardId: string) {
    const today = await this.today();
    await this.db.wbFocus.deleteMany({ where: { userId, cardId, date: today } });
    return this.focus(userId);
  }

  // ─── Pages ─────────────────────────────────────────────────────────────────

  async overview(userId: string): Promise<WbOverviewDto> {
    const [cards, today, categoryOf, focus, recentRows, activity, inboxCount] = await Promise.all([
      this.listCards({}),
      this.today(),
      this.categoryLookup(),
      this.focus(userId),
      this.db.wbRecentView.findMany({ where: { userId }, orderBy: { viewedAt: 'desc' }, take: 8 }),
      this.activity({ limit: 25 }),
      this.db.wbCard.count({ where: { projectId: null, archivedAt: null } }),
    ]);
    const projectCards = cards.filter((card) => card.projectId);
    const open = projectCards.filter((card) => {
      const category = categoryOf(card.statusId);
      return category !== 'done' && category !== 'cancelled';
    });
    const byId = new Map(cards.map((card) => [card.id, card]));
    const progress = new Map<string, { done: number; total: number }>();
    for (const card of projectCards) {
      const category = categoryOf(card.statusId);
      if (category === 'cancelled') continue;
      const entry = progress.get(card.projectId!) ?? { done: 0, total: 0 };
      entry.total += 1;
      if (category === 'done') entry.done += 1;
      progress.set(card.projectId!, entry);
    }
    return {
      attention: open
        .map((card) => ({ card, score: attentionScore(card, categoryOf, today) + (card.assigneeId === userId ? 25 : 0) }))
        .filter((entry) => entry.score >= 40)
        .sort((a, b) => b.score - a.score)
        .slice(0, 8)
        .map((entry) => entry.card),
      recent: [...cards].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, 8),
      upcoming: open
        .filter((card) => card.dueDate && card.dueDate.slice(0, 10) >= today)
        .sort((a, b) => (a.dueDate! < b.dueDate! ? -1 : 1))
        .slice(0, 8),
      importantBugs: open
        .filter((card) => card.type === 'BUG')
        .sort((a, b) => attentionScore(b, categoryOf, today) - attentionScore(a, categoryOf, today))
        .slice(0, 6),
      focus,
      recentlyViewed: recentRows.map((row) => byId.get(row.cardId)).filter((card): card is WbCardDto => !!card),
      activity,
      inboxCount,
      progress: [...progress].map(([projectId, value]) => ({ projectId, ...value })),
    };
  }

  async activity(query: { projectId?: string; limit?: number }): Promise<WbActivityDto[]> {
    const rows = await this.db.wbActivity.findMany({
      where: query.projectId ? { projectId: query.projectId } : {},
      orderBy: { createdAt: 'desc' },
      take: Math.min(query.limit ?? 50, 200),
    });
    const cardIds = [...new Set(rows.map((row) => row.cardId).filter((id): id is string => !!id))];
    const cards = await this.db.wbCard.findMany({ where: { id: { in: cardIds } }, include: { project: { select: { key: true } } } });
    const byId = new Map(cards.map((card) => [card.id, { id: card.id, key: cardKey(card.project?.key, card.number), title: card.title, type: card.type as CardType }]));
    return rows.map((row) => ({ ...toActivityDto(row), card: row.cardId ? (byId.get(row.cardId) ?? null) : null }));
  }

  async weeklyReview(projectId?: string) {
    const [cards, today, categoryOf] = await Promise.all([this.listCards({ projectId }), this.today(), this.categoryLookup()]);
    return weeklyReview(cards, categoryOf, today);
  }

  async report(projectId: string | undefined, days: number) {
    const [cards, today, categoryOf] = await Promise.all([this.listCards({ projectId }), this.today(), this.categoryLookup()]);
    const since = new Date(Date.now() - days * 86_400_000);
    const entries = await this.db.wbTimeEntry.findMany({
      where: { at: { gte: since }, ...(projectId ? { card: { projectId } } : {}) },
      select: { minutes: true, at: true },
    });
    return buildReport(cards, categoryOf, today, days, entries.map((entry) => ({ minutes: entry.minutes, at: entry.at.toISOString() })));
  }

  async timeline(projectId?: string) {
    const [cards, milestones, relations] = await Promise.all([
      this.listCards({ projectId }),
      this.db.wbMilestone.findMany({ where: projectId ? { projectId } : { project: { archivedAt: null } }, orderBy: { dueDate: 'asc' } }),
      this.db.wbRelation.findMany({ where: { kind: 'blocks', ...(projectId ? { from: { projectId } } : {}) }, select: { id: true, fromId: true, toId: true } }),
    ]);
    return {
      cards: cards.filter((card) => card.projectId && (card.startDate || card.dueDate)),
      milestones: milestones.map((milestone) => ({
        id: milestone.id,
        projectId: milestone.projectId,
        name: milestone.name,
        startDate: iso(milestone.startDate),
        dueDate: iso(milestone.dueDate),
        doneAt: iso(milestone.doneAt),
      })),
      dependencies: relations,
    };
  }

  async search(q: string) {
    const term = q.trim();
    if (!term) return { cards: [], projects: [] };
    const keyMatch = /^([A-Za-z][A-Za-z0-9]{1,9})-(\d+)$/.exec(term);
    const [cards, projects] = await Promise.all([
      this.db.wbCard.findMany({
        where: keyMatch
          ? { project: { key: keyMatch[1]!.toUpperCase() }, number: Number(keyMatch[2]) }
          : { OR: [{ title: { contains: term, mode: 'insensitive' } }, { description: { contains: term, mode: 'insensitive' } }] },
        include: CARD_INCLUDE,
        orderBy: { updatedAt: 'desc' },
        take: 30,
      }),
      this.db.wbProject.findMany({
        where: { OR: [{ name: { contains: term, mode: 'insensitive' } }, { key: { contains: term.toUpperCase() } }] },
        select: { id: true, key: true, name: true, icon: true, color: true, archivedAt: true },
        take: 10,
      }),
    ]);
    return { cards: cards.map(toCardDto), projects: projects.map((project) => ({ ...project, archivedAt: iso(project.archivedAt) })) };
  }

  async notifications(userId: string): Promise<WbNotificationDto[]> {
    const rows = await this.db.wbNotification.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 100 });
    const cardIds = [...new Set(rows.map((row) => row.cardId).filter((id): id is string => !!id))];
    const cards = await this.db.wbCard.findMany({ where: { id: { in: cardIds } }, select: { id: true, number: true, project: { select: { key: true } } } });
    const keys = new Map(cards.map((card) => [card.id, cardKey(card.project?.key, card.number)]));
    return rows.map((row) => ({
      id: row.id,
      actorId: row.actorId,
      cardId: row.cardId,
      cardKey: row.cardId ? (keys.get(row.cardId) ?? null) : null,
      kind: row.kind,
      text: row.text,
      readAt: iso(row.readAt),
      createdAt: row.createdAt.toISOString(),
    }));
  }

  async markNotificationsRead(userId: string, ids?: string[]) {
    const result = await this.db.wbNotification.updateMany({ where: { userId, readAt: null, ...(ids?.length ? { id: { in: ids } } : {}) }, data: { readAt: new Date() } });
    return { updated: result.count };
  }

  async archived(userId: string) {
    const [cards, workspaces] = await Promise.all([this.listCards({ archived: true }), this.workspaces(userId, true)]);
    return {
      cards,
      projects: workspaces.flatMap((workspace) => workspace.projects.filter((project) => project.archivedAt)),
      workspaces: workspaces.filter((workspace) => workspace.archivedAt).map(({ projects: _projects, ...workspace }) => workspace),
    };
  }

  /** Every card type the board knows, for the API's own validation of a query. */
  static readonly CARD_TYPES = CARD_TYPE_IDS;
}
