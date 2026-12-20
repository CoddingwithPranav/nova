'use client';

import { useCallback, useMemo } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { dayKeyOf, type StatusCategory, type WbProjectDto, type WbStatusDto, type WbUser } from '@homelab/shared';
import { wb } from '@/lib/workboard-api';

export const WB_KEY = ['wb'] as const;

/**
 * Everything a Workboard page needs to draw names and colours, fetched once
 * and shared — projects, statuses, labels, people — plus lookups by id.
 */
export function useWorkboard() {
  const query = useQuery({ queryKey: [...WB_KEY, 'bootstrap'], queryFn: wb.bootstrap, staleTime: 15_000 });
  const data = query.data;
  const lookups = useMemo(() => {
    const projects = new Map<string, WbProjectDto>();
    const statuses = new Map<string, WbStatusDto & { projectId: string }>();
    const labels = new Map<string, { id: string; name: string; color: string }>();
    const users = new Map<string, WbUser>();
    for (const workspace of data?.workspaces ?? []) {
      for (const project of workspace.projects) {
        projects.set(project.id, project);
        for (const status of project.statuses) statuses.set(status.id, { ...status, projectId: project.id });
        for (const label of project.labels) labels.set(label.id, label);
      }
    }
    for (const user of data?.users ?? []) users.set(user.id, user);
    const categoryOf = (statusId: string | null): StatusCategory | undefined => (statusId ? statuses.get(statusId)?.category : undefined);
    const projectByKey = (key: string) => [...projects.values()].find((project) => project.key === key.toUpperCase());
    const favorites = new Set((data?.favorites ?? []).map((favorite) => `${favorite.kind}:${favorite.refId}`));
    return { projects, statuses, labels, users, categoryOf, projectByKey, favorites };
  }, [data]);
  return { ...query, data, ...lookups };
}

/** Refetch every Workboard query after a change — the board is shared and small. */
export function useWbRefresh() {
  const client = useQueryClient();
  return useCallback(() => client.invalidateQueries({ queryKey: WB_KEY }), [client]);
}

/** Today in the browser's zone — due dates are days, not instants. */
export function todayKey(): string {
  return dayKeyOf(new Date(), Intl.DateTimeFormat().resolvedOptions().timeZone);
}

/** The card drawer lives in the URL (`?card=NOVA-12`), so a card has a link. */
export function useCardParam() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const open = params.get('card');
  const set = useCallback(
    (key: string | null) => {
      const next = new URLSearchParams(params.toString());
      if (key) next.set('card', key);
      else next.delete('card');
      const query = next.toString();
      router.replace(`${pathname}${query ? `?${query}` : ''}`, { scroll: false });
    },
    [params, router, pathname],
  );
  return [open, set] as const;
}

export function initials(name: string): string {
  return (
    name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]!.toUpperCase())
      .join('') || '?'
  );
}

export function formatDue(iso: string | null, today: string): { text: string; tone: 'overdue' | 'today' | 'soon' | 'later' } | null {
  if (!iso) return null;
  const day = iso.slice(0, 10);
  const diff = Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
  const date = new Date(`${day}T12:00:00Z`);
  const label = date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  if (diff < 0) return { text: diff === -1 ? 'Yesterday' : label, tone: 'overdue' };
  if (diff === 0) return { text: 'Today', tone: 'today' };
  if (diff === 1) return { text: 'Tomorrow', tone: 'soon' };
  if (diff < 7) return { text: date.toLocaleDateString(undefined, { weekday: 'short' }), tone: 'soon' };
  return { text: label, tone: 'later' };
}
