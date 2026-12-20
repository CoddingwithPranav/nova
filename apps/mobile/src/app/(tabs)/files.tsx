import { previewKindFor, type ArtifactKind, type ArtifactListItem } from '@homelab/shared';
import { router } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { BackHandler, FlatList, RefreshControl, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';

import { UploadSheet } from '@/components/files/UploadSheet';
import { Header } from '@/components/layout/Header';
import { Screen } from '@/components/layout/Screen';
import { ArtifactImage, KindIcon } from '@/components/media/ArtifactMedia';
import { Button, Chip, ConfirmModal, EmptyState, Icon, IconButton, Input, Text } from '@/components/primitives';
import { useDeleteFiles, useFiles, type FileSort } from '@/hooks/api/files';
import { bytes, relativeTime, untilTime } from '@/lib/format';
import { useTheme, withAlpha } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

const KINDS: Array<[ArtifactKind | undefined, string]> = [
  [undefined, 'All'],
  ['IMAGE', 'Images'],
  ['VIDEO', 'Videos'],
  ['AUDIO', 'Audio'],
  ['TEXT', 'Text'],
];

const SORTS: Array<[FileSort, string]> = [
  ['createdAt', 'Newest'],
  ['bytes', 'Largest'],
  ['filename', 'Name'],
];

/** Everything the lab has made or been given — the dashboard's Files page. */
export default function FilesScreen() {
  const theme = useTheme();
  const { width } = useWindowDimensions();
  const [kind, setKind] = useState<ArtifactKind | undefined>(undefined);
  const [q, setQ] = useState('');
  // One request when typing pauses, not one per keystroke.
  const [query, setQuery] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setQuery(q), 350);
    return () => clearTimeout(timer);
  }, [q]);
  const [bin, setBin] = useState(false);
  const [finals, setFinals] = useState(false);
  const [sort, setSort] = useState<FileSort>('createdAt');
  const [uploading, setUploading] = useState(false);
  // Long-press a file to start choosing; while any is chosen a tap toggles.
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const remove = useDeleteFiles();
  const choosing = chosen.size > 0;
  // Back leaves selecting before it leaves the screen; a new filter starts over.
  useEffect(() => {
    if (!choosing) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      setChosen(new Set());
      return true;
    });
    return () => sub.remove();
  }, [choosing]);
  useEffect(() => setChosen(new Set()), [kind, query, bin, finals, sort]);
  const toggle = (id: string) =>
    setChosen((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const filters = useMemo(() => ({ ...(kind ? { kind } : {}), q: query, bin, final: finals, sort }), [kind, query, bin, finals, sort]);
  const files = useFiles(filters);
  const items = useMemo(() => files.data?.pages.flatMap((page) => page.artifacts ?? []) ?? [], [files.data]);

  const columns = width > 600 ? 4 : 3;
  const gap = theme.spacing.sm;
  const tile = (width - theme.spacing.lg * 2 - gap * (columns - 1)) / columns;

  return (
    <Screen>
      {choosing ? (
        <Header
          title={`${chosen.size} selected`}
          left={<IconButton icon="close" label="Stop selecting" onPress={() => setChosen(new Set())} />}
          right={
            <IconButton
              icon={chosen.size === items.length ? 'remove-circle-outline' : 'checkmark-done-outline'}
              label={chosen.size === items.length ? 'Select none' : 'Select all'}
              onPress={() => setChosen(chosen.size === items.length ? new Set() : new Set(items.map((item) => item.id)))}
            />
          }
        />
      ) : (
        <Header
          back
          menu
          title="Files"
          subtitle={notice ?? (bin ? 'The Bin — emptied a day after a run ends' : finals ? 'Only what reached a review or a publisher' : 'Long-press a file to select and delete')}
          large
          right={<IconButton icon="cloud-upload-outline" label="Upload" tone="raised" onPress={() => setUploading(true)} />}
        />
      )}
      <FlatList
        data={items}
        key={columns}
        numColumns={columns}
        keyExtractor={(item) => item.id}
        columnWrapperStyle={{ gap }}
        contentContainerStyle={{ paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing['3xl'], gap }}
        onEndReachedThreshold={0.6}
        onEndReached={() => {
          if (files.hasNextPage && !files.isFetchingNextPage) void files.fetchNextPage();
        }}
        refreshControl={
          <RefreshControl
            refreshing={files.isRefetching && !files.isFetchingNextPage}
            onRefresh={() => void files.refetch()}
            tintColor={theme.colors.signal}
            colors={[theme.colors.signal]}
            progressBackgroundColor={theme.colors.panel}
          />
        }
        ListHeaderComponent={
          <View style={{ gap: theme.spacing.sm, marginBottom: theme.spacing.sm }}>
            <Input value={q} onChangeText={setQ} placeholder="Search file names" autoCapitalize="none" autoCorrect={false} returnKeyType="search" />
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: theme.spacing.xs }}>
              {KINDS.map(([value, label]) => (
                <Chip key={label} label={label} selected={kind === value} onPress={() => setKind(value)} />
              ))}
            </ScrollView>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: theme.spacing.xs }}>
              <Chip label="Finals" icon="ribbon-outline" selected={finals} onPress={() => { setFinals((v) => !v); setBin(false); }} />
              <Chip label="Bin" icon="trash-bin-outline" selected={bin} onPress={() => { setBin((v) => !v); setFinals(false); }} />
              {SORTS.map(([value, label]) => (
                <Chip key={value} label={label} selected={sort === value} onPress={() => setSort(value)} />
              ))}
            </ScrollView>
          </View>
        }
        ListEmptyComponent={
          files.isLoading ? null : files.isError ? (
            <EmptyState icon="cloud-offline-outline" tone="error" title="Could not load files" message={getErrorMessage(files.error)} action="Try again" onAction={() => void files.refetch()} />
          ) : (
            <EmptyState icon="folder-open-outline" title={bin ? 'The Bin is empty' : 'No files here'} message={q ? 'Nothing matches that name.' : 'What the lab makes lands here.'} />
          )
        }
        ListFooterComponent={
          files.isFetchingNextPage ? (
            <Text variant="caption" color="faint" style={styles.center}>
              Loading more…
            </Text>
          ) : null
        }
        renderItem={({ item }) => (
          <FileTile
            item={item}
            size={tile}
            choosing={choosing}
            chosen={chosen.has(item.id)}
            onToggle={() => toggle(item.id)}
          />
        )}
      />
      {choosing ? (
        <View style={[styles.bar, { paddingHorizontal: theme.spacing.lg, paddingTop: theme.spacing.md, paddingBottom: theme.spacing.md, gap: theme.spacing.sm, backgroundColor: theme.colors.glass.fillRaised, borderTopColor: theme.colors.glass.border }]}>
          <Button label="Cancel" variant="secondary" style={styles.flex} onPress={() => setChosen(new Set())} />
          <Button
            label={`Delete ${chosen.size}`}
            variant="destructive"
            style={styles.flex}
            leftIcon={<Icon name="trash-outline" size={18} color={theme.colors.onSignal} />}
            onPress={() => setConfirming(true)}
          />
        </View>
      ) : null}
      <UploadSheet visible={uploading} onClose={() => setUploading(false)} />
      <ConfirmModal
        visible={confirming}
        title={chosen.size === 1 ? 'Delete this file?' : `Delete ${chosen.size} files?`}
        message="The bytes are removed from storage. This cannot be undone."
        confirmLabel="Delete"
        destructive
        icon="trash-outline"
        loading={remove.isPending}
        onCancel={() => setTimeout(() => setConfirming(false), 0)}
        onConfirm={() => {
          void remove.mutateAsync([...chosen]).then(
            (result) =>
              setTimeout(() => {
                setConfirming(false);
                setChosen(new Set());
                setNotice(
                  result.failed
                    ? `Deleted ${result.deleted}; ${result.failed} could not be${result.failure ? ` — ${result.failure}` : ''}`
                    : `Deleted ${result.deleted} file${result.deleted === 1 ? '' : 's'}`,
                );
                setTimeout(() => setNotice(null), 5000);
              }, 0),
            (cause: unknown) =>
              setTimeout(() => {
                setConfirming(false);
                setNotice(getErrorMessage(cause, 'Could not delete.'));
              }, 0),
          );
        }}
      />
    </Screen>
  );
}

