import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  PlusJakartaSans_400Regular,
  PlusJakartaSans_500Medium,
  PlusJakartaSans_600SemiBold,
  PlusJakartaSans_700Bold,
  useFonts,
} from '@expo-google-fonts/plus-jakarta-sans';
import { Sora_400Regular, Sora_500Medium, Sora_600SemiBold, Sora_700Bold } from '@expo-google-fonts/sora';
import { createAsyncStoragePersister } from '@tanstack/query-async-storage-persister';
import { defaultShouldDehydrateQuery, type Query } from '@tanstack/react-query';
import { PersistQueryClientProvider } from '@tanstack/react-query-persist-client';
import { NavigationBar } from 'expo-navigation-bar';
import { router, Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { useShareIntent } from 'expo-share-intent';
import { StatusBar } from 'expo-status-bar';
import * as SystemUI from 'expo-system-ui';
import { useCallback, useEffect } from 'react';
import { View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { getSession } from '@/api/auth';
import { ONE_DAY_MS, queryClient } from '@/api/queryClient';
import { useAuthStore } from '@/stores/authStore';
import { isPendingShareFresh, usePendingShareStore } from '@/stores/pendingShareStore';
import { ThemeProvider, useTheme } from '@/theme';
import { clearSession, loadSession, saveSession } from '@/utils/secureStorage';
import { useWidgetSync } from '@/widgets/useWidgetSync';
import { WidgetFrameCapture } from '@/widgets/WidgetFrameCapture';
import { listenForTaps, registerForPush } from '@/lib/push';
import { ToastHost } from '@/components/primitives';

// Hold the native splash until fonts are loaded — no flash of unstyled text.
SplashScreen.preventAutoHideAsync().catch(() => undefined);

const persister = createAsyncStoragePersister({
  storage: AsyncStorage,
  key: 'nova_query_cache',
  // SSE turns update the cache often; snapshot at most every 3 s.
  throttleTime: 3000,
});

/**
 * Only small lists that make a cold start paint at once. Conversations,
 * files and posts stay in memory: persisting a whole cache made zivochat's
 * startup `JSON.parse` block the JS thread for seconds.
 */
function shouldPersist(query: Query): boolean {
  if (!defaultShouldDehydrateQuery(query)) return false;
  const [k0, k1] = query.queryKey as [unknown, unknown];
  return (k0 === 'nova' && k1 === 'conversations') || (k0 === 'social' && k1 === 'overview') || (k0 === 'settings' && k1 === 'lab') || (k0 === 'apps' && k1 === 'saved');
}

/**
 * Cold start: the stored session, checked against the lab with an 8 s cap.
 * Offline or slow keeps the cached session — the next real request surfaces a
 * true 401 if it died — rather than signing out whoever opened the app on a
 * train. It only sets state: the tabs layout decides where that leads.
 */
function AuthBootstrap() {
  const setAuth = useAuthStore((s) => s.setAuth);
  const setBootstrapping = useAuthStore((s) => s.setBootstrapping);

  useEffect(() => {
    void (async () => {
      try {
        const session = await loadSession();
        if (!session) return;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8_000);
        let user: Awaited<ReturnType<typeof getSession>> | undefined;
        try {
          user = await getSession(session.server, session.token, controller.signal);
        } catch {
          user = undefined; // offline or slow — trust the cache
        } finally {
          clearTimeout(timer);
        }
        if (user === null) {
          await clearSession();
          return;
        }
        const current = user ?? session.user;
        if (user) await saveSession({ ...session, user }).catch(() => undefined);
        setAuth(session.server, session.token, current);
      } catch {
        // A broken store reads as signed out; the tabs layout sends it to Connect.
      } finally {
        setBootstrapping(false);
      }
    })();
  }, [setAuth, setBootstrapping]);

  return null;
}

/**
 * "Make something inspired by this Reel" from the OS share sheet — Instagram
 * (or anything else) shares a Reel link, Android shows Nova as a target, and
 * landing here is what that tap means.
 *
 * The native payload is consumed once — `resetShareIntent` clears it so
 * backgrounding/foregrounding the app afterward does not replay the same
 * link — so it must be captured the moment it is seen, not held back until a
 * session exists: on a cold start, auth can take seconds (a session read plus
 * a network check) or fail outright, and a share intent that waited on
 * `token` was silently dropped the whole time, with nothing on screen to say
 * so. The URL is held in `pendingShareStore` instead and replayed by the
 * effect below once `token` is set.
 */
function ShareIntentBootstrap() {
  const { hasShareIntent, shareIntent, resetShareIntent } = useShareIntent();
  const setPendingShareUrl = usePendingShareStore((s) => s.setPendingShareUrl);

  useEffect(() => {
    if (!hasShareIntent) return;
    const url = shareIntent.webUrl ?? shareIntent.text;
    if (url) setPendingShareUrl(url);
    resetShareIntent();
  }, [hasShareIntent, shareIntent, resetShareIntent, setPendingShareUrl]);

  return null;
}

/**
 * Replays a Reel shared in before sign-in finished, once there is a session
 * to import it with — but only within `PENDING_SHARE_MAX_AGE_MS` of capture.
 * Without that check, a share captured while signed out and never replayed
 * (a sign-in that never happens, or a different account signing in later on
 * a shared device) would sit here and fire on whoever signs in next,
 * whenever that is.
 */
function PendingShareNavigator() {
  const token = useAuthStore((s) => s.token);
  const url = usePendingShareStore((s) => s.url);
  const capturedAt = usePendingShareStore((s) => s.capturedAt);
  const clearPendingShareUrl = usePendingShareStore((s) => s.clearPendingShareUrl);

  useEffect(() => {
    if (!token || !url) return;
    if (isPendingShareFresh(capturedAt)) {
      router.push({ pathname: '/idea/import-reel', params: { url } });
    }
    clearPendingShareUrl();
  }, [token, url, capturedAt, clearPendingShareUrl]);

  return null;
}

/**
 * Once signed in: register this phone for push, and route a tapped
 * notification to its screen (docs/mobile.md, Push).
 */
function PushBootstrap() {
  const token = useAuthStore((s) => s.token);
  useEffect(() => {
    if (!token) return;
    void registerForPush();
    return listenForTaps();
  }, [token]);
  return null;
}

/** Native window and system bars follow the chosen theme, not the OS. */
function ThemedShell() {
  const theme = useTheme();
  useWidgetSync();
  useEffect(() => {
    void SystemUI.setBackgroundColorAsync(theme.colors.ink).catch(() => undefined);
  }, [theme.colors.ink]);

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.ink }}>
      <StatusBar style={theme.isDark ? 'light' : 'dark'} />
      <NavigationBar style={theme.isDark ? 'dark' : 'light'} />
      <AuthBootstrap />
      <ShareIntentBootstrap />
      <PendingShareNavigator />
      <PushBootstrap />
      <WidgetFrameCapture />
        <Stack screenOptions={{ headerShown: false, animation: 'fade', contentStyle: { backgroundColor: theme.colors.ink } }}>
          {/* The app drawer floats over whatever opened it. */}
          <Stack.Screen name="drawer" options={{ presentation: 'transparentModal', animation: 'fade', contentStyle: { backgroundColor: 'transparent' } }} />
        </Stack>
      <ToastHost />
    </View>
  );
}

export default function RootLayout() {
  const [fontsLoaded] = useFonts({
    PlusJakartaSans_400Regular,
    PlusJakartaSans_500Medium,
    PlusJakartaSans_600SemiBold,
    PlusJakartaSans_700Bold,
    Sora_400Regular,
    Sora_500Medium,
    Sora_600SemiBold,
    Sora_700Bold,
  });

  const onLayout = useCallback(() => {
    if (fontsLoaded) void SplashScreen.hideAsync().catch(() => undefined);
  }, [fontsLoaded]);

  if (!fontsLoaded) return null;

  return (
    // Every interactive surface is an RNGH Pressable; this root is what they need.
    <GestureHandlerRootView style={{ flex: 1 }} onLayout={onLayout}>
      <SafeAreaProvider>
        <PersistQueryClientProvider
          client={queryClient}
          persistOptions={{ persister, maxAge: ONE_DAY_MS, buster: 'v1', dehydrateOptions: { shouldDehydrateQuery: shouldPersist } }}
        >
          <ThemeProvider>
            <ThemedShell />
          </ThemeProvider>
        </PersistQueryClientProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
