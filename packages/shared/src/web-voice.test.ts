import { describe, expect, it } from 'vitest';
import {
  HEAR_RTF_LIMIT,
  NOVA_VOICES,
  SPEAK_RTF_LIMIT,
  WEB_DEFAULT_PIPER,
  WEB_PIPER_VOICES,
  adjustPlan,
  allWebVoiceModels,
  planWebVoice,
  webVoiceFileUrl,
  webVoiceModel,
  webVoiceModelBytes,
  webVoiceModelsFor,
} from './index.js';

describe('the web voice catalogue', () => {
  it('pins every file by commit and SHA-256', () => {
    for (const model of allWebVoiceModels()) {
      expect(model.revision).toMatch(/^[0-9a-f]{40}$/);
      for (const file of model.files) {
        expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(file.bytes).toBeGreaterThan(0);
      }
    }
  });

  it('reads files at the pinned commit, never at main', () => {
    const model = webVoiceModel('supertonic-3')!;
    expect(webVoiceFileUrl(model, model.files[0]!)).toBe(
      'https://huggingface.co/csukuangfj2/sherpa-onnx-supertonic-3-tts-int8-2026-05-11/resolve/cca5a0e6c96e1d2c720986bf7e75fcc81dee3ae4/duration_predictor.int8.onnx',
    );
  });

  it('keeps every model inside the 2 GB WASM heap with room for onnxruntime', () => {
    for (const model of allWebVoiceModels()) expect(webVoiceModelBytes(model)).toBeLessThan(400_000_000);
  });

  it('offers every English voice the server speaks in, and the phone’s Hindi ones', () => {
    for (const voice of NOVA_VOICES) expect(webVoiceModel(`piper-${voice.id}`)?.language).toBe('en');
    expect(WEB_PIPER_VOICES.filter((voice) => voice.language === 'hi')).toHaveLength(3);
  });

  it('names espeak-ng’s voice by the Piper voice’s accent', () => {
    expect(webVoiceModel('piper-en_GB-alan-medium')?.espeak).toBe('en');
    expect(webVoiceModel('piper-en_US-amy-medium')?.espeak).toBe('en-us');
    expect(webVoiceModel('piper-hi_IN-pratham-medium')?.espeak).toBe('hi');
  });

  it('names only voices the browser build of espeak-ng has', () => {
    // Its data lists `en` (British), `en-US` and `hi`; `en-gb` is "Phonemization
    // failed", which silenced every British voice (found in Chromium, 2026-10-31).
    for (const voice of WEB_PIPER_VOICES) expect(['en', 'en-us', 'hi']).toContain(voice.espeak);
  });

  it('starts a fresh browser on voices that exist', () => {
    expect(webVoiceModel(WEB_DEFAULT_PIPER.en)?.language).toBe('en');
    expect(webVoiceModel(WEB_DEFAULT_PIPER.hi)?.language).toBe('hi');
  });

  it('fetches the hearing and the one voice the plan speaks with', () => {
    expect(webVoiceModelsFor({ hearing: 'zipformer-kroko-en', speaker: 'piper' }, { piperEn: 'piper-en_US-amy-medium' })).toEqual([
      'zipformer-kroko-en',
      'piper-en_US-amy-medium',
    ]);
    expect(webVoiceModelsFor({ hearing: 'zipformer-kroko-en', speaker: 'supertonic' }, { piperEn: 'piper-en_US-amy-medium' })).toEqual([
      'zipformer-kroko-en',
      'supertonic-3',
    ]);
  });
});

describe('planWebVoice', () => {
  it('gives a four-core laptop Piper', () => {
    expect(planWebVoice({ cores: 4, memoryGb: 8 })).toMatchObject({ tier: 'light', speaker: 'piper' });
  });

  it('gives a machine with little memory the light plan whatever its cores', () => {
    expect(planWebVoice({ cores: 12, memoryGb: 2 }).tier).toBe('light');
  });

  it('gives a six-core laptop Piper', () => {
    expect(planWebVoice({ cores: 6, memoryGb: 8 })).toMatchObject({ tier: 'standard', speaker: 'piper' });
  });

  it('lets eight cores try Supertonic when memory is unknown (Firefox, Safari)', () => {
    expect(planWebVoice({ cores: 8, memoryGb: null })).toMatchObject({ tier: 'full', speaker: 'supertonic', steps: 4 });
  });

  it('treats an unreported core count as a weak machine', () => {
    expect(planWebVoice({ cores: 0, memoryGb: null }).tier).toBe('light');
  });
});

describe('adjustPlan', () => {
  const full = planWebVoice({ cores: 16, memoryGb: 8 });

  it('keeps a plan the machine keeps up with', () => {
    expect(adjustPlan(full, { speakRtf: 0.3, hearRtf: 0.1 })).toEqual(full);
  });

  it('drops Supertonic’s steps until speech is made fast enough', () => {
    // 4 steps at 0.7 → 0.175 a step; 3 steps is 0.525, inside the limit.
    expect(adjustPlan(full, { speakRtf: 0.7, hearRtf: 0.1 })).toMatchObject({ speaker: 'supertonic', steps: 3 });
  });

  it('falls back to Piper when even 3 steps cannot keep up — this laptop, measured', () => {
    // 1.04 at 4 steps, 16-core laptop, single-threaded WASM (2026-10-31).
    expect(adjustPlan(full, { speakRtf: 1.04, hearRtf: 0.13 })).toMatchObject({ speaker: 'piper', tier: 'standard' });
  });

  it('falls back to the 20M model when Kroko cannot keep up', () => {
    const light = planWebVoice({ cores: 4, memoryGb: 4 });
    expect(adjustPlan(light, { speakRtf: 0.2, hearRtf: HEAR_RTF_LIMIT + 0.1 })).toMatchObject({ hearing: 'zipformer-20m-en', tier: 'light' });
  });

  it('never climbs after a fast measurement', () => {
    const light = planWebVoice({ cores: 4, memoryGb: 4 });
    expect(adjustPlan(light, { speakRtf: 0.01, hearRtf: 0.01 })).toEqual(light);
  });

  it('holds the speech limit below real time', () => {
    expect(SPEAK_RTF_LIMIT).toBeLessThan(1);
  });
});
