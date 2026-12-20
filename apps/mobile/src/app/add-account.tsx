import { router } from 'expo-router';
import { useMemo, useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Header } from '@/components/layout/Header';
import { Screen } from '@/components/layout/Screen';
import { profilesForProvider } from '@homelab/shared';

import { Button, Card, Input, Text } from '@/components/primitives';
import { useGatewayCredential, useRoster } from '@/hooks/api/accounts';
import { useTheme } from '@/theme';

const KINDS = [
  { value: 'gemini', label: 'Google', note: 'One Google login serves Flow and Gemini together.' },
  { value: 'chatgpt', label: 'ChatGPT', note: 'chatgpt.com' },
  { value: 'qwen', label: 'Qwen', note: 'chat.qwen.ai' },
] as const;

/**
 * Add an account from the phone (docs/mobile.md, Accounts): a new profile on
 * the gateway, signed in through its own browser — the same act as Settings →
 * Gateway → Add account. After Finish the gateway restarts once to load it.
 */
export default function AddAccountScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const credential = useGatewayCredential();
  const roster = useRoster(credential.data);
  const taken = useMemo(
    () =>
      new Set([
        ...(roster.data ? Object.values(roster.data.providers).flatMap((provider) => provider.accounts.map((account) => account.id)) : []),
        ...(roster.data?.imported.map((profile) => profile.id) ?? []),
      ]),
    [roster.data],
  );
  // The next free `profile-N`, the shape the desktop exporter gives a profile.
  const suggested = useMemo(() => {
    let n = 1;
    while (taken.has(`profile-${n}`)) n += 1;
    return `profile-${n}`;
  }, [taken]);
  const [provider, setProvider] = useState<(typeof KINDS)[number]['value']>('gemini');
  const [name, setName] = useState<string | null>(null);
  const typed = name ?? suggested;
  const slug = typed.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  // ChatGPT and Qwen both offer "Continue with Google": a profile already
  // signed in to Google makes that one tap, and keeps one person in one jar.
  const canReuse = provider === 'chatgpt' || provider === 'qwen';
  const [where, setWhere] = useState<'new' | 'existing'>('new');
  const reusing = canReuse && where === 'existing';
  const profiles = useMemo(() => profilesForProvider(roster.data, provider), [roster.data, provider]);
  const [picked, setPicked] = useState<string | null>(null);
  const pick = profiles.find((profile) => profile.id === picked && !profile.has) ?? null;
  const valid = reusing ? pick !== null : /^[a-z0-9][a-z0-9-]*$/.test(slug) && !taken.has(slug);

  return (
    <Screen>
      <Header back title="Add an account" subtitle="Signed in through the gateway's own browser" />
      <ScrollView contentContainerStyle={{ padding: theme.spacing.lg, gap: theme.spacing.lg, paddingBottom: insets.bottom + theme.spacing['3xl'] }} keyboardShouldPersistTaps="handled">
        <View style={{ gap: theme.spacing.sm }}>
          <Text variant="micro" color="faint">
            SIGN IN TO
          </Text>
          {KINDS.map((kind) => (
            <Card key={kind.value} onPress={() => setProvider(kind.value)} accessibilityLabel={`Sign in to ${kind.label}`}>
              <View style={[styles.row, { gap: theme.spacing.md }]}>
                <View style={[styles.radio, { borderColor: provider === kind.value ? theme.colors.signal : theme.colors.line }]}>
                  {provider === kind.value ? <View style={[styles.dot, { backgroundColor: theme.colors.signal }]} /> : null}
                </View>
                <View style={styles.flex}>
                  <Text variant="bodyStrong">{kind.label}</Text>
                  <Text variant="caption" color="faint">
                    {kind.note}
                  </Text>
                </View>
              </View>
            </Card>
          ))}
        </View>
        {canReuse ? (
          <View style={{ gap: theme.spacing.sm }}>
            <Text variant="micro" color="faint">
              INTO
            </Text>
            {(
              [
                { value: 'new', label: 'New profile', note: 'An empty browser of its own' },
                { value: 'existing', label: 'Existing profile', note: 'One already signed in to Google — Continue with Google is one tap' },
              ] as const
            ).map((option) => (
              <Card key={option.value} onPress={() => setWhere(option.value)} accessibilityLabel={option.label}>
                <View style={[styles.row, { gap: theme.spacing.md }]}>
                  <View style={[styles.radio, { borderColor: where === option.value ? theme.colors.signal : theme.colors.line }]}>
                    {where === option.value ? <View style={[styles.dot, { backgroundColor: theme.colors.signal }]} /> : null}
                  </View>
                  <View style={styles.flex}>
                    <Text variant="bodyStrong">{option.label}</Text>
                    <Text variant="caption" color="faint">
                      {option.note}
                    </Text>
                  </View>
                </View>
              </Card>
            ))}
          </View>
        ) : null}
        {reusing ? (
          <View style={{ gap: theme.spacing.sm }}>
            <Text variant="micro" color="faint">
              PROFILE
            </Text>
            {profiles.length === 0 ? (
              <Text variant="caption" color="dim">
                No profile yet — add a Google account first, or use a new profile.
              </Text>
            ) : (
              profiles.map((profile) => (
                <Card
                  key={profile.id}
                  onPress={profile.has ? undefined : () => setPicked(profile.id)}
                  accessibilityLabel={`Use ${profile.label ?? profile.email ?? profile.id}`}
                  style={profile.has ? { opacity: 0.5 } : undefined}
                >
                  <View style={[styles.row, { gap: theme.spacing.md }]}>
                    <View style={[styles.radio, { borderColor: picked === profile.id && !profile.has ? theme.colors.signal : theme.colors.line }]}>
                      {picked === profile.id && !profile.has ? <View style={[styles.dot, { backgroundColor: theme.colors.signal }]} /> : null}
                    </View>
                    <View style={styles.flex}>
                      <Text variant="bodyStrong" numberOfLines={1}>
                        {profile.label ?? profile.email ?? profile.id}
                      </Text>
                      <Text variant="caption" color="faint" numberOfLines={1}>
                        {profile.has ? 'Already signed in' : profile.google ? `Has Google · ${profile.id}` : profile.id}
                      </Text>
                    </View>
                  </View>
                </Card>
              ))
            )}
          </View>
        ) : (
          <View style={{ gap: theme.spacing.xs }}>
            <Input label="Profile name" value={typed} onChangeText={setName} autoCapitalize="none" autoCorrect={false} />
            <Text variant="caption" color={taken.has(slug) ? 'failed' : 'faint'}>
              {taken.has(slug) ? 'That name is already an account.' : 'Lower-case letters, digits and dashes. The address is read from the login afterwards, so any name will do.'}
            </Text>
          </View>
        )}
        <Text variant="caption" color="dim">
          A browser opens on the gateway: sign in there, then press Finish (or Back). The gateway restarts once to load the new account — a video rendering at that moment is interrupted and retried.
        </Text>
        <Button
          label="Open sign-in"
          variant="primary"
          disabled={!valid || !credential.data}
          onPress={() =>
            router.replace({
              pathname: '/signin',
              params:
                reusing && pick
                  ? { provider, account: pick.id, name: pick.label ?? pick.email ?? pick.id, create: '0', add: '1' }
                  : { provider, account: slug, name: slug, create: '1' },
            })
          }
        />
      </ScrollView>
    </Screen>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  flex: { flex: 1, gap: 2 },
  radio: { width: 20, height: 20, borderRadius: 10, borderWidth: 2, alignItems: 'center', justifyContent: 'center' },
  dot: { width: 10, height: 10, borderRadius: 5 },
});
