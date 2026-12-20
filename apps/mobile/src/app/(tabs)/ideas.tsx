import { router } from 'expo-router';
import { RefreshControl, ScrollView, View } from 'react-native';

import { Header } from '@/components/layout/Header';
import { Screen } from '@/components/layout/Screen';
import { ArtifactImage } from '@/components/media/ArtifactMedia';
import { Card, EmptyState, IconButton, Text } from '@/components/primitives';
import { useIdeaTopics, useReelImports } from '@/hooks/api/ideas';
import { relativeTime } from '@/lib/format';
import { useTheme } from '@/theme';

/**
 * The Ideas tab (docs/mobile.md addendum, operator's call 2026-10-11): no
 * longer the general per-topic researched-ideas reading list (that stays
 * reading matter on the dashboard, docs/growth-loop.md) — on the phone this
 * tab is now the history of "Make something inspired by this Reel": every
 * import, newest first, pairing the source Reel with the idea the AI wrote
 * from it. Starting a new one still goes through `idea/import-reel.tsx`,
 * which now confirms before it ever calls the backend.
 */
export default function IdeasScreen() {
  const theme = useTheme();
  const topics = useIdeaTopics();
  const imports = useReelImports();
  const niches = topics.data?.section.niches ?? [];
  const label = (key: string) => niches.find((n) => n.key === key)?.label ?? key;

  return (
    <Screen>
      <Header
        back
        menu
        title="Ideas"
        subtitle={imports.ideas.length ? `${imports.ideas.length} Reel import${imports.ideas.length === 1 ? '' : 's'}` : null}
        right={
          <>
            <IconButton icon="trending-up-outline" label="Performance" tone="raised" onPress={() => router.push('/performance')} />
            <IconButton
              icon="color-wand"
              label="Make something inspired by a Reel"
              onPress={() => router.push({ pathname: '/idea/import-reel', params: {} })}
            />
          </>
        }
      />
      <ScrollView
        contentContainerStyle={{ paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing['3xl'], gap: theme.spacing.lg }}
        refreshControl={<RefreshControl refreshing={imports.isRefetching} onRefresh={() => void imports.refetch()} tintColor={theme.colors.signal} colors={[theme.colors.signal]} progressBackgroundColor={theme.colors.panel} />}
      >
        {imports.ideas.length === 0 ? (
          <EmptyState
            icon="color-wand-outline"
            title="No Reels imported yet"
            message="Paste a Reel's link with the wand button above. The lab reads its pacing, visual tone and music style — never its words, footage or music — and writes an original idea in that spirit."
          />
        ) : (
          <View style={{ gap: theme.spacing.sm }}>
            {imports.ideas.map((idea) => (
              <Card key={idea.id} onPress={() => router.push({ pathname: '/idea/[id]', params: { id: idea.id } })}>
                <View style={{ flexDirection: 'row', gap: theme.spacing.sm }}>
                  {idea.sourceVideoArtifactId ? (
                    <ArtifactImage
                      id={idea.sourceVideoArtifactId}
                      poster
                      style={{ width: 56, height: 56, borderRadius: theme.radius.sm }}
                    />
                  ) : null}
                  <View style={{ flex: 1, gap: theme.spacing.xs }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: theme.spacing.xs }}>
                      <Text variant="caption" color="dim">{label(idea.nicheKey)}</Text>
                      <Text variant="caption" color="faint">·</Text>
                      <Text variant="caption" color="faint">{relativeTime(idea.createdAt)}</Text>
                    </View>
                    {idea.sourceUrl ? (
                      <Text variant="micro" color="faint" numberOfLines={1}>
                        {idea.sourceUrl}
                      </Text>
                    ) : null}
                    <Text variant="bodyStrong" numberOfLines={2}>{idea.title}</Text>
                    <Text variant="caption" color="dim" numberOfLines={2}>{idea.hook}</Text>
                    {idea.status !== 'NEW' && idea.status !== 'SAVED' ? (
                      <Text variant="micro" color={idea.status === 'USED' ? 'signal' : 'faint'}>
                        {idea.status === 'USED' ? 'Used' : idea.status === 'DISMISSED' ? 'Set aside' : idea.status}
                      </Text>
                    ) : null}
                  </View>
                </View>
              </Card>
            ))}
          </View>
        )}
      </ScrollView>
    </Screen>
  );
}
