import { QueryClient } from '@tanstack/react-query';

/** 24 h — how long a cached query stays, and how long a persisted snapshot is trusted. */
export const ONE_DAY_MS = 1000 * 60 * 60 * 24;

/**
 * One client, importable outside React: the Nova controller settles a turn by
 * invalidating the conversation, and it is not a component.
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 2,
      gcTime: ONE_DAY_MS,
      // Paint cached data at once and refetch behind it, rather than blocking
      // every screen on a round trip.
      staleTime: 30_000,
    },
  },
});
