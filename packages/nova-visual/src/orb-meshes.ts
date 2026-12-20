import * as THREE from 'three';
import { BRAIN_RADII, hashId, type BrainGraph } from '@homelab/shared';
import { SOMA_FRAGMENT, SOMA_VERTEX, SYNAPSE_FRAGMENT, SYNAPSE_VERTEX } from './brain-meshes.js';
import type { OrbColours } from './orb-theme.js';

/**
 * The orb, rebuilt as a JARVIS-style hologram of Nova's actual memory.
 *
 * It used to be random: a spiky core and two particle globes whose every
 * point came from `Math.random()` — a readout that read nothing. Now the
 * vocabulary is the film interfaces' (Perception, Cantina, Territory):
 * monochrome light, a fresnel globe with a latitude grid and a scan band,
 * and concentric rings in different planes turning at different speeds.
 * **Every element encodes something real:**
 *
 * - the **globe's neurons** are the tools and documentation pages, each
 *   placed on the surface in the direction of its lobe in the brain view,
 *   with synapses drawn as arcs over the surface;
 * - the **core** is her memories — the facts she was told — with dendrites
 *   reaching out to the neurons they relate to;
 * - the **segment ring** has one arc per tool category, its length the
 *   number of tools in it;
 * - the **tick ring** has one tick per documentation page;
 * - the **sweep ring** turns with Nova's state, the **waveform ring** with
 *   the microphone.
 *
 * The shell itself is decoration, and the one part that is: a smoky core,
 * three noise-rippled ribbons, a rim and a halo, lit as a crescent from the
 * upper right. All six share one sphere geometry.
 *
 * About fifteen draw calls; everything that moves is a uniform or a group's
 * rotation, so nothing walks a buffer per frame. The ribbons are the fill-rate
 * cost — on a slow phone, drop the third before anything else.
 */

export interface OrbUniforms {
  uTime: { value: number };
  uPixelRatio: { value: number };
  uFocusOn: { value: number };
  uLevel: { value: number };
  /** 0..1, how busy Nova is — brightens the scan band and the sweeps. */
  uActivity: { value: number };
}

export interface OrbRing {
  /** The spinning part; its parent carries the ring's tilt. */
  object: THREE.Object3D;
  /** Radians per second at idle; scaled up by activity for the sweep. */
  spin: number;
  /** Whether this ring speeds up when Nova is busy. */
  busy: boolean;
}

export interface OrbMeshes {
  group: THREE.Group;
  /** The globe and its neurons; drifts on its own axis. */
  globe: THREE.Group;
  rings: OrbRing[];
  /** The neuron points — their world matrix is what places `positions` on screen. */
  neurons: THREE.Points;
  /** Each neuron's position in `neurons`' own space, by graph index. */
  positions: Float32Array;
  /** Each neuron's neighbours by index, strongest first. */
  neighbours: number[][];
  fire(ids: readonly string[], at: number): void;
  /** Light one neuron and its connections and dim the rest; -1 clears it. */
  focus(index: number): void;
  dispose(): void;
}

const R = 2;
const CORE = 0.8;

// ── Shaders ────────────────────────────────────────────────────────────────

// The shell is five layers on one sphere geometry: a smoky core, three
// noise-rippled ribbons, a rim and a back-face halo. Light falls from the
// upper right in *world* space (`vDir`), so the crescent stays put while the
// globe turns under it. Energy is Nova's activity and the microphone's level.

