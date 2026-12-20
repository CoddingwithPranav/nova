'use client';

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import {
  DEFAULT_THEME_ID,
  resolveThemeId,
  THEME_STORAGE_KEY,
  THEMES,
  themeById,
  type Theme,
} from '@homelab/shared';
import { api, request } from '@/lib/api';

const myPreferences = {
  get: () => request<{ theme: string | null }>('/me/preferences'),
  put: (theme: string | null) => request<{ theme: string | null }>('/me/preferences', { method: 'PUT', body: JSON.stringify({ theme }) }),
};

interface ThemeApi {
  themeId: string;
  theme: Theme;
  themes: readonly Theme[];
  setThemeId: (id: string) => void;
}

const ThemeContext = createContext<ThemeApi | null>(null);

/**
 * The chosen palette — each person's own (operator, 2026-11-01: "make the
 * theme user based"), shared between their dashboard and their phone.
 *
 * It is the account's `UserPreference.theme`; the lab's `appearance` setting
 * is only the default for someone who has not chosen one.
 * localStorage still holds a copy, because the boot script paints from it
 * before anything can be fetched; the setting is read on load and whenever
 * the tab regains focus, and written whenever a theme is chosen.
 *
 * The attribute itself is written before the first paint by the boot script in
 * the root layout; this provider starts from what that script already decided
 * rather than reading storage a second time, which is also what keeps the
 * first render identical to the server's.
 */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const [themeId, setStateThemeId] = useState<string>(DEFAULT_THEME_ID);

  useEffect(() => {
    setStateThemeId(resolveThemeId(document.documentElement.dataset.theme));
  }, []);

  /** Paints a theme and caches it for the next first paint. */
  const apply = useCallback((id: string) => {
    const resolved = resolveThemeId(id);
    document.documentElement.dataset.theme = resolved;
    setStateThemeId(resolved);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, resolved);
    } catch {
      // Private mode, or site data blocked. The theme still applies for the
      // session; it simply will not be here next time.
    }
    return resolved;
  }, []);

  const setThemeId = useCallback(
    (id: string) => {
      const resolved = apply(id);
      // This person's copy, so their phone follows and nobody else's changes.
      // A failure (signed out, offline) leaves this browser's choice standing.
      void myPreferences.put(resolved).catch(() => undefined);
    },
    [apply],
  );

  // Your saved theme wins over this browser's cache, and the lab's default
  // over nothing: read on load, and again when the tab comes back, since the
  // phone may have changed it meanwhile.
  useEffect(() => {
    const sync = () => {
      void myPreferences
        .get()
        .then(async (mine) => mine.theme ?? (await api.settings.lab.get()).appearance?.theme ?? null)
        .then((theme) => {
          if (theme && theme !== document.documentElement.dataset.theme) apply(theme);
        })
        .catch(() => undefined);
    };
    sync();
    const onVisible = () => {
      if (document.visibilityState === 'visible') sync();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [apply]);

  // A second tab is a second view of the same lab, and a palette that differs
  // between them is the sort of thing that makes someone doubt what they are
  // reading. `storage` only fires in the tabs that did not write.
  useEffect(() => {
    const follow = (event: StorageEvent) => {
      if (event.key !== THEME_STORAGE_KEY) return;
      const resolved = resolveThemeId(event.newValue);
      document.documentElement.dataset.theme = resolved;
      setStateThemeId(resolved);
    };
    window.addEventListener('storage', follow);
    return () => window.removeEventListener('storage', follow);
  }, []);

  const theme = themeById(themeId) ?? themeById(DEFAULT_THEME_ID)!;

  return (
    <ThemeContext.Provider value={{ themeId, theme, themes: THEMES, setThemeId }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme(): ThemeApi {
  const api = useContext(ThemeContext);
  if (!api) throw new Error('useTheme must be used inside ThemeProvider');
  return api;
}
