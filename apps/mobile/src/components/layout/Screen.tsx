import type { ReactNode } from 'react';
import { StyleSheet, View, type ViewStyle } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useTheme } from '@/theme';

import { Ambient } from './Ambient';

/**
 * The page: the theme's ink with the ambient glow behind it, and the
 * status-bar inset unless a header takes it. `ambient={false}` for a screen
 * that paints its own ground edge to edge (a video, a WebView).
 */
export function Screen({
  children,
  style,
  top = true,
  ambient = 'page',
}: {
  children: ReactNode;
  style?: ViewStyle;
  top?: boolean;
  ambient?: 'page' | 'home' | false;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <View style={[styles.root, { backgroundColor: theme.colors.ink, paddingTop: top ? insets.top : 0 }, style]}>
      {ambient ? <Ambient variant={ambient} /> : null}
      {children}
    </View>
  );
}

const styles = StyleSheet.create({ root: { flex: 1 } });
