import * as THREE from 'three';
import { BRAIN_RADII, hashId, type BrainGraph, type BrainKind } from '@homelab/shared';
import { readPalette } from './orb-theme.js';

/**
 * The brain's geometry: somas, synapses, the signals travelling along them,
 * and a faint cortex that gives the whole thing its outline.
 *
 * **Four draw calls whatever the size of the memory.** Every neuron is one
 * vertex of one `Points`, every synapse a run of segments in one
 * `LineSegments`, and every signal a vertex whose position along its synapse
 * is computed in the vertex shader from a single uniform. Nothing here walks
 * the graph per frame; a buffer is touched only when a neuron is born, fires
 * or is chosen.
 *
 * Colours come from theme tokens, never literals — a baked colour would make
 * the brain the one surface that ignores the theme.
 */

export interface BrainPalette {
  fact: THREE.Color;
  tool: THREE.Color;
  doc: THREE.Color;
  /**
   * The theme's `ink`, painted as the scene's background. The bloom pass
   * writes an opaque frame, so a transparent canvas came out black on a
   * light theme.
   */
  ground: THREE.Color;
  /** A light ground: additive glow washes out, so it blends normally. */
  light: boolean;
}

const KIND_TOKENS: Record<BrainKind, string> = {
  fact: '--color-signal',
  tool: '--color-trace-gpu',
  doc: '--color-trace-memory',
};

export function readBrainPalette(root: HTMLElement): BrainPalette {
  const colour = (kind: BrainKind) => new THREE.Color(readPalette(root, KIND_TOKENS[kind]).primary);
  const ground = new THREE.Color(readPalette(root, '--color-signal').ground);
  return {
    fact: colour('fact'),
    tool: colour('tool'),
    doc: colour('doc'),
    ground,
    light: ground.r * 0.299 + ground.g * 0.587 + ground.b * 0.114 > 0.5,
  };
}

/** World-space diameters, halo included. A memory is the largest; documentation the quietest. */
const SIZES: Record<BrainKind, number> = { fact: 0.55, tool: 0.4, doc: 0.32 };

/** Segments per synapse. Six reads as a curve at any zoom this view allows. */
const SEGMENTS = 6;
const MAX_SIGNALS = 480;
const CORTEX_POINTS = 2400;

// ── Shaders ────────────────────────────────────────────────────────────────

export const SOMA_VERTEX = /* glsl */ `
  uniform float uTime;
  uniform float uPixelRatio;
  uniform float uFocusOn;
  attribute vec3 aColor;
  attribute float aSize;
  attribute float aBirth;
  attribute float aFire;
  attribute float aHighlight;
  varying vec3 vColor;
  varying float vAlpha;

  void main() {
    float age = uTime - aBirth;
    float grow = smoothstep(0.0, 1.4, age);
    // A newborn overshoots and settles, which is what makes a birth readable.
    float pop = age > 0.0 ? exp(-age * 1.2) * 1.8 : 0.0;
    float since = uTime - aFire;
    float fire = since > 0.0 ? exp(-since * 1.1) : 0.0;
    float breathe = 0.92 + 0.08 * sin(uTime * 1.3 + position.x * 2.1 + position.y * 3.7);

    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    float size = aSize * (grow + pop + fire * 1.4) * breathe * (1.0 + aHighlight * 0.7);
    gl_PointSize = size * uPixelRatio / -mv.z;
    gl_Position = projectionMatrix * mv;

    vColor = mix(aColor, vec3(1.0), clamp(fire * 0.75 + pop * 0.35 + aHighlight * 0.3, 0.0, 1.0));
    vAlpha = mix(1.0, mix(0.16, 1.0, aHighlight), uFocusOn) * clamp(grow * 1.6, 0.0, 1.0);
  }
`;

export const SOMA_FRAGMENT = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;

  void main() {
    float d = length(gl_PointCoord - 0.5);
    if (d > 0.5) discard;
    float nucleus = smoothstep(0.16, 0.0, d);
    float membrane = smoothstep(0.035, 0.0, abs(d - 0.24)) * 0.55;
    float halo = pow(smoothstep(0.5, 0.0, d), 2.2) * 0.6;
    float light = nucleus * 1.3 + membrane + halo;
    gl_FragColor = vec4(vColor * light, clamp(light, 0.0, 1.0) * vAlpha);
  }
