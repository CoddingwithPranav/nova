import { ToolPermanentError, ToolTransientError, type HttpClient } from '@homelab/tool-sdk';

/**
 * Where a name is, what a point is called, and what time zone it keeps.
 *
 * A provider package rather than code inside one tool, because three things
 * need it — `weather.current`, `location.current` and the Settings → Places
 * search — and a tool may not depend on another tool. Everything goes through
 * the caller's guarded `HttpClient` (`ctx.http` for a tool): no global fetch.
 *
 * Open-Meteo for search and zones (no key); Nominatim for turning a device's
 * coordinates into a name, used under its policy — a real User-Agent and at
 * most one request a second.
 */

export const GEOCODING_URL =
  process.env['OPEN_METEO_GEOCODING_URL'] ?? 'https://geocoding-api.open-meteo.com/v1';
export const FORECAST_URL =
  process.env['OPEN_METEO_FORECAST_URL'] ?? 'https://api.open-meteo.com/v1';
export const NOMINATIM_URL = process.env['NOMINATIM_URL'] ?? 'https://nominatim.openstreetmap.org';
const USER_AGENT = 'home-lab/1.0 (self-hosted automation lab)';

export interface GeocodedPlace {
  name: string;
  region: string | null;
  country: string | null;
  latitude: number;
  longitude: number;
  timezone: string;
}

export interface Fetcher {
  http: HttpClient;
  signal: AbortSignal;
}

interface SearchResponse {
  results?: Array<{
    name: string;
    country?: string;
    admin1?: string;
    latitude: number;
    longitude: number;
    timezone?: string;
  }>;
}

/** Every place matching a name, best first. None is an empty list, not an error. */
export async function searchPlaces(query: string, fetcher: Fetcher, count = 5): Promise<GeocodedPlace[]> {
  const url = `${GEOCODING_URL}/search?name=${encodeURIComponent(query)}&count=${count}&language=en&format=json`;
  return parseSearch(await getJson<SearchResponse>(url, fetcher, 'Open-Meteo'));
}

export function parseSearch(body: SearchResponse): GeocodedPlace[] {
  return (body.results ?? []).map((result) => ({
    name: result.name,
    region: result.admin1 ?? null,
    country: result.country ?? null,
    latitude: result.latitude,
    longitude: result.longitude,
    timezone: result.timezone ?? 'UTC',
  }));
}

/** The best match for a name, or a permanent error: a place that does not exist will not start to. */
export async function geocode(query: string, fetcher: Fetcher): Promise<GeocodedPlace> {
  const [first] = await searchPlaces(query, fetcher, 1);
  if (!first) {
    throw new ToolPermanentError(`No place matched "${query}"`, undefined, {
      remediation: 'Try a larger nearby place, or give the latitude and longitude instead.',
    });
  }
  return first;
}

interface ZoneResponse {
  timezone?: string;
}

/** The IANA zone a point keeps, from Open-Meteo's own lookup. */
export async function timezoneAt(latitude: number, longitude: number, fetcher: Fetcher): Promise<string> {
  const url = `${FORECAST_URL}/forecast?latitude=${latitude}&longitude=${longitude}&timezone=auto&forecast_days=1&current=temperature_2m`;
  const body = await getJson<ZoneResponse>(url, fetcher, 'Open-Meteo');
  return body.timezone ?? 'UTC';
}

interface ReverseResponse {
  name?: string;
  display_name?: string;
  address?: Record<string, string | undefined>;
  error?: string;
}

/**
 * What a point is called: the town or city, its region and country.
 *
 * Nominatim's `name` for a city is often the administrative unit ("Kathmandu
 * Metropolitan City"); the address's county or city is what a person says, so
 * the plainest of those wins.
 */
export function parseReverse(body: ReverseResponse): { name: string; region: string | null; country: string | null } | null {
  if (body.error || !body.address) return null;
  const address = body.address;
  const plain = (value: string | undefined) => value?.replace(/\s+(Metropolitan|Municipal|Sub-Metropolitan)?\s*(City|Municipality)$/i, '').trim();
  const name =
    plain(address['city']) ||
    address['town'] ||
    address['village'] ||
    address['suburb'] ||
    address['county'] ||
    body.name ||
    body.display_name?.split(',')[0];
  if (!name) return null;
  return { name, region: address['state'] ?? null, country: address['country'] ?? null };
}

let lastNominatimAt = 0;

/** A point to a named place with its zone. Waits out Nominatim's one-a-second policy. */
export async function reverseGeocode(latitude: number, longitude: number, fetcher: Fetcher): Promise<GeocodedPlace> {
  const wait = lastNominatimAt + 1_100 - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  lastNominatimAt = Date.now();

  const url = `${NOMINATIM_URL}/reverse?format=jsonv2&lat=${latitude}&lon=${longitude}&zoom=10&accept-language=en`;
  const [body, timezone] = await Promise.all([
    getJson<ReverseResponse>(url, fetcher, 'Nominatim', { 'user-agent': USER_AGENT }),
    timezoneAt(latitude, longitude, fetcher),
  ]);
  const named = parseReverse(body);
  return {
    name: named?.name ?? `${latitude.toFixed(3)}, ${longitude.toFixed(3)}`,
    region: named?.region ?? null,
    country: named?.country ?? null,
    latitude,
    longitude,
    timezone,
  };
}

async function getJson<T>(url: string, fetcher: Fetcher, provider: string, headers: Record<string, string> = {}): Promise<T> {
  let response;
  try {
    response = await fetcher.http.request(url, {
      method: 'GET',
      headers: { accept: 'application/json', ...headers },
      signal: fetcher.signal,
      timeoutMs: 15_000,
      maxResponseBytes: 2 * 1024 * 1024,
    });
  } catch (error) {
    if (fetcher.signal.aborted) throw error;
    throw new ToolTransientError(`Could not reach ${provider}: ${error instanceof Error ? error.message : String(error)}`, error);
  }
  if (response.status >= 400 && response.status < 500 && response.status !== 429) {
    throw new ToolPermanentError(`${provider} rejected the request (${response.status})`);
  }
  if (response.status !== 200) throw new ToolTransientError(`${provider} is unavailable (${response.status})`);
  return JSON.parse((response.body ?? Buffer.alloc(0)).toString('utf8')) as T;
}
