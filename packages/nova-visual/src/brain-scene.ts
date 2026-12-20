import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import type { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { applyGround, lightPass } from './transparency.js';
import {
  BRAIN_RADII,
  RETICLE_RADIUS_PX,
  ZOOM_FAR,
  ZOOM_NEAR,
  nearestWithin,
  stepDwell,
  type BrainGraph,
  type Dwell,
} from '@homelab/shared';
import { buildBrain, readBrainPalette, type BrainMeshes, type BrainUniforms } from './brain-meshes.js';
import { ORB_LOOKS } from './orb-theme.js';
import { spread } from './orb-scene.js';
import type { NovaState } from './state.js';

/**
 * The brain's renderer, camera and loop — everything that is not React.
 *
 * Built once per mount. The graph, Nova's state, the microphone level, the
 * pinch zoom and a pointing finger all arrive through setters and are read by
 * the loop, because tearing a WebGL context down on every change would
 * restart the animation on every word Nova says (the lesson `orb.tsx` learned
 * first).
 *
 * **What keeps it cheap.** Four draw calls plus bloom, whatever the size of
 * the memory. The pixel ratio is capped at 1.5. The loop renders every frame
 * only while something is moving — the camera, a birth, a firing, a hand, a
 * turn in flight — and every other frame when nothing is; it stops altogether
 * while the tab is hidden. Screen positions for picking are projected only
 * when a pointer is actually over the canvas.
 */

export interface BrainSceneCallbacks {
  /** A neuron was chosen — clicked, or dwelt on by a pointing finger. */
  onSelect(index: number): void;
  /** What is under the pointer, every frame a pointer is over the canvas; -1 for nothing. */
  onHover(index: number): void;
}

/** Signal traffic per state: how fast sparks move and how bright they are. */
const FLOW: Record<NovaState, { rate: number; signal: number }> = {
  idle: { rate: 0.12, signal: 0.45 },
  listening: { rate: 0.2, signal: 0.7 },
  thinking: { rate: 0.45, signal: 1 },
  working: { rate: 0.6, signal: 1 },
  speaking: { rate: 0.3, signal: 0.85 },
};

const HOME_DISTANCE = 9.5;
const FOCUS_DISTANCE = 5.5;
const MIN_DISTANCE = 2.2;
const MAX_DISTANCE = 22;

export class BrainScene {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly composer: EffectComposer;
  private readonly bloom: UnrealBloomPass;
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly uniforms: BrainUniforms = {
    uTime: { value: 0 },
    uFlow: { value: 0 },
    uPixelRatio: { value: 1 },
    uFocusOn: { value: 0 },
    uSignal: { value: 0.5 },
  };

  private meshes: BrainMeshes | null = null;
  private light = false;
  private graph: BrainGraph | null = null;
  private frame = 0;
  private tick = 0;
  private lastFrame = 0;
  private paused = false;
  private lastActivity = 0;

  // Camera: an orbit around a target that glides to whichever neuron is chosen.
  private yaw = 0.6;
  private pitch = 0.18;
  private distance = HOME_DISTANCE;
  private manualDistance: number | null = null;
  private readonly target = new THREE.Vector3();
  private readonly targetGoal = new THREE.Vector3();

  // Live inputs.
  private state: NovaState = 'idle';
  private level = 0;
  private zoom: number | null = null;
  private selected = -1;

  // Pointing.
  private mouse: { x: number; y: number } | null = null;
  private finger: { x: number; y: number } | null = null;
  private dragging: { x: number; y: number; moved: boolean } | null = null;
  /** Every finger down, for the pinch. Two of them zoom; neither then orbits nor picks. */
  private readonly touches = new Map<number, { x: number; y: number }>();
  private pinch: { distance: number; from: number } | null = null;
  private hovered = -1;
  private dwell: Dwell = { target: -1, since: 0, fired: false };
  private screen = new Float32Array(0);

  private readonly observer: ResizeObserver;
  private readonly themeWatcher: MutationObserver;
  private readonly abort = new AbortController();

  private alphaPass: ShaderPass | null = null;

  constructor(
    private readonly mount: HTMLElement,
    private readonly reticle: HTMLElement,
    private readonly callbacks: BrainSceneCallbacks,
    private readonly readFinger: () => { x: number; y: number } | null,
    /** `transparent`: no ground on any theme, as the orb's (`transparency.ts`). */
    private readonly options: { transparent?: boolean } = {},
  ) {
    const width = mount.clientWidth || 1;
    const height = mount.clientHeight || 1;

    this.camera = new THREE.PerspectiveCamera(55, width / height, 0.1, 200);
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    const ratio = Math.min(window.devicePixelRatio, 1.5);
    this.renderer.setPixelRatio(ratio);
    this.renderer.setSize(width, height);
    this.uniforms.uPixelRatio.value = this.pointScale(height);
    mount.appendChild(this.renderer.domElement);
    this.renderer.domElement.style.touchAction = 'none';

    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(width, height), 1.1, 0.55, 0.05);
    this.composer.addPass(this.bloom);
    if (options.transparent) {
      this.alphaPass = lightPass();
      this.composer.addPass(this.alphaPass);
    }

    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(mount);

    // A theme switch recolours in place; nothing is rebuilt.
    this.themeWatcher = new MutationObserver(() => {
      const palette = readBrainPalette(document.documentElement);
      this.meshes?.recolour(palette);
      this.light = palette.light;
      applyGround(this.scene, this.renderer, this.alphaPass, palette.ground, palette.light);
      this.wake();
    });
    this.themeWatcher.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    this.listen();
    this.loop();
  }

  // ── Inputs ───────────────────────────────────────────────────────────────

  setGraph(graph: BrainGraph, bornAt: (id: string, index: number) => number): void {
    const previousSelected = this.selected >= 0 ? this.graph?.nodes[this.selected]?.id : undefined;
    if (this.meshes) {
      this.scene.remove(this.meshes.group);
      this.meshes.dispose();
    }
    const palette = readBrainPalette(document.documentElement);
    this.light = palette.light;
    applyGround(this.scene, this.renderer, this.alphaPass, palette.ground, palette.light);
    this.graph = graph;
    this.meshes = buildBrain(graph, palette, this.uniforms, (id, i) => bornAt(id, i));
    this.scene.add(this.meshes.group);
    this.screen = new Float32Array(graph.nodes.length * 2);
    this.selected = -1;
    this.hovered = -1;
    // The chosen neuron survives a rebuild if it still exists.
    if (previousSelected) this.select(graph.nodes.findIndex((node) => node.id === previousSelected), false);
    this.wake();
  }

  private loopBase: { yaw: number; time: number; flow: number } | null = null;

  /**
   * Stops the live loop and draws one moment of a seamless loop, for a host
   * that records frames (the phone's home-screen widget). `t` runs 0 → 1: one
   * full turn around the brain, back to where it started.
   */
  renderLoopFrame(t: number, loopSeconds: number): HTMLCanvasElement {
    cancelAnimationFrame(this.frame);
    if (!this.loopBase) {
      this.loopBase = { yaw: this.yaw, time: this.uniforms.uTime.value, flow: this.uniforms.uFlow.value };
    }
    const base = this.loopBase;
    this.yaw = base.yaw + Math.PI * 2 * t;
    this.uniforms.uTime.value = base.time + t * loopSeconds;
    this.uniforms.uFlow.value = base.flow + t * loopSeconds * FLOW[this.state].rate;
    this.updateCamera(0);
    this.bloom.enabled = !this.light;
    this.composer.render();
    return this.renderer.domElement;
  }

  /** The current time on the shaders' clock, for scheduling births and fires. */
  now(): number {
    return this.uniforms.uTime.value;
  }

  setLive(state: NovaState, level: number, zoom: number | null): void {
    if (state !== this.state || zoom !== this.zoom) this.wake();
    this.state = state;
    this.level = level;
    this.zoom = zoom;
  }

  fire(ids: readonly string[]): void {
    if (!this.graph || !this.meshes) return;
    const wanted = new Set(ids);
    const indices: number[] = [];
    this.graph.nodes.forEach((node, i) => wanted.has(node.id) && indices.push(i));
    this.meshes.fire(indices, this.now());
    this.wake();
  }

  /** Choose a neuron and fly to it; -1 returns to the whole brain. */
  select(index: number, notify = true): void {
    if (!this.meshes || !this.graph) return;
    const valid = index >= 0 && index < this.graph.nodes.length ? index : -1;
    this.selected = valid;
    this.meshes.focus(valid);
    if (valid >= 0) {
      this.targetGoal.fromArray(this.meshes.positions, valid * 3);
      this.manualDistance = FOCUS_DISTANCE;
    } else {
      this.targetGoal.set(0, 0, 0);
      this.manualDistance = null;
    }
    if (notify) this.callbacks.onSelect(valid);
    this.wake();
  }

  /** Neighbours of the chosen neuron, strongest first. */
  neighboursOf(index: number): number[] {
    return this.meshes?.neighbours[index] ?? [];
  }

  dispose(): void {
    cancelAnimationFrame(this.frame);
    this.abort.abort();
    this.observer.disconnect();
    this.themeWatcher.disconnect();
    this.meshes?.dispose();
    this.composer.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  // ── The loop ─────────────────────────────────────────────────────────────

  private wake(): void {
    this.lastActivity = performance.now();
  }

  /** Stop drawing (and resume) without tearing anything down — the host covered the view. */
  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  private loop = (): void => {
    this.frame = requestAnimationFrame(this.loop);
    // A background tab, or a host that has covered us, draws nothing.
    if (document.hidden || this.paused) {
      this.lastFrame = 0;
      return;
    }

    const now = performance.now();
    // Capped, so a tab returning from the background does not leap a minute.
    const delta = this.lastFrame ? Math.min((now - this.lastFrame) / 1000, 0.1) : 0;
    this.lastFrame = now;
    this.uniforms.uTime.value += delta;
    const flow = FLOW[this.state];
    const listeningBoost = this.state === 'listening' ? this.level * 1.5 : 0;
    this.uniforms.uFlow.value += delta * (flow.rate + listeningBoost * 0.3);
    this.uniforms.uSignal.value += (flow.signal + listeningBoost * 0.4 - this.uniforms.uSignal.value) * 0.08;

    this.finger = this.readFinger();
    this.updateCamera(delta);
    this.updatePointer();

    // Calm: idle, no hand, no pointer, nothing gliding. Draw at half rate.
    const calm =
      this.state === 'idle' &&
      !this.finger &&
      !this.dragging &&
      performance.now() - this.lastActivity > 2500;
    this.tick += 1;
    if (calm && this.tick % 2 === 1) return;

    // Bloom is off on a light ground: it blooms the ground itself, and the
    // whole panel goes white. The neurons' own halo carries the glow there.
    this.bloom.enabled = !this.light;
    const glow = ORB_LOOKS[this.state].bloom * 0.5 + (this.state === 'listening' ? this.level * 0.6 : 0);
    this.bloom.strength += (glow - this.bloom.strength) * 0.1;
    this.composer.render();
  };

  private updateCamera(delta: number): void {
    // Drift slowly around the whole brain when nothing is chosen, so it reads
    // as alive; hold still on a chosen neuron, so it can be read.
    if (this.selected < 0 && !this.dragging) this.yaw += delta * 0.05;

    const gesture =
      this.zoom === null
        ? null
        : // The pinch's range, mapped onto this view's: spread brings it close.
          MIN_DISTANCE + ((this.zoom - ZOOM_NEAR) / (ZOOM_FAR - ZOOM_NEAR)) * (MAX_DISTANCE - MIN_DISTANCE);
    const goal = gesture ?? this.manualDistance ?? HOME_DISTANCE;

    const before = this.distance;
    this.distance += (goal - this.distance) * 0.08;
    this.target.lerp(this.targetGoal, 0.07);
    if (Math.abs(before - this.distance) > 0.002 || this.target.distanceToSquared(this.targetGoal) > 1e-4) this.wake();

    const cosPitch = Math.cos(this.pitch);
    this.camera.position.set(
      this.target.x + Math.sin(this.yaw) * cosPitch * this.distance,
      this.target.y + Math.sin(this.pitch) * this.distance,
      this.target.z + Math.cos(this.yaw) * cosPitch * this.distance,
    );
    this.camera.lookAt(this.target);
  }

  /**
   * Hover and dwell. Screen positions are projected here, and only while a
   * mouse or a finger is over the canvas — a few hundred vector projections,
   * skipped entirely when nobody is pointing.
   */
  private updatePointer(): void {
    const rect = this.mount.getBoundingClientRect();
    const finger = this.finger
      ? { x: this.finger.x * window.innerWidth - rect.left, y: this.finger.y * window.innerHeight - rect.top }
      : null;
    const inside = finger && finger.x >= 0 && finger.y >= 0 && finger.x <= rect.width && finger.y <= rect.height;
    const pointer = inside ? finger : this.mouse;

    this.drawReticle(inside ? finger : null, 0);

    if (!pointer || !this.meshes || this.dragging) {
      if (this.hovered !== -1) {
        this.hovered = -1;
        this.callbacks.onHover(-1);
      }
      this.dwell = { target: -1, since: 0, fired: false };
      return;
    }

    this.project(rect.width, rect.height);
    const hit = nearestWithin(this.screen, pointer.x, pointer.y, RETICLE_RADIUS_PX);
    if (hit !== this.hovered) {
      this.hovered = hit;
      this.wake();
    }
    this.callbacks.onHover(hit);

    if (inside) {
      const step = stepDwell(this.dwell, hit, performance.now());
      this.dwell = step.dwell;
      this.drawReticle(finger, step.progress);
      if (step.fire !== null && step.fire !== this.selected) this.select(step.fire);
    }
  }

  private project(width: number, height: number): void {
    const positions = this.meshes!.positions;
    const v = new THREE.Vector3();
    this.camera.updateMatrixWorld();
    for (let i = 0; i < this.screen.length / 2; i += 1) {
      v.fromArray(positions, i * 3).project(this.camera);
      const visible = v.z < 1;
      this.screen[i * 2] = visible ? (v.x * 0.5 + 0.5) * width : Number.NaN;
      this.screen[i * 2 + 1] = visible ? (-v.y * 0.5 + 0.5) * height : Number.NaN;
    }
  }

  /** Where a label for neuron `index` goes, in canvas pixels, or null off-screen. */
  screenOf(index: number): { x: number; y: number } | null {
    if (!this.meshes || index < 0) return null;
    const v = new THREE.Vector3().fromArray(this.meshes.positions, index * 3).project(this.camera);
    if (v.z >= 1) return null;
    return { x: (v.x * 0.5 + 0.5) * this.mount.clientWidth, y: (-v.y * 0.5 + 0.5) * this.mount.clientHeight };
  }

  private drawReticle(at: { x: number; y: number } | null, progress: number): void {
    const style = this.reticle.style;
    if (!at) {
      if (style.opacity !== '0') style.opacity = '0';
      return;
    }
    style.opacity = '1';
    style.transform = `translate(${at.x}px, ${at.y}px)`;
    style.setProperty('--dwell', String(progress));
  }

  /** So a point's `aSize` is a diameter in world units, like everything else. */
  private pointScale(height: number): number {
    const halfFov = THREE.MathUtils.degToRad(this.camera.fov / 2);
    return (this.renderer.getPixelRatio() * height) / 2 / Math.tan(halfFov);
  }

  private resize(): void {
    const width = this.mount.clientWidth;
    const height = this.mount.clientHeight;
    if (!width || !height) return;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
    this.composer.setSize(width, height);
    this.uniforms.uPixelRatio.value = this.pointScale(height);
    this.wake();
  }

  // ── Mouse ────────────────────────────────────────────────────────────────

  private listen(): void {
    const canvas = this.renderer.domElement;
    const options = { signal: this.abort.signal };
    const local = (event: PointerEvent | WheelEvent) => {
      const rect = canvas.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };

    canvas.addEventListener(
      'pointerdown',
      (event) => {
        this.touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
        canvas.setPointerCapture(event.pointerId);
        if (this.touches.size === 2) {
          this.dragging = null;
          this.pinch = { distance: spread(this.touches), from: this.manualDistance ?? this.distance };
          return;
        }
        if (this.touches.size === 1) this.dragging = { ...local(event), moved: false };
      },
      options,
    );
    canvas.addEventListener(
      'pointermove',
      (event) => {
        if (this.touches.has(event.pointerId)) this.touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
        if (this.pinch && this.touches.size >= 2) {
          const ratio = this.pinch.distance / Math.max(1, spread(this.touches));
          this.manualDistance = Math.max(MIN_DISTANCE, Math.min(MAX_DISTANCE, this.pinch.from * ratio));
          this.wake();
          return;
        }
        const at = local(event);
        this.mouse = at;
        if (this.dragging) {
          const dx = at.x - this.dragging.x;
          const dy = at.y - this.dragging.y;
          if (Math.abs(dx) + Math.abs(dy) > 3) this.dragging.moved = true;
          this.yaw -= dx * 0.006;
          this.pitch = Math.max(-1.2, Math.min(1.2, this.pitch + dy * 0.004));
          this.dragging.x = at.x;
          this.dragging.y = at.y;
        }
        this.wake();
      },
      options,
    );
    const lift = (event: PointerEvent) => {
      this.touches.delete(event.pointerId);
      if (this.pinch && this.touches.size === 0) this.pinch = null;
    };
    canvas.addEventListener('pointercancel', lift, options);
    canvas.addEventListener(
      'pointerup',
      (event) => {
        const pinching = this.pinch !== null;
        lift(event);
        if (pinching) {
          this.dragging = null;
          return;
        }
        const drag = this.dragging;
        this.dragging = null;
        if (drag && !drag.moved) {
          const at = local(event);
          this.project(canvas.clientWidth, canvas.clientHeight);
          const hit = nearestWithin(this.screen, at.x, at.y, RETICLE_RADIUS_PX);
          // Clicking empty space steps back out to the whole brain.
          this.select(hit);
        }
      },
      options,
    );
    canvas.addEventListener(
      'pointerleave',
      () => {
        this.mouse = null;
      },
      options,
    );
    canvas.addEventListener(
      'wheel',
      (event) => {
        event.preventDefault();
        const current = this.manualDistance ?? this.distance;
        this.manualDistance = Math.max(MIN_DISTANCE, Math.min(MAX_DISTANCE, current * Math.exp(event.deltaY * 0.001)));
        this.wake();
      },
      { ...options, passive: false },
    );
  }
}

/** How far a neuron is from the centre, 0..1 — first-load growth runs outward. */
export function radialOf(node: { x: number; y: number; z: number }): number {
  return Math.min(1, Math.hypot(node.x / BRAIN_RADII.x, node.y / BRAIN_RADII.y, node.z / BRAIN_RADII.z));
}
