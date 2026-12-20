import { useState } from 'react';
import { StyleSheet, View, type ViewStyle } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';

import { useTheme } from '@/theme';

import { Icon, type IconName } from './Icon';

/** A round icon-only button. 44 pt — the smallest target a thumb hits reliably. */
export function IconButton({
  icon,
  label,
  onPress,
  tone = 'plain',
  size = 44,
  disabled,
  style,
}: {
  icon: IconName;
  label: string;
  onPress: () => void;
  tone?: 'plain' | 'signal' | 'danger' | 'raised';
  size?: number;
  disabled?: boolean;
  style?: ViewStyle;
}) {
  'use no memo';
  const theme = useTheme();
  const [pressed, setPressed] = useState(false);
  const c = theme.colors;
  const bg = { plain: 'transparent', raised: c.glass.fill, signal: c.signal, danger: c.state.failed }[tone];
  const fg = tone === 'signal' || tone === 'danger' ? c.onSignal : c.text;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled }}
      disabled={!!disabled}
      onPress={onPress}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      hitSlop={6}
      style={[
        styles.base,
        { width: size, height: size, borderRadius: size / 2, backgroundColor: pressed && (tone === 'plain' || tone === 'raised') ? c.glass.fillRaised : bg },
        tone === 'raised' ? { borderWidth: 1, borderColor: c.glass.border } : null,
        tone === 'signal' ? theme.glow(c.signal, 0.45) : null,
        pressed ? { transform: [{ scale: 0.94 }] } : null,
        { opacity: disabled ? 0.4 : pressed ? 0.85 : 1 },
        style,
      ]}
    >
      <View>
        <Icon name={icon} size={Math.round(size * 0.46)} color={fg} />
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({ base: { alignItems: 'center', justifyContent: 'center' } });
