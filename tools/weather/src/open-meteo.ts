import { ToolPermanentError, ToolTransientError, type HttpClient } from '@homelab/tool-sdk';

/**
 * Open-Meteo adapter.
 *
 * Chosen because it needs no API key: the tool is runnable the moment the repo
 * is cloned, which matters more for a reference tool than provider features.
 * Both base URLs are env-overridable so a self-hosted mirror can be pointed at
 * without touching the tool.
 *
 * **Everything goes through `ctx.http`.** This file used to call global
 * `fetch`, which opted the whole node out of the connect-time SSRF guard, the
 * response size cap, the redirect limit and cancellation — all four of which
 * apply here precisely because the base URLs are configurable from the
 * environment (docs/http-safety.md).
 */

export const GEOCODING_URL =
  process.env['OPEN_METEO_GEOCODING_URL'] ?? 'https://geocoding-api.open-meteo.com/v1';
export const FORECAST_URL =
  process.env['OPEN_METEO_FORECAST_URL'] ?? 'https://api.open-meteo.com/v1';

export interface GeocodedPlace {
  name: string;
  country: string | null;
  admin1: string | null;
  latitude: number;
  longitude: number;
  timezone: string;
}

export interface Fetcher {
  http: HttpClient;
  signal: AbortSignal;
}

interface GeocodingResponse {
  results?: Array<{
    name: string;
    country?: string;
    admin1?: string;
    latitude: number;
    longitude: number;
    timezone?: string;
  }>;
}

export async function geocode(location: string, fetcher: Fetcher): Promise<GeocodedPlace> {
  const url = `${GEOCODING_URL}/search?name=${encodeURIComponent(location)}&count=1&language=en&format=json`;
  const body = await getJson<GeocodingResponse>(url, fetcher);
  const first = body.results?.[0];

  if (!first) {
    // A place that does not exist will not start existing on retry.
    throw new ToolPermanentError(`No place matched "${location}"`, undefined, {
      remediation:
        'Try a larger nearby place, or switch this node to Coordinates and enter the latitude and longitude.',
    });
  }

  return {
    name: first.name,
    country: first.country ?? null,
    admin1: first.admin1 ?? null,
    latitude: first.latitude,
    longitude: first.longitude,
    timezone: first.timezone ?? 'UTC',
  };
}

// ─── The variable vocabulary ─────────────────────────────────────────────────

/**
 * What an operator can ask for, and what each means to Open-Meteo.
 *
 * One table rather than three, because the same choice — "include humidity" —
 * has to name a different Open-Meteo variable in the current, hourly and daily
 * blocks, and a daily block has no humidity at all. Keeping the mapping here
 * means the node's own vocabulary is stable even though the provider's is not.
 */
export const WEATHER_VARIABLES = [
  'temperature',
  'apparentTemperature',
  'humidity',
  'precipitation',
  'wind',
  'weatherCode',
  'sunrise',
  'uvIndex',
  'visibility',
  'pressure',
] as const;
export type WeatherVariable = (typeof WEATHER_VARIABLES)[number];

interface VariableSpec {
  current?: readonly string[];
  hourly?: readonly string[];
  daily?: readonly string[];
}

const VARIABLES: Record<WeatherVariable, VariableSpec> = {
  temperature: {
    current: ['temperature_2m'],
    hourly: ['temperature_2m'],
    daily: ['temperature_2m_max', 'temperature_2m_min'],
  },
  apparentTemperature: {
    current: ['apparent_temperature'],
    hourly: ['apparent_temperature'],
    daily: ['apparent_temperature_max', 'apparent_temperature_min'],
  },
  humidity: { current: ['relative_humidity_2m'], hourly: ['relative_humidity_2m'] },
  precipitation: {
    current: ['precipitation'],
    hourly: ['precipitation', 'precipitation_probability'],
    daily: ['precipitation_sum', 'precipitation_probability_max'],
  },
  wind: {
    current: ['wind_speed_10m', 'wind_direction_10m'],
    hourly: ['wind_speed_10m', 'wind_direction_10m'],
    daily: ['wind_speed_10m_max', 'wind_direction_10m_dominant'],
  },
  weatherCode: { current: ['weather_code'], hourly: ['weather_code'], daily: ['weather_code'] },
  // Sunrise and sunset are a daily concept only — there is no hourly or
  // instantaneous form, and asking for one is an Open-Meteo 400.
  sunrise: { daily: ['sunrise', 'sunset', 'daylight_duration'] },
  uvIndex: { current: ['uv_index'], hourly: ['uv_index'], daily: ['uv_index_max'] },
  visibility: { hourly: ['visibility'] },
  pressure: { current: ['surface_pressure'], hourly: ['surface_pressure'] },
};

