import { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';

import { useTheme } from '@/theme';

import { Icon, type IconName } from './Icon';
import { Text } from './Text';

/** A glass filter pill. Selected reads as the signal colour; nothing else does. */
export function Chip({
  label,
  selected,
  onPress,
  icon,
  swatch,
}: {
  label: string;
  selected?: boolean;
  onPress?: () => void;
  icon?: IconName;
  /** A dot of colour before the label — a platform, a state. */
  swatch?: string;
}) {
  'use no memo';
  const theme = useTheme();
  const [pressed, setPressed] = useState(false);
  const c = theme.colors;
  const on = !!selected;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: on }}
      accessibilityLabel={label}
      onPress={onPress}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      style={[
        styles.chip,
        {
          borderRadius: theme.radius.pill,
          paddingHorizontal: theme.spacing.md,
          backgroundColor: on ? c.signal : pressed ? c.glass.fillRaised : c.glass.fill,
          borderColor: on ? c.signal : c.glass.border,
        },
      ]}
    >
      <View style={[styles.row, { gap: 6 }]}>
        {swatch ? <View style={[styles.swatch, { backgroundColor: swatch }]} /> : icon ? <Icon name={icon} size={14} color={on ? c.onSignal : c.textDim} /> : <View />}
        <Text variant="caption" color={on ? 'onSignal' : 'dim'} numberOfLines={1}>
          {label}
        </Text>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  chip: { height: 34, borderWidth: 1, justifyContent: 'center' },
  row: { flexDirection: 'row', alignItems: 'center' },
  swatch: { width: 8, height: 8, borderRadius: 4 },
});
