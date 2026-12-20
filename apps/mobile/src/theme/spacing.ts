/**
 * Spacing, radius and layout scales — copied from zivochat's, which were tuned
 * on the same phones. Colours are not here: they come from the lab's theme
 * tokens (`tokens.ts`), so there is no second palette to keep in step.
 */

export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  '2xl': 32,
  '3xl': 48,
} as const;

export type SpacingToken = keyof typeof spacing;

export const radius = {
  sm: 8, // chips, badges
  md: 12, // buttons, inputs
  lg: 16, // list cards
  xl: 20, // panels, hero
  '2xl': 24, // sheet top corners
  pill: 9999, // avatar, FAB, circular
} as const;

export type RadiusToken = keyof typeof radius;

export const elevation = {
  none: {
    shadowColor: 'transparent',
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0,
    shadowRadius: 0,
    elevation: 0,
  },
  sm: { shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.12, shadowRadius: 6, elevation: 2 },
  md: { shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.18, shadowRadius: 12, elevation: 4 },
  lg: { shadowOffset: { width: 0, height: 8 }, shadowOpacity: 0.24, shadowRadius: 22, elevation: 8 },
} as const;

/**
 * A soft glow in a token colour. `boxShadow`, never `elevation`: Android draws
 * an elevation shadow as a black blob whatever colour it is asked for.
 */
export const glow = (color: string, strength = 0.35) =>
  ({
    boxShadow: `0px 0px 14px 1px ${color}${Math.round(strength * 255)
      .toString(16)
      .padStart(2, '0')}`,
  }) as const;

export const layout = {
  maxContentWidth: 800,
  maxChatWidth: 640,
  screenPadding: spacing.lg,
  tabBarHeight: 64,
} as const;
