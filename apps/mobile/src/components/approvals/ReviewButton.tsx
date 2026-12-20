import { isStoryApproval } from '@homelab/shared';
import { router } from 'expo-router';
import { StyleSheet, View } from 'react-native';

import { IconButton, Text } from '@/components/primitives';
import { useApprovals } from '@/hooks/api/approvals';
import { useTheme } from '@/theme';

/**
 * Review, shrunk to a header button (it gave up its tab slot to Performance).
 * Same waiting count the tab bar used to carry — stories excluded, they have
 * their own door off the Review screen.
 */
export function ReviewButton() {
  const theme = useTheme();
  const waiting = (useApprovals().data ?? []).filter((approval) => !isStoryApproval(approval)).length;
  return (
    <View>
      <IconButton
        icon={waiting > 0 ? 'checkmark-circle' : 'checkmark-circle-outline'}
        label={waiting > 0 ? `Review, ${waiting} waiting` : 'Review'}
        size={36}
        onPress={() => router.push('/review')}
      />
      {waiting > 0 ? (
        <View pointerEvents="none" style={[styles.badge, { backgroundColor: theme.colors.state.waiting, borderColor: theme.colors.panel }]}>
          <Text variant="micro" color="onSignal" style={styles.badgeText}>
            {waiting > 99 ? '99+' : String(waiting)}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  badge: { position: 'absolute', top: -2, right: -2, minWidth: 18, height: 18, borderRadius: 9, borderWidth: 2, paddingHorizontal: 4, alignItems: 'center', justifyContent: 'center' },
  badgeText: { fontSize: 10, lineHeight: 12, fontWeight: '600' },
});
