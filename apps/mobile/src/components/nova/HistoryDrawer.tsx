import type { NovaConversationSummary } from '@homelab/shared';
import { useEffect, useMemo, useState } from 'react';
import { Modal, RefreshControl, SectionList, StyleSheet, View, useWindowDimensions } from 'react-native';
import { GestureHandlerRootView, Pressable } from 'react-native-gesture-handler';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Button, ConfirmModal, Icon, IconButton, Input, Text } from '@/components/primitives';
import { useClearHistory, useConversations } from '@/hooks/api/nova';
import { relativeTime } from '@/lib/format';
import { groupByDay, searchConversations } from '@/lib/nova/history';
import { useNovaStore } from '@/stores/novaStore';
import { useTheme, withAlpha } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

/**
 * Nova's conversations, in a glass drawer from the right — out of the home
 * screen, which is for starting something, not for scrolling past everything
 * already said. The newest is at the top, so continuing is one tap.
 *
 * Searchable by title, grouped Today / Yesterday / Earlier. A tap opens the
 * conversation; a long press opens the rename/delete sheet; **New** starts
 * one. **Clear all** sits at the foot, behind a confirmation: it deletes every
 * conversation but one still answering, and keeps what Nova learned (her
 * memory is not a conversation).
 */
export function HistoryDrawer({
  visible,
  onClose,
  onOpen,
  onManage,
  onNew,
  starting,
}: {
  visible: boolean;
  onClose: () => void;
  onOpen: (id: string) => void;
  onManage: (conversation: NovaConversationSummary) => void;
  onNew: () => void;
  starting?: boolean;
}) {
  const theme = useTheme();
  const c = theme.colors;
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const drawerWidth = Math.min(360, width * 0.86);
  const conversations = useConversations();
  const clear = useClearHistory();
  const liveId = useNovaStore((s) => s.conversationId);
  const voiceOn = useNovaStore((s) => s.voiceOn);
  const [confirming, setConfirming] = useState(false);
  const [outcome, setOutcome] = useState<string | null>(null);
  const [query, setQuery] = useState('');

  const offset = useSharedValue(drawerWidth);
  useEffect(() => {
    offset.value = withTiming(visible ? 0 : drawerWidth, { duration: 240 });
    if (visible) setOutcome(null);
  }, [visible, drawerWidth, offset]);
  const slide = useAnimatedStyle(() => ({ transform: [{ translateX: offset.value }] }));
  const veil = useAnimatedStyle(() => ({ opacity: 1 - offset.value / drawerWidth }));

  const list = conversations.data ?? [];
  const sections = useMemo(() => groupByDay(searchConversations(list, query)), [list, query]);

  return (
    <Modal visible={visible} transparent statusBarTranslucent navigationBarTranslucent animationType="none" onRequestClose={onClose}>
      <GestureHandlerRootView style={styles.flex}>
        <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: c.scrim }, veil]}>
          <Pressable accessibilityLabel="Close history" style={styles.flex} onPress={onClose}>
            <View />
          </Pressable>
        </Animated.View>

        <Animated.View
          style={[
            styles.drawer,
            {
              width: drawerWidth,
              backgroundColor: c.panel,
              borderLeftColor: c.glass.border,
              paddingTop: insets.top + theme.spacing.sm,
              paddingBottom: Math.max(insets.bottom, theme.spacing.md),
            },
            slide,
          ]}
        >
          <View style={[styles.row, { paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing.md, gap: theme.spacing.md }]}>
            <View style={[styles.mark, { backgroundColor: c.glass.tint, borderColor: withAlpha(c.signal, 0.4) }]}>
              <Icon name="sparkles" size={16} color={c.signal} />
            </View>
            <View style={styles.flex}>
              <Text variant="title">Nova Chats</Text>
              <Text variant="caption" color="faint">
                {list.length > 0 ? `${list.length} conversation${list.length === 1 ? '' : 's'}` : 'Nothing said yet'}
              </Text>
            </View>
            <IconButton icon="close" label="Close conversations" tone="raised" size={36} onPress={onClose} />
          </View>

          <View style={[styles.row, { paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing.sm, gap: theme.spacing.sm }]}>
            <Input
              value={query}
              onChangeText={setQuery}
              placeholder="Search conversations"
              returnKeyType="search"
              containerStyle={styles.flex}
              style={styles.search}
            />
            <Button label="New" size="sm" loading={!!starting} leftIcon={<Icon name="add" size={16} color={c.onSignal} />} onPress={onNew} />
          </View>

          <SectionList
            style={styles.flex}
            sections={sections}
            keyExtractor={(item) => item.id}
            stickySectionHeadersEnabled={false}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{ paddingHorizontal: theme.spacing.md, paddingBottom: theme.spacing.lg }}
            refreshControl={
              <RefreshControl
                refreshing={conversations.isRefetching}
                onRefresh={() => void conversations.refetch()}
                tintColor={c.signal}
                colors={[c.signal]}
                progressBackgroundColor={c.panel}
              />
            }
            renderSectionHeader={({ section }) => (
              <Text variant="micro" color="faint" style={{ paddingHorizontal: theme.spacing.md, paddingTop: theme.spacing.md, paddingBottom: theme.spacing.xs }}>
                {section.title.toUpperCase()}
              </Text>
            )}
            renderItem={({ item }) => (
              <Row
                conversation={item}
                live={item.id === liveId && voiceOn}
                current={item.id === liveId}
                onPress={() => onOpen(item.id)}
                onLongPress={() => onManage(item)}
              />
            )}
            ListEmptyComponent={
              conversations.isLoading ? null : (
                <View style={[styles.empty, { gap: theme.spacing.sm, padding: theme.spacing.xl }]}>
                  <Icon name="chatbubbles-outline" size={28} color={c.textFaint} />
                  <Text color="dim" style={styles.center}>
                    {conversations.isError ? getErrorMessage(conversations.error) : query.trim() ? 'Nothing matches that.' : 'No conversations yet.'}
                  </Text>
                </View>
              )
            }
          />

          {list.length > 0 ? (
            <View style={[styles.foot, { borderTopColor: c.line, paddingHorizontal: theme.spacing.lg, paddingTop: theme.spacing.md, gap: theme.spacing.xs }]}>
              <Pressable accessibilityRole="button" accessibilityLabel="Clear all history" onPress={() => setTimeout(() => setConfirming(true), 0)}>
                <View style={[styles.row, { gap: theme.spacing.sm, paddingVertical: theme.spacing.sm }]}>
                  <Icon name="trash-outline" size={18} color={c.state.failed} />
                  <Text color="failed">Clear all history</Text>
                </View>
              </Pressable>
              {outcome ? (
                <Text variant="caption" color="faint">
                  {outcome}
                </Text>
              ) : null}
            </View>
          ) : null}
        </Animated.View>

        <ConfirmModal
          visible={confirming}
          title={`Delete all ${list.length} conversations?`}
          message="Every transcript goes. What Nova made stays in Files, and what she learned stays in her memory."
          confirmLabel="Delete all"
          destructive
          icon="trash-outline"
          loading={clear.isPending}
          onCancel={() => setTimeout(() => setConfirming(false), 0)}
          onConfirm={() => {
            void clear
              .mutateAsync()
              .then(
                (result) =>
                  setOutcome(
                    result.skipped > 0
                      ? `Deleted ${result.deleted}; kept ${result.skipped} still answering.`
                      : `Deleted ${result.deleted} conversation${result.deleted === 1 ? '' : 's'}.`,
                  ),
                (error: unknown) => setOutcome(getErrorMessage(error)),
              )
              .finally(() => setTimeout(() => setConfirming(false), 0));
          }}
        />
      </GestureHandlerRootView>
    </Modal>
  );
}

