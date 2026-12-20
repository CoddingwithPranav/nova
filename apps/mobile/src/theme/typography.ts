/**
 * Type variants — zivochat's scale: Sora for display, Plus Jakarta Sans for
 * body. Numbers that sit in columns (views, bytes, durations) ask for
 * `tabular-nums` through the `numeric` variant so they do not jitter as they
 * update.
 */

export const fontFamilies = {
  display: {
    regular: 'Sora_400Regular',
    medium: 'Sora_500Medium',
    semibold: 'Sora_600SemiBold',
    bold: 'Sora_700Bold',
  },
  body: {
    regular: 'PlusJakartaSans_400Regular',
    medium: 'PlusJakartaSans_500Medium',
    semibold: 'PlusJakartaSans_600SemiBold',
    bold: 'PlusJakartaSans_700Bold',
  },
} as const;

export const typography = {
  display: { fontFamily: fontFamilies.display.bold, fontSize: 36, lineHeight: 42, letterSpacing: -0.5 },
  h1: { fontFamily: fontFamilies.display.bold, fontSize: 26, lineHeight: 32, letterSpacing: -0.3 },
  h2: { fontFamily: fontFamilies.display.semibold, fontSize: 20, lineHeight: 26, letterSpacing: -0.2 },
  title: { fontFamily: fontFamilies.body.semibold, fontSize: 17, lineHeight: 23 },
  body: { fontFamily: fontFamilies.body.regular, fontSize: 15, lineHeight: 22 },
  bodyStrong: { fontFamily: fontFamilies.body.semibold, fontSize: 15, lineHeight: 22 },
  caption: { fontFamily: fontFamilies.body.medium, fontSize: 13, lineHeight: 18 },
  micro: { fontFamily: fontFamilies.body.semibold, fontSize: 11, lineHeight: 14, letterSpacing: 0.4 },
  numeric: {
    fontFamily: fontFamilies.display.semibold,
    fontSize: 22,
    lineHeight: 28,
    fontVariant: ['tabular-nums'] as ['tabular-nums'],
  },
} as const;

export type TypographyVariant = keyof typeof typography;
export type Typography = typeof typography;
