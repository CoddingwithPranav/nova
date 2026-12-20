import { PLATFORMS, type NotificationDetail, type SocialPlatform } from '@homelab/shared';
import { Image } from 'expo-image';
import { router, useLocalSearchParams, type Href } from 'expo-router';
import { Linking, RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Header } from '@/components/layout/Header';
import { Screen } from '@/components/layout/Screen';
import { Button, Card, EmptyState, Icon, Text } from '@/components/primitives';
import { useNotification } from '@/hooks/api/lab-notifications';
import { compactNumber, relativeTime } from '@/lib/format';
import { useTheme } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

/**
 * A notification opened: where the video was posted, its link, when, and the
 * post's details - the channel, the caption, its numbers and the automation
 * that made it (operator, 2026-10-19: "it should open a screen about detail
 * where it posted, video link, time and details", on the phone).
 */
export default function NotificationScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { id } = useLocalSearchParams<{ id: string }>();
  const detail = useNotification(id);
  const data = detail.data;
  const platform = (data?.post?.platform ?? data?.platform ?? null) as SocialPlatform | null;
  const meta = platform && platform in PLATFORMS ? PLATFORMS[platform] : null;

  return (
    <Screen>
      <Header back title={data?.channel?.name ?? 'Posted'} subtitle={meta?.label} />
      <ScrollView
        contentContainerStyle={{ padding: theme.spacing.lg, paddingBottom: insets.bottom + theme.spacing.xl, gap: theme.spacing.lg }}
        refreshControl={<RefreshControl refreshing={detail.isRefetching} onRefresh={() => void detail.refetch()} />}
      >
        {detail.isError ? (
          <EmptyState icon="cloud-offline-outline" tone="error" title="The lab did not answer" message={getErrorMessage(detail.error)} action="Try again" onAction={() => void detail.refetch()} />
        ) : null}
        {data ? <Body data={data} accent={meta?.color ?? theme.colors.signal} platformLabel={meta?.label ?? data.platform ?? ''} /> : null}
      </ScrollView>
    </Screen>
  );
}

function Body({ data, accent, platformLabel }: { data: NotificationDetail; accent: string; platformLabel: string }) {
  const theme = useTheme();
  const post = data.post;
  const channel = data.channel;
  const link = post?.url ?? data.url;
  const postedAt = post?.publishedAt ?? data.createdAt;
  const open = (url: string) => () => void Linking.openURL(url);
  // Navigating away from the pressed button: deferred out of the press (CLAUDE.md).
  const go = (to: () => void) => () => setTimeout(to, 0);

  return (
    <>
      <Card>
        <View style={[styles.row, { gap: theme.spacing.md }]}>
          {channel?.avatarUrl ?? data.imageUrl ? (
            <Image source={{ uri: (channel?.avatarUrl ?? data.imageUrl)! }} style={[styles.avatar, { borderColor: accent }]} contentFit="cover" />
          ) : (
            <View style={[styles.avatar, styles.center, { borderColor: accent }]}>
              <Icon name={data.platform === 'YOUTUBE' ? 'logo-youtube' : 'logo-facebook'} size={26} color={accent} />
            </View>
          )}
          <View style={styles.flex}>
            <Text variant="caption" color="dim">
              Posted to
            </Text>
            <Text variant="title" numberOfLines={1}>
              {channel?.name ?? data.title}
            </Text>
            <Text variant="caption" color="faint" numberOfLines={1}>
              {[platformLabel, channel?.handle].filter(Boolean).join(' · ')}
            </Text>
          </View>
        </View>
      </Card>

      <Card>
        <Text variant="micro" color="faint">
          {post?.kind === 'VIDEO' || !post ? 'VIDEO' : post.kind}
        </Text>
        <Text variant="bodyStrong">{post?.title || data.body || 'A new video'}</Text>
        {post?.caption && post.caption !== post.title ? (
          <Text variant="caption" color="dim" style={{ marginTop: theme.spacing.xs }}>
            {post.caption}
          </Text>
        ) : null}
        <View style={[styles.facts, { marginTop: theme.spacing.md, gap: theme.spacing.sm }]}>
          <Fact icon="time-outline" label="Posted" value={`${new Date(postedAt).toLocaleString()} (${relativeTime(postedAt)})`} />
          {post ? <Fact icon="pulse-outline" label="Status" value={post.statusNote ? `${post.status} — ${post.statusNote}` : post.status} /> : null}
          {post ? <Fact icon="finger-print-outline" label="Post id" value={post.externalId} /> : null}
          {data.automation ? <Fact icon="git-network-outline" label="Made by" value={data.automation.workflowName} /> : null}
        </View>
      </Card>

      {post && (post.views !== null || post.likes !== null || post.comments !== null) ? (
        <Card>
          <View style={[styles.row, styles.numbers]}>
            <Stat label="Views" value={post.views} />
            <Stat label="Likes" value={post.likes} />
            <Stat label="Comments" value={post.comments} />
          </View>
          {post.lastStatsAt ? (
            <Text variant="micro" color="faint" style={{ marginTop: theme.spacing.sm, textAlign: 'center' }}>
              Read {relativeTime(post.lastStatsAt)}
            </Text>
          ) : null}
        </Card>
      ) : null}

      <View style={{ gap: theme.spacing.sm }}>
        {link ? <Button label={`Open on ${platformLabel || 'the platform'}`} variant="primary" fullWidth onPress={open(link)} leftIcon={<Icon name="open-outline" size={16} color={theme.colors.ink} />} /> : null}
        {post ? <Button label="Post analytics" variant="secondary" fullWidth onPress={go(() => router.push({ pathname: '/post/[id]', params: { id: post.id } }))} /> : null}
        {channel ? <Button label="Channel" variant="secondary" fullWidth onPress={go(() => router.push(`/channel/${encodeURIComponent(channel.credentialId)}` as Href))} /> : null}
        {channel?.url ? <Button label="Open the channel" variant="ghost" fullWidth onPress={open(channel.url)} /> : null}
        {link ? (
          <Text variant="micro" color="faint" selectable numberOfLines={2} style={{ textAlign: 'center' }}>
            {link}
          </Text>
        ) : null}
      </View>
    </>
  );
}

function Fact({ icon, label, value }: { icon: React.ComponentProps<typeof Icon>['name']; label: string; value: string }) {
  const theme = useTheme();
  return (
    <View style={[styles.row, { gap: theme.spacing.sm }]}>
      <Icon name={icon} size={16} color={theme.colors.textFaint} />
      <Text variant="caption" color="dim" style={styles.factLabel}>
        {label}
      </Text>
      <Text variant="caption" style={styles.flex} numberOfLines={2} selectable>
        {value}
      </Text>
    </View>
  );
}

function Stat({ label, value }: { label: string; value: number | null }) {
  return (
    <View style={styles.number}>
      <Text variant="title">{value === null ? '—' : compactNumber(value)}</Text>
      <Text variant="micro" color="faint">
        {label}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  flex: { flex: 1, minWidth: 0 },
  center: { alignItems: 'center', justifyContent: 'center' },
  avatar: { width: 56, height: 56, borderRadius: 28, borderWidth: 2 },
  facts: {},
  factLabel: { width: 64 },
  numbers: { justifyContent: 'space-around' },
  number: { alignItems: 'center' },
});
