import { useState, type ReactNode } from 'react';
import { StyleSheet, View, type ViewStyle } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';

import { useTheme } from '@/theme';

/**
 * A glass panel — the lab's surface: a translucent fill the ambient glow
 * shows through, and a hairline that catches the light. No blur: a list of
 * cards each blurring what is behind it is the costliest thing a phone can
 * be asked to draw. Pressable when given `onPress`.
 */
export function Card({
  children,
  onPress,
  raised,
  padded = true,
  style,
  accessibilityLabel,
}: {
  children: ReactNode;
  onPress?: () => void;
  raised?: boolean;
  padded?: boolean;
  style?: ViewStyle;
  accessibilityLabel?: string;
}) {
  'use no memo';
  const theme = useTheme();
  const [pressed, setPressed] = useState(false);
  const surface: ViewStyle = {
    backgroundColor: raised ? theme.colors.glass.fillRaised : theme.colors.glass.fill,
    borderColor: theme.colors.glass.border,
    borderWidth: StyleSheet.hairlineWidth * 2,
    borderRadius: theme.radius.xl,
    ...(padded ? { padding: theme.spacing.lg } : null),
  };
  if (!onPress) return <View style={[surface, style]}>{children}</View>;
  return (
    <Pressable
      accessibilityRole="button"
      {...(accessibilityLabel ? { accessibilityLabel } : {})}
      onPress={onPress}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      style={[surface, style, pressed ? { borderColor: theme.colors.signal, backgroundColor: theme.colors.glass.fillRaised, transform: [{ scale: 0.985 }] } : null]}
    >
      <View>{children}</View>
    </Pressable>
  );
}
