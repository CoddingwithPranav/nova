import { TOOL_GROUPS, categoryToken, groupOf, type ToolDto, type ToolGroupId } from '@homelab/shared';
import { router } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native';

import { Header } from '@/components/layout/Header';
import { Screen } from '@/components/layout/Screen';
import { Chip, EmptyState, Input, Text } from '@/components/primitives';
import { ToolCard } from '@/components/tools/ToolCard';
import { useTools } from '@/hooks/api/tools';
import { usePrefsStore } from '@/stores/prefsStore';
import { useTheme } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';

/**
 * Every lab tool the phone can use, grouped and coloured as the Automation
 * palette colours them. Derived from `GET /tools`; publishers and
 * workflow-only nodes are left out (`isPhoneTool`, docs/mobile.md).
 */
export default function ToolsScreen() {
  const theme = useTheme();
  const { width } = useWindowDimensions();
  const tools = useTools();
  const recentIds = usePrefsStore((s) => s.recentTools) ?? [];
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState<ToolGroupId | undefined>(undefined);
  useEffect(() => {
    const timer = setTimeout(() => setQuery(q.trim().toLowerCase()), 150);
    return () => clearTimeout(timer);
  }, [q]);

  const all = useMemo(() => tools.data ?? [], [tools.data]);
  const matching = useMemo(
    () =>
      all.filter(
        (tool) =>
          (!group || groupOf(tool.category) === group) &&
          (!query || `${tool.node.label} ${tool.name} ${tool.description} ${tool.category} ${tool.id}`.toLowerCase().includes(query)),
      ),
    [all, group, query],
  );
  const sections = useMemo(
    () =>
      TOOL_GROUPS.map((each) => ({
        ...each,
        tools: matching.filter((tool) => groupOf(tool.category) === each.id).sort((a, b) => (a.node.label || a.name).localeCompare(b.node.label || b.name)),
      })).filter((each) => each.tools.length),
    [matching],
  );
  const present = useMemo(() => new Set(all.map((tool) => groupOf(tool.category))), [all]);
  const recent = recentIds.map((id) => all.find((tool) => tool.id === id)).filter((tool): tool is ToolDto => Boolean(tool));

  const columns = width > 600 ? 3 : 2;
  const gap = theme.spacing.md;
  const card = (width - theme.spacing.lg * 2 - gap * (columns - 1)) / columns;
  const open = (tool: ToolDto) => router.push({ pathname: '/tool/[id]', params: { id: tool.id } });

  return (
    <Screen>
      <Header back menu title="Tools" subtitle={all.length ? `${all.length} tools — run any of them from here` : null} large />
      <ScrollView
        contentContainerStyle={{ paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing['3xl'], gap: theme.spacing.lg }}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl
            refreshing={tools.isRefetching}
            onRefresh={() => void tools.refetch()}
            tintColor={theme.colors.signal}
            colors={[theme.colors.signal]}
            progressBackgroundColor={theme.colors.panel}
          />
        }
      >
        <View style={{ gap: theme.spacing.sm }}>
          <Input value={q} onChangeText={setQ} placeholder="Search tools" autoCapitalize="none" autoCorrect={false} returnKeyType="search" />
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: theme.spacing.xs }}>
            <Chip label="All" selected={!group} onPress={() => setGroup(undefined)} />
            {TOOL_GROUPS.filter((each) => present.has(each.id)).map((each) => (
              <Chip
                key={each.id}
                label={each.label}
                swatch={theme.colors.category[categoryToken(each.categories[0])]}
                selected={group === each.id}
                onPress={() => setGroup(group === each.id ? undefined : each.id)}
              />
            ))}
          </ScrollView>
        </View>

        {tools.isLoading ? <Text color="faint">Loading tools…</Text> : null}
        {tools.isError ? (
          <EmptyState icon="cloud-offline-outline" tone="error" title="Could not load tools" message={getErrorMessage(tools.error)} action="Try again" onAction={() => void tools.refetch()} />
        ) : null}
        {!tools.isLoading && !tools.isError && !sections.length ? (
          <EmptyState icon="search-outline" title="No tool matches" message="Try another word, or clear the filter." />
        ) : null}

        {recent.length && !query && !group ? (
          <Section title="Recent">
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap }}>
              {recent.map((tool) => (
                <ToolCard key={tool.id} tool={tool} width={Math.min(card, 170)} onPress={() => open(tool)} />
              ))}
            </ScrollView>
          </Section>
        ) : null}

        {sections.map((section) => (
          <Section key={section.id} title={section.label} count={section.tools.length} swatch={theme.colors.category[categoryToken(section.categories[0])]}>
            <View style={[styles.grid, { gap }]}>
              {section.tools.map((tool) => (
                <ToolCard key={tool.id} tool={tool} width={card} onPress={() => open(tool)} />
              ))}
            </View>
          </Section>
        ))}
      </ScrollView>
    </Screen>
  );
}

function Section({ title, count, swatch, children }: { title: string; count?: number; swatch?: string; children: React.ReactNode }) {
  const theme = useTheme();
  return (
    <View style={{ gap: theme.spacing.sm }}>
      <View style={[styles.row, { gap: theme.spacing.sm }]}>
        {swatch ? <View style={[styles.swatch, { backgroundColor: swatch }]} /> : null}
        <Text variant="micro" color="dim">
          {title.toUpperCase()}
        </Text>
        {count ? (
          <Text variant="micro" color="faint">
            {count}
          </Text>
        ) : null}
      </View>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  row: { flexDirection: 'row', alignItems: 'center' },
  swatch: { width: 8, height: 8, borderRadius: 4 },
});
