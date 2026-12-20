import { PLATFORMS, type SocialPlatform } from '@homelab/shared';
import { router } from 'expo-router';
import { useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet } from 'react-native';

import { Header } from '@/components/layout/Header';
import { Screen } from '@/components/layout/Screen';
import { PostRow } from '@/components/performance/PostRow';
import { Chip, EmptyState, Text } from '@/components/primitives';
import { usePosts, type PostSort } from '@/hooks/api/performance';
import { getErrorMessage } from '@/utils/errorUtils';
import { useTheme } from '@/theme';

const SORTS: Array<[PostSort, string]> = [
  ['recent', 'Recent'],
  ['views', 'Most viewed'],
  ['engagement', 'Engagement'],
  ['likes', 'Likes'],
];

/** Every post, a tap away from the Performance tab — never inline there, since a thumbnail per post made that screen a scroll instead of a glance. */
export default function PerformancePostsScreen() {
  const theme = useTheme();
  const [sort, setSort] = useState<PostSort>('recent');
  const [platform, setPlatform] = useState<SocialPlatform | undefined>(undefined);
  const posts = usePosts({ sort, ...(platform ? { platform } : {}) });

  return (
    <Screen>
      <Header back title="Posts" subtitle={platform ? PLATFORMS[platform].label : null} large />
      <ScrollView
        contentContainerStyle={{ padding: theme.spacing.lg, gap: theme.spacing.md, paddingBottom: theme.spacing['3xl'] }}
        refreshControl={<RefreshControl refreshing={posts.isRefetching} onRefresh={() => void posts.refetch()} tintColor={theme.colors.signal} colors={[theme.colors.signal]} progressBackgroundColor={theme.colors.panel} />}
      >
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: theme.spacing.xs }} style={styles.flexGrowZero}>
          {SORTS.map(([value, label]) => (
            <Chip key={value} label={label} selected={sort === value} onPress={() => setSort(value)} />
          ))}
        </ScrollView>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: theme.spacing.xs }} style={styles.flexGrowZero}>
          <Chip label="All" selected={platform === undefined} onPress={() => setPlatform(undefined)} />
          {(Object.keys(PLATFORMS) as SocialPlatform[]).map((value) => (
            <Chip key={value} label={PLATFORMS[value].label} selected={platform === value} onPress={() => setPlatform((current) => (current === value ? undefined : value))} />
          ))}
        </ScrollView>

        {posts.isError ? (
          <EmptyState icon="cloud-offline-outline" tone="error" title="Could not load posts" message={getErrorMessage(posts.error)} action="Try again" onAction={() => void posts.refetch()} />
        ) : null}

        {(posts.data ?? []).map((post) => (
          <PostRow key={post.id} post={post} onPress={() => router.push({ pathname: '/post/[id]', params: { id: post.id } })} />
        ))}
        {posts.data && posts.data.length === 0 ? <Text color="faint">No posts{platform ? ` on ${PLATFORMS[platform].label}` : ''} yet.</Text> : null}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flexGrowZero: { flexGrow: 0 },
});
