import { z } from 'zod';
import { zonedPartsAt } from './timezone.js';

/**
 * Workboard — the lab's project board (docs/workboard.md). Shared by everyone
 * who can sign in: a card one person files, everyone sees. The pure parts
 * live here so the API and the dashboard agree on them and so they have
 * tests, which the dashboard has nowhere to put.
 *
 * Colours are theme-token names (`state-running`, `category-ai`), never hex —
 * a literal colour opts out of every theme (docs/appearance.md).
 */

// ─── Vocabulary ──────────────────────────────────────────────────────────────

export const CARD_TYPE_IDS = ['TASK', 'BUG', 'FEATURE', 'IDEA', 'RESEARCH'] as const;
export type CardType = (typeof CARD_TYPE_IDS)[number];

export const STATUS_CATEGORIES = ['todo', 'active', 'blocked', 'done', 'cancelled'] as const;
export type StatusCategory = (typeof STATUS_CATEGORIES)[number];

export const PRIORITIES = ['none', 'low', 'medium', 'high', 'urgent'] as const;
export type Priority = (typeof PRIORITIES)[number];
export const PRIORITY_LABEL: Record<Priority, string> = { none: 'No priority', low: 'Low', medium: 'Medium', high: 'High', urgent: 'Urgent' };
export const PRIORITY_TONE: Record<Priority, string> = {
  none: 'text-faint',
  low: 'state-queued',
  medium: 'state-running',
  high: 'state-cancelled',
  urgent: 'state-failed',
};

export const SEVERITIES = ['minor', 'major', 'critical', 'blocker'] as const;
export type Severity = (typeof SEVERITIES)[number];
export const SEVERITY_TONE: Record<Severity, string> = {
  minor: 'state-queued',
  major: 'state-cancelled',
  critical: 'state-failed',
  blocker: 'state-failed',
};

export const RELATION_KINDS = ['blocks', 'relates', 'duplicates', 'converted_from'] as const;
export type RelationKind = (typeof RELATION_KINDS)[number];
export const RELATION_LABEL: Record<RelationKind, { out: string; in: string }> = {
  blocks: { out: 'Blocks', in: 'Blocked by' },
  relates: { out: 'Relates to', in: 'Relates to' },
  duplicates: { out: 'Duplicates', in: 'Duplicated by' },
  converted_from: { out: 'Converted from', in: 'Converted into' },
};

/** The tones a status, label or project may take — all theme tokens. */
export const WB_TONES = [
  'signal',
  'state-pending',
  'state-queued',
  'state-running',
  'state-waiting',
  'state-failed',
  'state-completed',
  'state-cancelled',
  'category-ai',
  'category-generation',
  'category-media',
  'category-network',
  'category-document',
  'category-publishing',
] as const;
export type WbTone = (typeof WB_TONES)[number];

export interface CardFieldSpec {
  key: string;
  label: string;
  kind: 'text' | 'longtext' | 'list' | 'select';
  placeholder?: string;
  options?: readonly string[];
}

export interface CardTypeSpec {
  label: string;
  /** A lucide icon name, resolved by the dashboard. */
  icon: string;
  tone: WbTone;
  blurb: string;
  fields: readonly CardFieldSpec[];
}

