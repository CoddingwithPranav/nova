import { previewKindFor } from '@homelab/shared';
import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native';

import { Header } from '@/components/layout/Header';
import { Screen } from '@/components/layout/Screen';
import { ArtifactAudio, ArtifactHtml, ArtifactImage, ArtifactText, ArtifactVideo, KindIcon } from '@/components/media/ArtifactMedia';
import { Button, Card, ConfirmModal, EmptyState, Icon, IconButton, Input, Sheet, Text } from '@/components/primitives';
import { useDeleteFile, useFile, useKeepFile, useRenameFile } from '@/hooks/api/files';
import { shareArtifact } from '@/lib/files/share';
import { bytes, humanize, relativeTime } from '@/lib/format';
import { isHtmlFile } from '@/lib/visualTheme';
import { useTheme } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';
import { SaveAppPrompt } from '@/components/apps/SaveAppPrompt';

/** One file: previewed in place, with keep, rename, share and delete. */
export default function FileScreen() {
  const theme = useTheme();
  const { width } = useWindowDimensions();
  const { id } = useLocalSearchParams<{ id: string }>();
  const file = useFile(id);
  const keep = useKeepFile();
  const remove = useDeleteFile();
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const data = file.data;
  if (file.isError) {
    return (
      <Screen>
        <Header back title="File" />
        <EmptyState icon="cloud-offline-outline" tone="error" title="Could not open this file" message={getErrorMessage(file.error)} action="Try again" onAction={() => void file.refetch()} />
      </Screen>
    );
  }
  if (!data) {
    return (
      <Screen>
        <Header back title="File" />
      </Screen>
    );
  }

  const preview = previewKindFor(data.mimeType, data.filename);
  const mediaWidth = width - theme.spacing.lg * 2;

  async function share() {
    if (!data) return;
    setSharing(true);
    setError(null);
    try {
      await shareArtifact(data.id, data.filename, data.mimeType);
    } catch (cause) {
      setError(getErrorMessage(cause, 'Could not share the file.'));
    } finally {
      setSharing(false);
    }
  }

  return (
    <Screen>
      <Header
        back
        title={data.filename}
        subtitle={`${bytes(data.bytes)} · ${relativeTime(data.createdAt)}`}
        right={
          <View style={[styles.actions, { gap: theme.spacing.xs }]}>
            <IconButton icon="share-outline" label="Share or save" disabled={sharing || data.missing} onPress={() => void share()} />
            <IconButton icon="trash-outline" label="Delete file" tone="danger" onPress={() => setDeleting(true)} />
          </View>
        }
      />
      <ScrollView contentContainerStyle={{ padding: theme.spacing.lg, gap: theme.spacing.lg, paddingBottom: theme.spacing['3xl'] }}>
        {data.missing ? (
          <EmptyState icon="alert-circle-outline" tone="error" title="The bytes are gone" message="The record exists but its file is missing from storage." />
        ) : isHtmlFile(data.mimeType, data.filename) ? (
          <View style={{ gap: theme.spacing.md }}>
            <View style={{ width: mediaWidth, height: mediaWidth * 1.4, borderRadius: theme.radius.lg, overflow: 'hidden' }}>
              <ArtifactHtml id={data.id} />
            </View>
            <SaveAppPrompt artifact={data} />
          </View>
        ) : preview === 'image' ? (
          <ArtifactImage id={data.id} fit="contain" style={{ width: mediaWidth, height: mediaWidth * 1.1, borderRadius: theme.radius.lg }} />
        ) : preview === 'video' ? (
          <View style={{ width: mediaWidth, height: mediaWidth * 1.25, borderRadius: theme.radius.lg, overflow: 'hidden', backgroundColor: theme.colors.panel }}>
            <ArtifactVideo id={data.id} style={styles.fill} />
          </View>
        ) : preview === 'audio' ? (
          <ArtifactAudio id={data.id} title={data.filename} />
        ) : preview === 'text' ? (
          <ArtifactText id={data.id} />
        ) : (
          <Card>
            <View style={[styles.center, { gap: theme.spacing.sm }]}>
              <KindIcon kind={data.kind} size={40} />
              <Text color="dim">No preview for {data.mimeType}. Share it to open elsewhere.</Text>
            </View>
          </Card>
        )}

        <View style={[styles.row, { gap: theme.spacing.sm }]}>
          <Button
            label={data.kept ? 'Kept' : 'Keep'}
            variant={data.kept ? 'primary' : 'secondary'}
            leftIcon={<Icon name={data.kept ? 'bookmark' : 'bookmark-outline'} size={18} color={data.kept ? theme.colors.onSignal : theme.colors.text} />}
            style={styles.flex}
            loading={keep.isPending}
            onPress={() => keep.mutate({ id: data.id, kept: !data.kept })}
          />
          <Button label="Share / save" variant="secondary" leftIcon={<Icon name="download-outline" size={18} color={theme.colors.text} />} style={styles.flex} loading={sharing} disabled={data.missing} onPress={() => void share()} />
        </View>
        {error ? (
          <Text variant="caption" color="failed">
            {error}
          </Text>
        ) : null}

        <Card>
          <View style={{ gap: theme.spacing.sm }}>
            <Detail label="Type" value={data.mimeType} />
            <Detail label="Size" value={bytes(data.bytes)} />
            <Detail label="Made" value={new Date(data.createdAt).toLocaleString()} />
            <Detail label="Source" value={data.source === 'UPLOAD' ? 'Uploaded' : data.job ? humanize(data.job.toolId) : 'A job'} />
            {data.run ? <Detail label="Run" value={`${data.run.name} · ${data.run.status.toLowerCase()}`} /> : null}
            {data.expiresAt ? <Detail label="Bin" value={`Deleted ${new Date(data.expiresAt).toLocaleString()} unless kept`} tone="failed" /> : null}
            <Detail label="Stored in" value={data.location} />
          </View>
        </Card>

        <Button label="Rename" variant="ghost" onPress={() => setRenaming(true)} />
        <Button label="Delete file" variant="ghost" onPress={() => setDeleting(true)} />
      </ScrollView>

      <RenameSheet visible={renaming} id={data.id} current={data.filename} onClose={() => setRenaming(false)} />
      <ConfirmModal
        visible={deleting}
        title="Delete this file?"
        message="The bytes are removed from storage. This cannot be undone."
        confirmLabel="Delete"
        destructive
        icon="trash-outline"
        loading={remove.isPending}
        onCancel={() => setTimeout(() => setDeleting(false), 0)}
        onConfirm={() => {
          void remove.mutateAsync(data.id).then(
            () =>
              setTimeout(() => {
                setDeleting(false);
                router.back();
              }, 0),
            (cause: unknown) =>
              setTimeout(() => {
                setDeleting(false);
                setError(getErrorMessage(cause));
              }, 0),
          );
        }}
      />
    </Screen>
  );
}

