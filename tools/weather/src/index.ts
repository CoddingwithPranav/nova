import { z } from 'zod';
import { homePlace } from '@homelab/shared';
import { defineTool, ToolCancelledError, ToolPermanentError, ui } from '@homelab/tool-sdk';
import {
  compassPoint,
  decorate,
  describeWeatherCode,
  forecast,
  geocode,
  GEOCODING_URL,
  renameField,
  transpose,
  WEATHER_VARIABLES,
  type Fetcher,
  type GeocodedPlace,
  type WeatherVariable,
} from './open-meteo.js';

const inputSchema = z.object({
  // No `.default()`: inferred in `execute` from what was filled in, so a
  // graph saved before saved places existed — mode unset, a city typed —
  // still means that city, and an empty node means home.
  mode: z
    .enum(['place', 'city', 'coordinates'])
    .optional()
    .describe('A saved place (home by default), a place looked up by name, or exact coordinates'),

  place: ui(z.string().optional(), {
    control: 'searchable-select',
    optionsSource: 'places',
    showWhen: { field: 'mode', equals: ['place'] },
  }).describe('A saved place (Settings → Places). Leave empty for home.'),

  location: ui(z.string().min(1).max(120).optional(), {
    showWhen: { field: 'mode', equals: ['city'] },
  }).describe('City, region, or place name — for example "Berlin" or "Pune, India"'),

  latitude: ui(z.number().min(-90).max(90).optional(), {
    showWhen: { field: 'mode', equals: ['coordinates'] },
  }).describe('Decimal degrees, -90 to 90'),
  longitude: ui(z.number().min(-180).max(180).optional(), {
    showWhen: { field: 'mode', equals: ['coordinates'] },
  }).describe('Decimal degrees, -180 to 180'),

  sections: z
    .array(z.enum(['current', 'hourly', 'daily']))
    .min(1)
    .default(['current'])
    .describe('Which blocks to return'),

  forecastDays: z
    .union([
      z.literal(1),
      z.literal(3),
      z.literal(5),
      z.literal(7),
      z.literal(10),
      z.literal(14),
    ])
    .default(7)
    .describe('How far ahead the hourly and daily blocks reach'),

  include: z
    .array(z.enum(WEATHER_VARIABLES))
    .min(1)
    .default(['temperature', 'precipitation', 'wind', 'weatherCode'])
    .describe('Which readings to ask for. Not every one exists in every block'),

  temperatureUnit: z.enum(['celsius', 'fahrenheit']).default('celsius'),
  windSpeedUnit: z.enum(['kmh', 'mph', 'ms', 'kn']).default('kmh'),
  precipitationUnit: z.enum(['mm', 'inch']).default('mm'),

  timezone: ui(z.string().max(60).default('auto'), {
    control: 'searchable-select',
    optionsSource: 'timezones',
    allowCustom: true,
  }).describe('An IANA zone, or "auto" to use the place’s own — times are returned in it'),
});

/** One reading, whatever block it came from. Keys depend on `include`. */
const readingSchema = z.looseObject({ time: z.string().optional() });

const outputSchema = z.object({
  location: z.object({
    name: z.string(),
    region: z.string().nullable(),
    country: z.string().nullable(),
    latitude: z.number(),
    longitude: z.number(),
    timezone: z.string(),
  }),
  units: z.object({
    temperature: z.string(),
    windSpeed: z.string(),
    precipitation: z.string(),
  }),
  /** Empty object when `current` was not requested. */
  current: readingSchema,
  hourly: z.array(readingSchema),
  daily: z.array(readingSchema),
  timestamp: z.string(),
});

const UNIT_LABELS = {
  celsius: '°C',
  fahrenheit: '°F',
  kmh: 'km/h',
  mph: 'mph',
  ms: 'm/s',
  kn: 'kn',
  mm: 'mm',
  inch: 'in',
} as const;

/**
 * Weather for a place, via Open-Meteo.
 *
 * Two calls when a name has to become coordinates first, one when the operator
 * supplies them. Both are plain HTTP with no key, so this tool is the cheapest
 * end-to-end proof that the platform works: manual run, automation node, API,
 * all from one definition.
 *
 * **The output is this node's own shape, not Open-Meteo's.** The provider
 * answers in parallel arrays — `{ time: [...], temperature_2m: [...] }` — which
 * is efficient on the wire and impossible to bind against, because no path
 * reaches "the temperature at 3pm". Transposing into `hourly.0.temperature`
 * and renaming to a stable vocabulary is what makes the node composable, and
 * it means a provider rename never reaches a saved workflow.
 */
