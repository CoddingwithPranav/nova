import type { AudioRoute } from '@modules/audio-route';

/**
 * Which route voice should be on, given what is connected and what the
 * operator prefers. Null means leave Android's choice alone.
 *
 * A hand-picked route wins while it is connected; otherwise a Bluetooth
 * headset wins when `preferBluetooth` is on — earbuds going in is the
 * operator saying where they want to hear her.
 */
export function chooseRoute(
  routes: readonly AudioRoute[],
  preferredId: string | null,
  preferBluetooth: boolean,
): string | null {
  const preferred = preferredId ? routes.find((route) => route.id === preferredId) : undefined;
  if (preferred) return preferred.active ? null : preferred.id;
  if (!preferBluetooth) return null;
  const headset = routes.find((route) => route.kind === 'bluetooth');
  if (!headset || headset.active) return null;
  return headset.id;
}
