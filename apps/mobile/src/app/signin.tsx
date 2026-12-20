import * as Clipboard from 'expo-clipboard';
import { useQueryClient } from '@tanstack/react-query';
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, BackHandler, StyleSheet, View } from 'react-native';
import { WebView } from 'react-native-webview';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Header } from '@/components/layout/Header';
import { Screen } from '@/components/layout/Screen';
import { Button, IconButton, Input, Text } from '@/components/primitives';
import { originOf } from '@/config/server';
import { currentSignIn, extendSignIn, finishSignIn, openSignIn, useGatewayCredential, useMarkGatewayRestarting, viewerTicket } from '@/hooks/api/accounts';
import { useAuthStore } from '@/stores/authStore';
import { useTheme } from '@/theme';
import type { GatewaySession } from '@homelab/shared';
import { getErrorMessage } from '@/utils/errorUtils';

/**
 * Sign an account in from the phone (docs/mobile.md): the gateway opens its
 * own Firefox on the account's source profile — the one Google accepts — and
 * this shows it through the dashboard's `/remote-viewer` page, authorised by
 * a one-time ticket. Works for every provider the gateway signs in to: Google
 * (Flow, Gemini), ChatGPT, Qwen. Text from the box is typed into the focused
 * field; **Finish** closes the browser, saves the login, and blocks everything
 * until it has.
 */