/** Each card type and the fields its detail panel shows beyond the shared ones. */
export const CARD_TYPES: Record<CardType, CardTypeSpec> = {
  TASK: {
    label: 'Task',
    icon: 'square-check',
    tone: 'state-running',
    blurb: 'Something to do',
    fields: [],
  },
  BUG: {
    label: 'Bug',
    icon: 'bug',
    tone: 'state-failed',
    blurb: 'Something broken',
    fields: [
      { key: 'steps', label: 'Steps to reproduce', kind: 'list', placeholder: 'Open the board…' },
      { key: 'expected', label: 'Expected behaviour', kind: 'longtext' },
      { key: 'actual', label: 'Actual behaviour', kind: 'longtext' },
      { key: 'environment', label: 'Environment', kind: 'text', placeholder: 'Production, v1.4' },
      { key: 'device', label: 'Device', kind: 'text', placeholder: 'Pixel 8, Chrome 132' },
    ],
  },
  FEATURE: {
    label: 'Feature',
    icon: 'sparkles',
    tone: 'category-ai',
    blurb: 'Something new',
    fields: [
      { key: 'problem', label: 'Problem being solved', kind: 'longtext' },
      { key: 'solution', label: 'Proposed solution', kind: 'longtext' },
      { key: 'benefits', label: 'User benefits', kind: 'longtext' },
      { key: 'acceptance', label: 'Acceptance criteria', kind: 'list', placeholder: 'A user can…' },
      { key: 'effort', label: 'Estimated effort', kind: 'select', options: ['XS', 'S', 'M', 'L', 'XL'] },
      { key: 'related', label: 'Related features', kind: 'text' },
    ],
  },
  IDEA: {
    label: 'Idea',
    icon: 'lightbulb',
    tone: 'state-cancelled',
    blurb: 'A thought worth keeping',
    fields: [
      { key: 'inspiration', label: 'Inspiration', kind: 'longtext' },
      { key: 'benefits', label: 'Benefits', kind: 'longtext' },
      { key: 'impact', label: 'Potential impact', kind: 'select', options: ['Small', 'Medium', 'Large', 'Huge'] },
    ],
  },
  RESEARCH: {
    label: 'Research',
    icon: 'flask-conical',
    tone: 'category-network',
    blurb: 'A question to answer',
    fields: [
      { key: 'question', label: 'Research question', kind: 'longtext' },
      { key: 'resources', label: 'Resources', kind: 'list', placeholder: 'https://…' },
      { key: 'notes', label: 'Notes', kind: 'longtext' },
      { key: 'findings', label: 'Findings', kind: 'longtext' },
      { key: 'conclusion', label: 'Conclusion', kind: 'longtext' },
    ],
  },
};

export interface StatusSeed {
  name: string;
  tone: WbTone;
  category: StatusCategory;
}

/** Every new project starts with these; a new card starts in the first. */
export const DEFAULT_STATUSES: readonly StatusSeed[] = [
  { name: 'Draft', tone: 'state-pending', category: 'todo' },
  { name: 'Backlog', tone: 'state-queued', category: 'todo' },
  { name: 'Ready', tone: 'category-network', category: 'todo' },
  { name: 'In Progress', tone: 'state-running', category: 'active' },
  { name: 'In Review', tone: 'state-waiting', category: 'active' },
  { name: 'Blocked', tone: 'state-failed', category: 'blocked' },
  { name: 'Done', tone: 'state-completed', category: 'done' },
  { name: 'Cancelled', tone: 'state-cancelled', category: 'cancelled' },
];

export const DEFAULT_LABELS: readonly { name: string; tone: WbTone }[] = [
  { name: 'frontend', tone: 'category-media' },
  { name: 'backend', tone: 'category-generation' },
  { name: 'design', tone: 'category-ai' },
  { name: 'docs', tone: 'category-document' },
];

/** Daily Focus holds at most this many cards a day. */
export const FOCUS_LIMIT = 3;

// ─── DTOs ────────────────────────────────────────────────────────────────────

export const wbUserSchema = z.object({ id: z.string(), name: z.string(), email: z.string(), image: z.string().nullable() });
export type WbUser = z.infer<typeof wbUserSchema>;

export interface WbStatusDto {
  id: string;
  name: string;
  color: string;
  category: StatusCategory;
  position: number;
}

export interface WbLabelDto {
  id: string;
  name: string;
  color: string;
}

export interface WbMilestoneDto {
  id: string;
  projectId: string;
  name: string;
  description: string | null;
  startDate: string | null;
  dueDate: string | null;
  doneAt: string | null;
  celebratedAt: string | null;
  total: number;
  done: number;
}

export interface WbProjectCounts {
  total: number;
  done: number;
  open: number;
  overdue: number;
  bugs: number;
}

