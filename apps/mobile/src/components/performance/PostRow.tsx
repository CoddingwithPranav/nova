import { PLATFORMS, type PostDto } from '@homelab/shared';
import { Image } from 'expo-image';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { apiUrl, authHeaders } from '@/api/client';
import { ENDPOINTS } from '@/api/endpoints';
import { Card, Text } from '@/components/primitives';
import { compactNumber, percent, relativeTime } from '@/lib/format';
import { useTheme } from '@/theme';

/**
 * A post's picture, in the dashboard's order (`post-card.tsx`): the lab's own
 * thumbnail, else the video's poster frame, else the platform's thumbnail —
 * falling through on a failed load.
 */
export function postThumbSources(post: PostDto): Array<{ uri: string; headers?: Record<string, string> }> {
  const out: Array<{ uri: string; headers?: Record<string, string> }> = [];
  if (post.thumbnailArtifactId) out.push({ uri: apiUrl(ENDPOINTS.artifacts.content(post.thumbnailArtifactId)), headers: authHeaders() });
  if (post.videoArtifactId) out.push({ uri: apiUrl(ENDPOINTS.artifacts.poster(post.videoArtifactId)), headers: authHeaders() });
  if (post.thumbnailUrl) out.push({ uri: post.thumbnailUrl });
  return out;
}

export function PostThumb({ post, size = 64 }: { post: PostDto; size?: number }) {
  const theme = useTheme();
  const sources = postThumbSources(post);
  const [index, setIndex] = useState(0);
  const source = sources[index];
  return (
    <View style={{ width: size, height: size * 1.4, borderRadius: theme.radius.sm, overflow: 'hidden', backgroundColor: theme.colors.panelRaised }}>
      {source ? <Image source={source} contentFit="cover" style={StyleSheet.absoluteFill} onError={() => setIndex((i) => i + 1)} transition={150} /> : null}
      <View style={[styles.bar, { backgroundColor: PLATFORMS[post.platform].color }]} />
    </View>
  );
}

export function PostRow({ post, onPress }: { post: PostDto; onPress: () => void }) {
  const theme = useTheme();
  const meta = PLATFORMS[post.platform];
  const views = post.numbers.views ?? null;
  const likes = post.numbers.likes ?? null;
  const gone = post.status !== 'LIVE';
  return (
    <Card padded={false} onPress={onPress} accessibilityLabel={post.title}>
      <View style={[styles.row, { padding: theme.spacing.sm, gap: theme.spacing.md, opacity: gone ? 0.6 : 1 }]}>
        <PostThumb post={post} size={52} />
        <View style={styles.flex}>
          <Text variant="bodyStrong" numberOfLines={2}>
            {post.title}
          </Text>
          <Text variant="caption" color="faint" numberOfLines={1}>
            {meta.label} · {post.accountLabel} · {relativeTime(post.publishedAt)}
            {gone ? ` · ${post.status.toLowerCase()}` : ''}
          </Text>
          <View style={[styles.row, { gap: theme.spacing.md, marginTop: 4 }]}>
            <Stat label={meta.viewsLabel} value={compactNumber(views)} />
            <Stat label="Likes" value={compactNumber(likes)} />
            <Stat label="Engagement" value={percent(post.engagementRate)} />
          </View>
        </View>
      </View>
    </Card>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <View>
      <Text variant="bodyStrong" tabularNums>
        {value}
      </Text>
      <Text variant="micro" color="faint">
        {label.toUpperCase()}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  flex: { flex: 1, minWidth: 0 },
  bar: { position: 'absolute', left: 0, right: 0, top: 0, height: 3 },
});
