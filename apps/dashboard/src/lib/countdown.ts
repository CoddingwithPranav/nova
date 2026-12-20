'use client';

import { useEffect, useState } from 'react';

/**
 * The current time, re-read every `intervalMs` — what a countdown renders
 * against. One interval per component that shows one; cheap at a second.
 */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/**
 * "in 9:42", "in 1 h 05 m", "in 2 d 3 h" — or "now" once it has passed.
 *
 * A held post whose moment has come shows "now" until the scheduler admits
 * it, which is within a tick; it never counts into the negative.
 */
export function countdown(at: string | Date, now: number): string {
  const ms = new Date(at).getTime() - now;
  if (!Number.isFinite(ms) || ms <= 0) return 'now';
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 3600) {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `in ${m}:${String(s).padStart(2, '0')}`;
  }
  const hours = Math.floor(seconds / 3600);
  if (hours < 48) return `in ${hours} h ${String(Math.floor((seconds % 3600) / 60)).padStart(2, '0')} m`;
  return `in ${Math.floor(hours / 24)} d ${hours % 24} h`;
}
