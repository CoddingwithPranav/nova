import { z } from 'zod';
import { credential, defineTool, ToolPermanentError, ui } from '@homelab/tool-sdk';
import { toolResult } from '@homelab/shared';
import { ANALYTICS_API, callYouTube } from './client.js';

/**
 * YouTube Analytics.
 *
 * A different API from the Data one, with a **separate quota** — which makes it
 * the cheap way to get per-video statistics at any scale, and the reason a
 * "how did last week's video do" workflow does not eat the 10 000-unit pool.
 *
 * Named operations sit over the raw metric/dimension pair. The API is a
 * spreadsheet query engine and its documentation is a list of column names; a
 * workflow author wanting "how did this video do" should not have to learn
 * `estimatedMinutesWatched` first. A `custom` operation exposes both for anyone
 * who does.
 */

const OPERATIONS = [
  'videoPerformance',
  'channelPerformance',
  'revenue',
  'trafficSources',
  'audienceGeography',
  'dailyViews',
  'custom',
] as const;
type Operation = (typeof OPERATIONS)[number];

/**
 * What each named operation asks for.
 *
 * In one table rather than a switch, because the whole point is that these are
 * data — a preset over the same query engine, not five code paths.
 */
const PRESETS: Record<
  Exclude<Operation, 'custom'>,
  { metrics: string[]; dimensions: string[]; sort?: string }
> = {
  videoPerformance: {
    metrics: [
      'views',
      'estimatedMinutesWatched',
      'averageViewDuration',
      'averageViewPercentage',
      'likes',
      'dislikes',
      'comments',
      'shares',
      'subscribersGained',
      'subscribersLost',
    ],
    dimensions: [],
  },
  channelPerformance: {
    metrics: [
      'views',
      'estimatedMinutesWatched',
      'averageViewDuration',
      'subscribersGained',
      'subscribersLost',
      'likes',
      'comments',
      'shares',
    ],
    dimensions: [],
  },
  trafficSources: {
    metrics: ['views', 'estimatedMinutesWatched'],
    dimensions: ['insightTrafficSourceType'],
    sort: '-views',
  },
  audienceGeography: {
    metrics: ['views', 'estimatedMinutesWatched', 'averageViewDuration'],
    dimensions: ['country'],
    sort: '-views',
  },
  dailyViews: {
    metrics: ['views', 'estimatedMinutesWatched', 'subscribersGained'],
    dimensions: ['day'],
    sort: 'day',
  },
  /**
   * Earnings. A *third* grant on top of the analytics one
   * (`yt-analytics-monetary.readonly`), and supported for channel reports —
   * not only content-owner ones, which is the thing most of the internet gets
   * wrong about this API.
   *
   * `views` rides along so RPM can be derived rather than asked for: there is
   * no `rpm` metric, only `cpm`, which counts ad impressions and not views.
   */
  revenue: {
    metrics: [
      'views',
      'estimatedRevenue',
      'estimatedAdRevenue',
      'grossRevenue',
      'estimatedRedPartnerRevenue',
      'monetizedPlaybacks',
      'adImpressions',
      'cpm',
      'playbackBasedCpm',
    ],
    dimensions: [],
  },
};

const needs = (...operations: Operation[]) => ({
  showWhen: { field: 'operation', equals: [...operations] },
});

const inputSchema = z.object({
  account: credential('google-youtube', { label: 'YouTube account' }),

  operation: ui(z.enum(OPERATIONS).default('videoPerformance').describe('What to report'), {
    control: 'select',
    options: [
      { value: 'videoPerformance', label: 'Video performance' },
      { value: 'channelPerformance', label: 'Channel performance' },
      { value: 'revenue', label: 'Earnings' },
      { value: 'trafficSources', label: 'Traffic sources' },
      { value: 'audienceGeography', label: 'Audience geography' },
      { value: 'dailyViews', label: 'Views per day' },
      { value: 'custom', label: 'Custom query' },
    ],
  }),

  videoId: ui(
    z.string().max(40).optional().describe('Limit the report to one video'),
    needs('videoPerformance', 'revenue', 'trafficSources', 'audienceGeography', 'dailyViews', 'custom'),
  ),

  /**
   * Blank means the connected channel.
   *
   * `channel==MINE` is the only form that works for a channel the token owns,
   * and an explicit id only works for a content-owner account — so the default
   * is the one that works for everybody.
   */
  channelId: z
    .string()
    .max(60)
    .optional()
    .describe('A channel id. Leave blank for the connected channel.'),

  startDate: ui(z.string().describe('First day of the report'), { control: 'datetime' }),
  endDate: ui(z.string().describe('Last day of the report'), { control: 'datetime' }),

  metrics: ui(
    z.string().max(500).optional().describe('Comma-separated metric names'),
    needs('custom'),
  ),
  dimensions: ui(
    z.string().max(300).optional().describe('Comma-separated dimension names'),
    needs('custom'),
  ),
  filters: ui(
    z.string().max(300).optional().describe('Semicolon-separated filters, e.g. `country==US`'),
    needs('custom'),
  ),

  limit: z.number().int().min(1).max(500).default(50).describe('How many rows'),
});

