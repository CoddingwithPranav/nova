import { StyleSheet, View, type ViewStyle } from 'react-native';

import { contrastRatio } from '@homelab/shared';

import { useTheme } from '@/theme';

import { Text } from './Text';

/**
 * A count on the corner of a tile. Nothing at zero — an empty badge is noise.
 * `tone` picks the meaning: `alert` for something failed or waiting on you.
 */
export function Badge({ count, tone = 'signal', style }: { count: number; tone?: 'signal' | 'alert'; style?: ViewStyle }) {
  const theme = useTheme();
  const c = theme.colors;
  if (count <= 0) return null;
  const fill = tone === 'alert' ? c.state.failed : c.signal;
  const ink = contrastRatio(fill, c.ink) >= contrastRatio(fill, c.text) ? c.ink : c.text;
  return (
    <View pointerEvents="none" style={[styles.badge, { backgroundColor: fill, borderColor: c.ink }, theme.glow(fill, 0.5), style]}>
      <Text variant="micro" color="inherit" style={{ color: ink }} tabularNums>
        {count > 99 ? '99+' : String(count)}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {
    position: 'absolute',
    top: -6,
    right: -6,
    minWidth: 20,
    height: 20,
    borderRadius: 10,
    paddingHorizontal: 5,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
