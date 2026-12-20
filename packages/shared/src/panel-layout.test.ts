import { describe, expect, it } from 'vitest';
import {
  clampPanel,
  parsePanelRect,
  PANEL_KEEP_VISIBLE,
  PANEL_MIN_HEIGHT,
  PANEL_MIN_WIDTH,
  type PanelRect,
} from './panel-layout.js';

const screen = { width: 1440, height: 900 };
const rect = (over: Partial<PanelRect> = {}): PanelRect => ({
  x: 100,
  y: 100,
  width: 400,
  height: 300,
  ...over,
});

describe('clampPanel', () => {
  it('leaves a panel that already fits alone', () => {
    expect(clampPanel(rect(), screen)).toEqual(rect());
  });

  /**
   * The case this file exists for: a panel placed on a wide monitor and
   * reopened on a laptop. Off screen, and the only thing that moves a panel is
   * its title bar — so if that is off screen the layout cannot be repaired.
   */
  it('brings back a panel left on a larger screen', () => {
    const restored = clampPanel(rect({ x: 3_000, y: 1_800 }), screen);

    expect(restored.x).toBeLessThanOrEqual(screen.width - PANEL_KEEP_VISIBLE);
    expect(restored.y).toBeLessThanOrEqual(screen.height - PANEL_KEEP_VISIBLE);
  });

  it('allows pushing a panel off the left, but not out of reach', () => {
    const restored = clampPanel(rect({ x: -5_000 }), screen);

    expect(restored.x).toBe(PANEL_KEEP_VISIBLE - restored.width);
    // Whatever happens, this much is still grabbable.
    expect(restored.x + restored.width).toBeGreaterThanOrEqual(PANEL_KEEP_VISIBLE);
  });

  it('never lets the title bar go above the top edge', () => {
    // Up is not survivable the way left and right are: there is nothing above
    // the viewport to grab the bar from.
    expect(clampPanel(rect({ y: -400 }), screen).y).toBe(0);
  });

  it('refuses a size too small to use', () => {
    const restored = clampPanel(rect({ width: 10, height: 4 }), screen);

    expect(restored.width).toBe(PANEL_MIN_WIDTH);
    expect(restored.height).toBe(PANEL_MIN_HEIGHT);
  });

  it('shrinks a panel bigger than the window', () => {
    const restored = clampPanel(rect({ width: 9_000, height: 9_000 }), screen);

    expect(restored.width).toBe(screen.width);
    expect(restored.height).toBe(screen.height);
  });

  it('clamps size before position, so an oversized panel is still placeable', () => {
    const restored = clampPanel(rect({ x: 1_400, width: 9_000 }), screen);

    expect(restored.width).toBe(screen.width);
    expect(restored.x).toBeLessThanOrEqual(screen.width - PANEL_KEEP_VISIBLE);
  });

  it('survives a viewport smaller than the minimum panel', () => {
    const restored = clampPanel(rect(), { width: 120, height: 90 });

    expect(Number.isFinite(restored.x)).toBe(true);
    expect(Number.isFinite(restored.y)).toBe(true);
  });
});

describe('parsePanelRect', () => {
  const fallback = rect();

  it('reads a rectangle it wrote', () => {
    expect(parsePanelRect(JSON.stringify(rect({ x: 7 })), fallback)).toEqual(rect({ x: 7 }));
  });

  it('falls back rather than throwing on anything unreadable', () => {
    // A corrupt layout must never be the reason the surface will not open.
    for (const raw of [null, '', 'not json', '{}', '[]', 'null', '{"x":1}', '{"x":"a","y":1,"width":2,"height":3}']) {
      expect(parsePanelRect(raw, fallback)).toEqual(fallback);
    }
  });

  it('rejects a rectangle carrying NaN or Infinity', () => {
    expect(parsePanelRect('{"x":null,"y":0,"width":1,"height":1}', fallback)).toEqual(fallback);
  });
});
