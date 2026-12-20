import * as Haptics from 'expo-haptics';
import { useCallback, useState, type ReactNode } from 'react';
import { ActivityIndicator, StyleSheet, View, type ViewStyle } from 'react-native';
import { Pressable, type PressableProps } from 'react-native-gesture-handler';

import { useTheme, type Theme } from '@/theme';

import { Text } from './Text';

/**
 * Themed button — zivochat's, on the lab's tokens.
 *
 * RNGH Pressable, never react-native's (RN 0.85 + React 19 + Fabric crash,
 * "forEach of null"); exactly one non-null child under it; no `transform:
 * undefined` (Fabric coerces it to null and `processTransform` crashes).
 */
type Variant = 'primary' | 'secondary' | 'ghost' | 'destructive';
type PressableEvent = Parameters<NonNullable<PressableProps['onPressIn']>>[0];

export interface ButtonProps extends Omit<PressableProps, 'style' | 'children'> {
  label: string;
  variant?: Variant;
  size?: 'md' | 'sm';
  leftIcon?: ReactNode;
  fullWidth?: boolean;
  loading?: boolean;
  style?: ViewStyle;
}

export function Button({
  label,
  variant = 'primary',
  size = 'md',
  leftIcon,
  fullWidth,
  loading,
  disabled,
  style,
  onPressIn,
  onPressOut,
  ...rest
}: ButtonProps) {
  'use no memo';
  const theme = useTheme();
  const isDisabled = !!(disabled || loading);
  const isLoading = !!loading;
  const [pressed, setPressed] = useState(false);

  const handlePressIn = useCallback(
    (event: PressableEvent) => {
      setPressed(true);
      if (process.env.EXPO_OS === 'ios') void Haptics.selectionAsync().catch(() => undefined);
      onPressIn?.(event);
    },
    [onPressIn],
  );
  const handlePressOut = useCallback(
    (event: PressableEvent) => {
      setPressed(false);
      onPressOut?.(event);
    },
    [onPressOut],
  );

  const base: ViewStyle = {
    height: size === 'md' ? 50 : 38,
    paddingHorizontal: size === 'md' ? theme.spacing.lg : theme.spacing.md,
    borderRadius: theme.radius.pill,
    minWidth: 64,
    opacity: isDisabled ? 0.45 : 1,
    ...(fullWidth ? { width: '100%' } : null),
  };
  const fg = variant === 'primary' || variant === 'destructive' ? 'onSignal' : 'text';

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: isDisabled, busy: isLoading }}
      disabled={isDisabled}
      onPressIn={handlePressIn}
      onPressOut={handlePressOut}
      style={[styles.shared, base, variantStyle(variant, theme, pressed), style]}
      {...rest}
    >
      <View style={[styles.row, { gap: theme.spacing.sm }]}>
        {isLoading ? <ActivityIndicator size="small" color={fg === 'onSignal' ? theme.colors.onSignal : theme.colors.text} /> : leftIcon ?? <View />}
        <Text variant={size === 'md' ? 'bodyStrong' : 'caption'} color={fg} numberOfLines={1}>
          {label}
        </Text>
      </View>
    </Pressable>
  );
}

function variantStyle(variant: Variant, theme: Theme, pressed: boolean): ViewStyle {
  const press: ViewStyle = pressed ? { transform: [{ scale: 0.97 }] } : {};
  const c = theme.colors;
  switch (variant) {
    case 'primary':
      return { backgroundColor: pressed ? c.signalDim : c.signal, ...theme.glow(c.signal, 0.4), ...press };
    case 'secondary':
      return { backgroundColor: pressed ? c.glass.fillRaised : c.glass.fill, borderWidth: 1, borderColor: c.glass.border, ...press };
    case 'ghost':
      return { backgroundColor: pressed ? c.glass.fill : 'transparent', ...press };
    case 'destructive':
      return { backgroundColor: c.state.failed, opacity: pressed ? 0.9 : 1, ...press };
  }
}

const styles = StyleSheet.create({
  shared: { justifyContent: 'center' },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center' },
});
