import { requireOptionalNativeModule } from 'expo';

/**
 * The animated home-screen widgets (Kotlin, `android/`). JavaScript only sends
 * the state; the frames are drawn natively and flipped by the launcher.
 */
interface NativeNovaWidgets {
  update(json: string, orbOnly: boolean): void;
  saveFrame(set: string, version: number, index: number, png: string): void;
  framesDone(set: string, version: number, count: number): void;
  widgetCount(): number;
}

const native = requireOptionalNativeModule<NativeNovaWidgets>('NovaWidgets');

export interface NovaWidgetsState {
  signedIn: boolean;
  orb: string;
  approvals: number;
  at: string | null;
  colors: Record<string, string>;
  /** Milliseconds per frame. */
  orbInterval: number;
  brainInterval: number;
  brain: {
    nodes: Array<[number, number, number, string]>;
    edges: Array<[number, number]>;
    counts: { fact: number; tool: number; doc: number };
  } | null;
}

export const NovaWidgets = {
  available: native !== null,
  /** `orbOnly` for a voice-state change: the orb swaps frame sets and nothing else is redrawn. */
  update: (state: NovaWidgetsState, orbOnly = false): void => native?.update(JSON.stringify(state), orbOnly),
  /** One frame recorded from the app's own orb or brain scene (base64 PNG). */
  saveFrame: (set: string, version: number, index: number, png: string): void => native?.saveFrame(set, version, index, png),
  framesDone: (set: string, version: number, count: number): void => native?.framesDone(set, version, count),
  /** How many orb and brain widgets are on home screens — nothing is recorded for none. */
  widgetCount: (): number => native?.widgetCount() ?? 0,
};
