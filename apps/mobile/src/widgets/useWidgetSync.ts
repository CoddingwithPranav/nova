import { useEffect, useRef } from 'react';
import { AppState, Platform } from 'react-native';

import { useAuthStore } from '@/stores/authStore';
import { useNovaStore } from '@/stores/novaStore';
import { useTheme } from '@/theme';

import { setWidgetOrb } from './data';
import { refreshWidgets } from './task';

/** Redraw no more often than this from the app; Android's own period is 30 min. */
const MIN_GAP_MS = 60_000;

/**
 * Keeps the home-screen widgets current while the app is in use: on sign-in,
 * each time it comes to the foreground, and when the theme changes. A widget
 * the app never touched would otherwise wait up to Android's 30 minutes.
 */
export function useWidgetSync(): void {
  const token = useAuthStore((s) => s.token);
  const themeId = useTheme().id;
  const last = useRef(0);

  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const sync = (force = false) => {
      if (!force && Date.now() - last.current < MIN_GAP_MS) return;
      last.current = Date.now();
      void (async () => {
        // A voice session that ended with the app (a crash, a swipe away)
        // never said so; with voice off now, the orb is at rest.
        if (!useNovaStore.getState().voiceOn) await setWidgetOrb('idle');
        await refreshWidgets();
      })();
    };
    sync(true);
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') sync();
    });
    return () => subscription.remove();
  }, [token, themeId]);
}
