import type { BrainGraph } from '@homelab/shared';
import { BrainScene, radialOf } from './brain-scene.js';
import { OrbScene } from './orb-scene.js';
import type { NovaVisualIn, NovaVisualOut } from './protocol.js';
import type { NovaState } from './state.js';

/**
 * The phone's page: the dashboard's own orb and brain, bundled into one HTML
 * document and run in a WebView, so the phone draws exactly what the web
 * draws — the same shaders, the same looks, one codebase.
 *
 * The host sends the theme, the memory graph, Nova's state and the neurons a
 * turn recalled; the page answers with the neuron that was tapped. It fetches
 * nothing itself: the host holds the session.
 */

declare global {
  interface Window {
    ReactNativeWebView?: { postMessage(message: string): void };
  }
}

const mount = document.getElementById('stage')!;
const reticle = document.getElementById('reticle')!;

let view: 'orb' | 'brain' = 'orb';
let orb: OrbScene | null = null;
let brain: BrainScene | null = null;
let graph: BrainGraph | null = null;
let brainGraphVersion: string | null = null;
let known: Set<string> | null = null;
let live: { state: NovaState; level: number } = { state: 'idle', level: 0 };
let paused = false;

function send(message: NovaVisualOut): void {
  window.ReactNativeWebView?.postMessage(JSON.stringify(message));
}

function pickIndex(index: number): void {
  send({ type: 'pick', id: index >= 0 ? (graph?.nodes[index]?.id ?? null) : null });
}

function mountView(next: 'orb' | 'brain'): void {
  view = next;
  orb?.dispose();
  brain?.dispose();
  orb = null;
  brain = null;
  brainGraphVersion = null;

  if (view === 'orb') {
    orb = new OrbScene(mount, null, { onSelect: pickIndex, onHover: () => undefined });
    orb.setGraph(graph);
  } else {
    brain = new BrainScene(mount, reticle, { onSelect: pickIndex, onHover: () => undefined }, () => null);
    feedBrain();
  }
  orb?.setLive(live.state, live.level, null);
  brain?.setLive(live.state, live.level, null);
  orb?.setPaused(paused);
  brain?.setPaused(paused);
}

/** The brain grows outward on first sight, and afterwards gives birth only to what is new — as on the web. */
function feedBrain(): void {
  if (!brain || !graph || brainGraphVersion === graph.version) return;
  const current = graph;
  const now = brain.now();
  const seen = known;
  brain.setGraph(current, (id, index) => {
    if (!seen) return now + 0.2 + radialOf(current.nodes[index]!) * 1.8;
    return seen.has(id) ? -1000 : now;
  });
  brainGraphVersion = current.version;
  known = new Set(current.nodes.map((node) => node.id));
}

function handle(message: NovaVisualIn): void {
  switch (message.type) {
    case 'theme': {
      const root = document.documentElement;
      for (const [name, value] of Object.entries(message.tokens)) root.style.setProperty(`--color-${name}`, value);
      document.body.style.background = message.tokens['ink'] ?? '';
      // Set last: both scenes recolour on this attribute, once.
      root.setAttribute('data-theme', `${message.id}:${Date.now()}`);
      return;
    }
    case 'view':
      if (message.view !== view || (!orb && !brain)) mountView(message.view);
      return;
    case 'graph':
      graph = message.graph;
      orb?.setGraph(graph);
      feedBrain();
      return;
    case 'state':
      live = { state: message.state, level: message.level };
      orb?.setLive(live.state, live.level, null);
      brain?.setLive(live.state, live.level, null);
      return;
    case 'fire':
      orb?.fire(message.ids);
      brain?.fire(message.ids);
      return;
    case 'capture':
      void capture(message);
      return;
    case 'pause':
      paused = message.paused;
      orb?.setPaused(paused);
      brain?.setPaused(paused);
      return;
    case 'select': {
      orb?.focus(message.id);
      if (brain && graph) brain.select(message.id ? graph.nodes.findIndex((node) => node.id === message.id) : -1, false);
      return;
    }
  }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Records a loop for the phone's widgets. The stage is sized to the frame,
 * the view mounted fresh in the wanted state and given a moment to settle —
 * its looks ease in over a second — and then drawn frame by frame by the
 * scene's own renderer and read back straight after each render, while the
 * drawing buffer still holds it.
 */
async function capture(request: Extract<NovaVisualIn, { type: 'capture' }>): Promise<void> {
  mount.style.width = `${request.width}px`;
  mount.style.height = `${request.height}px`;
  mount.style.inset = 'auto';
  live = { state: request.state, level: 0 };
  mountView(request.view);
  await wait(1500);
  if (!orb && !brain) return;
  for (let index = 0; index < request.frames; index += 1) {
    const t = index / request.frames;
    const canvas = orb ? orb.renderLoopFrame(t, request.seconds, request.sway) : brain!.renderLoopFrame(t, request.seconds);
    const png = canvas.toDataURL('image/png').slice('data:image/png;base64,'.length);
    send({ type: 'frame', set: request.set, index, png });
    await wait(0);
  }
  send({ type: 'captured', set: request.set, frames: request.frames });
}

function receive(event: MessageEvent): void {
  try {
    const data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
    if (data && typeof data === 'object' && 'type' in data) handle(data as NovaVisualIn);
  } catch (error) {
    send({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
}

// react-native-webview delivers to `document` on Android and `window` on iOS.
window.addEventListener('message', receive);
document.addEventListener('message', receive as EventListener);
window.addEventListener('error', (event) => send({ type: 'error', message: event.message }));

mountView('orb');
send({ type: 'ready' });
