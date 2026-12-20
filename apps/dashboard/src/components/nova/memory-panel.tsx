'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { API_URL } from '@/lib/api';

/**
 * What Nova has been told.
 *
 * A memory nobody can read is one nobody trusts, and a wrong fact is worse than
 * a missing one — it is recalled confidently for ever, and the operator has no
 * way to know it is there. So every fact is listed and every fact is deletable.
 *
 * Facts only. The documentation corpus is thousands of chunks rebuilt by a
 * reindex; listing it would bury the handful of rows a person actually wrote.
 */

interface Fact {
  id: string;
  title: string;
  content: string;
  source: string;
  createdAt: string;
}

export function MemoryPanel() {
  const queryClient = useQueryClient();

  const facts = useQuery({
    queryKey: ['nova', 'facts'],
    queryFn: async () => {
      const response = await fetch(`${API_URL}/nova/memory/facts`, { credentials: 'include' });
      if (!response.ok) throw new Error('Could not read memory');
      return (await response.json()) as { data: Fact[] };
    },
  });

  const forget = useMutation({
    mutationFn: async (id: string) => {
      await fetch(`${API_URL}/nova/memory/facts/${id}`, {
        method: 'DELETE',
        credentials: 'include',
      });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['nova', 'facts'] });
      void queryClient.invalidateQueries({ queryKey: ['nova', 'brain'] });
    },
  });

  const rows = facts.data?.data ?? [];

  if (rows.length === 0) {
    return (
      <p className="text-sm text-text-faint">
        Nothing yet. Tell Nova to remember something and it will keep it for every conversation
        after this one.
      </p>
    );
  }

  return (
    <ul className="space-y-px">
      {rows.map((fact) => (
        <li key={fact.id} className="group flex items-start gap-2 bg-panel px-3 py-2">
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm text-text">{fact.title}</p>
            <p className="mt-0.5 text-[11px] leading-relaxed text-text-faint">{fact.content}</p>
          </div>
          <button
            type="button"
            className="shrink-0 text-text-faint opacity-0 transition-opacity hover:text-state-failed focus-visible:opacity-100 group-hover:opacity-100"
            title={`Forget "${fact.title}"`}
            onClick={() => forget.mutate(fact.id)}
          >
            <Trash2 size={12} aria-hidden />
            <span className="sr-only">Forget {fact.title}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
