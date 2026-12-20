import { useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';
import { Image, type ImageContentFit } from 'expo-image';
import { useVideoPlayer, VideoView } from 'expo-video';
import { useEffect, useState } from 'react';
import { StyleSheet, View, type ImageStyle, type ViewStyle } from 'react-native';
import { WebView } from 'react-native-webview';

import { apiUrl, authHeaders } from '@/api/client';
import { ENDPOINTS } from '@/api/endpoints';
import { Icon, IconButton, Text } from '@/components/primitives';
import { duration } from '@/lib/format';
import { withVisualTheme } from '@/lib/visualTheme';
import { useTheme } from '@/theme';

/**
 * Artifact bytes on the phone. Nothing in the lab is public, so every source
 * carries the bearer header — expo-image, expo-video and expo-audio all take
 * one; a plain `uri` would 401.
 */

export function contentSource(id: string) {
  return { uri: apiUrl(ENDPOINTS.artifacts.content(id)), headers: authHeaders() };
}

export function posterSource(id: string) {
  return { uri: apiUrl(ENDPOINTS.artifacts.poster(id)), headers: authHeaders() };
}

export function ArtifactImage({
  id,
  poster,
  fit = 'cover',
  style,
}: {
  id: string;
  /** A video's poster frame rather than the file itself. */
  poster?: boolean;
  fit?: ImageContentFit;
  style?: ImageStyle;
}) {
  const theme = useTheme();
  return (
    <Image
      source={poster ? posterSource(id) : contentSource(id)}
      contentFit={fit}
      transition={180}
      cachePolicy="disk"
      recyclingKey={`${id}:${poster ? 'p' : 'c'}`}
      style={[{ backgroundColor: theme.colors.panelRaised }, style]}
    />
  );
}

export function ArtifactVideo({ id, style, autoPlay }: { id: string; style?: ViewStyle; autoPlay?: boolean }) {
  const player = useVideoPlayer(contentSource(id), (p) => {
    p.loop = false;
    if (autoPlay) p.play();
  });
  return <VideoView player={player} style={style} nativeControls contentFit="contain" allowsPictureInPicture />;
}

/** A track: play/pause, position, and a thin progress line. */
export function ArtifactAudio({ id, title }: { id: string; title?: string }) {
  const theme = useTheme();
  const c = theme.colors;
  const player = useAudioPlayer(contentSource(id));
  const status = useAudioPlayerStatus(player);
  const progress = status.duration > 0 ? status.currentTime / status.duration : 0;
  return (
    <View style={[styles.audio, { backgroundColor: c.panelRaised, borderColor: c.line, borderRadius: theme.radius.lg, padding: theme.spacing.md, gap: theme.spacing.md }]}>
      <IconButton
        icon={status.playing ? 'pause' : 'play'}
        label={status.playing ? 'Pause' : 'Play'}
        tone="signal"
        onPress={() => {
          if (status.playing) player.pause();
          else {
            if (status.didJustFinish || (status.duration > 0 && status.currentTime >= status.duration)) void player.seekTo(0);
            player.play();
          }
        }}
      />
      <View style={styles.flex}>
        {title ? (
          <Text variant="caption" numberOfLines={1}>
            {title}
          </Text>
        ) : null}
        <View style={[styles.track, { backgroundColor: c.line }]}>
          <View style={[styles.fill, { backgroundColor: c.signal, width: `${Math.round(progress * 100)}%` }]} />
        </View>
        <Text variant="micro" color="faint" tabularNums>
          {duration(status.currentTime * 1000)} / {duration(status.duration * 1000)}
        </Text>
      </View>
    </View>
  );
}

/** The first bytes of a text file, read with a Range request. */
export function ArtifactText({ id, maxBytes = 64 * 1024 }: { id: string; maxBytes?: number }) {
  const theme = useTheme();
  const [text, setText] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    fetch(apiUrl(ENDPOINTS.artifacts.content(id)), { headers: { ...authHeaders(), Range: `bytes=0-${maxBytes - 1}` } })
      .then((response) => (response.ok || response.status === 206 ? response.text() : Promise.reject(new Error(String(response.status)))))
      .then((body) => alive && setText(body))
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, [id, maxBytes]);
  if (failed) return <Text color="faint">The text could not be read.</Text>;
  if (text === null) return <Text color="faint">Reading…</Text>;
  return (
    <View style={[styles.code, { backgroundColor: theme.colors.ink, borderColor: theme.colors.line, borderRadius: theme.radius.md, padding: theme.spacing.md }]}>
      <Text variant="caption" style={{ fontFamily: 'monospace' }} selectable>
        {text}
      </Text>
    </View>
  );
}

/** A kind's icon, for tiles with nothing to show. */
export function KindIcon({ kind, size = 28 }: { kind: string; size?: number }) {
  const theme = useTheme();
  const name = kind === 'AUDIO' ? 'musical-notes-outline' : kind === 'VIDEO' ? 'film-outline' : kind === 'IMAGE' ? 'image-outline' : kind === 'TEXT' || kind === 'JSON' ? 'document-text-outline' : 'document-outline';
  return <Icon name={name} size={size} color={theme.colors.textDim} />;
}

const styles = StyleSheet.create({
  audio: { flexDirection: 'row', alignItems: 'center', borderWidth: 1 },
  flex: { flex: 1, gap: 6 },
  track: { height: 3, borderRadius: 2, overflow: 'hidden' },
  fill: { height: 3 },
  code: { borderWidth: 1 },
});

/**
 * An HTML artifact as a page — `visual.html`'s card, a Mini App — in the
 * phone's theme (`withVisualTheme`). The bytes are fetched with the bearer
 * header and handed over as a string, so the page has no origin to reach the
 * lab from; it may run its own script and nothing else — no navigation away,
 * no new windows, no file access.
 */
export function ArtifactHtml({ id, style }: { id: string; style?: ViewStyle }) {
  const theme = useTheme();
  const [html, setHtml] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    fetch(apiUrl(ENDPOINTS.artifacts.content(id)), { headers: authHeaders() })
      .then((response) => (response.ok ? response.text() : Promise.reject(new Error(String(response.status)))))
      .then((body) => alive && setHtml(body))
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, [id]);
  if (failed) return <Text color="faint">The page could not be read.</Text>;
  if (html === null) return <Text color="faint">Opening…</Text>;
  return (
    <WebView
      source={{ html: withVisualTheme(html, theme.colors) }}
      // Everything is let through the whitelist (anything outside it is handed
      // to the system browser) and navigation is refused below instead.
      originWhitelist={['*']}
      javaScriptEnabled
      domStorageEnabled
      allowFileAccess={false}
      setSupportMultipleWindows={false}
      onShouldStartLoadWithRequest={(request) => request.url === 'about:blank' || request.url.startsWith('data:')}
      style={[{ flex: 1, backgroundColor: theme.colors.ink }, style]}
    />
  );
}