const NOISE = /* glsl */ `
  vec4 permute(vec4 x) { return mod(((x * 34.0) + 1.0) * x, 289.0); }
  vec4 taylorInvSqrt(vec4 r) { return 1.79284291400159 - 0.85373472095314 * r; }
  float snoise(vec3 v) {
    const vec2 C = vec2(1.0 / 6.0, 1.0 / 3.0);
    const vec4 D = vec4(0.0, 0.5, 1.0, 2.0);
    vec3 i = floor(v + dot(v, C.yyy));
    vec3 x0 = v - i + dot(i, C.xxx);
    vec3 g = step(x0.yzx, x0.xyz);
    vec3 l = 1.0 - g;
    vec3 i1 = min(g.xyz, l.zxy);
    vec3 i2 = max(g.xyz, l.zxy);
    vec3 x1 = x0 - i1 + C.xxx;
    vec3 x2 = x0 - i2 + 2.0 * C.xxx;
    vec3 x3 = x0 - 1.0 + 3.0 * C.xxx;
    i = mod(i, 289.0);
    vec4 p = permute(permute(permute(i.z + vec4(0.0, i1.z, i2.z, 1.0)) + i.y + vec4(0.0, i1.y, i2.y, 1.0)) + i.x + vec4(0.0, i1.x, i2.x, 1.0));
    vec3 ns = (1.0 / 7.0) * D.wyz - D.xzx;
    vec4 j = p - 49.0 * floor(p * ns.z * ns.z);
    vec4 x_ = floor(j * ns.z);
    vec4 y_ = floor(j - 7.0 * x_);
    vec4 x = x_ * ns.x + ns.yyyy;
    vec4 y = y_ * ns.x + ns.yyyy;
    vec4 h = 1.0 - abs(x) - abs(y);
    vec4 b0 = vec4(x.xy, y.xy);
    vec4 b1 = vec4(x.zw, y.zw);
    vec4 s0 = floor(b0) * 2.0 + 1.0;
    vec4 s1 = floor(b1) * 2.0 + 1.0;
    vec4 sh = -step(h, vec4(0.0));
    vec4 a0 = b0.xzyw + s0.xzyw * sh.xxyy;
    vec4 a1 = b1.xzyw + s1.xzyw * sh.zzww;
    vec3 p0 = vec3(a0.xy, h.x);
    vec3 p1 = vec3(a0.zw, h.y);
    vec3 p2 = vec3(a1.xy, h.z);
    vec3 p3 = vec3(a1.zw, h.w);
    vec4 norm = taylorInvSqrt(vec4(dot(p0, p0), dot(p1, p1), dot(p2, p2), dot(p3, p3)));
    p0 *= norm.x; p1 *= norm.y; p2 *= norm.z; p3 *= norm.w;
    vec4 m = max(0.6 - vec4(dot(x0, x0), dot(x1, x1), dot(x2, x2), dot(x3, x3)), 0.0);
    m = m * m;
    return 42.0 * dot(m * m, vec4(dot(p0, x0), dot(p1, x1), dot(p2, x2), dot(p3, x3)));
  }
`;

const ENERGY = /* glsl */ `
  uniform float uActivity;
  uniform float uLevel;
  uniform float uGain;
  float energy() { return 1.0 + uActivity * 0.45 + uLevel * 0.35; }
`;

/** Plain sphere: unit position, view-space normal, world-space direction from the centre. */
const SHELL_VERTEX = /* glsl */ `
  varying vec3 vNormal;
  varying vec3 vView;
  varying vec3 vPos;
  varying vec3 vDir;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vNormal = normalize(normalMatrix * normal);
    vView = normalize(-mv.xyz);
    vPos = normalize(position);
    vDir = normalize((modelMatrix * vec4(position, 1.0)).xyz - modelMatrix[3].xyz);
    gl_Position = projectionMatrix * mv;
  }
`;

const CORE_FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform float uAlpha;
  uniform vec3 uGround;
  uniform vec3 uDeep;
  uniform vec3 uRim;
  varying vec3 vNormal;
  varying vec3 vView;
  varying vec3 vPos;
  varying vec3 vDir;
  ${NOISE}
  ${ENERGY}
  void main() {
    float fresnel = pow(1.0 - max(dot(vNormal, vView), 0.0), 2.4);
    float smoke = smoothstep(-0.2, 0.8, snoise(vPos * 1.9 + vec3(uTime * 0.14, -uTime * 0.1, 0.0)));
    float lit = smoothstep(-0.8, 1.0, vDir.x * 0.75 - vDir.y * 0.35);
    vec3 col = mix(uGround, uDeep, smoke * 0.45 + fresnel * 0.5);
    col += uRim * pow(fresnel, 3.0) * (0.4 + 0.6 * lit) * energy();
    gl_FragColor = vec4(col, uAlpha);
  }
`;

const RIBBON_VERTEX = /* glsl */ `
  uniform float uTime;
  uniform float uSpeed;
  uniform float uFreq;
  uniform float uAmp;
  uniform float uSeed;
  varying vec3 vNormal;
  varying vec3 vView;
  varying vec3 vPos;
  varying vec3 vDir;
  varying float vDisp;
  ${NOISE}
  ${ENERGY}
  void main() {
    vec3 unit = normalize(position);
    float t = (uTime * (0.85 + energy() * 0.35) + uSeed) * uSpeed;
    float n1 = snoise(unit * uFreq + vec3(t, t * 0.6, -t * 0.4));
    float n2 = snoise(unit * (uFreq * 1.8) - vec3(0.0, t * 1.1, t * 0.7));
    vDisp = n1;
    vec3 moved = position + normal * (n1 * 0.65 + n2 * 0.35) * uAmp * energy();
    vec4 mv = modelViewMatrix * vec4(moved, 1.0);
    vNormal = normalize(normalMatrix * normal);
    vView = normalize(-mv.xyz);
    vPos = unit;
    vDir = normalize((modelMatrix * vec4(moved, 1.0)).xyz - modelMatrix[3].xyz);
    gl_Position = projectionMatrix * mv;
  }
