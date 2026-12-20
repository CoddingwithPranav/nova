import { describe, expect, it } from 'vitest';
import { resolveToolManifest } from '@homelab/tool-sdk';
import { readUiHint } from '@homelab/shared';
import { geminiImageToVideoTool, geminiTextToVideoTool } from './gemini.js';
import { imageTool } from './image.js';
import { musicTool } from './music.js';
import { researchTool } from './research.js';
import {
  flowBody,
  withReferences,
  flowImageToVideoTool,
  flowIngredientsToVideoTool,
  flowTextToVideoTool,
  qwenImageToVideoTool,
  qwenTextToVideoTool,
} from './video.js';

const tools = [
  flowTextToVideoTool,
  flowImageToVideoTool,
  flowIngredientsToVideoTool,
  qwenTextToVideoTool,
  qwenImageToVideoTool,
  geminiTextToVideoTool,
  geminiImageToVideoTool,
  imageTool,
  musicTool,
  researchTool,
];

/** The nodes that answer rather than generate a file. The chat nodes are gone
 * (text generation lives on Antigravity, 2026-09-18); research is the one left. */
const answerTools = [researchTool];

function manifest(tool: (typeof tools)[number]) {
  return resolveToolManifest(tool);
}

function properties(tool: (typeof tools)[number]): Record<string, Record<string, unknown>> {
  return manifest(tool).inputSchema['properties'] as Record<string, Record<string, unknown>>;
}

describe('the gateway nodes', () => {
  it('are one tool per act — and no chat nodes any more', () => {
    expect(tools.map((tool) => tool.id)).toEqual([
      'apiwrapper.flow.text-to-video',
      'apiwrapper.flow.image-to-video',
      'apiwrapper.flow.ingredients-to-video',
      'apiwrapper.qwen.text-to-video',
      'apiwrapper.qwen.image-to-video',
      'apiwrapper.gemini.text-to-video',
      'apiwrapper.gemini.image-to-video',
      'apiwrapper.image',
      'apiwrapper.music',
      'apiwrapper.research',
    ]);
  });

  it('draw one slot from the gateway pool and claim no local capacity', () => {
    // The scarce thing is the gateway's browser session, not this machine.
    // `concurrency` would key the cap on the tool id, so two gateways would buy
    // nothing and two *different* nodes would still collide in one session.
    for (const tool of tools) {
      const resources = manifest(tool).resources;
      expect(resources.pool, tool.id).toBe('api-wrapper');
      expect(resources.concurrency, tool.id).toBe(0);
      expect(resources.cpuCores, tool.id).toBe(0);
      expect(resources.vramMb, tool.id).toBe(0);
      expect(resources.gpu, tool.id).toBe(false);
    }
  });

  it('leave the gateway credential optional, so the scheduler can assign one', () => {
    for (const tool of tools) {
      const required = (manifest(tool).inputSchema['required'] ?? []) as string[];
      expect(required, tool.id).not.toContain('credentialId');
      expect(readUiHint(properties(tool)['credentialId'])?.control, tool.id).toBe('credential');
      expect(readUiHint(properties(tool)['credentialId'])?.credentialType, tool.id).toBe(
        'api-wrapper',
      );
    }
  });

  it('are not idempotent — a retry spends a real generation quota', () => {
    // Not idempotent, so only a `ToolTransientError` is ever retried — and the
    // gateway client makes one of those only for a failure that spent nothing
    // (`busy`, a lost job, a composer read) or Flow's still-for-a-clip, once.
    // Three attempts on the video nodes is therefore three chances at the
    // free failures, not three generations.
    for (const tool of tools) {
      expect(manifest(tool).idempotent, tool.id).toBe(false);
      expect(manifest(tool).retry.attempts, tool.id).toBeLessThanOrEqual(3);
    }
  });

  it('allow far longer than the SDK default, because none of this is fast', () => {
    // A generation takes minutes; even a chat answer is a web app being driven,
    // and the gateway's own per-provider request timeout is five minutes.
    for (const tool of tools) {
      expect(manifest(tool).timeoutMs, tool.id).toBeGreaterThan(300_000);
    }
  });

  it('emits no $defs — a $ref would blank the config panel', () => {
    // A shared schema instance carrying `.meta({ id })` becomes a `$ref` into
    // `$defs`, and nothing downstream dereferences one. `fileReference` is a
    // factory precisely so this stays true.
    for (const tool of tools) {
      const serialised = JSON.stringify(manifest(tool));
      expect(serialised, tool.id).not.toContain('$defs');
      expect(serialised, tool.id).not.toContain('$ref');
    }
  });
});

