import { Text as RNText, type TextProps as RNTextProps, type TextStyle } from 'react-native';

import { useTheme } from '@/theme';
import type { TypographyVariant } from '@/theme/typography';

export type TextColor = 'text' | 'dim' | 'faint' | 'signal' | 'onSignal' | 'failed' | 'completed' | 'inherit';

export interface TextProps extends RNTextProps {
  variant?: TypographyVariant;
  color?: TextColor;
  tabularNums?: boolean;
}

/** The only text component: a variant and a token, never a hand-rolled font. */
export function Text({ variant = 'body', color = 'text', tabularNums, style, maxFontSizeMultiplier = 1.3, ...rest }: TextProps) {
  const theme = useTheme();
  const c = theme.colors;
  const resolved: Record<Exclude<TextColor, 'inherit'>, string> = {
    text: c.text,
    dim: c.textDim,
    faint: c.textFaint,
    signal: c.signal,
    onSignal: c.onSignal,
    failed: c.state.failed,
    completed: c.state.completed,
  };
  const composed: TextStyle = {
    ...theme.typography[variant],
    ...(color === 'inherit' ? null : { color: resolved[color] }),
    ...(tabularNums ? { fontVariant: ['tabular-nums'] } : null),
  };
  return <RNText maxFontSizeMultiplier={maxFontSizeMultiplier} style={[composed, style]} {...rest} />;
}
