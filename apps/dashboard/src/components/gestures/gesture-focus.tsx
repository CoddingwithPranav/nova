'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { usePathname } from 'next/navigation';
import { useGestureBinding } from './gesture-provider';

/**
 * Reaching the page itself with a hand.
 *
 * Turning a page was the whole of gesture navigation, which meant a hand could
 * get you to the Tools page and then do nothing with it. This is the missing
 * half: a roving focus over whatever the page has marked, moved by a vertical
 * swipe and opened by a thumbs-up.
 *
 * It is deliberately **not** a cursor. A pointing finger driving a pointer over
 * arbitrary clickable things is jittery at a metre and dangerous next to a
 * Delete button; a focus that steps through a declared list is neither, and it
 * carries the scrolling for free, because moving focus scrolls it into view.
 *
 * A page opts in by putting `data-gesture-item` on each of its items. Nothing
 * is registered: the DOM is read at the moment a swipe arrives, so a list that
 * filtered or loaded since the last one is simply current. That is the same
 * choice the palette makes about tools (ADR 0008) — one description of a thing,
 * read where it is needed.
 */

const ATTRIBUTE = 'data-gesture-item';

interface FocusValue {
  /** The item the hand is on, as an index into the page's marked items. */
  index: number;
  /** Whether a hand is currently steering, so the ring is only drawn then. */
  steering: boolean;
  /**
   * Open whatever the hand is on. Answers whether there was anything to open.
   *
   * Exposed rather than bound here, because the gesture that opens an item is
   * the same one that confirms a spend — and which of those a thumbs-up means
   * cannot depend on which component mounted last. `GlobalGestures` owns the
   * binding and decides; this is the half it calls.
   */
  activate: () => boolean;
}

const FocusContext = createContext<FocusValue>({
  index: -1,
  steering: false,
  activate: () => false,
});

export function GestureFocus({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [index, setIndex] = useState(-1);
  const [steering, setSteering] = useState(false);
  const indexRef = useRef(-1);
  indexRef.current = index;

  // A page's items are its own. Carrying an index across a navigation would
  // land the focus on whatever happened to be third on the new page.
  useEffect(() => {
    setIndex(-1);
    setSteering(false);
  }, [pathname]);

  const items = useCallback(
    () => [...document.querySelectorAll<HTMLElement>(`[${ATTRIBUTE}]`)],
    [],
  );

  const step = useCallback(
    (delta: number) => {
      const found = items();
      if (found.length === 0) {
        // Nothing marked on this page, so the swipe is plain scrolling —
        // better than doing nothing, which reads as the camera being broken.
        window.scrollBy({ top: delta * 240, behavior: 'smooth' });
        return;
      }

      // Clamped rather than wrapped: a list that jumps from its end back to
      // its top under a hand is disorienting, and the end of the list is a
      // perfectly good answer to "further down".
      const next = Math.min(found.length - 1, Math.max(0, indexRef.current + delta));
      setIndex(next);
      setSteering(true);
      found[next]?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    },
    [items],
  );

  useGestureBinding('swipeDown', 'Next item', () => step(1));
  useGestureBinding('swipeUp', 'Previous item', () => step(-1));

  const activate = useCallback((): boolean => {
    const target = items()[indexRef.current];
    if (!target) return false;
    // The marked element is usually a card wrapping a link. Click the link if
    // there is one, so the app navigates rather than the browser doing nothing.
    const link = target.matches('a,button') ? target : target.querySelector<HTMLElement>('a,button');
    if (!link) return false;
    link.click();
    return true;
  }, [items]);

  const value = useMemo<FocusValue>(
    () => ({ index, steering, activate }),
    [index, steering, activate],
  );

  return <FocusContext.Provider value={value}>{children}</FocusContext.Provider>;
}

/**
 * Whether this item is the one a hand is on.
 *
 * Takes the item's own index because the provider counts in DOM order and a
 * component does not know its position — the page passes it from its `map`.
 */
export function useGestureFocused(position: number): boolean {
  const { index, steering } = useContext(FocusContext);
  return steering && index === position;
}

/** Opening whatever the hand is on. See `FocusValue.activate`. */
export function useGestureActivate(): () => boolean {
  return useContext(FocusContext).activate;
}

/** What a page puts on each of its items, spread into the element's props. */
export const gestureItem = { [ATTRIBUTE]: '' } as const;
