import { isTerminalRunStatus, type ContentIdea } from '@homelab/shared';
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ActivityIndicator, ScrollView, View } from 'react-native';

import { Header } from '@/components/layout/Header';
import { Screen } from '@/components/layout/Screen';
import { Button, Card, Chip, ConfirmModal, Input, Text } from '@/components/primitives';
import { useIdeaTopics, useIdeas, useImportReel, useRunStatus } from '@/hooks/api/ideas';
import { getErrorMessage } from '@/utils/errorUtils';
import { useTheme } from '@/theme';

function CompareCard({ label, idea, highlight }: { label: string; idea: ContentIdea; highlight?: boolean }) {
  const theme = useTheme();
  return (
    <Card style={highlight ? { borderColor: theme.colors.signal } : undefined}>
      <View style={{ gap: 6 }}>
        <Text variant="micro" color={highlight ? 'signal' : 'faint'}>{label.toUpperCase()}</Text>
        <Text variant="bodyStrong">{idea.title}</Text>
        <Text variant="caption" color="dim">{idea.hook}</Text>
        {idea.styleBrief ? <Text variant="micro" color="faint">Style: {idea.styleBrief}</Text> : null}
      </View>
    </Card>
  );
}

/**
 * "Make something inspired by this Reel" — the phone's counterpart to the
 * dashboard's `ImportReelDialog`. Same graph (`media.import-url` ->
 * `ffmpeg` frameGrid -> `ideas.reel-inspire`), same comparison once it
 * settles.
 *
 * Nothing is sent to the backend until the operator confirms — "Make an
 * idea from it" only opens a `ConfirmModal`; the mutation fires from its
 * Yes. A plain `Alert.alert` would do here, but the Pressable crash this
 * app inherited from zivochat means every confirmation goes through
 * `ConfirmModal` instead (see `apps/mobile/CLAUDE.md`).
 *
 * Reached two ways: from a topic's own header button (`nicheKey` already
 * known), or from the OS share sheet (`url` pre-filled, no topic yet — a
 * share carries a link, not which of the operator's topics it is for), in
 * which case a topic picker stands in for the missing param.
 */
