/* Nova's voice in the browser — Piper's phonemizer (docs/nova-voice.md, In the browser).
 *
 * sherpa-onnx 2.0 took espeak-ng out of its engine, so a Piper voice is
 * handed phonemes rather than text. This is espeak-ng on its own, from
 * /sherpa/phonemize/, with its dictionaries in the module's own `.data`.
 * A worker of its own because its runtime and the synthesiser's are both
 * Emscripten modules, and each claims the global `Module`.
 *
 * Messages in:  {type:'phonemize', id, text, voice}  — voice is espeak's: en-us, en-gb, hi
 * Messages out: {type:'ready'} · {type:'phonemes', id, sentences} · {type:'error', id?, message}
 */
'use strict';

const BASE = '/sherpa/phonemize/';

let resolveReady;
let rejectReady;
const ready = new Promise((resolve, reject) => {
  resolveReady = resolve;
  rejectReady = reject;
});

self.Module = {
  locateFile: (path) => BASE + path,
  print: () => {},
  printErr: (line) => console.debug('[phonemize]', line),
  onRuntimeInitialized: () => {
    try {
      if (piperPhonemizeInitialize() >= 0) resolveReady();
      else rejectReady(new Error('espeak-ng did not start'));
    } catch (error) {
      rejectReady(error);
    }
  },
};
importScripts(BASE + 'piper-phonemize-wasm-main.js', BASE + 'piper-phonemize.js');

ready.then(
  () => self.postMessage({ type: 'ready' }),
  (error) => self.postMessage({ type: 'error', message: String(error && error.message ? error.message : error) }),
);

self.onmessage = async (event) => {
  const message = event.data;
  if (message.type !== 'phonemize') return;
  try {
    await ready;
    const sentences = piperPhonemize(message.text, message.voice || 'en-us');
    if (!sentences) throw new Error('Phonemization failed');
    // The engine refuses an empty sentence, and espeak emits one after a
    // trailing full stop.
    self.postMessage({ type: 'phonemes', id: message.id, sentences: sentences.filter((sentence) => sentence.length > 0) });
  } catch (error) {
    self.postMessage({ type: 'error', id: message.id, message: String(error && error.message ? error.message : error) });
  }
};
