import Constants from 'expo-constants';
import * as Notifications from 'expo-notifications';
import { router, type Href } from 'expo-router';
import { Platform } from 'react-native';
import { create } from 'zustand';

import { apiClient } from '@/api/client';
import { ENDPOINTS } from '@/api/endpoints';
import { useAuthStore } from '@/stores/authStore';

/**
 * Push notifications (docs/mobile.md): account problems, a flagged Flow
 * account, a review ready. The lab sends through Expo's push service, which
 * needs this app's EAS project id and a Firebase project for Android — both
 * set up once (docs/mobile.md, Push). Without them registration quietly does
 * nothing and the app still polls, as it always has.
 */

Notifications.setNotificationHandler({
  handleNotification: async () => ({ shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true, shouldSetBadge: false }),
});

function projectId(): string | null {
  const extra = Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined;
  return extra?.eas?.projectId ?? process.env.EXPO_PUBLIC_EAS_PROJECT_ID ?? null;
}

/** Why this phone has no push, when it has none — said on Settings → Notifications. */
export type PushProblem = 'not-configured' | 'denied' | 'failed';

/**
 * This phone's registered token, for addressing its review choices
 * (`/devices/:token/review-topics`). Not persisted: registration runs on
 * every launch, and a token from a previous install would address nothing.
 */
export const usePushStore = create<{ token: string | null; problem: PushProblem | null }>(() => ({ token: null, problem: null }));

/** Asks once, makes the two channels, and tells the lab this phone's token. Never throws. */
export async function registerForPush(): Promise<string | null> {
  try {
    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync('alerts', { name: 'Account alerts', importance: Notifications.AndroidImportance.HIGH });
      await Notifications.setNotificationChannelAsync('reviews', { name: 'Reviews ready', importance: Notifications.AndroidImportance.DEFAULT });
    }
    const id = projectId();
    if (!id) return fail('not-configured');
    const current = await Notifications.getPermissionsAsync();
    const granted = current.granted || (await Notifications.requestPermissionsAsync()).granted;
    if (!granted) return fail('denied');
    const token = (await Notifications.getExpoPushTokenAsync({ projectId: id })).data;
    await apiClient.post(ENDPOINTS.devices.register, { token, platform: Platform.OS === 'ios' ? 'ios' : 'android' });
    usePushStore.setState({ token, problem: null });
    return token;
  } catch {
    return fail('failed');
  }
}

function fail(problem: PushProblem): null {
  usePushStore.setState({ token: null, problem });
  return null;
}

/**
 * Sign-out: this phone stops ringing. Called before the session is cleared,
 * with the session passed in — the API client reads the store, which is
 * about to be emptied. Best effort; never throws.
 */
export async function unregisterPush(server: string, bearer: string): Promise<void> {
  const token = usePushStore.getState().token;
  usePushStore.setState({ token: null });
  if (!token) return;
  await apiClient
    .delete(ENDPOINTS.devices.remove(token), { baseURL: server, headers: { Authorization: `Bearer ${bearer}` }, timeout: 8_000 })
    .catch(() => undefined);
}

/** A review was decided on this phone: its notification has nothing left to ask. */
export async function dismissReviewNotification(approvalId: string): Promise<void> {
  try {
    const presented = await Notifications.getPresentedNotificationsAsync();
    await Promise.all(
      presented
        .filter((notification) => notification.request.content.data?.['id'] === approvalId)
        .map((notification) => Notifications.dismissNotificationAsync(notification.request.identifier)),
    );
  } catch {
    // Nothing to clear is fine.
  }
}

/** Where a tapped notification leads: `{ screen: 'accounts' }`, `{ screen: 'approval', id }` or `{ screen: 'notification', id }` (a published video's detail). */
export function openFromNotification(data: Record<string, unknown> | undefined): void {
  if (!data || !useAuthStore.getState().token) return;
  if (data['screen'] === 'accounts') router.push('/accounts');
  else if (data['screen'] === 'notification' && typeof data['id'] === 'string') router.push(`/notification/${encodeURIComponent(data['id'])}` as Href);
  else if (data['screen'] === 'notifications') router.push('/notifications' as Href);
  else if (data['screen'] === 'approval' && typeof data['id'] === 'string') router.push({ pathname: '/approval/[id]', params: { id: data['id'] } });
}

/** Listens for taps while the app runs, and handles the one that opened it. Returns the unsubscribe. */
export function listenForTaps(): () => void {
  // The tap that opened the app. Runs once the session exists — a cold start
  // signed out goes through Connect and lands here after — and is cleared
  // once handled, or every later sign-in would re-open that old review.
  void Notifications.getLastNotificationResponseAsync().then((response) => {
    if (!response) return;
    Notifications.clearLastNotificationResponse();
    openFromNotification(response.notification.request.content.data as Record<string, unknown>);
  });
  const subscription = Notifications.addNotificationResponseReceivedListener((response) => {
    openFromNotification(response.notification.request.content.data as Record<string, unknown>);
  });
  return () => subscription.remove();
}
