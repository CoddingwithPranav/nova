import { z } from 'zod';
import { defineTool, ToolPermanentError, ui, type ToolContext } from '@homelab/tool-sdk';
import { homePlace, type Place } from '@homelab/shared';
import { geocode, reverseGeocode } from '@homelab/geo-providers';

/**
 * Where the operator is — or any place they name.
 *
 * The lab runs on a server, so its own address says nothing about where a
 * person is. Four sources, in the order an operator would reach for them:
 * the **home** place saved in Settings → Places, another **saved place**, the
 * **device** position a browser shared (Nova passes it on), or a **search**
 * by name. Every answer carries the zone, so a time or weather node can bind
 * straight to it.
 */

const SOURCES = ['home', 'place', 'device', 'search'] as const;

const inputSchema = z.object({
  source: ui(z.enum(SOURCES).optional(), {
    label: 'From',
    options: [
      { value: 'home', label: 'Home (Settings → Places)' },
      { value: 'place', label: 'A saved place' },
      { value: 'device', label: "This device's position" },
      { value: 'search', label: 'Search by name' },
    ],
  }).describe('Where to take the location from. Defaults to home, or to the device position when one is given.'),
  place: ui(z.string().optional(), {
    control: 'searchable-select',
    optionsSource: 'places',
    showWhen: { field: 'source', equals: ['place'] },
  }).describe('A saved place (Settings → Places).'),
  query: ui(z.string().max(120).optional(), {
    showWhen: { field: 'source', equals: ['search'] },
  }).describe('A city or town to look up, e.g. "Pokhara" or "Paris, France".'),
  latitude: ui(z.number().min(-90).max(90).optional(), {
    showWhen: { field: 'source', equals: ['device'] },
  }).describe('Latitude of the device, in degrees.'),
  longitude: ui(z.number().min(-180).max(180).optional(), {
    showWhen: { field: 'source', equals: ['device'] },
  }).describe('Longitude of the device, in degrees.'),
  accuracyMeters: z.number().min(0).optional().describe('How precise the device position is, in metres.'),
});

const outputSchema = z.object({
  name: z.string().describe('The place, as a person would say it'),
  region: z.string().nullable(),
  country: z.string().nullable(),
  latitude: z.number(),
  longitude: z.number(),
  timezone: z.string().describe('IANA zone, ready for a time or weather node'),
  source: z.enum(SOURCES),
  accuracyMeters: z.number().nullable(),
});

type Input = z.infer<typeof inputSchema>;
type Output = z.infer<typeof outputSchema>;

export interface LocationDeps {
  places(): Promise<{ homeId: string | null; places: Place[] }>;
  search(query: string): Promise<Omit<Output, 'source' | 'accuracyMeters'>>;
  reverse(latitude: number, longitude: number): Promise<Omit<Output, 'source' | 'accuracyMeters'>>;
}

/** The decision itself, without the network — what the tests exercise. */
export async function locate(input: Input, deps: LocationDeps): Promise<Output> {
  const hasPosition = input.latitude !== undefined && input.longitude !== undefined;
  const source = input.source ?? (hasPosition ? 'device' : input.query ? 'search' : input.place ? 'place' : 'home');
  const fromPlace = (place: Place): Output => ({
    name: place.name,
    region: place.region ?? null,
    country: place.country ?? null,
    latitude: place.latitude,
    longitude: place.longitude,
    timezone: place.timezone,
    source,
    accuracyMeters: null,
  });

  switch (source) {
    case 'device': {
      if (!hasPosition) {
        throw new ToolPermanentError('No device position was given.', undefined, {
          remediation: 'Allow location in the browser when Nova asks, or choose a saved place instead.',
        });
      }
      const found = await deps.reverse(input.latitude!, input.longitude!);
      return { ...found, source, accuracyMeters: input.accuracyMeters ?? null };
    }
    case 'search': {
      if (!input.query?.trim()) throw new ToolPermanentError('Nothing to search for — give a place name.');
      return { ...(await deps.search(input.query.trim())), source, accuracyMeters: null };
    }
    case 'place': {
      const settings = await deps.places();
      const place = settings.places.find((entry) => entry.id === input.place);
      if (!place) {
        throw new ToolPermanentError(`No saved place "${input.place ?? ''}".`, undefined, {
          remediation: 'Choose one from Settings → Places, or search by name.',
        });
      }
      return fromPlace(place);
    }
    case 'home': {
      const home = homePlace(await deps.places());
      if (!home) {
        throw new ToolPermanentError('No home place is saved yet.', undefined, {
          remediation: 'Add one in Settings → Places, or ask with your device position or a place name.',
        });
      }
      return fromPlace(home);
    }
  }
}

function depsFor(ctx: ToolContext): LocationDeps {
  const fetcher = { http: ctx.http, signal: ctx.signal };
  const strip = (found: { name: string; region: string | null; country: string | null; latitude: number; longitude: number; timezone: string }) => found;
  return {
    places: async () => (ctx.settings ? ctx.settings.places() : { homeId: null, places: [] }),
    search: async (query) => strip(await geocode(query, fetcher)),
    reverse: async (latitude, longitude) => strip(await reverseGeocode(latitude, longitude, fetcher)),
  };
}

export const locationTool = defineTool({
  id: 'location.current',
  name: 'Location',
  version: '1.0.0',
  description:
    "Where the operator is — home, a saved place, this device's position, or a place looked up by name — with its time zone.",
  category: 'data',
  inputSchema,
  outputSchema,
  timeoutMs: 20_000,
  retry: { attempts: 3, backoffMs: 1500 },
  node: { icon: 'MapPin' },

  async healthCheck() {
    // Home and saved places need nothing external; search and device need the
    // geocoders, and a node that cannot reach them says so rather than failing.
    return { status: 'HEALTHY' as const, checkedAt: new Date().toISOString() };
  },

  async execute(input, ctx) {
    await ctx.reportProgress(20, 'Finding the place');
    const result = await locate(input, depsFor(ctx));
    await ctx.reportProgress(100, result.name);
    return result;
  },
});
