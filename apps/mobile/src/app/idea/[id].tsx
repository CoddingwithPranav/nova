import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ScrollView, View } from 'react-native';

import { Header } from '@/components/layout/Header';
import { Screen } from '@/components/layout/Screen';
import { GeneratingGlass, ReelThumb, ReelVideoPopup } from '@/components/media/ReelCompare';
import { Button, Card, EmptyState, Text } from '@/components/primitives';
import { useIdea, useInspiredReel, useSetIdeaStatus } from '@/hooks/api/ideas';
import { relativeTime } from '@/lib/format';
import { useTheme } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

/**
 * One idea, read-only beyond Save/Dismiss — the phone's counterpart to the
 * web's sticky detail panel, minus the storyboard planner and "Make a
 * video" (those stay on the dashboard for now; this is for reading an idea
 * and deciding whether to keep it).
 */
export default function IdeaScreen() {
  const theme = useTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const idea = useIdea(id);
  const setStatus = useSetIdeaStatus();
  const inspired = useInspiredReel(idea.data);
  const [popup, setPopup] = useState<{ id: string; label: string } | null>(null);

  if (idea.isError) {
    return (
      <Screen>
        <Header back title="Idea" />
        <EmptyState icon="cloud-offline-outline" tone="error" title="Could not open this idea" message={getErrorMessage(idea.error)} action="Try again" onAction={() => void idea.refetch()} />
      </Screen>
    );
  }
  if (!idea.data) {
    return (
      <Screen>
        <Header back title="Idea" />
      </Screen>
    );
  }

  const data = idea.data;
  const field = (label: string, value: string) =>
    value ? (
      <View style={{ gap: 2 }}>
        <Text variant="micro" color="faint">{label.toUpperCase()}</Text>
        <Text variant="body">{value}</Text>
      </View>
    ) : null;

  return (
    <Screen>
      <Header back title={data.origin === 'reel-inspired' ? 'Reel-inspired idea' : 'Idea'} subtitle={relativeTime(data.createdAt)} />
      <ScrollView contentContainerStyle={{ paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing['3xl'], gap: theme.spacing.md }}>
        {data.sourceVideoArtifactId || inspired.runId ? (
          <Card>
            <View style={{ flexDirection: 'row', gap: theme.spacing.md }}>
              {data.sourceVideoArtifactId ? (
                <ReelThumb
                  id={data.sourceVideoArtifactId}
                  label="Original reel"
                  onPress={() => setPopup({ id: data.sourceVideoArtifactId!, label: 'Original reel' })}
                />
              ) : null}
              {inspired.videoArtifactId ? (
                <ReelThumb
                  id={inspired.videoArtifactId}
                  label="Your idea"
                  onPress={() => setPopup({ id: inspired.videoArtifactId!, label: 'Your idea' })}
                />
              ) : inspired.runId && !inspired.failed ? (
                <GeneratingGlass percent={inspired.percent} label={`Generating your idea — ${inspired.percent}%`} />
              ) : inspired.failed ? (
                <View style={{ gap: theme.spacing.xs, width: 96 }}>
                  <Text variant="micro" color="failed">The render didn&apos;t finish.</Text>
                </View>
              ) : null}
            </View>
          </Card>
        ) : null}
        <Card>
          <View style={{ gap: theme.spacing.md }}>
            {data.sourceVideoArtifactId ? <Text variant="micro" color="faint">YOUR IDEA</Text> : null}
            <Text variant="h2">{data.title}</Text>
            {field('Hook', data.hook)}
            {field('Story', data.story)}
            {field('Emotion', data.emotion)}
            {field('Payoff', data.payoff)}
            {field('Video prompt', data.videoPrompt)}
            {data.styleBrief ? field('Learned from the Reel', data.styleBrief) : null}
          </View>
        </Card>
        <View style={{ flexDirection: 'row', gap: theme.spacing.sm }}>
          <Button
            variant="secondary"
            label={data.status === 'SAVED' ? 'Saved' : 'Save'}
            disabled={data.status === 'SAVED' || setStatus.isPending}
            onPress={() => setStatus.mutate({ id: data.id, status: 'SAVED' })}
            style={{ flex: 1 }}
          />
          <Button
            variant="destructive"
            label="Dismiss"
            disabled={data.status === 'DISMISSED' || setStatus.isPending}
            onPress={() => setStatus.mutate({ id: data.id, status: 'DISMISSED' }, { onSuccess: () => router.back() })}
            style={{ flex: 1 }}
          />
        </View>
      </ScrollView>
      <ReelVideoPopup id={popup?.id ?? null} label={popup?.label ?? ''} onClose={() => setPopup(null)} />
    </Screen>
  );
}
