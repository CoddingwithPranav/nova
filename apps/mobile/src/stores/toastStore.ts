import { create } from 'zustand';

export type ToastTone = 'info' | 'success' | 'error';

interface ToastState {
  message: string | null;
  tone: ToastTone;
  /** Bumped on every show, so the same text shown twice still restarts its timer. */
  seq: number;
  show: (message: string, tone?: ToastTone) => void;
  hide: () => void;
}

/** One short line at the top of the screen, gone by itself. */
export const useToastStore = create<ToastState>((set) => ({
  message: null,
  tone: 'info',
  seq: 0,
  show: (message, tone = 'info') => set((s) => ({ message, tone, seq: s.seq + 1 })),
  hide: () => set({ message: null }),
}));

export const toast = (message: string, tone?: ToastTone) => useToastStore.getState().show(message, tone);
