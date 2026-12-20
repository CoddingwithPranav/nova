'use client';

import clsx from 'clsx';
import { ORB_LOOKS } from '@homelab/nova-visual';
import type { NovaState } from './use-nova';

/**
 * Nova, small enough to live in the vitals rail.
 *
 * Not the hologram. The full orb is a WebGL context with a bloom pass and
 * several thousand points, and the rail is on every page in the lab — a second
 * context running permanently behind the meters to draw something 28 pixels
 * across is a real cost for no gain at that size, where the points would land
 * on top of each other anyway.
 *
 * So: concentric rings, in the same token the hologram would use for the same
 * state, reading `ORB_LOOKS` so the two cannot drift apart. It is themed for
 * free, it costs nothing, and at this size it is more legible than the thing
 * it stands for.
 */
export function OrbMark({ state, active }: { state: NovaState; active?: boolean }) {
  const token = ORB_LOOKS[state].token;
  const colour = `var(${token})`;

  return (
    <svg viewBox="0 0 32 32" className="size-7 shrink-0" aria-hidden>
      {/* The outer ring breathes only when she is doing something, so a glance
          at the rail answers "is Nova busy" without reading the words. */}
      <circle
        cx="16"
        cy="16"
        r="13"
        fill="none"
        stroke={colour}
        strokeWidth="1"
        opacity={active ? 0.5 : 0.22}
        className={clsx(active && 'pulse')}
      />
      <circle cx="16" cy="16" r="8.5" fill="none" stroke={colour} strokeWidth="1" opacity={0.75} />
      <circle cx="16" cy="16" r="3.5" fill={colour} opacity={active ? 1 : 0.65} />

      {/* Four ticks, at the angles the hologram's spikes cluster around. They
          are what stop it reading as a generic loading spinner. */}
      {[0, 90, 180, 270].map((angle) => (
        <line
          key={angle}
          x1="16"
          y1="1.5"
          x2="16"
          y2="4"
          stroke={colour}
          strokeWidth="1"
          opacity={0.6}
          transform={`rotate(${angle} 16 16)`}
        />
      ))}
    </svg>
  );
}
