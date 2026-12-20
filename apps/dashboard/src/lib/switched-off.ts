'use client';

import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { SocialPlatform, ToolDto } from '@homelab/shared';
import { api } from '@/lib/api';

/**
 * The platforms switched off under Settings → Publishing, and the tools
 * that belong to them.
 *
 * The switch is operational, never structural (docs/publishing-switches.md):
 * saved graphs stay valid and a node already on a canvas keeps rendering,
 * because the canvas reads the full tool list. What changes is what is
 * *offered* — the Tools page and the palette leave a switched-off platform's
 * publisher, stats and delete nodes out, so an operator working one channel
 * is not scrolling past three they turned off.
 */
export function useSwitchedOffPlatforms(): Set<SocialPlatform> {
  const settings = useQuery({ queryKey: ['lab-settings'], queryFn: () => api.settings.lab.get(), staleTime: 30_000 });
  return useMemo(() => {
    const off = new Set<SocialPlatform>();
    for (const [platform, on] of Object.entries(settings.data?.platforms.enabled ?? {})) {
      if (on === false) off.add(platform as SocialPlatform);
    }
    return off;
  }, [settings.data]);
}

/** Whether a tool serves a platform that is switched off. */
export function isSwitchedOff(tool: ToolDto, off: ReadonlySet<SocialPlatform>): boolean {
  return tool.social !== null && off.has(tool.social.platform);
}