export interface WbProjectDto {
  id: string;
  workspaceId: string;
  key: string;
  name: string;
  description: string | null;
  color: string;
  icon: string;
  leadId: string | null;
  archivedAt: string | null;
  createdAt: string;
  favorite: boolean;
  memberIds: string[];
  statuses: WbStatusDto[];
  labels: WbLabelDto[];
  milestones: WbMilestoneDto[];
  counts: WbProjectCounts;
}

export interface WbWorkspaceDto {
  id: string;
  name: string;
  icon: string;
  color: string;
  archivedAt: string | null;
  projects: WbProjectDto[];
}

/** A card as a board, list or calendar draws it. */
export interface WbCardDto {
  id: string;
  /** `NOVA-12`, or null while in the Idea Inbox. */
  key: string | null;
  projectId: string | null;
  number: number | null;
  type: CardType;
  title: string;
  statusId: string | null;
  position: number;
  priority: Priority;
  severity: Severity | null;
  startDate: string | null;
  dueDate: string | null;
  estimateMinutes: number | null;
  assigneeId: string | null;
  reporterId: string;
  milestoneId: string | null;
  labelIds: string[];
  checklist: { done: number; total: number };
  commentCount: number;
  attachmentCount: number;
  completedAt: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WbChecklistItemDto {
  id: string;
  text: string;
  done: boolean;
  position: number;
}

export interface WbCommentDto {
  id: string;
  authorId: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}

export interface WbAttachmentDto {
  id: string;
  artifactId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  createdById: string;
  createdAt: string;
}

export interface WbRelationDto {
  id: string;
  kind: RelationKind;
  /** `out` when this card is the relation's subject ("blocks X"). */
  direction: 'out' | 'in';
  card: Pick<WbCardDto, 'id' | 'key' | 'title' | 'type' | 'statusId' | 'projectId'>;
}

export interface WbActivityDto {
  id: string;
  projectId: string | null;
  cardId: string | null;
  actorId: string;
  kind: string;
  data: Record<string, unknown>;
  createdAt: string;
  card?: Pick<WbCardDto, 'id' | 'key' | 'title' | 'type'> | null;
}

export interface WbTimeEntryDto {
  id: string;
  userId: string;
  minutes: number;
  note: string | null;
  at: string;
}

export interface WbCardDetailDto extends WbCardDto {
  description: string;
  fields: Record<string, unknown>;
  checklistItems: WbChecklistItemDto[];
  comments: WbCommentDto[];
  attachments: WbAttachmentDto[];
  relations: WbRelationDto[];
  activity: WbActivityDto[];
  timeEntries: WbTimeEntryDto[];
  timeSpentMinutes: number;
}

export interface WbTemplateDto {
  id: string;
  projectId: string | null;
  type: CardType;
  name: string;
  title: string;
  description: string;
  fields: Record<string, unknown>;
  checklist: string[];
}

export interface WbSavedViewDto {
  id: string;
  projectId: string | null;
  name: string;
  view: WbViewKind;
  filters: CardFilter;
  favorite: boolean;
}

export interface WbNotificationDto {
  id: string;
  actorId: string;
  cardId: string | null;
  cardKey: string | null;
  kind: string;
  text: string;
  readAt: string | null;
  createdAt: string;
}

/** What every page needs to draw names and colours: one fetch, cached. */
export interface WbBootstrapDto {
  me: WbUser;
  users: WbUser[];
  workspaces: WbWorkspaceDto[];
  templates: WbTemplateDto[];
  savedViews: WbSavedViewDto[];
  favorites: { kind: string; refId: string }[];
  unreadNotifications: number;
}

export interface WbOverviewDto {
  attention: WbCardDto[];
  recent: WbCardDto[];
  upcoming: WbCardDto[];
  importantBugs: WbCardDto[];
  focus: WbCardDto[];
  recentlyViewed: WbCardDto[];
  activity: WbActivityDto[];
  inboxCount: number;
  progress: { projectId: string; done: number; total: number }[];
}

// ─── Inputs ──────────────────────────────────────────────────────────────────

const toneSchema = z.enum(WB_TONES);
const isoDate = z.iso.datetime().or(z.iso.date());
const nullableDate = isoDate.nullable().optional();

export const createWorkspaceSchema = z.object({
  name: z.string().trim().min(1).max(60),
  icon: z.string().max(40).optional(),
  color: toneSchema.optional(),
});
export const updateWorkspaceSchema = createWorkspaceSchema.partial().extend({ archived: z.boolean().optional() });

export const projectKeySchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z][A-Z0-9]{1,9}$/, 'Two to ten letters or digits, starting with a letter');

