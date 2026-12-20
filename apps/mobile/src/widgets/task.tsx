'use no memo';

import { requestWidgetUpdate, type WidgetTaskHandler } from 'react-native-android-widget';

import AsyncStorage from '@react-native-async-storage/async-storage';

import { NovaWidgets } from '@modules/nova-widgets';
import { PREFS_STORAGE_KEY } from '@/stores/prefsStore';

import { cachedWidgetData, fetchWidgetData, setWidgetOrb, type WidgetData } from './data';
import type { OrbState } from './draw';
import { widgetColors } from './theme';
import { PerformanceWidget, WIDGET_NAMES } from './widgets';
import type { ThemeColors } from '@/theme/tokens';

/**
 * The home-screen widgets' runtime.
 *
 * Two kinds. Performance is a `react-native-android-widget` (a still chart,
 * drawn here). The orb and the brain are native (`modules/nova-widgets`):
 * they animate, which only frames flipped by the launcher can do, so here
 * they are only *sent their state* and draw themselves.
 *
 * Android calls `widgetTaskHandler` headless — on add, on its 30-minute
 * update, on a resize — and the app calls `refreshWidgets` when it already
 * knows something changed (the voice state, a review decided). Each draws the
 * cached data first, then the lab's fresh answer, so a widget is never blank
 * while the network is slow.
 */

function render(colors: ThemeColors, data: WidgetData, width: number) {
  return <PerformanceWidget colors={colors} data={data} width={width} />;
}

/** Frames in one loop, as recorded (`WidgetFrameCapture`) and laid out (`modules/nova-widgets`). */
export const WIDGET_FRAMES = { orb: 72, brain: 36 } as const;

/** One loop's length at each end of the slider: the orb breathes, the brain turns once. */
const LOOP_SECONDS = { orb: { slow: 12, fast: 1 }, brain: { slow: 40, fast: 4 } } as const;

/**
 * The orb always flips at ~24 frames a second. Its slider sets how far it
 * swings (`orbSway`), baked into the frames when they are recorded — a slower
 * flip is what made it stutter, a smaller swing is what makes it calm.
 */
export const ORB_INTERVAL_MS = 42;

/** Radians the orb's globe and rings swing through, from the slider: a drift at 0, lively at 1. */
export function orbSway(speed: number): number {
  const t = Math.min(1, Math.max(0, speed));
  return 0.06 + 0.9 * Math.pow(t, 1.5);
}

/**
 * Milliseconds per frame for a slider position. The orb's is fixed (see
 * above); the brain's loop length is on a log scale, so the slow half is not
 * wasted on imperceptible differences, and never below 30 ms.
 */
export function frameInterval(widget: 'orb' | 'brain', speed: number): number {
  if (widget === 'orb') return ORB_INTERVAL_MS;
  const { slow, fast } = LOOP_SECONDS[widget];
  const t = Math.min(1, Math.max(0, speed));
  const seconds = slow * Math.pow(fast / slow, t);
  return Math.max(30, Math.round((seconds * 1000) / WIDGET_FRAMES[widget]));
}

/**
 * The chosen speeds, read from the prefs store's own storage: this also runs
 * headless, where the store has not rehydrated and would report the defaults.
 */
async function widgetIntervals(): Promise<{ orb: number; brain: number }> {
  let speed: { orb?: unknown; brain?: unknown } = {};
  try {
    const raw = await AsyncStorage.getItem(PREFS_STORAGE_KEY);
    speed = (raw ? (JSON.parse(raw) as { state?: { widgetSpeed?: typeof speed } }).state?.widgetSpeed : undefined) ?? {};
  } catch {
    // The defaults, then.
  }
  return {
    orb: frameInterval('orb', typeof speed.orb === 'number' ? speed.orb : 0.5),
    brain: frameInterval('brain', typeof speed.brain === 'number' ? speed.brain : 0.5),
  };
}

/** The animated widgets' state: the same data, the theme as hex tokens, and the speeds. */
async function pushNative(colors: ThemeColors, data: WidgetData, orbOnly = false): Promise<void> {
  const intervals = await widgetIntervals();
  NovaWidgets.update({
    orbInterval: intervals.orb,
    brainInterval: intervals.brain,
    signedIn: data.signedIn,
    orb: data.orb,
    approvals: data.approvals,
    at: data.at,
    colors: {
      ink: colors.ink,
      panel: colors.panel,
      line: colors.line,
      lineBright: colors.lineBright,
      text: colors.text,
      textDim: colors.textDim,
      textFaint: colors.textFaint,
      signal: colors.signal,
      signalDim: colors.signalDim,
      waiting: colors.state.waiting,
      tool: colors.category.ai,
    },
    brain: data.brain
      ? {
          nodes: data.brain.nodes.map((node) => [node.x, node.y, node.z, node.kind] as [number, number, number, string]),
          edges: data.brain.edges,
          counts: data.brain.counts,
        }
      : null,
  }, orbOnly);
}

export const widgetTaskHandler: WidgetTaskHandler = async ({ widgetInfo, widgetAction, renderWidget }) => {
  if (widgetAction === 'WIDGET_DELETED' || widgetAction === 'WIDGET_CLICK') return;
  const colors = await widgetColors();
  const { width } = widgetInfo;
  renderWidget(render(colors, await cachedWidgetData(), width));
  if (widgetAction === 'WIDGET_RESIZED') return;
  // Performance's 30-minute update is also when the orb and brain hear from the lab.
  const data = await fetchWidgetData();
  renderWidget(render(colors, data, width));
  await pushNative(colors, data);
};

async function redraw(data: WidgetData, orbOnly = false): Promise<void> {
  const colors = await widgetColors();
  await pushNative(colors, data, orbOnly);
  if (orbOnly) return;
  await requestWidgetUpdate({
    widgetName: WIDGET_NAMES.performance,
    renderWidget: (info) => render(colors, data, info.width),
  }).catch(() => undefined);
}

/** From the app: fetch and redraw every widget on the home screen. */
export async function refreshWidgets(): Promise<void> {
  await redraw(await fetchWidgetData()).catch(() => undefined);
}

/** From the app: the widgets redrawn from what they already have — a speed or theme change, no network. */
export async function restyleWidgets(): Promise<void> {
  await redraw(await cachedWidgetData()).catch(() => undefined);
}

/** From the app: the orb follows voice mode without asking the lab anything. */
export async function showOrbState(orb: OrbState): Promise<void> {
  await redraw(await setWidgetOrb(orb), true).catch(() => undefined);
}
