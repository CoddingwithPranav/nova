import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import type { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { applyGround, lightPass } from './transparency.js';
import {
  RETICLE_RADIUS_PX,
  ZOOM_FAR,
  ZOOM_NEAR,
  nearestWithin,
  stepDwell,
  type BrainGraph,
  type Dwell,
} from '@homelab/shared';
import { buildOrb, type OrbMeshes, type OrbUniforms } from './orb-meshes.js';
import { ORB_LOOKS, readOrbColours } from './orb-theme.js';
import type { NovaState } from './state.js';

/**
 * The hologram's renderer, camera and loop — everything that is not React.
 *
 * Nova's memory in the shape of a JARVIS display: every point and ring
 * segment is something she holds (`orb-meshes.ts` says what each encodes).
 * It is **driven by the agent** — busy states speed the sweep ring and the
 * scan band, the waveform ring breathes with the real microphone, and the
 * neurons a turn recalls flash.
 *
 * Built once per mount, like `BrainScene`: the graph, the state, the level
 * and the zoom arrive through setters and are read by the loop, because
 * tearing a WebGL context down on a state change would restart the animation
 * on every word. A new graph or theme rebuilds only the meshes. The same
 * class runs in the dashboard and, bundled, in the phone's WebView.
 */

export interface OrbSceneCallbacks {
  /** A neuron was chosen (clicked, tapped or dwelt on); -1 closes. */
  onSelect(index: number): void;
  /** What is under the pointer, every frame a pointer is over the canvas; -1 for nothing. */
  onHover(index: number): void;
}

const HOME_Z = 9.5;

export class OrbScene {
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly composer: EffectComposer;
  private readonly bloom: UnrealBloomPass;
  private readonly uniforms: OrbUniforms = {
    uTime: { value: 0 },
    uPixelRatio: { value: 1 },
    uFocusOn: { value: 0 },
    uLevel: { value: 0 },
    uActivity: { value: 0 },
  };

  private meshes: OrbMeshes | null = null;
  private graph: BrainGraph | null = null;
  private builtFor: string | null = null;
  private screen = new Float32Array(0);
  private selected: string | null = null;

  private state: NovaState = 'idle';
  private level = 0;
  private zoom: number | null = null;

  private manualZ: number | null = null;
  private readonly turn = { x: 0, y: 0, targetX: 0, targetY: 0 };
  private drag: { x: number; y: number; id: number; moved: boolean } | null = null;
  /** Every finger down, for the pinch. Two of them zoom; neither then turns nor picks. */
  private readonly touches = new Map<number, { x: number; y: number }>();
  private pinch: { distance: number; z: number } | null = null;
  private mouse: { x: number; y: number } | null = null;
  private hovered = -1;
  private dwell: Dwell = { target: -1, since: 0, fired: false };
  private current = { scale: 1, z: HOME_Z, bloom: 1.2, activity: 0, level: 0 };
  private last = 0;
  private paused = false;
  private frame = 0;

  private readonly observer: ResizeObserver;
  private readonly themeWatcher: MutationObserver;
  private readonly input = new AbortController();

  private alphaPass: ShaderPass | null = null;

  constructor(
    private readonly mount: HTMLElement,
    private readonly reticle: HTMLElement | null,
    private readonly callbacks: OrbSceneCallbacks,
    private readonly readFinger: () => { x: number; y: number } | null = () => null,
    /**
     * `transparent`: draw no ground, on any theme — the orb is light over
     * whatever the page has behind it (`transparency.ts`). Off by default;
     * the phone's WebView paints its own ink behind an opaque frame and
     * keeps the ground.
     */
    private readonly options: { transparent?: boolean } = {},
  ) {
    const width = mount.clientWidth || 1;
    const height = mount.clientHeight || 1;

    this.camera = new THREE.PerspectiveCamera(50, width / height, 0.1, 100);
    this.camera.position.set(0, 0.6, HOME_Z);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    this.renderer.setSize(width, height);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    mount.appendChild(this.renderer.domElement);

    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(width, height), 1.2, 0.6, 0.08);
    this.composer.addPass(this.bloom);
    if (options.transparent) {
      this.alphaPass = lightPass();
      this.composer.addPass(this.alphaPass);
    }
    this.uniforms.uPixelRatio.value = this.pointScale();

    this.rebuild(null);

    this.themeWatcher = new MutationObserver(() => this.rebuild(this.graph));
    this.themeWatcher.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(mount);

    this.listen();
    this.frame = requestAnimationFrame(this.animate);
  }

  // ── Inputs ───────────────────────────────────────────────────────────────

  setGraph(graph: BrainGraph | null): void {
    this.graph = graph;
    if ((graph?.version ?? 'none') !== this.builtFor) this.rebuild(graph);
  }

  setLive(state: NovaState, level: number, zoom: number | null): void {
    this.state = state;
    this.level = level;
    this.zoom = zoom;
  }

  fire(ids: readonly string[]): void {
    this.meshes?.fire(ids, this.uniforms.uTime.value);
  }

  /** Lights a neuron by id and holds the globe still; null lets it turn again. */
  focus(id: string | null): void {
    this.selected = id;
    this.applyFocus();
  }

  private loopBase: { globe: number; rings: number[]; time: number } | null = null;

  /**
   * Stops the live loop and draws one moment of a seamless loop, for a host
   * that records frames (the phone's home-screen widget, which cannot run
   * WebGL itself). `t` runs 0 → 1: the globe makes one full turn and every
   * ring one turn its own way, so the last frame leads back into the first.
   *
   * With `sway` the globe and rings instead swing back and forth by up to
   * `sway` radians, and the shaders' clock with them. A swing loops seamlessly
   * whatever its size, so a widget can play a short loop at a high frame rate
   * and still move gently — a full turn in a short loop could only be fast.
   */
  renderLoopFrame(t: number, loopSeconds: number, sway?: number): HTMLCanvasElement {
    cancelAnimationFrame(this.frame);
    const meshes = this.meshes;
    if (meshes && !this.loopBase) {
      this.loopBase = {
        globe: meshes.globe.rotation.y,
        rings: meshes.rings.map((ring) => ring.object.rotation.z),
        time: this.uniforms.uTime.value,
      };
    }
    const base = this.loopBase;
    if (meshes && base && sway !== undefined) {
      const wave = Math.sin(Math.PI * 2 * t);
      meshes.globe.rotation.y = base.globe + sway * 0.6 * wave;
      meshes.rings.forEach((ring, index) => {
        // Each ring on its own phase, the way they turn at their own speeds.
        const phase = Math.sin(Math.PI * 2 * t + index * 1.3);
        ring.object.rotation.z = (base.rings[index] ?? 0) + sway * phase * Math.sign(ring.spin || 1);
      });
      this.uniforms.uTime.value = base.time + (loopSeconds / (Math.PI * 2)) * wave;
    } else if (meshes && base) {
      meshes.globe.rotation.y = base.globe + Math.PI * 2 * t;
      meshes.rings.forEach((ring, index) => {
        ring.object.rotation.z = (base.rings[index] ?? 0) + Math.PI * 2 * t * Math.sign(ring.spin || 1);
      });
      this.uniforms.uTime.value = base.time + t * loopSeconds;
    }
    this.composer.render();
    return this.renderer.domElement;
  }

  /** Recolours for the current CSS theme variables — for a host that sets them without `data-theme`. */
  retheme(): void {
    this.rebuild(this.graph);
  }

  /** Where a label for neuron `index` goes, in canvas pixels, or null off-screen. */
  screenOf(index: number): { x: number; y: number } | null {
    const x = this.screen[index * 2];
    const y = this.screen[index * 2 + 1];
    return x === undefined || y === undefined || Number.isNaN(x) ? null : { x, y };
  }

  dispose(): void {
    cancelAnimationFrame(this.frame);
    this.input.abort();
    this.observer.disconnect();
    this.themeWatcher.disconnect();
    this.meshes?.dispose();
    this.composer.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  // ── Building ─────────────────────────────────────────────────────────────

  /**
   * Rebuilds the hologram for a graph and the current theme.
   *
   * The ground is painted as the scene background: the bloom pass writes an
   * opaque frame, so a transparent canvas turned black on a light theme —
   * and bloom itself is off there, because it blooms the ground white.
   */
  private rebuild(graph: BrainGraph | null): void {
    const palette = readOrbColours(document.documentElement);
    const ground = new THREE.Color(palette.ground);
    const light = ground.r * 0.299 + ground.g * 0.587 + ground.b * 0.114 > 0.5;
    this.bloom.enabled = !light;
    // Transparent: no ground on any theme — the page shows through.
    applyGround(this.scene, this.renderer, this.alphaPass, ground, light);

    if (this.meshes) {
      this.scene.remove(this.meshes.group);
      this.meshes.dispose();
    }
    this.meshes = buildOrb(palette, graph, this.uniforms, light);
    this.scene.add(this.meshes.group);
    this.builtFor = graph?.version ?? 'none';
    this.screen = new Float32Array((graph?.nodes.length ?? 0) * 2);
    this.applyFocus();
  }

  private applyFocus(): void {
    const nodes = this.graph?.nodes ?? [];
    const id = this.selected;
    this.meshes?.focus(id ? nodes.findIndex((node) => node.id === id) : -1);
  }

  private pointScale(): number {
    return (
      (this.renderer.getPixelRatio() * this.mount.clientHeight) /
      2 /
      Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2))
    );
  }

  private resize(): void {
    const { clientWidth: width, clientHeight: height } = this.mount;
    if (!width || !height) return;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
    this.composer.setSize(width, height);
    this.uniforms.uPixelRatio.value = this.pointScale();
  }

  /** Where every neuron is on screen now, through the globe's rotation. */
  private project(): void {
    if (!this.meshes) return;
    const { positions, neurons } = this.meshes;
    const width = this.mount.clientWidth;
    const height = this.mount.clientHeight;
    neurons.updateMatrixWorld();
    this.camera.updateMatrixWorld();
    const v = new THREE.Vector3();
    for (let i = 0; i < this.screen.length / 2; i += 1) {
      v.fromArray(positions, i * 3).applyMatrix4(neurons.matrixWorld).project(this.camera);
      const visible = v.z < 1;
      this.screen[i * 2] = visible ? (v.x * 0.5 + 0.5) * width : Number.NaN;
      this.screen[i * 2 + 1] = visible ? (-v.y * 0.5 + 0.5) * height : Number.NaN;
    }
  }

  /** Choose a neuron by index; -1 closes. */
  private pick(index: number): void {
    const id = index >= 0 ? (this.graph?.nodes[index]?.id ?? null) : null;
    this.selected = id;
    this.applyFocus();
    this.callbacks.onSelect(id ? index : -1);
  }

  // ── Pointer ──────────────────────────────────────────────────────────────

  /**
   * The mouse's own camera, as the brain view has: the wheel zooms, a drag
   * turns the hologram, a double-click puts both back. A clamp gesture still
   * wins while it is held — it is the more deliberate of the two. On a phone
   * the same pointer events are touches: a drag turns it, a tap picks.
   */
  private listen(): void {
    const canvas = this.renderer.domElement;
    const signal = this.input.signal;
    canvas.style.touchAction = 'none';
    const local = (event: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };

    canvas.addEventListener(
      'wheel',
      (event) => {
        event.preventDefault();
        const from = this.manualZ ?? this.current.z;
        this.manualZ = Math.max(ZOOM_NEAR, Math.min(ZOOM_FAR, from * Math.exp(event.deltaY * 0.001)));
      },
      { passive: false, signal },
    );
    canvas.addEventListener(
      'pointerdown',
      (event) => {
        this.touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
        canvas.setPointerCapture(event.pointerId);
        if (this.touches.size === 2) {
          // A second finger: this is a pinch, not a drag or a tap.
          this.drag = null;
          this.pinch = { distance: spread(this.touches), z: this.manualZ ?? this.current.z };
          return;
        }
        if (this.touches.size === 1) this.drag = { x: event.clientX, y: event.clientY, id: event.pointerId, moved: false };
      },
      { signal },
    );
    canvas.addEventListener(
      'pointermove',
      (event) => {
        if (this.touches.has(event.pointerId)) this.touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
        if (this.pinch && this.touches.size >= 2) {
          // Spreading the fingers brings it closer, as on every map.
          const ratio = this.pinch.distance / Math.max(1, spread(this.touches));
          this.manualZ = Math.max(ZOOM_NEAR, Math.min(ZOOM_FAR, this.pinch.z * ratio));
          return;
        }
        this.mouse = local(event);
        const drag = this.drag;
        if (!drag || drag.id !== event.pointerId) return;
        const dx = event.clientX - drag.x;
        const dy = event.clientY - drag.y;
        if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
        this.turn.targetY += dx * 0.006;
        this.turn.targetX = Math.max(-1.2, Math.min(1.2, this.turn.targetX + dy * 0.006));
        this.drag = { ...drag, x: event.clientX, y: event.clientY };
      },
      { signal },
    );
    const endDrag = (event: PointerEvent) => {
      this.touches.delete(event.pointerId);
      if (this.pinch) {
        // The pinch ends with its last finger; lifting one mid-pinch is not a tap.
        if (this.touches.size === 0) this.pinch = null;
        return;
      }
      if (this.drag?.id !== event.pointerId) return;
      const clicked = !this.drag.moved && event.type === 'pointerup';
      this.drag = null;
      // A touch has no hover: forget it, or its last spot keeps a label up.
      if (event.pointerType === 'touch') this.mouse = null;
      if (!clicked) return;
      this.project();
      const at = local(event);
      // Clicking empty space closes whatever was open.
      this.pick(nearestWithin(this.screen, at.x, at.y, RETICLE_RADIUS_PX));
    };
    canvas.addEventListener('pointerup', endDrag, { signal });
    canvas.addEventListener('pointercancel', endDrag, { signal });
    canvas.addEventListener(
      'pointerleave',
      () => {
        this.mouse = null;
      },
      { signal },
    );
    canvas.addEventListener(
      'dblclick',
      () => {
        this.manualZ = null;
        this.turn.targetX = 0;
        this.turn.targetY = 0;
      },
      { signal },
    );
  }

  /**
   * Hover and dwell, once a frame, and only while a mouse or a pointing
   * finger is over the canvas.
   */
  private updatePointer(): void {
    const rect = this.mount.getBoundingClientRect();
    const hand = this.readFinger();
    const finger = hand ? { x: hand.x * window.innerWidth - rect.left, y: hand.y * window.innerHeight - rect.top } : null;
    const inside = !!finger && finger.x >= 0 && finger.y >= 0 && finger.x <= rect.width && finger.y <= rect.height;
    const pointer = inside ? finger : this.mouse;

    if (this.reticle) {
      this.reticle.style.opacity = inside ? '1' : '0';
      if (inside && finger) this.reticle.style.transform = `translate(${finger.x}px, ${finger.y}px)`;
    }

    let hit = -1;
    if (pointer && this.meshes && !this.drag) {
      this.project();
      hit = nearestWithin(this.screen, pointer.x, pointer.y, RETICLE_RADIUS_PX);
    }

    if (inside) {
      const step = stepDwell(this.dwell, hit, performance.now());
      this.dwell = step.dwell;
      this.reticle?.style.setProperty('--dwell', String(step.progress));
      if (step.fire !== null && this.graph?.nodes[step.fire]?.id !== this.selected) this.pick(step.fire);
    } else {
      this.dwell = { target: -1, since: 0, fired: false };
    }

    if (hit !== this.hovered || hit >= 0) {
      this.hovered = hit;
      this.callbacks.onHover(hit);
    }
  }

  // ── The loop ─────────────────────────────────────────────────────────────

  /** Stop drawing (and resume) without tearing anything down — the host covered the view. */
  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  private animate = (now: number): void => {
    this.frame = requestAnimationFrame(this.animate);
    // Nothing to draw for a background tab, or while the host has covered us.
    if (document.hidden || this.paused) {
      this.last = 0;
      return;
    }
    const delta = this.last ? Math.min((now - this.last) / 1000, 0.1) : 0;
    this.last = now;
    this.uniforms.uTime.value += delta;

    const look = ORB_LOOKS[this.state];
    const busy = this.state === 'thinking' || this.state === 'working' ? 1 : this.state === 'speaking' ? 0.5 : 0;
    const targetLevel = this.state === 'listening' ? this.level : this.state === 'speaking' ? 0.25 : 0;

    const current = this.current;
    this.current = {
      scale: current.scale + (look.scale - current.scale) * 0.08,
      z: current.z + ((this.zoom ?? this.manualZ ?? HOME_Z) - current.z) * 0.12,
      bloom: current.bloom + (look.bloom * 0.6 + targetLevel * 0.8 - current.bloom) * 0.1,
      activity: current.activity + (busy - current.activity) * 0.05,
      level: current.level + (targetLevel - current.level) * 0.25,
    };
    this.uniforms.uActivity.value = this.current.activity;
    this.uniforms.uLevel.value = this.current.level;

    const turn = this.turn;
    turn.x += (turn.targetX - turn.x) * 0.12;
    turn.y += (turn.targetY - turn.y) * 0.12;

    const meshes = this.meshes;
    if (meshes) {
      meshes.group.scale.setScalar(this.current.scale);
      meshes.group.rotation.set(turn.x, turn.y, 0);
      // Held still while a neuron is open, so what is being read stays put.
      if (!this.selected) meshes.globe.rotation.y += delta * (0.06 + this.current.activity * 0.1);
      for (const ring of meshes.rings) {
        ring.object.rotation.z += delta * ring.spin * (ring.busy ? 1 + this.current.activity * 5 : 1);
      }
    }

    this.camera.position.z = this.current.z;
    this.camera.lookAt(0, 0, 0);
    this.updatePointer();
    this.bloom.strength = this.current.bloom;
    this.composer.render();
  };
}

/** The distance between the first two fingers down. */
export function spread(touches: ReadonlyMap<number, { x: number; y: number }>): number {
  const [a, b] = [...touches.values()];
  if (!a || !b) return 0;
  return Math.hypot(a.x - b.x, a.y - b.y);
}
