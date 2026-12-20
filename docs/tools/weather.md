# Weather

One node, `weather.current`, over [Open-Meteo](https://open-meteo.com). No API
key, so it works the moment the repo is cloned — which is why it doubles as the
cheapest end-to-end proof that the platform works.

## Location

Two modes, and the fields for the other one are hidden rather than ignored.

| Mode | Fields |
|---|---|
| `city` | `location` — "Berlin", "Pune, India". One geocoding call, then the forecast. |
| `coordinates` | `latitude`, `longitude` in decimal degrees. One call. |

Coordinates deliberately do **not** reverse-geocode for a display name: that is
a second request whose only product is a label, and someone who typed
coordinates already knows where they are.

## What you can ask for

`sections` picks the blocks — `current`, `hourly`, `daily`, any combination.
`forecastDays` is 1, 3, 5, 7, 10 or 14. `include` picks the readings:

```
temperature · apparentTemperature · humidity · precipitation · wind
weatherCode · sunrise · uvIndex · visibility · pressure
```

**Not every reading exists in every block, and that is the provider's rule, not
a limitation here.** Sunrise and sunset are daily-only; humidity and visibility
have no daily form. A reading with nothing to contribute to a requested block
is omitted from that block's query rather than sent and rejected — asking
Open-Meteo for `daily=visibility` is a 400.

Units are independent: `temperatureUnit` (celsius/fahrenheit), `windSpeedUnit`
(kmh/mph/ms/kn), `precipitationUnit` (mm/inch). `timezone` accepts an IANA zone
or `auto`, which uses the place's own — and every time in the output is in it.

## Output

```jsonc
{
  "location": { "name": "Pune", "region": "Maharashtra", "country": "India",
                "latitude": 18.5, "longitude": 73.9, "timezone": "Asia/Kolkata" },
  "units":    { "temperature": "°C", "windSpeed": "km/h", "precipitation": "mm" },
  "current":  { "time": "2026-08-28T22:30", "temperature": 23, "humidity": 89,
                "windSpeed": 14.7, "windDirection": 262, "windCompass": "W",
                "weatherCode": 3, "conditions": "Overcast", "pressure": 949.4 },
  "hourly":   [ { "time": "…", "temperature": 21.4, … } ],
  "daily":    [ { "time": "2026-08-28", "temperatureMax": 74.6, "temperatureMin": 60.5,
                  "sunrise": "…", "sunset": "…", "precipitationChance": 85 } ]
}
```

### It is this node's shape, not Open-Meteo's

Open-Meteo answers in **parallel arrays** — `{ time: [...], temperature_2m:
[...] }`. Efficient on the wire, and impossible to bind against: no path
reaches "the temperature at 3pm". So the blocks are transposed into rows and
the variables renamed to a stable vocabulary, which buys two things:

- `hourly.0.temperature` is a real binding path;
- the same reading is called the same thing in all three blocks, and a provider
  rename never reaches a saved workflow. A variable this node has no name for
  is **dropped rather than passed through**, so `temperature_2m` can never end
  up in a graph.

`conditions` (from the WMO 4677 code) and `windCompass` (from the bearing) are
added beside the numbers, because a workflow branching on the weather should
read "Fog", not 45.

## Notes

- Every request goes through `ctx.http`. It used to use global `fetch`, which
  opted the node out of the SSRF guard, the size cap, the redirect limit and
  cancellation — and both base URLs are overridable from the environment
  (`OPEN_METEO_GEOCODING_URL`, `OPEN_METEO_FORECAST_URL`), which is exactly the
  case the guard exists for.
- A place that does not match is a **permanent** failure: it will not start
  existing on retry.
- Open-Meteo names the offending parameter in a `reason` field on a 4xx, and
  that is what surfaces — far more use than the status code.
- Free for non-commercial use, no key, ~10 000 calls/day fair use.