export default function SignInScreen() {
  const theme = useTheme();
  // The bar sits above the phone's own navigation bar, never under it.
  const insets = useSafeAreaInsets();
  // `resume` is the id of a session already open — Continue session.
  const { provider, account, name, create, add, resume } = useLocalSearchParams<{ provider: string; account: string; name?: string; create?: string; add?: string; resume?: string }>();
  const adding = create === '1';
  const markRestarting = useMarkGatewayRestarting();
  const credential = useGatewayCredential();
  const queryClient = useQueryClient();
  const server = useAuthStore((s) => s.server);
  const [session, setSession] = useState<{ id: string; url: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // A session left open — by a refresh, a closed app, a Back before it loaded
  // — blocks every new one until it times out. Offered back, not refused.
  const [open, setOpen] = useState<GatewaySession | null>(null);
  const [attachTo, setAttachTo] = useState<string | null>(resume || null);
  const [attempt, setAttempt] = useState(0);
  const [connected, setConnected] = useState(false);
  const [typed, setTyped] = useState('');
  const [closing, setClosing] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const web = useRef<WebView>(null);
  const cred = credential.data ?? null;

  useEffect(() => {
    if (!cred || !server || (!attachTo && (!provider || !account))) return;
    let cancelled = false;
    void (async () => {
      try {
        const opened = attachTo ? { id: attachTo } : await openSignIn(cred, provider!, account!, adding);
        const ticket = await viewerTicket(cred, opened.id);
        // The dashboard serves the viewer: the server's origin in production,
        // the dashboard's port beside a laptop API on :3001.
        const origin = originOf(server).replace(/:3001$/, ':3000');
        const url = `${origin}/remote-viewer?cred=${encodeURIComponent(cred)}&session=${encodeURIComponent(opened.id)}&ticket=${encodeURIComponent(ticket)}`;
        if (!cancelled) setSession({ id: opened.id, url });
      } catch (error) {
        if (cancelled) return;
        setProblem(getErrorMessage(error));
        const live = await currentSignIn(cred).catch(() => null);
        if (!cancelled) setOpen(live);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [cred, provider, account, server, attachTo, attempt]);

  // Close the session someone left open, then open this one.
  const closeOpen = async () => {
    if (!cred || !open) return;
    await finishSignIn(cred, open.id).catch(() => undefined);
    void queryClient.invalidateQueries({ queryKey: ['gateway'] });
    setOpen(null);
    setProblem(null);
    setAttachTo(null);
    setSession(null);
    setAttempt((n) => n + 1);
  };

  const send = (text: string) => {
    if (!text) return;
    web.current?.postMessage(JSON.stringify({ type: 'type', text }));
  };

  const finish = async () => {
    if (!cred || !session || closing) return;
    setClosing(true);
    try {
      const verdict = await finishSignIn(cred, session.id);
      // Every surface re-reads at once — the dashboard does the same on Finish.
      void queryClient.invalidateQueries({ queryKey: ['gateway'] });
      // A profile a provider had not loaded — a new one, or ChatGPT/Qwen
      // added to an existing Google profile — restarts the gateway.
      if (verdict.restart_required) markRestarting();
      setResult(
        verdict.signed_in === false
          ? 'Closed — but no sign-in was found. Open it again and complete the login.'
          : verdict.restart_required
            ? 'Signed in and saved. The gateway restarts once to load it — press Check now when it is back.'
            : 'Signed in and saved. The account is back in rotation.',
      );
    } catch (error) {
      setResult(`Closed. ${getErrorMessage(error)}`);
    } finally {
      setTimeout(() => router.back(), 1500);
    }
  };

  // Back is Finish: leaving must close the gateway's browser and save the
  // login, or the session sits open for its whole timer and the next sign-in
  // is refused. The phone's own back gesture does the same.
  const leave = () => {
    if (closing) return;
    if (session) void finish();
    else router.back();
  };
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      leave();
      return true;
    });
    return () => subscription.remove();
  });

  const controls = (
    <View style={{ paddingHorizontal: theme.spacing.md, paddingBottom: theme.spacing.sm, gap: theme.spacing.sm, backgroundColor: theme.colors.panel, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.line }}>
      <View style={[styles.row, styles.wrap, { gap: theme.spacing.sm }]}>
        <Button label="Paste" size="sm" variant="secondary" disabled={closing || !session} onPress={() => void Clipboard.getStringAsync().then(send)} />
        <Button label="Enter ↵" size="sm" variant="secondary" disabled={closing || !session} onPress={() => send('\n')} />
        <Button label="+15 min" size="sm" variant="secondary" disabled={closing || !session} onPress={() => cred && session && void extendSignIn(cred, session.id)} />
        <View style={styles.flex} />
        <Button label={closing ? 'Closing…' : 'Finish'} size="sm" variant="primary" loading={closing} disabled={closing || !session} onPress={() => void finish()} />
      </View>
      <View style={[styles.row, { gap: theme.spacing.sm }]}>
        <View style={styles.flex}>
          <Input value={typed} onChangeText={setTyped} placeholder="Text for the focused field" autoCapitalize="none" autoCorrect={false} editable={!closing} />
        </View>
        <Button
          label="Send"
          size="sm"
          disabled={!typed || closing}
          onPress={() => {
            send(typed);
            setTyped('');
          }}
        />
      </View>
      <Text variant="caption" color="faint">
        {connected ? 'Tap a field in the browser, then type above and Send — or Paste. Back finishes and saves.' : session ? 'Connecting…' : 'Opening the browser…'}
      </Text>
    </View>
  );

  return (
    <Screen>
      <Header left={<IconButton icon="chevron-back" label="Finish and go back" onPress={leave} />} title={`${adding || add === '1' ? 'Add' : 'Sign in'} · ${name ?? account}`} subtitle={provider ? `${provider} · the gateway's browser` : null} />
      {controls}
      <View style={[styles.flex, { backgroundColor: '#000', marginBottom: insets.bottom }]}>
        {session ? (
          <WebView
            ref={web}
            source={{ uri: session.url }}
            style={styles.flex}
            originWhitelist={['*']}
            javaScriptEnabled
            scalesPageToFit
            setBuiltInZoomControls
            onMessage={(event) => {
              try {
                const message = JSON.parse(event.nativeEvent.data) as { type?: string };
                if (message.type === 'connected') setConnected(true);
                if (message.type === 'disconnected') setConnected(false);
              } catch {
                /* not ours */
              }
            }}
          />
        ) : (
          <View style={styles.center}>
            {problem ? (
              <>
                <Text color="failed" style={{ textAlign: 'center', padding: theme.spacing.lg }}>
                  {open ? `A sign-in is already open — ${open.provider} · ${open.email ?? open.account}, ${Math.max(1, Math.round(open.seconds_left / 60))} min left.` : problem}
                </Text>
                {open ? (
                  <View style={[styles.row, { gap: theme.spacing.sm }]}>
                    <Button
                      label="Continue session"
                      variant="primary"
                      onPress={() => {
                        setProblem(null);
                        setAttachTo(open.id);
                        setOpen(null);
                      }}
                    />
                    <Button label="Close it and start this one" variant="secondary" onPress={() => void closeOpen()} />
                  </View>
                ) : null}
              </>
            ) : (
              <>
                <ActivityIndicator color={theme.colors.signal} />
                <Text color="dim">Opening the gateway&apos;s browser…</Text>
              </>
            )}
          </View>
        )}
        {closing ? (
          // Nothing may be pressed while the browser closes: a second Finish
          // or a new sign-in would race the one shutting down.
          <View style={[StyleSheet.absoluteFill, styles.center, { backgroundColor: 'rgba(0,0,0,0.85)' }]}>
            <ActivityIndicator color={theme.colors.signal} size="large" />
            <Text color="text">{result ?? 'Closing the browser and saving the login…'}</Text>
          </View>
        ) : null}
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  row: { flexDirection: 'row', alignItems: 'center' },
  wrap: { flexWrap: 'wrap' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12 },
});
