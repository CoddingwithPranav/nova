import { FACEBOOK_BIO_MAX, isTerminalStatus, parseSuggestedChannelText, type ChannelProfile } from '@homelab/shared';
import { Image } from 'expo-image';
import * as ImagePicker from 'expo-image-picker';
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Header } from '@/components/layout/Header';
import { Screen } from '@/components/layout/Screen';
import { contentSource } from '@/components/media/ArtifactMedia';
import { Button, Card, ConfirmModal, Icon, Input, Text } from '@/components/primitives';
import { useApplyProfile, useProfileSettled, useSuggestProfile, useWatchedJob } from '@/hooks/api/channel-idea';
import { useUploadFile } from '@/hooks/api/files';
import { useChannelDetail } from '@/hooks/api/performance';
import { useTheme } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

/**
 * A channel's picture and details, changed on YouTube or Facebook itself
 * (docs/channels.md, Editing a channel). "Suggest from the idea" drafts a
 * name, handle, description and picture from what the channel now makes;
 * every field can be edited, and the picture replaced from the phone's
 * photos. Apply is one Job of the platform's own tool, which reads the
 * change back. A Facebook Page's name is Meta's review, from the Page's own
 * settings, so a Page offers its bio and picture only.
 */
export default function ChannelEditScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { id, suggest: suggestNow } = useLocalSearchParams<{ id: string; suggest?: string }>();
  const detail = useChannelDetail(id);
  const channel = detail.data?.channel;
  const youtube = channel?.platform === 'YOUTUBE';

  const [name, setName] = useState('');
  const [handle, setHandle] = useState('');
  const [description, setDescription] = useState('');
  const [pictureId, setPictureId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  const suggest = useSuggestProfile();
  const [suggestion, setSuggestion] = useState<{ textJobId: string; pictureJobId: string | null } | null>(null);
  const textJob = useWatchedJob(suggestion?.textJobId ?? null);
  const pictureJob = useWatchedJob(suggestion?.pictureJobId ?? null);
  const upload = useUploadFile();
  const apply = useApplyProfile();
  const settled = useProfileSettled();
  const [applyJobId, setApplyJobId] = useState<string | null>(null);
  const applyJob = useWatchedJob(applyJobId);

  function startSuggestion() {
    if (!id) return;
    setError(null);
    suggest.mutate(id, { onSuccess: setSuggestion, onError: (e) => setError(getErrorMessage(e)) });
  }

  // Opened from an approved change of idea: the suggestion starts at once.
  useEffect(() => {
    if (suggestNow === '1' && id && !suggestion && !suggest.isPending) startSuggestion();
  }, [id, suggestNow]);

  useEffect(() => {
    const job = textJob.data;
    if (!job || job.status !== 'COMPLETED' || !channel) return;
    const text = (job.output as { text?: unknown } | null)?.text;
    const parsed = typeof text === 'string' ? parseSuggestedChannelText(text, channel.platform === 'YOUTUBE' ? 'YOUTUBE' : 'FACEBOOK') : null;
    if (!parsed) {
      setError('The suggestion came back without a name; write one, or ask again.');
      return;
    }
    if (channel.platform === 'YOUTUBE') {
      setName(parsed.name);
      setHandle(parsed.handle ?? '');
    }
    setDescription(parsed.description);
  }, [textJob.data?.status]);

  useEffect(() => {
    const job = pictureJob.data;
    const artifactId = job?.status === 'COMPLETED' ? (job.output as { artifactId?: unknown } | null)?.artifactId : null;
    if (typeof artifactId === 'string') setPictureId(artifactId);
  }, [pictureJob.data?.status]);

  useEffect(() => {
    const job = applyJob.data;
    if (!job || !isTerminalStatus(job.status) || !id) return;
    if (job.status === 'COMPLETED') settled.mutate({ credentialId: id, jobId: job.id });
  }, [applyJob.data?.status]);

  async function choosePhoto() {
    const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], allowsEditing: true, aspect: [1, 1], quality: 1 });
    const asset = result.canceled ? null : result.assets[0];
    if (!asset) return;
    setError(null);
    try {
      const artifact = await upload.mutateAsync({ input: { uri: asset.uri, name: asset.fileName ?? 'channel-picture.jpg', mimeType: asset.mimeType ?? 'image/jpeg' } });
      setPictureId(artifact.id);
    } catch (cause) {
      setError(getErrorMessage(cause, 'The photo did not upload.'));
    }
  }

  const profile: ChannelProfile = {
    ...(youtube && name.trim() && name.trim() !== channel?.label ? { name: name.trim() } : {}),
    ...(youtube && handle.trim() ? { handle: handle.trim().replace(/^@/, '') } : {}),
    ...(description.trim() ? { description: description.trim() } : {}),
    ...(pictureId ? { pictureArtifactId: pictureId } : {}),
  };
  const changed = Object.keys(profile).length > 0;
  const drafting = suggest.isPending || (Boolean(suggestion) && (!textJob.data || !isTerminalStatus(textJob.data.status) || (pictureJob.data ? !isTerminalStatus(pictureJob.data.status) : Boolean(suggestion?.pictureJobId))));
  const applying = apply.isPending || (Boolean(applyJobId) && (!applyJob.data || !isTerminalStatus(applyJob.data.status)));
  const tooLong = !youtube && description.trim().length > FACEBOOK_BIO_MAX;

  return (
    <Screen>
      <Header back title="Edit channel" subtitle={channel?.label} />
      <ScrollView contentContainerStyle={{ padding: theme.spacing.lg, paddingBottom: insets.bottom + theme.spacing.xl, gap: theme.spacing.lg }} keyboardShouldPersistTaps="handled">
        {!channel ? <ActivityIndicator color={theme.colors.signal} /> : null}
        {channel ? (
          <>
            <Button
              variant="secondary"
              label={drafting ? 'Drafting from the idea…' : 'Suggest from the idea'}
              leftIcon={drafting ? <ActivityIndicator color={theme.colors.text} /> : <Icon name="sparkles-outline" size={18} color={theme.colors.text} />}
              disabled={drafting || applying}
              onPress={startSuggestion}
            />

            <Card>
              <View style={[styles.row, { gap: theme.spacing.md }]}>
                {pictureId ? (
                  <Image source={contentSource(pictureId)} style={styles.avatar} contentFit="cover" />
                ) : channel.avatarUrl ? (
                  <Image source={{ uri: channel.avatarUrl }} style={styles.avatar} contentFit="cover" />
                ) : (
                  <View style={[styles.avatar, styles.center, { backgroundColor: theme.colors.line }]}>
                    <Icon name="image-outline" size={28} color={theme.colors.textDim} />
                  </View>
                )}
                <View style={{ flex: 1, gap: theme.spacing.xs }}>
                  <Text variant="caption" color="dim">{pictureId ? 'The new picture' : 'The picture now'}</Text>
                  <Button variant="secondary" label={upload.isPending ? 'Uploading…' : 'Choose photo'} disabled={upload.isPending || applying} onPress={() => void choosePhoto()} />
                </View>
              </View>
            </Card>

            {youtube ? (
              <>
                <Input label="Name" value={name} onChangeText={setName} placeholder={channel.label} hint="YouTube allows two name changes in 14 days." editable={!applying} />
                <Input label="Handle" value={handle} onChangeText={setHandle} placeholder={channel.handle?.replace(/^@/, '') ?? 'handle'} autoCapitalize="none" autoCorrect={false} hint="Without the @ — also two changes in 14 days." editable={!applying} />
              </>
            ) : (
              <Text variant="caption" color="faint">A Page's name is changed in Facebook itself (Settings → Page setup → Name), where Meta reviews it. Its bio and picture change here.</Text>
            )}
            <Input
              label={youtube ? 'Description' : 'Bio'}
              value={description}
              onChangeText={setDescription}
              multiline
              placeholder={youtube ? 'What a viewer gets, and how often' : 'One or two sentences'}
              error={tooLong ? `At most ${FACEBOOK_BIO_MAX} characters (${description.trim().length}).` : undefined}
              editable={!applying}
            />

            {error ? <Text variant="caption" color="failed">{error}</Text> : null}
            {apply.error ? <Text variant="caption" color="failed">{getErrorMessage(apply.error)}</Text> : null}
            {applyJob.data && isTerminalStatus(applyJob.data.status) ? (
              applyJob.data.status === 'COMPLETED' ? (
                <Text variant="caption" color="signal">Done — {channel.platform === 'YOUTUBE' ? 'YouTube Studio' : 'Facebook'} shows the change.</Text>
              ) : (
                <Text variant="caption" color="failed">{applyJob.data.error ?? `The change ${applyJob.data.status.toLowerCase()}.`}</Text>
              )
            ) : null}
            {applying ? (
              <View style={[styles.row, { gap: theme.spacing.xs }]}>
                <ActivityIndicator color={theme.colors.signal} />
                <Text variant="caption" color="dim">Changing it on {youtube ? 'YouTube' : 'Facebook'} — {applyJob.data?.status.toLowerCase() ?? 'queued'}…</Text>
              </View>
            ) : null}

            <Button variant="primary" label={`Apply on ${youtube ? 'YouTube' : 'Facebook'}`} disabled={!changed || tooLong || applying || drafting || upload.isPending} onPress={() => setConfirming(true)} />
            {applyJob.data?.status === 'COMPLETED' ? <Button variant="secondary" label="Back to the channel" onPress={() => router.back()} /> : null}

            <ConfirmModal
              visible={confirming}
              title={`Change ${channel.label} on ${youtube ? 'YouTube' : 'Facebook'}?`}
              message={[
                profile.name ? `Name: ${profile.name}` : null,
                profile.handle ? `Handle: @${profile.handle}` : null,
                profile.description ? `${youtube ? 'Description' : 'Bio'}: ${profile.description.slice(0, 120)}${profile.description.length > 120 ? '…' : ''}` : null,
                profile.pictureArtifactId ? 'A new picture' : null,
              ]
                .filter(Boolean)
                .join('\n')}
              confirmLabel="Apply"
              icon="create-outline"
              onCancel={() => setTimeout(() => setConfirming(false), 0)}
              onConfirm={() => {
                setTimeout(() => {
                  setConfirming(false);
                  setError(null);
                  apply.mutate({ credentialId: id, profile }, { onSuccess: (r) => setApplyJobId(r.jobId) });
                }, 0);
              }}
            />
          </>
        ) : null}
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  center: { alignItems: 'center', justifyContent: 'center' },
  avatar: { width: 72, height: 72, borderRadius: 36 },
});