function Detail({ label, value, tone }: { label: string; value: string; tone?: 'failed' }) {
  return (
    <View style={styles.detail}>
      <Text variant="caption" color="faint" style={styles.label}>
        {label}
      </Text>
      <Text variant="caption" color={tone ?? 'text'} style={styles.flex} selectable>
        {value}
      </Text>
    </View>
  );
}

function RenameSheet({ visible, id, current, onClose }: { visible: boolean; id: string; current: string; onClose: () => void }) {
  const rename = useRenameFile();
  const [name, setName] = useState(current);
  return (
    <Sheet visible={visible} title="Rename" onClose={onClose}>
      <Input value={name} onChangeText={setName} autoFocus autoCapitalize="none" error={rename.isError ? getErrorMessage(rename.error) : null} />
      <Button
        label="Save"
        disabled={!name.trim() || name === current}
        loading={rename.isPending}
        onPress={() => void rename.mutateAsync({ id, filename: name.trim() }).then(() => setTimeout(onClose, 0), () => undefined)}
      />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  actions: { flexDirection: 'row', alignItems: 'center' },
  fill: { flex: 1 },
  row: { flexDirection: 'row', alignItems: 'center' },
  flex: { flex: 1 },
  center: { alignItems: 'center' },
  detail: { flexDirection: 'row', gap: 12 },
  label: { width: 72 },
});
