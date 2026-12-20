import { router } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { KeyboardAvoidingView, ScrollView, StyleSheet, View, type TextInput } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Ambient } from '@/components/layout/Ambient';
import { findServer, signIn } from '@/api/auth';
import { OrbMark } from '@/components/nova/OrbMark';
import { Button, Input, Text } from '@/components/primitives';
import { DEFAULT_SERVER } from '@/config/server';
import { useAuthStore } from '@/stores/authStore';
import { useTheme } from '@/theme';
import { getErrorMessage } from '@/utils/errorUtils';
import { loadLastServer, saveSession } from '@/utils/secureStorage';

/**
 * Sign in to a lab: its address, then the same email and password as the
 * dashboard. The address is probed first (`GET /auth-config`), so a typo is
 * "no lab answered" rather than a confusing sign-in failure.
 */
export default function ConnectScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const setAuth = useAuthStore((s) => s.setAuth);
  const [server, setServer] = useState(DEFAULT_SERVER);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const emailRef = useRef<TextInput>(null);
  const passwordRef = useRef<TextInput>(null);

  useEffect(() => {
    void loadLastServer().then((last) => {
      if (last) setServer((current: string) => current || last);
    });
  }, []);

  async function submit() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const base = await findServer(server);
      const { token, user } = await signIn(base, email, password);
      await saveSession({ server: base, token, user });
      // Deferred past the press: the tabs mount while this Button is still in
      // its press lifecycle otherwise (zivochat's sign-in teardown rule).
      setTimeout(() => {
        setAuth(base, token, user);
        router.replace('/');
      }, 0);
    } catch (cause) {
      setError(getErrorMessage(cause, 'Sign-in failed.'));
    } finally {
      setBusy(false);
    }
  }

  const ready = server.trim() && email.trim() && password;

  return (
    <KeyboardAvoidingView behavior="padding" style={{ flex: 1, backgroundColor: theme.colors.ink }}>
      <Ambient variant="home" />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingTop: insets.top + theme.spacing['3xl'], paddingBottom: insets.bottom + theme.spacing.xl, paddingHorizontal: theme.spacing.xl, gap: theme.spacing.xl }]}
        keyboardShouldPersistTaps="handled"
      >
        <View style={{ alignItems: 'center', gap: theme.spacing.md }}>
          <OrbMark size={88} />
          <Text variant="h1">Nova</Text>
          <Text color="dim" style={styles.center}>
            Connect to your home lab. Same account as the dashboard.
          </Text>
        </View>

        <View style={{ gap: theme.spacing.lg }}>
          <Input
            label="Lab address"
            value={server}
            onChangeText={setServer}
            placeholder="nova.example.com or 192.168.1.5:3001"
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            returnKeyType="next"
            onSubmitEditing={() => emailRef.current?.focus()}
            hint="A laptop lab is http://<its LAN address>:3001"
          />
          <Input
            ref={emailRef}
            label="Email"
            value={email}
            onChangeText={setEmail}
            autoCapitalize="none"
            autoComplete="email"
            keyboardType="email-address"
            returnKeyType="next"
            onSubmitEditing={() => passwordRef.current?.focus()}
          />
          <Input
            ref={passwordRef}
            label="Password"
            value={password}
            onChangeText={setPassword}
            secureTextEntry
            autoComplete="current-password"
            returnKeyType="go"
            onSubmitEditing={() => void submit()}
            error={error}
          />
          <Button label="Connect" loading={busy} disabled={!ready} onPress={() => void submit()} fullWidth />
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  content: { flexGrow: 1, justifyContent: 'center' },
  center: { textAlign: 'center' },
});