export default function ImportReelScreen() {
  const theme = useTheme();
  const queryClient = useQueryClient();
  const params = useLocalSearchParams<{ nicheKey?: string; nicheLabel?: string; url?: string }>();
  const topics = useIdeaTopics();
  const [pickedNicheKey, setPickedNicheKey] = useState<string | undefined>(undefined);
  const nicheKey = params.nicheKey ?? pickedNicheKey;
  const niches = topics.data?.section.niches ?? [];
  const nicheLabel = params.nicheLabel ?? niches.find((n) => n.key === nicheKey)?.label;
  const pickedTopic = niches.find((n) => n.key === nicheKey);
  const pickedChannel = pickedTopic?.automationWorkflowId ? (pickedTopic.youtubeChannel ?? pickedTopic.facebookPage) : undefined;
  const [url, setUrl] = useState(params.url ?? '');
  const [runId, setRunId] = useState<string | null>(null);
  const [result, setResult] = useState<ContentIdea | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  const importReel = useImportReel();
  const run = useRunStatus(runId ?? undefined, Boolean(runId) && !result);
  const current = useIdeas(nicheKey, ['NEW', 'SAVED']);

  useEffect(() => {
    if (!run.data || !isTerminalRunStatus(run.data.status)) return;
    if (run.data.status !== 'COMPLETED') {
      setError(`The import did not finish (${run.data.status.toLowerCase()}).`);
      setRunId(null);
      return;
    }
    void current
      .refetch()
      .then((r) => {
        const found = r.data?.ideas.find((idea) => idea.origin === 'reel-inspired');
        if (found) setResult(found);
        else setError('The run finished, but no idea was recorded — it may have been screened out.');
      })
      .finally(() => void queryClient.invalidateQueries({ queryKey: ['ideas'] }));
    // Only the run's own settlement should re-trigger this.
  }, [run.data?.status]);

  const working = importReel.isPending || (Boolean(runId) && !result);
  const previousIdea = current.data?.ideas[0] ?? null;

  return (
    <Screen>
      <Header back title={`Inspired by a Reel`} subtitle={nicheLabel} />
      <ScrollView contentContainerStyle={{ paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing['3xl'], gap: theme.spacing.lg }}>
        {!result ? (
          <>
            <Text variant="body" color="dim">
              {nicheLabel
                ? `Paste an Instagram Reel's link. The lab reads its pacing, visual tone and music style — never its words, footage or music — and writes an original idea in that spirit for ${nicheLabel}.`
                : "Paste or share an Instagram Reel's link, and pick which topic it's for. The lab reads its pacing, visual tone and music style — never its words, footage or music — and writes an original idea in that spirit."}
            </Text>
            {!params.nicheKey && niches.length > 0 ? (
              <>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: theme.spacing.xs }}>
                  {niches.map((n) => (
                    <Chip key={n.key} label={n.label} selected={nicheKey === n.key} onPress={working ? undefined : () => setPickedNicheKey(n.key)} />
                  ))}
                </ScrollView>
                {!nicheKey ? (
                  <Text variant="caption" color="faint">Optional — pick a topic above, or leave it: approving later creates one for you.</Text>
                ) : null}
              </>
            ) : null}
            {pickedChannel && !working ? (
              // A topic that already posts to a channel can take this reel as
              // its new idea instead (docs/ideas-studio.md, Change a channel's idea).
              <Button
                variant="secondary"
                label={`Make it ${nicheLabel}'s new idea instead`}
                onPress={() => router.replace({ pathname: '/channel/new-idea', params: { id: pickedChannel, label: nicheLabel ?? '', url: url.trim() } })}
              />
            ) : null}
            <Input value={url} onChangeText={setUrl} placeholder="https://www.instagram.com/reel/..." autoCapitalize="none" autoCorrect={false} editable={!working} />
            {working ? (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.spacing.xs }}>
                <ActivityIndicator color={theme.colors.signal} />
                <Text variant="caption" color="dim">
                  {importReel.isPending ? 'Starting…' : `Reading the Reel — ${run.data?.status.toLowerCase() ?? 'queued'}…`}
                </Text>
              </View>
            ) : null}
            {error ? <Text variant="caption" color="failed">{error}</Text> : null}
            <Button
              variant="primary"
              label="Make an idea from it"
              disabled={!url.trim() || working}
              onPress={() => setConfirming(true)}
            />
            <ConfirmModal
              visible={confirming}
              title="Make a similar video from this?"
              message="The lab reads this Reel's pacing, visual tone and music style — never its words, footage or music — and writes an original idea in that spirit. Nothing happens until you confirm."
              confirmLabel="Make it"
              icon="sparkles"
              onCancel={() => setTimeout(() => setConfirming(false), 0)}
              onConfirm={() => {
                setTimeout(() => {
                  setConfirming(false);
                  setError(null);
                  importReel.mutate(
                    { ...(nicheKey ? { nicheKey } : {}), url: url.trim() },
                    { onSuccess: (r) => setRunId(r.runId), onError: (e) => setError(getErrorMessage(e)) },
                  );
                }, 0);
              }}
            />
          </>
        ) : (
          <>
            <Text variant="body" color="dim">
              Compare the new idea against {previousIdea ? "the topic's current one" : 'nothing yet — this topic has no other idea'}:
            </Text>
            <CompareCard label="Inspired by the Reel" idea={result} highlight />
            {previousIdea ? <CompareCard label="Current" idea={previousIdea} /> : null}
            <Button variant="primary" label="Done" onPress={() => router.back()} />
          </>
        )}
      </ScrollView>
    </Screen>
  );
}
