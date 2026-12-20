import type { ArtifactDto } from '@homelab/shared';
import { previewKindFor } from '@homelab/shared';
import { useState } from 'react';
import { Modal, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ArtifactAudio, ArtifactHtml, ArtifactImage, ArtifactText, ArtifactVideo, KindIcon } from '@/components/media/ArtifactMedia';
import { IconButton, Text } from '@/components/primitives';
import { shareArtifact } from '@/lib/files/share';
import { isHtmlFile } from '@/lib/visualTheme';
import { useTheme } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

/**
 * What Nova made, shown in place — the dashboard's results viewer on a phone.
 *
 * A full-screen pop-up over whatever is open (the voice screen, the chat), so
 * looking at a result never leaves the conversation: a picture fitted to the
 * screen, a video that plays, a track, an HTML visual drawn in the theme, text
 * as text. Several results page with the arrows; Share hands the file to any
 * app or saves it.
 */
export function ResultViewer({ items, start, onClose }: { items: ArtifactDto[]; start: number; onClose: () => void }) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const [index, setIndex] = useState(Math.min(start, Math.max(0, items.length - 1)));
  const [problem, setProblem] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const item = items[index];
  const c = theme.colors;

  const share = () => {
    if (!item) return;
    setSharing(true);
    setProblem(null);
    shareArtifact(item.id, item.filename, item.mimeType)
      .catch((error: unknown) => setProblem(getErrorMessage(error, 'Could not share the file.')))
      .finally(() => setSharing(false));
  };

  return (
    <Modal visible={items.length > 0} animationType="fade" statusBarTranslucent navigationBarTranslucent onRequestClose={onClose}>
      <GestureHandlerRootView style={[styles.root, { backgroundColor: c.ink, paddingTop: insets.top, paddingBottom: Math.max(insets.bottom, theme.spacing.md) }]}>
        <View style={[styles.bar, { paddingHorizontal: theme.spacing.sm, borderBottomColor: c.line }]}>
          <IconButton icon="close" label="Close" onPress={onClose} />
          <View style={styles.title}>
            <Text variant="bodyStrong" numberOfLines={1}>
              {item?.filename ?? ''}
            </Text>
            {items.length > 1 ? (
              <Text variant="micro" color="faint">
                {index + 1} of {items.length}
              </Text>
            ) : null}
          </View>
          <IconButton icon="share-outline" label="Share or save" disabled={!item || sharing} onPress={share} />
        </View>

        <View style={styles.body}>{item ? <Body item={item} width={width} height={height - insets.top - insets.bottom - 140} /> : null}</View>

        {problem ? (
          <Text variant="caption" color="failed" style={{ paddingHorizontal: theme.spacing.lg }}>
            {problem}
          </Text>
        ) : null}
        {items.length > 1 ? (
          <View style={[styles.pager, { gap: theme.spacing.lg }]}>
            <IconButton icon="chevron-back" label="Previous result" tone="raised" disabled={index === 0} onPress={() => setIndex(index - 1)} />
            <IconButton icon="chevron-forward" label="Next result" tone="raised" disabled={index === items.length - 1} onPress={() => setIndex(index + 1)} />
          </View>
        ) : null}
      </GestureHandlerRootView>
    </Modal>
  );
}

function Body({ item, width, height }: { item: ArtifactDto; width: number; height: number }) {
  const theme = useTheme();
  // Keyed by id so paging to the next result starts its player afresh.
  if (isHtmlFile(item.mimeType, item.filename)) return <ArtifactHtml key={item.id} id={item.id} />;
  const kind = previewKindFor(item.mimeType, item.filename);
  if (kind === 'image') return <ArtifactImage key={item.id} id={item.id} fit="contain" style={{ width, height }} />;
  if (kind === 'video') return <ArtifactVideo key={item.id} id={item.id} autoPlay style={{ width, height }} />;
  if (kind === 'audio') {
    return (
      <View style={{ padding: theme.spacing.lg }}>
        <ArtifactAudio key={item.id} id={item.id} title={item.filename} />
      </View>
    );
  }
  if (kind === 'text') {
    return (
      <ScrollView contentContainerStyle={{ padding: theme.spacing.lg }}>
        <ArtifactText key={item.id} id={item.id} />
      </ScrollView>
    );
  }
  return (
    <View style={[styles.center, { gap: theme.spacing.md, padding: theme.spacing.xl }]}>
      <KindIcon kind={item.kind} size={48} />
      <Text color="dim" style={{ textAlign: 'center' }}>
        {kind === 'pdf' ? 'A PDF opens best in your PDF app — tap Share and choose it.' : `No preview for ${item.mimeType}. Share it to open it elsewhere.`}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  bar: { flexDirection: 'row', alignItems: 'center', borderBottomWidth: StyleSheet.hairlineWidth, paddingBottom: 6 },
  title: { flex: 1, minWidth: 0, alignItems: 'center' },
  body: { flex: 1, alignItems: 'stretch', justifyContent: 'center' },
  pager: { flexDirection: 'row', justifyContent: 'center', paddingTop: 8 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
});
