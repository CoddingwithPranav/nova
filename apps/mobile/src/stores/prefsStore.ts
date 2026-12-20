import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

/** 0 is very slow, 1 is fast — a position on Settings → Widgets' slider. */
export type WidgetSpeed = number;

/** Where the store persists — read directly by the headless widget task, which has no store. */
export const PREFS_STORAGE_KEY = 'nova.prefs';

/**
 * Per-phone conveniences — nothing the lab needs to know. AsyncStorage is
 * fine for these (they are not secrets); a failed read just means defaults.
 */
interface PrefsState {
  /** Move Nova onto a Bluetooth headset the moment one connects. */
  preferBluetooth: boolean;
  /** The route the operator last picked by hand, re-applied when it returns. */
  preferredRouteId: string | null;
  /** What the voice screen draws: the hologram or the brain, as on the web. */
  novaView: 'orb' | 'brain';
  /** The voice screen's scene height, set by dragging the line under it. */
  voiceSceneHeight: number;
  setVoiceSceneHeight: (height: number) => void;
  /** How fast the home-screen orb and brain widgets move. */
  widgetSpeed: { orb: WidgetSpeed; brain: WidgetSpeed };
  setWidgetSpeed: (widget: 'orb' | 'brain', speed: WidgetSpeed) => void;
  setPreferBluetooth: (value: boolean) => void;
  setNovaView: (value: 'orb' | 'brain') => void;
  setPreferredRouteId: (value: string | null) => void;
  /** The tools last run from this phone, newest first — the Tools tab's Recent row. */
  recentTools: string[];
  noteToolRun: (toolId: string) => void;
}

export const usePrefsStore = create<PrefsState>()(
  persist(
    (set) => ({
      preferBluetooth: true,
      preferredRouteId: null,
      novaView: 'orb',
      widgetSpeed: { orb: 0.5, brain: 0.5 },
      voiceSceneHeight: 320,
      setVoiceSceneHeight: (height) => set({ voiceSceneHeight: height }),
      setWidgetSpeed: (widget, speed) => set((state) => ({ widgetSpeed: { ...state.widgetSpeed, [widget]: speed } })),
      setNovaView: (value) => set({ novaView: value }),
      setPreferBluetooth: (value) => set({ preferBluetooth: value }),
      setPreferredRouteId: (value) => set({ preferredRouteId: value }),
      recentTools: [],
      noteToolRun: (toolId) => set((state) => ({ recentTools: [toolId, ...(state.recentTools ?? []).filter((id) => id !== toolId)].slice(0, 6) })),
    }),
    {
      name: PREFS_STORAGE_KEY,
      storage: createJSONStorage(() => AsyncStorage),
      version: 1,
      // Version 0 stored the speed as slow / normal / fast.
      migrate: (persisted, version) => {
        const state = (persisted ?? {}) as Record<string, unknown>;
        if (version < 1) {
          const old = (state['widgetSpeed'] ?? {}) as Record<string, unknown>;
          const map: Record<string, number> = { slow: 0.25, normal: 0.5, fast: 0.85 };
          state['widgetSpeed'] = {
            orb: typeof old['orb'] === 'string' ? (map[old['orb']] ?? 0.5) : 0.5,
            brain: typeof old['brain'] === 'string' ? (map[old['brain']] ?? 0.5) : 0.5,
          };
        }
        return state as unknown as PrefsState;
      },
    },
  ),
);
