import { LinearGradient } from 'expo-linear-gradient';
import { StyleSheet } from 'react-native';

import { Text } from '@/components/primitives';
import { useTheme } from '@/theme';

/** Nova's round avatar in the transcript: a ✦ on the signal's gradient. */
export function NovaAvatar({ size = 28 }: { size?: number }) {
  const theme = useTheme();
  const c = theme.colors;
  return (
    <LinearGradient
      colors={[c.signal, c.trace.gpu]}
      start={{ x: 0, y: 0 }}
      end={{ x: 1, y: 1 }}
      style={[styles.avatar, { width: size, height: size, borderRadius: size / 2 }]}
    >
      <Text style={{ color: c.onSignal, fontSize: size * 0.46, lineHeight: size * 0.6, fontWeight: '700' }}>✦</Text>
    </LinearGradient>
  );
}

const styles = StyleSheet.create({ avatar: { alignItems: 'center', justifyContent: 'center' } });
