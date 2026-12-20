import { z } from 'zod';
import { credential, defineTool, ui, type ToolContext } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import { antigravityCredentialField, askAntigravity } from '@homelab/antigravity';
import { searchProvider } from '@homelab/search-providers';
import { parseMostPopular, parseTrendsRss, type TrendingSearch, type TrendingVideo } from './trending-sources.js';
import { extractJsonBy } from '@homelab/antigravity';

/**
 * What is trending right now, as a short brief the idea node can use
 * (docs/growth-loop.md).
 *
 * **Antigravity writes the brief from the charts** — YouTube's most-popular,
 * Google Trends, a web search — each optional and each skipped with a note
 * when it fails. Antigravity is asked with Google's own grounded search on,
 * so the brief is current without a second provider.
 *
 * **Google AI Mode is gone.** It was optional and off by default already —
 * the gateway drives it through a Chrome extension that spent 2026-09-15
 * reconnecting every five seconds, so half the requests answered 503 — and
 * the lab's text generation has since moved off the gateway entirely. The
 * charts below are the sources now, and they are the ones the brief cites.
 * A trends node that failed the episode because one source was down would
 * cost more than it gives, so this node never fails for a missing source.
 */

const YOUTUBE_API = 'https://www.googleapis.com/youtube/v3';
const TRENDS_RSS = 'https://trends.google.com/trending/rss';

const inputSchema = z.object({
  niche: ui(
    z
      .string()
      .min(3)
      .max(500)
      .describe('What this channel is about, so only trends that fit are kept — "Hinglish 3D cartoon comedy with vegetable characters, for Indian Shorts viewers".'),
    { control: 'textarea' },
  ),
  region: z.string().length(2).default('IN').describe('ISO country code — "IN", "US". Scopes the charts and names the country in the brief.'),
  language: z.string().max(40).default('Hindi').describe('The language the brief is about — songs, phrases and formats in it.'),
  maxVideoSeconds: z
    .number()
    .int()
    .min(15)
    .max(1200)
    .default(180)
    .describe('Ignore chart videos longer than this — Shorts and Reels are what a short-form channel competes with.'),
  webSearch: z.boolean().default(true).describe('Also ask a web search for this week\'s viral Reels formats in the niche. Needs a search credential.'),
  youtubeApiKey: credential('google-api-key', { label: 'Google API key', optional: true }),
  searchCredentialId: credential('serper', { label: 'Search (Serper)', optional: true }),
  model: ui(
    z
      .string()
      .min(1)
      .optional()
      .describe('Leave empty for the account default. Model ids are not a stable contract.'),
    { control: 'searchable-select', optionsSource: 'antigravity-models' },
  ),
  credentialId: antigravityCredentialField,
});

const outputSchema = z.object({
  /** Under 2000 characters — bind into idea.generate's `trends`. */
  brief: z.string(),
  /** Topics worth an episode, most promising first. */
  topics: z.array(z.string()),
  /** Formats and hook shapes seen in what is trending. */
  formats: z.array(z.string()),
  /** Songs and sounds named in the trends, for the operator to add in-app. */
  sounds: z.array(z.string()),
  /** The raw signals the brief was written from. AI Mode's answers first. */
  sources: z.object({
    youtube: z.array(
      z.object({ title: z.string(), channel: z.string(), views: z.number().nullable(), durationSeconds: z.number().nullable(), url: z.string() }),
    ),
    searches: z.array(z.object({ query: z.string(), traffic: z.string().nullable() })),
    web: z.array(z.object({ title: z.string(), url: z.string(), snippet: z.string() })),
  }),
  /** Which sources answered. */
  sourcesRead: z.array(z.string()),
  /** Which did not, and why — so a thinner brief is explained, not silent. */
  sourcesSkipped: z.array(z.object({ source: z.string(), reason: z.string() })),
  /** Who wrote the brief from the sources: Antigravity, or the raw signals when no model answered. */
  briefBy: z.enum(['antigravity', 'rules']),
});

