import { PLATFORMS, type ChannelMetric, type PostDto } from '@homelab/shared';
import { Image } from 'expo-image';
import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Linking, RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Header } from '@/components/layout/Header';
import { Screen } from '@/components/layout/Screen';
import { ChannelGrowthChart } from '@/components/performance/charts';
import { PostRow } from '@/components/performance/PostRow';
import { Button, Card, Chip, EmptyState, Icon, Text } from '@/components/primitives';
import { useChannelTopic } from '@/hooks/api/channel-idea';
import { PERIODS, useChannelDetail, type Period } from '@/hooks/api/performance';
import { compactNumber, percent, relativeTime } from '@/lib/format';
import { useTheme } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

/**
 * One channel or Page, in full (operator, 2026-10-18: "when I click on the
 * account it opens a new screen showing all the useful details and graphs"):
 * who it is, the analytics YouTube Studio or Business Suite reports for it,
 * its views and followers day by day, and its best and newest posts.
 */
export default function ChannelScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { id } = useLocalSearchParams<{ id: string }>();
  const [days, setDays] = useState<Period>(28);
  const detail = useChannelDetail(id, days);
  const data = detail.data;
  const channel = data?.channel;
  const meta = channel ? PLATFORMS[channel.platform] : null;
  const topic = useChannelTopic(id);
  // Only a channel the lab drives through the gateway can be edited from here.
  const editable = Boolean(channel?.gatewayAccount) && (channel?.platform === 'YOUTUBE' || channel?.platform === 'FACEBOOK');

  return (
    <Screen>
      <Header back title={channel?.label ?? 'Channel'} subtitle={meta?.label} />
      <ScrollView
        contentContainerStyle={{ padding: theme.spacing.lg, paddingBottom: insets.bottom + theme.spacing.xl, gap: theme.spacing.lg }}
        refreshControl={<RefreshControl refreshing={detail.isRefetching} onRefresh={() => void detail.refetch()} />}
      >
        {detail.isError ? (
          <EmptyState icon="cloud-offline-outline" tone="error" title="The lab did not answer" message={getErrorMessage(detail.error)} action="Try again" onAction={() => void detail.refetch()} />
        ) : null}
        {channel && meta ? (
          <>
            <Card>
              <View style={[styles.row, { gap: theme.spacing.md }]}>
                {channel.avatarUrl ? (
                  <Image source={{ uri: channel.avatarUrl }} style={[styles.avatar, { borderColor: meta.color }]} contentFit="cover" />
                ) : (
                  <View style={[styles.avatar, styles.center, { borderColor: meta.color }]}>
                    <Icon name={channel.platform === 'YOUTUBE' ? 'logo-youtube' : 'logo-facebook'} size={28} color={meta.color} />
                  </View>
                )}
                <View style={styles.flex}>
                  <Text variant="title" numberOfLines={1}>
                    {channel.label}
                  </Text>
                  {channel.handle ? (
                    <Text variant="caption" color="dim" numberOfLines={1}>
                      {channel.handle}
                    </Text>
                  ) : null}
                  <Text variant="caption" color="faint">
                    {[channel.followers !== null ? `${compactNumber(channel.followers)} ${channel.platform === 'YOUTUBE' ? 'subscribers' : 'followers'}` : null, `${channel.posts} posts`, channel.category]
                      .filter(Boolean)
                      .join(' · ')}
                  </Text>
                </View>
              </View>
              {channel.url ? (
                <View style={{ marginTop: theme.spacing.md }}>
                  <Button label={`Open on ${meta.label}`} variant="secondary" leftIcon={<Icon name="open-outline" size={18} color={theme.colors.text} />} onPress={() => void Linking.openURL(channel.url!)} />
                </View>
              ) : null}
            </Card>

            <Card>
              <View style={{ gap: theme.spacing.sm }}>
                <Text variant="micro" color="faint">ITS IDEA</Text>
                {topic.data ? (
                  <>
                    <Text variant="bodyStrong">{topic.data.niche}</Text>
                    {topic.data.previous?.length ? (
                      <Text variant="micro" color="faint">
                        {topic.data.previous.length} earlier idea{topic.data.previous.length === 1 ? '' : 's'} · changed {relativeTime(topic.data.previous[0]!.changedAt)}
                      </Text>
                    ) : null}
                  </>
                ) : (
                  <Text variant="caption" color="dim">{topic.isLoading ? 'Reading…' : 'No automation posts to this channel.'}</Text>
                )}
                <View style={[styles.wrap, { gap: theme.spacing.sm }]}>
                  {topic.data ? (
                    <View style={styles.flex}>
                      <Button
                        label="New idea from a reel"
                        leftIcon={<Icon name="sparkles-outline" size={18} color={theme.colors.onSignal} />}
                        onPress={() => router.push({ pathname: '/channel/new-idea', params: { id, label: channel.label } })}
                      />
                    </View>
                  ) : null}
                  {editable ? (
                    <View style={styles.flex}>
                      <Button
                        label="Edit channel"
                        variant="secondary"
                        leftIcon={<Icon name="create-outline" size={18} color={theme.colors.text} />}
                        onPress={() => router.push({ pathname: '/channel/edit', params: { id } })}
                      />
                    </View>
                  ) : null}
                </View>
              </View>
            </Card>

            <View style={[styles.wrap, { gap: theme.spacing.sm }]}>
              {PERIODS.map((period) => (
                <Chip key={period} label={period === 365 ? '1 year' : `${period} days`} selected={days === period} onPress={() => setDays(period)} />
              ))}
            </View>

            <View style={[styles.wrap, { gap: theme.spacing.sm }]}>
              <Stat label="Views" value={compactNumber(channel.views)} />
              <Stat label="Median per post" value={channel.medianViews !== null ? compactNumber(channel.medianViews) : '—'} />
              <Stat label="Engagement" value={percent(channel.engagementRate)} />
              <Stat label="Followers ±" value={channel.followersGained !== null ? `${channel.followersGained >= 0 ? '+' : ''}${compactNumber(channel.followersGained)}` : '—'} />
              {channel.estimatedRevenue !== null ? <Stat label="Earnings" value={`$${channel.estimatedRevenue.toFixed(2)}`} /> : null}
            </View>

            <Card>
              <View style={{ gap: theme.spacing.sm }}>
                <Text variant="title">Views per day</Text>
                <ChannelGrowthChart channels={[channel]} metric="views" cumulative={false} />
              </View>
            </Card>
            <Card>
              <View style={{ gap: theme.spacing.sm }}>
                <Text variant="title">Followers</Text>
                <ChannelGrowthChart channels={[channel]} metric="followers" cumulative={false} height={150} />
              </View>
            </Card>

            <Card>
              <View style={{ gap: theme.spacing.sm }}>
                <Text variant="title">{channel.platform === 'YOUTUBE' ? 'YouTube Studio' : 'Business Suite'} · last {data!.analytics.days} days</Text>
                {data!.analytics.metrics.length ? (
                  <View style={[styles.wrap, { gap: theme.spacing.sm }]}>
                    {data!.analytics.metrics.map((metric) => (
                      <Stat key={metric.key} label={metric.label} value={formatMetric(metric)} />
                    ))}
                  </View>
                ) : (
                  <Text variant="caption" color="faint">
                    The daily read has not come back with figures yet.
                  </Text>
                )}
                {data!.analytics.readAt ? (
                  <Text variant="micro" color="faint">
                    Read {relativeTime(data!.analytics.readAt)}
                  </Text>
                ) : null}
              </View>
            </Card>

            <PostList title="Top posts" posts={data!.topPosts} />
            <PostList title="Latest posts" posts={data!.recentPosts} />
          </>
        ) : null}
      </ScrollView>
    </Screen>
  );
}

