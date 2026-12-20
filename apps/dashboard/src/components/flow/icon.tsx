'use client';

import * as icons from 'lucide-react';
import { Box, type LucideIcon } from 'lucide-react';
import clsx from 'clsx';
import { BrandMark, hasBrandMark } from '../brand/brand-mark';

/**
 * Resolves a tool's declared icon name at render time.
 *
 * A tool names a lucide icon in its manifest, which means a tool package can
 * choose its own glyph without the dashboard shipping a lookup table that has
 * to be updated for every new tool. An unknown name falls back rather than
 * throwing — a typo in a manifest must not blank the canvas.
 */
export function ToolIcon({
  name,
  size = 14,
  className,
}: {
  name: string;
  size?: number;
  className?: string;
}) {
  const registry = icons as unknown as Record<string, LucideIcon | undefined>;
  const Icon = registry[name] ?? Box;
  return <Icon size={size} strokeWidth={1.75} className={className} aria-hidden />;
}

/**
 * The plate at the head of a node: the vendor's mark if the tool named one,
 * otherwise the tool's own glyph.
 *
 * Why a plate and not a bare logo. The console's rule is that saturated colour
 * means execution state — a cyan node is a running node, everywhere. A
 * full-colour logo sitting loose on the node breaks that, so it is inset into
 * its own dark tile: contained, it reads as a labelled port on equipment rather
 * than as a second status light.
 *
 * The fallback chain is the one `ToolIcon` already follows, for the reason it
 * already gives — brand, then lucide glyph, then `Box`. A tool that fronts no
 * vendor is not a gap to be filled; most of them genuinely have none.
 */
export function NodePlate({
  brand,
  icon,
  size = 30,
  accent,
  ring,
}: {
  brand: string | null;
  icon: string;
  /** Outer edge of the plate, in px. The mark inside is ~68% of it. */
  size?: number;
  /** Tailwind text colour for the lucide fallback, from the tool's category. */
  accent?: string;
  /** Border override — an approval node wears the waiting token. */
  ring?: string;
}) {
  const mark = brand && hasBrandMark(brand);
  const inner = Math.round(size * 0.68);

  return (
    <span
      style={{ width: size, height: size }}
      className={clsx(
        'grid shrink-0 place-items-center rounded-[3px] border bg-ink',
        ring ?? 'border-line',
      )}
    >
      {mark ? (
        <span style={{ width: inner, height: inner }} className="[&>svg]:size-full">
          <BrandMark id={brand} className="size-full" />
        </span>
      ) : (
        <ToolIcon name={icon} size={inner} className={accent} />
      )}
    </span>
  );
}

/**
 * A tool's tile on the Tools pages — the node plate's rule at card size: the
 * vendor's real mark when the tool names one, inset on a dark tile so a
 * full-colour logo does not read as a state; otherwise the tool's glyph on a
 * tint of its category.
 */
export function ToolTile({
  brand,
  icon,
  accent,
  size = 44,
}: {
  brand: string | null | undefined;
  icon: string;
  /** Tailwind text colour for the glyph, from the tool's category. */
  accent: string;
  size?: number;
}) {
  const mark = brand && hasBrandMark(brand);
  const radius = Math.round(size * 0.32);
  if (mark) {
    const inner = Math.round(size * 0.56);
    return (
      <span
        style={{ width: size, height: size, borderRadius: radius }}
        className="grid shrink-0 place-items-center border border-line-bright/50 bg-ink/80 shadow-[inset_0_1px_0_color-mix(in_oklab,var(--color-text)_7%,transparent)]"
      >
        <span style={{ width: inner, height: inner }} className="[&>svg]:size-full">
          <BrandMark id={brand} className="size-full" />
        </span>
      </span>
    );
  }
  return (
    <span
      style={{ width: size, height: size, borderRadius: radius }}
      className={clsx('grid shrink-0 place-items-center border border-current/25 bg-current/12', accent)}
    >
      <ToolIcon name={icon} size={Math.round(size * 0.46)} />
    </span>
  );
}
