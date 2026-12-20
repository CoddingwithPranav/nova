import { credentialTypeSpec, kokoroVoiceIds, type PoolLanes } from '@homelab/shared';
import {
  AccountAccessError,
  AccountAuthenticationError,
  AntigravityGateway,
  credentialAccountStore,
} from '@homelab/antigravity';
import { gatewayHealth, suggestedLaneSlots } from '@homelab/gateway-providers';
import type { HttpClient } from '@homelab/tool-sdk';
import {
  fetchAccountIdentity,
  hasAccountIdentity,
  META_GRAPH_VERSION,
  type AccountIdentity,
} from './account-identity.js';

/**
 * Per-type "does this actually work" probes, behind one signature.
 *
 * A credential the operator has typed but never used is a workflow that fails
 * at 3am for a reason nobody sees until then. The probe is the cheapest call
 * the provider offers that proves the secret is accepted — never one that
 * spends quota or sends anything.
 *
 * A type with no probe reports `unsupported` rather than a false pass: claiming
 * an untested key works would be worse than admitting we cannot tell.
 */

export interface ProbeResult {
  ok: boolean;
  message: string;
  /**
   * What the provider says it can run at once, for a type with lanes. The
   * operator applies it from the settings form; a probe never writes it,
   * because a lane deliberately set to 0 must survive a Test.
   */
  suggestedPoolLanes?: PoolLanes;
  /** Who the account is, for a social type — written back by the caller. */
  identity?: AccountIdentity;
}

export type CredentialProbe = (
  values: Readonly<Record<string, string>>,
  signal: AbortSignal,
) => Promise<ProbeResult>;

const PROBE_TIMEOUT_MS = 10_000;

