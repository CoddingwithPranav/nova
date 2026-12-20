import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AI_PROVIDERS } from '@homelab/ai-providers';
import { FLOW_OPTIONS_TIMEOUT_MS } from '@homelab/gateway-providers';
import {
  clearDynamicResults,
  clearOptionCache,
  isDynamicOptionSet,
  isValidTimeZone,
  optionSet,
  optionSetNames,
  resolveOptions,
  type OptionSetDeps,
} from './option-sets.js';

describe('optionSet', () => {
  it('answers null for a set nobody declared', () => {
    expect(optionSet('nope')).toBeNull();
  });

  it('returns the same array on a second call', () => {
    // Rebuilding 400+ timezones on every keystroke of a searchable select
    // would be a self-inflicted performance problem.
    expect(optionSet('timezones')).toBe(optionSet('timezones'));
  });

  it('names every set it can serve, by either path', () => {
    expect(optionSetNames()).toContain('timezones');
    expect(
      optionSetNames().every((name) => optionSet(name) !== null || isDynamicOptionSet(name)),
    ).toBe(true);
  });

  it('does not serve a dynamic set through the synchronous path', () => {
    // A model list cannot be computed without reaching a provider, so asking
    // for one synchronously has to answer "not here" rather than a stale array.
    expect(isDynamicOptionSet('groq-models')).toBe(true);
    expect(optionSet('groq-models')).toBeNull();
  });
});

describe('timezones', () => {
  const zones = optionSet('timezones')!;

  it('offers a substantial, sorted list', () => {
    expect(zones.length).toBeGreaterThan(100);
    expect([...zones].sort((a, b) => a.value.localeCompare(b.value)).map((z) => z.value)).toEqual(
      zones.map((z) => z.value),
    );
  });

  it('includes Asia/Kolkata, which this runtime does not enumerate', () => {
    // The documented trap: Intl.supportedValuesOf('timeZone') lists
    // Asia/Calcutta and omits its far more commonly written alias.
    expect(zones.map((z) => z.value)).toContain('Asia/Kolkata');
  });

  it('offers every zone with an offset label', () => {
    expect(zones.every((zone) => typeof zone.detail === 'string')).toBe(true);
  });

  it('offers no duplicates', () => {
    expect(new Set(zones.map((z) => z.value)).size).toBe(zones.length);
  });
});

describe('isValidTimeZone', () => {
  it('accepts an alias the enumerated list omits', () => {
    // The reason validation uses the constructor rather than list membership:
    // rejecting Asia/Kolkata would break every workflow written by a person
    // who lives there.
    expect(isValidTimeZone('Asia/Kolkata')).toBe(true);
    expect(isValidTimeZone('Asia/Calcutta')).toBe(true);
  });

  it('accepts UTC and ordinary zones', () => {
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('Europe/Berlin')).toBe(true);
  });

  it('rejects nonsense without throwing', () => {
    expect(isValidTimeZone('Mars/Olympus_Mons')).toBe(false);
    expect(isValidTimeZone('')).toBe(false);
    expect(isValidTimeZone('not a zone')).toBe(false);
  });
});

describe('countries and languages', () => {
  it('returns real regions, sorted by name', () => {
    const list = optionSet('countries')!;
    expect(list.length).toBeGreaterThan(150);
    expect(list.map((c) => c.value)).toContain('IN');
    expect(list.find((c) => c.value === 'DE')?.label).toBe('Germany');
  });

  it('returns languages people actually pick from', () => {
    const list = optionSet('languages')!;
    expect(list.find((l) => l.value === 'ja')?.label).toBe('Japanese');
    // The full BCP-47 space is unbounded; a 7,000-entry dropdown helps nobody.
    expect(list.length).toBeLessThan(100);
  });
});


