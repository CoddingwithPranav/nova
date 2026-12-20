import { describe, expect, it } from 'vitest';
import { resolveToolManifest, ToolPermanentError } from '@homelab/tool-sdk';
import { readUiHint } from '@homelab/shared';
import {
  findModel,
  framesAreLegal,
  IMAGE_MODELS,
  nearestLegalFrames,
  TTS_MODELS,
  VIDEO_MODELS,
  VIDEO_SHAPES,
  UNSUPPORTED_VIDEO_MODELS,
} from '@homelab/kaggle';
import { kaggleAudioTool } from './audio.js';
import { kaggleImageTool } from './image.js';
import { kaggleVideoTool } from './video.js';
import { assertSupported, mimeTypeFor, timeoutMinutesFor } from './common.js';

const tools = [kaggleImageTool, kaggleVideoTool, kaggleAudioTool];

function properties(tool: (typeof tools)[number]): Record<string, Record<string, unknown>> {
  return resolveToolManifest(tool).inputSchema['properties'] as Record<
    string,
    Record<string, unknown>
  >;
}

describe('the three nodes', () => {
  it('are three separate tools, not one with a mode switch', () => {
    expect(tools.map((tool) => tool.id)).toEqual(['kaggle.image', 'kaggle.video', 'kaggle.audio']);
  });

  it('draw one slot from the Kaggle pool, and claim no local capacity', () => {
    // The limit is the *account*, not this machine and not the tool. It was
    // `concurrency: 1`, which capped the whole lab at one generation however
    // many accounts it had — the cap was keyed on the tool id, so a second
    // Kaggle account bought nothing. A pool slot is a specific credential,
    // held exclusively, so two accounts run two jobs (docs/adr/0018).
    for (const tool of tools) {
      const resources = resolveToolManifest(tool).resources;
      expect(resources.pool, tool.id).toBe('kaggle');
      expect(resources.concurrency, tool.id).toBe(0);
      // Claiming local capacity would make these queue behind work they do not
      // compete with: the model runs on Kaggle's machine.
      expect(resources.vramMb, tool.id).toBe(0);
      expect(resources.gpu, tool.id).toBe(false);
      expect(resources.cpuCores, tool.id).toBe(0);
    }
  });

  it('let the account be left empty, so the scheduler can choose one', () => {
    // Required, this could not be pooled at all: the operator would have to
    // name an account at design time and the node would be pinned to it.
    for (const tool of tools) {
      const required = (resolveToolManifest(tool).inputSchema['required'] ?? []) as string[];
      expect(required, tool.id).not.toContain('credentialId');
    }
  });

  it('allow far longer than the SDK default, because Kaggle queues', () => {
    for (const tool of tools) {
      expect(resolveToolManifest(tool).timeoutMs, tool.id).toBeGreaterThan(300_000);
    }
  });

  it('asks for a Kaggle credential, and never lets it be bound', () => {
    for (const tool of tools) {
      const hint = readUiHint(properties(tool)['credentialId']);
      expect(hint?.control, tool.id).toBe('credential');
      expect(hint?.credentialType, tool.id).toBe('kaggle');
    }
  });

  it('emits no $defs, which would blank the whole config panel', () => {
    // The trap documented in CLAUDE.md: a schema carrying `.meta({ id })`
    // becomes a $ref into $defs, and nothing downstream dereferences one.
    for (const tool of tools) {
      const manifest = resolveToolManifest(tool);
      expect(JSON.stringify(manifest), tool.id).not.toContain('$defs');
      expect(JSON.stringify(manifest), tool.id).not.toContain('$ref');
    }
  });

  it('returns file references, never the bytes', () => {
    for (const tool of tools) {
      const output = resolveToolManifest(tool).outputSchema['properties'] as Record<
        string,
        Record<string, unknown>
      >;
      const file = (output['files']?.['items'] as Record<string, unknown>)['properties'];
      expect(Object.keys(file as object).sort(), tool.id).toEqual([
        'artifactId',
        'filename',
        'mimeType',
        'previewable',
        'size',
        'type',
      ]);
    }
  });
});