describe('the answering nodes', () => {
  it('return the same four fields whichever account answered', () => {
    // A graph swapping one chat node for another must not need rewiring, so
    // `text` and `sources` are the contract and everything provider-specific
    // lives in the run's metadata instead.
    for (const tool of answerTools) {
      const output = resolveToolManifest(tool).outputSchema['properties'] as Record<
        string,
        unknown
      >;
      const fields = Object.keys(output);
      expect(fields, tool.id).toEqual(expect.arrayContaining(['provider', 'sources']));
      expect(fields.includes('text') || fields.includes('report'), tool.id).toBe(true);
    }
  });



  it('is Gemini-only research, with its budget always shown', () => {
    // One provider (docs/tools/gateway.md): no `provider` dropdown, so the
    // budget field is not hidden behind one.
    expect(properties(researchTool)['provider']).toBeUndefined();
    expect(properties(researchTool)['researchTimeout']).toBeDefined();
    expect(readUiHint(properties(researchTool)['researchTimeout'])?.showWhen).toBeUndefined();
  });

  it('keeps the research node stateless — no conversation to continue', () => {
    expect(properties(researchTool)['chatId']).toBeUndefined();
  });

  it('draws each node from its provider\'s own lane of the gateway pool', () => {
    // A Flow render and a Gemini track run side by side; two Flow renders do
    // not. The lane is the provider, fixed on a single-provider node and read
    // from the `provider` field on the two that have one (docs/adr/0021).
    const laneOf = (tool: Parameters<typeof resolveToolManifest>[0]) =>
      resolveToolManifest(tool).resources.lane;
    expect(laneOf(flowTextToVideoTool)).toBe('flow');
    expect(laneOf(flowImageToVideoTool)).toBe('flow');
    expect(laneOf(qwenTextToVideoTool)).toBe('qwen');
    expect(laneOf(geminiTextToVideoTool)).toBe('gemini');
    // A track holds a whole Gemini-app Firefox: one lane of its own, one slot.
    expect(laneOf(musicTool)).toBe('gemini-music');
    expect(laneOf(imageTool)).toBeNull();
    expect(imageTool.laneFor?.({ provider: 'flow', prompt: 'x' })).toBe('flow');
    expect(laneOf(researchTool)).toBe('gemini');
    for (const tool of [flowTextToVideoTool, imageTool, musicTool, researchTool]) {
      expect(resolveToolManifest(tool).resources.pool, tool.id).toBe('api-wrapper');
    }
  });


  it('emits sources in the shape the search tools already use', () => {
    const sources = resolveToolManifest(researchTool).outputSchema['properties'] as Record<
      string,
      { items?: { properties?: Record<string, unknown> } }
    >;
    expect(Object.keys(sources['sources']?.items?.properties ?? {})).toEqual([
      'title',
      'url',
      'snippet',
      'source',
      'publishedAt',
    ]);
  });
});

describe('the music node', () => {
  it('offers only what Gemini\'s music route takes', () => {
    // Flow Music is not a second option here: async where this is synchronous,
    // an extension where this is a Firefox profile, and a pair where this is
    // one track. That is a different node, not a dropdown.
    expect(Object.keys(properties(musicTool))).toEqual([
      'prompt',
      'lyrics',
      'pro',
      'alsoStoreVideo',
      'credentialId',
    ]);
  });

  it('allows longer than any other gateway call, because the route blocks', () => {
    // No job id comes back, so a lost call is a lost generation — the node has
    // to outlive the gateway's own 15-minute watchdog.
    expect(manifest(musicTool).timeoutMs).toBeGreaterThanOrEqual(16 * 60_000);
  });
});

