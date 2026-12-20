/**
 * Where a floating panel sits, and how it is kept reachable.
 *
 * A remembered position is a trap the moment the window changes: a panel put
 * in the corner of a wide external monitor and reopened on a laptop is off
 * screen, and a panel whose title bar is off screen cannot be dragged back —
 * the layout is then permanently broken with no way to fix it from the UI.
 *
 * So a stored rectangle is never trusted. It is clamped on every read, against
 * the viewport as it is now, with the rule that **the drag handle must stay
 * reachable** — not the whole panel, which would forbid the perfectly ordinary
 * act of pushing something half off the edge.
 *
 * Here rather than in the dashboard for the reason `themes.ts` is: the
 * dashboard has nowhere to put a test, and "reopened on a smaller screen" is
 * not a case anyone reproduces by hand.
 */

export interface PanelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Viewport {
  width: number;
  height: number;
}

/** How much of a panel must remain on screen, in pixels. */
export const PANEL_KEEP_VISIBLE = 80;

/** Nothing smaller than this is usable, whatever a stored value claims. */
export const PANEL_MIN_WIDTH = 240;
export const PANEL_MIN_HEIGHT = 120;

/**
 * Bring a rectangle back inside a viewport.
 *
 * Size is clamped first: a panel wider than the window cannot then be
 * positioned sensibly, and clamping position against a bad size produces a
 * panel pinned to the left edge at full width.
 */
export function clampPanel(rect: PanelRect, viewport: Viewport): PanelRect {
  const width = Math.max(PANEL_MIN_WIDTH, Math.min(rect.width, viewport.width));
  const height = Math.max(PANEL_MIN_HEIGHT, Math.min(rect.height, viewport.height));

  // The left edge may go negative — pushing a panel off the left is ordinary —
  // but never so far that less than `PANEL_KEEP_VISIBLE` of it remains.
  const minX = PANEL_KEEP_VISIBLE - width;
  const maxX = viewport.width - PANEL_KEEP_VISIBLE;

  // The top is different: a title bar dragged above the top edge is gone for
  // good, because the only thing that moves a panel is the bar itself.
  const minY = 0;
  const maxY = viewport.height - PANEL_KEEP_VISIBLE;

  return {
    width,
    height,
    x: Math.round(Math.max(minX, Math.min(rect.x, maxX))),
    y: Math.round(Math.max(minY, Math.min(rect.y, maxY))),
  };
}

/**
 * Read a rectangle that was written by an older version, a different screen,
 * or a browser that handed back nonsense. Anything unparseable falls back
 * rather than throwing: a corrupt layout must never stop the surface opening.
 */
export function parsePanelRect(raw: string | null, fallback: PanelRect): PanelRect {
  if (!raw) return fallback;

  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return fallback;

    const record = value as Record<string, unknown>;
    const numbers = (['x', 'y', 'width', 'height'] as const).map((key) => record[key]);
    if (!numbers.every((entry) => typeof entry === 'number' && Number.isFinite(entry))) {
      return fallback;
    }

    const [x, y, width, height] = numbers as number[];
    return { x: x!, y: y!, width: width!, height: height! };
  } catch {
    return fallback;
  }
}
