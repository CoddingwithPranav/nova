import { useEffect, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Button, Icon, Text } from '@/components/primitives';
import { collapseCalls, type LiveTurn } from '@/lib/nova/turn';
import { useTheme } from '@/theme';

import { Bubble, NovaRow } from './Bubble';
import { Markdown } from './Markdown';
import { StepRow } from './StepRow';
import { ThinkingDots } from './ThinkingDots';

/** The turn in flight: the question, each step as it runs, the reply as it streams. */
export function LiveTurnView({
  live,
  onRetry,
}: {
  live: LiveTurn;
  onRetry?: (text: string) => void;
}) {
  const theme = useTheme();
  const c = theme.colors;
  const [now, setNow] = useState(Date.now());
  const streaming = live.status === 'streaming';

  useEffect(() => {
    if (!streaming) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [streaming]);

  const rows = collapseCalls(live.calls);
  return (
    <View style={{ gap: theme.spacing.md }}>
      {live.user ? <Bubble role="user" text={live.user} /> : null}
      <NovaRow>
        <View style={{ gap: theme.spacing.md }}>
          {live.followUp ? (
            <View style={[styles.row, { gap: 6 }]}>
              <Icon name="notifications-outline" size={14} color={c.signal} />
              <Text variant="micro" color="signal">
                NOVA, ON HER OWN
              </Text>
            </View>
          ) : null}
          {rows.length ? (
            <View
              style={[
                styles.steps,
                {
                  borderColor: c.line,
                  borderRadius: theme.radius.md,
                  padding: theme.spacing.md,
                  gap: theme.spacing.sm,
                },
              ]}
            >
              {rows.map((row) => (
                <StepRow key={row.call.callId} row={row} now={now} />
              ))}
            </View>
          ) : null}
          {live.text ? <Markdown source={live.text} /> : streaming ? <ThinkingDots /> : null}
          {live.status === 'error' ? (
            <View
              style={[
                styles.error,
                {
                  borderColor: c.state.failed,
                  borderRadius: theme.radius.md,
                  padding: theme.spacing.md,
                  gap: theme.spacing.sm,
                },
              ]}
            >
              <Text variant="caption" color="failed">
                {live.error ?? 'The turn failed.'}
              </Text>
              {onRetry && live.user ? (
                <Button
                  label="Try again"
                  size="sm"
                  variant="secondary"
                  onPress={() => setTimeout(() => onRetry(live.user), 0)}
                />
              ) : null}
            </View>
          ) : null}
          {live.status === 'stopped' ? (
            <Text variant="caption" color="faint">
              Stopped.
            </Text>
          ) : null}
          {live.status === 'max_iterations' ? (
            <Text variant="caption" color="faint">
              Nova hit her step limit for one turn. Ask her to carry on.
            </Text>
          ) : null}
        </View>
      </NovaRow>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  steps: { borderWidth: 1 },
  error: { borderWidth: 1 },
});
