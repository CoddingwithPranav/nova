'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * A drag-resizable panel, without re-rendering React on every mouse move.
 *
 * The size lives in a CSS custom property on the panel element. While a drag
 * is in progress the handler writes straight to that property through the ref
 * — `element.style.setProperty` — so the browser reflows one box and React is
 * not involved at all. State and localStorage are written **once**, on
 * pointerup.
 *
 * Doing it the obvious way instead — `useState` per pointermove — re-renders
 * the whole editor sixty times a second, and the editor contains React Flow,
 * which re-measures on layout change. That is the difference between a smooth
 * drag and a janky one on a canvas with any real number of nodes.
 *
 * Pointer events rather than mouse events, so a stylus or touch drag works;
 * `setPointerCapture` so the drag survives the cursor leaving the handle,
 * which is exactly what happens when you throw a panel to its limit.
 */

export interface ResizablePanelOptions {
  /** Storage key suffix. Sizes are namespaced under `homelab.panel.`. */
  storageKey: string;
  /** Which way the panel grows. */
  direction: 'horizontal' | 'vertical';
  defaultSize: number;
  minSize: number;
  /** A number of pixels, or a function of the viewport for a relative cap. */
  maxSize: number | (() => number);
  /**
   * Which side the handle sits on relative to the panel.
   *
   * A left rail's handle is on its right edge, so dragging right *grows* it; a
   * right rail's handle is on its left edge, so dragging right shrinks it. Get
   * this backwards and the panel fights the cursor.
   */
  edge: 'start' | 'end';
}

export interface ResizablePanel {
  /** Attach to the panel element. Its size reads from `--panel-size`. */
  panelRef: React.RefCallback<HTMLElement>;
  /** Spread onto the drag handle. Carries the ARIA slider semantics. */
  handleProps: React.HTMLAttributes<HTMLDivElement> & { role: string; tabIndex: number };
  /** The committed size. Changes only on pointerup, not during a drag. */
  size: number;
  /** True while a drag is in progress, for a cursor or highlight. */
  dragging: boolean;
  reset(): void;
}

const PREFIX = 'homelab.panel.';
const KEYBOARD_STEP = 16;

export function useResizablePanel(options: ResizablePanelOptions): ResizablePanel {
  const { storageKey, direction, defaultSize, minSize, edge } = options;

  const element = useRef<HTMLElement | null>(null);
  const [size, setSize] = useState(defaultSize);
  const [dragging, setDragging] = useState(false);
  /** The live value during a drag. Not state: writing it must not re-render. */
  const live = useRef(defaultSize);
  const frame = useRef<number | null>(null);

  const maxOf = useCallback((): number => {
    const { maxSize } = options;
    return typeof maxSize === 'function' ? maxSize() : maxSize;
  }, [options]);

  const clamp = useCallback(
    (value: number): number => Math.min(Math.max(value, minSize), maxOf()),
    [minSize, maxOf],
  );

  const paint = useCallback((value: number): void => {
    element.current?.style.setProperty('--panel-size', `${Math.round(value)}px`);
  }, []);

  // Restored after mount, never during render: reading localStorage while
  // rendering makes the server and client markup disagree, and Next hydration
  // treats that as an error.
  useEffect(() => {
    let stored: string | null;
    try {
      stored = window.localStorage.getItem(PREFIX + storageKey);
    } catch {
      // Private mode, or site data blocked. The default is a fine answer.
      return;
    }
    const parsed = Number(stored);
    if (!Number.isFinite(parsed) || parsed <= 0) return;
    // Clamped on read: a size saved on a wide monitor must not leave a panel
    // wider than a laptop viewport with no way to grab its handle.
    const restored = clamp(parsed);
    live.current = restored;
    setSize(restored);
    paint(restored);
  }, [storageKey, clamp, paint]);

  const commit = useCallback(
    (value: number): void => {
      setSize(value);
      try {
        window.localStorage.setItem(PREFIX + storageKey, String(Math.round(value)));
      } catch {
        // Not worth failing a resize over.
      }
    },
    [storageKey],
  );

  const panelRef = useCallback<React.RefCallback<HTMLElement>>(
    (node) => {
      element.current = node;
      if (node) paint(live.current);
    },
    [paint],
  );

  const onPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): void => {
      // Left button only, and never a secondary click.
      if (event.button !== 0) return;
      event.preventDefault();

      const handle = event.currentTarget;
      handle.setPointerCapture(event.pointerId);
      setDragging(true);

      const startPoint = direction === 'horizontal' ? event.clientX : event.clientY;
      const startSize = live.current;
      // `end` means the handle is after the panel, so movement adds; `start`
      // means it is before it, so movement subtracts.
      const sign = edge === 'end' ? 1 : -1;

      const onMove = (move: PointerEvent): void => {
        const point = direction === 'horizontal' ? move.clientX : move.clientY;
        const next = clamp(startSize + (point - startPoint) * sign);
        live.current = next;
        // Coalesced into one paint per frame. Pointer events can arrive faster
        // than the display refreshes, and painting each one is work nobody sees.
        if (frame.current === null) {
          frame.current = window.requestAnimationFrame(() => {
            frame.current = null;
            paint(live.current);
          });
        }
      };

      const onUp = (): void => {
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onUp);
        if (frame.current !== null) {
          window.cancelAnimationFrame(frame.current);
          frame.current = null;
        }
        paint(live.current);
        setDragging(false);
        commit(live.current);
      };

      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onUp);
    },
    [direction, edge, clamp, paint, commit],
  );

  const nudge = useCallback(
    (delta: number): void => {
      const next = clamp(live.current + delta);
      live.current = next;
      paint(next);
      commit(next);
    },
    [clamp, paint, commit],
  );

  const reset = useCallback((): void => {
    live.current = defaultSize;
    paint(defaultSize);
    commit(defaultSize);
  }, [defaultSize, paint, commit]);

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>): void => {
      const grow = direction === 'horizontal' ? 'ArrowRight' : 'ArrowDown';
      const shrink = direction === 'horizontal' ? 'ArrowLeft' : 'ArrowUp';
      const sign = edge === 'end' ? 1 : -1;

      if (event.key === grow) {
        event.preventDefault();
        nudge(KEYBOARD_STEP * sign);
      } else if (event.key === shrink) {
        event.preventDefault();
        nudge(-KEYBOARD_STEP * sign);
      } else if (event.key === 'Home') {
        event.preventDefault();
        nudge(-Infinity);
      } else if (event.key === 'End') {
        event.preventDefault();
        nudge(Infinity);
      }
    },
    [direction, edge, nudge],
  );

  useEffect(() => {
    return () => {
      if (frame.current !== null) window.cancelAnimationFrame(frame.current);
    };
  }, []);

  return {
    panelRef,
    size,
    dragging,
    reset,
    handleProps: {
      role: 'separator',
      tabIndex: 0,
      'aria-orientation': direction === 'horizontal' ? 'vertical' : 'horizontal',
      'aria-valuenow': Math.round(size),
      'aria-valuemin': minSize,
      'aria-label': 'Resize panel',
      onPointerDown,
      onKeyDown,
      onDoubleClick: reset,
    } as ResizablePanel['handleProps'],
  };
}
