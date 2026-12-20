/* Nova's voice in the browser — the synthesiser (docs/nova-voice.md, In the browser).
 *
 * A classic worker, because sherpa-onnx's runtime is an Emscripten script
 * loaded with importScripts. The engine is the one in /sherpa/tts/ (fetched by
 * scripts/fetch-sherpa-web.mjs); its demo model is never loaded —
 * `getPreloadedPackage` hands the loader an empty package — and the model the
 * page downloaded is written into the in-memory file system instead.
 *
 * Two kinds of voice: Supertonic (text in, its own frontend, English and
 * Hindi) and Piper (phonemes in, from phonemize-worker.js — sherpa-onnx 2.0
 * no longer carries espeak-ng).
 *
 * Messages in:  {type:'load', kind:'supertonic'|'piper', files:[{name, buffer}], model?}
 *               {type:'speak', id, text, lang, sid, steps, speed}   — Supertonic
 *               {type:'speak', id, phonemes, sid, speed}            — Piper
 * Messages out: {type:'ready', sampleRate} · {type:'audio', id, samples, sampleRate, ms}
 *               {type:'error', id?, message}
 */
'use strict';

const BASE = '/sherpa/tts/';
const DIR = '/voice';

let resolveRuntime;
const runtime = new Promise((resolve) => (resolveRuntime = resolve));

self.Module = {
  locateFile: (path) => BASE + path,
  // The bundle's own model is not wanted: an empty package makes every file
  // it lists an empty file, and nothing is downloaded.
  getPreloadedPackage: () => new ArrayBuffer(0),
  onRuntimeInitialized: () => resolveRuntime(),
  print: () => {},
  printErr: (line) => console.debug('[tts]', line),
};
importScripts(BASE + 'sherpa-onnx-wasm-main-tts.js', BASE + 'sherpa-onnx-tts.js');

let tts = null;

function fail(message, id) {
  self.postMessage({ type: 'error', id, message: String(message) });
}

let kind = null;

function supertonicConfig(at) {
  return {
    offlineTtsSupertonicModelConfig: {
      durationPredictor: at('duration_predictor.int8.onnx'),
      textEncoder: at('text_encoder.int8.onnx'),
      vectorEstimator: at('vector_estimator.int8.onnx'),
      vocoder: at('vocoder.int8.onnx'),
      ttsJson: at('tts.json'),
      unicodeIndexer: at('unicode_indexer.bin'),
      voiceStyle: at('voice.bin'),
    },
  };
}

function piperConfig(at, model) {
  return {
    offlineTtsVitsModelConfig: {
      model: at(model),
      lexicon: '',
      tokens: at('tokens.txt'),
      dataDir: '',
      noiseScale: 0.667,
      noiseScaleW: 0.8,
      lengthScale: 1.0,
    },
  };
}

async function load(nextKind, files, model) {
  await runtime;
  const Module = self.Module;
  if (tts) {
    tts.free();
    tts = null;
  }
  Module.FS_createPath('/', DIR.slice(1), true, true);
  for (const file of files) {
    try {
      Module.FS_unlink(`${DIR}/${file.name}`);
    } catch {
      // Not there yet.
    }
    Module.FS_createDataFile(DIR, file.name, new Uint8Array(file.buffer), true, true, true);
  }
  const at = (name) => `${DIR}/${name}`;
  tts = new OfflineTts(
    {
      offlineTtsModelConfig: {
        ...(nextKind === 'piper' ? piperConfig(at, model) : supertonicConfig(at)),
        numThreads: 1,
        debug: 0,
        provider: 'cpu',
      },
      ruleFsts: '',
      ruleFars: '',
      maxNumSentences: 1,
    },
    Module,
  );
  // onnxruntime holds its own copy now; the file system's is dead weight in a
  // heap capped at 2 GB.
  for (const file of files) {
    try {
      Module.FS_unlink(`${DIR}/${file.name}`);
    } catch {
      // Already gone.
    }
  }
  kind = nextKind;
  self.postMessage({ type: 'ready', sampleRate: tts.sampleRate });
}

function speak({ id, text, phonemes, lang, sid, steps, speed }) {
  if (!tts) return fail('The voice is not loaded', id);
  const started = performance.now();
  const audio =
    kind === 'piper'
      ? tts.generateWithConfig('', { phonemeCodepoints: phonemes, sid: sid ?? 0, speed: speed ?? 1 })
      : tts.generateWithConfig(text, {
          sid: sid ?? 0,
          speed: speed ?? 1,
          numSteps: steps ?? 4,
          extra: { lang: lang || 'en' },
        });
  const ms = performance.now() - started;
  self.postMessage({ type: 'audio', id, samples: audio.samples, sampleRate: audio.sampleRate, ms }, [audio.samples.buffer]);
}

self.onmessage = (event) => {
  const message = event.data;
  try {
    if (message.type === 'load') {
      load(message.kind || 'supertonic', message.files, message.model).catch((error) => fail(error && error.message ? error.message : error));
    } else if (message.type === 'speak') {
      speak(message);
    }
  } catch (error) {
    fail(error && error.message ? error.message : error, message.id);
  }
};