describe('capability gating', () => {
  it('hides a field on the models that do not support it', () => {
    // SDXL Turbo is distilled without classifier-free guidance, so offering
    // guidanceScale would be offering a control that makes output worse.
    const shown = readUiHint(properties(kaggleImageTool)['guidanceScale'])?.showWhen;
    expect(shown?.equals).toContain('sdxl-base-1.0');
    expect(shown?.equals).not.toContain('sdxl-turbo');
  });

  it('does not offer width or height for video at all', () => {
    // CogVideoX-2B is fixed at 720x480. A field accepting 1024 and producing
    // 720 would be worse than no field.
    expect(properties(kaggleVideoTool)['width']).toBeUndefined();
    expect(properties(kaggleVideoTool)['height']).toBeUndefined();
  });

  it('refuses an unsupported parameter rather than dropping it silently', () => {
    // The UI hides it, but a graph can be imported or hand-edited, so this is
    // enforced at execute time too.
    expect(() => assertSupported(IMAGE_MODELS, 'sdxl-turbo', { guidanceScale: 7 })).toThrow(
      ToolPermanentError,
    );
  });

  it('does not default a field that only some models support', () => {
    // Regression: guidanceScale carried a Zod .default(7), so the parser
    // supplied it on every run — including for SDXL Turbo, which has no such
    // control — and assertSupported then rejected a number nobody typed.
    // Every real Turbo run failed with "does not support guidanceScale".
    // A field gated by model capability must not have a schema default; the
    // default belongs in execute, where the model is known.
    const parsed = kaggleImageTool.inputSchema.parse({
      prompt: 'x',
      model: 'sdxl-turbo',
      credentialId: 'c1',
      timeoutMinutes: 20,
    }) as Record<string, unknown>;

    expect(parsed['guidanceScale']).toBeUndefined();
    expect(() =>
      assertSupported(IMAGE_MODELS, 'sdxl-turbo', {
        guidanceScale: parsed['guidanceScale'],
        negativePrompt: parsed['negativePrompt'],
      }),
    ).not.toThrow();
  });

  it('still defaults the fields every model of that node supports', () => {
    const parsed = kaggleImageTool.inputSchema.parse({
      prompt: 'x',
      model: 'sdxl-turbo',
      credentialId: 'c1',
      timeoutMinutes: 20,
    }) as Record<string, unknown>;

    expect(parsed['width']).toBe(1024);
    expect(parsed['steps']).toBe(25);
    expect(parsed['count']).toBe(1);
  });

  it('does not require a timeout, so the form cannot seed it with the minimum', () => {
    // A required number field is seeded by the generated form with the
    // schema's minimum, and five minutes is a guaranteed timeout for every
    // video model here — CogVideoX alone needs thirty-five. Unset means "use
    // the model's own estimate", resolved in execute where the model is known.
    const parsed = kaggleVideoTool.inputSchema.parse({
      prompt: 'x',
      model: 'cogvideox-2b',
      credentialId: 'c1',
    }) as Record<string, unknown>;

    expect(parsed['timeoutMinutes']).toBeUndefined();
  });

  it('allows every model twice its cold-run estimate, for Kaggle\'s queue', () => {
    for (const model of VIDEO_MODELS) {
      const minutes = timeoutMinutesFor(model);
      expect(minutes, model.id).toBeGreaterThanOrEqual(model.coldRunMinutes);
      expect(minutes, model.id).toBeLessThanOrEqual(540);
    }
    expect(timeoutMinutesFor(findModel(VIDEO_MODELS, 'cogvideox-2b')!)).toBe(70);
  });

  it('accepts a parameter the model does support', () => {
    expect(() =>
      assertSupported(IMAGE_MODELS, 'sdxl-base-1.0', { guidanceScale: 7 }),
    ).not.toThrow();
  });

  it('ignores an unsupported parameter that was left empty', () => {
    // An unset optional is not an attempt to use it.
    expect(() =>
      assertSupported(IMAGE_MODELS, 'sdxl-turbo', { guidanceScale: undefined }),
    ).not.toThrow();
  });

  it('names the valid models when the id is unknown', () => {
    const error = (() => {
      try {
        assertSupported(IMAGE_MODELS, 'dall-e-9', {});
        return null;
      } catch (caught) {
        return caught as ToolPermanentError;
      }
    })();
    expect(error?.remediation).toContain('sdxl-base-1.0');
  });
});

describe('the model catalogue', () => {
  it('never offers P100, which cannot run the default Kaggle image', () => {
    // Its PyTorch build ships no Pascal sm_60 kernels: cuda.is_available()
    // answers True and the first CUDA call dies.
    for (const model of [...IMAGE_MODELS, ...VIDEO_MODELS, ...TTS_MODELS]) {
      expect(model.accelerator, model.id).not.toBe('NvidiaTeslaP100');
    }
  });

  it('gives every model a source the notebook can actually load', () => {
    for (const model of [...IMAGE_MODELS, ...VIDEO_MODELS, ...TTS_MODELS]) {
      // `custom` is the one entry with no weights of its own — the operator's
      // notebook body decides what it loads.
      if (model.source.kind === 'custom') continue;
      expect(
        model.source.kind === 'huggingface' ? model.source.repo : model.source.ref,
        model.id,
      ).toMatch(/\S/);
    }
  });

  it('defaults each node to a model that exists', () => {
    expect(IMAGE_MODELS.some((m) => m.id === 'sdxl-base-1.0')).toBe(true);
    expect(VIDEO_MODELS.some((m) => m.id === 'cogvideox-2b')).toBe(true);
    expect(TTS_MODELS.some((m) => m.id === 'qwen3-tts-1.7b')).toBe(true);
  });
});

