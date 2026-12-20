import type { BrainGraph } from '@homelab/shared';
import type { NovaState } from './state.js';

/**
 * What a host (the phone's WebView) says to the bundled visual, and what it
 * says back. Plain JSON over `postMessage`, so the host needs nothing from
 * three.js.
 */
export type NovaVisualIn =
  /** The theme's tokens by name (`signal`, `ink`, `category-ai`…), written as `--color-<name>`. */
  | { type: 'theme'; id: string; tokens: Record<string, string> }
  | { type: 'view'; view: 'orb' | 'brain' }
  | { type: 'graph'; graph: BrainGraph }
  | { type: 'state'; state: NovaState; level: number }
  | { type: 'fire'; ids: string[] }
  /** Choose a neuron by id from the host (its sheet's neighbour list); null closes. */
  | { type: 'select'; id: string | null }
  /** The host covered or backgrounded the view: draw nothing until resumed. */
  | { type: 'pause'; paused: boolean }
  /**
   * Record a seamless loop of `frames` PNG frames of one view, `width`×`height`
   * CSS pixels, in `state` — for the phone's home-screen widgets, which
   * cannot run WebGL. Answered with one `frame` per image, then `captured`.
   */
  | {
      type: 'capture';
      set: string;
      view: 'orb' | 'brain';
      state: NovaState;
      frames: number;
      width: number;
      height: number;
      seconds: number;
      /** The orb only: swing by up to this many radians instead of turning once (see `renderLoopFrame`). */
      sway?: number;
    };

export type NovaVisualOut =
  | { type: 'ready' }
  /** A neuron was tapped; null when empty space was. */
  | { type: 'pick'; id: string | null }
  | { type: 'error'; message: string }
  /** One recorded frame: a PNG, base64 without its data-URL prefix. */
  | { type: 'frame'; set: string; index: number; png: string }
  | { type: 'captured'; set: string; frames: number };
