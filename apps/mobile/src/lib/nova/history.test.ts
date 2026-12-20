import type { NovaConversationSummary } from '@homelab/shared';

import { groupByDay, searchConversations } from './history';

const at = (iso: string, id = iso) => ({ id, title: id, updatedAt: iso }) as unknown as NovaConversationSummary;

describe('groupByDay', () => {
  const now = new Date(2026, 8, 26, 15, 0, 0);

  it('groups by the phone’s own day, newest first, leaving out empty groups', () => {
    const today = new Date(2026, 8, 26, 9, 0).toISOString();
    const later = new Date(2026, 8, 26, 14, 0).toISOString();
    const yesterday = new Date(2026, 8, 25, 23, 30).toISOString();
    const old = new Date(2026, 8, 20, 12, 0).toISOString();
    const sections = groupByDay([at(today, 'a'), at(old, 'd'), at(later, 'b'), at(yesterday, 'c')], now);
    expect(sections.map((section) => section.title)).toEqual(['Today', 'Yesterday', 'Earlier']);
    expect(sections[0]!.data.map((c) => c.id)).toEqual(['b', 'a']);
  });

  it('is empty for no conversations', () => {
    expect(groupByDay([], now)).toEqual([]);
  });
});

describe('searchConversations', () => {
  const named = (id: string, title: string) => ({ id, title, updatedAt: '2026-10-01T00:00:00.000Z' }) as unknown as NovaConversationSummary;
  const list = [named('a', 'Weekly YouTube growth'), named('b', 'Fix the webhook'), named('c', '')];

  it('keeps everything for an empty or blank query', () => {
    expect(searchConversations(list, '')).toHaveLength(3);
    expect(searchConversations(list, '   ')).toHaveLength(3);
  });

  it('matches every word of the query in the title, ignoring case', () => {
    expect(searchConversations(list, 'youtube').map((c) => c.id)).toEqual(['a']);
    expect(searchConversations(list, 'GROWTH weekly').map((c) => c.id)).toEqual(['a']);
    expect(searchConversations(list, 'growth webhook')).toEqual([]);
  });

  it('finds an untitled conversation by the name it is shown under', () => {
    expect(searchConversations(list, 'new conv').map((c) => c.id)).toEqual(['c']);
  });
});
