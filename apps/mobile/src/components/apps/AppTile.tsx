import { memo } from 'react';
import { StyleSheet, View } from 'react-native';

import { Text } from '@/components/primitives';
import { appInitial } from '@/lib/apps/files';
import { useTheme, withAlpha } from '@/theme';

/** A saved app's icon: its first letter on the theme's accent. Drawn, never fetched. */
export const AppTile = memo(function AppTile({ name, size = 56 }: { name: string; size?: number }) {
  const theme = useTheme();
  return (
    <View style={[styles.tile, { width: size, height: size, borderRadius: size * 0.28, backgroundColor: withAlpha(theme.colors.signal, 0.15), borderColor: withAlpha(theme.colors.signal, 0.35) }]}>
      <Text variant="title" style={{ color: theme.colors.signal, fontSize: size * 0.42 }}>
        {appInitial(name)}
      </Text>
    </View>
  );
});

const styles = StyleSheet.create({
  tile: { alignItems: 'center', justifyContent: 'center', borderWidth: StyleSheet.hairlineWidth },
});
