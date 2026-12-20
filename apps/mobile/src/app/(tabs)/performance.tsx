import { GROWTH_METRICS, PLATFORMS, type ChannelPerformance, type GrowthMetric, type PlatformTotals, type SocialPlatform } from '@homelab/shared';
import { router, type Href } from 'expo-router';
import { useState } from 'react';
import { Image } from 'expo-image';
import { RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';

import { ReviewButton } from '@/components/approvals/ReviewButton';
import { Header } from '@/components/layout/Header';
import { Screen } from '@/components/layout/Screen';
import { CHANNEL_COLORS, ChannelGrowthChart, GrowthChart, Sparkbars } from '@/components/performance/charts';
import { Card, Chip, EmptyState, Icon, IconButton, Text } from '@/components/primitives';
import { PERIODS, useChannels, useGrowth, useOverview, useRefreshStats, type Period } from '@/hooks/api/performance';
import { compactNumber, delta, percent, relativeTime } from '@/lib/format';
import { useTheme, withAlpha } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

/** Only the platforms this lab actually posts to right now (Settings → Publishing) — TikTok and Instagram are switched off, so they'd only confuse a comparison between the YouTube channels and Facebook Pages that are live. */
const COMPARABLE: readonly SocialPlatform[] = ['YOUTUBE', 'FACEBOOK'];

/** How the lab's channels and Pages are doing, side by side — the dashboard's Performance page, for a thumb. Posts themselves are a tap away (`/performance-posts`), never inline. */
export default function PerformanceScreen() {
  const theme = useTheme();
  const [days, setDays] = useState<Period>(28);
  const [metric, setMetric] = useState<GrowthMetric>('views');
  const [cumulative, setCumulative] = useState(true);
  const [platform, setPlatform] = useState<SocialPlatform | undefined>(undefined);

  const overview = useOverview(days);
  const channels = useChannels(days);
  const growth = useGrowth();
  const refresh = useRefreshStats();

  const platforms = (overview.data?.platforms ?? []).filter((row) => COMPARABLE.includes(row.platform));
  const comparableChannels = (channels.data ?? [])
    .filter((channel) => COMPARABLE.includes(channel.platform))
    .sort((a, b) => b.views - a.views);
  const mostViews = Math.max(1, ...comparableChannels.map((channel) => channel.views));
  const refreshing = overview.isRefetching;
  // One platform at a time (operator, 2026-10-18: "all the channels and Pages,
  // tab separated, with the channel's image").
  const listPlatforms = COMPARABLE.filter((platform) => comparableChannels.some((channel) => channel.platform === platform));
  const [listTab, setListTab] = useState<SocialPlatform | null>(null);
  const activeList = listTab && listPlatforms.includes(listTab) ? listTab : (listPlatforms[0] ?? null);
  const listed = comparableChannels.filter((channel) => channel.platform === activeList);

  return (
    <Screen>
      <Header
        back
        menu
        title="Performance"
        subtitle={overview.data?.lastRefreshedAt ? `Numbers read ${relativeTime(overview.data.lastRefreshedAt)}` : null}
        right={
          <>
            <IconButton icon="bulb-outline" label="Ideas" tone="raised" onPress={() => router.push('/ideas')} />
            <IconButton icon="refresh" label="Read the numbers now" tone="raised" disabled={refresh.isPending} onPress={() => refresh.mutate()} />
            <ReviewButton />
          </>
        }
      />
      <ScrollView
        contentContainerStyle={{ padding: theme.spacing.lg, gap: theme.spacing.lg, paddingBottom: theme.spacing['3xl'] }}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              void overview.refetch();
              void channels.refetch();
              void growth.refetch();
            }}
            tintColor={theme.colors.signal}
            colors={[theme.colors.signal]}
            progressBackgroundColor={theme.colors.panel}
          />
        }
      >
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: theme.spacing.xs }}>
          {PERIODS.map((period) => (
            <Chip key={period} label={period === 365 ? '1 year' : `${period} days`} selected={days === period} onPress={() => setDays(period)} />
          ))}
        </ScrollView>

        {refresh.isSuccess ? (
          <Text variant="caption" color="completed">
            Reading {refresh.data.posts} posts — the numbers update in a minute.
          </Text>
        ) : null}

        {overview.isError ? (
          <EmptyState icon="cloud-offline-outline" tone="error" title="Could not load performance" message={getErrorMessage(overview.error)} action="Try again" onAction={() => void overview.refetch()} />
        ) : null}

        {overview.data && overview.data.totalPosts === 0 ? (
          <EmptyState icon="stats-chart-outline" title="Nothing published yet" message="Once a workflow publishes, its posts and their numbers show up here." />
        ) : null}

        {platforms.length ? (
          <Card>
            <View style={{ gap: theme.spacing.md }}>
              <Text variant="title">YouTube vs Facebook</Text>
              <View style={[styles.row, { gap: theme.spacing.sm }]}>
                {platforms.map((row) => (
                  <PlatformColumn key={row.platform} row={row} onPress={() => setPlatform((current) => (current === row.platform ? undefined : row.platform))} selected={platform === row.platform} />
                ))}
              </View>
              <View style={[styles.row, { gap: theme.spacing.sm }]}>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: theme.spacing.xs }} style={styles.flex}>
                  {GROWTH_METRICS.map((m) => (
                    <Chip key={m} label={m.charAt(0).toUpperCase() + m.slice(1)} selected={metric === m} onPress={() => setMetric(m)} />
                  ))}
                </ScrollView>
                <Chip label={cumulative ? 'Total' : 'Per day'} icon="swap-vertical" onPress={() => setCumulative((v) => !v)} />
              </View>
              <GrowthChart platforms={platform ? platforms.filter((row) => row.platform === platform) : platforms} metric={metric} cumulative={metric === 'followers' ? false : cumulative} />
            </View>
          </Card>
        ) : null}

        {growth.data?.lessons ? (
          <Card raised>
            <View style={{ gap: theme.spacing.sm }}>
              <View style={[styles.row, { gap: theme.spacing.sm }]}>
                <Icon name="bulb-outline" size={18} color={theme.colors.signal} />
                <Text variant="title">What the lab learned</Text>
              </View>
              <Text color="dim">{growth.data.lessons.brief}</Text>
              {growth.data.lessons.keep.slice(0, 3).map((line) => (
                <Text key={`k${line}`} variant="caption">
                  <Text variant="caption" color="completed">
                    Keep ·{' '}
                  </Text>
                  {line}
                </Text>
              ))}
              {growth.data.lessons.stop.slice(0, 3).map((line) => (
                <Text key={`s${line}`} variant="caption">
                  <Text variant="caption" color="failed">
                    Stop ·{' '}
                  </Text>
                  {line}
                </Text>
              ))}
              {growth.data.lessons.experiment ? (
                <Text variant="caption" color="signal">
                  Next experiment: {growth.data.lessons.experiment}
                </Text>
              ) : null}
            </View>
          </Card>
        ) : null}

        {comparableChannels.length ? (
          <Card>
            <View style={{ gap: theme.spacing.md }}>
              <Text variant="title">Every channel and Page, compared</Text>
              <ChannelGrowthChart channels={comparableChannels} metric={metric} cumulative={metric === 'followers' ? false : cumulative} />
              <View style={[styles.wrap, { gap: theme.spacing.sm }]}>
                {comparableChannels.map((channel, index) => (
                  <View key={channel.credentialId} style={[styles.row, { gap: 6 }]}>
                    <View style={[styles.swatch, { backgroundColor: CHANNEL_COLORS[index % CHANNEL_COLORS.length] }]} />
                    <Text variant="caption" color="dim">
                      {channel.label}
                    </Text>
                  </View>
                ))}
              </View>
            </View>
          </Card>
        ) : null}

        {comparableChannels.length ? (
          <View style={{ gap: theme.spacing.sm }}>
            <Text variant="title">Every channel and Page</Text>
            {listPlatforms.length > 1 ? (
              <View style={[styles.wrap, { gap: theme.spacing.sm }]}>
                {listPlatforms.map((platform) => (
                  <Chip
                    key={platform}
                    label={`${PLATFORMS[platform].label} · ${comparableChannels.filter((channel) => channel.platform === platform).length}`}
                    selected={platform === activeList}
                    swatch={PLATFORMS[platform].color}
                    onPress={() => setListTab(platform)}
                  />
                ))}
              </View>
            ) : null}
            {listed.map((channel) => (
              <ChannelRow key={channel.credentialId} channel={channel} maxViews={mostViews} />
            ))}
          </View>
        ) : null}

        <Card onPress={() => router.push('/performance-posts')} accessibilityLabel="See every post">
          <View style={[styles.row, { justifyContent: 'space-between' }]}>
            <View>
              <Text variant="bodyStrong">See every post</Text>
              <Text variant="caption" color="faint">
                {overview.data ? `${overview.data.totalPosts} total` : 'Thumbnails, titles and numbers'}
              </Text>
            </View>
            <Icon name="chevron-forward" size={18} color={theme.colors.textDim} />
          </View>
        </Card>
      </ScrollView>
    </Screen>
  );
}