`;

const RIBBON_FRAGMENT = /* glsl */ `
  uniform float uWidth;
  uniform float uLit;
  uniform vec3 uColor;
  uniform vec3 uHot;
  uniform vec3 uTint;
  varying vec3 vNormal;
  varying vec3 vView;
  varying vec3 vPos;
  varying vec3 vDir;
  varying float vDisp;
  ${ENERGY}
  void main() {
    float fresnel = pow(1.0 - abs(dot(vNormal, vView)), 1.7);
    float wave = vPos.y * 1.35 + vPos.x * 0.55 + vDisp * 0.55;
    float band = abs(wave);
    float core = exp(-pow(band / (uWidth * 0.28), 2.0));
    float veil = exp(-pow(band / uWidth, 2.0));
    float striations = pow(sin((wave + vDisp * 0.3) * 28.0) * 0.5 + 0.5, 3.0);
    float crescent = mix(0.28, 1.35, smoothstep(-0.75, 0.85, vDir.x * 0.85 - vDir.y * 0.25 + 0.25) * uLit);
    float tint = smoothstep(-0.2, 0.6, -vDir.y + vDisp * 0.5) * veil;

    vec3 color = mix(uColor * veil * 1.25, uTint, tint * 0.52);
    color += uHot * (core * 1.15 + striations * veil * 0.45) * crescent;
    color += uHot * pow(fresnel, 2.5) * veil * crescent * 0.9;
    float alpha = clamp((veil * 0.65 + core * 0.85) * (0.35 + 0.75 * fresnel) * crescent * energy() * uGain, 0.0, 1.0);
    gl_FragColor = vec4(color, alpha);
  }
`;

const RIM_FRAGMENT = /* glsl */ `
  uniform vec3 uDeep;
  uniform vec3 uHot;
  uniform vec3 uTint;
  varying vec3 vNormal;
  varying vec3 vView;
  varying vec3 vDir;
  ${ENERGY}
  void main() {
    float facing = 1.0 - max(dot(vNormal, vView), 0.0);
    float lit = smoothstep(-0.9, 0.9, vDir.x * 0.8 + vDir.y * 0.15 + 0.3);
    vec3 col = mix(mix(uDeep, uHot, lit), uTint, smoothstep(0.3, 0.95, vDir.y) * 0.35);
    float light = (pow(facing, 3.6) * (0.25 + 1.15 * lit) + pow(facing, 5.0) * 0.45) * energy() * uGain;
    gl_FragColor = vec4(col, clamp(light, 0.0, 1.0));
  }
`;

const HALO_FRAGMENT = /* glsl */ `
  uniform vec3 uDeep;
  uniform vec3 uHot;
  varying vec3 vNormal;
  varying vec3 vView;
  varying vec3 vDir;
  ${ENERGY}
  void main() {
    // Drawn from the back faces, whose normals point away: abs() makes it a
    // soft ring that peaks between the silhouette and the centre.
    float facing = abs(dot(vNormal, vView));
    float lit = smoothstep(-0.5, 1.0, vDir.x * 0.8 - vDir.y * 0.2);
    float alpha = pow(1.0 - facing, 2.2) * pow(facing, 2.5) * (0.25 + 0.55 * lit) * energy() * uGain;
    gl_FragColor = vec4(mix(uDeep, uHot, lit), clamp(alpha * 2.0, 0.0, 1.0));
  }
