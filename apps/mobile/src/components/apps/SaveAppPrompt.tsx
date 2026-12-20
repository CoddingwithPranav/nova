import { isMiniApp } from '@homelab/shared';
import { router } from 'expo-router';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Button, Card, Text } from '@/components/primitives';
import { useSaveApp, useSavedApps } from '@/hooks/api/savedApps';
import { useTheme } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

type AppLike = { id: string; mimeType: string; metadata?: Record<string, unknown> | null };

/** Not now, remembered while the app runs — asked again on the next launch. */
const notNow = new Set<string>();

/**
 * "Save this app?" under a file Build Mini App made. A saved app is on Home
 * under Apps, here and on the web, and opens offline. Nothing for other files.
 */
export function SaveAppPrompt({ artifact }: { artifact: AppLike }) {
  if (!isMiniApp(artifact)) return null;
  return <Prompt artifact={artifact} />;
}

function Prompt({ artifact }: { artifact: AppLike }) {
  const theme = useTheme();
  const apps = useSavedApps();
  const save = useSaveApp();
  const [hidden, setHidden] = useState(() => notNow.has(artifact.id));
  const saved = apps.data?.find((app) => app.artifactId === artifact.id);

  if (apps.isLoading || (hidden && !saved)) return null;

  if (saved) {
    return (
      <Card>
        <View style={[styles.row, { gap: theme.spacing.sm }]}>
          <Text variant="caption" color="completed" style={styles.flex}>
            Saved to Apps
          </Text>
          <Button label="Open" size="sm" variant="secondary" onPress={() => setTimeout(() => router.push({ pathname: '/play/[id]', params: { id: saved.id } }), 0)} />
        </View>
      </Card>
    );
  }

  return (
    <Card>
      <View style={{ gap: theme.spacing.sm }}>
        <Text variant="bodyStrong">Save this app?</Text>
        <Text variant="caption" color="dim">
          It goes on Home under Apps — here and on the web — and opens any time, even offline.
        </Text>
        {save.error ? (
          <Text variant="caption" color="failed">
            {getErrorMessage(save.error)}
          </Text>
        ) : null}
        <View style={[styles.row, styles.wrap, { gap: theme.spacing.sm }]}>
          <Button label={save.isPending ? 'Saving…' : 'Save'} size="sm" loading={save.isPending} disabled={save.isPending} onPress={() => save.mutate(artifact.id)} />
          <Button
            label="Not now"
            size="sm"
            variant="ghost"
            onPress={() => {
              notNow.add(artifact.id);
              setHidden(true);
            }}
          />
        </View>
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  wrap: { flexWrap: 'wrap' },
  flex: { flex: 1, minWidth: 0 },
});
