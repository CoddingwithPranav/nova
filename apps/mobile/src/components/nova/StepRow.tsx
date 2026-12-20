import { ActivityIndicator, StyleSheet, View } from 'react-native';

import { Icon, Text } from '@/components/primitives';
import { duration, humanize } from '@/lib/format';
import type { CallRow } from '@/lib/nova/turn';
import { useTheme } from '@/theme';

/** One tool call: what it is, how it went, how long it took, ×N if repeated. */
export function StepRow({ row, now }: { row: CallRow; now: number }) {
  const theme = useTheme();
  const c = theme.colors;
  const { call, count } = row;
  const tone = {
    running: c.state.running,
    ok: c.state.completed,
    failed: c.state.failed,
    declined: c.state.cancelled,
  }[call.status];
  const took = (call.endedAt ?? now) - call.startedAt;
  return (
    <View style={[styles.row, { gap: theme.spacing.sm }]}>
      <View style={styles.status}>
        {call.status === 'running' ? (
          <ActivityIndicator size="small" color={tone} />
        ) : (
          <Icon name={call.status === 'ok' ? 'checkmark-circle' : call.status === 'failed' ? 'close-circle' : 'remove-circle'} size={16} color={tone} />
        )}
      </View>
      <View style={styles.copy}>
        <Text variant="caption" numberOfLines={1}>
          {humanize(call.name)}
          {count > 1 ? <Text variant="caption" color="faint">{`  ×${count}`}</Text> : null}
        </Text>
        <Text variant="caption" color="faint" numberOfLines={2}>
          {call.result ?? call.summary}
        </Text>
      </View>
      <Text variant="micro" color="faint" tabularNums>
        {duration(took)}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'flex-start' },
  status: { width: 18, paddingTop: 1, alignItems: 'center' },
  copy: { flex: 1, minWidth: 0 },
});