const outputSchema = z.object({
  /** One object per row, keyed by column name. Empty when the range has no data. */
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number()]))),
  /** The single-row case flattened, so a report with no dimensions binds directly. */
  totals: z.record(z.string(), z.union([z.string(), z.number()])).nullable(),
  columns: z.array(z.string()),
  startDate: z.string(),
  endDate: z.string(),
  count: z.number(),
  /**
   * Whether this channel is in the YouTube Partner Program.
   *
   * Null for every operation but Earnings — the question was not asked. For
   * Earnings it is the answer to a 403: YouTube refuses monetary metrics for a
   * channel outside the programme, so the refusal *is* the reading, and the
   * node reports `false` with zeroed figures rather than failing an episode
   * over a channel that simply does not earn yet.
   */
  monetized: z.boolean().nullable(),
  /** Revenue per thousand views, derived — the API has no `rpm` metric. Null without an Earnings report. */
  rpm: z.number().nullable(),
});

interface ReportPayload {
  columnHeaders?: Array<{ name?: string; columnType?: string; dataType?: string }>;
  rows?: Array<Array<string | number>>;
}

export const youtubeAnalyticsTool = defineTool({
  id: 'youtube.analytics',
  name: 'YouTube Analytics',
  version: '1.0.0',
  description: 'Read views, watch time, traffic sources and audience data for a video or channel.',
  category: 'publishing',
  inputSchema,
  outputSchema,

  timeoutMs: 90_000,
  retry: { attempts: 3, backoffMs: 3000 },
  idempotent: true,
  node: { icon: 'ChartLine', brand: 'youtube' },

  async healthCheck() {
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    const { accessToken } = await ctx.credentials.get(input.account, 'google-youtube');
    if (!accessToken) {
      throw new ToolPermanentError('That YouTube account is not connected.', undefined, {
        remediation: 'Press Connect on the credential in Settings → Integrations.',
      });
    }

    const started = Date.now();
    const query = buildQuery(input);
    const asksRevenue = input.operation === 'revenue';

    let payload: ReportPayload;
    try {
      payload = (await callYouTube(ctx, {
        base: ANALYTICS_API,
        path: '/reports',
        auth: { accessToken },
        query,
      })) as ReportPayload;
    } catch (cause) {
      // A 403 on a monetary report is the answer, not a failure — unless the
      // grant simply lacks the scope, which answers 403 too and needs a
      // person. The scope is checked first and on its own: its message says
      // nothing about permission or monetisation, so a refusal test would miss
      // it and the operator would be shown Google's raw sentence instead of
      // being told to press Connect.
      if (asksRevenue && isMissingScope(cause)) {
        throw new ToolPermanentError(
          'This YouTube connection was made before earnings were added, so it cannot read revenue.',
          undefined,
          {
            remediation:
              'Press Connect on the YouTube credential in Settings → Integrations to grant the revenue scope. The scope is only issued at consent.',
          },
        );
      }
      if (asksRevenue && isMonetaryRefusal(cause)) {
        return toolResult(
          {
            rows: [],
            totals: null,
            columns: [],
            startDate: query.startDate,
            endDate: query.endDate,
            count: 0,
            monetized: false,
            rpm: null,
          },
          {
            metadata: { operation: input.operation, ids: query.ids, monetized: false },
            metrics: { durationMs: Date.now() - started, rows: 0 },
          },
        );
      }
      throw cause;
    }

    const columns = (payload.columnHeaders ?? []).map((header) => String(header.name ?? ''));
    const rows = (payload.rows ?? []).map((row) =>
      Object.fromEntries(columns.map((column, index) => [column, row[index] ?? 0])),
    );

    // A report with no dimensions is one row of totals, and every workflow
    // asking "how many views" wants to bind `totals.views` rather than
    // `rows.0.views`.
    const totals = query.dimensions === undefined && rows.length === 1 ? rows[0]! : null;

    return toolResult(
      {
        rows,
        totals,
        columns,
        startDate: query.startDate,
        endDate: query.endDate,
        count: rows.length,
        monetized: asksRevenue ? true : null,
        rpm: asksRevenue ? rpmOf(totals) : null,
      },
      {
        metadata: {
          operation: input.operation,
          ids: query.ids,
          metrics: query.metrics,
          dimensions: query.dimensions ?? null,
          ...(asksRevenue ? { monetized: true } : {}),
        },
        metrics: { durationMs: Date.now() - started, rows: rows.length },
      },
    );
  },
});