describe('mimeTypeFor', () => {
  it('names the types the adapters keep', () => {
    expect(mimeTypeFor('image-01.png')).toBe('image/png');
    expect(mimeTypeFor('video.mp4')).toBe('video/mp4');
    expect(mimeTypeFor('speech.wav')).toBe('audio/wav');
  });

  it('falls back rather than guessing', () => {
    expect(mimeTypeFor('mystery')).toBe('application/octet-stream');
  });
});

/**
 * Clip shape.
 *
 * A latent video model compresses time by a fixed factor, so `num_frames` has
 * to land on that lattice. Getting it wrong raises inside the pipeline after
 * the weights have loaded — twenty minutes of GPU quota spent to learn the
 * number was illegal. It is checked at submit instead.
 */
describe('video clip shape', () => {
  it('has a shape for every catalogued model', () => {
    for (const model of VIDEO_MODELS) {
      expect(VIDEO_SHAPES[model.id], model.id).toBeDefined();
    }
  });

  it('accepts the lattice each model was trained on', () => {
    expect(framesAreLegal(VIDEO_SHAPES['cogvideox-2b']!, 49)).toBe(true);
    expect(framesAreLegal(VIDEO_SHAPES['cogvideox-2b']!, 17)).toBe(true);
    expect(framesAreLegal(VIDEO_SHAPES['wan2.1-t2v-1.3b']!, 81)).toBe(true);
    expect(framesAreLegal(VIDEO_SHAPES['animatediff-lightning']!, 16)).toBe(true);
  });

  it('rejects a count between the rungs, and names the nearest one', () => {
    const shape = VIDEO_SHAPES['cogvideox-2b']!;
    expect(framesAreLegal(shape, 20)).toBe(false);
    expect(nearestLegalFrames(shape, 20)).toBe(17);

    // Lightning's adapter is trained at one length; there is no rounding.
    const lightning = VIDEO_SHAPES['animatediff-lightning']!;
    expect(framesAreLegal(lightning, 24)).toBe(false);
    expect(nearestLegalFrames(lightning, 24)).toBe(16);
  });

  it('rejects a count outside the model range even when it is on the lattice', () => {
    // 97 satisfies (n-1) % 4 for Wan but is past what it will generate.
    expect(framesAreLegal(VIDEO_SHAPES['wan2.1-t2v-1.3b']!, 97)).toBe(false);
  });
});

describe('per-model defaults', () => {
  it('leaves every model-specific control unset in the schema', () => {
    // The trap this repo has already been bitten by: Zod applies a `.default()`
    // whether or not the operator touched the field, so a defaulted value is
    // indistinguishable from a chosen one and the capability gate rejects it.
    // Each of these differs per model, so the default lives in `execute`.
    const video = properties(kaggleVideoTool);
    for (const field of ['frames', 'fps', 'steps', 'guidanceScale']) {
      expect(video[field], field).not.toHaveProperty('default');
    }

    const audio = properties(kaggleAudioTool);
    for (const field of ['voice', 'language', 'speed', 'emotion']) {
      expect(audio[field], field).not.toHaveProperty('default');
    }
  });

  it('still defaults the model itself, which is not gated by anything', () => {
    expect(properties(kaggleVideoTool)['model']?.['default']).toBe('wan2.1-t2v-1.3b');
    expect(properties(kaggleAudioTool)['model']?.['default']).toBe('kokoro-82m');
  });
});

describe('the audio capability gate', () => {
  it('refuses a control the chosen model does not have', () => {
    // Chatterbox is English-only with no voice list and no tempo control.
    expect(() => assertSupported(TTS_MODELS, 'chatterbox', { voice: 'af_heart' })).toThrow(
      ToolPermanentError,
    );
    expect(() => assertSupported(TTS_MODELS, 'chatterbox', { speed: 1.5 })).toThrow(
      ToolPermanentError,
    );
    // Kokoro has no style description.
    expect(() => assertSupported(TTS_MODELS, 'kokoro-82m', { emotion: 'warm' })).toThrow(
      ToolPermanentError,
    );
  });

  it('lets each model through on the controls it does have', () => {
    expect(() =>
      assertSupported(TTS_MODELS, 'kokoro-82m', { voice: 'am_michael', speed: 1.2 }),
    ).not.toThrow();
    expect(() => assertSupported(TTS_MODELS, 'chatterbox', { emotion: 'excited' })).not.toThrow();
  });
});