`;

export const SYNAPSE_VERTEX = /* glsl */ `
  uniform float uTime;
  uniform float uFocusOn;
  attribute vec3 aColor;
  attribute float aT;
  attribute float aStrength;
  attribute float aBirth;
  attribute float aFire;
  attribute float aHighlight;
  varying vec3 vColor;
  varying float vAlpha;

  void main() {
    // A new synapse draws outward from the neuron that grew it: aT = 0 is
    // always the newer end.
    float reach = smoothstep(0.4, 2.4, uTime - aBirth);
    float drawn = step(aT, reach + 0.001);
    float since = uTime - aFire;
    float fire = since > 0.0 ? exp(-since * 0.9) : 0.0;

    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    vColor = mix(aColor, vec3(1.0), fire * 0.6);
    float base = 0.07 + aStrength * 0.22;
    float focus = mix(1.0, mix(0.25, 2.4, aHighlight), uFocusOn);
    vAlpha = (base + fire * 0.7) * focus * drawn;
  }
`;

export const SYNAPSE_FRAGMENT = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    gl_FragColor = vec4(vColor, vAlpha);
  }
`;

const SIGNAL_VERTEX = /* glsl */ `
  uniform float uTime;
  uniform float uFlow;
  uniform float uPixelRatio;
  uniform float uSignal;
  uniform float uFocusOn;
  attribute vec3 aP1;
  attribute vec3 aP2;
  attribute vec3 aColor;
  attribute float aSpeed;
  attribute float aPhase;
  attribute float aBirth;
  varying vec3 vColor;
  varying float vAlpha;

  void main() {
    float t = fract(uFlow * aSpeed + aPhase);
    float u = 1.0 - t;
    // position is the start point; aP1 the bow; aP2 the end.
    vec3 p = u * u * position + 2.0 * u * t * aP1 + t * t * aP2;
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    float envelope = sin(t * 3.14159);
    float alive = smoothstep(1.5, 3.0, uTime - aBirth);
    gl_PointSize = 0.13 * envelope * uPixelRatio / -mv.z;
    gl_Position = projectionMatrix * mv;
    vColor = mix(aColor, vec3(1.0), 0.3);
    vAlpha = envelope * uSignal * alive * mix(1.0, 0.3, uFocusOn);
  }
`;

const CORTEX_VERTEX = /* glsl */ `
  uniform float uPixelRatio;
  uniform float uTime;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    // A faint shimmer across the surface, slow enough to read as breathing.
    float shimmer = 0.75 + 0.25 * sin(uTime * 0.8 + position.x * 1.7 + position.z * 1.3);
    gl_PointSize = 0.05 * shimmer * uPixelRatio / -mv.z;
    gl_Position = projectionMatrix * mv;
  }
`;

const CORTEX_FRAGMENT = /* glsl */ `
  uniform vec3 uColor;
  uniform float uOpacity;
  void main() {
    float d = length(gl_PointCoord - 0.5);
    if (d > 0.5) discard;
    gl_FragColor = vec4(uColor, smoothstep(0.5, 0.1, d) * uOpacity);
  }
`;

const SIGNAL_FRAGMENT = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    float d = length(gl_PointCoord - 0.5);
    if (d > 0.5) discard;
    float glow = pow(smoothstep(0.5, 0.0, d), 1.6);
    gl_FragColor = vec4(vColor * glow, glow * vAlpha);
  }
