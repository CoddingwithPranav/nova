import * as SecureStore from 'expo-secure-store';

/**
 * The ONLY place SecureStore is called (zivochat's rule). The session token
 * is a credential: it lives encrypted on the device, never in AsyncStorage
 * and never in an `EXPO_PUBLIC_*` variable.
 */

export interface SessionUser {
  id: string;
  email: string;
  name: string;
}

export interface AuthSession {
  server: string;
  token: string;
  user: SessionUser;
}

const KEYS = {
  SESSION: 'nova_session',
  /** The last server signed in to, kept after sign-out so it is prefilled. */
  LAST_SERVER: 'nova_last_server',
} as const;

export async function saveSession(session: AuthSession): Promise<void> {
  await SecureStore.setItemAsync(KEYS.SESSION, JSON.stringify(session));
  await SecureStore.setItemAsync(KEYS.LAST_SERVER, session.server);
}

export async function loadSession(): Promise<AuthSession | null> {
  const raw = await SecureStore.getItemAsync(KEYS.SESSION);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<AuthSession>;
    if (typeof parsed.server !== 'string' || typeof parsed.token !== 'string' || !parsed.user?.id) return null;
    return parsed as AuthSession;
  } catch {
    return null;
  }
}

export async function clearSession(): Promise<void> {
  await SecureStore.deleteItemAsync(KEYS.SESSION);
}

export async function loadLastServer(): Promise<string | null> {
  return SecureStore.getItemAsync(KEYS.LAST_SERVER).catch(() => null);
}
