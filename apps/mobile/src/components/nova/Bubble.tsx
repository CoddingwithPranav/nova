import { memo } from 'react';
import { StyleSheet, View } from 'react-native';

import { Text } from '@/components/primitives';
import { useTheme } from '@/theme';

import { Markdown } from './Markdown';
import { NovaAvatar } from './NovaAvatar';

/**
 * A question (right, a solid bubble in the theme's signal) or an answer (left,
 * under Nova's avatar and name, on the page itself). Memoised: a stored
 * message never changes, and re-parsing every answer's markdown on each
 * streamed word was most of a turn's cost.
 */
export const Bubble = memo(function Bubble({ role, text }: { role: 'user' | 'assistant'; text: string }) {
  const theme = useTheme();
  const c = theme.colors;
  if (role === 'user') {
    return (
      <View style={[styles.mine, { backgroundColor: c.signal, paddingHorizontal: theme.spacing.md, paddingVertical: 10 }]}>
        <Text style={{ color: c.onSignal }}>{text}</Text>
      </View>
    );
  }
  return (
    <NovaRow>
      <Markdown source={text} />
    </NovaRow>
  );
});

/** Nova's side of the transcript: her avatar, her name, then whatever she said or is doing. */
export function NovaRow({ children }: { children: React.ReactNode }) {
  const theme = useTheme();
  return (
    <View style={[styles.row, { gap: theme.spacing.md }]}>
      <NovaAvatar size={28} />
      <View style={styles.body}>
        <Text variant="micro" color="signal" style={styles.name}>
          Nova
        </Text>
        {children}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  mine: { alignSelf: 'flex-end', maxWidth: '84%', borderRadius: 22, borderBottomRightRadius: 6 },
  row: { flexDirection: 'row', alignItems: 'flex-start' },
  body: { flex: 1, minWidth: 0, gap: 2, paddingTop: 1 },
  name: { fontWeight: '600', letterSpacing: 0.3 },
});