describe('the image node', () => {
  it('offers every account that can draw, and nothing that cannot', () => {
    expect(properties(imageTool)['provider']?.['enum']).toEqual([
      'flow',
      'gemini',
      'chatgpt',
      'qwen',
    ]);
  });

  it('reads its frame shapes from image mode, which offers more than video', () => {
    // Image publishes five where video publishes two, so pointing the image
    // node at the video set would hide three shapes it genuinely has.
    expect(readUiHint(properties(imageTool)['aspectRatio'])?.optionsSource).toBe(
      'flow-image-aspect_ratio',
    );
    expect(readUiHint(properties(imageTool)['outputCount'])?.optionsSource).toBe(
      'flow-image-output_count',
    );
  });

  it("offers Flow's composer settings, and hides them from providers with none", () => {
    // Flow's image mode publishes five frame shapes where video publishes two,
    // which is what makes a portrait thumbnail possible. The OpenAI-shaped
    // routes accept `size` and ignore it — the dead control this node avoids.
    for (const field of ['aspectRatio', 'outputCount']) {
      expect(readUiHint(properties(imageTool)[field])?.showWhen, field).toEqual({
        field: 'provider',
        equals: ['flow'],
      });
    }
    expect(properties(imageTool)['aspectRatio']?.['enum']).toEqual([
      '16:9',
      '9:16',
      '4:3',
      '3:4',
      '1:1',
    ]);
  });

  it('takes a source image only where a route can edit one', () => {
    // Gemini's and ChatGPT's image routes accept `image` (2026-09-19); Flow's
    // and Qwen's take a prompt alone, so the field hides for them rather than
    // pretending. `contract.test.ts` asserts the routes against the document.
    expect(Object.keys(properties(imageTool))).toEqual([
      'provider',
      'prompt',
      'image',
      'references',
      'aspectRatio',
      'outputCount',
      'credentialId',
    ]);
    expect(readUiHint(properties(imageTool)['references'])?.showWhen).toEqual({ field: 'provider', equals: ['gemini'] });
    expect(readUiHint(properties(imageTool)['image'])?.showWhen).toEqual({ field: 'provider', equals: ['gemini', 'chatgpt'] });
  });

  it('exposes nothing the gateway would ignore', () => {
    // `n`, `size` and `quality` are accepted by the OpenAI-shaped route and
    // discarded — it is driving a composer that has no such settings.
    const fields = Object.keys(properties(imageTool));
    for (const ignored of ['n', 'size', 'quality']) {
      expect(fields, ignored).not.toContain(ignored);
    }
  });
});

describe('the file inputs', () => {
  it('render as the asset picker, restricted to images', () => {
    for (const tool of [flowImageToVideoTool, qwenImageToVideoTool, geminiImageToVideoTool]) {
      const hint = readUiHint(properties(tool)['image']);
      expect(hint?.control, tool.id).toBe('file');
      expect(hint?.artifactKinds, tool.id).toEqual(['IMAGE']);
    }
  });

  it('accept every reference shape a saved graph might already hold', () => {
    // Widening, not replacing: a bare id is what the old text box produced, and
    // both key spellings are in use across the existing tools' outputs.
    for (const value of [
      'abc123',
      { artifactId: 'abc123', filename: 'a.png' },
      { id: 'abc123', kind: 'IMAGE' },
    ]) {
      expect(() =>
        qwenImageToVideoTool.inputSchema.parse({ prompt: 'hello', image: value }),
      ).not.toThrow();
    }
  });
});

