'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { PLATFORMS, type GrowthGoal, type LabSettings } from '@homelab/shared';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toast';

/**
 * Settings → Growth: an explicit target per YouTube channel or Facebook
 * Page — "1,000 subscribers by 1 Nov" — that `insights.growth-strategist`
 * reads to say whether the channel is on pace, and that a weekly optimiser
 * leans on when deciding what to propose more deliberately (growth-engine
 * plan, 2026-10-09, widened to Facebook 2026-10-09). Setting a goal here
 * changes nothing by itself: it is read, never acted on directly — every
 * real change still goes through the optimiser's own safe/approval rules.
 */
const METRICS: Array<{ value: GrowthGoal['metric']; label: string }> = [
  { value: 'subscribers', label: 'Subscribers / followers' },
  { value: 'monetization', label: "Monetization (YouTube's Partner Program, or Facebook's Content Monetization)" },
  { value: 'views', label: 'Views' },
  { value: 'revenue', label: 'Revenue' },
];

function blankGoal(credentialId: string): GrowthGoal {
  const byDate = new Date();
  byDate.setDate(byDate.getDate() + 30);
  return { credentialId, metric: 'subscribers', target: 1000, byDate: byDate.toISOString().slice(0, 10) };
}

export function GrowthPanel() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: ['lab-settings'], queryFn: () => api.settings.lab.get() });
  const accounts = useQuery({ queryKey: ['social', 'accounts'], queryFn: () => api.social.accounts() });
  // A default goal is seeded for every connected channel, on any platform —
  // not just YouTube/Facebook. `blankGoal` defaults to `subscribers`, which
  // every platform reports; `monetization` stays meaningful only for YouTube
  // (Partner Program) and Facebook (Content Monetization), so the metric
  // picker still offers it everywhere without defaulting to it elsewhere.
  const channels = (accounts.data ?? []).filter((row) => row.credentialId);

  const [draft, setDraft] = useState<GrowthGoal[] | null>(null);
  useEffect(() => {
    if (!settings.data || draft) return;
    const saved = settings.data.growth?.goals ?? [];
    // One row per connected channel or Page by default — the operator asked
    // for every one of them to show up here, not an empty list that needs
    // "Add a channel goal" pressed once per channel before it is usable.
    const covered = new Set(saved.map((goal) => goal.credentialId));
    const defaults = channels
      .filter((c) => c.credentialId && !covered.has(c.credentialId))
      .map((c) => blankGoal(c.credentialId!));
    setDraft([...saved, ...defaults]);
  }, [settings.data, draft, channels]);

  const save = useMutation({
    mutationFn: (goals: GrowthGoal[]) => api.settings.lab.update({ growth: { goals } }),
    onSuccess: (saved: LabSettings) => {
      queryClient.setQueryData(['lab-settings'], saved);
      setDraft(saved.growth.goals);
      toast.success('Saved — the strategist reads it on its next weekly run.');
    },
    onError: (error: unknown) => toast.error(error instanceof Error ? error.message : 'Could not save.'),
  });

  if (!draft) return <p className="text-xs text-text-faint">Loading…</p>;
  const dirty = JSON.stringify(draft) !== JSON.stringify(settings.data?.growth?.goals ?? []);
  const channelLabel = (c: { label: string; platform: keyof typeof PLATFORMS }) => `${c.label} (${PLATFORMS[c.platform]?.label ?? c.platform})`;
  const labelOf = (credentialId: string) => {
    const channel = channels.find((c) => c.credentialId === credentialId);
    return channel ? channelLabel(channel) : credentialId;
  };

  const update = (index: number, patch: Partial<GrowthGoal>) =>
    setDraft(draft.map((goal, i) => (i === index ? { ...goal, ...patch } : goal)));
  const remove = (index: number) => setDraft(draft.filter((_, i) => i !== index));
  const add = () => {
    const used = new Set(draft.map((g) => g.credentialId));
    const next = channels.find((c) => c.credentialId && !used.has(c.credentialId));
    if (!next?.credentialId) {
      toast.error(channels.length === 0 ? 'Connect a channel or Page first.' : 'Every connected channel already has a goal.');
      return;
    }
    setDraft([...draft, blankGoal(next.credentialId)]);
  };

  return (
    <section className="panel space-y-4 p-4">
      <header className="space-y-1">
        <h2 className="font-display text-[15px] font-semibold text-text">Growth goals</h2>
        <p className="text-xs text-text-dim">
          One target per channel or Page. The weekly strategist reports pace against it and the platform&apos;s own
          monetization thresholds — it never applies anything itself; the channel optimiser and topic portfolio still
          decide what to change, and only within their own safe/approval rules.
        </p>
      </header>

      {draft.length === 0 ? (
        <p className="rounded-lg border border-dashed border-line px-3 py-6 text-center text-xs text-text-faint">
          No goal set yet.
        </p>
      ) : (
        <ul className="space-y-3">
          {draft.map((goal, index) => (
            <li key={`${goal.credentialId}-${index}`} className="grid gap-2 rounded-2xl border border-line-bright/50 p-3 sm:grid-cols-[1fr_1fr_auto_auto_auto]">
              <label className="block space-y-1">
                <span className="eyebrow">Channel</span>
                <select
                  value={goal.credentialId}
                  onChange={(e) => update(index, { credentialId: e.target.value })}
                  className="w-full rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-xs text-text"
                >
                  <option value={goal.credentialId}>{labelOf(goal.credentialId)}</option>
                  {channels
                    .filter((c) => c.credentialId && c.credentialId !== goal.credentialId)
                    .map((c) => (
                      <option key={c.credentialId} value={c.credentialId!}>
                        {channelLabel(c)}
                      </option>
                    ))}
                </select>
              </label>
              <label className="block space-y-1">
                <span className="eyebrow">Metric</span>
                <select
                  value={goal.metric}
                  onChange={(e) => update(index, { metric: e.target.value as GrowthGoal['metric'] })}
                  className="w-full rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-xs text-text"
                >
                  {METRICS.map((m) => (
                    <option key={m.value} value={m.value}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block space-y-1">
                <span className="eyebrow">Target</span>
                <input
                  type="number"
                  min={0}
                  value={goal.target}
                  onChange={(e) => update(index, { target: Math.max(0, Number(e.target.value) || 0) })}
                  className="w-24 rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-xs text-text"
                />
              </label>
              <label className="block space-y-1">
                <span className="eyebrow">By</span>
                <input
                  type="date"
                  value={goal.byDate.slice(0, 10)}
                  onChange={(e) => update(index, { byDate: e.target.value })}
                  className="rounded-xl border border-line-bright/50 bg-ink px-2 py-1 text-xs text-text"
                />
              </label>
              <Button variant="ghost" size="sm" onClick={() => remove(index)} aria-label="Remove goal">
                <Trash2 className="size-3.5" />
              </Button>
            </li>
          ))}
        </ul>
      )}

      <div className="flex items-center justify-between border-t border-line-bright/30 pt-3">
        <Button variant="ghost" size="sm" icon={<Plus className="size-3" />} onClick={add}>
          Add a channel goal
        </Button>
        <Button variant="primary" disabled={!dirty || save.isPending} onClick={() => save.mutate(draft)}>
          {save.isPending ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </section>
  );
}
