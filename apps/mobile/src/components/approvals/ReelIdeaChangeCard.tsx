import { DECISION_PRESENTATION, type ReviewerDecision } from '@homelab/shared';
import { router } from 'expo-router';
import { Linking, StyleSheet, View } from 'react-native';

import { Button, Card, Text } from '@/components/primitives';
import { useIdeaTopics } from '@/hooks/api/ideas';
import { useTheme } from '@/theme';

/**
 * A reel review that changes an existing channel's idea (`replaceTopic` on
 * its context). The channels are the topic's own, so there is nothing to
 * pick: Approve posts this video there and switches the topic and its
 * automation to the new idea; Reject keeps the idea it has. Once approved,
 * the channel's picture and details can follow (Edit channel).
 */
export function ReelIdeaChangeCard({
  sourceUrl,
  topic,
  decided,
  onApprove,
  onReject,
  isPending,
  pendingDecision,
}: {
  sourceUrl: string;
  topic: { key: string; label: string };
  decided: boolean;
  onApprove: () => void;
  onReject: () => void;
  isPending: boolean;
  pendingDecision?: ReviewerDecision;
}) {
  const theme = useTheme();
  const topics = useIdeaTopics();
  const saved = topics.data?.section.niches.find((entry) => entry.key === topic.key);
  const channelId = saved?.youtubeChannel ?? saved?.facebookPage;

  return (
    <Card>
      <View style={{ gap: theme.spacing.sm }}>
        <Text variant="title">A new idea for {topic.label}</Text>
        <Text variant="caption" color="dim">
          Approve to post this video and make every video after it follow this idea — same channel, same automation, same schedule. The old idea is kept under Earlier ideas. Reject to keep the idea it has.
        </Text>
        <Button label="Open the reel" variant="ghost" size="sm" onPress={() => void Linking.openURL(sourceUrl)} />
        {decided ? (
          channelId ? (
            <Button
              label="Update the channel's picture and name"
              variant="secondary"
              onPress={() => router.push({ pathname: '/channel/edit', params: { id: channelId, suggest: '1' } })}
            />
          ) : null
        ) : (
          <View style={[styles.wrap, { gap: theme.spacing.sm }]}>
            <Button
              label={DECISION_PRESENTATION.APPROVED.label}
              variant="primary"
              size="sm"
              loading={isPending && pendingDecision === 'APPROVED'}
              disabled={isPending}
              onPress={onApprove}
            />
            <Button
              label={DECISION_PRESENTATION.REJECTED.label}
              variant="destructive"
              size="sm"
              loading={isPending && pendingDecision === 'REJECTED'}
              disabled={isPending}
              onPress={onReject}
            />
          </View>
        )}
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  wrap: { flexDirection: 'row', flexWrap: 'wrap' },
});
