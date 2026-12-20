'use client';

import { usePathname, useRouter } from 'next/navigation';
import { NAV } from '../sidebar';
import { useNovaContext } from '../nova/nova-provider';
import { useGestureBinding } from './gesture-provider';
import { useGestureActivate } from './gesture-focus';

/**
 * What a hand does when nothing more specific has claimed it.
 *
 * These are the lab-wide meanings. An overlay that wants one of them — the
 * brain rebinding a sideways swipe from "next page" to "next connection" —
 * registers over the top and gives it back when it closes.
 *
 * Fist, open palm and two fingers are no longer bound to anything
 * (2026-09-25, at the operator's request): thumbs, point-and-swipe and the
 * pinch are the whole vocabulary. The poses are still *read* — a hand passing
 * through a fist on its way to a thumbs-up must still not be mistaken for one.
 *
 * Deliberately small. Every gesture here has to be distinguishable from every
 * other one by a camera, in a room with ordinary lighting, by someone who is
 * not thinking about it. A larger vocabulary reads better in a list and worse
 * in a kitchen.
 */
export function GlobalGestures() {
  const router = useRouter();
  const pathname = usePathname();
  const nova = useNovaContext();

  /**
   * Thumbs-up means one of two things, and the gate always wins.
   *
   * It is the only gesture that spends money, so a spend waiting on an answer
   * takes it whatever the hand happened to be pointing at. With nothing
   * waiting it opens the item the roving focus is on, which is what makes a
   * list reachable by hand at all. Decided here rather than by which component
   * registered last, because mount order is not something to bet a purchase on.
   */
  const activate = useGestureActivate();
  useGestureBinding('thumbsUp', nova.confirming ? 'Confirm' : 'Open this', () => {
    if (nova.confirming) {
      void nova.answer(true);
      return;
    }
    activate();
  });

  useGestureBinding('thumbsDown', 'Decline', () => {
    if (nova.confirming) void nova.answer(false);
    // A choose card declines the same way: "none of these". Thumbs-*up* is
    // deliberately not bound to it — it cannot say which option, and picking an
    // arbitrary one is worse than doing nothing.
    else if (nova.choosing) void nova.choose(null);
    // A fields card too: thumbs-down is Cancel. Thumbs-up opens the focused
    // option (its rows are gesture items), which picks it.
    else if (nova.asking) void nova.answerFields(null);
  });

  const step = (delta: number) => {
    const index = NAV.findIndex((entry) => entry.href === pathname);
    // An unlisted page — a run, a workflow — starts from the top rather than
    // from nowhere, so a swipe always goes somewhere.
    const from = index < 0 ? 0 : index;
    const next = NAV[(from + delta + NAV.length) % NAV.length];
    if (next) router.push(next.href);
  };

  useGestureBinding('swipeLeft', 'Previous page', () => step(-1));
  useGestureBinding('swipeRight', 'Next page', () => step(1));

  return null;
}
