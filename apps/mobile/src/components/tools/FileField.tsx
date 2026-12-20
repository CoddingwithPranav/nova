import { previewKindFor, type ArtifactKind, type ArtifactListItem } from '@homelab/shared';
import { useState } from 'react';
import { StyleSheet, View, useWindowDimensions } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';

import { UploadSheet } from '@/components/files/UploadSheet';
import { ArtifactImage, KindIcon } from '@/components/media/ArtifactMedia';
import { Button, Chip, Icon, IconButton, Sheet, Text } from '@/components/primitives';
import { useFiles } from '@/hooks/api/files';
import { bytes, relativeTime } from '@/lib/format';
import { artifactIdOf, fileValue, move, type FileValue } from '@/lib/tools/form';
import { useTheme } from '@/theme';

/**
 * A file input: the lab's library first (what the dashboard's asset picker
 * opens before the browser's file dialog), or an upload from the phone. The
 * value is the dashboard's `{type: 'file', artifactId, …}` shape.
 */
export function FileField({ value, kinds, onChange }: { value: unknown; kinds?: ArtifactKind[]; onChange: (value: unknown) => void }) {
  const theme = useTheme();
  const [picking, setPicking] = useState(false);
  const [uploading, setUploading] = useState(false);
  const id = artifactIdOf(value);
  return (
    <View style={{ gap: theme.spacing.sm }}>
      {id ? <Chosen value={value} onRemove={() => onChange(undefined)} /> : null}
      <Choose onLibrary={() => setPicking(true)} onUpload={() => setUploading(true)} replace={Boolean(id)} />
      <LibrarySheet visible={picking} kinds={kinds} onClose={() => setPicking(false)} onPick={(item) => onChange(fileValue(item))} />
      <UploadSheet visible={uploading} title="Upload a file" onClose={() => setUploading(false)} onUploaded={(artifact) => onChange(fileValue(artifact))} />
    </View>
  );
}

/** Several files, in an order the operator arranges — order is the value for some tools. */
export function FileListField({ value, kinds, max, onChange }: { value: unknown; kinds?: ArtifactKind[]; max?: number; onChange: (value: unknown) => void }) {
  const theme = useTheme();
  const [picking, setPicking] = useState(false);
  const [uploading, setUploading] = useState(false);
  const items = Array.isArray(value) ? value.filter((item) => artifactIdOf(item)) : [];
  const commit = (next: unknown[]) => onChange(next.length ? next : undefined);
  const full = max !== undefined && items.length >= max;
  return (
    <View style={{ gap: theme.spacing.sm }}>
      {items.map((item, index) => (
        <Chosen
          key={`${artifactIdOf(item)}:${index}`}
          value={item}
          index={index + 1}
          onRemove={() => commit(items.filter((_, i) => i !== index))}
          onUp={index > 0 ? () => commit(move(items, index, index - 1)) : undefined}
          onDown={index < items.length - 1 ? () => commit(move(items, index, index + 1)) : undefined}
        />
      ))}
      {full ? null : <Choose onLibrary={() => setPicking(true)} onUpload={() => setUploading(true)} adding={items.length > 0} />}
      <LibrarySheet visible={picking} kinds={kinds} onClose={() => setPicking(false)} onPick={(item) => commit([...items, fileValue(item)])} />
      <UploadSheet visible={uploading} title="Upload a file" onClose={() => setUploading(false)} onUploaded={(artifact) => commit([...items, fileValue(artifact)])} />
    </View>
  );
}

function Choose({ onLibrary, onUpload, replace, adding }: { onLibrary: () => void; onUpload: () => void; replace?: boolean; adding?: boolean }) {
  const theme = useTheme();
  return (
    <View style={[styles.row, { gap: theme.spacing.sm }]}>
      <Button
        label={replace ? 'Replace from Files' : adding ? 'Add from Files' : 'From Files'}
        variant="secondary"
        size="sm"
        style={styles.flex}
        leftIcon={<Icon name="folder-open-outline" size={16} color={theme.colors.text} />}
        onPress={onLibrary}
      />
      <Button label="Upload" variant="secondary" size="sm" style={styles.flex} leftIcon={<Icon name="cloud-upload-outline" size={16} color={theme.colors.text} />} onPress={onUpload} />
    </View>
  );
}