interface AnalyticsQuery extends Record<string, string | number | undefined> {
  ids: string;
  startDate: string;
  endDate: string;
  metrics: string;
  dimensions?: string;
  filters?: string;
  sort?: string;
  maxResults: number;
}

export function buildQuery(input: z.infer<typeof inputSchema>): AnalyticsQuery {
  const preset = input.operation === 'custom' ? null : PRESETS[input.operation];

  const metrics =
    preset?.metrics.join(',') ??
    input.metrics
      ?.split(',')
      .map((metric) => metric.trim())
      .filter(Boolean)
      .join(',');

  if (!metrics) {
    throw new ToolPermanentError('A custom report needs at least one metric.', undefined, {
      remediation:
        'For example: views, estimatedMinutesWatched, averageViewDuration, subscribersGained.',
    });
  }

  const dimensions =
    preset && preset.dimensions.length > 0
      ? preset.dimensions.join(',')
      : input.operation === 'custom'
        ? input.dimensions
            ?.split(',')
            .map((dimension) => dimension.trim())
            .filter(Boolean)
            .join(',') || undefined
        : undefined;

  // A video filter and a custom filter both go in `filters`, joined by a
  // semicolon — the API's own separator.
  const filters = [
    input.videoId ? `video==${input.videoId}` : null,
    input.operation === 'custom' && input.filters ? input.filters : null,
  ]
    .filter((part): part is string => Boolean(part))
    .join(';');

  return {
    // `channel==MINE` unless a content-owner id was given: an explicit channel
    // id only works for a content owner, so the default is the form that works
    // for everybody.
    ids: input.channelId ? `channel==${input.channelId}` : 'channel==MINE',
    startDate: toDate(input.startDate, 'startDate'),
    endDate: toDate(input.endDate, 'endDate'),
    metrics,
    ...(dimensions ? { dimensions } : {}),
    ...(filters ? { filters } : {}),
    ...(preset?.sort ? { sort: preset.sort } : {}),
    maxResults: input.limit,
  };
}

/** The API takes `YYYY-MM-DD` and rejects a full timestamp. */
function toDate(value: string, field: string): string {
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new ToolPermanentError(`"${field}" is not a date.`, undefined, {
      remediation: 'Use a date like 2026-08-01.',
    });
  }
  return new Date(parsed).toISOString().slice(0, 10);
}

/** Revenue per thousand views. Null without both numbers, rather than a zero that reads as "earns nothing". */
export function rpmOf(totals: Record<string, string | number> | null): number | null {
  if (!totals) return null;
  const revenue = Number(totals['estimatedRevenue']);
  const views = Number(totals['views']);
  if (!Number.isFinite(revenue) || !Number.isFinite(views) || views <= 0) return null;
  return Math.round((revenue / views) * 1000 * 100) / 100;
}

/** Whether YouTube refused this report outright — the shape a non-YPP channel answers with. */
export function isMonetaryRefusal(cause: unknown): boolean {
  return cause instanceof ToolPermanentError && /forbidden|permission|monetar|not.*partner|403/i.test(messageOf(cause));
}

/**
 * Whether the refusal is about the *grant* rather than the channel.
 *
 * A channel outside the Partner Program is a fact to report; a token issued
 * before the revenue scope existed is a person's job, and reporting it as
 * "not monetised" would quietly zero a channel that earns. Google says it two
 * ways, and the first deploy met the second: a 403 naming insufficient
 * scopes, or — on the analytics host — a plain **401**, the token rejected
 * outright before YPP is even considered. Both channels on nova answered
 * 401 on 2026-09-17 with the monetary scope absent from their grant, so a
 * credential rejection on an Earnings report is read as the missing scope.
 */
export function isMissingScope(cause: unknown): boolean {
  return /insufficient authentication scopes|ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficient.*scope|rejected the credential/i.test(
    messageOf(cause),
  );
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