`;

// ── Building ───────────────────────────────────────────────────────────────

export interface BrainUniforms {
  uTime: { value: number };
  uFlow: { value: number };
  /** Pixels per world unit at distance 1: device ratio × half height ÷ tan(fov/2). */
  uPixelRatio: { value: number };
  uFocusOn: { value: number };
  uSignal: { value: number };
}

export interface BrainMeshes {
  group: THREE.Group;
  /** Neuron positions, packed xyz, in the order of `graph.nodes`. */
  positions: Float32Array;
  /** Each neuron's neighbours by index, strongest first. */
  neighbours: number[][];
  /** Mark neurons as just born (or not), by index. */
  birth(indices: Iterable<number>, at: number): void;
  /** Flash neurons and their synapses. */
  fire(indices: Iterable<number>, at: number): void;
  /** Light a neuron and its synapses and dim the rest; -1 clears. */
  focus(index: number): void;
  recolour(palette: BrainPalette): void;
  dispose(): void;
}

/**
 * Builds every buffer for a graph.
 *
 * `bornAt` gives a birth time per neuron id; anything absent is treated as
 * long established. The caller decides what counts as new — on first load it
 * staggers every neuron outward from the centre, so the brain grows in.
 */
export function buildBrain(
  graph: BrainGraph,
  palette: BrainPalette,
  uniforms: BrainUniforms,
  bornAt: (id: string, index: number) => number,
): BrainMeshes {
  const group = new THREE.Group();
  const disposables: { dispose(): void }[] = [];
  const count = graph.nodes.length;

  const positions = new Float32Array(count * 3);
  const colours = new Float32Array(count * 3);
  const sizes = new Float32Array(count);
  const births = new Float32Array(count);
  const fires = new Float32Array(count).fill(-1000);
  const highlights = new Float32Array(count);

  const colourOf = (kind: BrainKind) => palette[kind];

  graph.nodes.forEach((node, i) => {
    positions.set([node.x, node.y, node.z], i * 3);
    colourOf(node.kind).toArray(colours, i * 3);
    // A little size variety within a kind, so a lobe is not a lattice.
    sizes[i] = SIZES[node.kind] * (0.8 + ((hashId(node.id) % 1000) / 1000) * 0.45);
    births[i] = bornAt(node.id, i);
  });

  const neighbours: number[][] = graph.nodes.map(() => []);
  const ranked = [...graph.edges].sort((a, b) => b[2] - a[2]);
  for (const [a, b] of ranked) {
    neighbours[a]?.push(b);
    neighbours[b]?.push(a);
  }

  // ── Somas ──
  const somaGeometry = new THREE.BufferGeometry();
  somaGeometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  somaGeometry.setAttribute('aColor', new THREE.BufferAttribute(colours, 3));
  somaGeometry.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
  const somaBirth = new THREE.BufferAttribute(births, 1);
  const somaFire = new THREE.BufferAttribute(fires, 1);
  const somaHighlight = new THREE.BufferAttribute(highlights, 1);
  somaGeometry.setAttribute('aBirth', somaBirth);
  somaGeometry.setAttribute('aFire', somaFire);
  somaGeometry.setAttribute('aHighlight', somaHighlight);
  const somaMaterial = new THREE.ShaderMaterial({
    uniforms: uniforms as unknown as Record<string, THREE.IUniform>,
    vertexShader: SOMA_VERTEX,
    fragmentShader: SOMA_FRAGMENT,
    transparent: true,
    depthWrite: false,
  });
  const somas = new THREE.Points(somaGeometry, somaMaterial);
  somas.renderOrder = 2;
  group.add(somas);
  disposables.push(somaGeometry, somaMaterial);

  // ── Synapses: each a quadratic bezier bowed away from the centre ──
  const edgeCount = graph.edges.length;
  const vertsPerEdge = SEGMENTS * 2;
  const linePositions = new Float32Array(edgeCount * vertsPerEdge * 3);
  const lineColours = new Float32Array(edgeCount * vertsPerEdge * 3);
  const lineT = new Float32Array(edgeCount * vertsPerEdge);
  const lineStrength = new Float32Array(edgeCount * vertsPerEdge);
  const lineBirth = new Float32Array(edgeCount * vertsPerEdge);
  const lineFire = new Float32Array(edgeCount * vertsPerEdge).fill(-1000);
  const lineHighlight = new Float32Array(edgeCount * vertsPerEdge);
  /** Per node, the edges touching it — so a fire or a focus updates only those. */
  const edgesOf: number[][] = graph.nodes.map(() => []);
  /** Per edge, its start, bow and end — reused by the signals. */
  const curves: { from: THREE.Vector3; bow: THREE.Vector3; to: THREE.Vector3; a: number; b: number }[] = [];

  const colourA = new THREE.Color();
  const point = new THREE.Vector3();

  graph.edges.forEach(([rawA, rawB, strength], e) => {
    // Orient so the newer neuron is the start: a synapse grows out of it.
    const [a, b] = births[rawA]! >= births[rawB]! ? [rawA, rawB] : [rawB, rawA];
    edgesOf[a]!.push(e);
    edgesOf[b]!.push(e);

    const from = new THREE.Vector3().fromArray(positions, a * 3);
    const to = new THREE.Vector3().fromArray(positions, b * 3);
    const mid = from.clone().add(to).multiplyScalar(0.5);
    const length = from.distanceTo(to);
    // Bow outward from the centre, plus a sideways lean from the pair's hash,
    // so parallel synapses do not stack into one line.
    const outward = mid.lengthSq() > 1e-4 ? mid.clone().normalize() : new THREE.Vector3(0, 1, 0);
    const side = new THREE.Vector3().subVectors(to, from).cross(outward).normalize();
    const lean = ((hashId(`${a}:${b}`) % 1000) / 1000 - 0.5) * 0.6;
    const bow = mid
      .clone()
      .addScaledVector(outward, length * 0.18)
      .addScaledVector(side, length * lean);
    curves.push({ from, bow, to, a, b });

    const born = Math.max(births[a]!, births[b]!);
    const colourB = colourOf(graph.nodes[b]!.kind);
    const colourStart = colourOf(graph.nodes[a]!.kind);

    for (let s = 0; s < SEGMENTS; s += 1) {
      for (const [k, t] of [
        [0, s / SEGMENTS],
        [1, (s + 1) / SEGMENTS],
      ] as const) {
        const v = e * vertsPerEdge + s * 2 + k;
        const u = 1 - t;
        point
          .set(0, 0, 0)
          .addScaledVector(from, u * u)
          .addScaledVector(bow, 2 * u * t)
          .addScaledVector(to, t * t);
        point.toArray(linePositions, v * 3);
        colourA.copy(colourStart).lerp(colourB, t).toArray(lineColours, v * 3);
        lineT[v] = t;
        lineStrength[v] = strength;
        lineBirth[v] = born;
      }
    }
  });

  const lineGeometry = new THREE.BufferGeometry();
  lineGeometry.setAttribute('position', new THREE.BufferAttribute(linePositions, 3));
  lineGeometry.setAttribute('aColor', new THREE.BufferAttribute(lineColours, 3));
  lineGeometry.setAttribute('aT', new THREE.BufferAttribute(lineT, 1));
  lineGeometry.setAttribute('aStrength', new THREE.BufferAttribute(lineStrength, 1));
  const synapseBirth = new THREE.BufferAttribute(lineBirth, 1);
  const synapseFire = new THREE.BufferAttribute(lineFire, 1);
  const synapseHighlight = new THREE.BufferAttribute(lineHighlight, 1);
  lineGeometry.setAttribute('aBirth', synapseBirth);
  lineGeometry.setAttribute('aFire', synapseFire);
  lineGeometry.setAttribute('aHighlight', synapseHighlight);
  const lineMaterial = new THREE.ShaderMaterial({
    uniforms: uniforms as unknown as Record<string, THREE.IUniform>,
    vertexShader: SYNAPSE_VERTEX,
    fragmentShader: SYNAPSE_FRAGMENT,
    transparent: true,
    depthWrite: false,
  });
  const synapses = new THREE.LineSegments(lineGeometry, lineMaterial);
  synapses.renderOrder = 1;
  group.add(synapses);
  disposables.push(lineGeometry, lineMaterial);

  // ── Signals: sparks riding the synapses, moved entirely on the GPU ──
  const signalCount = Math.min(MAX_SIGNALS, Math.ceil(curves.length * 1.2));
  const sigStart = new Float32Array(signalCount * 3);
  const sigBow = new Float32Array(signalCount * 3);
  const sigEnd = new Float32Array(signalCount * 3);
  const sigColour = new Float32Array(signalCount * 3);
  const sigSpeed = new Float32Array(signalCount);
  const sigPhase = new Float32Array(signalCount);
  const sigBirth = new Float32Array(signalCount);
  for (let i = 0; i < signalCount; i += 1) {
    const seed = hashId(`signal:${i}`);
    const curve = curves[seed % curves.length]!;
    const reverse = (seed >> 8) & 1;
    (reverse ? curve.to : curve.from).toArray(sigStart, i * 3);
    curve.bow.toArray(sigBow, i * 3);
    (reverse ? curve.from : curve.to).toArray(sigEnd, i * 3);
    colourOf(graph.nodes[reverse ? curve.b : curve.a]!.kind).toArray(sigColour, i * 3);
    sigSpeed[i] = 0.35 + ((seed >> 12) % 1000) / 1000;
    sigPhase[i] = ((seed >> 4) % 1000) / 1000;
    sigBirth[i] = Math.max(births[curve.a]!, births[curve.b]!);
  }
  const signalGeometry = new THREE.BufferGeometry();
  signalGeometry.setAttribute('position', new THREE.BufferAttribute(sigStart, 3));
  signalGeometry.setAttribute('aP1', new THREE.BufferAttribute(sigBow, 3));
  signalGeometry.setAttribute('aP2', new THREE.BufferAttribute(sigEnd, 3));
  signalGeometry.setAttribute('aColor', new THREE.BufferAttribute(sigColour, 3));
  signalGeometry.setAttribute('aSpeed', new THREE.BufferAttribute(sigSpeed, 1));
  signalGeometry.setAttribute('aPhase', new THREE.BufferAttribute(sigPhase, 1));
  signalGeometry.setAttribute('aBirth', new THREE.BufferAttribute(sigBirth, 1));
  // The signals' bounds are the whole brain, not their start points.
  signalGeometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), BRAIN_RADII.x * 1.3);
  const signalMaterial = new THREE.ShaderMaterial({
    uniforms: uniforms as unknown as Record<string, THREE.IUniform>,
    vertexShader: SIGNAL_VERTEX,
    fragmentShader: SIGNAL_FRAGMENT,
    transparent: true,
    depthWrite: false,
  });
  const signals = new THREE.Points(signalGeometry, signalMaterial);
  signals.renderOrder = 3;
  group.add(signals);
  disposables.push(signalGeometry, signalMaterial);

  // ── Cortex: the outline, two hemispheres and a fissure between them ──
  const cortexPositions = new Float32Array(CORTEX_POINTS * 3);
  let written = 0;
  for (let i = 0; written < CORTEX_POINTS && i < CORTEX_POINTS * 3; i += 1) {
    const seed = hashId(`cortex:${i}`);
    const theta = ((seed % 10000) / 10000) * Math.PI * 2;
    const phi = Math.acos((((seed >>> 13) % 10000) / 10000) * 2 - 1);
    const nx = Math.sin(phi) * Math.cos(theta);
    const ny = Math.sin(phi) * Math.sin(theta);
    const nz = Math.cos(phi);
    // The longitudinal fissure: nothing along the top of the midline.
    if (Math.abs(nx) < 0.07 && ny > -0.2) continue;
    // Gyri: a slow ripple over the surface.
    const ripple = 1 + 0.045 * Math.sin(theta * 9 + phi * 4) * Math.sin(phi * 7);
    // Flatter underneath, as a brain is.
    const under = ny < 0 ? 0.82 : 1;
    cortexPositions.set(
      [nx * BRAIN_RADII.x * 1.12 * ripple, ny * BRAIN_RADII.y * 1.12 * ripple * under, nz * BRAIN_RADII.z * 1.12 * ripple],
      written * 3,
    );
    written += 1;
  }
  const cortexGeometry = new THREE.BufferGeometry();
  cortexGeometry.setAttribute('position', new THREE.BufferAttribute(cortexPositions.subarray(0, written * 3), 3));
  const cortexUniforms = {
    uPixelRatio: uniforms.uPixelRatio,
    uTime: uniforms.uTime,
    uColor: { value: palette.doc.clone().lerp(palette.fact, 0.3) },
    uOpacity: { value: palette.light ? 0.4 : 0.3 },
  };
  const cortexMaterial = new THREE.ShaderMaterial({
    uniforms: cortexUniforms,
    vertexShader: CORTEX_VERTEX,
    fragmentShader: CORTEX_FRAGMENT,
    transparent: true,
    depthWrite: false,
  });
  const cortex = new THREE.Points(cortexGeometry, cortexMaterial);
  group.add(cortex);
  disposables.push(cortexGeometry, cortexMaterial);

  const blending = (light: boolean) => (light ? THREE.NormalBlending : THREE.AdditiveBlending);
  const applyBlending = (light: boolean) => {
    for (const material of [somaMaterial, lineMaterial, signalMaterial, cortexMaterial]) {
      material.blending = blending(light);
      material.needsUpdate = true;
    }
  };
  applyBlending(palette.light);

  const markEdges = (index: number, attribute: THREE.BufferAttribute, value: number) => {
    const array = attribute.array as Float32Array;
    for (const e of edgesOf[index] ?? []) array.fill(value, e * vertsPerEdge, (e + 1) * vertsPerEdge);
  };

  let focused = -1;

  return {
    group,
    positions,
    neighbours,

    birth(indices, at) {
      for (const i of indices) {
        births[i] = at;
        for (const e of edgesOf[i] ?? []) lineBirth.fill(at, e * vertsPerEdge, (e + 1) * vertsPerEdge);
      }
      somaBirth.needsUpdate = true;
      synapseBirth.needsUpdate = true;
    },

    fire(indices, at) {
      for (const i of indices) {
        if (i < 0 || i >= count) continue;
        fires[i] = at;
        markEdges(i, synapseFire, at);
      }
      somaFire.needsUpdate = true;
      synapseFire.needsUpdate = true;
    },

    focus(index) {
      if (index === focused) return;
      if (focused >= 0) {
        highlights[focused] = 0;
        for (const n of neighbours[focused] ?? []) highlights[n] = 0;
        markEdges(focused, synapseHighlight, 0);
      }
      focused = index;
      if (index >= 0) {
        highlights[index] = 1;
        for (const n of neighbours[index] ?? []) highlights[n] = 0.6;
        markEdges(index, synapseHighlight, 1);
      }
      uniforms.uFocusOn.value = index >= 0 ? 1 : 0;
      somaHighlight.needsUpdate = true;
      synapseHighlight.needsUpdate = true;
    },

    recolour(next) {
      graph.nodes.forEach((node, i) => next[node.kind].toArray(colours, i * 3));
      (somaGeometry.getAttribute('aColor') as THREE.BufferAttribute).needsUpdate = true;
      curves.forEach((curve, e) => {
        const start = next[graph.nodes[curve.a]!.kind];
        const end = next[graph.nodes[curve.b]!.kind];
        for (let v = 0; v < vertsPerEdge; v += 1) {
          colourA.copy(start).lerp(end, lineT[e * vertsPerEdge + v]!).toArray(lineColours, (e * vertsPerEdge + v) * 3);
        }
      });
      (lineGeometry.getAttribute('aColor') as THREE.BufferAttribute).needsUpdate = true;
      for (let i = 0; i < signalCount; i += 1) {
        const curve = curves[hashId(`signal:${i}`) % curves.length]!;
        const reverse = (hashId(`signal:${i}`) >> 8) & 1;
        next[graph.nodes[reverse ? curve.b : curve.a]!.kind].toArray(sigColour, i * 3);
      }
      (signalGeometry.getAttribute('aColor') as THREE.BufferAttribute).needsUpdate = true;
      cortexUniforms.uColor.value.copy(next.doc).lerp(next.fact, 0.3);
      cortexUniforms.uOpacity.value = next.light ? 0.4 : 0.3;
      applyBlending(next.light);
    },

    dispose() {
      for (const item of disposables) item.dispose();
    },
  };
}
