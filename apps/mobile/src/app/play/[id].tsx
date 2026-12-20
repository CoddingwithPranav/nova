import { useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { WebView } from 'react-native-webview';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Header } from '@/components/layout/Header';
import { Screen } from '@/components/layout/Screen';
import { Button, ConfirmModal, EmptyState, IconButton, Input, Sheet, Text } from '@/components/primitives';
import { markOpened, useFixApp, useSavedApps, useUndoFix } from '@/hooks/api/savedApps';
import { readApp } from '@/lib/apps/cache';
import { appOrigin } from '@/lib/apps/files';
import { useTheme } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

const VIEWPORT = '<meta name="viewport" content="width=device-width,initial-scale=1">';

/** The page, with a phone viewport if it did not bring one. Nothing else: the app has its own look. */
function forPhone(html: string): string {
  if (/<meta[^>]+name=["']?viewport/i.test(html)) return html;
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (tag) => `${tag}${VIEWPORT}`);
  return `${VIEWPORT}${html}`;
}

/**
 * One saved app, full screen (docs/mobile.md, Apps). The HTML is read from the
 * phone — `lib/apps/cache.ts` — so an open is instant and works offline. The
 * WebView runs it at an origin of its own per saved app (`appOrigin`), which
 * is what makes its localStorage persist, stay apart from every other app,
 * and survive a fix.
 */
export default function PlayAppScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { id } = useLocalSearchParams<{ id: string }>();
  const apps = useSavedApps();
  const app = apps.data?.find((each) => each.id === id);
  const [html, setHtml] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const [fixText, setFixText] = useState('');
  const [fixOpen, setFixOpen] = useState(false);
  const [confirmFix, setConfirmFix] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const fix = useFixApp();
  const undo = useUndoFix();
  const opened = useRef(false);

  // Reads the current version — and again when a fix or an undo changes it.
  const artifactId = app?.artifactId;
  useEffect(() => {
    if (!artifactId) return;
    let alive = true;
    setHtml(null);
    setProblem(null);
    readApp(artifactId)
      .then((text) => alive && setHtml(forPhone(text)))
      .catch((error: unknown) => alive && setProblem(getErrorMessage(error)));
    return () => {
      alive = false;
    };
  }, [artifactId]);

  if (!app) {
    return (
      <Screen>
        <Header back title="App" />
        {apps.isLoading ? null : <EmptyState icon="apps-outline" title="This app is not saved any more" />}
      </Screen>
    );
  }

  const origin = appOrigin(app.id);

  return (
    <Screen>
      <Header
        back
        title={app.name}
        subtitle={app.fixJobId ? 'Fixing — it switches over when done' : app.fixError ? 'The last fix did not work' : null}
        right={<IconButton icon="ellipsis-horizontal" label="App options" onPress={() => setMenu(true)} />}
      />
      {notice ? (
        <Text variant="caption" color={notice.startsWith('Could not') ? 'failed' : 'completed'} style={{ paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing.xs }}>
          {notice}
        </Text>
      ) : null}
      <View style={[styles.flex, { marginBottom: insets.bottom }]}>
        {html ? (
          <WebView
            key={app.artifactId}
            source={{ html, baseUrl: origin }}
            originWhitelist={['*']}
            javaScriptEnabled
            domStorageEnabled
            cacheEnabled
            androidLayerType="hardware"
            overScrollMode="never"
            allowFileAccess={false}
            setSupportMultipleWindows={false}
            // The app stays on its own page; a link out goes nowhere.
            onShouldStartLoadWithRequest={(request) => request.url.startsWith(origin) || request.url === 'about:blank' || request.url.startsWith('data:')}
            onLoadEnd={() => {
              if (opened.current) return;
              opened.current = true;
              markOpened(app.id);
            }}
            style={[styles.flex, { backgroundColor: '#fff' }]}
          />
        ) : (
          <View style={styles.center}>
            {problem ? (
              <EmptyState icon="cloud-offline-outline" tone="error" title="The app could not be opened" message={`${problem} — it needs a connection the first time.`} />
            ) : (
              <ActivityIndicator color={theme.colors.signal} />
            )}
          </View>
        )}
      </View>

      <Sheet visible={menu} title={app.name} onClose={() => setTimeout(() => setMenu(false), 0)}>
        <View style={{ gap: theme.spacing.sm }}>
          {app.fixError ? (
            <Text variant="caption" color="failed">
              {`The last fix did not work: ${app.fixError}`}
            </Text>
          ) : null}
          <Button
            label={app.fixJobId ? 'A fix is being made…' : 'Fix a bug'}
            variant="primary"
            disabled={Boolean(app.fixJobId)}
            onPress={() =>
              setTimeout(() => {
                setMenu(false);
                setFixOpen(true);
              }, 0)
            }
          />
          {app.previousArtifactId && !app.fixJobId ? (
            <Button
              label="Undo last fix"
              variant="secondary"
              loading={undo.isPending}
              onPress={() =>
                undo.mutate(app.id, {
                  onSuccess: () => setNotice('Back to the version before the last fix.'),
                  onError: (error) => setNotice(`Could not undo: ${getErrorMessage(error)}`),
                  onSettled: () => setTimeout(() => setMenu(false), 0),
                })
              }
            />
          ) : null}
        </View>
      </Sheet>

      <Sheet visible={fixOpen} title="Fix a bug" onClose={() => setTimeout(() => setFixOpen(false), 0)}>
        <View style={{ gap: theme.spacing.sm }}>
          <Text variant="caption" color="dim">
            Say what is wrong. The lab rebuilds the app with it fixed, keeping its look and your saved data; the version you have now stays one Undo away.
          </Text>
          <Input value={fixText} onChangeText={setFixText} placeholder="The total does not update when I delete a row" multiline maxLength={3000} />
          <Button label="Send fix" disabled={fixText.trim().length < 3} onPress={() => setConfirmFix(true)} />
        </View>
      </Sheet>

      <ConfirmModal
        visible={confirmFix}
        title="Fix this app?"
        message="It spends a generation. The app switches to the fixed version when it is ready — usually a minute or two."
        confirmLabel="Fix it"
        loading={fix.isPending}
        onCancel={() => setConfirmFix(false)}
        onConfirm={() =>
          fix.mutate(
            { id: app.id, problem: fixText.trim() },
            {
              onSuccess: () => {
                setFixText('');
                setNotice('Fixing — the app switches over when it is ready.');
              },
              onError: (error) => setNotice(`Could not start the fix: ${getErrorMessage(error)}`),
              onSettled: () =>
                setTimeout(() => {
                  setConfirmFix(false);
                  setFixOpen(false);
                }, 0),
            },
          )
        }
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
});
