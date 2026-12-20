import { AI_PROVIDERS, allModels, discoverModels, modelOptions, type AIProvider } from '@homelab/ai-providers';
import {
  FLOW_FALLBACK,
  FLOW_OPTIONS_TIMEOUT_MS,
  flowSettingOptions,
  readFlowOptions,
  type FlowOptions,
  type Gateway,
} from '@homelab/gateway-providers';
import { antigravityModels as listAntigravityModels } from '@homelab/antigravity';
import type { HttpClient } from '@homelab/tool-sdk';
import { describeKokoroVoice, KOKORO_SEED_VOICES, kokoroVoiceIds, type ModelDefinition } from '@homelab/shared';

/**
 * Named option sets a tool's field can point at with
 * `.meta({ 'x-ui': { control: 'searchable-select', optionsSource: 'timezones' } })`.
 *
 * Served rather than inlined into every tool manifest because the useful sets —
 * timezones, countries, a provider's model list — are large, shared by several
 * tools, and change without a deploy. Inlining 418 timezones into three
 * manifests would make `GET /tools` heavier than the page that renders it.
 *
 * There are two kinds, and the difference is where the answer comes from:
 *
 * - **Static.** Derived from the runtime's ICU data or from registered code.
 *   Cannot change while the process lives, so it is computed once and the
 *   *same array instance* is handed back forever.
 * - **Dynamic.** Fetched from a provider, usually scoped to a credential the
 *   operator has just picked in the field above. A model list is a property of
 *   an account, not of a tool, so there is no way to know it in advance — and
 *   for a catalogue that turns over as fast as these do, a list baked in at
 *   deploy time would be wrong within weeks.
 */

export interface Option {
  value: string;
  label: string;
  /** Optional secondary text, shown dimmed beside the label. */
  detail?: string;
}

export type OptionSet = () => Option[];

/**
 * IANA zones for the picker.
 *
 * `Intl.supportedValuesOf('timeZone')` is the right *source of a list* and the
 * wrong *validator*: this build lists `Asia/Calcutta` but not `Asia/Kolkata`,
 * and several other aliases are likewise absent. So the picker offers what the
 * runtime enumerates, plus the common aliases below, while validation stays
 * `new Intl.DateTimeFormat({ timeZone })` — which accepts every alias. A zone
 * typed by hand, or arriving in an imported workflow, therefore still works
 * even when the dropdown does not offer it.
 */
const COMMON_ALIASES = [
  'Asia/Kolkata',
  'Asia/Saigon',
  'Europe/Kiev',
  'America/Buenos_Aires',
  'Asia/Katmandu',
  'Asia/Rangoon',
  'Pacific/Honolulu',
  'UTC',
];

function timezones(): Option[] {
  const enumerated = Intl.supportedValuesOf('timeZone');
  const all = new Set<string>([...enumerated, ...COMMON_ALIASES.filter(isValidTimeZone)]);

  // localeCompare, not the default code-unit sort: the latter puts
  // "America/Port-au-Prince" before "America/Port_of_Spain" because `-` sorts
  // below `_`, which is not the order anyone scanning a dropdown expects.
  return [...all]
    .sort((a, b) => a.localeCompare(b))
    .map((zone) => ({
      value: zone,
      label: zone.replace(/_/g, ' '),
      detail: offsetLabel(zone),
    }));
}

export function isValidTimeZone(zone: string): boolean {
  try {
    // The constructor is the authority. List membership is not: see above.
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function offsetLabel(zone: string): string | undefined {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      timeZoneName: 'shortOffset',
    }).formatToParts(new Date());
    return parts.find((part) => part.type === 'timeZoneName')?.value;
  } catch {
    return undefined;
  }
}

