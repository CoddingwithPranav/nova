'use client';

import { createAuthClient } from 'better-auth/react';
import { authBaseUrl } from './api';

/**
 * Points at the API, which is the only auth authority. The dashboard holds no
 * auth state of its own.
 *
 * `basePath` must match `basePath` in the API's `createAuth`, and `baseURL` is
 * the bare origin because that `basePath` already carries the `/api` segment.
 */
export const authClient = createAuthClient({ baseURL: authBaseUrl(), basePath: '/api/auth' });

export const signIn = authClient.signIn;
export const signUp = authClient.signUp;
export const signOut = authClient.signOut;

/** Only the fields the UI actually reads. */
export interface SessionUser {
  id: string;
  email: string;
  name: string;
}

export interface SessionState {
  data: { user: SessionUser } | null;
  isPending: boolean;
}

/**
 * Annotated explicitly: Better Auth's inferred hook type references internal
 * types that cannot be named across the package boundary.
 */
export function useSession(): SessionState {
  return authClient.useSession() as unknown as SessionState;
}