describe('dynamic sets', () => {
  beforeEach(() => clearOptionCache());

  function deps(over: Partial<OptionSetDeps> = {}): OptionSetDeps {
    return {
      http: {
        request: vi.fn(async (url: string) => ({
          status: 200,
          statusText: 'OK',
          headers: {},
          url,
          redirects: [],
          durationMs: 5,
          body: Buffer.from(
            JSON.stringify({
              data: [
                { id: 'vendor/gratis:free', name: 'Gratis', pricing: { prompt: '0', completion: '0' } },
                { id: 'vendor/costly', name: 'Costly', pricing: { prompt: '0.001', completion: '0.002' } },
              ],
            }),
          ),
        })),
      },
      resolveCredential: vi.fn(async () => ({ apiKey: 'secret' })),
      listCredentials: vi.fn(async () => []),
      ...over,
    } as OptionSetDeps;
  }

  it('registers one model set per provider, with no second list to maintain', () => {
    for (const provider of AI_PROVIDERS) {
      expect(optionSetNames()).toContain(`${provider.id}-models`);
    }
  });

  it('keeps speech models out of the chat dropdown, and chat models out of the speech one', async () => {
    // A TTS model in a chat node answers with an error about modalities.
    expect(optionSetNames()).toContain('gemini-tts-models');
    expect(optionSetNames()).not.toContain('groq-tts-models');
    const chat = await resolveOptions('gemini-models', {}, deps());
    const speech = await resolveOptions('gemini-tts-models', {}, deps());
    expect(chat?.options.map((option) => option.value)).toContain('gemini-2.5-flash');
    expect(chat?.options.map((option) => option.value)).not.toContain('gemini-2.5-flash-preview-tts');
    expect(speech?.options.map((option) => option.value)).toContain('gemini-2.5-flash-preview-tts');
    expect(speech?.options.map((option) => option.value)).not.toContain('gemini-2.5-flash');
  });

  it('reads the Kokoro voice list from the server the credential names', async () => {
    const dependencies = deps({
      resolveCredential: vi.fn(async () => ({ baseUrl: 'http://kokoro:8880/' })),
      http: {
        request: vi.fn(async (url: string) => ({
          status: 200, statusText: 'OK', headers: {}, url, redirects: [], durationMs: 1,
          body: Buffer.from(JSON.stringify({ voices: [{ id: 'hf_alpha', name: 'hf_alpha' }, 'am_adam'] })),
        })),
      } as unknown as OptionSetDeps['http'],
    });
    const result = await resolveOptions('kokoro-voices', { credentialId: 'k1' }, dependencies);
    expect(String((dependencies.http.request as ReturnType<typeof vi.fn>).mock.calls[0]![0])).toBe('http://kokoro:8880/v1/audio/voices');
    expect(result?.options).toEqual([
      { value: 'hf_alpha', label: 'Alpha — Hindi, female', detail: 'hf_alpha' },
      { value: 'am_adam', label: 'Adam — English (American), male', detail: 'am_adam' },
    ]);
    const seeded = await resolveOptions('kokoro-voices', {}, deps());
    expect(seeded?.options.map((option) => option.value)).toContain('hf_alpha');
  });

  it('serves the live list, labelled with what each model costs', async () => {
    const result = await resolveOptions('groq-models', { credentialId: 'cred-1' }, deps());
    expect(result?.options.map((option) => option.value)).toEqual([
      'vendor/gratis:free',
      'vendor/costly',
    ]);
    // The tier travels in `detail`, so the cost of a model is visible at the
    // moment it is chosen rather than discovered on the bill. Groq's allowance
    // is account-wide, so it reports both as free and ignores the price fields
    // — which is the adapter doing its job, not the label being wrong.
    for (const option of result!.options) {
      expect(option.detail, option.value).toMatch(/Free|billed|unverified/i);
    }
    expect(result?.notice).toBeUndefined();
  });

  it('opens the named credential when one was chosen', async () => {
    const dependencies = deps();
    await resolveOptions('groq-models', { credentialId: 'cred-1' }, dependencies);
    expect(dependencies.resolveCredential).toHaveBeenCalledWith('cred-1');
  });

  it('falls back to the seed list with a notice when the provider will not answer', async () => {
    // The dropdown must stay usable: a provider having a bad minute cannot be
    // allowed to produce a config panel nobody can fill in.
    const result = await resolveOptions(
      'groq-models',
      { credentialId: 'cred-1' },
      deps({
        http: {
          request: vi.fn(async () => {
            throw new Error('socket hang up');
          }),
        } as unknown as OptionSetDeps['http'],
      }),
    );
    expect(result?.options.length).toBeGreaterThan(0);
    expect(result?.notice).toMatch(/built-in list/i);
  });

  it('falls back with a notice when the credential cannot be opened', async () => {
    const result = await resolveOptions(
      'groq-models',
      { credentialId: 'deleted' },
      deps({
        resolveCredential: vi.fn(async () => {
          throw new Error('gone');
        }),
      }),
    );
    expect(result?.options.length).toBeGreaterThan(0);
    expect(result?.notice).toMatch(/could not be opened/i);
  });

  it('asks for a credential rather than pretending the seed is current', async () => {
    const result = await resolveOptions('groq-models', {}, deps());
    expect(result?.notice).toMatch(/Choose a .* credential/i);
  });

  it('caches by parameters, so two accounts do not share one list', async () => {
    const dependencies = deps();
    await resolveOptions('groq-models', { credentialId: 'a' }, dependencies);
    await resolveOptions('groq-models', { credentialId: 'a' }, dependencies);
    expect(dependencies.resolveCredential).toHaveBeenCalledTimes(1);

    await resolveOptions('groq-models', { credentialId: 'b' }, dependencies);
    expect(dependencies.resolveCredential).toHaveBeenCalledTimes(2);
  });

  it('answers null for a name nobody registered', async () => {
    // A 404, not an empty list: an empty list reads as "this provider has no
    // models", which is not what a typo in `optionsSource` means.
    expect(await resolveOptions('nope-models', {}, deps())).toBeNull();
  });
});