async function research(input: z.infer<typeof inputSchema>, ctx: ToolContext) {
  const sourcesRead: string[] = [];
  const sourcesSkipped: Array<{ source: string; reason: string }> = [];
  const skip = (source: string, cause: unknown) => {
    const reason = cause instanceof Error ? cause.message : String(cause);
    ctx.logger.warn(`${source} could not be read: ${reason}`);
    sourcesSkipped.push({ source, reason: reason.slice(0, 300) });
  };

  // 1. The charts — the numbers the brief is written from.
  await ctx.reportProgress(45, 'Reading the charts');
  let youtube: TrendingVideo[] = [];
  let searches: TrendingSearch[] = [];
  let web: Array<{ title: string; url: string; snippet: string }> = [];

  if (input.youtubeApiKey) {
    try {
      const key = (await ctx.credentials.get(input.youtubeApiKey, 'google-api-key'))['apiKey'];
      const query = new URLSearchParams({
        part: 'snippet,statistics,contentDetails',
        chart: 'mostPopular',
        regionCode: input.region.toUpperCase(),
        maxResults: '50',
        key: key ?? '',
      });
      const response = await ctx.http.request(`${YOUTUBE_API}/videos?${query}`, { signal: ctx.signal, timeoutMs: 30_000, maxResponseBytes: 4 * 1024 * 1024 });
      if (response.status !== 200) throw new Error(`YouTube answered ${response.status}: ${(response.body ?? Buffer.alloc(0)).toString('utf8').slice(0, 300)}`);
      youtube = parseMostPopular(JSON.parse((response.body ?? Buffer.alloc(0)).toString('utf8')), { maxSeconds: input.maxVideoSeconds }).slice(0, 25);
      sourcesRead.push('youtube-most-popular');
    } catch (cause) {
      skip('youtube-most-popular', cause);
    }
  } else {
    sourcesSkipped.push({ source: 'youtube-most-popular', reason: 'No Google API key on the node' });
  }

  try {
    const response = await ctx.http.request(`${TRENDS_RSS}?geo=${encodeURIComponent(input.region.toUpperCase())}`, {
      signal: ctx.signal,
      timeoutMs: 30_000,
      maxResponseBytes: 2 * 1024 * 1024,
      headers: { accept: 'application/rss+xml, application/xml, text/xml' },
    });
    if (response.status !== 200) throw new Error(`Google Trends answered ${response.status}`);
    searches = parseTrendsRss((response.body ?? Buffer.alloc(0)).toString('utf8')).slice(0, 25);
    sourcesRead.push('google-trends');
  } catch (cause) {
    skip('google-trends', cause);
  }

  if (input.webSearch && input.searchCredentialId) {
    try {
      const provider = searchProvider('serper');
      if (!provider) throw new Error('No Serper provider is registered');
      const credentials = await ctx.credentials.get(input.searchCredentialId, 'serper');
      const answer = await provider.search(
        {
          query: `viral ${input.language} Instagram Reels YouTube Shorts formats this week ${input.niche.slice(0, 60)}`,
          count: 10,
          safeSearch: 'moderate',
          region: input.region.toUpperCase(),
          freshness: 'week',
        },
        { http: ctx.http, credentials, ...(ctx.signal ? { signal: ctx.signal } : {}) },
      );
      web = answer.results.map((entry) => ({ title: entry.title, url: entry.url, snippet: entry.snippet })).slice(0, 10);
      sourcesRead.push('web-search');
    } catch (cause) {
      skip('web-search', cause);
    }
  } else if (input.webSearch) {
    sourcesSkipped.push({ source: 'web-search', reason: 'No Serper credential on the node' });
  }

  // 3. The brief — Gemini, from AI Mode's answers first (when any) and the
  // charts; the raw signals when no model answers. AI Mode is never the
  // writer: its `/v1/search` given a long prompt runs past the tunnel's
  // 120-second limit (a 524 on 2026-09-15, every time).
  await ctx.reportProgress(70, 'Writing the brief');
  const prompt = briefPrompt({ niche: input.niche, language: input.language, youtube, searches, web });
  let brief = fallbackBrief(youtube, searches, web);
  let topics: string[] = [];
  let formats: string[] = [];
  let sounds: string[] = [];
  let briefBy: 'antigravity' | 'rules' = 'rules';
  let account: string | undefined;

  if (sourcesRead.length > 0) {
    try {
      // Grounded, because half of what makes a trend brief current is on the
      // web this week rather than in the charts below.
      const result = await askAntigravity(ctx, {
        prompt,
        model: input.model,
        webSearch: true,
        credentialId: input.credentialId,
      });
      const parsed = parseBrief(result.text);
      if (parsed) {
        ({ brief, topics, formats, sounds } = parsed);
        briefBy = 'antigravity';
        account = result.accountId;
      } else {
        ctx.logger.warn(`The brief could not be read; using the raw signals. Reply: ${result.text.slice(0, 1500)}`);
      }
    } catch (cause) {
      ctx.logger.warn(`Could not ask Antigravity for a brief (${(cause as Error).message}); using the raw signals`);
    }
  }
  if (sourcesRead.length === 0) ctx.logger.warn('No trend source answered; the brief says so');

  await ctx.reportProgress(100, 'Ready');
  return toolResult(
    {
      brief: brief.slice(0, 2000),
      topics,
      formats,
      sounds,
      sources: {
        youtube: youtube.map((video) => ({ title: video.title, channel: video.channel, views: video.views, durationSeconds: video.durationSeconds, url: video.url })),
        searches: searches.map((entry) => ({ query: entry.query, traffic: entry.traffic })),
        web,
      },
      sourcesRead,
      sourcesSkipped,
      briefBy,
    },
    {
      metadata: { region: input.region, sourcesRead, sourcesSkipped, briefBy, ...(account ? { account } : {}) },
      metrics: { youtubeVideos: youtube.length, trendingSearches: searches.length, webResults: web.length },
    },
  );
}

