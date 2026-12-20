import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Header } from '@/components/layout/Header';
import { Screen } from '@/components/layout/Screen';
import { Button, Card, Text } from '@/components/primitives';
import { useCheckAccount, useGatewayCredential, useUnflag } from '@/hooks/api/accounts';
import { FINE_STATES } from '@/lib/accounts';
import { useTheme } from '@/theme';

/**
 * Bring a Flow-flagged account back (docs/flow-accounts.md). The gateway's
 * bench lifts by itself after a day; Google's "unusual activity" flag is on
 * the account, and what clears it is a person using Flow normally. So: open
 * Flow in that profile and make one clip by hand, check the account, and only
 * then clear the flag — sending work to a still-flagged account deepens it.
 */
export default function RecoverScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { account, name, until } = useLocalSearchParams<{ account: string; name?: string; until?: string }>();
  const credential = useGatewayCredential();
  const cred = credential.data ?? null;
  const check = useCheckAccount(cred);
  const unflag = useUnflag(cred);
  const [done, setDone] = useState<string | null>(null);
  const works = check.data ? FINE_STATES.has(check.data.verdict) && check.data.verdict !== 'busy' : false;

  return (
    <Screen>
      <Header back title="Recover a flagged account" subtitle={name ?? account} />
      <ScrollView contentContainerStyle={{ padding: theme.spacing.lg, gap: theme.spacing.lg, paddingBottom: insets.bottom + theme.spacing['3xl'] }}>
        <Text variant="caption" color="dim">
          Flow flagged this account for unusual activity. The lab has benched it{until ? ` until ${new Date(until).toLocaleString()}` : ''} and the bench lifts by
          itself. To bring it back sooner, prove it works by hand first.
        </Text>

        <Card>
          <Text variant="micro" color="faint">
            STEP 1
          </Text>
          <Text variant="bodyStrong">Make one clip in Flow by hand</Text>
          <Text variant="caption" color="faint">
            Opens flow.google.com in this account's browser on the gateway. Make a short video there, wait for it to finish, then press Finish.
          </Text>
          <View style={[styles.actions, { marginTop: theme.spacing.md }]}>
            <Button label="Open Flow" size="sm" variant="primary" onPress={() => router.push({ pathname: '/signin', params: { provider: 'flow', account, name: name ?? account } })} />
          </View>
        </Card>

        <Card>
          <Text variant="micro" color="faint">
            STEP 2
          </Text>
          <Text variant="bodyStrong">Check the account</Text>
          <Text variant="caption" color={check.data ? (works ? 'completed' : 'failed') : check.error ? 'failed' : 'faint'}>
            {check.data
              ? works
                ? 'It works.'
                : `${check.data.verdict}${check.data.detail ? ` — ${check.data.detail}` : ''}`
              : check.error
                ? check.error instanceof Error
                  ? check.error.message
                  : String(check.error)
                : 'Opens Flow once, read-only, and says whether the account is usable.'}
          </Text>
          <View style={[styles.actions, { marginTop: theme.spacing.md }]}>
            <Button label={check.isPending ? 'Checking' : 'Check now'} size="sm" variant="secondary" loading={check.isPending} disabled={!cred} onPress={() => check.mutate({ provider: 'flow', account })} />
          </View>
        </Card>

        <Card>
          <Text variant="micro" color="faint">
            STEP 3
          </Text>
          <Text variant="bodyStrong">Clear the flag</Text>
          <Text variant="caption" color={done ? 'completed' : 'faint'}>
            {done ?? 'Puts it back in the rotation now. Only once the check says it works.'}
          </Text>
          <View style={[styles.actions, { marginTop: theme.spacing.md }]}>
            <Button
              label="Clear the flag"
              size="sm"
              variant="primary"
              loading={unflag.isPending}
              disabled={!works || Boolean(done)}
              onPress={() =>
                unflag.mutate(account, {
                  onSuccess: () => setDone('Cleared. The account is back in the rotation.'),
                  onError: (error) => setDone(`Could not clear it: ${error instanceof Error ? error.message : String(error)}`),
                })
              }
            />
          </View>
        </Card>
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  actions: { flexDirection: 'row' },
});
