import { describe, expect, it } from 'vitest';
import {
  buildReport,
  cardKey,
  createCardSchema,
  filterCards,
  formatMinutes,
  isOverdue,
  mentionedUsers,
  parseDuration,
  positionBetween,
  projectKeySchema,
  sortCards,
  suggestProjectKey,
  weeklyReview,
  type StatusCategory,
  type WbCardDto,
} from './workboard.js';

const categories: Record<string, StatusCategory> = { todo: 'todo', doing: 'active', blocked: 'blocked', done: 'done', gone: 'cancelled' };
const categoryOf = (id: string | null) => (id ? categories[id] : undefined);
const today = '2026-11-10';

function card(overrides: Partial<WbCardDto> = {}): WbCardDto {
  return {
    id: overrides.id ?? Math.random().toString(36).slice(2),
    key: 'NOVA-1',
    projectId: 'p1',
    number: 1,
    type: 'TASK',
    title: 'Write the thing',
    statusId: 'todo',
    position: 1024,
    priority: 'none',
    severity: null,
    startDate: null,
    dueDate: null,
    estimateMinutes: null,
    assigneeId: null,
    reporterId: 'u1',
    milestoneId: null,
    labelIds: [],
    checklist: { done: 0, total: 0 },
    commentCount: 0,
    attachmentCount: 0,
    completedAt: null,
    archivedAt: null,
    createdAt: '2026-11-01T10:00:00.000Z',
    updatedAt: '2026-11-01T10:00:00.000Z',
    ...overrides,
  };
}

describe('positionBetween', () => {
  it('lands strictly between two neighbours and outside one', () => {
    expect(positionBetween(1024, 2048)).toBe(1536);
    expect(positionBetween(2048, null)).toBeGreaterThan(2048);
    expect(positionBetween(null, 1024)).toBeLessThan(1024);
    expect(positionBetween(undefined, undefined)).toBe(1024);
  });

  it('keeps finding room after many drops into the same gap', () => {
    let low = 0;
    const high = 1;
    for (let i = 0; i < 40; i += 1) low = positionBetween(low, high);
    expect(low).toBeLessThan(high);
  });
});

describe('project keys', () => {
  it('suggests a key from the name and steps around a taken one', () => {
    expect(suggestProjectKey('Nova')).toBe('NOVA');
    expect(suggestProjectKey('AI experiments')).toBe('AE');
    expect(suggestProjectKey('Personal ideas', ['PI'])).toBe('PI2');
    expect(suggestProjectKey('2027 plan')).toMatch(/^[A-Z]/);
    expect(projectKeySchema.safeParse(suggestProjectKey('x')).success).toBe(true);
  });

  it('accepts only an uppercase code starting with a letter', () => {
    expect(projectKeySchema.parse('nova')).toBe('NOVA');
    expect(projectKeySchema.safeParse('1NOVA').success).toBe(false);
    expect(projectKeySchema.safeParse('N').success).toBe(false);
  });

  it('numbers a card under its project, and an inbox card has no key', () => {
    expect(cardKey('NOVA', 12)).toBe('NOVA-12');
    expect(cardKey(null, null)).toBeNull();
  });
});

describe('createCardSchema', () => {
  it('defaults a card to a task', () => {
    expect(createCardSchema.parse({ title: 'Hello' }).type).toBe('TASK');
  });
});

