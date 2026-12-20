import type { NovaConversationSummary } from '@homelab/shared';

/** Today, Yesterday, Earlier — in the phone's own day, newest first within each. */
export function groupByDay(conversations: readonly NovaConversationSummary[], now = new Date()): Array<{ title: string; data: NovaConversationSummary[] }> {
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 86_400_000;
  const groups: Record<'Today' | 'Yesterday' | 'Earlier', NovaConversationSummary[]> = { Today: [], Yesterday: [], Earlier: [] };
  for (const conversation of [...conversations].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
    const at = new Date(conversation.updatedAt).getTime();
    groups[at >= startOfToday ? 'Today' : at >= startOfYesterday ? 'Yesterday' : 'Earlier'].push(conversation);
  }
  return (['Today', 'Yesterday', 'Earlier'] as const).filter((title) => groups[title].length > 0).map((title) => ({ title, data: groups[title] }));
}

/** The conversations whose title holds every word typed, ignoring case; an untitled one goes by "New conversation". */
export function searchConversations<T extends Pick<NovaConversationSummary, 'title'>>(conversations: readonly T[], query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...conversations];
  return conversations.filter((conversation) => {
    const title = (conversation.title || 'New conversation').toLowerCase();
    return words.every((word) => title.includes(word));
  });
}
