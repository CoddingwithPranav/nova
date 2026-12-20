# Places, location and time

The lab runs on a server, so its own address says nothing about where you are.
"Here" comes from one of two places:

- **Settings → Places.** Search for a city and add it, or add *This device*. One
  place is **Home**. Each place is stored with its coordinates and time zone, in
  the `places` lab setting.
- **The browser**, when **Location** is switched on in Nova's header. It's off by
  default and remembered per browser. Nova gets the device position with each turn
  and uses it for "where am I" and "here".

Tools read saved places through `ctx.settings.places()`. That is read-only and
provided by the worker, so no tool imports the database. The `places` dropdown
source lists them, home first, and is never cached.

## `location.current`

**Input:** `source`, which is one of the following. With no source, a given
position means `device`, a `query` means `search`, and otherwise it's `home`.

- `home`: the home place.
- `place`: one of your saved places, picked from a dropdown.
- `device`: `latitude`/`longitude`, and optionally `accuracyMeters`. The name
  comes from **Nominatim** (with a real User-Agent, at most one request a
  second) and the zone from Open-Meteo.
- `search`: `query`, looked up with Open-Meteo geocoding.

**Output:** `name, region, country, latitude, longitude, timezone, source,
accuracyMeters`. A time or weather node can bind straight to `timezone` or to the
coordinates.

## `time.current`

**Input:** `timezone` (a dropdown of IANA zones), or `place` (a saved place). With
neither, it uses home's zone, then UTC. There is no `.default()`: a default would
make "not chosen" indistinguishable from a chosen UTC. Output adds `placeName`.

## `weather.current`

`mode` is inferred when it isn't set, so graphs saved before places existed
behave as they did:
- a typed `location` means `city`;
- coordinates mean `coordinates`;
- nothing means `place`, which defaults to home.

`timezone` is the same zone dropdown, with `auto` allowed.

The geocoding lives in `@homelab/geo-providers`, because three things use it (weather,
location and the Places search) and a tool may not depend on another tool. Its
parsers are tested against responses captured from the live services.
