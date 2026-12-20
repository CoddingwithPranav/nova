import { useEffect, useState } from 'react';
import { StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, { runOnJS, useAnimatedStyle, useSharedValue } from 'react-native-reanimated';

import { useTheme } from '@/theme';

/**
 * A 0–1 slider in the lab's tokens: drag or tap anywhere on the track.
 * `onChange` fires while dragging (for a live label), `onCommit` once on
 * release (for the work a value sets off).
 */
export function Slider({
  value,
  onChange,
  onCommit,
  accessibilityLabel,
}: {
  value: number;
  onChange?: (value: number) => void;
  onCommit: (value: number) => void;
  accessibilityLabel: string;
}) {
  'use no memo';
  const theme = useTheme();
  const c = theme.colors;
  const [width, setWidth] = useState(0);
  const position = useSharedValue(value);
  const trackWidth = useSharedValue(0);

  useEffect(() => {
    position.value = value;
  }, [value, position]);

  const at = (x: number) => {
    'worklet';
    return trackWidth.value > 0 ? Math.min(1, Math.max(0, x / trackWidth.value)) : 0;
  };
  const report = (next: number) => onChange?.(next);
  const commit = (next: number) => onCommit(next);

  const pan = Gesture.Pan()
    .minDistance(0)
    .onBegin((event) => {
      position.value = at(event.x);
      runOnJS(report)(position.value);
    })
    .onUpdate((event) => {
      position.value = at(event.x);
      runOnJS(report)(position.value);
    })
    .onFinalize(() => {
      runOnJS(commit)(position.value);
    });

  const fill = useAnimatedStyle(() => ({ width: position.value * trackWidth.value }));
  const thumb = useAnimatedStyle(() => ({ transform: [{ translateX: position.value * trackWidth.value - 11 }] }));

  const onLayout = (event: LayoutChangeEvent) => {
    setWidth(event.nativeEvent.layout.width);
    trackWidth.value = event.nativeEvent.layout.width;
  };

  return (
    <GestureDetector gesture={pan}>
      <View
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={accessibilityLabel}
        accessibilityValue={{ min: 0, max: 100, now: Math.round(value * 100) }}
        style={styles.hit}
        onLayout={onLayout}
      >
        <View style={[styles.track, { backgroundColor: c.line, width }]}>
          <Animated.View style={[styles.fill, { backgroundColor: c.signal }, fill]} />
        </View>
        <Animated.View style={[styles.thumb, { backgroundColor: c.signal, borderColor: c.panel }, thumb]} />
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  hit: { height: 36, justifyContent: 'center' },
  track: { height: 4, borderRadius: 2, overflow: 'hidden' },
  fill: { height: 4 },
  thumb: { position: 'absolute', left: 0, width: 22, height: 22, borderRadius: 11, borderWidth: 3 },
});
