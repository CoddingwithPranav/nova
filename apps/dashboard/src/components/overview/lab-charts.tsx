'use client';

import { useQuery } from '@tanstack/react-query';
import type { ProductionSummary } from '@homelab/shared';
import { api } from '@/lib/api';
import { formatBytes } from '@/lib/format';
import { Donut } from '@/components/charts/donut';
import { Bars } from '@/components/charts/bars';
import { EmptyState } from '@/components/empty-state';

/** Jobs by status, from `GET /jobs/stats`. */
export function JobsDonut() {
  const stats = useQuery({ queryKey: ['jobs', 'stats'], queryFn: api.jobs.stats, refetchInterval: 15_000 });
  if (!stats.data) return <EmptyState message="Reading job counts…" />;
  const s = stats.data;
  const total = Object.values(s).reduce((a, b) => a + b, 0);
  return (
    <Donut
      centre={String(total)}
      caption="Jobs by status"
      segments={[
        { label: 'Completed', value: s.COMPLETED, tone: 'text-state-completed' },
        { label: 'Running', value: s.RUNNING + s.RESERVED, tone: 'text-state-running' },
        { label: 'Queued', value: s.QUEUED, tone: 'text-state-queued' },
        { label: 'Waiting', value: s.WAITING, tone: 'text-state-waiting' },
        { label: 'Failed', value: s.FAILED, tone: 'text-state-failed' },
        { label: 'Cancelled', value: s.CANCELLED, tone: 'text-text-faint' },
      ]}
    />
  );
}

/** Bytes by storage tier, from the Overview's storage read. */
export function StorageDonut() {
  const storage = useQuery({ queryKey: ['overview', 'storage'], queryFn: api.overview.storage, refetchInterval: 60_000 });
  if (!storage.data) return <EmptyState message="Reading storage…" />;
  const tones = ['text-signal', 'text-state-running', 'text-state-completed', 'text-state-queued'];
  const segments = storage.data.tiers.map((tier, i) => ({ label: tier.label, value: tier.bytes, tone: tones[i % tones.length]! }));
  if (storage.data.bin.bytes > 0) segments.push({ label: 'Bin', value: storage.data.bin.bytes, tone: 'text-text-faint' });
  return <Donut centre={formatBytes(storage.data.total.bytes)} caption="Storage by tier" segments={segments} format={formatBytes} />;
}

/** Runs started per day over the fortnight. */
export function RunsBars({ summary }: { summary: ProductionSummary | undefined }) {
  if (!summary) return <EmptyState message="Reading runs…" />;
  const days = summary.runs.daily;
  const labels = days.map((_, i) => {
    const d = new Date();
    d.setDate(d.getDate() - (days.length - 1 - i));
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  });
  return <Bars values={days} labels={labels} tone={summary.runs.failed7d > 0 ? 'text-state-queued' : 'text-signal'} unit=" runs" />;
}