/**
 * The gateway's own sets — Flow's video models, ChatGPT's models, Flow Music's.
 *
 * All three read a roster off one account, so they share one way of deciding
 * *which* account. That decision is the interesting part: it fills itself in
 * when there is only one possible answer, and refuses to guess otherwise.
 */
/** Flow's composer panel, as `GET /flow/v1/options` returns it. */
const PANEL = {
  account: 'default-release',
  video: {
    duration: { options: ['4s', '6s', '8s', '10s'], selected: '8s' },
    resolution: { options: ['360p', '720p'], selected: '720p' },
    aspect_ratio: { options: ['16:9', '9:16'], selected: '9:16' },
    output_count: { options: ['x1', 'x2', 'x3', 'x4'], selected: 'x1' },
  },
  image: {
    aspect_ratio: { options: ['16:9', '4:3', '1:1', '3:4', '9:16'], selected: '16:9' },
    output_count: { options: ['x1', 'x2'], selected: 'x1' },
  },
};

describe('gateway option sets', () => {
  beforeEach(() => {
    clearOptionCache();
  });

  function gatewayDeps(
    body: unknown,
    over: Partial<OptionSetDeps> = {},
  ): OptionSetDeps & { request: ReturnType<typeof vi.fn> } {
    const request = vi.fn(async (url: string) => ({
      status: 200,
      statusText: 'OK',
      headers: {},
      url,
      redirects: [],
      durationMs: 1,
      body: Buffer.from(JSON.stringify(body)),
    }));
    return {
      http: { request },
      resolveCredential: vi.fn(async () => ({
        baseUrl: 'http://gw:8000/',
        apiKey: 'k',
      })),
      listCredentials: vi.fn(async () => ['only-gateway']),
      request,
      ...over,
    } as unknown as OptionSetDeps & { request: ReturnType<typeof vi.fn> };
  }

  it('uses the one gateway credential there is, without being told', async () => {
    // The field further down the panel has one possible value. Waiting for it
    // to be filled in leaves the dropdown empty for no decision at all.
    const deps = gatewayDeps(PANEL);
    const result = await resolveOptions('flow-image-aspect_ratio', {}, deps);
    await new Promise((resolve) => setTimeout(resolve, 0)); // the read is in the background

    expect(deps.listCredentials).toHaveBeenCalledWith('api-wrapper');
    expect(deps.resolveCredential).toHaveBeenCalledWith('only-gateway');
    // Answered from the fallback at once; the live panel upgrades a later open.
    expect(result?.options.length).toBeGreaterThan(0);
    // The trailing slash on the stored base URL must not double up.
    expect(deps.request.mock.calls[0]![0]).toBe('http://gw:8000/flow/v1/options');
  });

  it('asks which gateway when there is more than one', async () => {
    // Reading a composer off an arbitrary account would show settings the run
    // may not have. The pool assigns the account that actually runs the node.
    const deps = gatewayDeps(PANEL, { listCredentials: vi.fn(async () => ['a', 'b']) });
    await resolveOptions('flow-image-aspect_ratio', {}, deps);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(deps.resolveCredential).not.toHaveBeenCalled();
    expect(deps.request).not.toHaveBeenCalled();
  });

  it('points at Settings when no gateway is configured at all', async () => {
    const deps = gatewayDeps({ data: [] }, { listCredentials: vi.fn(async () => []) });
    const result = await resolveOptions('flow-image-aspect_ratio', {}, deps);
    expect(result?.notice).toMatch(/Settings/);
  });

  it('reports a dead session beside the dropdown rather than throwing', async () => {
    const deps = gatewayDeps({}, {
      http: {
        request: vi.fn(async () => {
          throw new Error('connect ECONNREFUSED');
        }),
      },
    });
    const result = await resolveOptions('flow-image-aspect_ratio', { credentialId: 'c1' }, deps);
    // Flow's dropdowns fall back to the standard values rather than emptying:
    // a live read opens a browser, and one that cannot be made is ordinary.
    expect(result?.options.length).toBeGreaterThan(0);
    expect(result?.notice).toMatch(/standard values/i);
  });
});

