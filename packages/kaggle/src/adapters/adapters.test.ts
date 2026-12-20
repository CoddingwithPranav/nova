import { describe, expect, it } from 'vitest';
import { IMAGE_MODELS, TTS_MODELS, VIDEO_MODELS } from '../capabilities.js';
import { imageAdapter } from './image.js';
import { ttsAdapter } from './tts.js';
import { videoAdapter } from './video.js';

/**
 * The notebook bodies are the part of this package that cannot be unit tested
 * against the thing they talk to — they run on Kaggle's GPU, not here. What is
 * testable is that every catalogued model has a template at all, that no
 * template asks for something the hardware cannot do, and that each declares
 * its dependencies rather than trusting the base image. All three of those
 * were false in the version that shipped.
 */

describe('video templates', () => {
  /**
   * Every video model this repo ships a template for.
   *
   * `custom` is excluded throughout: its body is supplied by the operator at
   * run time, so there is no template here to assert anything about. It has
   * its own describe block below.
   */
  const BUILT_IN = VIDEO_MODELS.filter((model) => model.id !== 'custom');

  it('exist for every catalogued model', () => {
    for (const model of BUILT_IN) {
      expect(() => videoAdapter(model.id), model.id).not.toThrow();
      expect(videoAdapter(model.id).body().length, model.id).toBeGreaterThan(0);
    }
  });

  it('pin the libraries they import', () => {
    // Pinned, not necessarily to a *version*: a git SHA is a stricter pin than
    // a version, not a looser one, and a model whose support has not shipped in
    // a release can only be pinned that way. What must never appear is a bare
    // package name that resolves to whatever is newest on the day the notebook
    // runs.
    for (const model of BUILT_IN) {
      const pip = videoAdapter(model.id).pipInstall ?? [];
      expect(pip.length, model.id).toBeGreaterThan(0);
      for (const entry of pip) {
        expect(entry, `${model.id}: ${entry}`).toMatch(/(==|@[0-9a-f]{7,}|\.git$)/);
      }
      // export_to_video and write_video_audio both write MP4 through this, and
      // it is not in Kaggle's base image.
      expect(
        pip.some((entry) => entry.startsWith('imageio-ffmpeg==')),
        model.id,
      ).toBe(true);
    }
  });

  it('never ask a Turing GPU for bf16 or flash attention', () => {
    // A T4 is sm_75: no native bfloat16, and no tensor cores FA2 compiles
    // against. Both fail at load, after the weights have been downloaded.
    for (const model of BUILT_IN) {
      const body = videoAdapter(model.id).body();
      expect(body, model.id).not.toContain('bfloat16');
      expect(body, model.id).not.toContain('flash_attention_2');
    }
  });

  it('never offload sequentially', () => {
    // Sequential offload streams every submodule across PCIe on every step. It
    // is why this node could not finish inside its own timeout.
    for (const model of BUILT_IN) {
      expect(videoAdapter(model.id).body(), model.id).not.toContain(
        'enable_sequential_cpu_offload',
      );
    }
  });

  it('keeps a memory strategy — a 16 GB card needs one', () => {
    for (const model of BUILT_IN) {
      expect(videoAdapter(model.id).body(), model.id).toContain('enable_model_cpu_offload');
    }
  });

  it('refuses a model with no template rather than pushing an empty notebook', () => {
    expect(() => videoAdapter('not-a-real-model')).toThrow(/Unknown video model/);
  });
});