const PROBES: Record<string, CredentialProbe> = {
  groq: async (values, signal) => {
    // Listing models is Groq's cheapest authenticated call: it spends no
    // tokens and answers 401 for a bad key.
    const response = await fetch('https://api.groq.com/openai/v1/models', {
      headers: { authorization: `Bearer ${values['apiKey'] ?? ''}` },
      signal,
    });
    if (response.ok) {
      const body = (await response.json()) as { data?: unknown[] };
      return { ok: true, message: `Key accepted — ${body.data?.length ?? 0} models available` };
    }
    return { ok: false, message: describeHttp(response.status, 'Groq') };
  },

  gemini: async (values, signal) => {
    // The model list is the cheapest authenticated call: no tokens, and a
    // bad key is a 400 "API key not valid" rather than a 401.
    const response = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=100', {
      headers: { 'x-goog-api-key': values['apiKey'] ?? '' },
      signal,
    });
    if (response.ok) {
      const body = (await response.json()) as { models?: Array<{ name?: string }> };
      const models = body.models ?? [];
      const speaking = models.filter((model) => /-tts\b/.test(model.name ?? '')).length;
      return { ok: true, message: `Key accepted — ${models.length} models, ${speaking} of them speech` };
    }
    if (response.status === 400) return { ok: false, message: 'Gemini rejected the key (400) — it is not one AI Studio issued' };
    return { ok: false, message: describeHttp(response.status, 'Gemini') };
  },

  kokoro: async (values, signal) => {
    const baseUrl = (values['baseUrl'] ?? '').replace(/\/+$/, '');
    if (!baseUrl) return { ok: false, message: 'No base URL' };
    const response = await fetch(`${baseUrl}/v1/audio/voices`, {
      headers: values['apiKey'] ? { authorization: `Bearer ${values['apiKey']}` } : {},
      signal,
    });
    if (response.ok) {
      const voices = kokoroVoiceIds(await response.json()).length;
      return {
        ok: true,
        message: `Reachable — ${voices} voices. The worker reaches it through its own guard: a private hostname must be in HTTP_ALLOWED_HOSTS.`,
      };
    }
    return { ok: false, message: describeHttp(response.status, 'Kokoro') };
  },

  antigravity: async (values, signal) => {
    // A quota read is the only check worth making, and the reason is the whole
    // lesson of this integration: **OAuth success is not model access.** An
    // account can refresh its token and resolve its project and still be
    // refused at generation, so "the credential is valid" and "this account
    // can generate" are different questions and only the second one matters.
    // It spends no generation quota — it reads a summary.
    void signal;
    const store = credentialAccountStore('probe', values);
    const gateway = new AntigravityGateway(store, undefined, { minIntervalMs: 0 });

    try {
      const summary = (await gateway.quota('probe')) as {
        summary?: { groups?: { displayName?: string }[] };
      };
      const groups = summary.summary?.groups ?? [];
      const who = values['email'] ?? 'Account';
      return {
        ok: true,
        message: groups.length
          ? `${who} can generate — quota for ${groups.map((group) => group.displayName ?? '?').join(', ')}`
          : `${who} answered, but reported no quota groups. It may not be entitled to Antigravity.`,
      };
    } catch (error) {
      if (error instanceof AccountAccessError) {
        return {
          ok: false,
          message:
            'Google refused this account rather than the request: it is not entitled to Antigravity. Reconnecting will not change that — connect a different account.',
        };
      }
      if (error instanceof AccountAuthenticationError) {
        return {
          ok: false,
          message:
            "Google would not accept this account's saved session. Press Connect Google on the Antigravity page to reconnect it.",
        };
      }
      // Anything else is Google unreachable or answering in a shape we do not
      // recognise, which is not the credential's fault. Saying so beats
      // marking a working account failed.
      return {
        ok: false,
        message: `Antigravity could not be reached: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  },

  'api-wrapper': async (values, signal) => {
    // `GET /gemini/v1/models` is the cheapest *authenticated* route the gateway
    // has: it is a static list, it spends no provider quota, and it sits behind
    // the same `x-api-key` dependency every generation route does. `/health` is
    // deliberately not the key check — it is unprotected, so a wrong key would
    // pass. Once the key is accepted, `/health` and each provider's account
    // roster say what is actually signed in, and what the lanes should be.
    const baseUrl = (values['baseUrl'] ?? '').replace(/\/+$/, '');
    if (!baseUrl) return { ok: false, message: 'No base URL is configured' };

    const key = values['apiKey'] ?? '';
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/gemini/v1/models`, {
        ...(key ? { headers: { 'x-api-key': key } } : {}),
        signal,
      });
    } catch (cause) {
      return {
        ok: false,
        message: `The gateway did not answer at ${baseUrl} — ${(cause as Error).message}`,
      };
    }

    if (response.status === 401 || response.status === 403) {
      // The gateway's `code` is the contract, not its status (docs/integration.md
      // §A7): `signed_out` is a 401 too — Gemini's models route answers it
      // when no Google session is loaded, which is every fresh server before
      // its first import — and that is a working key on an empty gateway,
      // not a rejected one.
      const code = await response
        .clone()
        .json()
        .then((body: unknown) => (body as { code?: string } | null)?.code)
        .catch(() => undefined);
      if (code !== 'signed_out') return { ok: false, message: 'The gateway rejected the API key' };
    }
    if (!response.ok && response.status !== 503 && response.status !== 401) {
      return { ok: false, message: describeHttp(response.status, 'the gateway') };
    }

    // The key was accepted (a 503 here is a provider session, not auth). Now
    // the roster: which providers are usable, and how many at once.
    try {
      const health = await gatewayHealth(
        { http: fetchClient(), signal },
        { baseUrl, apiKey: key },
      );
      const lines: string[] = [];
      for (const state of Object.values(health.providers)) {
        if (state.signedOut) lines.push(`${state.name}: signed out`);
        else if (!state.known) lines.push(`${state.name}: unknown (${state.detail ?? 'no answer'})`);
        else if (!state.ready && state.accounts.length === 0) {
          lines.push(`${state.name}: ${state.detail ? 'not ready' : 'unknown'}`);
        } else {
          const credits =
            state.wrapper === 'flow' && health.flowCredits !== null
              ? ` (${health.flowCredits}${health.flowCreditsComplete ? '' : '+'} credits)`
              : '';
          lines.push(
            `${state.name}: ${state.usable} ready${state.accounts.length > state.usable ? ` of ${state.accounts.length}` : ''}${credits}`,
          );
        }
      }
      const suggested = suggestedLaneSlots(health);
      const anyUsable = Object.values(health.providers).some((state) => state.usable > 0 || state.ready);
      return {
        ok: anyUsable,
        message: anyUsable
          ? `Gateway reachable. ${lines.join(' · ')}`
          : `Gateway reachable and the key was accepted, but no provider is signed in. ${lines.join(' · ')}`,
        suggestedPoolLanes: suggested,
      };
    } catch (cause) {
      return {
        ok: true,
        message: `Gateway reachable at ${baseUrl}, but its roster could not be read: ${(cause as Error).message}`,
      };
    }
  },

  maileroo: async (values, signal) => {
    // No dedicated verify endpoint, so this posts an intentionally invalid
    // send and reads the *kind* of rejection: 401/403 means the key is wrong,
    // anything else means the key was accepted and the payload was not.
    const response = await fetch('https://smtp.maileroo.com/api/v2/emails', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': values['apiKey'] ?? '' },
      body: JSON.stringify({}),
      signal,
    });
    if (response.status === 401 || response.status === 403) {
      return { ok: false, message: 'Maileroo rejected the API key' };
    }
    return { ok: true, message: 'API key accepted' };
  },
};

