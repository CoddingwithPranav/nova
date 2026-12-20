import { THEMES, type BrainGraph } from '@homelab/shared';
import type { NovaState, NovaVisualIn, NovaVisualOut } from '@homelab/nova-visual';
import { NOVA_VISUAL_HTML } from '@homelab/nova-visual/embed-html';
import { useEffect, useRef, useState } from 'react';
import { AppState, StyleSheet, View } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';

import { onBrainSignal } from '@/nova/brainSignals';
import { useTheme } from '@/theme';

/** State and microphone level go across at most this often — enough for the waveform ring, cheap on the bridge. */
const LIVE_INTERVAL_MS = 50;

/**
 * The dashboard's orb and brain, drawn by the dashboard's own code.
 *
 * `@homelab/nova-visual` bundles the three.js scenes into one HTML document;
 * this runs it in a WebView and feeds it what it cannot fetch itself — the
 * theme, the memory graph, Nova's state and voice level, and the neurons a
 * turn recalled — so the phone shows exactly what the web shows, from one
 * codebase. A tapped neuron comes back as `onPick`.
 *
 * It draws nothing while the app is in the background or the host says
 * `paused` — a screen pushed over it, a drawer across it — so a covered orb
 * costs no frames. The scene stays built; resuming is instant.
 */
export function NovaVisual({
  view,
  state,
  level,
  graph,
  selected,
  onPick,
  paused = false,
}: {
  view: 'orb' | 'brain';
  state: NovaState;
  level: number;
  graph: BrainGraph | undefined;
  /** The neuron the host has open, so its sheet's neighbour list can travel the graph. */
  selected: string | null;
  onPick: (id: string | null) => void;
  paused?: boolean;
}) {
  const theme = useTheme();
  const web = useRef<WebView>(null);
  const [ready, setReady] = useState(false);
  const lastLive = useRef(0);
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => setForeground(next === 'active'));
    return () => sub.remove();
  }, []);

  const post = (message: NovaVisualIn) => {
    web.current?.postMessage(JSON.stringify(message));
  };

  // Everything is re-sent once the page says it is ready: a WebView reloaded
  // by Android after a memory trim comes back blank otherwise.
  useEffect(() => {
    if (!ready) return;
    const lab = THEMES.find((entry) => entry.id === theme.id) ?? THEMES[0]!;
    post({ type: 'theme', id: lab.id, tokens: lab.tokens as Record<string, string> });
  }, [ready, theme.id]);

  useEffect(() => {
    if (ready) post({ type: 'view', view });
  }, [ready, view]);

  useEffect(() => {
    if (ready && graph) post({ type: 'graph', graph });
  }, [ready, graph]);

  useEffect(() => {
    if (ready) post({ type: 'select', id: selected });
  }, [ready, selected]);

  useEffect(() => {
    if (!ready) return;
    const now = Date.now();
    // State changes always go; a level on its own is throttled.
    if (now - lastLive.current < LIVE_INTERVAL_MS && state !== 'listening') return;
    lastLive.current = now;
    post({ type: 'state', state, level });
  }, [ready, state, level]);

  useEffect(() => {
    if (ready) post({ type: 'pause', paused: paused || !foreground });
  }, [ready, paused, foreground]);

  useEffect(() => onBrainSignal((signal) => post({ type: 'fire', ids: signal.ids })), []);

  const onMessage = (event: WebViewMessageEvent) => {
    let message: NovaVisualOut;
    try {
      message = JSON.parse(event.nativeEvent.data) as NovaVisualOut;
    } catch {
      return;
    }
    if (message.type === 'ready') setReady(true);
    else if (message.type === 'pick') onPick(message.id);
    else if (message.type === 'error') console.warn(`[nova-visual] ${message.message}`);
  };

  return (
    <View style={[StyleSheet.absoluteFill, { backgroundColor: theme.colors.ink }]} pointerEvents="box-none">
      <WebView
        ref={web}
        source={{ html: NOVA_VISUAL_HTML }}
        originWhitelist={['*']}
        javaScriptEnabled
        onMessage={onMessage}
        // The page reloads itself on a render-process crash; say ready again.
        onContentProcessDidTerminate={() => setReady(false)}
        onRenderProcessGone={() => setReady(false)}
        scrollEnabled={false}
        overScrollMode="never"
        bounces={false}
        setSupportMultipleWindows={false}
        androidLayerType="hardware"
        style={[StyleSheet.absoluteFill, { backgroundColor: theme.colors.ink }]}
      />
    </View>
  );
}
