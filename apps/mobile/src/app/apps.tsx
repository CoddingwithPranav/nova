import type { SavedAppDto } from '@homelab/shared';
import { router } from 'expo-router';
import { memo, useEffect, useState } from 'react';
import { FlatList, RefreshControl, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { AppTile } from '@/components/apps/AppTile';
import { Header } from '@/components/layout/Header';
import { Screen } from '@/components/layout/Screen';
import { Button, Card, ConfirmModal, EmptyState, IconButton, Input, Sheet, Text } from '@/components/primitives';
import { useRemoveApp, useRenameApp, useSavedApps } from '@/hooks/api/savedApps';
import { fillApps, hasApp, pruneApps } from '@/lib/apps/cache';
import { bytes, relativeTime } from '@/lib/format';
import { useTheme } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

/** Every saved app, most used first — rename, remove, and whether it is on the phone yet. */
export default function AppsScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const apps = useSavedApps();
  const rename = useRenameApp();
  const remove = useRemoveApp();
  const [menu, setMenu] = useState<SavedAppDto | null>(null);
  const [renaming, setRenaming] = useState<SavedAppDto | null>(null);
  const [name, setName] = useState('');
  const [removing, setRemoving] = useState<SavedAppDto | null>(null);
  const rows = apps.data ?? [];

  // Keep the phone's copies in step with the list: fetch what is missing,
  // drop what no app (or Undo) points at any more.
  useEffect(() => {
    if (!apps.data) return;
    const keep = apps.data.flatMap((app) => [app.artifactId, ...(app.previousArtifactId ? [app.previousArtifactId] : [])]);
    try {
      pruneApps(keep);
    } catch {
      /* a folder the phone would not list: the next visit tries again */
    }
    void fillApps(apps.data.map((app) => app.artifactId));
  }, [apps.data]);

  return (
    <Screen>
      <Header back menu title="Apps" subtitle={rows.length ? `${rows.length} saved` : null} />
      <FlatList
        data={rows}
        keyExtractor={(app) => app.id}
        contentContainerStyle={{ padding: theme.spacing.lg, gap: theme.spacing.md, paddingBottom: insets.bottom + theme.spacing['3xl'] }}
        refreshControl={<RefreshControl refreshing={apps.isRefetching} onRefresh={() => void apps.refetch()} tintColor={theme.colors.signal} colors={[theme.colors.signal]} progressBackgroundColor={theme.colors.panel} />}
        ListEmptyComponent={
          apps.isLoading ? null : apps.isError ? (
            <EmptyState icon="cloud-offline-outline" tone="error" title="The lab did not answer" message={getErrorMessage(apps.error)} action="Try again" onAction={() => void apps.refetch()} />
          ) : (
            <EmptyState icon="apps-outline" title="No saved apps yet" message="Run Build Mini App from Tools, or ask Nova for one, then press Save under it." />
          )
        }
        renderItem={({ item }) => <AppRow app={item} onMenu={() => setMenu(item)} />}
      />

      <Sheet visible={menu !== null} title={menu?.name ?? ''} onClose={() => setTimeout(() => setMenu(null), 0)}>
        <View style={{ gap: theme.spacing.sm }}>
          <Button
            label="Rename"
            variant="secondary"
            onPress={() => {
              const target = menu;
              setTimeout(() => {
                setMenu(null);
                setName(target?.name ?? '');
                setRenaming(target);
              }, 0);
            }}
          />
          <Button
            label="Remove"
            variant="destructive"
            onPress={() => {
              const target = menu;
              setTimeout(() => {
                setMenu(null);
                setRemoving(target);
              }, 0);
            }}
          />
        </View>
      </Sheet>

      <Sheet visible={renaming !== null} title="Rename" onClose={() => setTimeout(() => setRenaming(null), 0)}>
        <View style={{ gap: theme.spacing.sm }}>
          <Input value={name} onChangeText={setName} maxLength={80} autoFocus />
          <Button
            label="Save"
            disabled={!name.trim() || rename.isPending}
            loading={rename.isPending}
            onPress={() => {
              const target = renaming;
              if (!target) return;
              rename.mutate({ id: target.id, name: name.trim() }, { onSettled: () => setTimeout(() => setRenaming(null), 0) });
            }}
          />
        </View>
      </Sheet>

      <ConfirmModal
        visible={removing !== null}
        title={`Remove ${removing?.name ?? ''}?`}
        message="It leaves Apps here and on the web. The file itself stays in Files."
        confirmLabel="Remove"
        destructive
        onCancel={() => setRemoving(null)}
        onConfirm={() => {
          const target = removing;
          setRemoving(null);
          if (target) remove.mutate(target.id);
        }}
      />
    </Screen>
  );
}

const AppRow = memo(function AppRow({ app, onMenu }: { app: SavedAppDto; onMenu: () => void }) {
  const theme = useTheme();
  const offline = hasApp(app.artifactId);
  return (
    <Card onPress={() => router.push({ pathname: '/play/[id]', params: { id: app.id } })} accessibilityLabel={`Open ${app.name}`}>
      <View style={[styles.row, { gap: theme.spacing.md }]}>
        <AppTile name={app.name} size={44} />
        <View style={styles.flex}>
          <Text variant="bodyStrong" numberOfLines={1}>
            {app.name}
          </Text>
          <Text variant="caption" color={app.fixError ? 'failed' : 'faint'} numberOfLines={1}>
            {app.fixJobId
              ? 'Fixing…'
              : app.fixError
                ? 'The last fix did not work'
                : `${bytes(app.bytes)} · ${app.lastOpenedAt ? `opened ${relativeTime(app.lastOpenedAt)}` : `saved ${relativeTime(app.createdAt)}`}${offline ? ' · on this phone' : ''}`}
          </Text>
        </View>
        <IconButton icon="ellipsis-horizontal" label={`Options for ${app.name}`} onPress={onMenu} />
      </View>
    </Card>
  );
});

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  flex: { flex: 1, minWidth: 0 },
});