`;

const LINE_VERTEX = /* glsl */ `
  attribute float aAlpha;
  varying float vAlpha;
  void main() {
    vAlpha = aAlpha;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const LINE_FRAGMENT = /* glsl */ `
  uniform vec3 uColor;
  uniform float uOpacity;
  varying float vAlpha;
  void main() {
    gl_FragColor = vec4(uColor, vAlpha * uOpacity);
  }
`;

/** The waveform ring: its radius breathes with the microphone, on the GPU. */
const WAVE_VERTEX = /* glsl */ `
  uniform float uTime;
  uniform float uLevel;
  attribute float aAngle;
  varying float vAlpha;
  void main() {
    float wobble = sin(aAngle * 9.0 + uTime * 5.0) * 0.55 + sin(aAngle * 23.0 - uTime * 7.0) * 0.45;
    float r = ${(3.45).toFixed(2)} + uLevel * 0.35 * wobble;
    vec3 p = vec3(cos(aAngle) * r, sin(aAngle) * r, 0.0);
    vAlpha = 0.12 + uLevel * 0.9;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
  }
`;

// ── Building ───────────────────────────────────────────────────────────────

export function buildOrb(
  palette: OrbColours,
  graph: BrainGraph | null,
  uniforms: OrbUniforms,
  light: boolean,
): OrbMeshes {
  const group = new THREE.Group();
  const globe = new THREE.Group();
  group.add(globe);
  const disposables: { dispose(): void }[] = [];
  const bright = new THREE.Color(palette.bright);
  const primary = new THREE.Color(palette.primary);
  const dark = new THREE.Color(palette.dark);
  const white = new THREE.Color(0xffffff);
  const kindColour = {
    fact: new THREE.Color(palette.fact).lerp(white, 0.35),
    tool: new THREE.Color(palette.tool),
    doc: new THREE.Color(palette.doc),
  };
  const blending = light ? THREE.NormalBlending : THREE.AdditiveBlending;
  const shared = uniforms as unknown as Record<string, THREE.IUniform>;
  // A fresh build has nothing focused; the caller re-applies a selection.
  uniforms.uFocusOn.value = 0;

  const track = <T extends { dispose(): void }>(item: T): T => {
    disposables.push(item);
    return item;
  };

  // ── The shell: core, ribbons, rim, halo — five meshes, one geometry ──
  const sphere = track(new THREE.SphereGeometry(R, 72, 48));
  const ground = new THREE.Color(palette.ground);
  // On a light ground every colour that reads as depth on a dark one reads as
  // dirt or shadow: the second hue in the ribbons mixed with the accent into
  // brown, and the halo landed on the page as a grey ring. So a light orb
  // keeps to its own accent and a glassy, lighter inside, and its halo is a
  // white glow — a highlight, never a shadow.
  const tint = light ? primary.clone().lerp(white, 0.35) : new THREE.Color(palette.doc);
  // The scene's bloom pass already glows an additive layer on a dark ground;
  // at full strength the ribbons burn to white under it.
  // A light orb is a watercolour, not a lamp: half the strength, so nothing on
  // a paper ground is harsher than the text around it.
  const energy = { uTime: uniforms.uTime, uActivity: uniforms.uActivity, uLevel: uniforms.uLevel, uGain: { value: light ? 0.5 : 0.22 } };
  /** The accent, softened toward the ground — every light-theme colour starts here. */
  const soft = (amount: number) => primary.clone().lerp(ground, amount);
  const layer = (
    material: { vertexShader: string; fragmentShader: string; uniforms: Record<string, THREE.IUniform> },
    scale: number,
    order: number,
    side: THREE.Side = THREE.FrontSide,
    rotation: [number, number, number] = [0, 0, 0],
  ) => {
    const mesh = new THREE.Mesh(
      sphere,
      track(new THREE.ShaderMaterial({ ...material, transparent: true, depthWrite: false, blending, side })),
    );
    mesh.scale.setScalar(scale);
    mesh.rotation.set(...rotation);
    mesh.renderOrder = order;
    globe.add(mesh);
  };

  // The core is drawn with normal blending even on a dark ground: it is a body,
  // not light. It writes no depth, so the memories inside it still show.
  {
    const mesh = new THREE.Mesh(
      sphere,
      track(
        new THREE.ShaderMaterial({
          uniforms: {
            ...energy,
            uAlpha: { value: light ? 0.5 : 0.9 },
            uGround: { value: ground.clone() },
            uDeep: { value: light ? ground.clone().lerp(white, 0.45).lerp(primary, 0.1) : ground.clone().lerp(dark, 0.55) },
            uRim: { value: primary.clone() },
          },
          vertexShader: SHELL_VERTEX,
          fragmentShader: CORE_FRAGMENT,
          transparent: true,
          depthWrite: false,
        }),
      ),
    );
    mesh.scale.setScalar(0.97);
    mesh.renderOrder = -2;
    globe.add(mesh);
  }

  const ribbons: [number, number, number, number, number, number, THREE.Color, THREE.Color, THREE.Color, [number, number, number]][] = [
    // scale, speed, freq, amp, width, lit, colour, hot, tint, tilt
    // On a light ground: tints of the accent, and highlights in the accent
    // rather than white — white streaks on paper were the harshest thing on it.
    [1.0, 0.32, 1.65, 0.11, 0.22, 1.35, light ? soft(0.3) : primary, light ? primary : bright, tint, [0.32, 0.18, -0.58]],
    [1.01, -0.26, 2.1, 0.096, 0.18, 1.15, light ? soft(0.45) : primary.clone().lerp(bright, 0.3), light ? soft(0.15) : white, tint, [-0.42, 0.45, -0.85]],
    [0.99, 0.2, 1.4, 0.076, 0.32, 0.55, light ? soft(0.6) : dark.clone().lerp(primary, 0.5), light ? soft(0.3) : primary.clone().lerp(bright, 0.5), tint, [0.75, -0.35, 0.4]],
  ];
  ribbons.forEach(([scale, speed, freq, amp, width, lit, colour, hot, tintColour, tilt], i) =>
    layer(
      {
        uniforms: {
          ...energy,
          uSpeed: { value: speed },
          uFreq: { value: freq },
          uAmp: { value: amp },
          uSeed: { value: i * 12 },
          uWidth: { value: width },
          uLit: { value: lit },
          uColor: { value: colour },
          uHot: { value: hot },
          uTint: { value: tintColour },
        },
        vertexShader: RIBBON_VERTEX,
        fragmentShader: RIBBON_FRAGMENT,
      },
      scale,
      -1,
      THREE.DoubleSide,
      tilt,
    ),
  );

  layer(
    {
      uniforms: { ...energy, uDeep: { value: light ? soft(0.25) : primary }, uHot: { value: light ? primary : bright }, uTint: { value: tint } },
      vertexShader: SHELL_VERTEX,
      fragmentShader: RIM_FRAGMENT,
    },
    1.03,
    1,
  );
  layer(
    {
      uniforms: {
        ...energy,
        uDeep: { value: light ? white.clone() : dark.clone().lerp(primary, 0.4) },
        uHot: { value: light ? white.clone() : bright },
      },
      vertexShader: SHELL_VERTEX,
      fragmentShader: HALO_FRAGMENT,
    },
    1.25,
    0,
    THREE.BackSide,
  );

  // ── Neurons: structure on the surface, memories in the core ──
  const nodes = graph?.nodes ?? [];
  const count = nodes.length;
  const positions = new Float32Array(count * 3);
  const colours = new Float32Array(count * 3);
  const sizes = new Float32Array(count);
  const births = new Float32Array(count).fill(-1000);
  const fires = new Float32Array(count).fill(-1000);
  const highlights = new Float32Array(count);
  const direction = new THREE.Vector3();

  nodes.forEach((node, i) => {
    const jitter = (hashId(node.id) % 1000) / 1000;
    direction.set(node.x / BRAIN_RADII.x, node.y / BRAIN_RADII.y, node.z / BRAIN_RADII.z);
    if (direction.lengthSq() < 1e-6) direction.set(0, 1, 0);
    direction.normalize();
    if (node.kind === 'fact') {
      // A memory sits in the core, in the direction it leans in the brain.
      direction.multiplyScalar(0.25 + jitter * (CORE - 0.25));
      sizes[i] = 0.34;
      kindColour.fact.toArray(colours, i * 3);
    } else {
      direction.multiplyScalar(R + 0.02 + jitter * 0.1);
      sizes[i] = node.kind === 'tool' ? 0.2 : 0.14;
      kindColour[node.kind].toArray(colours, i * 3);
    }
    direction.toArray(positions, i * 3);
  });

  const neuronGeometry = track(new THREE.BufferGeometry());
  neuronGeometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  neuronGeometry.setAttribute('aColor', new THREE.BufferAttribute(colours, 3));
  neuronGeometry.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
  neuronGeometry.setAttribute('aBirth', new THREE.BufferAttribute(births, 1));
  const neuronFire = new THREE.BufferAttribute(fires, 1);
  neuronGeometry.setAttribute('aFire', neuronFire);
  const neuronHighlight = new THREE.BufferAttribute(highlights, 1);
  neuronGeometry.setAttribute('aHighlight', neuronHighlight);
  const neurons = new THREE.Points(
    neuronGeometry,
    track(
      new THREE.ShaderMaterial({
        uniforms: shared,
        vertexShader: SOMA_VERTEX,
        fragmentShader: SOMA_FRAGMENT,
        transparent: true,
        depthWrite: false,
        blending,
      }),
    ),
  );
  neurons.renderOrder = 3;
  globe.add(neurons);

  // ── Synapses: arcs over the surface, dendrites out of the core ──
  const SEG = 10;
  const edges = graph?.edges ?? [];
  const vertsPerEdge = SEG * 2;
  const linePos = new Float32Array(edges.length * vertsPerEdge * 3);
  const lineCol = new Float32Array(edges.length * vertsPerEdge * 3);
  const lineT = new Float32Array(edges.length * vertsPerEdge);
  const lineStrength = new Float32Array(edges.length * vertsPerEdge);
  const lineBirth = new Float32Array(edges.length * vertsPerEdge).fill(-1000);
  const lineFire = new Float32Array(edges.length * vertsPerEdge).fill(-1000);
  const lineHighlight = new Float32Array(edges.length * vertsPerEdge);
  const edgesOf: number[][] = nodes.map(() => []);
  const a3 = new THREE.Vector3();
  const b3 = new THREE.Vector3();
  const p3 = new THREE.Vector3();
  const qa = new THREE.Vector3();
  const qb = new THREE.Vector3();
  const ca = new THREE.Color();
  const cb = new THREE.Color();
  const cv = new THREE.Color();

  edges.forEach(([a, b, strength], e) => {
    edgesOf[a]?.push(e);
    edgesOf[b]?.push(e);
    a3.fromArray(positions, a * 3);
    b3.fromArray(positions, b * 3);
    const surface = nodes[a]!.kind !== 'fact' && nodes[b]!.kind !== 'fact';
    qa.copy(a3).normalize();
    qb.copy(b3).normalize();
    const angle = Math.max(qa.angleTo(qb), 1e-4);
    // A synapse fades from one neuron's colour to the other's.
    ca.fromArray(colours, a * 3);
    cb.fromArray(colours, b * 3);

    for (let s = 0; s < SEG; s += 1) {
      for (const [k, t] of [
        [0, s / SEG],
        [1, (s + 1) / SEG],
      ] as const) {
        if (surface) {
          // Great-circle slerp, lifted in the middle so the arc clears the shell.
          const wa = Math.sin((1 - t) * angle) / Math.sin(angle);
          const wb = Math.sin(t * angle) / Math.sin(angle);
          p3.copy(qa).multiplyScalar(wa).addScaledVector(qb, wb).normalize();
          p3.multiplyScalar(R + 0.03 + Math.sin(t * Math.PI) * Math.min(angle, 1.2) * 0.12);
        } else {
          p3.copy(a3).lerp(b3, t);
        }
        const v = e * vertsPerEdge + s * 2 + k;
        p3.toArray(linePos, v * 3);
        cv.copy(ca).lerp(cb, t).toArray(lineCol, v * 3);
        lineT[v] = t;
        lineStrength[v] = surface ? strength * 0.8 : strength;
      }
    }
  });

  const lineGeometry = track(new THREE.BufferGeometry());
  lineGeometry.setAttribute('position', new THREE.BufferAttribute(linePos, 3));
  lineGeometry.setAttribute('aColor', new THREE.BufferAttribute(lineCol, 3));
  lineGeometry.setAttribute('aT', new THREE.BufferAttribute(lineT, 1));
  lineGeometry.setAttribute('aStrength', new THREE.BufferAttribute(lineStrength, 1));
  lineGeometry.setAttribute('aBirth', new THREE.BufferAttribute(lineBirth, 1));
  const synapseFire = new THREE.BufferAttribute(lineFire, 1);
  lineGeometry.setAttribute('aFire', synapseFire);
  const synapseHighlight = new THREE.BufferAttribute(lineHighlight, 1);
  lineGeometry.setAttribute('aHighlight', synapseHighlight);

  const neighbours: number[][] = nodes.map(() => []);
  for (const [a, b] of [...edges].sort((x, y) => y[2] - x[2])) {
    neighbours[a]?.push(b);
    neighbours[b]?.push(a);
  }
  let focused = -1;
  const markEdges = (index: number, value: number) => {
    for (const e of edgesOf[index] ?? []) lineHighlight.fill(value, e * vertsPerEdge, (e + 1) * vertsPerEdge);
  };
  const synapses = new THREE.LineSegments(
    lineGeometry,
    track(
      new THREE.ShaderMaterial({
        uniforms: shared,
        vertexShader: SYNAPSE_VERTEX,
        fragmentShader: SYNAPSE_FRAGMENT,
        transparent: true,
        depthWrite: false,
        blending,
      }),
    ),
  );
  synapses.renderOrder = 2;
  globe.add(synapses);

  // ── The rings ──
  const rings: OrbRing[] = [];
  const lineMaterial = (color: THREE.Color, opacity: number) =>
    track(
      new THREE.ShaderMaterial({
        uniforms: { uColor: { value: color }, uOpacity: { value: opacity } },
        vertexShader: LINE_VERTEX,
        fragmentShader: LINE_FRAGMENT,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending,
      }),
    );

  /** A ring placed in its own plane: the parent tilts, the child spins. */
  const mountRing = (object: THREE.Object3D, tilt: [number, number, number], spin: number, busy = false) => {
    const holder = new THREE.Group();
    holder.rotation.set(...tilt);
    holder.add(object);
    group.add(holder);
    rings.push({ object, spin, busy });
  };

  // Tool categories: one arc each, length by how many tools it holds.
  const categories = new Map<string, number>();
  for (const node of nodes) if (node.kind === 'tool') categories.set(node.group, (categories.get(node.group) ?? 0) + 1);
  const segments = [...categories.entries()].sort((x, y) => y[1] - x[1]);
  {
    // One band per category, each in that category's own accent, all spun as
    // one ring by a shared holder.
    const dial = new THREE.Group();
    const total = segments.reduce((sum, [, n]) => sum + n, 0) || 1;
    const gap = 0.045;
    const usable = Math.PI * 2 - gap * Math.max(segments.length, 1);
    let start = 0;
    segments.forEach(([group, n]) => {
      const length = (n / total) * usable;
      const band = new BandBuilder();
      band.arc(2.55, 2.64, start, length, 0.95);
      dial.add(new THREE.Mesh(band.build(track), lineMaterial(new THREE.Color(palette.category(group)), 0.85)));
      start += length + gap;
    });
    // A hairline outside it, as the dials in the films have.
    const hairline = new BandBuilder();
    hairline.arc(2.7, 2.708, 0, Math.PI * 2, 0.35);
    dial.add(new THREE.Mesh(hairline.build(track), lineMaterial(bright, 0.85)));
    mountRing(dial, [-1.18, 0, 0.12], 0.12);
  }

  // Documentation pages: one tick each, a long one every ten, over 300°.
  {
    const docs = nodes.filter((node) => node.kind === 'doc').length;
    const ticks = new LineBuilder();
    const span = (Math.PI * 5) / 3;
    for (let i = 0; i < docs; i += 1) {
      const angle = (i / Math.max(docs - 1, 1)) * span;
      const long = i % 10 === 0;
      ticks.radial(angle, 2.84, long ? 3.0 : 2.92, long ? 0.9 : 0.5);
    }
    // The open 60° is where the dial's readout would be; cap its ends.
    ticks.arc(2.84, span + 0.08, Math.PI * 2 - span - 0.16, 0.25, 48);
    const lines = new THREE.LineSegments(ticks.build(track), lineMaterial(kindColour.doc, 0.9));
    mountRing(lines, [-1.18, 0, 0.12], -0.07);
  }

  // Activity: a hairline and three sweeping arcs — turns with Nova's state.
  {
    const band = new BandBuilder();
    band.arc(3.2, 3.206, 0, Math.PI * 2, 0.22);
    band.arc(3.17, 3.235, 0.2, 0.95, 0.9);
    band.arc(3.17, 3.235, 2.4, 0.35, 0.7);
    band.arc(3.17, 3.235, 4.1, 0.14, 0.8);
    const mesh = new THREE.Mesh(band.build(track), lineMaterial(new THREE.Color(palette.activity), 0.9));
    mountRing(mesh, [0.42, 0.55, 0], 0.25, true);
  }

  // Voice: a loop in the view plane that breathes with the microphone.
  {
    const steps = 256;
    const angles = new Float32Array(steps * 2);
    const flat = new Float32Array(steps * 2 * 3);
    for (let i = 0; i < steps; i += 1) {
      angles[i * 2] = (i / steps) * Math.PI * 2;
      angles[i * 2 + 1] = ((i + 1) / steps) * Math.PI * 2;
    }
    const geometry = track(new THREE.BufferGeometry());
    geometry.setAttribute('position', new THREE.BufferAttribute(flat, 3));
    geometry.setAttribute('aAngle', new THREE.BufferAttribute(angles, 1));
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 4);
    const material = track(
      new THREE.ShaderMaterial({
        uniforms: {
          uTime: uniforms.uTime,
          uLevel: uniforms.uLevel,
          uColor: { value: bright },
          uOpacity: { value: 1 },
        },
        vertexShader: WAVE_VERTEX,
        fragmentShader: LINE_FRAGMENT,
        transparent: true,
        depthWrite: false,
        blending,
      }),
    );
    mountRing(new THREE.LineSegments(geometry, material), [0, 0, 0], 0);
  }

  // An outer dashed gimbal, standing upright, for depth.
  {
    const dashes = new LineBuilder();
    for (let i = 0; i < 90; i += 1) {
      const start = (i / 90) * Math.PI * 2;
      dashes.arc(3.75, start, 0.035, i % 15 === 0 ? 0.8 : 0.35, 2);
    }
    const lines = new THREE.LineSegments(dashes.build(track), lineMaterial(dark.clone().lerp(primary, 0.6), 1));
    mountRing(lines, [0.2, 1.25, 0], 0.04);
  }

  return {
    group,
    globe,
    rings,
    neurons,
    positions,
    neighbours,

    focus(index) {
      if (index === focused) return;
      if (focused >= 0) {
        highlights[focused] = 0;
        for (const n of neighbours[focused] ?? []) highlights[n] = 0;
        markEdges(focused, 0);
      }
      focused = index >= 0 && index < count ? index : -1;
      if (focused >= 0) {
        highlights[focused] = 1;
        for (const n of neighbours[focused] ?? []) highlights[n] = 0.6;
        markEdges(focused, 1);
      }
      uniforms.uFocusOn.value = focused >= 0 ? 1 : 0;
      neuronHighlight.needsUpdate = true;
      synapseHighlight.needsUpdate = true;
    },

    fire(ids, at) {
      const wanted = new Set(ids);
      nodes.forEach((node, i) => {
        if (!wanted.has(node.id)) return;
        fires[i] = at;
        for (const e of edgesOf[i] ?? []) lineFire.fill(at, e * vertsPerEdge, (e + 1) * vertsPerEdge);
      });
      neuronFire.needsUpdate = true;
      synapseFire.needsUpdate = true;
    },

    dispose() {
      for (const item of disposables) item.dispose();
    },
  };
}

