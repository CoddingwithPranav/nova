import type { ArtifactDto } from '@homelab/shared';
import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Button, Icon, Sheet, Text } from '@/components/primitives';
import { useUploadFile, type UploadInput } from '@/hooks/api/files';
import { useTheme } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

/**
 * Send a file from the phone to the lab — a photo or video, or any document.
 * The Files tab uses it as is; a tool's file field passes `onUploaded` to take
 * the new file as its value.
 */
export function UploadSheet({
  visible,
  onClose,
  onUploaded,
  title = 'Upload to the lab',
}: {
  visible: boolean;
  onClose: () => void;
  onUploaded?: (artifact: ArtifactDto) => void;
  title?: string;
}) {
  const theme = useTheme();
  const upload = useUploadFile();
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);

  async function send(input: UploadInput | null) {
    if (!input) return;
    setError(null);
    setProgress(0);
    try {
      const artifact = await upload.mutateAsync({ input, onProgress: setProgress });
      setTimeout(() => {
        onUploaded?.(artifact);
        onClose();
      }, 0);
    } catch (cause) {
      setError(getErrorMessage(cause, 'Upload failed.'));
    }
  }

  function fromAsset(asset: ImagePicker.ImagePickerAsset | null | undefined): UploadInput | null {
    if (!asset) return null;
    const video = asset.type === 'video';
    return {
      uri: asset.uri,
      name: asset.fileName ?? `upload.${video ? 'mp4' : 'jpg'}`,
      mimeType: asset.mimeType ?? (video ? 'video/mp4' : 'image/jpeg'),
    };
  }

  async function fromPhotos() {
    const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images', 'videos'], quality: 1 });
    await send(result.canceled ? null : fromAsset(result.assets[0]));
  }

  async function fromFiles() {
    const result = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true, multiple: false });
    const asset = result.canceled ? null : result.assets[0];
    await send(asset ? { uri: asset.uri, name: asset.name, mimeType: asset.mimeType ?? 'application/octet-stream' } : null);
  }

  return (
    <Sheet visible={visible} title={title} onClose={onClose}>
      <Text color="dim">Uploads land in Files, ready to use as a tool's input.</Text>
      <Button label="Photo or video" leftIcon={<Icon name="images-outline" size={18} color={theme.colors.onSignal} />} disabled={upload.isPending} onPress={() => void fromPhotos()} />
      <Button label="Any file" variant="secondary" leftIcon={<Icon name="document-attach-outline" size={18} color={theme.colors.text} />} disabled={upload.isPending} onPress={() => void fromFiles()} />
      {upload.isPending ? (
        <View style={{ gap: 6 }}>
          <View style={[styles.track, { backgroundColor: theme.colors.line }]}>
            <View style={[styles.fill, { width: `${Math.round(progress * 100)}%`, backgroundColor: theme.colors.signal }]} />
          </View>
          <Text variant="caption" color="dim">
            Uploading… {Math.round(progress * 100)}%
          </Text>
        </View>
      ) : null}
      {error ? (
        <Text variant="caption" color="failed">
          {error}
        </Text>
      ) : null}
      <View style={{ height: theme.spacing.sm }} />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  track: { height: 4, borderRadius: 2, overflow: 'hidden' },
  fill: { height: 4 },
});
