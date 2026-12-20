import {
  DECISION_PRESENTATION,
  REEL_FREQUENCIES,
  reelApprovalComment,
  type ReelApprovalChannels,
  type ReelFrequency,
  type ReviewerDecision,
} from '@homelab/shared';
import { useState } from 'react';
import { Linking, StyleSheet, View } from 'react-native';

import { Button, Card, Chip, Input, Text, Toggle } from '@/components/primitives';
import { useGatewayCredential, useRoster } from '@/hooks/api/accounts';
import { useCredentials } from '@/hooks/api/tools';
import { useTheme } from '@/theme';

/**
 * A reel review's extra step, beside the generic card's Approve/Reject — the
 * phone's mirror of the dashboard's `reel-review-card.tsx`.
 *
 * Approving a reel review stands up its automation (reel-to-automation
 * Task 7); which channel(s) carry it there is picked here, from the same
 * `useCredentials` query the generated form's account picker already uses
 * (`@/hooks/api/tools`) — no second channel-listing call. The pick becomes
 * the decide endpoint's `comment`, exactly as `channelsFromComment` on the
 * API side reads it back (`reelApprovalComment`, `@homelab/shared`); Reject
 * needs none of this.
 */
export function ReelReviewCard({
  sourceUrl,
  onApprove,
  onReject,
  isPending,
  pendingDecision,
}: {
  sourceUrl: string;
  onApprove: (comment: string) => void;
  onReject: () => void;
  isPending: boolean;
  pendingDecision?: ReviewerDecision;
}) {
  const theme = useTheme();
  const youtube = useCredentials('youtube-studio');
  const facebook = useCredentials('facebook-studio');
  const youtubeChannels = youtube.data ?? [];
  const facebookPages = facebook.data ?? [];
  const [youtubeChannel, setYoutubeChannel] = useState<string | undefined>(undefined);
  const [facebookPage, setFacebookPage] = useState<string | undefined>(undefined);
  const noChannels = youtubeChannels.length === 0 && facebookPages.length === 0;

  // "Create a new Facebook Page" — a one-checkbox alternative to picking an
  // existing Page above. The gateway credential and signed-in account are
  // resolved automatically (the same roster Settings → Gateway reads) rather
  // than adding more pickers; a missing one is reported inline instead of
  // letting Approve be pressed with nothing for the API to act on.
  const [createPage, setCreatePage] = useState(false);
  const [pageName, setPageName] = useState('');
  // The same, for a brand-new YouTube channel — any signed-in Google profile
  // on the gateway can own one (Flow's roster is where those live).
  const [createChannel, setCreateChannel] = useState(false);
  const [channelName, setChannelName] = useState('');
  const [frequency, setFrequency] = useState<ReelFrequency>('thrice-weekly');
  const gatewayCredentialId = useGatewayCredential();
  const roster = useRoster(createPage || createChannel ? gatewayCredentialId.data : undefined);
  const usable = (account: { ready: boolean; signed_out: boolean; suspended: boolean }) => account.ready && !account.signed_out && !account.suspended;
  const facebookAccount = roster.data?.providers['facebook']?.accounts.find(usable);
  const googleAccount = roster.data?.providers['flow']?.accounts.find(usable);
  const createPageError = createPage
    ? !gatewayCredentialId.data
      ? 'No gateway connected — Settings → Gateway.'
      : roster.data && !facebookAccount
        ? 'No signed-in Facebook account on the gateway yet.'
        : null
    : null;
  const createChannelError = createChannel
    ? !gatewayCredentialId.data
      ? 'No gateway connected — Settings → Gateway.'
      : roster.data && !googleAccount
        ? 'No signed-in Google account on the gateway yet.'
        : null
    : null;

  const posts = Boolean(youtubeChannel || facebookPage || createPage || createChannel);

  const approve = () => {
    const channels: ReelApprovalChannels = {
      youtubeChannel,
      facebookPage,
      ...(createPage && gatewayCredentialId.data && facebookAccount && pageName.trim()
        ? { createFacebookPage: { gatewayCredentialId: gatewayCredentialId.data, account: facebookAccount.id, name: pageName.trim() } }
        : {}),
      ...(createChannel && gatewayCredentialId.data && googleAccount && channelName.trim()
        ? { createYoutubeChannel: { gatewayCredentialId: gatewayCredentialId.data, account: googleAccount.id, name: channelName.trim() } }
        : {}),
      ...(posts ? { frequency } : {}),
    };
    onApprove(reelApprovalComment(channels));
  };

  const createPageReady = createPage ? Boolean(gatewayCredentialId.data && facebookAccount && pageName.trim()) : true;
  const createChannelReady = createChannel ? Boolean(gatewayCredentialId.data && googleAccount && channelName.trim()) : true;

  return (
    <Card>
      <View style={{ gap: theme.spacing.sm }}>
        <Text variant="caption" color="faint" numberOfLines={1} onPress={() => void Linking.openURL(sourceUrl)}>
          From: {sourceUrl}
        </Text>

        <View style={{ gap: theme.spacing.xs }}>
          <Text variant="caption" color="faint">
            Post automatically (optional) — left unpicked, approving only saves this for the phone
          </Text>
          {noChannels ? (
            <Text variant="caption" color="faint">
              No channels connected yet — Settings → Gateway → Channels.
            </Text>
          ) : (
            <View style={[styles.wrap, { gap: theme.spacing.sm }]}>
              {youtubeChannels.map((row) => (
                <Chip
                  key={row.id}
                  label={`YouTube: ${row.name}`}
                  selected={youtubeChannel === row.id}
                  onPress={() => setYoutubeChannel((current) => (current === row.id ? undefined : row.id))}
                />
              ))}
              {facebookPages.map((row) => (
                <Chip
                  key={row.id}
                  label={`Facebook: ${row.name}`}
                  selected={facebookPage === row.id}
                  onPress={() => setFacebookPage((current) => (current === row.id ? undefined : row.id))}
                />
              ))}
            </View>
          )}
        </View>

        <View style={{ gap: theme.spacing.xs }}>
          <Toggle
            label="Create a new YouTube channel for this"
            detail="Made automatically on Approve, then posted to."
            value={createChannel}
            onChange={setCreateChannel}
          />
          {createChannel ? (
            <Input
              placeholder="Channel name"
              value={channelName}
              onChangeText={setChannelName}
              maxLength={100}
              error={createChannelError}
            />
          ) : null}
        </View>

        <View style={{ gap: theme.spacing.xs }}>
          <Toggle
            label="Create a new Facebook Page for this"
            detail="Made automatically on Approve, then posted to."
            value={createPage}
            onChange={setCreatePage}
          />
          {createPage ? (
            <Input
              placeholder="Page name"
              value={pageName}
              onChangeText={setPageName}
              maxLength={100}
              error={createPageError}
            />
          ) : null}
        </View>

        {posts ? (
          <View style={{ gap: theme.spacing.xs }}>
            <Text variant="caption" color="faint">
              How often new episodes post
            </Text>
            <View style={[styles.wrap, { gap: theme.spacing.sm }]}>
              {REEL_FREQUENCIES.map((option) => (
                <Chip key={option.id} label={option.label} selected={frequency === option.id} onPress={() => setFrequency(option.id)} />
              ))}
            </View>
          </View>
        ) : null}

        <View style={[styles.wrap, { gap: theme.spacing.sm }]}>
          <Button
            label={DECISION_PRESENTATION.APPROVED.label}
            variant="primary"
            size="sm"
            loading={isPending && pendingDecision === 'APPROVED'}
            disabled={isPending || !createPageReady || !createChannelReady}
            onPress={approve}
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
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  wrap: { flexDirection: 'row', flexWrap: 'wrap' },
});
