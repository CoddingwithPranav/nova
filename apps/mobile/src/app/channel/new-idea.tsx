import { isTerminalRunStatus } from '@homelab/shared';
import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Header } from '@/components/layout/Header';
import { Screen } from '@/components/layout/Screen';
import { Button, Card, ConfirmModal, EmptyState, Input, Text } from '@/components/primitives';
import { useChannelTopic, useReimagineTopic } from '@/hooks/api/channel-idea';
import { useRunStatus } from '@/hooks/api/ideas';
import { useTheme } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

/**
 * "Change this channel's idea from a reel" (docs/ideas-studio.md). The reel
 * is imported for the channel's topic and rendered as one video; approving
 * that video's review switches the topic and its automation to the new idea
 * — same channel, same schedule — and archives the old one. Rejecting keeps
 * the idea the channel has. Nothing changes until that approval.
 */
export default function ChannelNewIdeaScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { id, label, url: sharedUrl } = useLocalSearchParams<{ id: string; label?: string; url?: string }>();
  const topic = useChannelTopic(id);
  const reimagine = useReimagineTopic();
  const [url, setUrl] = useState(sharedUrl ?? '');
  const [confirming, setConfirming] = useState(false);
  const [runId, setRunId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = useRunStatus(runId ?? undefined, Boolean(runId));
  const settled = run.data && isTerminalRunStatus(run.data.status) ? run.data.status : null;
  const name = topic.data?.label ?? label ?? 'this channel';

  return (
    <Screen>
      <Header back title="New idea from a reel" subtitle={label} />
      <ScrollView contentContainerStyle={{ padding: theme.spacing.lg, paddingBottom: insets.bottom + theme.spacing.xl, gap: theme.spacing.lg }}>
        {topic.isLoading ? <ActivityIndicator color={theme.colors.signal} /> : null}
        {topic.isError ? (
          <EmptyState icon="cloud-offline-outline" tone="error" title="The lab did not answer" message={getErrorMessage(topic.error)} action="Try again" onAction={() => void topic.refetch()} />
        ) : null}
        {topic.data === null ? (
          <EmptyState
            icon="sparkles-outline"
            title="No automation posts here yet"
            message="A reel can only change the idea of a channel an automation already posts to. Import a reel from Ideas to start one."
          />
        ) : null}
        {topic.data ? (
          <>
            <Card>
              <View style={{ gap: 6 }}>
                <Text variant="micro" color="faint">THE IDEA NOW</Text>
                <Text variant="bodyStrong">{topic.data.niche}</Text>
                <Text variant="caption" color="dim">
                  {topic.data.format === 'story' ? 'A story' : topic.data.format === 'showcase' ? 'A showcase' : 'A set'} · {topic.data.language}
                </Text>
              </View>
            </Card>

            {!runId ? (
              <>
                <Text variant="body" color="dim">
                  Paste a reel whose idea you want {name} to make instead. The lab reads its pacing, look, movement and feeling — never its words, footage or music — and makes one original video from it. Approve that video and every video after it follows the new idea; the channel, its automation and its schedule stay.
                </Text>
                <Input value={url} onChangeText={setUrl} placeholder="https://www.instagram.com/reel/..." autoCapitalize="none" autoCorrect={false} editable={!reimagine.isPending} />
                {error ? <Text variant="caption" color="failed">{error}</Text> : null}
                <Button variant="primary" label="Make a video of the new idea" disabled={!url.trim() || reimagine.isPending} onPress={() => setConfirming(true)} />
              </>
            ) : (
              <Card>
                <View style={{ gap: theme.spacing.sm }}>
                  {!settled ? (
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.spacing.xs }}>
                      <ActivityIndicator color={theme.colors.signal} />
                      <Text variant="caption" color="dim">Making the video — {run.data?.status.toLowerCase() ?? 'queued'}. This takes a while; you can leave this screen.</Text>
                    </View>
                  ) : settled === 'COMPLETED' ? (
                    <Text variant="body">The video is ready for review. Approve it to switch {name} to this idea, or reject it to keep the one it has.</Text>
                  ) : (
                    <Text variant="caption" color="failed">The video did not finish ({settled.toLowerCase()}). {name} keeps its idea; open the run to retry it.</Text>
                  )}
                  {settled === 'COMPLETED' ? <Button variant="primary" label="Open the review" onPress={() => router.push('/review')} /> : null}
                  {settled && settled !== 'COMPLETED' ? <Button variant="secondary" label="Open runs" onPress={() => router.push('/runs')} /> : null}
                </View>
              </Card>
            )}

            {topic.data.previous?.length ? (
              <View style={{ gap: theme.spacing.sm }}>
                <Text variant="title">Earlier ideas</Text>
                {topic.data.previous.map((idea) => (
                  <Card key={idea.changedAt}>
                    <View style={{ gap: 4 }}>
                      <Text variant="bodyStrong">{idea.niche}</Text>
                      <Text variant="micro" color="faint">Until {new Date(idea.changedAt).toLocaleDateString()}</Text>
                    </View>
                  </Card>
                ))}
              </View>
            ) : null}

            <ConfirmModal
              visible={confirming}
              title={`Change ${name}'s idea?`}
              message="The lab makes one video of the new idea first. Nothing about the channel changes until you approve that video."
              confirmLabel="Make it"
              icon="sparkles"
              onCancel={() => setTimeout(() => setConfirming(false), 0)}
              onConfirm={() => {
                setTimeout(() => {
                  setConfirming(false);
                  setError(null);
                  reimagine.mutate(
                    { key: topic.data!.key, url: url.trim() },
                    { onSuccess: (r) => setRunId(r.runId), onError: (e) => setError(getErrorMessage(e)) },
                  );
                }, 0);
              }}
            />
          </>
        ) : null}
      </ScrollView>
    </Screen>
  );
}