describe('overdue and filters', () => {
  it('is overdue only while open and past its date', () => {
    expect(isOverdue(card({ dueDate: '2026-11-09' }), categoryOf, today)).toBe(true);
    expect(isOverdue(card({ dueDate: '2026-11-10' }), categoryOf, today)).toBe(false);
    expect(isOverdue(card({ dueDate: '2026-11-01', statusId: 'done' }), categoryOf, today)).toBe(false);
    expect(isOverdue(card({ dueDate: '2026-11-01', statusId: 'gone' }), categoryOf, today)).toBe(false);
  });

  it('combines filters, and "none" finds the unassigned', () => {
    const cards = [
      card({ id: 'a', type: 'BUG', assigneeId: 'u1', title: 'Login breaks' }),
      card({ id: 'b', type: 'BUG', assigneeId: null }),
      card({ id: 'c', type: 'FEATURE', assigneeId: 'u2', dueDate: '2026-11-12' }),
    ];
    expect(filterCards(cards, { types: ['BUG'] }, categoryOf, today).map((c) => c.id)).toEqual(['a', 'b']);
    expect(filterCards(cards, { assigneeIds: ['none'] }, categoryOf, today).map((c) => c.id)).toEqual(['b']);
    expect(filterCards(cards, { q: 'login' }, categoryOf, today).map((c) => c.id)).toEqual(['a']);
    expect(filterCards(cards, { due: 'week' }, categoryOf, today).map((c) => c.id)).toEqual(['c']);
  });
});

describe('sortCards', () => {
  it('puts urgent first and undated last', () => {
    const cards = [card({ id: 'low', priority: 'low' }), card({ id: 'urgent', priority: 'urgent' })];
    expect(sortCards(cards, 'priority').map((c) => c.id)).toEqual(['urgent', 'low']);
    const dated = [card({ id: 'none' }), card({ id: 'soon', dueDate: '2026-11-11' })];
    expect(sortCards(dated, 'dueDate', 'asc')[0]!.id).toBe('soon');
    expect(sortCards(dated, 'dueDate', 'desc')[0]!.id).toBe('soon');
  });
});

describe('weeklyReview', () => {
  it('counts what closed this week and what is still in flight', () => {
    const review = weeklyReview(
      [
        card({ statusId: 'done', completedAt: '2026-11-08T09:00:00Z', type: 'BUG' }),
        card({ statusId: 'done', completedAt: '2026-10-01T09:00:00Z' }),
        card({ statusId: 'doing' }),
        card({ statusId: 'todo', priority: 'urgent' }),
      ],
      categoryOf,
      today,
    );
    expect(review.completed).toHaveLength(1);
    expect(review.bugsResolved).toBe(1);
    expect(review.unfinished).toHaveLength(1);
    expect(review.nextPriorities[0]!.priority).toBe('urgent');
    expect(review.headline).toContain('1 done');
  });
});

describe('buildReport', () => {
  it('splits done, pending and cancelled and buckets bugs by severity', () => {
    const report = buildReport(
      [
        card({ statusId: 'done', completedAt: '2026-11-10T09:00:00Z', type: 'FEATURE' }),
        card({ statusId: 'todo', type: 'BUG', severity: 'critical' }),
        card({ statusId: 'gone' }),
        card({ projectId: null, statusId: null }),
      ],
      categoryOf,
      today,
      7,
      [{ minutes: 30, at: '2026-11-10T08:00:00Z' }],
    );
    expect(report.completed).toBe(1);
    expect(report.pending).toBe(1);
    expect(report.cancelled).toBe(1);
    expect(report.openBugsBySeverity.critical).toBe(1);
    expect(report.features).toEqual({ done: 1, total: 1 });
    expect(report.doneOverTime).toHaveLength(7);
    expect(report.doneOverTime.at(-1)!.done).toBe(1);
    expect(report.timeSpentMinutes).toBe(30);
  });
});

describe('durations and mentions', () => {
  it('reads durations people type', () => {
    expect(parseDuration('90')).toBe(90);
    expect(parseDuration('1h 30m')).toBe(90);
    expect(parseDuration('1.5h')).toBe(90);
    expect(parseDuration('soon')).toBeNull();
    expect(formatMinutes(90)).toBe('1h 30m');
    expect(formatMinutes(120)).toBe('2h');
  });

  it('finds @first-name and @email-local mentions', () => {
    const users = [
      { id: 'u1', name: 'Alex K', email: 'alex@example.com' },
      { id: 'u2', name: 'Operator', email: 'op@lab.io' },
    ];
    expect(mentionedUsers('cc @alex and @op', users)).toEqual(['u1', 'u2']);
    expect(mentionedUsers('no one', users)).toEqual([]);
  });
});
