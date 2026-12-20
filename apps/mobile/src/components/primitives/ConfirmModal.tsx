import { Modal, StyleSheet, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';

import { useTheme } from '@/theme';

import { Button } from './Button';
import { Icon, type IconName } from './Icon';
import { Text } from './Text';

/**
 * A confirmation that is safe to tear down from — `Alert.alert`'s callback
 * fires from the bridge after the screen may already be unmounting, which is
 * the Pressable crash again. Callers defer their state changes with
 * `setTimeout(…, 0)` (zivochat's Fix #3).
 */
export function ConfirmModal({
  visible,
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  destructive,
  icon,
  loading,
  onConfirm,
  onCancel,
}: {
  visible: boolean;
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  icon?: IconName;
  loading?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const theme = useTheme();
  const c = theme.colors;
  return (
    <Modal visible={visible} transparent statusBarTranslucent animationType="fade" onRequestClose={onCancel}>
      <GestureHandlerRootView style={[styles.root, { backgroundColor: c.scrim, padding: theme.spacing.xl }]}>
        <View style={[styles.card, { backgroundColor: c.panel, borderColor: c.glass.border, borderRadius: theme.radius['2xl'], padding: theme.spacing.xl, gap: theme.spacing.md }]}>
          {icon ? (
            <View style={[styles.badge, { backgroundColor: destructive ? c.state.failed : c.signalDim }]}>
              <Icon name={icon} size={22} color={destructive ? c.onSignal : c.signal} />
            </View>
          ) : null}
          <Text variant="h2">{title}</Text>
          {message ? <Text color="dim">{message}</Text> : null}
          <View style={{ gap: theme.spacing.sm, marginTop: theme.spacing.sm }}>
            <Button label={confirmLabel} variant={destructive ? 'destructive' : 'primary'} loading={!!loading} onPress={onConfirm} fullWidth />
            <Button label={cancelLabel} variant="ghost" onPress={onCancel} fullWidth />
          </View>
        </View>
      </GestureHandlerRootView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  card: { width: '100%', maxWidth: 420, borderWidth: 1 },
  badge: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
});