function countries(): Option[] {
  const names = new Intl.DisplayNames(['en'], { type: 'region' });
  const codes: string[] = [];
  // A-Z × A-Z, keeping only what the runtime recognises as a real region.
  for (let first = 65; first <= 90; first += 1) {
    for (let second = 65; second <= 90; second += 1) {
      const code = String.fromCharCode(first, second);
      const label = names.of(code);
      if (label && label !== code) codes.push(code);
    }
  }
  return codes
    .map((code) => ({ value: code, label: names.of(code) ?? code, detail: code }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

function languages(): Option[] {
  const names = new Intl.DisplayNames(['en'], { type: 'language' });
  // The set people actually pick from. The full BCP-47 space is unbounded and
  // a 7,000-entry dropdown helps nobody.
  const codes = [
    'ar', 'bn', 'cs', 'da', 'de', 'el', 'en', 'es', 'fa', 'fi', 'fr', 'he', 'hi', 'hu', 'id',
    'it', 'ja', 'ko', 'ml', 'mr', 'nl', 'no', 'pa', 'pl', 'pt', 'ro', 'ru', 'sv', 'ta', 'te',
    'th', 'tr', 'uk', 'ur', 'vi', 'zh',
  ];
  return codes
    .map((code) => ({ value: code, label: names.of(code) ?? code, detail: code }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * Every model the registered AI providers offer.
 *
 * Sourced from the providers rather than hard-coded here, so adding a provider
 * adds its models to the node's dropdown with no second list to update.
 */
function aiModels(): Option[] {
  return allModels().map((model) => ({
    value: model.value,
    label: model.label,
    detail: model.detail,
  }));
}

const SETS: Record<string, OptionSet> = {
  timezones,
  'ai-models': aiModels,
  countries,
  languages,
};

/**
 * Computed once per process. Every set here is derived from the runtime's own
 * ICU data, which does not change while the process is alive, and rebuilding
 * the 418-entry timezone list on every keystroke of a searchable select would
 * be a self-inflicted performance problem.
 */
const cache = new Map<string, Option[]>();

export function optionSet(name: string): Option[] | null {
  if (!(name in SETS)) return null;
  const cached = cache.get(name);
  if (cached) return cached;

  const computed = SETS[name]!();
  cache.set(name, computed);
  return computed;
}

export function optionSetNames(): string[] {
  return [...Object.keys(SETS), ...Object.keys(DYNAMIC_SETS)].sort();
}

// ─── Dynamic sets ────────────────────────────────────────────────────────────

/** Query parameters the client sent, minus `q`. */
export type OptionParams = Readonly<Record<string, string | undefined>>;

export interface OptionSetDeps {
  http: HttpClient;
  /**
   * Opens a credential for a set that needs one.
   *
   * What it returns is plaintext. It is handed straight to a provider adapter
   * and never retained, never logged, and never put in a response — the same
   * discipline `ctx.credentials.get` follows in the worker, for the same
   * reason (docs/credentials.md).
   */
  resolveCredential(id: string): Promise<Record<string, string>>;
  /**
   * The ids of every credential of one type, oldest first.
   *
   * So a set can populate before a credential has been picked. It exists for
   * one case and one only: there is exactly one credential of the type, so
   * "which account's models?" has a single possible answer and asking is
   * ceremony. With none or several it declines to guess — see `gatewayOf`.
   *
   * Ids only. This must not become a second route to the credential list.
   */
  listCredentials(type: string): Promise<string[]>;
  /** The saved places (Settings → Places), for the `places` set. */
  listPlaces?(): Promise<{ homeId: string | null; places: Array<{ id: string; name: string; region?: string; country?: string; timezone: string }> }>;
}

export interface OptionResult {
  options: Option[];
  /**
   * Why the list is not what it ought to be — a provider that would not
   * answer, or a credential not yet chosen.
   *
   * Reported beside the dropdown rather than thrown. A set that cannot
   * populate must never block a save: an operator who reads "showing the
   * built-in list; Groq answered 503" can still finish configuring the
   * node, whereas a spinner that never resolves means they cannot.
   */
  notice?: string;
}

export type DynamicOptionSet = (
  params: OptionParams,
  deps: OptionSetDeps,
) => Promise<OptionResult>;

/**
 * One model set per registered AI provider — `groq-models`,
 * `cloudflare-models`, and so on.
 *
 * Generated from `AI_PROVIDERS` rather than written out, so adding a provider
 * adds its dropdown with no second list to keep in step. Same argument as
 * ADR 0008, one level down.
 *
 * A field points at one with:
 *
 * ```ts
 * ui(z.string(), {
 *   control: 'searchable-select',
 *   optionsSource: 'groq-models',
 *   optionsParams: { credentialId: 'apiKey' },
 * })
 * ```
 *
 * A provider whose `discovery` is `open` enumerates without a credential, so
 * its dropdown populates on a fresh install before anyone has pasted a key.
 * The rest need one and say so until it is chosen.
 */
function providerModelSets(): Record<string, DynamicOptionSet> {
  const sets: Record<string, DynamicOptionSet> = {};

  for (const provider of AI_PROVIDERS) {
    sets[`${provider.id}-models`] = providerModelSet(provider, (model) => model.capabilities.chat);
    // A speech dropdown only where the provider has something to put in it.
    // The chat set filters these out, because a TTS model in a chat node
    // answers with an error about modalities and nothing else.
    if (provider.models.some((model) => model.capabilities.tts)) {
      sets[`${provider.id}-tts-models`] = providerModelSet(provider, (model) => model.capabilities.tts);
    }
  }

  return sets;
}

function providerModelSet(provider: AIProvider, keep: (model: ModelDefinition) => boolean): DynamicOptionSet {
  const seed = () => modelOptions(provider.models.filter(keep));
  return async (params, deps) => {
    const credentialId = params['credentialId'];

    if (provider.discovery === 'keyed' && !credentialId) {
      // A guaranteed 401 is not worth the round trip, and "the provider did
      // not answer" would be the wrong thing to tell an operator whose only
      // problem is that they have not picked a credential yet.
      return {
        options: seed(),
        notice: `Choose a ${provider.label} credential to load the current model list.`,
      };
    }

    let credentials: Record<string, string> = {};
    if (credentialId) {
      try {
        credentials = await deps.resolveCredential(credentialId);
      } catch {
        // The credential was deleted, or is of the wrong type. The seed list
        // is still useful and the node's own validation will report the real
        // problem, so this says what it can and does not fail.
        return {
          options: seed(),
          notice: `Showing the built-in list — that ${provider.label} credential could not be opened.`,
        };
      }
    }

    const discovered = await discoverModels(provider, { http: deps.http, credentials });
    return {
      options: modelOptions(discovered.models.filter(keep)),
      ...(discovered.source === 'seed'
        ? {
            notice: discovered.error
              ? `Showing the built-in list — ${provider.label} did not answer (${discovered.error}).`
              : `Showing the built-in list for ${provider.label}.`,
          }
        : {}),
    };
  };
}

/**
 * The video models one Flow account can actually pick.
 *
 * Read from the gateway rather than listed here. Which models a Flow account
 * is offered depends on its tier and on whatever Google shipped this month, so
 * a literal list would be a second place the roster is described and would be
 * wrong for somebody within weeks. An account that cannot use Veo 3.1 simply
 * is not offered it.
 */
/**
 * Opens the gateway a model list should be read from.
 *
 * The `credentialId` param names the field beside the dropdown, and when the
 * operator has chosen one that is the answer. When they have not, and the lab
 * has exactly one gateway credential, that one is used — the alternative is a
 * dropdown that stays empty until a field further down the panel is filled in,
 * for a choice with one option.
 *
 * With two or more it stops and says so rather than reading a roster off an
 * arbitrary account. Note this is only ever *reading a list*: the credential a
 * node actually runs against is still assigned by the scheduler from the pool,
 * which is the one decision that must not be guessed (docs/adr/0018).
 */
async function gatewayOf(
  params: OptionParams,
  deps: OptionSetDeps,
  what: string,
): Promise<{ gateway: Gateway } | { notice: string }> {
  let credentialId = params['credentialId'];

  if (!credentialId) {
    const candidates = await deps.listCredentials('api-wrapper').catch(() => [] as string[]);
    if (candidates.length === 1) credentialId = candidates[0];
    else if (candidates.length === 0) {
      return {
        notice:
          'Add a gateway in Settings → Gateway to load ' + what + '.',
      };
    } else {
      return { notice: 'Choose an AI gateway credential to load ' + what + '.' };
    }
  }

  let credentials: Record<string, string>;
  try {
    credentials = await deps.resolveCredential(credentialId as string);
  } catch {
    return { notice: 'That gateway credential could not be opened.' };
  }

  const baseUrl = (credentials['baseUrl'] ?? '').trim().replace(/\/+$/, '');
  if (!baseUrl) return { notice: 'That gateway credential has no base URL.' };

  return { gateway: { baseUrl, apiKey: (credentials['apiKey'] ?? '').trim() } };
}

/**
 * A leash on a gateway read, because a node inspector is waiting on it.
 *
 * Twenty seconds suits a JSON route — a model list is one authenticated call to
 * a page session that is already warm. It does **not** suit reading Flow's
 * settings panel, which opens the project, leaves agent mode and expands the
 * settings drawer in a real browser: measured well past two minutes on a cold
 * profile. The default aborted it every time, and the dropdown reported a
 * timeout rather than the account's values.
 *
 * So the caller states it. The signal and the request timeout have to agree —
 * `callGateway` honours whichever fires first, and a signal shorter than the
 * timeout makes the timeout decorative.
 */
function gatewayDeps(deps: OptionSetDeps, timeoutMs = 20_000) {
  return { http: deps.http, signal: AbortSignal.timeout(timeoutMs) };
}

/**
 * What this Flow account's composer is offering, per control.
 *
 * Not a model list — the gateway has no route for one. This is the thing that
 * actually decides a clip: the frame shape, the clip length, the render
 * resolution and how many variations one submission produces. Read from the
 * live panel, so an account on a different tier sees its own values rather
 * than a list somebody wrote down once.
 *
 * The field keeps its own `enum` as well, and that is deliberate: it is what
 * validates an imported graph with no gateway to ask, and what
 * `coerceEnum` uses to turn the dropdown's `"4"` back into the number 4. The
 * live list adds which values this account really has, and which one an
 * untouched field will inherit.
 */
function flowSettingSet(mode: 'video' | 'image', control: string): DynamicOptionSet {
  return async (params, deps) => {
    const fallback = FLOW_FALLBACK[mode][control];

    const opened = await gatewayOf(params, deps, "this Flow account's settings");
    if ('notice' in opened) {
      // No gateway resolved yet — no credential chosen on the node (the
      // common case, since the scheduler assigns one at run time and this
      // field is deliberately left optional), or more than one candidate to
      // guess between. The dropdown was still emptied out here: a searchable
      // select with zero options and a footnote reads as broken, not as
      // "pick a credential first" — and the fallback list is exactly the
      // values the request accepts regardless of which account runs it, so
      // there is no reason to withhold it just because the account is
      // unknown yet.
      return fallback
        ? { options: flowSettingOptions(control, fallback), notice: opened.notice }
        : { options: [], notice: opened.notice };
    }

    // Never blocks. A read of the panel is started if one is not already warm,
    // and this answers from the fallback meanwhile — because a dropdown that
    // takes three minutes to populate is worse than one that is merely
    // generic, and the fallback is what the gateway accepts anyway.
    const panel = flowOptions(opened.gateway, deps);
    const live = panel.ready?.[mode]?.[control];
    if (live?.options.length) return { options: flowSettingOptions(control, live) };

    if (!fallback) {
      return {
        options: [],
        notice: `Flow's ${mode} composer has no ${control.replace('_', ' ')}.`,
      };
    }

    return {
      options: flowSettingOptions(control, fallback),
      notice: panel.failed
        ? `Showing the standard values — Flow's composer could not be read (${panel.failed}).`
        : "Showing the standard values. Reading this account's composer — reopen shortly to see which value it is currently set to.",
    };
  };
}

/**
 * How long a fetched list is reused.
 *
 * Five minutes: long enough that opening a node inspector, changing three
 * fields and reopening it does not re-fetch four times; short enough that a
 * newly granted model shows up without restarting the API. Keyed by the
 * parameters as well as the name, because two credentials for the same
 * provider are two different accounts with two different lists.
 */
const DYNAMIC_TTL_MS = 5 * 60_000;

/**
 * One read of the panel, shared by every control that comes out of it, and
 * never waited on.
 *
 * Two problems in one place. Opening a node inspector resolves six of these
 * sets at once and each is its own cache entry, so without sharing, showing one
 * node's settings would drive a real browser through six opens of the same
 * drawer. And the read itself is slow — it opens the project, leaves agent
 * mode and expands the settings drawer, twice, once per mode — so blocking a
 * dropdown on it would replace an instant generic list with a three-minute
 * wait.
 *
 * So this returns what it *has*: the last completed read if one is warm, or
 * nothing while a read is in flight. The caller fills in from `FLOW_FALLBACK`
 * meanwhile and says so. By the second open the real list is there.
 *
 * Keyed on the gateway's base URL rather than the credential id: two
 * credentials pointing at the same gateway are the same composer.
 */
interface FlowPanel {
  /** The last completed read, if one has landed. */
  ready?: FlowOptions;
  /** Why the last attempt failed, for the notice. Cleared by a success. */
  failed?: string;
  startedAt: number;
  reading?: Promise<unknown>;
}

const flowPanel = new Map<string, FlowPanel>();

function flowOptions(gateway: Gateway, deps: OptionSetDeps): FlowPanel {
  const existing = flowPanel.get(gateway.baseUrl) ?? { startedAt: 0 };
  flowPanel.set(gateway.baseUrl, existing);

  const fresh = Date.now() - existing.startedAt < DYNAMIC_TTL_MS;
  if (existing.reading || fresh) return existing;

  existing.startedAt = Date.now();
  existing.reading = readFlowOptions(gatewayDeps(deps, FLOW_OPTIONS_TIMEOUT_MS), gateway)
    .then((options) => {
      existing.ready = options;
      delete existing.failed;
    })
    .catch((cause: unknown) => {
      // Kept, not thrown: nothing is awaiting this, and an unhandled rejection
      // from a dropdown refresh must not reach the process. The reason is what
      // the next open shows instead of an unexplained generic list.
      existing.failed = cause instanceof Error ? cause.message : String(cause);
      // Retry sooner than the TTL — a session that came back should not leave
      // every dropdown generic for five more minutes.
      existing.startedAt = 0;
    })
    .finally(() => {
      delete existing.reading;
    });

  return existing;
}

/**
 * The Pages a Facebook connection manages, read from what the connect stored.
 *
 * No request: the Page list is read once, when the operator connects, along
 * with the Page tokens that never expire — so the dropdown is instant and
 * works even if Meta is having a bad hour. A Page added since then needs a
 * Connect, and the notice says so.
 */
const facebookPages: DynamicOptionSet = async (params, deps) => {
  const credentialId = params['credentialId'];
  if (!credentialId) return { options: [], notice: 'Choose the Facebook account first.' };
  try {
    const values = await deps.resolveCredential(credentialId);
    const pages = JSON.parse(values['pages'] ?? '[]') as Array<{ id: string; name: string; followers?: string }>;
    if (pages.length === 0) {
      return { options: [], notice: 'This connection has no Pages. Press Connect on it in Settings and tick your Pages.' };
    }
    return {
      options: pages.map((page) => ({
        value: page.id,
        label: page.name,
        ...(page.followers ? { detail: `${Number(page.followers).toLocaleString('en')} followers` } : {}),
      })),
      notice: 'A Page added since you connected needs Connect pressed again.',
    };
  } catch (cause) {
    return { options: [], notice: `Could not read this connection's Pages — ${(cause as Error).message}` };
  }
};

/**
 * The voices one Kokoro server has, read from it.
 *
 * Kokoro-FastAPI answers `GET /v1/audio/voices` with `{ voices: [...] }` (ids, or
 * objects with an id from 0.9 on) and
 * no authentication by default. Without a credential the seed list stands in,
 * so a node dropped on the canvas is fillable before the server is chosen.
 */
const kokoroVoices: DynamicOptionSet = async (params, deps) => {
  const seed = KOKORO_SEED_VOICES.map((voice) => ({ value: voice, label: describeKokoroVoice(voice), detail: voice }));
  const credentialId = params['credentialId'];
  if (!credentialId) return { options: seed, notice: 'Choose the Kokoro server to read its voice list.' };
  try {
    const values = await deps.resolveCredential(credentialId);
    const baseUrl = (values['baseUrl'] ?? '').replace(/\/+$/, '');
    if (!baseUrl) return { options: seed, notice: 'That Kokoro credential has no base URL.' };
    const response = await deps.http.request(`${baseUrl}/v1/audio/voices`, {
      method: 'GET',
      headers: values['apiKey'] ? { authorization: `Bearer ${values['apiKey']}` } : {},
      timeoutMs: 15_000,
      maxResponseBytes: 1024 * 1024,
    });
    if (response.status !== 200) {
      return { options: seed, notice: `Showing the built-in voices — Kokoro answered ${response.status}.` };
    }
    const voices = kokoroVoiceIds(JSON.parse((response.body ?? Buffer.alloc(0)).toString('utf8')));
    if (voices.length === 0) return { options: seed, notice: 'Kokoro listed no voices; showing the built-in ones.' };
    return { options: voices.map((voice) => ({ value: voice, label: describeKokoroVoice(voice), detail: voice })) };
  } catch (cause) {
    return { options: seed, notice: `Showing the built-in voices — Kokoro did not answer (${(cause as Error).message}).` };
  }
};

const TIKTOK_PRIVACY_LABELS: Record<string, string> = {
  SELF_ONLY: 'Only me (private)',
  MUTUAL_FOLLOW_FRIENDS: 'Friends',
  FOLLOWER_OF_CREATOR: 'Followers',
  PUBLIC_TO_EVERYONE: 'Everyone',
};

/**
 * The privacy levels this TikTok account may post with right now.
 *
 * TikTok requires the choice to come from `creator_info`, not from a fixed
 * list, and an unaudited app gets `SELF_ONLY` whatever the account allows —
 * so the account's own answer is the only honest dropdown.
 */
const tiktokPrivacy: DynamicOptionSet = async (params, deps) => {
  const fallback = [{ value: 'SELF_ONLY', label: TIKTOK_PRIVACY_LABELS['SELF_ONLY']! }];
  const credentialId = params['credentialId'];
  if (!credentialId) return { options: fallback, notice: 'Choose the TikTok account to see its options.' };
  try {
    const values = await deps.resolveCredential(credentialId);
    const response = await deps.http.request('https://open.tiktokapis.com/v2/post/publish/creator_info/query/', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${values['accessToken'] ?? ''}`,
        'content-type': 'application/json; charset=UTF-8',
      },
      body: '{}',
      timeoutMs: 15_000,
    });
    const body = JSON.parse((response.body ?? Buffer.alloc(0)).toString('utf8') || '{}') as {
      data?: { privacy_level_options?: string[]; creator_nickname?: string };
      error?: { code?: string; message?: string };
    };
    if (body.error?.code && body.error.code !== 'ok') {
      return { options: fallback, notice: `TikTok: ${body.error.message ?? body.error.code}` };
    }
    const levels = body.data?.privacy_level_options ?? [];
    return {
      options: levels.map((level) => ({ value: level, label: TIKTOK_PRIVACY_LABELS[level] ?? level })),
      ...(levels.length === 1 && levels[0] === 'SELF_ONLY'
        ? { notice: 'Only private posting is available until your TikTok app passes its audit.' }
        : {}),
    };
  } catch (cause) {
    return { options: fallback, notice: `Could not ask TikTok — ${(cause as Error).message}` };
  }
};

/**
 * Antigravity's model registry, read locally.
 *
 * No request and no credential: the list lives in
 * `@cortexkit/antigravity-auth-core` and the lab reads it from memory. That is
 * why it is not scoped to an account — **what an account is entitled to is a
 * different question**, and there is no route that answers it. So the dropdown
 * offers everything Antigravity knows about and the notice says the account
 * may be refused; a model that turns out not to be available fails with
 * Google's own reason rather than being silently absent from the list.
 *
 * The reasoning efforts ride in `detail`, so an operator can see before
 * choosing whether Fast/Deep will be offered at all — the node refuses an
 * effort the model does not advertise rather than quietly running at another.
 */
const antigravityModels: DynamicOptionSet = async () => {
  const models = listAntigravityModels();

  if (models.length === 0) {
    return {
      options: [],
      notice: 'Antigravity reported no models. Its registry ships with the client library.',
    };
  }

  return {
    options: models.map((model) => ({
      value: model.id,
      label: model.label,
      detail: model.reasoningLabel,
    })),
    notice:
      'Every model Antigravity publishes. Whether an account may use one is per account, and only a run finds out.',
  };
};

/**
 * The operator's saved places, home first. Never cached: a place added in
 * Settings must be in the next dropdown opened, not the one after five minutes.
 */
const places: DynamicOptionSet = async (_params, deps) => {
  const saved = (await deps.listPlaces?.()) ?? { homeId: null, places: [] };
  if (saved.places.length === 0) {
    return { options: [], notice: 'No places saved yet — add one in Settings → Places.' };
  }
  const home = saved.places.find((place) => place.id === saved.homeId) ?? saved.places[0];
  const ordered = [home!, ...saved.places.filter((place) => place !== home)];
  return {
    options: ordered.map((place) => ({
      value: place.id,
      label: place === home ? `Home · ${place.name}` : place.name,
      detail: [place.region, place.country, place.timezone].filter(Boolean).join(' · '),
    })),
  };
};

const UNCACHED_SETS = new Set(['places']);

const DYNAMIC_SETS: Record<string, DynamicOptionSet> = {
  places,
  'facebook-pages': facebookPages,
  'tiktok-privacy': tiktokPrivacy,
  'kokoro-voices': kokoroVoices,
  ...providerModelSets(),
  // Six names, one read of the panel. Video and image are separate because
  // they genuinely differ — image offers five frame shapes where video offers
  // two, and image has neither a duration nor a resolution.
  'flow-video-duration': flowSettingSet('video', 'duration'),
  'flow-video-resolution': flowSettingSet('video', 'resolution'),
  'flow-video-aspect_ratio': flowSettingSet('video', 'aspect_ratio'),
  'flow-video-output_count': flowSettingSet('video', 'output_count'),
  'flow-image-aspect_ratio': flowSettingSet('image', 'aspect_ratio'),
  'flow-image-output_count': flowSettingSet('image', 'output_count'),
  'antigravity-models': antigravityModels,
};

interface CachedResult {
  result: OptionResult;
  expiresAt: number;
}

const dynamicCache = new Map<string, CachedResult>();

function cacheKey(name: string, params: OptionParams): string {
  const entries = Object.entries(params)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `${name}?${entries.map(([key, value]) => `${key}=${value}`).join('&')}`;
}

export function isDynamicOptionSet(name: string): boolean {
  return name in DYNAMIC_SETS;
}

/**
 * Resolves any set, static or dynamic, to its options.
 *
 * Returns null only for a name nobody registered — which is a 404 rather than
 * an empty list, because an empty list looks like "this provider has no
 * models" and a typo in a tool's `optionsSource` should not read that way.
 */
export async function resolveOptions(
  name: string,
  params: OptionParams,
  deps: OptionSetDeps,
): Promise<OptionResult | null> {
  const staticSet = optionSet(name);
  if (staticSet) return { options: staticSet };

  const dynamic = DYNAMIC_SETS[name];
  if (!dynamic) return null;

  const key = cacheKey(name, params);
  const cached = UNCACHED_SETS.has(name) ? undefined : dynamicCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.result;

  try {
    const result = await dynamic(params, deps);
    if (!UNCACHED_SETS.has(name)) dynamicCache.set(key, { result, expiresAt: Date.now() + DYNAMIC_TTL_MS });
    return result;
  } catch (error) {
    // `discoverModels` already absorbs a provider failure into a seed list, so
    // reaching here means something less expected. It is still not worth a
    // 500: the node inspector wants a dropdown, not an incident.
    return {
      options: [],
      notice: error instanceof Error ? error.message : 'Could not load these options.',
    };
  }
}

/**
 * Drops every cached dynamic list. Used by the tests, and after a rotation.
 *
 * Both caches. The Flow panel memo sits in front of `dynamicCache` rather than
 * inside it — one browser read feeding six sets — so clearing only the outer
 * one would leave a stale composer answering every dropdown for its whole TTL.
 */
export function clearOptionCache(): void {
  clearDynamicResults();
  flowPanel.clear();
}

/**
 * Drops the resolved lists but keeps what was expensive to obtain.
 *
 * The two caches are not the same kind of thing. `dynamicCache` holds a set's
 * answer; `flowPanel` holds one read of a browser that takes minutes. Clearing
 * only the former is "ask the sets again with what you already know" — which is
 * what a second open of a node inspector does, and the only way to observe a
 * dropdown upgrading from the fallback to the account's own values.
 */
export function clearDynamicResults(): void {
  dynamicCache.clear();
}
