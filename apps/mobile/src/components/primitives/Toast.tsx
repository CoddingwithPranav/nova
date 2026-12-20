import { useEffect } from 'react';
import { StyleSheet } from 'react-native';
import Animated, { FadeInUp, FadeOutUp } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useToastStore } from '@/stores/toastStore';
import { useTheme } from '@/theme';

import { Text } from './Text';

const SHOWN_MS = 2200;

/** Mounted once at the root; draws whatever `toast()` last said, then lets it go. */
export function ToastHost() {
  const theme = useTheme();
  const c = theme.colors;
  const insets = useSafeAreaInsets();
  const message = useToastStore((s) => s.message);
  const tone = useToastStore((s) => s.tone);
  const seq = useToastStore((s) => s.seq);
  const hide = useToastStore((s) => s.hide);

  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(hide, SHOWN_MS);
    return () => clearTimeout(timer);
  }, [message, seq, hide]);

  if (!message) return null;
  const edge = tone === 'error' ? c.state.failed : tone === 'success' ? c.state.completed : c.signal;
  return (
    <Animated.View
      key={seq}
      entering={FadeInUp.duration(200)}
      exiting={FadeOutUp.duration(200)}
      pointerEvents="none"
      style={[
        styles.toast,
        { top: insets.top + theme.spacing.md, backgroundColor: c.glass.fillRaised, borderColor: edge },
        theme.glow(edge, 0.35),
      ]}
    >
      <Text variant="caption" numberOfLines={2}>
        {message}
      </Text>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  toast: {
    position: 'absolute',
    alignSelf: 'center',
    maxWidth: '86%',
    paddingHorizontal: 16,
    paddingVertical: 9,
    borderRadius: 999,
    borderWidth: 1,
    zIndex: 100,
    elevation: 100,
  },
});
