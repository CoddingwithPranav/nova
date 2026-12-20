import { StyleSheet, View } from 'react-native';

import { useTheme } from '@/theme';

import { Button } from './Button';
import { Icon, type IconName } from './Icon';
import { Text } from './Text';

/** Nothing here yet, or something went wrong — with one thing to do about it. */
export function EmptyState({
  icon,
  title,
  message,
  action,
  onAction,
  tone = 'plain',
}: {
  icon: IconName;
  title: string;
  message?: string;
  action?: string;
  onAction?: () => void;
  tone?: 'plain' | 'error';
}) {
  const theme = useTheme();
  const c = theme.colors;
  return (
    <View style={[styles.root, { padding: theme.spacing['2xl'], gap: theme.spacing.md }]}>
      <View style={[styles.badge, { backgroundColor: c.glass.tint, borderColor: c.glass.border }]}>
        <Icon name={icon} size={26} color={tone === 'error' ? c.state.failed : c.signal} />
      </View>
      <Text variant="title" style={styles.center}>
        {title}
      </Text>
      {message ? (
        <Text color="dim" style={styles.center}>
          {message}
        </Text>
      ) : null}
      {action && onAction ? <Button label={action} variant="secondary" size="sm" onPress={onAction} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { alignItems: 'center', justifyContent: 'center' },
  badge: { width: 60, height: 60, borderRadius: 30, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  center: { textAlign: 'center' },
});
