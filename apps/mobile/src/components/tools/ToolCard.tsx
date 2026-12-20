import type { ToolDto } from '@homelab/shared';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { Pressable } from 'react-native-gesture-handler';

import { Text } from '@/components/primitives';
import { useTheme, withAlpha, type Theme } from '@/theme';

import { ToolIcon } from './ToolIcon';

/** The dot a tool's last health check earns; nothing for one never checked. */
export function healthColor(theme: Theme, tool: ToolDto): string | null {
  const status = tool.health?.status;
  if (status === 'UNAVAILABLE') return theme.colors.state.failed;
  if (status === 'DEGRADED') return theme.colors.state.waiting;
  return null;
}

/** One tool in the grid: its tile, its name and what it does. */
export function ToolCard({ tool, width, onPress }: { tool: ToolDto; width: number; onPress: () => void }) {
  'use no memo';
  const theme = useTheme();
  const c = theme.colors;
  const [pressed, setPressed] = useState(false);
  const dot = healthColor(theme, tool);
  const down = tool.health?.status === 'UNAVAILABLE';
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={tool.node.label || tool.name}
      onPress={onPress}
      onPressIn={() => setPressed(true)}
      onPressOut={() => setPressed(false)}
      style={{ width }}
    >
      <View
        style={[
          styles.card,
          {
            gap: theme.spacing.sm,
            padding: theme.spacing.md,
            borderRadius: theme.radius.lg,
            borderColor: pressed ? withAlpha(c.signal, 0.5) : c.line,
            backgroundColor: pressed ? c.panelRaised : c.panel,
            opacity: down ? 0.6 : 1,
          },
        ]}
      >
        <View style={styles.top}>
          <ToolIcon icon={tool.node.icon} category={tool.category} brand={tool.node.brand} size={42} />
          {dot ? <View style={[styles.dot, { backgroundColor: dot }]} /> : null}
        </View>
        <Text variant="bodyStrong" numberOfLines={2} style={styles.name}>
          {tool.node.label || tool.name}
        </Text>
        <Text variant="caption" color="faint" numberOfLines={2} style={styles.about}>
          {tool.description}
        </Text>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  // Every card the same height: the name and the description each keep two
  // lines of room whether they use them or not.
  card: { borderWidth: 1 },
  name: { minHeight: 44 },
  about: { minHeight: 36 },
  top: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between' },
  dot: { width: 8, height: 8, borderRadius: 4, marginTop: 4 },
});
