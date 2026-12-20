import type { VoiceStatus } from '@homelab/shared';
import { create } from 'zustand';

import type { AudioRoute } from '@modules/audio-route';
import { EMPTY_TURN, type TurnState } from '@/lib/nova/turn';

/**
 * What the Nova screens render. Written only by `nova/controller.ts`, so the
 * chat screen and the voice screen show one turn, not two copies of it.
 */
interface NovaState {
  conversationId: string | null;
  turn: TurnState;
  voiceOn: boolean;
  voiceStatus: VoiceStatus;
  /** 0..1, the microphone. */
  level: number;
  /** Waiting for her name: she hears, but acts only on "Nova, …". */
  standby: boolean;
  /** What Nova heard of the last utterance. */
  heard: string;
  /**
   * Her last spoken reply, kept on the voice screen after the live turn is
   * retired. The phone speaks a reply's sentences after they arrive, so she
   * is often still talking when `done` swaps the live turn for the stored
   * one — and the reply vanished from the screen mid-sentence.
   */
  said: string;
  /** Her voice muted for this session: she still listens and answers on screen. */
  speechMuted: boolean;
  /** The operator's microphone off: voice stays connected, she hears nothing. */
  micMuted: boolean;
  notice: string | null;
  routes: AudioRoute[];
  set: (patch: Partial<Omit<NovaState, 'set'>>) => void;
  setTurn: (update: (turn: TurnState) => TurnState) => void;
}

export const useNovaStore = create<NovaState>((set) => ({
  conversationId: null,
  turn: EMPTY_TURN,
  voiceOn: false,
  voiceStatus: 'idle',
  level: 0,
  standby: false,
  heard: '',
  said: '',
  speechMuted: false,
  micMuted: false,
  notice: null,
  routes: [],
  set: (patch) => set(patch),
  setTurn: (update) => set((state) => ({ turn: update(state.turn) })),
}));
