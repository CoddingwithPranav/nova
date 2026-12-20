'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Home, LocateFixed, Search, Trash2 } from 'lucide-react';
import type { LabSettings, Place, PlacesSettings } from '@homelab/shared';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/toast';

const FIELD =
  'w-full rounded-xl border border-line-bright/50 bg-ink px-3 py-2 text-sm text-text placeholder:text-text-faint focus:border-signal focus:outline-none';

/**
 * Settings → Places: where home is, and anywhere else worth asking about.
 *
 * The lab runs on a server, so its own address says nothing about where the
 * operator is. These places are what the time, weather and location tools
 * offer as a dropdown and what Nova means by "home". Each is stored with its
 * coordinates and time zone, so nothing ever geocodes the same name twice or
 * guesses which Springfield.
 */
export function PlacesPanel() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: ['lab-settings'], queryFn: () => api.settings.lab.get() });
  const [query, setQuery] = useState('');
  const [locating, setLocating] = useState(false);

  const saved: PlacesSettings = settings.data?.places ?? { homeId: null, places: [] };

  const save = useMutation({
    mutationFn: (places: PlacesSettings) => api.settings.lab.update({ places }),
    onSuccess: (next: LabSettings) => {
      queryClient.setQueryData(['lab-settings'], next);
      void queryClient.invalidateQueries({ queryKey: ['options', 'places'] });
    },
    onError: (error: unknown) => toast.error(error instanceof Error ? error.message : 'Could not save.'),
  });

  const search = useMutation({
    mutationFn: (q: string) => api.settings.searchPlaces(q),
    onError: (error: unknown) => toast.error(error instanceof Error ? error.message : 'Search failed.'),
  });

  const add = (found: Omit<Place, 'id'>) => {
    const id = uniqueId(found.name, saved.places);
    const places = [...saved.places, { ...found, id }];
    save.mutate({ homeId: saved.homeId ?? id, places });
    search.reset();
    setQuery('');
  };

  const useDevice = () => {
    if (!('geolocation' in navigator)) {
      toast.error('This browser cannot share its location.');
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      async (position) => {
        try {
          const latitude = Number(position.coords.latitude.toFixed(4));
          const longitude = Number(position.coords.longitude.toFixed(4));
          // The browser gives only numbers; the name and zone come from the
          // lab's reverse lookup, and the browser's own zone if that fails.
          const named = await api.settings.reversePlace(latitude, longitude).catch(() => null);
          add({
            name: named?.name ?? 'This device',
            ...(named?.region ? { region: named.region } : {}),
            ...(named?.country ? { country: named.country } : {}),
            latitude,
            longitude,
            timezone: named?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
          });
          toast.success(`Added ${named?.name ?? 'this device'}.`);
        } finally {
          setLocating(false);
        }
      },
      (error) => {
        setLocating(false);
        toast.error(error.code === error.PERMISSION_DENIED ? 'Location permission was refused.' : error.message);
      },
      { enableHighAccuracy: false, timeout: 15_000 },
    );
  };

  const rename = (id: string, name: string) =>
    save.mutate({ ...saved, places: saved.places.map((place) => (place.id === id ? { ...place, name } : place)) });
  const remove = (id: string) => {
    const places = saved.places.filter((place) => place.id !== id);
    save.mutate({ homeId: saved.homeId === id ? (places[0]?.id ?? null) : saved.homeId, places });
  };

  if (!settings.data) {
    return <p className="text-xs text-text-faint">{settings.isError ? 'Could not load the settings.' : 'Loading…'}</p>;
  }

  return (
    <div className="space-y-4">
      <section className="panel p-4">
        <h2 className="font-display text-[15px] font-semibold text-text">Places</h2>
        <p className="mt-1 text-xs text-text-dim">
          Home, and anywhere else you ask about. The time, weather and location tools offer these as a dropdown, and
          Nova uses home when you do not say where.
        </p>

        <form
          className="mt-3 flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (query.trim().length >= 2) search.mutate(query.trim());
          }}
        >
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search a city — Kathmandu, Pokhara, Paris"
            className={FIELD}
          />
          <Button type="submit" icon={<Search size={13} aria-hidden />} disabled={query.trim().length < 2 || search.isPending}>
            Search
          </Button>
          <Button onClick={useDevice} icon={<LocateFixed size={13} aria-hidden />} disabled={locating}>
            {locating ? 'Locating…' : 'This device'}
          </Button>
        </form>

        {search.data ? (
          search.data.data.length === 0 ? (
            <p className="mt-2 text-xs text-text-faint">Nothing matched “{search.variables}”.</p>
          ) : (
            <ul className="mt-2 divide-y divide-line-bright/25 rounded-2xl border border-line-bright/50">
              {search.data.data.map((found) => (
                <li key={`${found.latitude},${found.longitude}`} className="flex items-center gap-3 px-3 py-2">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm text-text">{found.name}</p>
                    <p className="truncate text-xs text-text-faint">
                      {[found.region, found.country, found.timezone].filter(Boolean).join(' · ')}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    onClick={() =>
                      add({
                        name: found.name,
                        ...(found.region ? { region: found.region } : {}),
                        ...(found.country ? { country: found.country } : {}),
                        latitude: found.latitude,
                        longitude: found.longitude,
                        timezone: found.timezone,
                      })
                    }
                  >
                    Add
                  </Button>
                </li>
              ))}
            </ul>
          )
        ) : null}
      </section>

      <section className="panel p-4">
        {saved.places.length === 0 ? (
          <p className="text-xs text-text-faint">No places yet. The first one you add becomes home.</p>
        ) : (
          <ul className="divide-y divide-line-bright/25">
            {saved.places.map((place) => {
              const isHome = place.id === saved.homeId;
              return (
                <li key={place.id} className="flex items-center gap-3 py-2">
                  <input
                    defaultValue={place.name}
                    onBlur={(event) => {
                      const name = event.target.value.trim();
                      if (name && name !== place.name) rename(place.id, name);
                    }}
                    className="min-w-0 flex-1 rounded-xl border border-transparent bg-transparent px-2 py-1 text-sm text-text hover:border-line focus:border-signal focus:outline-none"
                    aria-label={`Name of ${place.name}`}
                  />
                  <span className="hidden truncate text-xs text-text-faint sm:block">
                    {[place.country, place.timezone].filter(Boolean).join(' · ')}
                  </span>
                  {isHome ? (
                    <span className="flex items-center gap-1 text-xs text-signal">
                      <Home size={12} aria-hidden />
                      Home
                    </span>
                  ) : (
                    <Button size="sm" variant="ghost" onClick={() => save.mutate({ ...saved, homeId: place.id })}>
                      Make home
                    </Button>
                  )}
                  <button
                    type="button"
                    onClick={() => remove(place.id)}
                    title={`Remove ${place.name}`}
                    className="rounded-full p-1.5 text-text-faint hover:text-state-failed"
                  >
                    <Trash2 size={13} aria-hidden />
                    <span className="sr-only">Remove {place.name}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}

function uniqueId(name: string, places: Place[]): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'place';
  let id = base;
  for (let n = 2; places.some((place) => place.id === id); n += 1) id = `${base}-${n}`;
  return id;
}
