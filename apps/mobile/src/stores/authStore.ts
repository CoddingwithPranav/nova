import { create } from 'zustand';

import type { SessionUser } from '@/utils/secureStorage';

/**
 * Who is signed in, and to which lab. The token is also in SecureStore; this
 * is the in-memory copy every request reads.
 */
interface AuthState {
  server: string | null;
  token: string | null;
  user: SessionUser | null;
  isBootstrapping: boolean;
  setAuth: (server: string, token: string, user: SessionUser) => void;
  setBootstrapping: (value: boolean) => void;
  logout: () => void;
}

export const useAuthStore = create<AuthState>((set) => ({
  server: null,
  token: null,
  user: null,
  isBootstrapping: true,
  setAuth: (server, token, user) => set({ server, token, user }),
  setBootstrapping: (value) => set({ isBootstrapping: value }),
  logout: () => set({ token: null, user: null }),
}));
