import axios from 'axios';

import { authBaseOf, candidateBases } from '@/config/server';
import type { SessionUser } from '@/utils/secureStorage';

/**
 * Better Auth, spoken directly: email + password in, a session token out.
 *
 * The API runs Better Auth's `bearer()` plugin, so the token from
 * `set-auth-token` (or the body's `token`) is sent as `Authorization: Bearer`
 * on every request and on the voice socket's upgrade — a phone has no cookie
 * jar it can hand a WebSocket.
 */

/** The first candidate address that answers the public `GET /auth-config`. */
export async function findServer(input: string): Promise<string> {
  const candidates = candidateBases(input);
  if (candidates.length === 0) throw new Error('Enter the address of your lab.');
  for (const base of candidates) {
    try {
      const response = await axios.get<{ signupEnabled?: unknown }>(`${base}/auth-config`, { timeout: 8_000 });
      if (typeof response.data?.signupEnabled === 'boolean') return base;
    } catch {
      // Try the next shape.
    }
  }
  throw new Error(`No lab answered at ${candidates[0]}. Check the address, and that the phone can reach it.`);
}

interface SignInBody {
  token?: string;
  user?: { id?: string; email?: string; name?: string };
  message?: string;
}

export async function signIn(server: string, email: string, password: string): Promise<{ token: string; user: SessionUser }> {
  const response = await axios.post<SignInBody>(
    `${authBaseOf(server)}/sign-in/email`,
    { email: email.trim(), password },
    { timeout: 15_000, validateStatus: () => true },
  );
  if (response.status >= 400) {
    throw new Error(response.data?.message ?? (response.status === 401 ? 'Wrong email or password.' : `Sign-in failed (${response.status}).`));
  }
  const header = response.headers['set-auth-token'];
  const token = (typeof header === 'string' && header) || response.data?.token;
  const user = response.data?.user;
  if (!token || !user?.id) {
    throw new Error('The lab signed you in but returned no token. Is the API running a build with the bearer plugin?');
  }
  return { token, user: { id: user.id, email: user.email ?? email, name: user.name ?? '' } };
}

/**
 * Whether a stored token is still good: the user, or null for a session the
 * lab no longer knows. A network failure throws, so the caller can tell
 * "signed out" from "offline".
 */
export async function getSession(server: string, token: string, signal?: AbortSignal): Promise<SessionUser | null> {
  const response = await axios.get<{ user?: SessionUser } | null>(`${authBaseOf(server)}/get-session`, {
    headers: { Authorization: `Bearer ${token}` },
    timeout: 8_000,
    validateStatus: () => true,
    ...(signal ? { signal } : {}),
  });
  if (response.status === 401) return null;
  if (response.status >= 400) throw new Error(`get-session ${response.status}`);
  return response.data?.user?.id ? response.data.user : null;
}

export async function signOut(server: string, token: string): Promise<void> {
  await axios
    .post(`${authBaseOf(server)}/sign-out`, {}, { headers: { Authorization: `Bearer ${token}` }, timeout: 8_000 })
    .catch(() => undefined);
}
