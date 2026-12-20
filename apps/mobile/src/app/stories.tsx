import { isStoryApproval, STORY_APPROVAL_CATEGORY, type ApprovalDto } from '@homelab/shared';
import { router } from 'expo-router';
import { useMemo } from 'react';
import { FlatList, RefreshControl, StyleSheet, View } from 'react-native';

import { TopicBell } from '@/components/approvals/TopicBell';
import { Header } from '@/components/layout/Header';
import { Screen } from '@/components/layout/Screen';
import { Card, EmptyState, Icon, Text } from '@/components/primitives';
import { useApprovals } from '@/hooks/api/approvals';
import { relativeTime } from '@/lib/format';
import { useTheme } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

/**
 * Stories waiting for a go-ahead (`isStoryApproval`): a long story's script,
 * before a single shot is rendered. Their own screen, apart from Review, because
 * approving one spends a film's renders where a review is a finished video to
 * post (operator, 2026-10-03). Reached from the book button in Review's title
 * bar, not a tab — six tabs was too many (operator, 2026-10-06). Each row shows the story's opening lines so it
 * can be judged at a glance; the full outline is on the approval screen.
 */
export default function StoriesScreen() {
  const theme = useTheme();
  const approvals = useApprovals();
  const items = useMemo(() => (approvals.data ?? []).filter((item) => isStoryApproval(item)), [approvals.data]);

  return (
    <Screen>
      <Header
        back
        title="Stories"
        subtitle={items.length === 0 ? null : `${items.length} waiting for your go-ahead`}
        right={<TopicBell topic={STORY_APPROVAL_CATEGORY} />}
      />
      <FlatList
        data={items}
        keyExtractor={(item) => item.id}
        contentContainerStyle={{ paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing['3xl'], gap: theme.spacing.md }}
        refreshControl={
          <RefreshControl
            refreshing={approvals.isRefetching}
            onRefresh={() => void approvals.refetch()}
            tintColor={theme.colors.signal}
            colors={[theme.colors.signal]}
            progressBackgroundColor={theme.colors.panel}
          />
        }
        ListEmptyComponent={
          approvals.isLoading ? null : approvals.isError ? (
            <EmptyState icon="cloud-offline-outline" tone="error" title="Could not load stories" message={getErrorMessage(approvals.error)} action="Try again" onAction={() => void approvals.refetch()} />
          ) : (
            <EmptyState icon="book-outline" title="No stories waiting" message="A long story lands here for your go-ahead before anything is rendered." />
          )
        }
        renderItem={({ item }) => <StoryRow approval={item} />}
      />
    </Screen>
  );
}

function StoryRow({ approval }: { approval: ApprovalDto }) {
  const theme = useTheme();
  // The summary opens with the title and the logline; the logline is what to judge.
  const logline = approval.instructions.split('\n').map((line) => line.trim()).filter(Boolean)[1] ?? '';
  return (
    <Card onPress={() => router.push({ pathname: '/approval/[id]', params: { id: approval.id } })} accessibilityLabel={`Story ${approval.title}`}>
      <View style={[styles.row, { gap: theme.spacing.md }]}>
        <Icon name="book-outline" size={22} color={theme.colors.signal} />
        <View style={styles.flex}>
          <Text variant="bodyStrong" numberOfLines={2}>
            {approval.title}
          </Text>
          {logline ? (
            <Text variant="caption" color="dim" numberOfLines={3}>
              {logline}
            </Text>
          ) : null}
          <Text variant="caption" color="faint">
            waiting {relativeTime(approval.createdAt)}
          </Text>
        </View>
        <Icon name="chevron-forward" size={18} color={theme.colors.textDim} />
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  flex: { flex: 1, gap: 2 },
});
