import * as THREE from 'three';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';

/**
 * How a scene draws over the page instead of on a ground of its own — the
 * orb's and the brain's `transparent` mode, shared so the two cannot drift.
 *
 * On a dark theme the bloom pass throws away alpha, so the last pass rebuilds
 * it as light: faint glow covers nothing and only adds (premultiplied colour
 * above its alpha composites additively), the faintest haze is dropped, and
 * only bright light takes coverage — given coverage, the bloom's blocky haze
 * shaded whatever was behind it and drew the canvas as a box. On a light
 * theme bloom is off and the meshes blend normally, so the canvas is simply
 * cleared to nothing and keeps its own alpha.
 */
export function lightPass(): ShaderPass {
  return new ShaderPass({
    uniforms: { tDiffuse: { value: null } },
    vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader:
      'uniform sampler2D tDiffuse; varying vec2 vUv; void main() { vec4 c = texture2D(tDiffuse, vUv); float m = max(max(c.r, c.g), c.b); float keep = smoothstep(0.07, 0.2, m); float a = clamp((m - 0.35) / 0.65, 0.0, 1.0); gl_FragColor = vec4(c.rgb * keep, a); }',
  });
}

/** Paints the ground, or — transparent — clears to nothing and picks the right pass for the theme. */
export function applyGround(
  scene: THREE.Scene,
  renderer: THREE.WebGLRenderer,
  pass: ShaderPass | null,
  ground: THREE.Color,
  light: boolean,
): void {
  if (!pass) {
    scene.background = ground;
    renderer.setClearColor(0x000000, 1);
    return;
  }
  scene.background = null;
  renderer.setClearColor(0x000000, 0);
  pass.enabled = !light;
}
