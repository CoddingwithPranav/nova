import type { NotificationDto } from '@homelab/shared';
import { Image } from 'expo-image';
import { router, type Href } from 'expo-router';
import { useEffect } from 'react';
import { FlatList, RefreshControl, StyleSheet, View } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Header } from '@/components/layout/Header';
import { Screen } from '@/components/layout/Screen';
import { Card, EmptyState, Icon, Text } from '@/components/primitives';
import { useMarkNotificationsRead, useNotifications } from '@/hooks/api/lab-notifications';
import { relativeTime } from '@/lib/format';
import { useTheme } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

/**
 * What the lab told you: every video it published, with the channel's
 * picture and the post's name (operator, 2026-10-18). Tapping one opens its
 * detail - where it was posted, the link, when (2026-10-19). Opening the
 * screen marks everything seen.
 */
export default function NotificationsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const list = useNotifications();
  const markRead = useMarkNotificationsRead();
  const unread = list.data?.unread ?? 0;

  const { mutate: markSeen, isPending: marking } = markRead;
  useEffect(() => {
    if (unread > 0 && !marking) markSeen(undefined);
  }, [unread, marking, markSeen]);

  return (
    <Screen>
      <Header back menu title="Notifications" subtitle={unread ? `${unread} new` : undefined} />
      <FlatList
        data={list.data?.notifications ?? []}
        keyExtractor={(item) => item.id}
        contentContainerStyle={{ padding: theme.spacing.lg, paddingBottom: insets.bottom + theme.spacing.xl, gap: theme.spacing.sm }}
        refreshControl={<RefreshControl refreshing={list.isRefetching} onRefresh={() => void list.refetch()} />}
        renderItem={({ item }) => <NotificationRow item={item} />}
        ListEmptyComponent={
          list.isPending ? null : list.isError ? (
            <EmptyState icon="cloud-offline-outline" tone="error" title="The lab did not answer" message={getErrorMessage(list.error)} action="Try again" onAction={() => void list.refetch()} />
          ) : (
            <EmptyState icon="notifications-outline" title="Nothing yet" message="Every video the lab publishes shows up here, with its link." />
          )
        }
      />
    </Screen>
  );
}

function NotificationRow({ item }: { item: NotificationDto }) {
  const theme = useTheme();
  // Navigating away from the pressed row: deferred out of the press (CLAUDE.md).
  const open = () => setTimeout(() => router.push(`/notification/${encodeURIComponent(item.id)}` as Href), 0);
  return (
    <Pressable onPress={open} accessibilityRole="button">
      <Card>
        <View style={[styles.row, { gap: theme.spacing.md }]}>
          {item.imageUrl ? (
            <Image source={{ uri: item.imageUrl }} style={[styles.avatar, { borderColor: theme.colors.line }]} contentFit="cover" />
          ) : (
            <View style={[styles.avatar, styles.placeholder, { borderColor: theme.colors.line }]}>
              <Icon name="notifications" size={18} color={theme.colors.textFaint} />
            </View>
          )}
          <View style={styles.flex}>
            <Text variant="bodyStrong" numberOfLines={1}>
              {item.title}
            </Text>
            {item.body ? (
              <Text variant="caption" color="dim" numberOfLines={2}>
                {item.body}
              </Text>
            ) : null}
            <Text variant="micro" color="faint">
              {relativeTime(item.createdAt)}
            </Text>
          </View>
          <Icon name="chevron-forward" size={16} color={theme.colors.textFaint} />
          {!item.readAt ? <View style={[styles.dot, { backgroundColor: theme.colors.signal }]} /> : null}
        </View>
      </Card>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  flex: { flex: 1, minWidth: 0 },
  avatar: { width: 44, height: 44, borderRadius: 22, borderWidth: 1 },
  placeholder: { alignItems: 'center', justifyContent: 'center' },
  dot: { width: 8, height: 8, borderRadius: 4 },
});
