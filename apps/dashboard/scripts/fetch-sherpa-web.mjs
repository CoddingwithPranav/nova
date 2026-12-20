#!/usr/bin/env node
/**
 * Puts sherpa-onnx's WebAssembly runtime under `public/sherpa/`, for Nova's
 * voice in the browser (`docs/nova-voice.md`, In the browser).
 *
 * sherpa-onnx publishes its browser build only as demo bundles with one model
 * baked in, so this takes the engine out of two of them — the speech binary
 * (every TTS model type: Supertonic, and Piper with the espeak phonemizer
 * beside it) and the streaming recogniser — and leaves the baked-in model
 * behind. Not the VAD + offline build (the one
 * that runs Moonshine): it is threaded, its memory is a SharedArrayBuffer, and
 * that refuses to start in a page that is not cross-origin isolated — which
 * this dashboard is not, and cannot cheaply become (its previews are iframes).
 * The page hands the engine its own models, from the browser's storage.
 *
 * Both archives are pinned by SHA-256. The result is not committed
 * (`.gitignore`); this runs before `dev` and `build` and is a no-op once the
 * files are in place. Needs `tar` with bzip2.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const RELEASES = 'https://github.com/k2-fsa/sherpa-onnx/releases/download';

const BUNDLES = [
  {
    dir: 'tts',
    url: `${RELEASES}/v2.0.1/sherpa-onnx-wasm-simd-2.0.1-vits-piper-en_US-libritts_r-medium.tar.bz2`,
    sha256: 'dabcdcbde457756143a28e1b3d249dcee8899477774009fa53e9d01404bc4947',
    files: ['sherpa-onnx-wasm-main-tts.js', 'sherpa-onnx-wasm-main-tts.wasm', 'sherpa-onnx-tts.js'],
  },
  {
    // Piper's phonemizer: sherpa-onnx 2.0 dropped espeak-ng from the engine,
    // so Piper is handed phonemes. This one keeps its `.data` — it is the
    // espeak-ng dictionaries, 18 MB.
    dir: 'phonemize',
    url: `${RELEASES}/v2.0.1/sherpa-onnx-wasm-simd-2.0.1-vits-piper-en_US-libritts_r-medium.tar.bz2`,
    sha256: 'dabcdcbde457756143a28e1b3d249dcee8899477774009fa53e9d01404bc4947',
    files: ['piper-phonemize-wasm-main.js', 'piper-phonemize-wasm-main.wasm', 'piper-phonemize-wasm-main.data', 'piper-phonemize.js'],
  },
  {
    dir: 'asr',
    url: `${RELEASES}/v1.13.7/sherpa-onnx-wasm-simd-v1.13.7-en-asr-zipformer.tar.bz2`,
    sha256: '21559527d65f7674a45834870e4f51b0af14be27d4de1043aa6f576d9b426acc',
    files: ['sherpa-onnx-wasm-main-asr.js', 'sherpa-onnx-wasm-main-asr.wasm', 'sherpa-onnx-asr.js'],
  },
];

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'sherpa');
const cache = process.env.SHERPA_WEB_CACHE_DIR ?? join(homedir(), '.cache', 'homelab-sherpa-web');

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

async function archive(bundle) {
  const path = join(cache, `${bundle.sha256}.tar.bz2`);
  if (existsSync(path) && sha256(path) === bundle.sha256) return path;
  mkdirSync(cache, { recursive: true });
  console.log(`sherpa-web: downloading ${bundle.url.split('/').pop()}`);
  const response = await fetch(bundle.url);
  if (!response.ok) throw new Error(`sherpa-web: ${bundle.url} answered ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const got = createHash('sha256').update(bytes).digest('hex');
  if (got !== bundle.sha256) throw new Error(`sherpa-web: ${bundle.url} has SHA-256 ${got}, expected ${bundle.sha256}`);
  writeFileSync(`${path}.part`, bytes);
  renameSync(`${path}.part`, path);
  return path;
}

for (const bundle of BUNDLES) {
  const target = join(root, bundle.dir);
  const stamp = join(target, '.sha256');
  if (existsSync(stamp) && readFileSync(stamp, 'utf8').trim() === bundle.sha256 && bundle.files.every((name) => existsSync(join(target, name)))) {
    continue;
  }
  const path = await archive(bundle);
  const scratch = `${target}.tmp`;
  const unpacked = `${target}.unpacked`;
  for (const dir of [scratch, unpacked]) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
  }
  // Only the engine: the demo's `.data` (its baked-in model) stays in the archive.
  execFileSync('tar', ['-xjf', path, '-C', unpacked, '--wildcards', ...bundle.files.map((name) => `*/${name}`)]);
  // The bundle's own top-level directory, whatever it is called and whether or
  // not its paths start with `./` — never a nested demo (`piper-phonemize/`).
  const found = readdirSync(unpacked, { recursive: true, encoding: 'utf8' });
  for (const name of bundle.files) {
    const match = found
      .filter((entry) => entry.split('/').pop() === name)
      .sort((a, b) => a.split('/').length - b.split('/').length)[0];
    if (!match) throw new Error(`sherpa-web: ${name} is missing from ${bundle.url}`);
    copyFileSync(join(unpacked, match), join(scratch, name));
  }
  rmSync(unpacked, { recursive: true, force: true });
  writeFileSync(join(scratch, '.sha256'), `${bundle.sha256}\n`);
  rmSync(target, { recursive: true, force: true });
  renameSync(scratch, target);
  console.log(`sherpa-web: ${bundle.dir} ready`);
}