describe("Flow's own fields", () => {
  // Split into its own node, so none of these need a `showWhen` any more —
  // there is no other provider on this node to hide them from.

  it('carry no default, so an untouched form leaves the composer alone', () => {
    // A Zod default is indistinguishable from a chosen value, and would
    // overwrite a setting the operator made in Flow itself. The two that are
    // defaulted anyway are defaulted in `execute`, where the reason is written
    // down — see `flowBody`.
    for (const field of ['model', 'duration', 'resolution', 'aspectRatio', 'outputCount', 'mode', 'originality']) {
      expect(properties(flowTextToVideoTool)[field]?.['default'], field).toBeUndefined();
    }
    expect(flowTextToVideoTool.inputSchema.parse({ prompt: 'a boat' })).toEqual({
      prompt: 'a boat',
    });
  });

  it('name the attached references in the prompt, in order, once', () => {
    // A reference the prompt never mentions is one the model may ignore (gateway AGENTS.md 88).
    expect(withReferences('she walks in', 3)).toBe('Reference images 1–3 are attached, in order: keep each subject exactly as pictured. she walks in');
    expect(withReferences('she walks in', 1)).toMatch(/^Reference image 1 is attached/);
    expect(withReferences('reference images show the cast; she walks in', 2)).toBe('reference images show the cast; she walks in');
    expect(withReferences('a boat', 0)).toBe('a boat');
  });

  it('offer one to three references on the Ingredients node, and a last frame on image-to-video', () => {
    const references = properties(flowIngredientsToVideoTool)['references'] as Record<string, unknown>;
    expect(references).toMatchObject({ type: 'array', minItems: 1, maxItems: 3 });
    expect(properties(flowImageToVideoTool)['lastFrame']).toBeDefined();
    expect(flowImageToVideoTool.inputSchema.safeParse({ image: 'a', prompt: 'p' }).success).toBe(true);
  });

  it('always sends Omni 1.2 at 15 s, whatever a saved graph names', () => {
    // Operator, 2026-11-07: "omni 1.2 as 15 sec video, only use it, dont have
    // any other options". A graph saved naming Veo or 8 s still validates and
    // still renders on Omni 1.2 for 15 s.
    for (const model of [undefined, 'Veo 3.1 - Fast', 'Omni 1.1 Flash']) {
      expect(flowBody({ prompt: 'p', model, duration: 8, resolution: '720p' })).toMatchObject({ model: 'Omni 1.2', duration: 15, resolution: '720p' });
    }
  });

  it('no longer offer a download quality, because the gateway has no such field', () => {
    // It was required once, and omitting it was a 422 before Flow was reached.
    // The rewrite removed it — and because FastAPI discards a field it does not
    // know, sending it now is silent rather than an error. A control for it
    // would be a control that does nothing at all.
    for (const tool of [flowTextToVideoTool, flowImageToVideoTool]) {
      expect(properties(tool)['downloadQuality'], tool.id).toBeUndefined();
    }
  });

  it('offers a clip length on image to video too, since Flow keeps offering one', () => {
    // A live read of the account's own `GET /flow/v1/options` with
    // `video.source` set to "Ingredients" (the image-attached mode) still
    // listed `duration` as a real, selectable control — the earlier
    // assumption that Flow drops it once an image is attached was wrong.
    expect(properties(flowImageToVideoTool)['duration']).toBeDefined();
    expect(properties(flowTextToVideoTool)['duration']).toBeDefined();
  });

  it('offer no cast, because Flow no longer keeps one', () => {
    // `/flow/v1/characters` is gone, and with it `character_ids` on the video
    // request. The node that registered a character went with them.
    expect(properties(flowTextToVideoTool)['characterIds']).toBeUndefined();
  });

  it("offer the account's own composer values, and keep their enum too", () => {
    // Two sources, deliberately. The live list is what this account really has
    // and which value an untouched field inherits; the `enum` is what
    // validates a graph that arrives with no gateway to ask, and what
    // `coerceEnum` reads to turn the dropdown's "4" back into 4.
    const sources: Record<string, string> = {
      resolution: 'flow-video-resolution',
      aspectRatio: 'flow-video-aspect_ratio',
      outputCount: 'flow-video-output_count',
    };
    for (const [field, optionsSource] of Object.entries(sources)) {
      const hint = readUiHint(properties(flowTextToVideoTool)[field]);
      expect(hint?.control, field).toBe('searchable-select');
      expect(hint?.optionsSource, field).toBe(optionsSource);
      expect(hint?.optionsParams, field).toEqual({ credentialId: 'credentialId' });
      expect(properties(flowTextToVideoTool)[field]?.['enum'], field).toBeDefined();
    }
  });

  it('offers no model and no clip length to choose: both are hidden and ignored', () => {
    for (const field of ['model', 'duration']) {
      expect(readUiHint(properties(flowTextToVideoTool)[field])?.hidden, field).toBe(true);
    }
  });

  it('cap the variations Flow will bill for at its own x1-x4', () => {
    // Each variation is a separate charge, so the ceiling is not cosmetic.
    expect(properties(flowTextToVideoTool)['outputCount']?.['enum']).toEqual([1, 2, 3, 4]);
  });
});

describe("Qwen's own fields", () => {
  it('offers nothing but a prompt, an image and a credential', () => {
    // Wan's shape is fixed and the gateway's own request schema has exactly
    // these fields — a Flow control here would do nothing.
    expect(Object.keys(properties(qwenTextToVideoTool))).toEqual(['prompt', 'credentialId']);
    expect(Object.keys(properties(qwenImageToVideoTool))).toEqual([
      'image',
      'prompt',
      'credentialId',
    ]);
  });
});

describe('the brand marks', () => {
  it('are fixed per node, one vendor each — no dynamic brandField any more', () => {
    for (const [tool, brand] of [
      [flowTextToVideoTool, 'flow'],
      [flowImageToVideoTool, 'flow'],
      [qwenTextToVideoTool, 'qwen'],
      [qwenImageToVideoTool, 'qwen'],
    ] as const) {
      expect(manifest(tool).node.brand, tool.id).toBe(brand);
      expect(manifest(tool).node.brandField, tool.id).toBeNull();
    }
  });
});

