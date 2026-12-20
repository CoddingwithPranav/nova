import { describe, expect, it } from 'vitest';
import { FLOW_FALLBACK } from './models.js';
import {
  allowedValues,
  gatewayDocument,
  gatewayPaths,
  requestSchema,
  responseSchema,
  unknownFields,
} from './contract.js';

/**
 * The gateway's shape, asserted rather than remembered.
 *
 * These tests fail when the gateway (`gateway/`) changes underneath this package.
 * That is their entire purpose: the last rewrite moved video generation to a
 * job route, dropped a required field, and withdrew two providers, and the lab
 * found out one node at a time over weeks of failed generations.
 */

describe('the wrappers the gateway mounts', () => {
  it('is the five this package knows about, plus two the lab reaches otherwise', () => {
    // `antigravity` is served by the gateway too, but the lab speaks to
    // Antigravity in-process (ADR 0032) and never through this prefix; `admin`
    // is the gateway's operator surface, which the API calls directly
    // (apps/api/src/gateway) rather than a tool. Google AI Mode left with its
    // Chrome extension on 2026-09-19: it could not run in the container.
    const prefixes = new Set(gatewayPaths().map((path) => path.split('/')[1]));
    expect([...prefixes].sort()).toEqual([
      'admin',
      'antigravity',
      'chatgpt',
      'facebook',
      'flow',
      'gemini',
      'qwen',
      'tiktok-ads',
      'youtube',
    ]);
  });

  it('publishes the operator surface the dashboard uses', () => {
    for (const path of [
      '/admin/sessions/accounts',
      '/admin/sessions/import',
      '/admin/sessions',
      '/admin/sessions/current',
      '/admin/sessions/{session_id}/extend',
      '/admin/sessions/{session_id}/finish',
    ]) {
      expect(gatewayPaths()).toContain(path);
    }
    expect(allowedValues(requestSchema('/admin/sessions'), 'provider')).toEqual(['flow', 'gemini', 'youtube', 'chatgpt', 'qwen', 'facebook', 'tiktok-ads']);
    expect(allowedValues(requestSchema('/admin/sessions'), 'target')).toEqual(['source', 'runtime']);
  });

  it('no longer serves Copilot or Perchance', () => {
    // Both were withdrawn. A node still naming one would answer 404 at run
    // time, which reads as a broken session rather than a removed provider.
    expect(gatewayPaths().some((path) => path.startsWith('/copilot'))).toBe(false);
    expect(gatewayPaths().some((path) => path.startsWith('/perchance'))).toBe(false);
  });

  it('no longer serves the Flow character or media libraries', () => {
    expect(gatewayPaths()).not.toContain('/flow/v1/characters');
    expect(gatewayPaths()).not.toContain('/flow/v1/media');
  });
});

