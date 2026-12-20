import { PLATFORMS } from '@homelab/shared';
import * as Linking from 'expo-linking';
import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';

import { Header } from '@/components/layout/Header';
import { Screen } from '@/components/layout/Screen';
import { ArtifactVideo } from '@/components/media/ArtifactMedia';
import { PostThumb } from '@/components/performance/PostRow';
import { Button, Card, ConfirmModal, EmptyState, Icon, Text } from '@/components/primitives';
import { useDeletePost, usePost } from '@/hooks/api/performance';
import { compactNumber, humanize, percent, relativeTime } from '@/lib/format';
import { useTheme } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

/** One post: its video, its numbers over time, and the two ways to delete it. */
export default function PostScreen() {
  const theme = useTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const post = usePost(id);
  const remove = useDeletePost();
  const [confirm, setConfirm] = useState<'platform' | 'lab' | null>(null);

  const data = post.data;
  if (post.isError) {
    return (
      <Screen>
        <Header back title="Post" />
        <EmptyState icon="cloud-offline-outline" tone="error" title="Could not load this post" message={getErrorMessage(post.error)} action="Try again" onAction={() => void post.refetch()} />
      </Screen>
    );
  }
  if (!data) {
    return (
      <Screen>
        <Header back title="Post" />
      </Screen>
    );
  }

  const meta = PLATFORMS[data.platform];
  const numbers = Object.entries(data.numbers).filter(([, value]) => value !== null) as Array<[string, number]>;
  const snapshots = [...data.snapshots].reverse().slice(0, 8);
  // Instagram deletes only for Facebook-Login apps and TikTok has no delete:
  // no tool means the button would promise something the API cannot do.
  const canDeleteOnPlatform = !!meta.deleteTool && data.status === 'LIVE';

  return (
    <Screen>
      <Header back title={meta.label} subtitle={`${data.accountLabel} · ${relativeTime(data.publishedAt)}`} />
      <ScrollView contentContainerStyle={{ padding: theme.spacing.lg, gap: theme.spacing.lg, paddingBottom: theme.spacing['3xl'] }}>
        {data.videoArtifactId ? (
          <View style={[styles.video, { borderRadius: theme.radius.lg, backgroundColor: theme.colors.panel }]}>
            <ArtifactVideo id={data.videoArtifactId} style={styles.fill} />
          </View>
        ) : (
          <View style={styles.center}>
            <PostThumb post={data} size={140} />
          </View>
        )}
        <View style={{ gap: theme.spacing.xs }}>
          <Text variant="h2">{data.title}</Text>
          {data.status !== 'LIVE' ? (
            <Text variant="caption" color="failed">
              {humanize(data.status.toLowerCase())}
              {data.statusNote ? ` — ${data.statusNote}` : ''}
            </Text>
          ) : null}
          {data.caption ? (
            <Text color="dim" selectable>
              {data.caption}
            </Text>
          ) : null}
        </View>

        <View style={[styles.grid, { gap: theme.spacing.sm }]}>
          {numbers.map(([key, value]) => (
            <Card key={key} style={styles.cell}>
              <Text variant="numeric">{compactNumber(value)}</Text>
              <Text variant="micro" color="faint">
                {(key === 'views' ? meta.viewsLabel : humanize(key)).toUpperCase()}
              </Text>
            </Card>
          ))}
          <Card style={styles.cell}>
            <Text variant="numeric">{percent(data.engagementRate)}</Text>
            <Text variant="micro" color="faint">
              ENGAGEMENT
            </Text>
          </Card>
        </View>

        {snapshots.length ? (
          <Card>
            <View style={{ gap: theme.spacing.sm }}>
              <Text variant="title">Over time</Text>
              {snapshots.map((snapshot) => (
                <View key={snapshot.capturedAt} style={[styles.row, { justifyContent: 'space-between' }]}>
                  <Text variant="caption" color="dim">
                    {relativeTime(snapshot.capturedAt)}
                  </Text>
                  <Text variant="caption" tabularNums>
                    {compactNumber(snapshot.numbers.views ?? null)} views · {compactNumber(snapshot.numbers.likes ?? null)} likes
                  </Text>
                </View>
              ))}
            </View>
          </Card>
        ) : null}

        {data.url ? (
          <Button label={`Open on ${meta.label}`} variant="secondary" leftIcon={<Icon name="open-outline" size={18} color={theme.colors.text} />} onPress={() => void Linking.openURL(data.url!)} />
        ) : null}
        {canDeleteOnPlatform ? <Button label={`Delete from ${meta.label}`} variant="destructive" onPress={() => setConfirm('platform')} /> : null}
        {!meta.deleteTool ? (
          <Text variant="caption" color="faint">
            {meta.label} cannot delete through its API — do it by hand in {meta.deleteByHand}.
          </Text>
        ) : null}
        <Button label="Remove from the lab's history" variant="ghost" onPress={() => setConfirm('lab')} />
        {remove.isError ? (
          <Text variant="caption" color="failed">
            {getErrorMessage(remove.error)}
          </Text>
        ) : null}
      </ScrollView>

      <ConfirmModal
        visible={confirm !== null}
        title={confirm === 'platform' ? `Delete from ${meta.label}?` : 'Remove from history?'}
        message={
          confirm === 'platform'
            ? 'The post is deleted from the account. The lab keeps a tombstone so it is never re-imported.'
            : 'The post stays live on the platform; the lab stops tracking and showing it.'
        }
        confirmLabel={confirm === 'platform' ? 'Delete' : 'Remove'}
        destructive
        icon="trash-outline"
        loading={remove.isPending}
        onCancel={() => setTimeout(() => setConfirm(null), 0)}
        onConfirm={() => {
          if (!id || !confirm) return;
          const scope = confirm;
          void remove.mutateAsync({ id, scope }).then(
            () =>
              setTimeout(() => {
                setConfirm(null);
                router.back();
              }, 0),
            () => setTimeout(() => setConfirm(null), 0),
          );
        }}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  video: { width: '100%', aspectRatio: 9 / 12, overflow: 'hidden' },
  fill: { flex: 1 },
  center: { alignItems: 'center' },
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  cell: { flexBasis: '30%', flexGrow: 1 },
  row: { flexDirection: 'row', alignItems: 'center' },
});
