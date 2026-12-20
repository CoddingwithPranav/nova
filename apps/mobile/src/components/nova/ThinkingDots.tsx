import { useEffect } from 'react';
import { StyleSheet, View } from 'react-native';
import Animated, { cancelAnimation, useAnimatedStyle, useSharedValue, withDelay, withRepeat, withTiming } from 'react-native-reanimated';

import { useTheme } from '@/theme';

function Dot({ delay }: { delay: number }) {
  const theme = useTheme();
  const phase = useSharedValue(0.3);
  useEffect(() => {
    phase.value = withDelay(delay, withRepeat(withTiming(1, { duration: 520 }), -1, true));
    return () => cancelAnimation(phase);
  }, [delay, phase]);
  const style = useAnimatedStyle(() => ({ opacity: phase.value, transform: [{ translateY: (1 - phase.value) * 3 }] }));
  return <Animated.View style={[styles.dot, { backgroundColor: theme.colors.signal }, style]} />;
}

/** Nova is thinking — three dots, before the first word arrives. */
export function ThinkingDots() {
  return (
    <View style={styles.row} accessibilityLabel="Nova is thinking">
      <Dot delay={0} />
      <Dot delay={160} />
      <Dot delay={320} />
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', gap: 6, paddingVertical: 8 },
  dot: { width: 7, height: 7, borderRadius: 4 },
});