describe("Flow's composer settings", () => {
  beforeEach(() => {
    clearOptionCache();
  });

  function panelDeps(over: Partial<OptionSetDeps> = {}) {
    const request = vi.fn(async (url: string) => ({
      status: 200,
      statusText: 'OK',
      headers: {},
      url,
      redirects: [],
      durationMs: 1,
      body: Buffer.from(JSON.stringify(PANEL)),
    }));
    return {
      http: { request },
      resolveCredential: vi.fn(async () => ({ baseUrl: 'http://gw:8000', apiKey: 'k' })),
      listCredentials: vi.fn(async () => ['only-gateway']),
      request,
      ...over,
    } as unknown as OptionSetDeps & { request: ReturnType<typeof vi.fn> };
  }

  /** Let the background read settle, which is what a second open waits on. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('fills in immediately, without waiting for a browser', async () => {
    // The whole point of the fallback. Reading the live panel opens the
    // project and expands the settings drawer — measured past three minutes on
    // a cold profile — and a dropdown that takes that long is worse than one
    // that is merely generic.
    const result = await resolveOptions('flow-video-duration', { credentialId: 'c1' }, panelDeps());

    expect(result?.options.map((option) => option.value)).toEqual(['4', '6', '8', '10']);
    expect(result?.notice).toMatch(/standard values/i);
  });

  it('still offers the standard values with no credential chosen yet', async () => {
    // The regression: these fields are deliberately left optional on the node
    // (the scheduler assigns a credential at run time), and this lab has more
    // than one "api-wrapper" credential — so `gatewayOf` cannot guess which
    // account to read and used to bail out with `options: []`, leaving a
    // dropdown with a notice and nothing to pick. It must fall back to the
    // same standard values the "could not read the panel" path already shows,
    // since those are what the request accepts regardless of which account
    // eventually runs it.
    const deps = panelDeps({ listCredentials: vi.fn(async () => ['a', 'b']) });

    const resolution = await resolveOptions('flow-video-resolution', {}, deps);
    expect(resolution?.options.map((option) => option.value)).toEqual(['360p', '720p']);
    expect(resolution?.notice).toMatch(/choose an ai gateway credential/i);

    const outputCount = await resolveOptions('flow-video-output_count', {}, deps);
    expect(outputCount?.options.map((option) => option.value)).toEqual(['1', '2', '3', '4']);

    // No credential configured at all reaches the same fallback, with the
    // "add one in Settings" notice instead.
    const none = await resolveOptions(
      'flow-video-aspect_ratio',
      {},
      panelDeps({ listCredentials: vi.fn(async () => []) }),
    );
    expect(none?.options.map((option) => option.value)).toEqual(['16:9', '9:16']);
    expect(none?.notice).toMatch(/settings/i);
  });

  it("upgrades to the account's own list once the read lands", async () => {
    const deps = panelDeps();
    await resolveOptions('flow-video-resolution', { credentialId: 'c1' }, deps);
    await settle();
    clearDynamicResults();

    const result = await resolveOptions('flow-video-resolution', { credentialId: 'c1' }, deps);
    // Now it can say which value an untouched field will inherit — the point
    // of reading it live at all, since the panel is sticky per project.
    expect(result?.options.find((option) => option.value === '720p')?.detail).toMatch(/currently/);
    expect(result?.options.find((option) => option.value === '360p')?.detail).toBe('');
    expect(result?.notice).toBeUndefined();
  });

  it('sends the wire value and shows the composer label', async () => {
    // The panel says `4s`; the request schema takes `4`. Getting this wrong is
    // invisible — Flow accepts the request and ignores the setting.
    const deps = panelDeps();
    await resolveOptions('flow-video-duration', { credentialId: 'c1' }, deps);
    await settle();
    clearDynamicResults();

    const result = await resolveOptions('flow-video-duration', { credentialId: 'c1' }, deps);
    expect(result?.options.map((option) => option.value)).toEqual(['4', '6', '8', '10']);
    expect(result?.options.map((option) => option.label)).toEqual(['4s', '6s', '8s', '10s']);
  });

  it('serves image and video from their own halves of the panel', async () => {
    // Image publishes five frame shapes where video publishes two. That
    // asymmetry is the whole reason a portrait thumbnail is possible, and the
    // reason these are separate sets rather than one.
    const deps = panelDeps();
    await resolveOptions('flow-video-aspect_ratio', { credentialId: 'c1' }, deps);
    await settle();
    clearDynamicResults();

    const video = await resolveOptions('flow-video-aspect_ratio', { credentialId: 'c1' }, deps);
    const image = await resolveOptions('flow-image-aspect_ratio', { credentialId: 'c1' }, deps);

    expect(video?.options.map((option) => option.value)).toEqual(['16:9', '9:16']);
    expect(image?.options.map((option) => option.value)).toEqual([
      '16:9',
      '4:3',
      '1:1',
      '3:4',
      '9:16',
    ]);
  });

  it('reads the panel once for every control that comes out of it', async () => {
    // Opening a node inspector resolves six of these at once. Each is its own
    // cache entry, so without the shared memo that is six opens of the same
    // settings drawer in a real browser.
    const deps = panelDeps();
    await Promise.all([
      resolveOptions('flow-video-duration', { credentialId: 'c1' }, deps),
      resolveOptions('flow-video-resolution', { credentialId: 'c1' }, deps),
      resolveOptions('flow-video-aspect_ratio', { credentialId: 'c1' }, deps),
      resolveOptions('flow-video-output_count', { credentialId: 'c1' }, deps),
      resolveOptions('flow-image-aspect_ratio', { credentialId: 'c1' }, deps),
      resolveOptions('flow-image-output_count', { credentialId: 'c1' }, deps),
    ]);
    await settle();

    const reads = deps.request.mock.calls.filter((call) =>
      String(call[0]).endsWith('/flow/v1/options'),
    );
    expect(reads).toHaveLength(1);
  });

  it('gives the panel read a signal long enough to finish it', async () => {
    // The default 20-second leash — right for a JSON model list — aborted this
    // every time, and the dropdown never upgraded past the fallback. The
    // signal and the request timeout must agree, since `callGateway` honours
    // whichever fires first.
    const deps = panelDeps();
    await resolveOptions('flow-video-duration', { credentialId: 'c1' }, deps);
    await settle();

    const read = deps.request.mock.calls.find((call) =>
      String(call[0]).endsWith('/flow/v1/options'),
    );
    expect((read?.[1] as { timeoutMs?: number }).timeoutMs).toBe(FLOW_OPTIONS_TIMEOUT_MS);
    expect((read?.[1] as { signal?: AbortSignal }).signal?.aborted).toBe(false);
  });

  it('says why the list is generic when the panel could not be read', async () => {
    // Still a usable dropdown — every value in it is one the gateway accepts —
    // but the operator is told the account's own settings are missing and why.
    const failing = panelDeps({
      http: {
        request: vi.fn(async () => {
          throw new Error('connect ECONNREFUSED');
        }),
      } as unknown as OptionSetDeps['http'],
    });
    await resolveOptions('flow-video-duration', { credentialId: 'c1' }, failing);
    await settle();
    clearDynamicResults();

    const result = await resolveOptions('flow-video-duration', { credentialId: 'c1' }, failing);
    expect(result?.options.length).toBeGreaterThan(0);
    expect(result?.notice).toMatch(/ECONNREFUSED/);
  });

  it('retries a failed read rather than staying generic for the whole TTL', async () => {
    // A session that came back must not leave every Flow dropdown generic for
    // five more minutes.
    const failing = panelDeps({
      http: {
        request: vi.fn(async () => {
          throw new Error('connect ECONNREFUSED');
        }),
      } as unknown as OptionSetDeps['http'],
    });
    await resolveOptions('flow-video-duration', { credentialId: 'c1' }, failing);
    await settle();
    clearDynamicResults();

    const recovered = panelDeps();
    await resolveOptions('flow-video-duration', { credentialId: 'c1' }, recovered);
    await settle();
    clearDynamicResults();

    const result = await resolveOptions('flow-video-duration', { credentialId: 'c1' }, recovered);
    expect(result?.notice).toBeUndefined();
    expect(result?.options.find((option) => option.value === '8')?.detail).toMatch(/currently/);
  });
});

/**
 * Every `optionsSource` a registered tool points at must resolve to a set.
 *
 * This is the cheap guard against the most expensive shape of typo in this
 * repo. A field whose `optionsSource` names nothing answers 404 on every open
 * of the node inspector, and nothing about that is loud: the dropdown is
 * simply empty, the node still saves, and the run fails later for a reason
 * that looks unrelated. `apiwrapper.*` pointed at `flow-video-model` for a
 * `GET /flow/v1/models` route that does not exist, and that is exactly how it
 * presented.
 *
 * It lives here rather than in `tool-sdk` because this is the only place that
 * holds both halves — the manifests and the registered sets.
 */
describe('every tool dropdown points at a set that exists', () => {
  it('resolves every optionsSource in every registered manifest', async () => {
    const { toolRegistry } = await import('@homelab/tool-registry');
    const names = new Set(optionSetNames());
    const missing: string[] = [];

    const walk = (node: unknown, toolId: string): void => {
      if (node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item, toolId);
        return;
      }
      const record = node as Record<string, unknown>;
      const hint = record['x-ui'] as { optionsSource?: unknown } | undefined;
      if (hint && typeof hint.optionsSource === 'string' && !names.has(hint.optionsSource)) {
        missing.push(`${toolId} → ${hint.optionsSource}`);
      }
      for (const value of Object.values(record)) walk(value, toolId);
    };

    for (const manifest of toolRegistry.manifests()) {
      walk(manifest.inputSchema, manifest.id);
    }

    expect(missing).toEqual([]);
    // Imports the whole registry cold — every tool package — which is seconds
    // on a machine busy with the rest of a turbo run.
  }, 30_000);

  it('sees the sources it is meant to be checking', () => {
    // A traversal that silently found nothing would pass the test above
    // forever. This is the canary for it.
    const names = new Set(optionSetNames());
    expect(names.has('antigravity-models')).toBe(true);
    expect(names.has('flow-image-aspect_ratio')).toBe(true);
    expect(names.has('timezones')).toBe(true);
  });
});
