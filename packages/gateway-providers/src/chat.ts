import { ToolPermanentError, type ToolContext } from '@homelab/tool-sdk';
import { callGateway, GEMINI_CHAT_TIMEOUT_MS, type Gateway } from './gateway.js';

/**
 * Asking a Gemini account to write something, and reading whatever a gateway
 * route calls its citations.
 *
 * This file used to front five chat providers. Four of those nodes went on
 * 2026-09-18, when text generation collapsed onto Antigravity, and Google AI
 * Mode went with its Chrome extension on 2026-09-19. What remains is the one
 * place the lab still asks the gateway for words — the Gemini rewrite that
 * rescues a refused clip (`tools/gateway/src/refusal.ts`) — and the citation
 * normaliser the research node shares with it.
 */

/** What the lab's chat nodes return, whichever provider answered. */
export interface GatewayAnswer {
  text: string;
  model: string;
  /**
   * The gateway's server-side conversation this turn was stored in, when one
   * was used — pass it back to continue. Kept on the shared shape so a graph
   * can swap one chat node for another without every binding changing.
   */
  conversationId: string | null;
  sources: GatewaySource[];
  /** Which of the provider's accounts answered, when the gateway said. */
  account: string | null;
}

/**
 * A cited page, in the shape the repo's search tools already emit
 * (`packages/search-providers`' `SearchResult`), so a graph can bind a research
 * node's sources into anything that already consumes search results.
 *
 * The field names are copied deliberately rather than the type imported: a
 * provider package depends on `shared` and `tool-sdk` and on nothing else in
 * the repo, and one shared "citation" type across two unrelated seams would
 * couple them for no benefit.
 */
export interface GatewaySource {
  title: string;
  url: string;
  snippet: string;
  source: string;
  publishedAt: string | null;
}

/**
 * One citation as some provider spelled it.
 *
 * Four spellings across five providers: the trio's `{text, href}`, AI Mode's
 * `{text, href, published}`, and Gemini research's `{id, title, url}`. Rather
 * than a normaliser per provider, the union of the field names is accepted and
 * the first one present wins.
 */
interface Link {
  text?: string | null;
  title?: string | null;
  href?: string | null;
  url?: string | null;
  published?: string | null;
  id?: string | number | null;
}

/** The host, for the dimmed line under a citation. Never throws on junk. */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/**
 * Normalises whatever a provider calls its citations.
 *
 * The trio call them `links`, Google AI Mode calls them `citations` and adds a
 * `published` string, and Gemini's research job calls them `sources` with a
 * `title`. All three arrive here.
 */
export function normaliseSources(links: readonly Link[] | undefined | null): GatewaySource[] {
  if (!links) return [];
  return links
    .map((link) => {
      const url = (link.href ?? link.url ?? '').trim();
      // Collapsed, because a citation's text is scraped from a rendered page
      // and arrives carrying its neighbours: ChatGPT's link labels come through
      // as "Space\n+1", the "+1" being the badge for the citations it grouped
      // underneath. A multi-line title makes every run view ragged.
      const title = (link.text ?? link.title ?? '').replace(/\s+/g, ' ').trim();
      return {
        title: title || url,
        url,
        snippet: '',
        source: hostOf(url),
        publishedAt: (link.published ?? null) || null,
      };
    })
    .filter((source) => source.url !== '');
}

/** The three aliases Gemini's own request schema accepts. Nothing else. */
export type GeminiTextModel = 'gemini-pro' | 'gemini-flash' | 'gemini-flash-lite';

export interface GeminiGeneration extends GatewayAnswer {
  /** Gemini returns its reasoning alongside the answer. */
  thoughts: string | null;
  assets: { kind: string; url: string }[];
}

export async function geminiGenerate(
  ctx: ToolContext,
  gateway: Gateway,
  options: { prompt: string; model: GeminiTextModel; account?: string | undefined; timeoutMs?: number },
): Promise<GeminiGeneration> {
  const body = await callGateway<{
    text?: string | null;
    model?: string | null;
    thoughts?: string | null;
    metadata?: string[];
    assets?: { kind: string; url: string }[];
    account?: string | null;
  }>(ctx, gateway, {
    wrapper: 'gemini',
    path: '/v1/generate',
    body: { prompt: options.prompt, model: options.model, ...(options.account ? { account: options.account } : {}) },
    timeoutMs: options.timeoutMs ?? GEMINI_CHAT_TIMEOUT_MS,
  });

  const text = body.text ?? '';
  requireAnswer(text, 'gemini');

  return {
    text,
    model: body.model ?? options.model,
    // Gemini's web app has no conversation handle behind this route.
    conversationId: null,
    sources: [],
    account: body.account ?? null,
    thoughts: body.thoughts ?? null,
    assets: body.assets ?? [],
  };
}

/**
 * An empty answer is a failure, not an answer.
 *
 * A driven web app returns "" when the page never rendered a reply — a
 * challenge, a silent sign-out, a layout change. Passing that downstream as a
 * successful empty string is how a whole workflow completes having done
 * nothing.
 */
export function requireAnswer(text: string, wrapper: string): void {
  if (text.trim() !== '') return;
  throw new ToolPermanentError(`${wrapper} returned an empty answer.`, undefined, {
    remediation: `Open ${wrapper}'s page on the gateway machine and check the account is signed in and not being challenged, then run the node again.`,
  });
}