/** Flat annular arcs as triangles, so a ring can have real thickness. */
class BandBuilder {
  private positions: number[] = [];
  private alphas: number[] = [];

  arc(inner: number, outer: number, start: number, length: number, alpha: number): void {
    const steps = Math.max(2, Math.ceil(length / 0.04));
    for (let i = 0; i < steps; i += 1) {
      const a0 = start + (i / steps) * length;
      const a1 = start + ((i + 1) / steps) * length;
      const p = (r: number, a: number) => [Math.cos(a) * r, Math.sin(a) * r, 0];
      this.positions.push(...p(inner, a0), ...p(outer, a0), ...p(outer, a1));
      this.positions.push(...p(inner, a0), ...p(outer, a1), ...p(inner, a1));
      for (let k = 0; k < 6; k += 1) this.alphas.push(alpha);
    }
  }

  build(track: <T extends { dispose(): void }>(item: T) => T): THREE.BufferGeometry {
    const geometry = track(new THREE.BufferGeometry());
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3));
    geometry.setAttribute('aAlpha', new THREE.Float32BufferAttribute(this.alphas, 1));
    return geometry;
  }
}

/** Line segments: radial ticks and thin arcs. */
class LineBuilder {
  private positions: number[] = [];
  private alphas: number[] = [];

  radial(angle: number, from: number, to: number, alpha: number): void {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    this.positions.push(c * from, s * from, 0, c * to, s * to, 0);
    this.alphas.push(alpha, alpha);
  }

  arc(radius: number, start: number, length: number, alpha: number, steps: number): void {
    for (let i = 0; i < steps; i += 1) {
      const a0 = start + (i / steps) * length;
      const a1 = start + ((i + 1) / steps) * length;
      this.positions.push(Math.cos(a0) * radius, Math.sin(a0) * radius, 0, Math.cos(a1) * radius, Math.sin(a1) * radius, 0);
      this.alphas.push(alpha, alpha);
    }
  }

  build(track: <T extends { dispose(): void }>(item: T) => T): THREE.BufferGeometry {
    const geometry = track(new THREE.BufferGeometry());
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3));
    geometry.setAttribute('aAlpha', new THREE.Float32BufferAttribute(this.alphas, 1));
    return geometry;
  }
}
