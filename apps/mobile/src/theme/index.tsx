import AsyncStorage from '@react-native-async-storage/async-storage';
import { THEME_STORAGE_KEY, type LabSettings, type Theme as LabTheme } from '@homelab/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useColorScheme } from 'react-native';

import { LAB_CHOICE, LAB_THEME_CACHE_KEY, parseStoredChoice, resolveChoice, SYSTEM_CHOICE, type ThemeChoice } from './choice';
import { apiClient } from '@/api/client';
import { ENDPOINTS } from '@/api/endpoints';
import { useAuthStore } from '@/stores/authStore';
import { elevation, glow, layout, radius, spacing } from './spacing';
import { colorsOf, withAlpha, type ThemeColors } from './tokens';
import { typography } from './typography';

/**
 * THE theming system: `useTheme()`, and nothing else.
 *
 * The palette is one of the lab's twelve themes (`@homelab/shared` THEMES),
 * chosen per phone and kept in AsyncStorage under the dashboard's own key —
 * per device, like the dashboard's localStorage, because two screens need not
 * agree. A component never names a colour: it reads `theme.colors.*`, and a
 * literal hex opts that component out of every theme.
 */
export interface Theme {
  id: string;
  name: string;
  colors: ThemeColors;
  typography: typeof typography;
  spacing: typeof spacing;
  radius: typeof radius;
  elevation: typeof elevation;
  layout: typeof layout;
  glow: typeof glow;
  isDark: boolean;
}

function buildTheme(lab: LabTheme): Theme {
  return {
    id: lab.id,
    name: lab.name,
    colors: colorsOf(lab),
    typography,
    spacing,
    radius,
    elevation,
    layout,
    glow,
    isDark: lab.scheme === 'dark',
  };
}

interface ThemeState {
  theme: Theme;
  choice: ThemeChoice;
  /** The lab's theme id — what the phone shows unless it follows the system. */
  labThemeId: string | null;
  /** Pick a lab theme (shared with the dashboard) or `system` (this phone only). */
  choose: (next: string) => void;
}

const ThemeContext = createContext<ThemeState | null>(null);

/** The last lab theme seen, so a cold start paints it before the network answers. */

export function ThemeProvider({ children }: { children: ReactNode }) {
  const os = useColorScheme();
  const queryClient = useQueryClient();
  const signedIn = useAuthStore((s) => Boolean(s.token));
  const [choice, setChoiceState] = useState<ThemeChoice>(LAB_CHOICE);
  const [labThemeId, setLabThemeId] = useState<string | null>(null);

  useEffect(() => {
    // Storage can be unavailable; the app renders on the default theme regardless.
    AsyncStorage.multiGet([THEME_STORAGE_KEY, LAB_THEME_CACHE_KEY])
      .then((pairs) => {
        const stored = pairs[0]?.[1] ?? null;
        const cached = pairs[1]?.[1] ?? null;
        setChoiceState(parseStoredChoice(stored));
        if (cached) setLabThemeId(cached);
      })
      .catch(() => undefined);
  }, []);

  // The lab's theme, read with the rest of the lab settings (same query key as
  // the Settings screen), so a theme picked on the dashboard reaches the phone.
  const settings = useQuery({
    queryKey: ['settings', 'lab'],
    enabled: signedIn,
    queryFn: async () => (await apiClient.get<LabSettings>(ENDPOINTS.settings.lab)).data,
    staleTime: 60_000,
  });
  // Each person's own theme first (operator, 2026-11-01); the lab's only as the default.
  const mine = useQuery({
    queryKey: ['me', 'preferences'],
    enabled: signedIn,
    queryFn: async () => (await apiClient.get<{ theme: string | null }>(ENDPOINTS.me.preferences)).data,
    staleTime: 60_000,
  });
  const shared = mine.data?.theme ?? settings.data?.appearance?.theme ?? null;
  useEffect(() => {
    if (!shared) return;
    setLabThemeId(shared);
    AsyncStorage.setItem(LAB_THEME_CACHE_KEY, shared).catch(() => undefined);
  }, [shared]);

  const choose = useCallback(
    (next: string) => {
      if (next === SYSTEM_CHOICE) {
        setChoiceState(SYSTEM_CHOICE);
        AsyncStorage.setItem(THEME_STORAGE_KEY, SYSTEM_CHOICE).catch(() => undefined);
        return;
      }
      setChoiceState(LAB_CHOICE);
      setLabThemeId(next);
      AsyncStorage.multiSet([
        [THEME_STORAGE_KEY, LAB_CHOICE],
        [LAB_THEME_CACHE_KEY, next],
      ]).catch(() => undefined);
      // This person's copy, so their dashboard follows and nobody else's changes.
      void apiClient
        .put<{ theme: string | null }>(ENDPOINTS.me.preferences, { theme: next })
        .then((response) => queryClient.setQueryData(['me', 'preferences'], response.data))
        .catch(() => undefined);
    },
    [queryClient],
  );

  const value = useMemo<ThemeState>(
    () => ({ theme: buildTheme(resolveChoice(choice, os, labThemeId)), choice, labThemeId, choose }),
    [choice, os, labThemeId, choose],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

function useThemeState(): ThemeState {
  const state = useContext(ThemeContext);
  if (!state) throw new Error('useTheme() outside <ThemeProvider>');
  return state;
}

export function useTheme(): Theme {
  return useThemeState().theme;
}

/** The picker's view: what is chosen and how to change it. */
export function useThemeChoice(): Pick<ThemeState, 'choice' | 'labThemeId' | 'choose'> {
  const { choice, labThemeId, choose } = useThemeState();
  return { choice, labThemeId, choose };
}

export { buildTheme, LAB_CHOICE, SYSTEM_CHOICE, withAlpha };
export type { ThemeChoice, ThemeColors };
