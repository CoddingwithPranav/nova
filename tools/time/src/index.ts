import { z } from 'zod';
import { defineTool, ToolPermanentError, ui } from '@homelab/tool-sdk';
import { homePlace } from '@homelab/shared';
import { describeInstant, isValidTimeZone, supportedTimeZones } from './timezone.js';

const inputSchema = z.object({
  // No `.default()`: a default is applied whether or not anyone chose it, and
  // then "no zone given" — which should mean home — is indistinguishable from
  // a chosen UTC. Resolved in `execute`: this, else the place, else home, else UTC.
  timezone: ui(z.string().min(1).max(80).optional(), {
    control: 'searchable-select',
    optionsSource: 'timezones',
    allowCustom: true,
  }).describe('IANA timezone, for example "Europe/Berlin" or "Asia/Kolkata". Leave empty for home.'),
  place: ui(z.string().optional(), {
    control: 'searchable-select',
    optionsSource: 'places',
  }).describe('A saved place (Settings → Places) whose time to tell, instead of a zone.'),
  /**
   * Optional so the tool has a use inside a workflow beyond "now": a node can
   * render an upstream timestamp into a human timezone.
   */
  instant: z
    .string()
    .optional()
    .describe('ISO timestamp to render. Defaults to the current instant.'),
});

const outputSchema = z.object({
  timezone: z.string(),
  placeName: z.string().nullable().describe('The saved place the zone came from, when one did'),
  localTime: z.string(),
  date: z.string(),
  time: z.string(),
  utcOffset: z.string(),
  offsetMinutes: z.number(),
  abbreviation: z.string(),
  isDaylightSaving: z.boolean(),
  dayOfWeek: z.string(),
  timestamp: z.string(),
  epochMs: z.number(),
});

/**
 * The current time in a given timezone.
 *
 * Deliberately has no dependencies: `Intl` carries the IANA database, so DST
 * and offset changes come from the runtime's ICU data rather than from a
 * library version pinned in this repo.
 */
export const timeTool = defineTool({
  id: 'time.current',
  name: 'Current Time',
  version: '1.0.0',
  description:
    'The current date and time — at home, at a saved place, or in any IANA timezone — DST included.',
  category: 'data',
  inputSchema,
  outputSchema,

  timeoutMs: 5_000,
  node: { icon: 'Clock' },

  async healthCheck() {
    // Nothing external to reach; the only real failure is a runtime built
    // without full ICU, which would make every zone but UTC wrong.
    const zones = supportedTimeZones();
    const usable = zones.length > 100 && isValidTimeZone('Europe/Berlin');

    return {
      status: usable ? ('HEALTHY' as const) : ('DEGRADED' as const),
      message: usable
        ? `${zones.length} timezones available`
        : 'This Node build lacks full ICU data — only UTC is reliable',
      checkedAt: new Date().toISOString(),
    };
  },

  async execute(input, ctx) {
    const instant = input.instant ? new Date(input.instant) : new Date();
    if (Number.isNaN(instant.getTime())) {
      throw new Error(`"${input.instant}" is not a valid ISO timestamp`);
    }

    const places = ctx.settings ? await ctx.settings.places() : { homeId: null, places: [] };
    const place = input.place
      ? places.places.find((entry) => entry.id === input.place)
      : input.timezone
        ? undefined
        : homePlace(places);
    if (input.place && !place) {
      throw new ToolPermanentError(`No saved place "${input.place}".`, undefined, {
        remediation: 'Choose one from Settings → Places, or give a timezone instead.',
      });
    }
    const timezone = input.timezone ?? place?.timezone ?? 'UTC';

    const described = { ...describeInstant(instant, timezone), placeName: place?.name ?? null };
    ctx.logger.info('Rendered instant', {
      timezone: described.timezone,
      utcOffset: described.utcOffset,
    });
    await ctx.reportProgress(100, `${described.localTime} ${described.abbreviation}`);

    return described;
  },
});

export default timeTool;