export function briefPrompt(args: {
  niche: string;
  language: string;
  youtube: TrendingVideo[];
  searches: TrendingSearch[];
  web: Array<{ title: string; snippet: string }>;
}): string {
  return [
    `You are a short-form content strategist for one channel: ${args.niche}. Language of the channel: ${args.language}.`,
    'Below are this week\'s numbers from the charts: what is most-popular on YouTube right now, what is being searched, and what the web says about formats. Use your own grounded search to fill in what they do not show. Keep ONLY what this channel could use naturally — a trend the cast could not act out, a song that does not fit the tone, or a topic outside the niche is worse than nothing. Be concrete and short.',
    args.youtube.length ? `YouTube most-popular right now (short videos only):\n${args.youtube.map((v) => `- "${v.title}" — ${v.channel}${v.views !== null ? `, ${v.views.toLocaleString()} views` : ''}${v.durationSeconds !== null ? `, ${v.durationSeconds}s` : ''}`).join('\n')}` : null,
    args.searches.length ? `Google's trending searches today:\n${args.searches.map((s) => `- ${s.query}${s.traffic ? ` (${s.traffic})` : ''}${s.news.length ? ` — ${s.news[0]}` : ''}`).join('\n')}` : null,
    args.web.length ? `Web search on viral Reels formats this week:\n${args.web.map((w) => `- ${w.title}: ${w.snippet.slice(0, 200)}`).join('\n')}` : null,
    '',
    'Reply with ONLY a JSON object, no prose and no markdown fence, keys:',
    '"brief" — under 1200 characters, in English: 3 to 5 lines, each one trend this channel could ride and exactly how (the situation, the hook, the format). If nothing fits, say so in one line and give one evergreen angle instead.',
    '"topics" — an array of 3 to 6 short episode topics that fit the niche and ride one of the signals above.',
    '"formats" — an array of 2 to 5 short-form formats or hook shapes seen in the trending videos ("POV:", a reveal at second 2, a two-character argument, a loop).',
    '"sounds" — an array of 0 to 5 songs or sounds named in the signals, as "Title — Artist". Empty if none.',
  ]
    .filter((line) => line !== null)
    .join('\n');
}

export function parseBrief(reply: string): { brief: string; topics: string[]; formats: string[]; sounds: string[] } | null {
  const json = extractJsonBy(reply, ['brief', 'topics', 'formats', 'sounds']);
  if (!json) return null;
  const brief = typeof json['brief'] === 'string' ? json['brief'].trim() : '';
  if (!brief) return null;
  const strings = (value: unknown, max: number) =>
    Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0).map((entry) => entry.trim().slice(0, 200)).slice(0, max) : [];
  return { brief, topics: strings(json['topics'], 6), formats: strings(json['formats'], 5), sounds: strings(json['sounds'], 5) };
}

function fallbackBrief(youtube: TrendingVideo[], searches: TrendingSearch[], web: Array<{ title: string }>): string {
  if (youtube.length === 0 && searches.length === 0 && web.length === 0) {
    return 'No trend source answered this time. Go with an evergreen angle: one strong situation the cast is known for, opened on its most surprising moment.';
  }
  const lines: string[] = [];
  if (youtube.length) lines.push(`Trending short videos: ${youtube.slice(0, 6).map((v) => `"${v.title}"`).join(', ')}.`);
  if (searches.length) lines.push(`Trending searches: ${searches.slice(0, 8).map((s) => s.query).join(', ')}.`);
  if (web.length) lines.push(`Formats this week: ${web.slice(0, 4).map((w) => w.title).join('; ')}.`);
  lines.push('Use one of these only where it fits the cast and tone.');
  return lines.join('\n');
}

export const trendsResearchTool = defineTool({
  id: 'trends.research',
  name: 'Trends Research',
  version: '2.0.0',
  description:
    "What is trending right now — YouTube's most-popular chart, Google's trending searches and a web search on viral Reels formats, read by Antigravity with its own grounded search on, and kept to what fits this channel, as a brief the idea node binds.",
  category: 'ai',
  inputSchema,
  outputSchema,
  // Three AI Mode questions, one brief, and the charts: each AI Mode call
  // drives a browser and can take a couple of minutes.
  timeoutMs: 15 * 60_000,
  retry: { attempts: 2, backoffMs: 30_000 },
  idempotent: false,
  // The Gemini lane: that is what writes the brief on every run. With AI
  // Mode on, its three questions ride the same reservation — one node, one
  // lane (ADR 0021); AI Mode's own lane stays for the chat and research nodes.
  resources: { pool: 'antigravity' },
  node: { icon: 'Flame', brand: 'gemini' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  execute: (input, ctx) => research(input, ctx),
});
