import * as Linking from 'expo-linking';
import { memo, useMemo } from 'react';
import { StyleSheet, View } from 'react-native';

import { Text } from '@/components/primitives';
import { parseMarkdown, type Span } from '@/lib/markdown';
import { useTheme } from '@/theme';

/** Nova's reply as formatted text. */
export const Markdown = memo(function Markdown({ source }: { source: string }) {
  const theme = useTheme();
  const blocks = useMemo(() => parseMarkdown(source), [source]);
  const c = theme.colors;

  const spans = (list: Span[]) =>
    list.map((span, index) => (
      <Text
        key={index}
        color={span.href ? 'signal' : 'inherit'}
        onPress={span.href ? () => void Linking.openURL(span.href!) : undefined}
        style={[
          span.bold ? { fontFamily: theme.typography.bodyStrong.fontFamily } : null,
          span.italic ? { fontStyle: 'italic' } : null,
          span.code ? { fontFamily: 'monospace', backgroundColor: c.panelRaised, color: c.signal } : null,
          span.href ? { textDecorationLine: 'underline' } : null,
        ]}
      >
        {span.text}
      </Text>
    ));

  return (
    <View style={{ gap: theme.spacing.sm }}>
      {blocks.map((block, index) => {
        switch (block.kind) {
          case 'heading':
            return (
              <Text key={index} variant={block.level <= 2 ? 'title' : 'bodyStrong'}>
                {spans(block.spans)}
              </Text>
            );
          case 'paragraph':
            return <Text key={index}>{spans(block.spans)}</Text>;
          case 'bullet':
          case 'numbered':
            return (
              <View key={index} style={styles.item}>
                <Text color="signal" style={styles.marker}>
                  {block.kind === 'bullet' ? '•' : `${block.index}.`}
                </Text>
                <Text style={styles.itemText}>{spans(block.spans)}</Text>
              </View>
            );
          case 'code':
            return (
              <View key={index} style={[styles.code, { backgroundColor: c.ink, borderColor: c.line, borderRadius: theme.radius.sm }]}>
                <Text variant="caption" style={{ fontFamily: 'monospace' }}>
                  {block.text}
                </Text>
              </View>
            );
        }
      })}
    </View>
  );
});

const styles = StyleSheet.create({
  item: { flexDirection: 'row', gap: 8 },
  marker: { minWidth: 16 },
  itemText: { flex: 1 },
  code: { borderWidth: 1, padding: 10 },
});