describe('tts templates', () => {
  it('exist for every catalogued model, each with its own package', () => {
    for (const model of TTS_MODELS) {
      const adapter = ttsAdapter(model.id);
      expect(adapter.body().length, model.id).toBeGreaterThan(0);
      expect(adapter.pipInstall?.length, model.id).toBeGreaterThan(0);
    }
  });

  it('never loads a TTS model as a transformers auto-class', () => {
    // The regression this file exists for. None of these three is one, and the
    // first version of the template drove all of them through AutoModel.
    for (const model of TTS_MODELS) {
      const body = ttsAdapter(model.id).body();
      expect(body, model.id).not.toContain('AutoProcessor');
      expect(body, model.id).not.toContain('AutoModel');
    }
  });

  it('declares espeak-ng only for the model that needs it', () => {
    expect(ttsAdapter('kokoro-82m').aptInstall).toEqual(['espeak-ng']);
    expect(ttsAdapter('chatterbox').aptInstall).toBeUndefined();
  });

  it('no longer fakes speed by rewriting the sample rate', () => {
    // Kokoro takes a real `speed`; the other two do not offer the field.
    // Multiplying the WAV rate shifted pitch and passed for tempo.
    for (const model of TTS_MODELS) {
      expect(ttsAdapter(model.id).body(), model.id).not.toMatch(/rate = int\(rate \* speed\)/);
    }
    expect(ttsAdapter('kokoro-82m').body()).toContain('speed=speed');
  });

  it('runs Qwen in fp16 with sdpa, not the bf16 its card shows', () => {
    const body = ttsAdapter('qwen3-tts-1.7b').body();
    expect(body).toContain('torch.float16');
    expect(body).toContain('"sdpa"');
    expect(body).not.toContain('bfloat16');
  });
});

describe('the custom notebook', () => {
  it('refuses to build without a body', () => {
    // Better here than as a notebook that pushes, runs nothing and reports
    // success — which is what an empty body would produce.
    expect(() => videoAdapter('custom')).toThrow(/needs a notebook body/i);
    expect(() => videoAdapter('custom', { body: '   ' })).toThrow(/needs a notebook body/i);
  });

  it('runs the operator’s own Python, with their own installs', () => {
    const adapter = videoAdapter('custom', {
      body: 'import os\nprint("hello")',
      pipInstall: ['diffusers==0.40.0'],
    });
    expect(adapter.body()).toContain('print("hello")');
    expect(adapter.pipInstall).toEqual(['diffusers==0.40.0']);
    // A custom body almost always fetches weights of its own, and a blocked
    // sandbox fails in a way that mentions neither Kaggle nor the setting.
    expect(adapter.needsInternet).toBe(true);
  });

  it('keeps the same output files as the built-in video templates', () => {
    const adapter = videoAdapter('custom', { body: 'import os' });
    expect(adapter.keepFile('clip.mp4')).toBe(true);
    expect(adapter.keepFile('notes.txt')).toBe(false);
  });
});

describe('every body, of every kind', () => {
  const all = [
    ...IMAGE_MODELS.map((model) => ['image', model.id, imageAdapter(model.id)] as const),
    // `custom` is excluded on purpose: its body is the operator's, not this
    // repo's, so there is nothing here to assert about its shape. That is also
    // why it is `unverified` in the registry and always will be.
    ...VIDEO_MODELS.filter((model) => model.id !== 'custom').map(
      (model) => ['video', model.id, videoAdapter(model.id)] as const,
    ),
    ...TTS_MODELS.map((model) => ['tts', model.id, ttsAdapter(model.id)] as const),
  ];

  it('renders whole, with its imports and its file announcement', () => {
    // These are Python held in a TypeScript template literal, so a stray
    // backtick in a comment silently truncates one and `tsc` still compiles:
    // the notebook pushes, runs, and does nothing. Both ends are checked.
    for (const [kind, id, adapter] of all) {
      const body = adapter.body();
      expect(body.startsWith('import '), `${kind}/${id}`).toBe(true);
      expect(body, `${kind}/${id}`).toContain('json.dumps({"files"');
    }
  });

  it('writes only where Kaggle keeps output, and only files it will keep', () => {
    for (const [kind, id, adapter] of all) {
      expect(adapter.body(), `${kind}/${id}`).toContain('/kaggle/working');
      const written = adapter.body().match(/\/kaggle\/working\/[\w.{}:%\-+]+/g) ?? [];
      for (const path of written) {
        const name = path.split('/').pop()!;
        // Skip the f-string index in the image template's filename.
        if (name.includes('{')) continue;
        expect(adapter.keepFile(name), `${kind}/${id} ${name}`).toBe(true);
      }
    }
  });
});
