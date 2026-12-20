/* Nova's voice in the browser — the ears (docs/nova-voice.md, In the browser).
 *
 * A streaming zipformer, as on the phone: words arrive as they are said, and
 * the recogniser's own endpoint rules decide when an utterance is over — no
 * separate voice detector. The engine is /sherpa/asr/ (the streaming build,
 * which unlike sherpa's VAD + offline build needs no cross-origin isolation:
 * it uses no shared memory); its demo model is left out, see tts-worker.js.
 *
 * Messages in:  {type:'load', files:[{name, buffer}], endSilence}
 *               {type:'audio', samples}        — Float32Array, 16 kHz mono
 *               {type:'transcribe', id, samples} — one clip, for the benchmark
 *               {type:'reset'}                  — drop whatever is half-heard
 * Messages out: {type:'ready'} · {type:'partial', text}
 *               {type:'heard', text, seconds} · {type:'transcript', id, text, seconds, ms}
 *               {type:'error', id?, message}
 */
'use strict';

const BASE = '/sherpa/asr/';
const DIR = '/hear';
const RATE = 16000;

let resolveRuntime;
const runtime = new Promise((resolve) => (resolveRuntime = resolve));

self.Module = {
  locateFile: (path) => BASE + path,
  getPreloadedPackage: () => new ArrayBuffer(0),
  onRuntimeInitialized: () => resolveRuntime(),
  print: () => {},
  printErr: (line) => console.debug('[asr]', line),
};
importScripts(BASE + 'sherpa-onnx-wasm-main-asr.js', BASE + 'sherpa-onnx-asr.js');

let recognizer = null;
let stream = null;
let partial = '';
let samplesIn = 0;

function fail(message, id) {
  self.postMessage({ type: 'error', id, message: String(message) });
}

/** The one file of a kind, preferring int8 — the 20M model ships both precisions. */
function pick(files, part) {
  const matches = files.filter((file) => file.name.startsWith(part) && file.name.endsWith('.onnx'));
  matches.sort((a, b) => Number(b.name.includes('int8')) - Number(a.name.includes('int8')));
  if (!matches.length) throw new Error(`The hearing model has no ${part} file`);
  return `${DIR}/${matches[0].name}`;
}

async function load(files, endSilence) {
  await runtime;
  const Module = self.Module;
  if (stream) stream.free();
  if (recognizer) recognizer.free();
  stream = recognizer = null;

  Module.FS_createPath('/', DIR.slice(1), true, true);
  for (const file of files) {
    try {
      Module.FS_unlink(`${DIR}/${file.name}`);
    } catch {
      // Not there yet.
    }
    Module.FS_createDataFile(DIR, file.name, new Uint8Array(file.buffer), true, true, true);
  }

  recognizer = new OnlineRecognizer(
    {
      featConfig: { sampleRate: RATE, featureDim: 80 },
      modelConfig: {
        transducer: { encoder: pick(files, 'encoder'), decoder: pick(files, 'decoder'), joiner: pick(files, 'joiner') },
        paraformer: { encoder: '', decoder: '' },
        zipformer2Ctc: { model: '' },
        nemoCtc: { model: '' },
        toneCtc: { model: '' },
        tokens: `${DIR}/tokens.txt`,
        numThreads: 1,
        provider: 'cpu',
        debug: 0,
        modelType: '',
        modelingUnit: '',
        bpeVocab: '',
      },
      decodingMethod: 'greedy_search',
      maxActivePaths: 4,
      enableEndpoint: 1,
      // The phone's rules (Listener.kt): nothing said for 2.4 s starts afresh;
      // speech then `endSilence` of quiet ends the utterance; twenty seconds
      // of monologue is cut.
      rule1MinTrailingSilence: 2.4,
      rule2MinTrailingSilence: Math.min(4, Math.max(0.5, endSilence || 1.2)),
      rule3MinUtteranceLength: 20,
      hotwordsFile: '',
      hotwordsScore: 1.5,
      ctcFstDecoderConfig: { graph: '', maxActive: 3000 },
      ruleFsts: '',
      ruleFars: '',
    },
    Module,
  );
  stream = recognizer.createStream();
  for (const file of files) {
    try {
      Module.FS_unlink(`${DIR}/${file.name}`);
    } catch {
      // Already gone.
    }
  }
  self.postMessage({ type: 'ready' });
}

function textOf(target) {
  return (recognizer.getResult(target).text || '').trim();
}

function accept(samples) {
  if (!stream) return;
  stream.acceptWaveform(RATE, samples);
  samplesIn += samples.length;
  while (recognizer.isReady(stream)) recognizer.decode(stream);
  const text = textOf(stream);
  if (text !== partial) {
    partial = text;
    self.postMessage({ type: 'partial', text });
  }
  if (recognizer.isEndpoint(stream)) {
    if (text) self.postMessage({ type: 'heard', text, seconds: samplesIn / RATE });
    recognizer.reset(stream);
    partial = '';
    samplesIn = 0;
  }
}

/** One whole clip on its own stream, timed — what the benchmark measures. */
function transcribe(id, samples) {
  if (!recognizer) return fail('The ears are not loaded', id);
  const started = performance.now();
  const clip = recognizer.createStream();
  clip.acceptWaveform(RATE, samples);
  // Trailing quiet, so the last word is decoded rather than left in the window.
  clip.acceptWaveform(RATE, new Float32Array(RATE * 0.6));
  clip.inputFinished();
  while (recognizer.isReady(clip)) recognizer.decode(clip);
  const text = textOf(clip);
  clip.free();
  self.postMessage({ type: 'transcript', id, text, seconds: samples.length / RATE, ms: performance.now() - started });
}

self.onmessage = (event) => {
  const message = event.data;
  try {
    if (message.type === 'load') {
      load(message.files, message.endSilence).catch((error) => fail(error && error.message ? error.message : error));
    } else if (message.type === 'audio') {
      accept(message.samples);
    } else if (message.type === 'transcribe') {
      transcribe(message.id, message.samples);
    } else if (message.type === 'reset') {
      if (stream) recognizer.reset(stream);
      if (partial) self.postMessage({ type: 'partial', text: '' });
      partial = '';
      samplesIn = 0;
    }
  } catch (error) {
    fail(error && error.message ? error.message : error, message.id);
  }
};