export const createProjectSchema = z.object({
  workspaceId: z.string().min(1),
  name: z.string().trim().min(1).max(80),
  key: projectKeySchema.optional(),
  description: z.string().max(2000).optional(),
  color: toneSchema.optional(),
  icon: z.string().max(40).optional(),
});
export const updateProjectSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  description: z.string().max(2000).nullable().optional(),
  color: toneSchema.optional(),
  icon: z.string().max(40).optional(),
  leadId: z.string().nullable().optional(),
  workspaceId: z.string().optional(),
  archived: z.boolean().optional(),
  memberIds: z.array(z.string()).optional(),
});

export const statusInputSchema = z.object({
  name: z.string().trim().min(1).max(40),
  color: toneSchema,
  category: z.enum(STATUS_CATEGORIES),
});
export const updateStatusSchema = statusInputSchema.partial().extend({ position: z.number().optional() });
export const deleteStatusSchema = z.object({ moveTo: z.string().min(1) });

export const labelInputSchema = z.object({ name: z.string().trim().min(1).max(30), color: toneSchema });

export const milestoneInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().max(2000).nullable().optional(),
  startDate: nullableDate,
  dueDate: nullableDate,
  done: z.boolean().optional(),
});

const fieldsSchema = z.record(z.string(), z.unknown());

export const createCardSchema = z.object({
  projectId: z.string().nullable().optional(),
  type: z.enum(CARD_TYPE_IDS).default('TASK'),
  title: z.string().trim().min(1).max(200),
  description: z.string().max(20000).optional(),
  statusId: z.string().optional(),
  priority: z.enum(PRIORITIES).optional(),
  severity: z.enum(SEVERITIES).nullable().optional(),
  startDate: nullableDate,
  dueDate: nullableDate,
  estimateMinutes: z.number().int().min(0).max(100000).nullable().optional(),
  assigneeId: z.string().nullable().optional(),
  milestoneId: z.string().nullable().optional(),
  labelIds: z.array(z.string()).optional(),
  fields: fieldsSchema.optional(),
  checklist: z.array(z.string().trim().min(1).max(300)).optional(),
  templateId: z.string().optional(),
});
export type CreateCardInput = z.input<typeof createCardSchema>;

export const updateCardSchema = z.object({
  projectId: z.string().nullable().optional(),
  type: z.enum(CARD_TYPE_IDS).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(20000).optional(),
  statusId: z.string().optional(),
  priority: z.enum(PRIORITIES).optional(),
  severity: z.enum(SEVERITIES).nullable().optional(),
  startDate: nullableDate,
  dueDate: nullableDate,
  estimateMinutes: z.number().int().min(0).max(100000).nullable().optional(),
  assigneeId: z.string().nullable().optional(),
  milestoneId: z.string().nullable().optional(),
  labelIds: z.array(z.string()).optional(),
  fields: fieldsSchema.optional(),
  archived: z.boolean().optional(),
});
export type UpdateCardInput = z.input<typeof updateCardSchema>;

export const moveCardSchema = z.object({ statusId: z.string().min(1), position: z.number() });

export const bulkCardsSchema = z.object({
  ids: z.array(z.string()).min(1).max(500),
  patch: z.object({
    statusId: z.string().optional(),
    priority: z.enum(PRIORITIES).optional(),
    assigneeId: z.string().nullable().optional(),
    addLabelId: z.string().optional(),
    dueDate: nullableDate,
    archived: z.boolean().optional(),
    projectId: z.string().optional(),
  }),
});
export type BulkCardsInput = z.input<typeof bulkCardsSchema>;