/** One side of the head-to-head: a platform's own column, not a repeated card — the two sit inside the comparison's single Card, divided by one hairline rather than each getting its own border and shadow. */
function PlatformColumn({ row, onPress, selected }: { row: PlatformTotals; onPress: () => void; selected: boolean }) {
  const theme = useTheme();
  const c = theme.colors;
  const meta = PLATFORMS[row.platform];
  const change = delta(row.views, row.previous.views);
  const tone = change.direction === 'up' ? c.state.completed : change.direction === 'down' ? c.state.failed : c.textFaint;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${meta.label}: ${compactNumber(row.views)} ${meta.viewsLabel}`}
      onPress={onPress}
      style={styles.platformColumn}
    >
      <View style={{ gap: 4 }}>
        <View style={[styles.row, { gap: 6 }]}>
          <View style={[styles.swatch, { backgroundColor: meta.color }]} />
          <Text variant="caption" color={selected ? 'text' : 'dim'}>
            {meta.label}
          </Text>
        </View>
        <Text variant="numeric">{compactNumber(row.views)}</Text>
        <View style={[styles.row, { gap: 6 }]}>
          <Text variant="micro" color="faint">
            {row.followers !== null ? `${compactNumber(row.followers)} followers` : `${row.posts} posts`}
          </Text>
          <Text variant="micro" style={{ color: tone }}>
            {change.label}
          </Text>
        </View>
        <Sparkbars values={row.daily.map((day) => day.views)} color={meta.color} width={72} height={22} />
      </View>
      <View style={[styles.platformUnderline, { backgroundColor: selected ? meta.color : 'transparent' }]} />
    </Pressable>
  );
}

/** A channel against its own platform's median, and against every other connected channel by raw views — the bar is the comparison, read at a glance before the numbers beside it. */
function ChannelRow({ channel, maxViews }: { channel: ChannelPerformance; maxViews: number }) {
  const theme = useTheme();
  const c = theme.colors;
  const standing = {
    ahead: { label: 'Ahead', color: c.state.completed, icon: 'trending-up' as const },
    even: { label: 'Even', color: c.textDim, icon: 'remove' as const },
    behind: { label: 'Behind', color: c.state.failed, icon: 'trending-down' as const },
  }[channel.standing];
  const share = Math.max(0.03, channel.views / maxViews);
  return (
    <Pressable
      onPress={() => router.push(`/channel/${channel.credentialId}` as Href)}
      accessibilityRole="button"
      accessibilityLabel={`${channel.label}: details and graphs`}
    >
    <Card>
      <View style={[styles.row, { gap: theme.spacing.md }]}>
        {channel.avatarUrl ? (
          <Image source={{ uri: channel.avatarUrl }} style={[styles.avatar, { borderColor: PLATFORMS[channel.platform].color }]} contentFit="cover" />
        ) : (
          <View style={[styles.swatchLarge, { backgroundColor: PLATFORMS[channel.platform].color }]} />
        )}
        <View style={styles.flex}>
          <Text variant="bodyStrong" numberOfLines={1}>
            {channel.label}
          </Text>
          {channel.handle || channel.followers !== null ? (
            <Text variant="caption" color="dim" numberOfLines={1}>
              {[channel.handle, channel.followers !== null ? `${compactNumber(channel.followers)} followers` : null].filter(Boolean).join(' · ')}
            </Text>
          ) : null}
          <Text variant="caption" color="faint" numberOfLines={1}>
            {channel.posts} posts · {compactNumber(channel.views)} views · {percent(channel.engagementRate)} eng.
            {channel.estimatedRevenue !== null ? ` · $${channel.estimatedRevenue.toFixed(2)}` : ''}
          </Text>
          <View style={[styles.compareTrack, { backgroundColor: withAlpha(PLATFORMS[channel.platform].color, 0.12) }]}>
            <View style={[styles.compareFill, { width: `${Math.round(share * 100)}%`, backgroundColor: PLATFORMS[channel.platform].color }]} />
          </View>
        </View>
        <View style={[styles.row, { gap: 4 }]}>
          <Icon name={standing.icon} size={14} color={standing.color} />
          <Text variant="micro" style={{ color: standing.color }}>
            {standing.label.toUpperCase()}
          </Text>
          <Icon name="chevron-forward" size={14} color={c.textFaint} />
        </View>
      </View>
    </Card>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  wrap: { flexDirection: 'row', flexWrap: 'wrap' },
  flex: { flex: 1, minWidth: 0 },
  swatch: { width: 8, height: 8, borderRadius: 4 },
  swatchLarge: { width: 10, height: 36, borderRadius: 3 },
  avatar: { width: 36, height: 36, borderRadius: 18, borderWidth: 1 },
  platformColumn: { flex: 1, gap: 8 },
  platformUnderline: { height: 2, borderRadius: 1, marginTop: 8 },
  compareTrack: { height: 4, borderRadius: 2, marginTop: 6, overflow: 'hidden' },
  compareFill: { height: 4, borderRadius: 2 },
});
