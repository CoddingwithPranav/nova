import { isStoryApproval } from '@homelab/shared';
import { router, type Href } from 'expo-router';
import { memo, useState } from 'react';
import { FlatList, StyleSheet, View, useWindowDimensions } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';
import Animated, { FadeIn } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Badge, Icon, IconButton, Text, type IconName } from '@/components/primitives';
import { useApprovals } from '@/hooks/api/approvals';
import { useNotifications } from '@/hooks/api/lab-notifications';
import { useRunStats } from '@/hooks/api/runs';
import { drawerTiles, failedRuns, liveRuns, type DrawerTile } from '@/lib/nav/tiles';
import { useTheme, withAlpha } from '@/theme';

const COLUMNS = 3;

/**
 * The app drawer: every top-level place, as a grid of glass tiles behind the
 * hamburger. A real route, presented as a transparent modal, so Android's back
 * closes it like any other screen. A tile dismisses back to home first — from
 * wherever the drawer was opened — and then opens its screen, so the stack is
 * always home → screen: hopping through the drawer never piles screens up, and
 * Nova Chats never stacks a second home (with a second orb) over the first.
 */
export default function AppDrawer() {
  const theme = useTheme();
  const c = theme.colors;
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const approvals = useApprovals();
  const stats = useRunStats();
  const waitingReviews = (approvals.data ?? []).filter((approval) => !isStoryApproval(approval)).length;
  const notifications = useNotifications();
  const tiles = drawerTiles({ waitingReviews, failedRuns: failedRuns(stats.data), unreadNotifications: notifications.data?.unread ?? 0 });
  const pad = theme.spacing.xl;
  const cell = Math.floor((Math.min(width, 520) - pad * 2) / COLUMNS);

  const close = () => setTimeout(() => (router.canGoBack() ? router.back() : router.replace('/')), 0);
  const open = (tile: DrawerTile) =>
    setTimeout(() => {
      if (!tile.href) {
        router.dismissTo({ pathname: '/', params: { chats: '1' } });
        return;
      }
      router.dismissTo('/');
      router.push(tile.href as Href);
    }, 0);

  const live = liveRuns(stats.data);
  const failed = failedRuns(stats.data);
  const total = live + (stats.data?.COMPLETED ?? 0) + failed;

  return (
    <Animated.View entering={FadeIn.duration(180)} style={[styles.root, { backgroundColor: withAlpha(c.ink, theme.isDark ? 0.93 : 0.95), paddingTop: insets.top + theme.spacing.md, paddingBottom: Math.max(insets.bottom, theme.spacing.lg) }]}>
      <View style={[styles.head, { paddingHorizontal: pad }]}>
        <View style={styles.flex}>
          <Text variant="h1">Nova</Text>
          <Text variant="caption" color="dim">
            Everything in the lab, one tap away
          </Text>
        </View>
        <IconButton icon="close" label="Close" tone="raised" size={40} onPress={close} />
      </View>

      <FlatList
        data={tiles}
        keyExtractor={(tile) => tile.key}
        numColumns={COLUMNS}
        scrollEnabled={false}
        contentContainerStyle={{ paddingHorizontal: pad, paddingTop: theme.spacing.xl }}
        renderItem={({ item }) => <Tile tile={item} width={cell} onPress={() => open(item)} />}
      />

      <View
        style={[styles.telemetry, { marginHorizontal: pad, backgroundColor: c.glass.fill, borderColor: c.glass.border, borderRadius: theme.radius.xl, padding: theme.spacing.lg }]}
      >
        <View style={styles.between}>
          <Text variant="caption" color="dim">
            Workflow runs
          </Text>
          <Text variant="caption" color={failed > 0 ? 'failed' : 'completed'}>
            {stats.data ? `${live} live · ${failed} failed` : '…'}
          </Text>
        </View>
        <View style={[styles.track, { backgroundColor: c.glass.highlight }]}>
          <View style={[styles.fill, { width: `${total > 0 ? Math.max(4, ((live + failed) / total) * 100) : 0}%`, backgroundColor: failed > 0 ? c.state.failed : c.signal }]} />
        </View>
      </View>
    </Animated.View>
  );
}

const Tile = memo(function Tile({ tile, width, onPress }: { tile: DrawerTile; width: number; onPress: () => void }) {
  'use no memo';
  const theme = useTheme();
  const c = theme.colors;
  const [pressed, setPressed] = useState(false);
  const box = Math.min(72, width - 20);
  return (
    <View style={{ width, alignItems: 'center', marginBottom: theme.spacing.xl }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={tile.badge > 0 ? `${tile.label}, ${tile.badge}` : tile.label}
        onPress={onPress}
        onPressIn={() => setPressed(true)}
        onPressOut={() => setPressed(false)}
        style={styles.tile}
      >
        <View style={{ alignItems: 'center', gap: theme.spacing.sm }}>
          <View
            style={[
              styles.box,
              {
                width: box,
                height: box,
                borderRadius: 22,
                backgroundColor: pressed ? c.glass.tint : c.glass.fill,
                borderColor: pressed ? c.signal : c.glass.border,
                transform: [{ scale: pressed ? 0.94 : 1 }],
              },
            ]}
          >
            <Icon name={tile.icon as IconName} size={28} color={pressed ? c.signal : c.text} />
            <Badge count={tile.badge} tone={tile.tone} />
          </View>
          <Text variant="caption" numberOfLines={1}>
            {tile.label}
          </Text>
        </View>
      </Pressable>
    </View>
  );
});

const styles = StyleSheet.create({
  root: { flex: 1 },
  flex: { flex: 1 },
  head: { flexDirection: 'row', alignItems: 'center' },
  tile: { alignItems: 'center' },
  box: { alignItems: 'center', justifyContent: 'center', borderWidth: 1 },
  telemetry: { borderWidth: 1, gap: 10 },
  between: { flexDirection: 'row', justifyContent: 'space-between' },
  track: { height: 6, borderRadius: 3, overflow: 'hidden' },
  fill: { height: '100%', borderRadius: 3 },
});
