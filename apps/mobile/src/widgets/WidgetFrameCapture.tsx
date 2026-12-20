import AsyncStorage from '@react-native-async-storage/async-storage';
import { THEMES } from '@homelab/shared';
import type { NovaVisualIn, NovaVisualOut } from '@homelab/nova-visual';
import { NOVA_VISUAL_HTML } from '@homelab/nova-visual/embed-html';
import { useEffect, useRef, useState } from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';

import { NovaWidgets } from '@modules/nova-widgets';
import { useBrainGraph } from '@/hooks/api/nova';
import { useAuthStore } from '@/stores/authStore';
import { useNovaStore } from '@/stores/novaStore';
import { usePrefsStore } from '@/stores/prefsStore';
import { orbSway } from './task';
import { useTheme } from '@/theme';

/**
 * Records the app's own orb and brain for the home-screen widgets.
 *
 * A widget cannot run WebGL, so it flips through frames — and the frames are
 * the web's exact scenes: the `@homelab/nova-visual` bundle, run once in a
 * hidden WebView, told to draw a seamless loop frame by frame
 * (`renderLoopFrame`) and to hand each back as a PNG. Three sets: the orb at
 * rest, the orb at work (listening, thinking, speaking), and the brain
 * turning. Recorded again only when the theme or the memory changes, only
 * while a Nova widget is on a home screen, and never while voice is on — this
 * is a few seconds of GPU a phone should not spend mid-conversation.
 */

const SETS: Array<Omit<Extract<NovaVisualIn, { type: 'capture' }>, 'type'>> = [
  // 32 and 36 frames a loop, smooth even at the slider's slow end; recorded at
  // a size that keeps every decoded frame within a launcher's comfort.
  { set: 'orb-idle', view: 'orb', state: 'idle', frames: 72, width: 160, height: 160, seconds: 3 },
  { set: 'orb-active', view: 'orb', state: 'speaking', frames: 72, width: 160, height: 160, seconds: 3 },
  { set: 'brain', view: 'brain', state: 'idle', frames: 36, width: 300, height: 160, seconds: 30 },
];

/** Bumped when the sets change shape, so an old recording is made again. */
const DONE_KEY = 'nova.widgets.recorded.v3';

/** Only with a session: the graph is an authenticated read, and a 401 here would send the app to Connect. */
export function WidgetFrameCapture() {
  const token = useAuthStore((s) => s.token);
  const bootstrapping = useAuthStore((s) => s.isBootstrapping);
  return token && !bootstrapping ? <Recorder /> : null;
}

function Recorder() {
  const theme = useTheme();
  const graph = useBrainGraph();
  const voiceOn = useNovaStore((s) => s.voiceOn);
  const [recording, setRecording] = useState<string | null>(null);
  const web = useRef<WebView>(null);
  const step = useRef(0);
  const version = useRef(0);

  // What the frames depend on: the theme, the memory, and how far the orb swings.
  const orbSpeed = usePrefsStore((s) => s.widgetSpeed.orb);
  const swayStep = Math.round(orbSpeed * 20);
  const key = graph.data ? `${theme.id}:${graph.data.version}:${swayStep}` : null;

  useEffect(() => {
    if (Platform.OS !== 'android' || !NovaWidgets.available || !key || voiceOn || recording) return;
    let cancelled = false;
    void (async () => {
      if (NovaWidgets.widgetCount() === 0) return;
      const done = await AsyncStorage.getItem(DONE_KEY).catch(() => null);
      if (cancelled || done === key) return;
      step.current = 0;
      version.current = Date.now();
      setRecording(key);
    })();
    return () => {
      cancelled = true;
    };
  }, [key, voiceOn, recording]);

  const post = (message: NovaVisualIn) => web.current?.postMessage(JSON.stringify(message));

  const next = () => {
    const request = SETS[step.current];
    if (!request) {
      if (recording) void AsyncStorage.setItem(DONE_KEY, recording).catch(() => undefined);
      setRecording(null);
      return;
    }
    post({ type: 'capture', ...request, ...(request.view === 'orb' ? { sway: orbSway(swayStep / 20) } : {}) });
  };

  const onMessage = (event: WebViewMessageEvent) => {
    let message: NovaVisualOut;
    try {
      message = JSON.parse(event.nativeEvent.data) as NovaVisualOut;
    } catch {
      return;
    }
    if (message.type === 'ready') {
      const lab = THEMES.find((entry) => entry.id === theme.id) ?? THEMES[0]!;
      post({ type: 'theme', id: lab.id, tokens: lab.tokens as Record<string, string> });
      if (graph.data) post({ type: 'graph', graph: graph.data });
      next();
    } else if (message.type === 'frame') {
      NovaWidgets.saveFrame(message.set, version.current, message.index, message.png);
    } else if (message.type === 'captured') {
      NovaWidgets.framesDone(message.set, version.current, message.frames);
      step.current += 1;
      next();
    } else if (message.type === 'error') {
      console.warn(`[widget capture] ${message.message}`);
    }
  };

  if (!recording) return null;
  return (
    // Behind everything and invisible, but laid out at full size: a WebView
    // that is not laid out draws nothing to read back.
    <View pointerEvents="none" style={styles.hidden}>
      <WebView
        ref={web}
        source={{ html: NOVA_VISUAL_HTML }}
        originWhitelist={['*']}
        javaScriptEnabled
        onMessage={onMessage}
        onRenderProcessGone={() => setRecording(null)}
        androidLayerType="hardware"
        style={styles.web}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  hidden: { position: 'absolute', left: 0, top: 0, width: 340, height: 260, opacity: 0.01, zIndex: -1 },
  web: { width: 340, height: 260, backgroundColor: 'transparent' },
});