export const convertCardSchema = z.object({ to: z.enum(['FEATURE', 'TASK']), projectId: z.string().optional() });
export const commentInputSchema = z.object({ body: z.string().trim().min(1).max(10000) });
export const checklistInputSchema = z.object({ text: z.string().trim().min(1).max(300) });
export const updateChecklistSchema = z.object({
  text: z.string().trim().min(1).max(300).optional(),
  done: z.boolean().optional(),
  position: z.number().optional(),
});
export const relationInputSchema = z.object({ toId: z.string().min(1), kind: z.enum(RELATION_KINDS) });
export const attachmentInputSchema = z.object({ artifactId: z.string().min(1) });
export const timeEntryInputSchema = z.object({ minutes: z.number().int().min(1).max(24 * 60), note: z.string().max(300).optional() });
export const templateInputSchema = z.object({
  projectId: z.string().nullable().optional(),
  type: z.enum(CARD_TYPE_IDS),
  name: z.string().trim().min(1).max(60),
  title: z.string().max(200).optional(),
  description: z.string().max(20000).optional(),
  fields: fieldsSchema.optional(),
  checklist: z.array(z.string().max(300)).optional(),
});

export const WB_VIEW_KINDS = ['board', 'list', 'calendar', 'timeline'] as const;
export type WbViewKind = (typeof WB_VIEW_KINDS)[number];

export const DUE_FILTERS = ['overdue', 'today', 'week', 'none'] as const;
export type DueFilter = (typeof DUE_FILTERS)[number];

export const cardFilterSchema = z.object({
  q: z.string().max(200).optional(),
  types: z.array(z.enum(CARD_TYPE_IDS)).optional(),
  statusIds: z.array(z.string()).optional(),
  categories: z.array(z.enum(STATUS_CATEGORIES)).optional(),
  priorities: z.array(z.enum(PRIORITIES)).optional(),
  assigneeIds: z.array(z.string()).optional(),
  labelIds: z.array(z.string()).optional(),
  projectIds: z.array(z.string()).optional(),
  due: z.enum(DUE_FILTERS).optional(),
});
export type CardFilter = z.infer<typeof cardFilterSchema>;

export const savedViewInputSchema = z.object({
  projectId: z.string().nullable().optional(),
  name: z.string().trim().min(1).max(60),
  view: z.enum(WB_VIEW_KINDS),
  filters: cardFilterSchema,
});
export const favoriteInputSchema = z.object({ kind: z.enum(['project', 'card', 'view']), refId: z.string().min(1) });
export const focusInputSchema = z.object({ cardId: z.string().min(1) });

// ─── Pure logic ──────────────────────────────────────────────────────────────

export function cardKey(projectKey: string | null | undefined, number: number | null | undefined): string | null {
  return projectKey && number ? `${projectKey}-${number}` : null;
}