describe('the model card', () => {
  it('states VRAM, resolution and expected duration in the dropdown', () => {
    // The choice decides how much quota a run costs and whether it can fit at
    // all, and none of that was visible anywhere before — the registry knew,
    // the operator did not.
    const hint = readUiHint(properties(kaggleVideoTool)['model']);
    const wan = hint?.options?.find((option) => option.value === 'wan2.1-t2v-1.3b');

    expect(hint?.control).toBe('searchable-select');
    expect(wan?.label).toBe('Wan 2.1 T2V 1.3B');
    expect(wan?.detail).toContain('8 GB');
    expect(wan?.detail).toContain('832×480');
    expect(wan?.detail).toContain('min');
  });

  it('flags a model that has never actually been run', () => {
    // The distinction the field exists for. A custom notebook is unverifiable
    // by construction — its body is the operator's — and saying so in the
    // dropdown is the difference between an informed choice and a surprise.
    const hint = readUiHint(properties(kaggleVideoTool)['model']);
    expect(hint?.options?.find((option) => option.value === 'custom')?.detail).toContain(
      'unverified',
    );

    // LTX-Video was unverified until it was probed: a real 25-frame run on a
    // Kaggle T4 wrote a 768×512 H.264 file in 411 seconds, with the float16
    // this template pins in place of the bf16 its card asks for. The label
    // moved because the fact did.
    for (const id of ['animatediff-lightning', 'ltx-video', 'wan2.1-t2v-1.3b']) {
      const measured = hint?.options?.find((option) => option.value === id);
      expect(measured?.detail, id).not.toContain('unverified');
      expect(measured?.detail, id).not.toContain('estimated');
    }
  });

  it('offers the custom notebook, and hides its fields for every other model', () => {
    const props = properties(kaggleVideoTool);
    const hint = readUiHint(props['model']);
    expect(hint?.options?.map((option) => option.value)).toContain('custom');

    for (const field of ['notebookBody', 'pipInstall']) {
      expect(readUiHint(props[field])?.showWhen).toEqual({ field: 'model', equals: ['custom'] });
    }
  });

  it('does not offer a model that cannot run on a T4, but records why', () => {
    // Listed rather than omitted: "where is HunyuanVideo" is a question that
    // gets asked repeatedly, and a registry that simply lacks it cannot answer.
    const offered = VIDEO_MODELS.map((model) => model.id);
    for (const excluded of UNSUPPORTED_VIDEO_MODELS) {
      expect(offered).not.toContain(excluded.id);
      expect(excluded.reason.length).toBeGreaterThan(40);
    }
    // MiniMax H3 is here on cost rather than on capability: `DiffSynth`'s NF4
    // build does execute on a T4, and it was offered for a while. ~28 GB of
    // weights that do not fit in `/kaggle/working`, four models on a 16 GB
    // card and 4-bit weights streaming over PCIe every step is not a trade
    // this account's quota can afford, and the reason has to survive the
    // removal or it gets re-added.
    expect(UNSUPPORTED_VIDEO_MODELS.map((model) => model.id)).toEqual(
      expect.arrayContaining(['wan2.1-i2v-14b', 'hunyuanvideo', 'minimax-h3']),
    );
  });
});

describe('the frame bounds', () => {
  it('span every model, so a legal request is never rejected by the schema', () => {
    // The bug this guards: a hand-written `.max(81)` from the era before
    // LTX-Video, which accepts 161. A legal frame count was rejected at submit
    // before the per-model capability check ever saw it.
    const parsed = kaggleVideoTool.inputSchema.parse({
      prompt: 'x',
      model: 'ltx-video',
      frames: 121,
    }) as Record<string, unknown>;
    expect(parsed['frames']).toBe(121);
  });

  it('still leaves the per-model lattice to execute', async () => {
    // Wide bounds at the schema, exact bounds at the model: 121 is legal for
    // LTX and not for Wan, and only `execute` knows which is selected.
    await expect(
      kaggleVideoTool.execute(
        kaggleVideoTool.inputSchema.parse({
          prompt: 'x',
          model: 'wan2.1-t2v-1.3b',
          frames: 121,
        }),
        {} as never,
      ),
    ).rejects.toThrow(/cannot generate 121 frames/i);
  });
});