describe('video generation', () => {
  it('is a job on every provider that offers it', () => {
    // Submit returns a job; the clip arrives by polling. All three agree, which
    // is what lets one poll loop serve them.
    for (const wrapper of ['flow', 'gemini', 'qwen']) {
      expect(gatewayPaths()).toContain(`/${wrapper}/v1/video`);
      expect(gatewayPaths()).toContain(`/${wrapper}/v1/video/{job_id}`);
    }
  });

  it("takes none of the fields Flow's request used to require", () => {
    const flow = requestSchema('/flow/v1/video');
    // `download_quality` was required, and omitting it was a 422. It is now not
    // a field at all — so a node still sending it is silently ignored, and the
    // clip comes back at whatever the composer was last set to.
    expect(unknownFields(flow, { download_quality: '720p', character_ids: ['a'] })).toEqual([
      'download_quality',
      'character_ids',
    ]);
  });

  it("offers Flow's composer settings, with the lengths it actually renders", () => {
    const flow = requestSchema('/flow/v1/video');
    // Omni 1.2's Length slider: any whole second from 3 to 15 (2026-11-07);
    // the lab always sends 15 (`FLOW_VIDEO_SECONDS`).
    const duration = (flow.properties?.['duration'] as { anyOf?: { minimum?: number; maximum?: number }[] }).anyOf?.[0];
    expect(duration).toMatchObject({ minimum: 3, maximum: 15 });
    expect(allowedValues(flow, 'resolution')).toEqual(['360p', '720p']);
    expect(allowedValues(flow, 'mode')).toEqual(['agent', 'direct']);
    expect(Object.keys(flow.properties ?? {})).toEqual(
      expect.arrayContaining(['prompt', 'image', 'model', 'aspect_ratio', 'output_count']),
    );
  });

  it("takes a last frame and up to three Ingredients — Flow's two image modes", () => {
    // Frames' End slot and Ingredients (2026-10-02). `images` is a real array
    // capped at three: a fourth would be dropped by the composer, so the route
    // refuses it rather than rendering without it.
    const flow = requestSchema('/flow/v1/video');
    const properties = (flow.properties ?? {}) as Record<string, Record<string, unknown>>;
    expect(Object.keys(properties)).toEqual(expect.arrayContaining(['last_frame', 'images']));
    const images = JSON.stringify(properties['images']);
    expect(images).toContain('"maxItems":3');
    expect(images).toContain('"type":"array"');
  });

  it('reports a Flow job with its assets alongside, and a Gemini job with them nested', () => {
    // The one place the two genuinely disagree, and the reason `assetsOf` has
    // to read both: Flow puts the clip at `assets`, Gemini at `result.assets`.
    expect(Object.keys(responseSchema('/flow/v1/video').properties ?? {})).toContain('assets');
    const gemini = responseSchema('/gemini/v1/video');
    expect(Object.keys(gemini.properties ?? {})).toContain('result');
    expect(Object.keys(gemini.properties ?? {})).not.toContain('assets');
  });

  it('takes a prompt and an image from Qwen, and nothing else', () => {
    expect(Object.keys(requestSchema('/qwen/v1/video').properties ?? {}).sort()).toEqual([
      'image',
      'prompt',
    ]);
  });
});

describe('image + prompt → image', () => {
  it('is offered by Gemini and ChatGPT, and by nobody else', () => {
    // Added 2026-09-19. Flow's image route and Qwen's still take a prompt
    // alone; the lab's image node hides its source-image field for them.
    expect(Object.keys(requestSchema('/gemini/v1/image').properties ?? {})).toContain('image');
    expect(Object.keys(requestSchema('/chatgpt/v1/images/generations').properties ?? {})).toContain('image');
    expect(Object.keys(requestSchema('/flow/v1/images/generations').properties ?? {})).not.toContain('image');
    expect(Object.keys(requestSchema('/qwen/v1/images/generations').properties ?? {})).not.toContain('image');
  });
});

describe('chat', () => {
  it('keeps a conversation on the OpenAI-shaped routes, on every chat provider', () => {
    // The gateway went stateless in its 2026-09-09 rewrite and then grew
    // server-side history two days later. A `conversation_id` is accepted and
    // returned on all four chat providers now, so the nodes offer the field
    // again — and this is the assertion that flips if it goes away once more.
    // Gemini's and Qwen's chat completions were removed on 2026-09-18 (text
    // generation lives on Antigravity now); their media routes stay.
    for (const wrapper of ['chatgpt']) {
      const request = requestSchema(`/${wrapper}/v1/chat/completions`);
      expect(unknownFields(request, { conversation_id: 'c', messages: [] })).toEqual([]);
      const response = responseSchema(`/${wrapper}/v1/chat/completions`);
      expect(Object.keys(response.properties ?? {})).toContain('conversation_id');
      expect(Object.keys(response.properties ?? {})).toContain('account');
      expect(Object.keys(response.properties ?? {})).toContain('history_truncated');

      // The conversation routes themselves: create takes system/title/model.
      const create = requestSchema(`/${wrapper}/v1/conversations`);
      expect(Object.keys(create.properties ?? {}).sort()).toEqual(['model', 'system', 'title']);
      expect(gatewayPaths()).toContain(`/${wrapper}/v1/conversations/{conversation_id}`);
    }
  });

  it('accepts only a single user turn of text — no images, no tools', () => {
    const request = requestSchema('/chatgpt/v1/chat/completions');
    expect(unknownFields(request, { web_search: true, image: true, account: 'a' })).toEqual([]);
    // `tools`/`response_format` are not even in the schema: FastAPI would
    // discard them silently, which is why the nodes never send them.
    expect(unknownFields(request, { tools: [] })).toEqual(['tools']);
  });

  it('takes a query on the search routes, and ChatGPT may pin an account', () => {
    expect(Object.keys(requestSchema('/chatgpt/v1/search').properties ?? {})).toEqual([
      'query',
      'account',
    ]);
    expect(Object.keys(requestSchema('/qwen/v1/search').properties ?? {})).toEqual(['query']);
  });

  it('publishes a models route for every provider the lab lists models for', () => {
    // Gemini keeps `/v1/models` (the credential Test probes it) though its
    // chat is gone; Qwen lost both.
    for (const wrapper of ['chatgpt', 'gemini']) {
      expect(gatewayPaths()).toContain(`/${wrapper}/v1/models`);
    }
    expect(gatewayPaths()).not.toContain('/flow/v1/models');
  });

  it('accepts exactly three Gemini aliases and nothing else', () => {
    expect(allowedValues(requestSchema('/gemini/v1/generate'), 'model')).toEqual([
      'gemini-pro',
      'gemini-flash',
      'gemini-flash-lite',
    ]);
  });
});