function Chosen({
  value,
  index,
  onRemove,
  onUp,
  onDown,
}: {
  value: unknown;
  index?: number;
  onRemove: () => void;
  onUp?: (() => void) | undefined;
  onDown?: (() => void) | undefined;
}) {
  const theme = useTheme();
  const c = theme.colors;
  const id = artifactIdOf(value)!;
  const file = (value && typeof value === 'object' ? value : {}) as Partial<FileValue>;
  const preview = previewKindFor(file.mimeType ?? '', file.filename ?? '');
  const reorderable = onUp !== undefined || onDown !== undefined;
  return (
    <View style={[styles.row, styles.chosen, { gap: theme.spacing.md, padding: theme.spacing.sm, borderRadius: theme.radius.md, backgroundColor: c.panel, borderColor: c.line }]}>
      {index !== undefined ? (
        <Text variant="micro" color="faint" style={{ width: 16, textAlign: 'center' }}>
          {index}
        </Text>
      ) : null}
      {preview === 'image' || preview === 'video' ? (
        <ArtifactImage id={id} poster={preview === 'video'} style={{ width: 48, height: 48, borderRadius: theme.radius.sm }} />
      ) : (
        <View style={[styles.thumb, { backgroundColor: c.panelRaised, borderRadius: theme.radius.sm }]}>
          <KindIcon kind={preview === 'audio' ? 'AUDIO' : 'OTHER'} size={22} />
        </View>
      )}
      <View style={styles.flex}>
        <Text variant="caption" numberOfLines={1}>
          {file.filename ?? id}
        </Text>
        <Text variant="micro" color="faint" numberOfLines={1}>
          {file.size ? bytes(file.size) : 'From the lab'}
        </Text>
      </View>
      {reorderable ? (
        <>
          <IconButton icon="arrow-up" label="Move up" size={34} disabled={!onUp} onPress={() => onUp?.()} />
          <IconButton icon="arrow-down" label="Move down" size={34} disabled={!onDown} onPress={() => onDown?.()} />
        </>
      ) : null}
      <IconButton icon="close" label="Remove" size={34} onPress={onRemove} />
    </View>
  );
}

const LIBRARY_KINDS: Array<[ArtifactKind, string]> = [
  ['IMAGE', 'Images'],
  ['VIDEO', 'Videos'],
  ['AUDIO', 'Audio'],
  ['TEXT', 'Text'],
];

/** The lab's Files, filtered to what the field takes. */
function LibrarySheet({ visible, kinds, onClose, onPick }: { visible: boolean; kinds?: ArtifactKind[]; onClose: () => void; onPick: (item: ArtifactListItem) => void }) {
  const theme = useTheme();
  const { width } = useWindowDimensions();
  const offered = kinds?.length ? LIBRARY_KINDS.filter(([kind]) => kinds.includes(kind)) : LIBRARY_KINDS;
  const [kind, setKind] = useState<ArtifactKind | undefined>(kinds?.length === 1 ? kinds[0] : undefined);
  const files = useFiles({ kind, bin: false, final: false, sort: 'createdAt' });
  const all = files.data?.pages.flatMap((page) => page.artifacts ?? []) ?? [];
  const items = kinds?.length && !kind ? all.filter((item) => kinds.includes(item.kind)) : all;
  const tile = Math.floor((width - theme.spacing.lg * 2 - theme.spacing.sm * 2) / 3);

  return (
    <Sheet visible={visible} title="Choose from Files" onClose={onClose}>
      {offered.length > 1 ? (
        <View style={[styles.wrap, { gap: theme.spacing.sm }]}>
          <Chip label="All" selected={!kind} onPress={() => setKind(undefined)} />
          {offered.map(([value, label]) => (
            <Chip key={value} label={label} selected={kind === value} onPress={() => setKind(value)} />
          ))}
        </View>
      ) : null}
      {files.isLoading ? <Text color="faint">Loading files…</Text> : null}
      {!files.isLoading && !items.length ? <Text color="faint">No files of that kind yet. Upload one instead.</Text> : null}
      <View style={[styles.wrap, { gap: theme.spacing.sm }]}>
        {items.map((item) => (
          <LibraryTile
            key={item.id}
            item={item}
            size={tile}
            onPress={() => {
              onPick(item);
              setTimeout(onClose, 0);
            }}
          />
        ))}
      </View>
      {files.hasNextPage ? <Button label="Load more" variant="ghost" loading={files.isFetchingNextPage} onPress={() => void files.fetchNextPage()} /> : null}
      <View style={{ height: theme.spacing.sm }} />
    </Sheet>
  );
}

function LibraryTile({ item, size, onPress }: { item: ArtifactListItem; size: number; onPress: () => void }) {
  'use no memo';
  const theme = useTheme();
  const c = theme.colors;
  const [pressed, setPressed] = useState(false);
  const preview = previewKindFor(item.mimeType, item.filename);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={item.filename}
      onPress={onPress}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      style={{ width: size, opacity: pressed ? 0.75 : 1 }}
    >
      <View style={{ gap: 3 }}>
        <View style={[styles.tile, { width: size, height: size, borderRadius: theme.radius.md, backgroundColor: c.panelRaised, borderColor: c.line }]}>
          {preview === 'image' || preview === 'video' ? <ArtifactImage id={item.id} poster={preview === 'video'} style={StyleSheet.absoluteFill} /> : <KindIcon kind={item.kind} />}
          {preview === 'video' ? (
            <View style={[styles.badge, { backgroundColor: c.scrim }]}>
              <Icon name="play" size={11} color={c.text} />
            </View>
          ) : null}
        </View>
        <Text variant="micro" numberOfLines={1}>
          {item.filename}
        </Text>
        <Text variant="micro" color="faint" numberOfLines={1}>
          {relativeTime(item.createdAt)}
        </Text>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  wrap: { flexDirection: 'row', flexWrap: 'wrap' },
  flex: { flex: 1 },
  chosen: { borderWidth: 1 },
  thumb: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  tile: { overflow: 'hidden', borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  badge: { position: 'absolute', bottom: 5, left: 5, width: 20, height: 20, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
});
