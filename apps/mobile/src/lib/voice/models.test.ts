import { NOVA_VOICES } from '@homelab/shared';

import {
  ACCURATE_LISTENER_MODEL,
  DEFAULT_VOICES,
  KOKORO_FAST_MODEL,
  KOKORO_MODEL,
  modelsFor,
  piperModel,
  PIPER_VOICES,
  SPEECH_ENGINES,
  speechSpecs,
  splitOpening,
  SUPERTONIC_MODEL,
  SUPERTONIC_VOICES,
} from './models';

describe('the on-device catalogue', () => {
  it('pins accurate hearing to the sherpa-onnx build of Phonon-2\'s base model', () => {
    expect(ACCURATE_LISTENER_MODEL).toMatchObject({
      id: 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8',
      url: expect.stringMatching(/\/asr-models\/sherpa-onnx-nemo-parakeet-tdt-0\.6b-v3-int8\.tar\.bz2$/),
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it('has a pinned file for every voice the lab offers, so choosing one never 404s', () => {
    for (const voice of [...NOVA_VOICES.map((entry) => entry.id), ...PIPER_VOICES.hi.map((entry) => entry.id)]) {
      expect(piperModel(voice)).toMatchObject({ id: `vits-piper-${voice}-int8`, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    }
  });

  it('needs one Kokoro file for both languages, and one Piper file per voice', () => {
    expect(modelsFor('kokoro', DEFAULT_VOICES.kokoro)).toEqual([KOKORO_MODEL]);
    expect(modelsFor('piper', DEFAULT_VOICES.piper).map((file) => file.id)).toEqual([
      'vits-piper-en_GB-alan-medium-int8',
      'vits-piper-hi_IN-pratham-medium-int8',
    ]);
  });

  it('speaks English Kokoro as en-us with its lexicon (en-gb fails), and Hindi without one', () => {
    const specs = speechSpecs('kokoro', { en: 'bf_emma', hi: 'hm_omega' }, '/m')!;
    expect(specs.en).toMatchObject({ lang: 'en-us', lexicon: 'lexicon-us-en.txt', sid: 21, dir: '/m/kokoro-int8-multi-lang-v1_0' });
    expect(specs.hi).toMatchObject({ lang: 'hi', lexicon: '', sid: 33 });
  });

  it('runs Supertonic from one file for both languages, the language travelling with each sentence', () => {
    expect(modelsFor('supertonic', DEFAULT_VOICES.supertonic)).toEqual([SUPERTONIC_MODEL]);
    const specs = speechSpecs('supertonic', { en: 'M2', hi: 'F3' }, '/m')!;
    expect(specs.en).toMatchObject({ kind: 'supertonic', dir: '/m/sherpa-onnx-supertonic-3-tts-int8-2026-05-11', lang: 'en', sid: 6, steps: 4 });
    expect(specs.hi).toMatchObject({ lang: 'hi', sid: 2 });
    expect(SUPERTONIC_VOICES.map((voice) => voice.sid)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('switches Kokoro to its fp32 file when the faster build is chosen', () => {
    expect(modelsFor('kokoro', DEFAULT_VOICES.kokoro, 'fast')).toEqual([KOKORO_FAST_MODEL]);
    const specs = speechSpecs('kokoro', DEFAULT_VOICES.kokoro, '/m', 'fast')!;
    expect(specs.en).toMatchObject({ dir: '/m/kokoro-multi-lang-v1_0', model: 'model.onnx' });
  });

  it('pins every model by size and SHA-256, and offers every engine a default voice', () => {
    for (const file of [KOKORO_MODEL, KOKORO_FAST_MODEL, SUPERTONIC_MODEL]) {
      expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(file.bytes).toBeGreaterThan(1_000_000);
    }
    for (const engine of SPEECH_ENGINES) expect(DEFAULT_VOICES[engine.id]).toBeDefined();
  });

  it('points Piper at the model file named after the voice', () => {
    const specs = speechSpecs('piper', DEFAULT_VOICES.piper, '/m')!;
    expect(specs.en).toEqual({ kind: 'piper', dir: '/m/vits-piper-en_GB-alan-medium-int8', model: 'en_GB-alan-medium.onnx' });
  });
});

describe('splitOpening', () => {
  it('leaves a short sentence whole', () => {
    expect(splitOpening('It is four o’clock.')).toEqual(['It is four o’clock.']);
  });

  it('speaks the opening clause of a long one on its own', () => {
    expect(splitOpening('It is a quarter past four in Pune, and the sky is clear with a light breeze.')).toEqual([
      'It is a quarter past four in Pune,',
      'and the sky is clear with a light breeze.',
    ]);
  });

  it('does not split on a comma too early to be a phrase', () => {
    const sentence = 'Yes, it is a quarter past four in Pune and the sky is clear with a light breeze today.';
    expect(splitOpening(sentence)).toEqual([sentence]);
  });
});
