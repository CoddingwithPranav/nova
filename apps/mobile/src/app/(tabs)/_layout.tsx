import { Redirect, Stack } from 'expo-router';
import { ActivityIndicator, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useAuthStore } from '@/stores/authStore';
import { useTheme } from '@/theme';

/**
 * The signed-in app. Nothing under here renders — so no request goes out —
 * until the stored session has been read; without one it is Connect.
 *
 * A spinner, not a flat colour: this placeholder used to be indistinguishable
 * from the native splash screen it follows (both the same ink background), so
 * a slow session check — a cold start sharing a Reel in, waiting on a network
 * round-trip over a slow connection — read as the app being frozen on its own
 * icon rather than still loading.
 *
 * There is no tab bar: Nova's home is the one root, and everything else opens
 * from its hamburger (`app/drawer.tsx`) as a screen that slides up over it.
 * The folder keeps its name so every existing link (`/tools`, `/files`, …)
 * still resolves. The screens here used to sit above the tab bar, which took
 * the bottom inset for them; now the stack does.
 */
export default function SignedInLayout() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const bootstrapping = useAuthStore((s) => s.isBootstrapping);
  const token = useAuthStore((s) => s.token);

  if (bootstrapping) {
    return (
      <View style={{ flex: 1, backgroundColor: theme.colors.ink, alignItems: 'center', justifyContent: 'center' }}>
        <ActivityIndicator color={theme.colors.signal} />
      </View>
    );
  }
  if (!token) return <Redirect href="/connect" />;

  const panel = { contentStyle: { backgroundColor: theme.colors.ink, paddingBottom: insets.bottom } };
  return (
    <Stack screenOptions={{ headerShown: false, animation: 'slide_from_bottom', ...panel }}>
      <Stack.Screen name="index" options={{ animation: 'fade', contentStyle: { backgroundColor: theme.colors.ink } }} />
      <Stack.Screen name="ideas" />
      <Stack.Screen name="performance" />
      <Stack.Screen name="tools" />
      <Stack.Screen name="files" />
      <Stack.Screen name="settings" />
    </Stack>
  );
}
