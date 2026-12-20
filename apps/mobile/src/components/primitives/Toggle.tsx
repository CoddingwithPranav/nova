import { useEffect } from 'react';
import { StyleSheet, View } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';
import Animated, { interpolateColor, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';

import { useTheme } from '@/theme';

import { Text } from './Text';

const TRACK_W = 46;
const TRACK_H = 26;
const THUMB = 22;

/**
 * A labelled pill switch: the track fills with the signal colour and the
 * thumb slides, on the UI thread. The whole row is the target, not only the
 * 46-point track.
 */
export function Toggle({
  label,
  detail,
  value,
  onChange,
  disabled,
}: {
  label: string;
  detail?: string;
  value: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
}) {
  'use no memo';
  const theme = useTheme();
  const c = theme.colors;
  const on = useSharedValue(value ? 1 : 0);
  useEffect(() => {
    on.value = withTiming(value ? 1 : 0, { duration: 180 });
  }, [value, on]);
  const off = c.glass.border;
  const lit = c.signal;
  const track = useAnimatedStyle(() => ({ backgroundColor: interpolateColor(on.value, [0, 1], [off, lit]) }));
  const thumb = useAnimatedStyle(() => ({ transform: [{ translateX: on.value * (TRACK_W - THUMB - 4) }] }));

  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: value, disabled: !!disabled }}
      disabled={!!disabled}
      onPress={() => onChange(!value)}
      style={[styles.target, { opacity: disabled ? 0.45 : 1 }]}
    >
      <View style={[styles.row, { gap: theme.spacing.md }]}>
        <View style={styles.copy}>
          <Text variant="bodyStrong">{label}</Text>
          {detail ? (
            <Text variant="caption" color="dim">
              {detail}
            </Text>
          ) : null}
        </View>
        <Animated.View style={[styles.track, track]}>
          <Animated.View style={[styles.thumb, { backgroundColor: c.text }, thumb]} />
        </Animated.View>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  target: { alignSelf: 'stretch' },
  row: { flexDirection: 'row', alignItems: 'center' },
  copy: { flex: 1, gap: 2 },
  track: { width: TRACK_W, height: TRACK_H, borderRadius: TRACK_H / 2, padding: 2, justifyContent: 'center' },
  thumb: { width: THUMB, height: THUMB, borderRadius: THUMB / 2 },
});
