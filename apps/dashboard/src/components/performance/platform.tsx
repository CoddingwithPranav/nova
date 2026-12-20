'use client';

import clsx from 'clsx';
import { PLATFORMS, type SocialPlatform } from '@homelab/shared';
import { BrandMark } from '@/components/brand/brand-mark';

/**
 * The platform vocabulary the Performance page speaks: one colour, one mark,
 * one label per platform, read from `PLATFORMS` so nothing here is a second
 * copy of it.
 *
 * Brand colour marks *identity* on this page — which platform a number
 * belongs to — and only that. Execution state keeps its own colours; the two
 * never share a surface.
 */

export const BRAND_VAR: Record<SocialPlatform, string> = {
  YOUTUBE: 'var(--color-brand-youtube)',
  INSTAGRAM: 'var(--color-brand-instagram)',
  FACEBOOK: 'var(--color-brand-facebook)',
  TIKTOK: 'var(--color-brand-tiktok)',
};

export function PlatformMark({ platform, className = 'size-4' }: { platform: SocialPlatform; className?: string }) {
  return <BrandMark id={PLATFORMS[platform].brand} className={className} />;
}

/** A small platform label: mark, name, brand-coloured underline. */
export function PlatformTag({ platform, className }: { platform: SocialPlatform; className?: string }) {
  return (
    <span className={clsx('inline-flex items-center gap-1.5 text-xs text-text-dim', className)}>
      <PlatformMark platform={platform} className="size-3.5" />
      {PLATFORMS[platform].label}
    </span>
  );
}

/** A filter chip. Selected: the brand colour as a rule under the name. */
export function PlatformChip({
  platform,
  selected,
  onClick,
  count,
}: {
  platform: SocialPlatform | null;
  selected: boolean;
  onClick: () => void;
  count?: number;
}) {
  const color = platform ? BRAND_VAR[platform] : 'var(--color-signal)';
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      className={clsx(
        'relative flex items-center gap-2 rounded-full border px-3 py-1.5 text-[11px] transition-colors',
        selected ? 'border-line-bright bg-panel-raised text-text' : 'border-line bg-panel text-text-dim hover:text-text',
      )}
    >
      {platform ? <PlatformMark platform={platform} className="size-3.5" /> : null}
      {platform ? PLATFORMS[platform].label : 'All platforms'}
      {count !== undefined ? <span className="tabular text-text-faint">{count}</span> : null}
      <span
        aria-hidden
        className="absolute inset-x-2 -bottom-px h-px rounded-full transition-opacity"
        style={{ background: color, opacity: selected ? 1 : 0 }}
      />
    </button>
  );
}

/** 12 400 → "12.4K"; null → "—". Tabular, so columns line up. */
export function compact(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  if (Math.abs(value) >= 10_000) return `${Math.round(value / 1000)}K`;
  if (Math.abs(value) >= 1_000) return `${(value / 1000).toFixed(1)}K`;
  return String(Math.round(value));
}

export function seconds(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  if (value >= 3600) return `${(value / 3600).toFixed(1)}h`;
  if (value >= 60) return `${Math.round(value / 60)}m`;
  return `${value.toFixed(value < 10 ? 1 : 0)}s`;
}

export function percent(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return `${(value * 100).toFixed(value < 0.1 ? 1 : 0)}%`;
}

/** "+12%" against the previous period; null when there was nothing before. */
export function change(current: number, previous: number): { text: string; tone: 'up' | 'down' | 'flat' } | null {
  if (previous === 0 && current === 0) return null;
  if (previous === 0) return { text: 'new', tone: 'up' };
  const delta = (current - previous) / previous;
  if (Math.abs(delta) < 0.005) return { text: '±0%', tone: 'flat' };
  return { text: `${delta > 0 ? '+' : '−'}${Math.round(Math.abs(delta) * 100)}%`, tone: delta > 0 ? 'up' : 'down' };
}

export function Change({ current, previous }: { current: number; previous: number }) {
  const value = change(current, previous);
  if (!value) return <span className="text-[11px] text-text-faint">—</span>;
  return (
    <span
      className={clsx(
        'tabular text-[11px]',
        value.tone === 'up' && 'text-state-completed',
        value.tone === 'down' && 'text-state-failed',
        value.tone === 'flat' && 'text-text-faint',
      )}
    >
      {value.text}
    </span>
  );
}
