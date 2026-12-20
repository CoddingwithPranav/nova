import { describe, expect, it } from 'vitest';
import { compassPoint, decorate, describeWeatherCode, renameField, transpose } from './open-meteo.js';

describe('transpose', () => {
  it('turns parallel arrays into rows a workflow can bind to', () => {
    // The whole reason this exists: Open-Meteo's own shape has no path that
    // reaches "the temperature at 3pm".
    const rows = transpose(
      {
        time: ['2026-08-28T14:00', '2026-08-28T15:00'],
        temperature_2m: [21.4, 22.1],
        wind_speed_10m: [9, 11],
      },
      renameField,
    );

    expect(rows).toEqual([
      { time: '2026-08-28T14:00', temperature: 21.4, windSpeed: 9 },
      { time: '2026-08-28T15:00', temperature: 22.1, windSpeed: 11 },
    ]);
  });

  it('drops a variable it has no name for rather than leaking the provider’s', () => {
    // A field named `temperature_2m` in a saved graph would break the day
    // Open-Meteo renames it. Unmapped keys are omitted, not passed through.
    const rows = transpose({ time: ['t'], some_new_variable: [1] }, renameField);
    expect(rows[0]).toEqual({ time: 't' });
  });

  it('keeps rows aligned when one series is short', () => {
    const rows = transpose({ time: ['a', 'b'], temperature_2m: [5] }, renameField);
    expect(rows[1]).toEqual({ time: 'b', temperature: null });
  });

  it('returns nothing for a block that was never requested', () => {
    expect(transpose(undefined, renameField)).toEqual([]);
    expect(transpose({}, renameField)).toEqual([]);
  });

  it('gives the daily min and max distinct names', () => {
    const rows = transpose(
      { time: ['2026-08-28'], temperature_2m_max: [30], temperature_2m_min: [18] },
      renameField,
    );
    expect(rows[0]).toMatchObject({ temperatureMax: 30, temperatureMin: 18 });
  });
});

describe('decorate', () => {
  it('adds the words a person reads beside the numbers a machine does', () => {
    expect(decorate({ weatherCode: 45, windDirection: 90 })).toMatchObject({
      weatherCode: 45,
      conditions: 'Fog',
      windDirection: 90,
      windCompass: 'E',
    });
  });

  it('adds nothing when the reading was not requested', () => {
    expect(decorate({ temperature: 20 })).toEqual({ temperature: 20 });
  });
});

describe('describeWeatherCode', () => {
  it('names the WMO codes', () => {
    expect(describeWeatherCode(0)).toBe('Clear sky');
    expect(describeWeatherCode(95)).toBe('Thunderstorm');
  });

  it('says Unknown rather than guessing at a code it has not seen', () => {
    expect(describeWeatherCode(4242)).toBe('Unknown');
  });
});

describe('compassPoint', () => {
  it('reads the cardinals', () => {
    expect(compassPoint(0)).toBe('N');
    expect(compassPoint(90)).toBe('E');
    expect(compassPoint(180)).toBe('S');
    expect(compassPoint(270)).toBe('W');
  });

  it('wraps rather than falling off the end', () => {
    expect(compassPoint(360)).toBe('N');
    expect(compassPoint(359)).toBe('N');
    expect(compassPoint(-90)).toBe('W');
  });
});