function PostList({ title, posts }: { title: string; posts: PostDto[] }) {
  const theme = useTheme();
  if (!posts.length) return null;
  return (
    <View style={{ gap: theme.spacing.sm }}>
      <Text variant="title">{title}</Text>
      {posts.map((post) => (
        <PostRow key={post.id} post={post} onPress={() => router.push({ pathname: '/post/[id]', params: { id: post.id } })} />
      ))}
    </View>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  const theme = useTheme();
  return (
    <View style={[styles.stat, { borderColor: theme.colors.line, borderRadius: theme.radius.md, padding: theme.spacing.md }]}>
      <Text variant="micro" color="faint" numberOfLines={1}>
        {label}
      </Text>
      <Text variant="bodyStrong">{value}</Text>
    </View>
  );
}

function formatMetric(metric: ChannelMetric): string {
  const value = metric.value;
  if (value === null) return '—';
  switch (metric.format) {
    case 'percent':
      return `${value.toFixed(1)}%`;
    case 'hours':
      return `${(value / 3600).toFixed(value >= 36_000 ? 0 : 1)} h`;
    case 'duration':
      return `${Math.floor(value / 60)}:${String(Math.round(value % 60)).padStart(2, '0')}`;
    case 'money':
      return `$${value.toFixed(2)}`;
    default:
      return compactNumber(value);
  }
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  wrap: { flexDirection: 'row', flexWrap: 'wrap' },
  flex: { flex: 1, minWidth: 0 },
  center: { alignItems: 'center', justifyContent: 'center' },
  avatar: { width: 64, height: 64, borderRadius: 32, borderWidth: 2 },
  stat: { borderWidth: 1, minWidth: '30%', flexGrow: 1 },
});
