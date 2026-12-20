import type { ReactNode } from 'react';
import { Modal, ScrollView, StyleSheet, View } from 'react-native';
import { GestureHandlerRootView, Pressable } from 'react-native-gesture-handler';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useTheme } from '@/theme';

import { Text } from './Text';

/**
 * A bottom sheet. `GestureHandlerRootView` is the Modal's direct child —
 * a Modal is a separate native window outside the app root's, and every RNGH
 * Pressable inside one is otherwise a dead tap on Android (zivochat's Modal
 * Gesture Root Rule).
 */
export function Sheet({
  visible,
  title,
  onClose,
  children,
  scroll = true,
}: {
  visible: boolean;
  title?: string;
  onClose: () => void;
  children: ReactNode;
  scroll?: boolean;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const c = theme.colors;
  return (
    <Modal visible={visible} transparent statusBarTranslucent navigationBarTranslucent animationType="slide" onRequestClose={onClose}>
      <GestureHandlerRootView style={styles.root}>
        <Pressable accessibilityLabel="Close" style={[StyleSheet.absoluteFill, { backgroundColor: c.scrim }]} onPress={onClose}>
          <View />
        </Pressable>
        <View
          style={[
            styles.sheet,
            {
              backgroundColor: c.panel,
              borderColor: c.glass.border,
              borderTopLeftRadius: theme.radius['2xl'],
              borderTopRightRadius: theme.radius['2xl'],
              paddingBottom: insets.bottom + theme.spacing.lg,
            },
          ]}
        >
          <View style={[styles.grabber, { backgroundColor: c.lineBright }]} />
          {title ? (
            <Text variant="title" style={{ paddingHorizontal: theme.spacing.lg, paddingBottom: theme.spacing.md }}>
              {title}
            </Text>
          ) : null}
          {scroll ? (
            <ScrollView contentContainerStyle={{ paddingHorizontal: theme.spacing.lg, gap: theme.spacing.md }} keyboardShouldPersistTaps="handled">
              {children}
            </ScrollView>
          ) : (
            <View style={{ paddingHorizontal: theme.spacing.lg, gap: theme.spacing.md, flexShrink: 1 }}>{children}</View>
          )}
        </View>
      </GestureHandlerRootView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, justifyContent: 'flex-end' },
  sheet: { maxHeight: '88%', borderWidth: 1, borderBottomWidth: 0, paddingTop: 10 },
  grabber: { alignSelf: 'center', width: 40, height: 4, borderRadius: 2, marginBottom: 12 },
});
