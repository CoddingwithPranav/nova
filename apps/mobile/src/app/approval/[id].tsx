import {
  isReelApprovalContext,
  replacedTopicOf,
  isStoryApproval,
  decisionNeedsFeedback,
  DECISION_PRESENTATION,
  previewKindFor,
  REVIEWER_DECISIONS,
  type ApprovalDto,
  type ReviewerDecision,
} from '@homelab/shared';
import * as Clipboard from 'expo-clipboard';
import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ReelIdeaChangeCard } from '@/components/approvals/ReelIdeaChangeCard';
import { ReelReviewCard } from '@/components/approvals/ReelReviewCard';
import { UploadKitCard } from '@/components/approvals/UploadKit';
import { shareArtifact } from '@/lib/files/share';
import { Header } from '@/components/layout/Header';
import { Screen } from '@/components/layout/Screen';
import { ArtifactAudio, ArtifactImage, ArtifactVideo } from '@/components/media/ArtifactMedia';
import { Button, Card, Chip, EmptyState, Input, Text } from '@/components/primitives';
import { useApproval, useDecide, usePublishingPreview } from '@/hooks/api/approvals';
import { useFile } from '@/hooks/api/files';
import { relativeTime, untilTime } from '@/lib/format';
import { dismissReviewNotification } from '@/lib/push';
import { useTheme } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

const OUTCOME: Record<ReviewerDecision, string> = {
  APPROVED: 'Approved — the run continues.',
  REJECTED: 'Rejected.',
  REGENERATE: 'Sent back to be generated again.',
  CHANGES_REQUESTED: 'Changes requested.',
};

const VARIANT: Record<ReviewerDecision, 'primary' | 'destructive' | 'secondary'> = {
  APPROVED: 'primary',
  REJECTED: 'destructive',
  REGENERATE: 'secondary',
  CHANGES_REQUESTED: 'secondary',
};

/**
 * One review, decided from the phone: the files under review played in place,
 * what the node was given, the daily-cap warning, a note, and the same four
 * decisions the dashboard and Discord offer (one table in `shared`).
 */