function variablesFor(
  section: keyof VariableSpec,
  include: readonly WeatherVariable[],
): string[] {
  const names = new Set<string>();
  for (const variable of include) {
    for (const name of VARIABLES[variable][section] ?? []) names.add(name);
  }
  return [...names];
}

// ─── The request ─────────────────────────────────────────────────────────────

export interface ForecastRequest {
  latitude: number;
  longitude: number;
  sections: readonly ('current' | 'hourly' | 'daily')[];
  include: readonly WeatherVariable[];
  forecastDays: number;
  temperatureUnit: 'celsius' | 'fahrenheit';
  windSpeedUnit: 'kmh' | 'mph' | 'ms' | 'kn';
  precipitationUnit: 'mm' | 'inch';
  timezone: string;
}

/** Open-Meteo's raw answer: parallel arrays, one per variable. */
interface ForecastResponse {
  timezone?: string;
  current?: Record<string, unknown>;
  hourly?: Record<string, unknown>;
  daily?: Record<string, unknown>;
}

export async function forecast(
  request: ForecastRequest,
  fetcher: Fetcher,
): Promise<ForecastResponse> {
  const query = new URLSearchParams({
    latitude: String(request.latitude),
    longitude: String(request.longitude),
    timezone: request.timezone,
    temperature_unit: request.temperatureUnit,
    wind_speed_unit: request.windSpeedUnit,
    precipitation_unit: request.precipitationUnit,
    forecast_days: String(request.forecastDays),
  });

  for (const section of ['current', 'hourly', 'daily'] as const) {
    if (!request.sections.includes(section)) continue;
    const names = variablesFor(section, request.include);
    // A section with nothing to ask for is omitted rather than sent empty —
    // `hourly=` is a 400, and "visibility only" legitimately has no daily form.
    if (names.length > 0) query.set(section, names.join(','));
  }

  return getJson<ForecastResponse>(`${FORECAST_URL}/forecast?${query}`, fetcher);
}

// ─── Normalisation ───────────────────────────────────────────────────────────

/**
 * Turns Open-Meteo's parallel arrays into objects.
 *
 * `{ time: [...], temperature_2m: [...] }` is efficient on the wire and
 * useless to bind against: there is no path that reaches "the temperature at
 * 3pm". A downstream node wants `hourly.0.temperature`, so the transpose
 * happens here and the provider's shape never leaves this file.
 */
export function transpose(
  block: Record<string, unknown> | undefined,
  rename: (key: string) => string | null,
): Array<Record<string, unknown>> {
  if (!block) return [];
  const time = block['time'];
  if (!Array.isArray(time)) return [];

  return time.map((instant, index) => {
    const row: Record<string, unknown> = { time: String(instant) };
    for (const [key, values] of Object.entries(block)) {
      if (key === 'time' || !Array.isArray(values)) continue;
      const name = rename(key);
      if (name === null) continue;
      row[name] = values[index] ?? null;
    }
    return row;
  });
}

/**
 * Open-Meteo's variable names, in this node's vocabulary.
 *
 * A rename table rather than passing the provider's names through, so a
 * workflow binds to `temperature` and keeps working if Open-Meteo renames
 * `temperature_2m` — and so the same reading is called the same thing in the
 * current, hourly and daily blocks.
 */
const FIELD_NAMES: Record<string, string> = {
  temperature_2m: 'temperature',
  temperature_2m_max: 'temperatureMax',
  temperature_2m_min: 'temperatureMin',
  apparent_temperature: 'feelsLike',
  apparent_temperature_max: 'feelsLikeMax',
  apparent_temperature_min: 'feelsLikeMin',
  relative_humidity_2m: 'humidity',
  precipitation: 'precipitation',
  precipitation_sum: 'precipitation',
  precipitation_probability: 'precipitationChance',
  precipitation_probability_max: 'precipitationChance',
  wind_speed_10m: 'windSpeed',
  wind_speed_10m_max: 'windSpeed',
  wind_direction_10m: 'windDirection',
  wind_direction_10m_dominant: 'windDirection',
  weather_code: 'weatherCode',
  uv_index: 'uvIndex',
  uv_index_max: 'uvIndex',
  visibility: 'visibility',
  surface_pressure: 'pressure',
  sunrise: 'sunrise',
  sunset: 'sunset',
  daylight_duration: 'daylightSeconds',
  is_day: 'isDay',
};

