import AsyncStorage from '@react-native-async-storage/async-storage';
import { THEME_STORAGE_KEY } from '@homelab/shared';
import { Appearance } from 'react-native';

import { LAB_THEME_CACHE_KEY, parseStoredChoice, resolveChoice } from '@/theme/choice';
import { colorsOf, type ThemeColors } from '@/theme/tokens';

/**
 * The phone's theme, resolved without React: a widget update runs headless.
 * The same two stored values `ThemeProvider` reads, so a widget wears what the
 * app wears — never a literal colour.
 */
export async function widgetColors(): Promise<ThemeColors> {
  let stored: string | null = null;
  let labThemeId: string | null = null;
  try {
    const pairs = await AsyncStorage.multiGet([THEME_STORAGE_KEY, LAB_THEME_CACHE_KEY]);
    stored = pairs[0]?.[1] ?? null;
    labThemeId = pairs[1]?.[1] ?? null;
  } catch {
    // The default theme, then.
  }
  return colorsOf(resolveChoice(parseStoredChoice(stored), Appearance.getColorScheme(), labThemeId));
}