function Row({
  conversation,
  live,
  current,
  onPress,
  onLongPress,
}: {
  conversation: NovaConversationSummary;
  live: boolean;
  current: boolean;
  onPress: () => void;
  onLongPress: () => void;
}) {
  'use no memo';
  const theme = useTheme();
  const c = theme.colors;
  const [pressed, setPressed] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={conversation.title || 'New conversation'}
      accessibilityHint="Long press to rename or delete"
      onPress={onPress}
      onLongPress={onLongPress}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      style={[
        styles.item,
        {
          borderRadius: theme.radius.lg,
          paddingHorizontal: theme.spacing.md,
          paddingVertical: theme.spacing.sm + 2,
          marginBottom: theme.spacing.xs,
          borderWidth: 1,
          borderColor: current ? withAlpha(c.signal, 0.45) : c.glass.border,
          backgroundColor: current ? c.glass.tint : pressed ? c.glass.fillRaised : c.glass.fill,
        },
      ]}
    >
      <View style={[styles.row, { gap: theme.spacing.sm }]}>
        <Icon name={live ? 'mic' : 'chatbubble-ellipses-outline'} size={16} color={current ? c.signal : c.textDim} />
        <View style={styles.flex}>
          <Text variant="bodyStrong" color={current ? 'signal' : 'text'} numberOfLines={1}>
            {conversation.title || 'New conversation'}
          </Text>
          <Text variant="caption" color="faint" numberOfLines={1}>
            {relativeTime(conversation.updatedAt)} · {conversation.messageCount} message{conversation.messageCount === 1 ? '' : 's'}
          </Text>
        </View>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  row: { flexDirection: 'row', alignItems: 'center' },
  drawer: { position: 'absolute', top: 0, bottom: 0, right: 0, borderLeftWidth: 1 },
  mark: { width: 34, height: 34, borderRadius: 12, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  search: { minHeight: 40, paddingVertical: 0 },
  item: {},
  empty: { alignItems: 'center' },
  center: { textAlign: 'center' },
  foot: { borderTopWidth: StyleSheet.hairlineWidth },
});