describe('Flow’s limits', () => {
  it("publishes Flow's limits with an id and `usable` per account — the lab's Flow roster", () => {
    // `/flow/v1/accounts` scrapes a credit balance per account in a browser and
    // takes minutes; readiness and the account walk read this instead.
    const limits = responseSchema('/flow/v1/limits', 'get');
    const item = limits.properties?.['accounts']?.items?.$ref?.split('/').pop() ?? '';
    const account = gatewayDocument().components.schemas[item];
    expect(account?.required).toEqual(expect.arrayContaining(['account', 'usable']));
  });

  it('has a synchronous Flow route whose timeout carries the job id', () => {
    // Never used by the nodes — the async pair is — but the 504 shape is what
    // `parseFailure` reads a `job_id` out of, so its existence is asserted.
    expect(gatewayPaths()).toContain('/flow/v1/video/generate');
  });
});

describe('deep research', () => {
  it('is a Gemini job, and nobody else has one', () => {
    expect(gatewayPaths()).toContain('/gemini/v1/research');
    expect(gatewayPaths()).toContain('/gemini/v1/research/{job_id}');
    for (const wrapper of ['chatgpt', 'qwen', 'flow']) {
      expect(gatewayPaths()).not.toContain(`/${wrapper}/v1/research`);
    }
  });

  it('puts the report in `report`, where a chat answer would be `text`', () => {
    const job = responseSchema('/gemini/v1/research');
    expect(Object.keys(job.properties ?? {})).toEqual(
      expect.arrayContaining(['report', 'sources', 'title', 'eta', 'status']),
    );
  });
});

describe('images', () => {
  it("offers Flow's five frame shapes, which video does not all support", () => {
    expect(allowedValues(requestSchema('/flow/v1/images/generations'), 'aspect_ratio')).toEqual([
      '16:9',
      '9:16',
      '4:3',
      '3:4',
      '1:1',
    ]);
  });
});

describe("Flow's composer options", () => {
  it('is a route, and the only place the account\'s real settings come from', () => {
    // There is no models route to pair it with — this is the whole of what the
    // gateway will tell you about what a Flow account can do.
    expect(gatewayPaths()).toContain('/flow/v1/options');
    expect(gatewayPaths()).not.toContain('/flow/v1/models');
  });

  it('reports per mode, because video and image genuinely differ', () => {
    const options = responseSchema('/flow/v1/options', 'get');
    expect(Object.keys(options.properties ?? {}).sort()).toEqual([
      'account',
      'image',
      'video',
    ]);
  });

  it('names every control the video request will accept', () => {
    // The guard that matters: a dropdown fed from a control the request has no
    // field for would be a setting the operator chooses and Flow never sees.
    const request = requestSchema('/flow/v1/video');
    for (const control of ['duration', 'resolution', 'aspect_ratio', 'output_count']) {
      expect(Object.keys(request.properties ?? {}), control).toContain(control);
    }
  });

  it('names every control the image request will accept', () => {
    const request = requestSchema('/flow/v1/images/generations');
    for (const control of ['aspect_ratio', 'output_count']) {
      expect(Object.keys(request.properties ?? {}), control).toContain(control);
    }
    // And not the two it has no field for. Image mode has neither.
    for (const absent of ['duration', 'resolution']) {
      expect(Object.keys(request.properties ?? {}), absent).not.toContain(absent);
    }
  });
});