export function renameField(key: string): string | null {
  return FIELD_NAMES[key] ?? null;
}

/**
 * Adds the derived fields a person actually reads: a description for the WMO
 * code, and a compass point for the wind bearing.
 */
export function decorate(row: Record<string, unknown>): Record<string, unknown> {
  const decorated = { ...row };
  if (typeof row['weatherCode'] === 'number') {
    decorated['conditions'] = describeWeatherCode(row['weatherCode']);
  }
  if (typeof row['windDirection'] === 'number') {
    decorated['windCompass'] = compassPoint(row['windDirection']);
  }
  return decorated;
}

/**
 * WMO 4677 weather codes, which is what Open-Meteo reports. Mapped here rather
 * than passed through as a number: a workflow that branches on the weather
 * should read "Fog", not 45.
 */
const WEATHER_CODES: Record<number, string> = {
  0: 'Clear sky',
  1: 'Mainly clear',
  2: 'Partly cloudy',
  3: 'Overcast',
  45: 'Fog',
  48: 'Depositing rime fog',
  51: 'Light drizzle',
  53: 'Moderate drizzle',
  55: 'Dense drizzle',
  56: 'Light freezing drizzle',
  57: 'Dense freezing drizzle',
  61: 'Slight rain',
  63: 'Moderate rain',
  65: 'Heavy rain',
  66: 'Light freezing rain',
  67: 'Heavy freezing rain',
  71: 'Slight snowfall',
  73: 'Moderate snowfall',
  75: 'Heavy snowfall',
  77: 'Snow grains',
  80: 'Slight rain showers',
  81: 'Moderate rain showers',
  82: 'Violent rain showers',
  85: 'Slight snow showers',
  86: 'Heavy snow showers',
  95: 'Thunderstorm',
  96: 'Thunderstorm with slight hail',
  99: 'Thunderstorm with heavy hail',
};

export function describeWeatherCode(code: number): string {
  return WEATHER_CODES[code] ?? 'Unknown';
}

const COMPASS = [
  'N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
  'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW',
];

export function compassPoint(degrees: number): string {
  const index = Math.round(((((degrees % 360) + 360) % 360) / 22.5)) % 16;
  return COMPASS[index] ?? 'N';
}

/**
 * One request with the failure classification the worker's retry logic depends
 * on: a 4xx is our fault and will not improve, a 5xx or a network error might.
 */
async function getJson<T>(url: string, fetcher: Fetcher): Promise<T> {
  let response;
  try {
    response = await fetcher.http.request(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: fetcher.signal,
      timeoutMs: 15_000,
      // A forecast is tens of kilobytes; 14 days of hourly data is under one.
      maxResponseBytes: 4 * 1024 * 1024,
    });
  } catch (error) {
    if (fetcher.signal.aborted) throw error;
    throw new ToolTransientError(`Could not reach Open-Meteo: ${message(error)}`, error);
  }

  if (response.status >= 400 && response.status < 500) {
    // Open-Meteo names the offending parameter in `reason`, which is far more
    // use than the status: "Cannot initialize WeatherVariable from invalid
    // String value visibility for key daily".
    const reason = readReason(response.body);
    throw new ToolPermanentError(
      reason ?? `Open-Meteo rejected the request (${response.status} ${response.statusText})`,
    );
  }
  if (response.status !== 200) {
    throw new ToolTransientError(`Open-Meteo is unavailable (${response.status})`);
  }

  return JSON.parse((response.body ?? Buffer.alloc(0)).toString('utf8')) as T;
}

function readReason(body: Buffer | undefined): string | undefined {
  if (!body) return undefined;
  try {
    const parsed = JSON.parse(body.toString('utf8')) as { reason?: unknown };
    return typeof parsed.reason === 'string' ? parsed.reason : undefined;
  } catch {
    return undefined;
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