export const weatherTool = defineTool({
  id: 'weather.current',
  name: 'Weather',
  version: '2.0.0',
  description: 'Current conditions, hourly and daily forecast for any place.',
  category: 'data',
  inputSchema,
  outputSchema,

  // Network-bound, so it reserves nothing and never waits on the GPU queue.
  timeoutMs: 30_000,
  retry: { attempts: 3, backoffMs: 1500 },
  node: { icon: 'CloudSun' },

  async healthCheck() {
    // The one place a bare fetch is right: a health check runs outside any job,
    // so there is no ToolContext to borrow an http client from, and the URL is
    // a constant rather than anything an operator or a payload supplies.
    try {
      const response = await fetch(`${GEOCODING_URL}/search?name=Berlin&count=1`, {
        signal: AbortSignal.timeout(4000),
      });
      return {
        status: response.ok ? ('HEALTHY' as const) : ('DEGRADED' as const),
        message: response.ok ? undefined : `Geocoding returned ${response.status}`,
        checkedAt: new Date().toISOString(),
      };
    } catch (error) {
      return {
        status: 'UNAVAILABLE' as const,
        message: error instanceof Error ? error.message : String(error),
        checkedAt: new Date().toISOString(),
      };
    }
  },

  async execute(input, ctx) {
    if (ctx.signal.aborted) throw new ToolCancelledError(ctx.jobId);
    const fetcher: Fetcher = { http: ctx.http, signal: ctx.signal };

    const place = await resolvePlace(input, fetcher, ctx);

    await ctx.reportProgress(55, `Reading the forecast for ${place.name}`);
    const answer = await forecast(
      {
        latitude: place.latitude,
        longitude: place.longitude,
        sections: input.sections,
        include: input.include as WeatherVariable[],
        forecastDays: input.forecastDays,
        temperatureUnit: input.temperatureUnit,
        windSpeedUnit: input.windSpeedUnit,
        precipitationUnit: input.precipitationUnit,
        timezone: input.timezone,
      },
      fetcher,
    );

    await ctx.reportProgress(95, 'Normalising the readings');

    return {
      location: {
        name: place.name,
        region: place.admin1,
        country: place.country,
        latitude: place.latitude,
        longitude: place.longitude,
        timezone: answer.timezone ?? place.timezone,
      },
      units: {
        temperature: UNIT_LABELS[input.temperatureUnit],
        windSpeed: UNIT_LABELS[input.windSpeedUnit],
        precipitation: UNIT_LABELS[input.precipitationUnit],
      },
      current: currentOf(answer.current),
      hourly: transpose(answer.hourly, renameField).map(decorate),
      daily: transpose(answer.daily, renameField).map(decorate),
      timestamp: new Date().toISOString(),
    };
  },
});

/**
 * The place, either geocoded or taken as given.
 *
 * Coordinates skip the geocoding call entirely rather than reverse-geocoding
 * for a display name: that is a second request whose only product is a label,
 * and an operator who typed coordinates already knows where they are.
 */
async function resolvePlace(
  input: z.infer<typeof inputSchema>,
  fetcher: Fetcher,
  ctx: {
    reportProgress(percent: number, message?: string): Promise<void>;
    logger: { info(message: string, meta?: object): void };
    settings?: { places(): Promise<{ homeId: string | null; places: Array<{ id: string; name: string; region?: string; country?: string; latitude: number; longitude: number; timezone: string }> }> };
  },
): Promise<GeocodedPlace> {
  const mode =
    input.mode ??
    (input.location ? 'city' : input.latitude !== undefined && input.longitude !== undefined ? 'coordinates' : 'place');

  if (mode === 'place') {
    const saved = ctx.settings ? await ctx.settings.places() : { homeId: null, places: [] };
    const place = input.place ? saved.places.find((entry) => entry.id === input.place) : homePlace(saved);
    if (!place) {
      throw new ToolPermanentError(
        input.place ? `No saved place "${input.place}".` : 'No home place is saved yet.',
        undefined,
        { remediation: 'Add one in Settings → Places, or give a city name instead.' },
      );
    }
    return {
      name: place.name,
      country: place.country ?? null,
      admin1: place.region ?? null,
      latitude: place.latitude,
      longitude: place.longitude,
      timezone: place.timezone,
    };
  }

  if (mode === 'coordinates') {
    if (input.latitude === undefined || input.longitude === undefined) {
      // Checked here rather than with a Zod refinement, because a refinement
      // spanning two fields cannot be expressed as a per-field `showWhen` and
      // would fire on the half-filled form as the operator types.
      throw new ToolPermanentError('Coordinates mode needs both a latitude and a longitude.');
    }
    return {
      name: `${input.latitude.toFixed(3)}, ${input.longitude.toFixed(3)}`,
      country: null,
      admin1: null,
      latitude: input.latitude,
      longitude: input.longitude,
      timezone: input.timezone === 'auto' ? 'UTC' : input.timezone,
    };
  }

  if (!input.location) {
    throw new ToolPermanentError('Enter a place name, or switch this node to Coordinates.');
  }

  await ctx.reportProgress(10, `Locating ${input.location}`);
  const place = await geocode(input.location, fetcher);
  ctx.logger.info('Resolved location', {
    name: place.name,
    latitude: place.latitude,
    longitude: place.longitude,
  });
  return place;
}

/** The `current` block is a single object already; it only needs renaming. */
function currentOf(block: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!block) return {};
  const row: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(block)) {
    if (key === 'time') {
      row['time'] = String(value);
      continue;
    }
    if (key === 'interval') continue;
    const name = renameField(key);
    if (name !== null) row[name] = value;
  }
  if (typeof row['weatherCode'] === 'number') {
    row['conditions'] = describeWeatherCode(row['weatherCode']);
  }
  if (typeof row['windDirection'] === 'number') {
    row['windCompass'] = compassPoint(row['windDirection']);
  }
  return row;
}

export default weatherTool;