describe('the Flow fallback list', () => {
  /** The composer's label for a wire value: `4` → `4s`, `1` → `x1`. */
  const labelled = (control: string, value: unknown) =>
    control === 'duration'
      ? `${String(value)}s`
      : control === 'output_count'
        ? `x${String(value)}`
        : String(value);

  it('offers nothing either request would refuse', () => {
    // The fallback fills a dropdown before the account's own panel has been
    // read, so every value in it has to be one the gateway accepts. Drift here
    // would be invisible until somebody picked the wrong entry.
    for (const [mode, path] of [
      ['video', '/flow/v1/video'],
      ['image', '/flow/v1/images/generations'],
    ] as const) {
      const request = requestSchema(path);
      for (const [control, setting] of Object.entries(FLOW_FALLBACK[mode])) {
        const accepted = (allowedValues(request, control) ?? []).map((value) =>
          labelled(control, value),
        );
        // `output_count` is a bounded integer rather than an enum, so the
        // document states no values to compare against.
        if (accepted.length === 0) continue;
        for (const option of setting.options) {
          expect(accepted, `${mode}.${control}`).toContain(option);
        }
      }
    }
  });

  it('is narrower than the video request where the composer really is', () => {
    // A subset, not an equality, and the difference is load-bearing. The
    // gateway's *video* schema accepts all five frame shapes — it shares one
    // enum with images — but Flow's video composer only ever offers two, which
    // `GET /v1/options` confirms on a live account. Offering `4:3` for a video
    // would be a control the request accepts and the composer cannot honour.
    const accepted = allowedValues(requestSchema('/flow/v1/video'), 'aspect_ratio') ?? [];
    expect(accepted).toHaveLength(5);
    expect(FLOW_FALLBACK.video['aspect_ratio']?.options).toEqual(['16:9', '9:16']);
  });

  it('gives image the five frame shapes and video the two', () => {
    // The asymmetry the two option sets exist for. Pointing the image node at
    // the video list would hide three shapes it genuinely has.
    expect(FLOW_FALLBACK.image['aspect_ratio']?.options).toHaveLength(5);
    expect(FLOW_FALLBACK.video['aspect_ratio']?.options).toHaveLength(2);
  });

  it('gives image neither a duration nor a resolution, because it has none', () => {
    expect(FLOW_FALLBACK.image['duration']).toBeUndefined();
    expect(FLOW_FALLBACK.image['resolution']).toBeUndefined();
  });

  it('marks nothing as selected, because a fallback knows nothing about the account', () => {
    // Only a real panel read can say which value is sticky. Claiming one here
    // would be worse than saying nothing.
    for (const mode of ['video', 'image'] as const) {
      for (const [control, setting] of Object.entries(FLOW_FALLBACK[mode])) {
        expect(setting.selected, `${mode}.${control}`).toBeUndefined();
      }
    }
  });
});

describe("a channel's profile", () => {
  it('is set on YouTube through Studio, every field the lab sends', () => {
    const settings = requestSchema('/youtube/v1/channels/{channel_id}/settings', 'patch');
    expect(unknownFields(settings, { account: '', name: '', handle: '', description: '', email: '', banner: '', picture: '', watermark: '' })).toEqual([]);
  });

  it('is a bio, a picture and a cover on a Facebook Page — and no name', () => {
    const profile = requestSchema('/facebook/v1/pages/{page_id}/profile', 'patch');
    expect(unknownFields(profile, { account: '', bio: '', picture: '', cover: '' })).toEqual([]);
    // A Page rename is Meta's review, from the Page's own settings; the lab
    // says so rather than sending a field the route would drop.
    expect(profile.properties?.['name']).toBeUndefined();
  });
});
