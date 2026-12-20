import { DEFAULT_THEME_ID, THEMES, themeById, type Theme as LabTheme } from '@homelab/shared';

/**
 * What the phone shows: the **lab's** theme (the default — the one the
 * dashboard shows too, the `appearance` lab setting), or `system`, which
 * follows the phone between the default dark theme and the first light one.
 *
 * The lab's theme is what the operator asked for (2026-09-26): one look across
 * the web and the phone, chosen on either. `system` stays a per-phone choice,
 * because dark-at-night is about this screen, not the lab.
 *
 * Pure, so the rules — an unknown id falls back rather than blanking the app,
 * and every choice lands on a theme that exists — are tested.
 */
/** Where the lab's theme id is cached for the next cold start — and for the widgets, which run headless. */
export const LAB_THEME_CACHE_KEY = 'homelab.labTheme';

export const SYSTEM_CHOICE = 'system';
export const LAB_CHOICE = 'lab';
export type ThemeChoice = typeof SYSTEM_CHOICE | typeof LAB_CHOICE;

const FIRST_LIGHT = THEMES.find((theme) => theme.scheme === 'light');

export function resolveChoice(
  choice: string | null | undefined,
  os: string | null | undefined,
  labThemeId?: string | null,
): LabTheme {
  const fallback = themeById(DEFAULT_THEME_ID) ?? THEMES[0]!;
  if (choice === SYSTEM_CHOICE) {
    return os === 'light' && FIRST_LIGHT ? FIRST_LIGHT : fallback;
  }
  return (labThemeId ? themeById(labThemeId) : undefined) ?? fallback;
}

/** A stored value, read defensively: `system` is kept; anything else follows the lab. */
export function parseStoredChoice(value: string | null): ThemeChoice {
  return value === SYSTEM_CHOICE ? SYSTEM_CHOICE : LAB_CHOICE;
}