/** A project key from its name: "Nova app" → "NOVA", "AI experiments" → "AIE". */
export function suggestProjectKey(name: string, taken: readonly string[] = []): string {
  const words = name
    .toUpperCase()
    .replace(/[^A-Z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  let base =
    words.length === 0
      ? 'PRJ'
      : words.length === 1
        ? words[0]!.slice(0, 4)
        : words.map((word) => word[0]).join('').slice(0, 4);
  if (!/^[A-Z]/.test(base)) base = `P${base}`;
  if (base.length < 2) base = `${base}X`;
  const takenSet = new Set(taken);
  if (!takenSet.has(base)) return base;
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${base.slice(0, 8)}${n}`;
    if (!takenSet.has(candidate)) return candidate;
  }
  return `${base}${Date.now() % 10000}`;
}

/**
 * A position between two neighbours, so a drop writes one row. Either side
 * may be absent (top or bottom of a column).
 */
export function positionBetween(before: number | null | undefined, after: number | null | undefined): number {
  const hasBefore = typeof before === 'number' && Number.isFinite(before);
  const hasAfter = typeof after === 'number' && Number.isFinite(after);
  if (hasBefore && hasAfter) return (before + after) / 2;
  if (hasBefore) return before + 1024;
  if (hasAfter) return after - 1024;
  return 1024;
}

/** YYYY-MM-DD for an instant, in a zone (the lab's own, by default). */
export function dayKeyOf(instant: Date, timeZone = 'UTC'): string {
  const parts = zonedPartsAt(instant, timeZone);
  return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

/** Whole days from one YYYY-MM-DD to another. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

type CategoryOf = (statusId: string | null) => StatusCategory | undefined;

function isClosed(category: StatusCategory | undefined): boolean {
  return category === 'done' || category === 'cancelled';
}

export function isOverdue(card: Pick<WbCardDto, 'dueDate' | 'statusId' | 'archivedAt'>, categoryOf: CategoryOf, today: string): boolean {
  if (!card.dueDate || card.archivedAt) return false;
  if (isClosed(categoryOf(card.statusId))) return false;
  return card.dueDate.slice(0, 10) < today;
}

export function matchesFilter(card: WbCardDto, filter: CardFilter, categoryOf: CategoryOf, today: string): boolean {
  const q = filter.q?.trim().toLowerCase();
  if (q && !card.title.toLowerCase().includes(q) && !(card.key ?? '').toLowerCase().includes(q)) return false;
  if (filter.types?.length && !filter.types.includes(card.type)) return false;
  if (filter.statusIds?.length && !(card.statusId && filter.statusIds.includes(card.statusId))) return false;
  if (filter.categories?.length) {
    const category = categoryOf(card.statusId);
    if (!category || !filter.categories.includes(category)) return false;
  }
  if (filter.priorities?.length && !filter.priorities.includes(card.priority)) return false;
  if (filter.assigneeIds?.length) {
    const wantsUnassigned = filter.assigneeIds.includes('none');
    if (!(card.assigneeId ? filter.assigneeIds.includes(card.assigneeId) : wantsUnassigned)) return false;
  }
  if (filter.labelIds?.length && !filter.labelIds.some((id) => card.labelIds.includes(id))) return false;
  if (filter.projectIds?.length && !(card.projectId && filter.projectIds.includes(card.projectId))) return false;
  if (filter.due) {
    const due = card.dueDate?.slice(0, 10) ?? null;
    if (filter.due === 'none' && due) return false;
    if (filter.due === 'overdue' && !isOverdue(card, categoryOf, today)) return false;
    if (filter.due === 'today' && due !== today) return false;
    if (filter.due === 'week' && !(due && due >= today && due <= addDays(today, 7))) return false;
  }
  return true;
}

export function filterCards(cards: readonly WbCardDto[], filter: CardFilter, categoryOf: CategoryOf, today: string): WbCardDto[] {
  return cards.filter((card) => matchesFilter(card, filter, categoryOf, today));
}

export function isFilterEmpty(filter: CardFilter): boolean {
  return Object.values(filter).every((value) => value === undefined || value === '' || (Array.isArray(value) && value.length === 0));
}

export const CARD_SORTS = ['position', 'priority', 'dueDate', 'createdAt', 'updatedAt', 'title', 'key'] as const;
export type CardSort = (typeof CARD_SORTS)[number];

const PRIORITY_RANK: Record<Priority, number> = { urgent: 0, high: 1, medium: 2, low: 3, none: 4 };

export function sortCards(cards: readonly WbCardDto[], by: CardSort, direction: 'asc' | 'desc' = 'asc'): WbCardDto[] {
  const sign = direction === 'asc' ? 1 : -1;
  const value = (card: WbCardDto): number | string => {
    switch (by) {
      case 'priority':
        return PRIORITY_RANK[card.priority];
      case 'dueDate':
        // Undated last, whichever way the column is sorted.
        return card.dueDate ?? (direction === 'asc' ? '9999' : '0000');
      case 'createdAt':
        return card.createdAt;
      case 'updatedAt':
        return card.updatedAt;
      case 'title':
        return card.title.toLowerCase();
      case 'key':
        return card.number ?? Number.MAX_SAFE_INTEGER;
      default:
        return card.position;
    }
  };
  return [...cards].sort((a, b) => {
    const left = value(a);
    const right = value(b);
    if (left < right) return -1 * sign;
    if (left > right) return 1 * sign;
    return a.createdAt < b.createdAt ? -1 : 1;
  });
}

/** Cards ranked for "needs attention": overdue, urgent, blocked, then due soon. */
export function attentionScore(card: WbCardDto, categoryOf: CategoryOf, today: string): number {
  const category = categoryOf(card.statusId);
  if (isClosed(category) || card.archivedAt) return 0;
  let score = 0;
  if (isOverdue(card, categoryOf, today)) score += 100;
  if (category === 'blocked') score += 60;
  score += (4 - PRIORITY_RANK[card.priority]) * 12;
  if (card.type === 'BUG' && (card.severity === 'critical' || card.severity === 'blocker')) score += 40;
  const due = card.dueDate?.slice(0, 10);
  if (due && due >= today && due <= addDays(today, 3)) score += 30;
  return score;
}

export interface WeeklyReview {
  from: string;
  to: string;
  completed: WbCardDto[];
  unfinished: WbCardDto[];
  overdue: WbCardDto[];
  created: number;
  nextPriorities: WbCardDto[];
  bugsResolved: number;
  /** One line a person would say about the week. */
  headline: string;
}

/** The week behind `today` (seven days, inclusive) and what to pick up next. */
export function weeklyReview(cards: readonly WbCardDto[], categoryOf: CategoryOf, today: string): WeeklyReview {
  const from = addDays(today, -6);
  const inWeek = (iso: string | null) => !!iso && iso.slice(0, 10) >= from && iso.slice(0, 10) <= today;
  const live = cards.filter((card) => !card.archivedAt);
  const completed = live.filter((card) => categoryOf(card.statusId) === 'done' && inWeek(card.completedAt));
  const unfinished = live.filter((card) => {
    const category = categoryOf(card.statusId);
    return category === 'active' || category === 'blocked';
  });
  const overdue = live.filter((card) => isOverdue(card, categoryOf, today));
  const created = live.filter((card) => inWeek(card.createdAt)).length;
  const open = live.filter((card) => card.projectId && !isClosed(categoryOf(card.statusId)));
  const nextPriorities = [...open]
    .sort((a, b) => attentionScore(b, categoryOf, today) - attentionScore(a, categoryOf, today))
    .slice(0, 5);
  const bugsResolved = completed.filter((card) => card.type === 'BUG').length;
  const headline =
    completed.length === 0
      ? unfinished.length
        ? `Nothing closed this week; ${unfinished.length} in flight.`
        : 'A quiet week.'
      : `${completed.length} done this week${bugsResolved ? `, ${bugsResolved} of them bugs` : ''}; ${unfinished.length} still in flight.`;
  return { from, to: today, completed, unfinished, overdue, created, nextPriorities, bugsResolved, headline };
}

export interface WbReport {
  completed: number;
  pending: number;
  cancelled: number;
  /** One point per day, oldest first. */
  doneOverTime: { date: string; done: number; created: number }[];
  bugsResolved: number;
  openBugsBySeverity: Record<Severity | 'unset', number>;
  features: { done: number; total: number };
  overdue: number;
  byProject: { projectId: string; done: number; total: number }[];
  byType: Record<CardType, number>;
  timeSpentMinutes: number;
  timeByDay: { date: string; minutes: number }[];
}

export function buildReport(
  cards: readonly WbCardDto[],
  categoryOf: CategoryOf,
  today: string,
  days: number,
  timeEntries: readonly { minutes: number; at: string }[] = [],
): WbReport {
  const live = cards.filter((card) => !card.archivedAt && card.projectId);
  const start = addDays(today, -(days - 1));
  const series = new Map<string, { done: number; created: number }>();
  const minutesByDay = new Map<string, number>();
  for (let i = 0; i < days; i += 1) {
    const day = addDays(start, i);
    series.set(day, { done: 0, created: 0 });
    minutesByDay.set(day, 0);
  }
  const openBugsBySeverity: Record<Severity | 'unset', number> = { minor: 0, major: 0, critical: 0, blocker: 0, unset: 0 };
  const byType: Record<CardType, number> = { TASK: 0, BUG: 0, FEATURE: 0, IDEA: 0, RESEARCH: 0 };
  const projects = new Map<string, { done: number; total: number }>();
  let completed = 0;
  let pending = 0;
  let cancelled = 0;
  let bugsResolved = 0;
  let overdue = 0;
  const features = { done: 0, total: 0 };

  for (const card of live) {
    const category = categoryOf(card.statusId);
    byType[card.type] += 1;
    const project = projects.get(card.projectId!) ?? { done: 0, total: 0 };
    if (category !== 'cancelled') project.total += 1;
    if (category === 'done') {
      completed += 1;
      project.done += 1;
      if (card.type === 'BUG') bugsResolved += 1;
      const day = card.completedAt?.slice(0, 10);
      if (day && series.has(day)) series.get(day)!.done += 1;
    } else if (category === 'cancelled') {
      cancelled += 1;
    } else {
      pending += 1;
      if (card.type === 'BUG') openBugsBySeverity[card.severity ?? 'unset'] += 1;
    }
    if (card.type === 'FEATURE' && category !== 'cancelled') {
      features.total += 1;
      if (category === 'done') features.done += 1;
    }
    if (isOverdue(card, categoryOf, today)) overdue += 1;
    const createdDay = card.createdAt.slice(0, 10);
    if (series.has(createdDay)) series.get(createdDay)!.created += 1;
    projects.set(card.projectId!, project);
  }

  let timeSpentMinutes = 0;
  for (const entry of timeEntries) {
    timeSpentMinutes += entry.minutes;
    const day = entry.at.slice(0, 10);
    if (minutesByDay.has(day)) minutesByDay.set(day, minutesByDay.get(day)! + entry.minutes);
  }

  return {
    completed,
    pending,
    cancelled,
    doneOverTime: [...series].map(([date, value]) => ({ date, ...value })),
    bugsResolved,
    openBugsBySeverity,
    features,
    overdue,
    byProject: [...projects].map(([projectId, value]) => ({ projectId, ...value })),
    byType,
    timeSpentMinutes,
    timeByDay: [...minutesByDay].map(([date, minutes]) => ({ date, minutes })),
  };
}

/** "1h 30m" — estimates and time spent. */
export function formatMinutes(minutes: number | null | undefined): string {
  if (!minutes) return '0m';
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!hours) return `${rest}m`;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

/** Parses "90", "1h", "1h 30m", "45m", "1.5h" into minutes; null when unreadable. */
export function parseDuration(text: string): number | null {
  const value = text.trim().toLowerCase();
  if (!value) return null;
  if (/^\d+$/.test(value)) return Number(value);
  let total = 0;
  let matched = false;
  for (const [, amount, unit] of value.matchAll(/(\d+(?:\.\d+)?)\s*(h|m|d)/g)) {
    matched = true;
    const n = Number(amount);
    total += unit === 'd' ? n * 8 * 60 : unit === 'h' ? n * 60 : n;
  }
  return matched ? Math.round(total) : null;
}

/** `@name` mentions in a comment, matched against the lab's users. */
export function mentionedUsers(body: string, users: readonly Pick<WbUser, 'id' | 'name' | 'email'>[]): string[] {
  const handles = new Set([...body.matchAll(/@([\w.-]+)/g)].map((match) => match[1]!.toLowerCase()));
  if (handles.size === 0) return [];
  return users
    .filter((user) => {
      const first = user.name.split(/\s+/)[0]?.toLowerCase();
      const local = user.email.split('@')[0]?.toLowerCase();
      return (first && handles.has(first)) || (local && handles.has(local));
    })
    .map((user) => user.id);
}
