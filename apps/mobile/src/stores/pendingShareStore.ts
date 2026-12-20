import { create } from 'zustand';

/** How stale a pending share can be and still be replayed. Past this, it is someone else's cold start, not this share. */
const PENDING_SHARE_MAX_AGE_MS = 2 * 60_000;

/**
 * A Reel shared in before auth has finished bootstrapping.
 *
 * `useShareIntent()`'s payload is consumed once — `resetShareIntent()` clears
 * it so backgrounding/foregrounding does not replay the same link — so it
 * cannot be the thing that waits for a session. This is: captured the moment
 * the share intent is seen, held here, and replayed into the router once
 * `token` is set.
 *
 * Timestamped on purpose: a share captured while signed out and only
 * replayed once sign-in actually finishes could otherwise land on whichever
 * account later signs in on a shared device, minutes or hours afterwards —
 * `isPendingShareFresh` is what the navigator checks before replaying it.
 */
interface PendingShareState {
  url: string | null;
  capturedAt: number | null;
  setPendingShareUrl: (url: string) => void;
  clearPendingShareUrl: () => void;
}

export const usePendingShareStore = create<PendingShareState>((set) => ({
  url: null,
  capturedAt: null,
  setPendingShareUrl: (url) => set({ url, capturedAt: Date.now() }),
  clearPendingShareUrl: () => set({ url: null, capturedAt: null }),
}));

export function isPendingShareFresh(capturedAt: number | null): boolean {
  return capturedAt !== null && Date.now() - capturedAt <= PENDING_SHARE_MAX_AGE_MS;
}