export default function ApprovalScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { id } = useLocalSearchParams<{ id: string }>();
  const approval = useApproval(id);
  const data = approval.data;
  const pending = data?.decision === 'PENDING';
  const preview = usePublishingPreview(data?.workflowRunId, pending);
  const decide = useDecide(id ?? '');
  const [comment, setComment] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<string | null>(null);

  if (approval.isError) {
    return (
      <Screen>
        <Header back title="Review" />
        <EmptyState icon="cloud-offline-outline" tone="error" title="Could not open this review" message={getErrorMessage(approval.error)} action="Try again" onAction={() => void approval.refetch()} />
      </Screen>
    );
  }
  if (!data) {
    return (
      <Screen>
        <Header back title="Review" />
      </Screen>
    );
  }

  const warnings = (preview.data ?? []).map((entry) => entry.warning).filter((warning): warning is string => Boolean(warning));
  // A reel review's context picks its own card — a channel choice before
  // Approve, in place of the free-text note (reel-to-automation Task 7/9).
  const reelContext = isReelApprovalContext(data.context) ? data.context : null;
  // A change of an existing channel's idea: its own card, no channel pick.
  const replacing = replacedTopicOf(data.context);

  const submit = (decision: ReviewerDecision, note?: string) => {
    setProblem(null);
    decide.mutate(
      { decision, ...(note ? { comment: note } : {}) },
      {
        onSuccess: () => {
          if (id) void dismissReviewNotification(id);
          setOutcome(OUTCOME[decision]);
          setTimeout(() => router.back(), 900);
        },
        onError: (error) => setProblem(getErrorMessage(error)),
      },
    );
  };

  const choose = (decision: ReviewerDecision) => {
    const note = comment.trim();
    // Regenerate and Request changes exist to carry an instruction downstream;
    // without one they are a rejection that spends quota.
    if (decisionNeedsFeedback(decision) && !note) {
      setProblem(`Say what to change before choosing “${DECISION_PRESENTATION[decision].label}”.`);
      return;
    }
    submit(decision, note || undefined);
  };

  return (
    <Screen>
      <Header
        back
        title={data.title}
        subtitle={`${data.category ? `${data.category} · ` : ''}waiting ${relativeTime(data.createdAt)}${data.expiresAt ? ` · ${pending ? 'expires' : 'expired'} ${pending ? untilTime(data.expiresAt) : relativeTime(data.expiresAt)}` : ''}`}
      />
      <ScrollView contentContainerStyle={{ padding: theme.spacing.lg, gap: theme.spacing.lg, paddingBottom: insets.bottom + theme.spacing['3xl'] }} keyboardShouldPersistTaps="handled">
        {data.instructions ? <Text color="dim">{data.instructions}</Text> : null}

        {data.attachments.map((artifactId) => (
          <Attachment key={artifactId} id={artifactId} shareable={(Boolean(data.category) && !isStoryApproval(data)) || data.kit.length > 0} />
        ))}

        <Hashtags kit={data.kit} />
        {data.kit.length > 0 ? <UploadKitCard kit={data.kit} /> : null}

        {data.context !== null && data.context !== undefined && data.kit.length === 0 ? (
          <Card>
            <Text variant="caption" color="dim" selectable style={styles.mono} numberOfLines={40}>
              {JSON.stringify(data.context, null, 2)}
            </Text>
          </Card>
        ) : null}

        {pending && warnings.length > 0 ? (
          <Card>
            {warnings.map((warning) => (
              <Text key={warning} variant="caption" color="failed">
                {warning}
              </Text>
            ))}
            <Text variant="caption" color="faint">
              The other platforms still post. Settings → Publishing raises an account’s limit.
            </Text>
          </Card>
        ) : null}

        {reelContext && replacing && (pending || data.decision === 'APPROVED') ? (
          <View style={{ gap: theme.spacing.sm }}>
            <ReelIdeaChangeCard
              sourceUrl={reelContext.sourceUrl}
              topic={replacing}
              decided={!pending}
              isPending={decide.isPending}
              pendingDecision={decide.variables?.decision}
              onApprove={() => submit('APPROVED')}
              onReject={() => submit('REJECTED')}
            />
            {outcome ? <Text color="completed">{outcome}</Text> : null}
            {problem ? (
              <Text variant="caption" color="failed">
                {problem}
              </Text>
            ) : null}
          </View>
        ) : pending && reelContext ? (
          // A reel review's one extra step: which channel(s), if any, Approve
          // carries into its automation (reel-to-automation Task 7).
          // Regenerate/Request changes are not offered here — this gate has
          // no downstream node to send an instruction to.
          <View style={{ gap: theme.spacing.sm }}>
            <ReelReviewCard
              sourceUrl={reelContext.sourceUrl}
              isPending={decide.isPending}
              pendingDecision={decide.variables?.decision}
              onApprove={(decisionComment) => submit('APPROVED', decisionComment)}
              onReject={() => submit('REJECTED')}
            />
            {outcome ? <Text color="completed">{outcome}</Text> : null}
            {problem ? (
              <Text variant="caption" color="failed">
                {problem}
              </Text>
            ) : null}
          </View>
        ) : pending ? (
          <View style={{ gap: theme.spacing.sm }}>
            <Input
              label="Note"
              value={comment}
              onChangeText={setComment}
              placeholder="What to change, or a note for later (optional to approve)"
              multiline
              maxLength={2000}
            />
            <View style={[styles.buttons, { gap: theme.spacing.sm }]}>
              {REVIEWER_DECISIONS.map((decision) => (
                <Button
                  key={decision}
                  label={labelFor(decision, Boolean(data.category) && !isStoryApproval(data))}
                  variant={VARIANT[decision]}
                  size="sm"
                  loading={decide.isPending && decide.variables?.decision === decision}
                  disabled={decide.isPending || outcome !== null}
                  onPress={() => choose(decision)}
                />
              ))}
            </View>
            {outcome ? <Text color="completed">{outcome}</Text> : null}
            {problem ? (
              <Text variant="caption" color="failed">
                {problem}
              </Text>
            ) : null}
          </View>
        ) : (
          <Text color="dim">
            {data.decision.toLowerCase().replace('_', ' ')}
            {data.reviewerName ? ` by ${data.reviewerName}` : ''}
            {data.decidedAt ? ` ${relativeTime(data.decidedAt)}` : ''}
            {data.comment ? ` — ${data.comment}` : ''}
          </Text>
        )}
      </ScrollView>
    </Screen>
  );
}

/**
 * Every hashtag the kit carries, as chips: tap one to copy it, or copy them
 * all — broad first, then niche, then what is trending this week (the order
 * `ideas.package` writes them in).
 */
