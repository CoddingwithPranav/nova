'use client';

import { useSyncExternalStore } from 'react';

/**
 * Whether a media query matches, kept live. The server snapshot is `fallback`,
 * so a layout that differs by width renders its wide form first and switches
 * after hydration rather than disagreeing with the server's markup.
 */
export function useMediaQuery(query: string, fallback = true): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const list = window.matchMedia(query);
      list.addEventListener('change', onChange);
      return () => list.removeEventListener('change', onChange);
    },
    () => window.matchMedia(query).matches,
    () => fallback,
  );
}