/**
 * A social account's test: ask the provider whose token this is.
 *
 * Facebook's is checked through its Page tokens rather than the login's. The
 * user token lapses after 60 days and nothing publishes with it; the Page
 * tokens read with it do not lapse, so a test that failed on the user token
 * would call a working credential broken.
 */
async function probeSocial(
  type: string,
  values: Readonly<Record<string, string>>,
  signal: AbortSignal,
): Promise<ProbeResult> {
  if (!values['accessToken']) {
    return { ok: false, message: 'Not connected yet — press Connect.' };
  }

  if (type === 'facebook-pages') {
    let tokens: Record<string, string> = {};
    try {
      tokens = JSON.parse(values['pageTokens'] ?? '{}') as Record<string, string>;
    } catch {
      // Treated as none.
    }
    const ids = Object.keys(tokens);
    if (ids.length === 0) return { ok: false, message: 'No Pages on this connection — press Connect.' };
    const names: string[] = [];
    for (const pageId of ids) {
      const response = await fetch(
        `https://graph.facebook.com/${META_GRAPH_VERSION}/${pageId}?fields=name&access_token=${encodeURIComponent(tokens[pageId] ?? '')}`,
        { signal },
      );
      if (!response.ok) return { ok: false, message: describeHttp(response.status, `Facebook (Page ${pageId})`) };
      names.push(String(((await response.json()) as { name?: string }).name ?? pageId));
    }
    return { ok: true, message: `Page tokens accepted — ${names.join(', ')}` };
  }

  const identity = await fetchAccountIdentity(type, values, signal);
  if (!identity) return { ok: false, message: 'No test for this account type' };
  const expiresAt = values['expiresAt'];
  const days = expiresAt ? Math.floor((Date.parse(expiresAt) - Date.now()) / 86_400_000) : null;
  // A refresh-token provider's access token is hours long and renewed on use;
  // only a 60-day token's remaining life is worth saying.
  const lifetime = type === 'instagram' && days !== null ? ` · token renews itself, ${days} days left` : '';
  return { ok: true, message: `${identity.summary}${lifetime}`, identity };
}

export async function probeCredential(
  type: string,
  values: Readonly<Record<string, string>>,
): Promise<ProbeResult & { supported: boolean }> {
  const probe =
    PROBES[type] ?? (hasAccountIdentity(type) ? (v: typeof values, s: AbortSignal) => probeSocial(type, v, s) : undefined);
  if (!probe) {
    const label = credentialTypeSpec(type)?.label ?? type;
    return {
      supported: false,
      ok: false,
      message: `${label} has no connection test — it is verified the first time a node uses it.`,
    };
  }

  const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  try {
    return { supported: true, ...(await probe(values, signal)) };
  } catch (cause) {
    const error = cause as Error;
    if (error.name === 'TimeoutError' || error.name === 'AbortError') {
      return { supported: true, ok: false, message: 'The provider did not answer within 10 seconds' };
    }
    // The message can carry a hostname but never the secret — the value is
    // only ever sent as a header, and fetch does not echo headers into errors.
    return { supported: true, ok: false, message: `Could not reach the provider: ${error.message}` };
  }
}

function describeHttp(status: number, provider: string): string {
  if (status === 401 || status === 403) return `${provider} rejected the key (${status})`;
  if (status === 429) return `${provider} is rate limiting this key (429) — the key itself looks valid`;
  if (status >= 500) return `${provider} is having trouble (${status}); try again shortly`;
  return `${provider} answered ${status}`;
}

/**
 * The `HttpClient` shape the gateway package wants, over `fetch`.
 *
 * The API has no guarded client of its own for a probe — the operator typed
 * this URL a moment ago and is looking at the result — so the minimum adapter:
 * the same status/headers/body the worker's client returns, none of its SSRF
 * policy. Never used for anything but this probe.
 */
export function fetchClient(): HttpClient {
  return {
    async request(url, options = {}) {
      const startedAt = Date.now();
      const response = await fetch(url, {
        method: options.method ?? 'GET',
        ...(options.headers ? { headers: options.headers } : {}),
        ...(typeof options.body === 'string' ? { body: options.body } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const headers: Record<string, string> = {};
      response.headers.forEach((value, name) => {
        headers[name] = value;
      });
      return {
        status: response.status,
        statusText: response.statusText,
        headers,
        body: Buffer.from(await response.arrayBuffer()),
        url: response.url,
        redirects: [],
        durationMs: Date.now() - startedAt,
      };
    },
  };
}
