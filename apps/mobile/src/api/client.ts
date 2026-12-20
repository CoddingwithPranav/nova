import axios, { type AxiosInstance } from 'axios';
import { router } from 'expo-router';

import { useAuthStore } from '@/stores/authStore';
import { clearSession } from '@/utils/secureStorage';

/**
 * The one Axios instance. The base URL is read per request from the auth
 * store, because the server is chosen at sign-in, not at build time.
 *
 * A 401 is a session that ended (signed out elsewhere, expired after 30
 * days, revoked): clear it and go back to Connect. The auth clear is deferred
 * past the current tick — zivochat's Pressable teardown rule: the screen must
 * unmount before `user` becomes null under it.
 */
export const apiClient: AxiosInstance = axios.create({
  timeout: 20_000,
  headers: { 'Content-Type': 'application/json' },
});

apiClient.interceptors.request.use((config) => {
  const { server, token } = useAuthStore.getState();
  if (server) config.baseURL = server;
  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});

let signingOut = false;

apiClient.interceptors.response.use(
  (response) => response,
  async (error: unknown) => {
    if (axios.isAxiosError(error) && error.response?.status === 401 && useAuthStore.getState().token && !signingOut) {
      signingOut = true;
      router.replace('/connect');
      setTimeout(() => {
        void clearSession().finally(() => {
          useAuthStore.getState().logout();
          signingOut = false;
        });
      }, 0);
    }
    return Promise.reject(error);
  },
);

/** Headers for what Axios does not carry: images, video, streams, sockets. */
export function authHeaders(): Record<string, string> {
  const token = useAuthStore.getState().token;
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** An absolute URL on the current server. */
export function apiUrl(path: string): string {
  return `${useAuthStore.getState().server ?? ''}${path}`;
}