function Hashtags({ kit }: { kit: ApprovalDto['kit'] }) {
  const theme = useTheme();
  const [copied, setCopied] = useState<string | null>(null);
  const tags = [...new Set(kit.flatMap((entry) => [...(entry.hashtags ?? []), ...(entry.tags ?? [])]).map((tag) => `#${tag.replace(/^#+/, '').replace(/\s+/g, '')}`))].filter((tag) => tag.length > 1);
  if (tags.length === 0) return null;
  const copy = (text: string, what: string) => {
    void Clipboard.setStringAsync(text).then(() => {
      setCopied(what);
      setTimeout(() => setCopied(null), 1500);
    });
  };
  return (
    <Card>
      <View style={[styles.hashHeader, { marginBottom: theme.spacing.sm }]}>
        <Text variant="bodyStrong">#Hashtags</Text>
        <Button label={copied === 'all' ? 'Copied' : 'Copy all'} size="sm" variant="secondary" onPress={() => copy(tags.join(' '), 'all')} />
      </View>
      <View style={[styles.hashWrap, { gap: theme.spacing.xs }]}>
        {tags.map((tag) => (
          <Chip key={tag} label={copied === tag ? 'Copied' : tag} onPress={() => copy(tag, tag)} />
        ))}
      </View>
    </Card>
  );
}

/**
 * A topic's review is a video the operator posts by hand, so the two answers
 * read as what they mean there: it went out, or it is skipped. The decisions
 * themselves are unchanged — only the words on the buttons.
 */
function labelFor(decision: ReviewerDecision, posting: boolean): string {
  if (posting && decision === 'APPROVED') return 'Posted';
  if (posting && decision === 'REJECTED') return 'Skip';
  return DECISION_PRESENTATION[decision].label;
}

/** One file under review, shown by what it is — a video to post gets a Share button right under it, its thumbnail a Download one. */
function Attachment({ id, shareable = false }: { id: string; shareable?: boolean }) {
  const theme = useTheme();
  const { width } = useWindowDimensions();
  const file = useFile(id);
  const mediaWidth = width - theme.spacing.lg * 2;
  if (!file.data) return <View style={{ height: 160, borderRadius: theme.radius.lg, backgroundColor: theme.colors.panel }} />;
  const kind = previewKindFor(file.data.mimeType, file.data.filename);
  return (
    <View style={{ gap: theme.spacing.xs }}>
      {kind === 'video' ? (
        <View style={{ gap: theme.spacing.sm }}>
          <View style={{ width: mediaWidth, height: mediaWidth * 1.25, borderRadius: theme.radius.lg, overflow: 'hidden', backgroundColor: theme.colors.panel }}>
            <ArtifactVideo id={id} style={styles.fill} />
          </View>
          {shareable ? (
            <ShareFile
              id={id}
              filename={file.data.filename}
              mimeType={file.data.mimeType}
              label="Share video — YouTube, Facebook…"
              busyLabel="Getting the video…"
              hint="The title, description and caption are below — tap one to copy it, then paste it in the app."
            />
          ) : null}
        </View>
      ) : kind === 'image' ? (
        <View style={{ gap: theme.spacing.sm }}>
          <ArtifactImage id={id} fit="contain" style={{ width: mediaWidth, height: mediaWidth, borderRadius: theme.radius.lg }} />
          {shareable ? (
            <ShareFile
              id={id}
              filename={file.data.filename}
              mimeType={file.data.mimeType}
              label="Download thumbnail"
              busyLabel="Getting the picture…"
              hint="Save it to Photos or Files, then pick it as the custom thumbnail when you post."
            />
          ) : null}
        </View>
      ) : kind === 'audio' ? (
        <ArtifactAudio id={id} title={file.data.filename} />
      ) : null}
      <Text variant="micro" color="faint" numberOfLines={1} onPress={() => router.push({ pathname: '/file/[id]', params: { id } })}>
        {file.data.filename}
      </Text>
    </View>
  );
}

/**
 * Downloads a file with this session and opens Android's share sheet — which
 * posts it (YouTube, Facebook) or saves it (Photos, Files, Drive) without a
 * storage permission.
 */
function ShareFile({ id, filename, mimeType, label, busyLabel, hint }: { id: string; filename: string; mimeType: string; label: string; busyLabel: string; hint: string }) {
  const [sharing, setSharing] = useState<string | null>(null);
  return (
    <>
      <Button
        label={sharing === 'busy' ? busyLabel : label}
        variant="primary"
        loading={sharing === 'busy'}
        disabled={sharing === 'busy'}
        onPress={() => {
          setSharing('busy');
          shareArtifact(id, filename, mimeType).then(
            () => setSharing(null),
            (error: unknown) => setSharing(getErrorMessage(error)),
          );
        }}
      />
      {sharing && sharing !== 'busy' ? (
        <Text variant="caption" color="failed">
          {sharing}
        </Text>
      ) : (
        <Text variant="caption" color="faint">
          {hint}
        </Text>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  mono: { fontFamily: 'monospace' },
  hashHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  hashWrap: { flexDirection: 'row', flexWrap: 'wrap' },
  buttons: { flexDirection: 'row', flexWrap: 'wrap' },
  fill: { flex: 1 },
});
