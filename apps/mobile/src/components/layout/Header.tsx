import { router } from 'expo-router';
import type { ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';

import { IconButton, Text } from '@/components/primitives';
import { useTheme } from '@/theme';

/**
 * A screen's title bar: optional back, title and subtitle, trailing actions.
 * `menu` adds the app drawer's grid at the end — on every screen the drawer
 * itself opens, so moving between them never means going home first.
 */
export function Header({
  title,
  subtitle,
  back,
  left,
  right,
  large,
  menu,
}: {
  title: string;
  subtitle?: string | null;
  back?: boolean;
  /** A leading action (the home screen's history button), where `back` would sit. */
  left?: ReactNode;
  right?: ReactNode;
  large?: boolean;
  menu?: boolean;
}) {
  const theme = useTheme();
  return (
    <View style={[styles.row, { paddingHorizontal: back || left ? theme.spacing.sm : theme.spacing.lg, paddingVertical: theme.spacing.sm, gap: theme.spacing.xs }]}>
      {back ? <IconButton icon="chevron-back" label="Back" tone="raised" size={40} onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))} /> : null}
      {!back && left ? left : null}
      <View style={styles.titles}>
        <Text variant={large ? 'h1' : 'title'} numberOfLines={1}>
          {title}
        </Text>
        {subtitle ? (
          <Text variant="caption" color="dim" numberOfLines={1}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      {right || menu ? (
        <View style={[styles.row, { gap: theme.spacing.xs }]}>
          {right}
          {menu ? <IconButton icon="grid-outline" label="All of Nova" tone="raised" size={40} onPress={() => router.push('/drawer')} /> : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  titles: { flex: 1, minWidth: 0 },
});