function FileTile({
  item,
  size,
  choosing,
  chosen,
  onToggle,
}: {
  item: ArtifactListItem;
  size: number;
  choosing: boolean;
  chosen: boolean;
  onToggle: () => void;
}) {
  'use no memo';
  const theme = useTheme();
  const c = theme.colors;
  const [pressed, setPressed] = useState(false);
  const preview = previewKindFor(item.mimeType, item.filename);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={item.filename}
      accessibilityState={{ selected: chosen }}
      onPress={() => (choosing ? onToggle() : router.push({ pathname: '/file/[id]', params: { id: item.id } }))}
      onLongPress={onToggle}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      style={{ width: size, opacity: pressed ? 0.8 : 1 }}
    >
      <View style={{ gap: 4 }}>
        <View style={[styles.thumb, { width: size, height: size, borderRadius: theme.radius.md, backgroundColor: c.panel, borderColor: c.line }]}>
          {preview === 'image' || preview === 'video' ? (
            <ArtifactImage id={item.id} poster={preview === 'video'} style={StyleSheet.absoluteFill} />
          ) : (
            <KindIcon kind={item.kind} />
          )}
          {preview === 'video' ? (
            <View style={[styles.badge, { backgroundColor: c.scrim }]}>
              <Icon name="play" size={12} color={c.text} />
            </View>
          ) : null}
          {item.kept ? (
            <View style={[styles.corner, { backgroundColor: c.signal }]}>
              <Icon name="bookmark" size={10} color={c.onSignal} />
            </View>
          ) : null}
          {choosing ? (
            <View style={[StyleSheet.absoluteFill, styles.pick, { backgroundColor: chosen ? withAlpha(c.signal, 0.28) : 'transparent', borderColor: chosen ? c.signal : 'transparent', borderRadius: theme.radius.md }]}>
              <View style={[styles.check, { backgroundColor: chosen ? c.signal : c.scrim, borderColor: chosen ? c.signal : c.text }]}>
                {chosen ? <Icon name="checkmark" size={14} color={c.onSignal} /> : <View />}
              </View>
            </View>
          ) : null}
        </View>
        <Text variant="micro" numberOfLines={1}>
          {item.filename}
        </Text>
        <Text variant="micro" color="faint" numberOfLines={1}>
          {item.expiresAt ? `deleted ${untilTime(item.expiresAt)}` : `${bytes(item.bytes)} · ${relativeTime(item.createdAt)}`}
        </Text>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  bar: { flexDirection: 'row', borderTopWidth: StyleSheet.hairlineWidth },
  flex: { flex: 1 },
  pick: { borderWidth: 2 },
  check: { position: 'absolute', top: 6, left: 6, width: 22, height: 22, borderRadius: 11, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center' },
  thumb: { overflow: 'hidden', borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  badge: { position: 'absolute', bottom: 6, left: 6, width: 22, height: 22, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  corner: { position: 'absolute', top: 6, right: 6, width: 18, height: 18, borderRadius: 9, alignItems: 'center', justifyContent: 'center' },
  center: { textAlign: 'center', padding: 12 },
});
